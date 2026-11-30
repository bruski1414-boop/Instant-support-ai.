require("dotenv").config();
const express=require("express");
const cors=require("cors");
const rateLimit=require("express-rate-limit");
const OpenAI=require("openai");
const crypto=require("node:crypto");
const path=require("node:path");
const {promisify}=require("node:util");
const {Pool}=require("pg");
const {createStorageRouter}=require("./storage-integrations");
const {requiresStaffEscalation}=require("./guest-support-policy");
const {generateGuestSupportAnswer,createAiUnavailableAnswer}=require("./guest-support-engine");
const {loadApprovedKnowledge}=require("./hotel-knowledge");
const {createStorageKnowledgeReader}=require("./storage-live-reader");
const {resolveLiveApprovedKnowledge}=require("./hotel-live-knowledge");
const {selectRelevantOffers,buildOfferContext}=require("./hotel-offers");
const {buildPilotReadiness}=require("./pilot-readiness");
const {PmsIntegrationError,createPmsRegistry,createSandboxAdapter}=require("./pms-integration");
const {createPmsCredentialVault}=require("./pms-credential-vault");
const {createPaymentWebhookSecretVault,savePaymentWebhookSecret,disablePaymentWebhookConnection}=require("./payment-credential-vault");
const {createPaymentWebhookRequestHandler}=require("./payment-webhook");
const {PAYMENT_PROVIDER_ADAPTERS,listPaymentProviderCapabilities,hasPaymentProviderAdapter}=require("./payment-provider-registry");
const {BOOKING_SCHEMA,createBookingRecordFromQuote,recordReconciledPmsOutcome,recordReconciledPmsOutcomeByIdempotencyKey}=require("./booking-repository");
const {listHotelBookings,parseBookingListQuery}=require("./booking-admin");
const {getBookingAttributionReport}=require("./booking-attribution-report");
const {createBookingChangeRequest,reviewBookingChangeRequest,listBookingChangeRequests}=require("./booking-change-requests");
const {createVerifiedDepositPmsOrchestrator}=require("./booking-service");
const {AVAILABILITY_QUOTE_SCHEMA,createAvailabilityQuotes}=require("./availability-quotes");
const {deliverStaffEscalation,deliverStaffBookingNotification}=require("./staff-notifications");
const {enqueueBookingNotification,processBookingNotificationOutbox,getBookingNotificationHealth,retryDeadLetterBookingNotification}=require("./booking-notification-outbox");
const {encryptWebhookConfig,decryptWebhookConfig,resolvePublicWebhook,postSignedWebhook}=require("./staff-webhook-security");
function isValidReviewDueDate(value){
 if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
 const parsed=new Date(value+"T00:00:00.000Z");
 return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;
}
const app=express();
const PORT=Number(process.env.PORT||3000);
const MODEL=process.env.OPENAI_MODEL||"gpt-4.1-mini";
const origins=(process.env.ALLOWED_ORIGINS||"http://localhost:3000,http://127.0.0.1:3000").split(",").map(x=>x.trim()).filter(Boolean);
const ai=process.env.OPENAI_API_KEY?new OpenAI({apiKey:process.env.OPENAI_API_KEY}):null;
const db=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_SSL==="false"?false:{rejectUnauthorized:false},max:5,connectionTimeoutMillis:5000}):null;
const storageKnowledgeReader=db?createStorageKnowledgeReader({db}):null;
const pmsRegistry=createPmsRegistry([createSandboxAdapter()]);
const pmsCredentialVault=createPmsCredentialVault();
const paymentWebhookSecretVault=createPaymentWebhookSecretVault();
const scrypt=promisify(crypto.scrypt);
const prod=process.env.NODE_ENV==="production";
const cookie=prod?"__Host-veyra_session":"veyra_session";
app.disable("x-powered-by");
app.use((_q,r,n)=>{r.setHeader("X-Content-Type-Options","nosniff");r.setHeader("X-Frame-Options","DENY");r.setHeader("Referrer-Policy","strict-origin-when-cross-origin");r.setHeader("Permissions-Policy","camera=(),microphone=(),geolocation=()");n();});
app.use(cors((req,cb)=>{const o=req.get("Origin");const common={credentials:true,allowedHeaders:["Content-Type","X-CSRF-Token","X-Bootstrap-Token","X-Platform-Provisioning-Token"],methods:["GET","POST","PUT","PATCH","DELETE","OPTIONS"]};if(!o||origins.includes(o))return cb(null,{...common,origin:true});const segments=req.path.split("/");if(segments.length!==5||segments[1]!=="api"||segments[2]!=="public"||!["chat","availability","booking-requests"].includes(segments[4])||!db)return cb(null,{...common,origin:false});let hotelSlug;try{hotelSlug=decodeURIComponent(segments[3]);}catch{return cb(null,{...common,origin:false});}db.query("SELECT 1 FROM organizations o JOIN organization_settings s ON s.organization_id=o.id WHERE o.slug=$1 AND s.website_url=$2 LIMIT 1",[hotelSlug,o]).then(x=>cb(null,{...common,origin:x.rowCount>0})).catch(()=>cb(null,{...common,origin:false}));}));
app.use(express.json({limit:"20kb",verify:(req,res,buf)=>{req.rawBody=Buffer.from(buf);}}));
app.use("/api/",rateLimit({windowMs:60000,limit:60,standardHeaders:"draft-7",legacyHeaders:false}));
app.use("/api/auth/",rateLimit({windowMs:900000,limit:10,standardHeaders:"draft-7",legacyHeaders:false}));
const setupLimiter=rateLimit({windowMs:3600000,limit:5,standardHeaders:"draft-7",legacyHeaders:false});
const platformProvisionLimiter=rateLimit({windowMs:3600000,limit:10,standardHeaders:"draft-7",legacyHeaders:false});
const integrationTestLimiter=rateLimit({windowMs:3600000,limit:5,standardHeaders:"draft-7",legacyHeaders:false});
const publicChatLimiter=rateLimit({windowMs:300000,limit:10,standardHeaders:"draft-7",legacyHeaders:false});
const invitationAcceptLimiter=rateLimit({windowMs:3600000,limit:5,standardHeaders:"draft-7",legacyHeaders:false});
app.use("/api/invitations/accept",invitationAcceptLimiter);
app.use("/api/setup/organization",setupLimiter);
app.use("/api/platform/organizations",platformProvisionLimiter);
app.use("/api/public/",publicChatLimiter);
const schema=[
"CREATE EXTENSION IF NOT EXISTS pgcrypto",
"CREATE TABLE IF NOT EXISTS organizations(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,status TEXT NOT NULL DEFAULT 'trial' CHECK(status IN ('trial','active','suspended')),created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE TABLE IF NOT EXISTS users(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,email TEXT NOT NULL,password_hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','admin','staff','viewer')),active BOOLEAN NOT NULL DEFAULT true,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),UNIQUE(organization_id,email))",
"CREATE TABLE IF NOT EXISTS sessions(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,token_hash TEXT NOT NULL UNIQUE,csrf_hash TEXT NOT NULL,expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at)",
"CREATE TABLE IF NOT EXISTS knowledge_documents(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,title TEXT NOT NULL,category TEXT NOT NULL DEFAULT 'general',content TEXT NOT NULL,approved BOOLEAN NOT NULL DEFAULT false,source_reference TEXT NOT NULL DEFAULT '',review_due_at DATE,reviewed_at TIMESTAMPTZ,updated_by UUID REFERENCES users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE INDEX IF NOT EXISTS knowledge_org_approved_idx ON knowledge_documents(organization_id,approved)",
"CREATE TABLE IF NOT EXISTS knowledge_document_versions(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,document_id UUID NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,title TEXT NOT NULL,category TEXT NOT NULL,content TEXT NOT NULL,approved BOOLEAN NOT NULL,source_reference TEXT NOT NULL DEFAULT '',review_due_at DATE,reviewed_at TIMESTAMPTZ,changed_by UUID REFERENCES users(id) ON DELETE SET NULL,change_type TEXT NOT NULL DEFAULT 'snapshot',created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE INDEX IF NOT EXISTS knowledge_versions_doc_time_idx ON knowledge_document_versions(organization_id,document_id,created_at DESC)",
"ALTER TABLE knowledge_documents ADD COLUMN IF NOT EXISTS source_reference TEXT NOT NULL DEFAULT ''",
"ALTER TABLE knowledge_documents ADD COLUMN IF NOT EXISTS review_due_at DATE",
"ALTER TABLE knowledge_documents ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ",
 "ALTER TABLE knowledge_documents ADD COLUMN IF NOT EXISTS source_version TEXT NOT NULL DEFAULT ''",
"ALTER TABLE knowledge_document_versions ADD COLUMN IF NOT EXISTS source_reference TEXT NOT NULL DEFAULT ''",
"ALTER TABLE knowledge_document_versions ADD COLUMN IF NOT EXISTS review_due_at DATE",
"ALTER TABLE knowledge_document_versions ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ",
 "ALTER TABLE knowledge_document_versions ADD COLUMN IF NOT EXISTS source_version TEXT NOT NULL DEFAULT ''",
"CREATE TABLE IF NOT EXISTS conversations(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,channel TEXT NOT NULL DEFAULT 'website',status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','escalated')),started_at TIMESTAMPTZ NOT NULL DEFAULT now(),last_message_at TIMESTAMPTZ NOT NULL DEFAULT now(),guest_token_hash TEXT)",
"ALTER TABLE conversations ADD COLUMN IF NOT EXISTS guest_token_hash TEXT",
"CREATE INDEX IF NOT EXISTS conversations_org_time_idx ON conversations(organization_id,started_at DESC)",
"CREATE TABLE IF NOT EXISTS messages(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,role TEXT NOT NULL CHECK(role IN ('guest','assistant','staff')),content TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"ALTER TABLE messages ADD COLUMN IF NOT EXISTS response_time_ms INTEGER",
"CREATE TABLE IF NOT EXISTS escalations(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','claimed','resolved')),assigned_to UUID REFERENCES users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),resolved_at TIMESTAMPTZ,notification_status TEXT NOT NULL DEFAULT 'not_configured',notification_attempts INTEGER NOT NULL DEFAULT 0,notification_last_attempt_at TIMESTAMPTZ)",
"ALTER TABLE escalations ADD COLUMN IF NOT EXISTS first_staff_response_at TIMESTAMPTZ",
"ALTER TABLE escalations ADD COLUMN IF NOT EXISTS notification_status TEXT NOT NULL DEFAULT 'not_configured'",
"ALTER TABLE escalations ADD COLUMN IF NOT EXISTS notification_attempts INTEGER NOT NULL DEFAULT 0",
"ALTER TABLE escalations ADD COLUMN IF NOT EXISTS notification_last_attempt_at TIMESTAMPTZ",
"CREATE INDEX IF NOT EXISTS escalations_org_status_idx ON escalations(organization_id,status,created_at DESC)",
"CREATE TABLE IF NOT EXISTS user_invitations(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,email TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','staff','viewer')),token_hash TEXT NOT NULL UNIQUE,expires_at TIMESTAMPTZ NOT NULL,created_by UUID REFERENCES users(id) ON DELETE SET NULL,accepted_at TIMESTAMPTZ,revoked_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE INDEX IF NOT EXISTS user_invitations_org_time_idx ON user_invitations(organization_id,created_at DESC)",
"CREATE TABLE IF NOT EXISTS organization_settings(organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,website_url TEXT NOT NULL DEFAULT '',support_email TEXT NOT NULL DEFAULT '',timezone TEXT NOT NULL DEFAULT 'UTC',language TEXT NOT NULL DEFAULT 'en',fallback_instructions TEXT NOT NULL DEFAULT '',updated_by UUID REFERENCES users(id) ON DELETE SET NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"ALTER TABLE organization_settings ADD COLUMN IF NOT EXISTS conversation_retention_days INTEGER NOT NULL DEFAULT 0 CHECK(conversation_retention_days BETWEEN 0 AND 3650)",
"CREATE TABLE IF NOT EXISTS organization_storage_connections(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,provider TEXT NOT NULL CHECK(provider IN ('google_drive','microsoft_sharepoint')),workspace_reference TEXT NOT NULL DEFAULT '',root_folder_reference TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending_authorization' CHECK(status IN ('pending_authorization','connected','paused','error')),scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],connected_by UUID REFERENCES users(id) ON DELETE SET NULL,connected_at TIMESTAMPTZ,last_sync_at TIMESTAMPTZ,last_sync_status TEXT NOT NULL DEFAULT 'never',last_sync_error TEXT NOT NULL DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"ALTER TABLE organization_storage_connections DROP CONSTRAINT IF EXISTS organization_storage_connections_organization_id_key",
"CREATE UNIQUE INDEX IF NOT EXISTS organization_storage_connections_org_provider_key ON organization_storage_connections(organization_id,provider)",
"CREATE TABLE IF NOT EXISTS storage_connections(organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,provider TEXT NOT NULL CHECK(provider IN ('google','microsoft')),account_email TEXT NOT NULL DEFAULT '',encrypted_tokens TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'connected',connected_by UUID REFERENCES users(id) ON DELETE SET NULL,connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),last_sync_at TIMESTAMPTZ,last_error TEXT,PRIMARY KEY(organization_id,provider))",
"CREATE TABLE IF NOT EXISTS storage_oauth_states(state_hash TEXT PRIMARY KEY,organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,provider TEXT NOT NULL CHECK(provider IN ('google','microsoft')),expires_at TIMESTAMPTZ NOT NULL)",
"CREATE INDEX IF NOT EXISTS storage_oauth_states_expiry_idx ON storage_oauth_states(expires_at)",
"ALTER TABLE storage_oauth_states ADD COLUMN IF NOT EXISTS code_verifier TEXT",
"CREATE TABLE IF NOT EXISTS audit_logs(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,action TEXT NOT NULL,target_type TEXT,target_id TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE TABLE IF NOT EXISTS organization_integration_checks(organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,integration TEXT NOT NULL CHECK(integration IN ('ai_provider','staff_webhook')),verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),verified_by UUID REFERENCES users(id) ON DELETE SET NULL,PRIMARY KEY(organization_id,integration))",
"CREATE TABLE IF NOT EXISTS organization_staff_webhooks(organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,encrypted_config TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'configured' CHECK(status IN ('configured','disabled')),updated_by UUID REFERENCES users(id) ON DELETE SET NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE TABLE IF NOT EXISTS hotel_offers(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,name TEXT NOT NULL,description TEXT NOT NULL,category TEXT NOT NULL CHECK(category IN ('dining','spa','transport','room_upgrade','experience')),amount_minor BIGINT NOT NULL CHECK(amount_minor>=0),currency CHAR(3) NOT NULL,status TEXT NOT NULL DEFAULT 'paused' CHECK(status IN ('active','paused')),availability_status TEXT NOT NULL DEFAULT 'unknown' CHECK(availability_status IN ('available','unavailable','unknown')),availability_verified_at TIMESTAMPTZ,expires_at TIMESTAMPTZ NOT NULL,updated_by UUID REFERENCES users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
"CREATE INDEX IF NOT EXISTS hotel_offers_org_active_idx ON hotel_offers(organization_id,status,availability_status,expires_at)",
"CREATE TABLE IF NOT EXISTS organization_pms_adapter_tests(organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,provider TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode IN ('sandbox','production')),test_passed BOOLEAN NOT NULL DEFAULT false,tested_by UUID REFERENCES users(id) ON DELETE SET NULL,tested_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(organization_id,provider))",
"CREATE TABLE IF NOT EXISTS pms_connections(organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,provider TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode IN ('sandbox','production')),status TEXT NOT NULL DEFAULT 'pending_authorization' CHECK(status IN ('pending_authorization','connected','paused','error')),encrypted_credentials TEXT NOT NULL,scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],connected_by UUID REFERENCES users(id) ON DELETE SET NULL,connected_at TIMESTAMPTZ,last_tested_at TIMESTAMPTZ,last_error TEXT NOT NULL DEFAULT '',updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(organization_id,provider))",
"CREATE INDEX IF NOT EXISTS pms_connections_org_status_idx ON pms_connections(organization_id,status)",
"CREATE TABLE IF NOT EXISTS pms_webhook_events(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,provider TEXT NOT NULL,external_event_id TEXT NOT NULL,event_type TEXT NOT NULL,payload_sha256 CHAR(64) NOT NULL,received_at TIMESTAMPTZ NOT NULL DEFAULT now(),status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received','processed','ignored','failed')),processed_at TIMESTAMPTZ,UNIQUE(organization_id,provider,external_event_id))",
"CREATE INDEX IF NOT EXISTS pms_webhook_events_org_time_idx ON pms_webhook_events(organization_id,received_at DESC)",
"CREATE TABLE IF NOT EXISTS hotel_offer_attributions(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,offer_id UUID NOT NULL REFERENCES hotel_offers(id) ON DELETE CASCADE,conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,status TEXT NOT NULL DEFAULT 'enquiry',amount_minor BIGINT,currency CHAR(3),notes TEXT NOT NULL DEFAULT '',marked_by UUID REFERENCES users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),UNIQUE(organization_id,offer_id,conversation_id))",
...BOOKING_SCHEMA,
...AVAILABILITY_QUOTE_SCHEMA,
].join(";\n")+";";
function hash(v){return crypto.createHash("sha256").update(v).digest("hex");}
function equal(a,b){const x=Buffer.from(String(a||"")),y=Buffer.from(String(b||""));return x.length===y.length&&crypto.timingSafeEqual(x,y);}
function cookies(req){const o={};for(const p of (req.headers.cookie||"").split(";")){const i=p.indexOf("=");if(i>0)o[p.slice(0,i).trim()]=decodeURIComponent(p.slice(i+1).trim());}return o;}
function slug(s){return String(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,48)||"hotel";}
async function pwHash(p){const salt=crypto.randomBytes(16).toString("hex");return salt+":"+Buffer.from(await scrypt(p,salt,64)).toString("hex");}
async function pwCheck(p,stored){const a=String(stored||"").split(":");if(a.length!==2)return false;return equal(Buffer.from(await scrypt(p,a[0],64)).toString("hex"),a[1]);}
function requireDb(_q,r,n){if(!db)return r.status(503).json({error:"DATABASE_URL is not configured."});n();}
function setCookie(r,t){r.cookie(cookie,t,{httpOnly:true,secure:prod,sameSite:"strict",path:"/",maxAge:43200000});}
async function auth(q,r,n){
 try{
  const t=cookies(q)[cookie];if(!t)return r.status(401).json({error:"Sign in required."});
  const x=await db.query("SELECT s.id AS session_id,s.csrf_hash,u.id AS user_id,u.email,u.role,u.organization_id,o.name AS organization_name,o.slug AS organization_slug FROM sessions s JOIN users u ON u.id=s.user_id JOIN organizations o ON o.id=u.organization_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=true AND o.status<>'suspended'",[hash(t)]);
  if(!x.rowCount)return r.status(401).json({error:"Session expired. Sign in again."});
  q.actor=x.rows[0];
  if(!["GET","HEAD","OPTIONS"].includes(q.method)&&(!q.get("X-CSRF-Token")||!equal(hash(q.get("X-CSRF-Token")),q.actor.csrf_hash)))return r.status(403).json({error:"Request verification failed."});
  n();
 }catch(e){n(e);}
}
function role(){const ok=Array.from(arguments);return(q,r,n)=>ok.includes(q.actor.role)?n():r.status(403).json({error:"Insufficient permissions."});}
async function audit(a,action,type,id){await db.query("INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,$3,$4,$5)",[a.organization_id,a.user_id,action,type||null,id||null]);}
app.use("/api/admin/storage",requireDb,createStorageRouter({db,auth,role,audit}));
const paymentWebhookRequestHandler=createPaymentWebhookRequestHandler({
 db,
 vault:paymentWebhookSecretVault,
 providerVerifiers:PAYMENT_PROVIDER_ADAPTERS,
 onVerifiedDeposit:createVerifiedDepositPmsOrchestrator({
  db,
  vault:pmsCredentialVault,
  pmsRegistry,
 })
});
const paymentWebhookLimiter=rateLimit({windowMs:60000,limit:30,standardHeaders:"draft-7",legacyHeaders:false});
app.post("/api/public/payments/:endpointToken",requireDb,paymentWebhookLimiter,async(q,r)=>{
 const result=await paymentWebhookRequestHandler({endpointToken:q.params.endpointToken,headers:q.headers,rawBody:q.rawBody});
 r.status(result.status).json(result.body);
});
const paymentConnectionLimiter=rateLimit({windowMs:900000,limit:10,standardHeaders:"draft-7",legacyHeaders:false});
app.use("/api/admin/payment-connections",paymentConnectionLimiter);
app.get("/api/admin/payment-provider-capabilities",requireDb,auth,role("owner","admin"),async(_q,r)=>{
 r.json({providers:listPaymentProviderCapabilities(),liveCheckoutAvailable:false,livePaymentWebhookAvailable:listPaymentProviderCapabilities().length>0});
});
app.get("/api/admin/payment-connections",requireDb,auth,role("owner","admin"),async(q,r,n)=>{
 try{
  const x=await db.query("SELECT provider,status,connected_at,updated_at FROM organization_payment_connections WHERE organization_id=$1 ORDER BY provider",[q.actor.organization_id]);
  r.json({connections:x.rows.map(row=>({provider:row.provider,status:row.status,connectedAt:row.connected_at,updatedAt:row.updated_at}))});
 }catch(e){n(e);}
});
app.put("/api/admin/payment-connections/:provider",requireDb,auth,role("owner","admin"),async(q,r,n)=>{
 try{
  const provider=String(q.params.provider||"");
  const secret=q.body?.webhookSecret;
  if(!/^[a-z][a-z0-9_-]{1,39}$/.test(provider))return r.status(400).json({error:"Invalid payment provider identifier."});
  if(!hasPaymentProviderAdapter(provider))return r.status(409).json({error:"This payment provider has not been integrated and verified by Veyra yet.",code:"PAYMENT_PROVIDER_NOT_SUPPORTED"});
  if(typeof secret!=="string")return r.status(400).json({error:"A provider webhook secret is required."});
  const result=await savePaymentWebhookSecret({db,organizationId:q.actor.organization_id,provider,secret,connectedBy:q.actor.user_id,vault:paymentWebhookSecretVault});
  await audit(q.actor,"payment_connection.configured","payment_connection",provider);
  r.json({configured:true,provider,webhookEndpointToken:result.endpointToken,message:"Save this webhook endpoint token securely; it is shown only once. The provider secret itself is never returned."});
 }catch(e){
  if(/PAYMENT_WEBHOOK_ENCRYPTION_KEY|encryption key/i.test(e.message||""))return r.status(503).json({error:"Payment credential encryption is not configured."});
  if(/webhook secret/i.test(e.message||""))return r.status(400).json({error:"The provider webhook secret is invalid."});
  n(e);
 }
});
app.delete("/api/admin/payment-connections/:provider",requireDb,auth,role("owner","admin"),async(q,r,n)=>{
 try{
  const provider=String(q.params.provider||"");
  if(!/^[a-z][a-z0-9_-]{1,39}$/.test(provider))return r.status(400).json({error:"Invalid payment provider identifier."});
  const result=await disablePaymentWebhookConnection({db,organizationId:q.actor.organization_id,provider,actorUserId:q.actor.user_id,vault:paymentWebhookSecretVault});
  if(result.disabled)await audit(q.actor,"payment_connection.disabled","payment_connection",provider);
  r.json({disabled:result.disabled,provider});
 }catch(e){
  if(/PAYMENT_WEBHOOK_ENCRYPTION_KEY|encryption key/i.test(e.message||""))return r.status(503).json({error:"Payment credential encryption is not configured."});
  n(e);
 }
});
const escalate=requiresStaffEscalation;
async function notify(org,cid,reason){
 const saved=await db.query("SELECT encrypted_config FROM organization_staff_webhooks WHERE organization_id=$1 AND status='configured'",[org.id]);
 if(!saved.rowCount||!process.env.STAFF_WEBHOOK_ENCRYPTION_KEY)return {configured:false,delivered:false,status:"not_configured"};
 try{const webhookConfig=decryptWebhookConfig(saved.rows[0].encrypted_config,process.env.STAFF_WEBHOOK_ENCRYPTION_KEY);return deliverStaffEscalation({organization:org,conversationId:cid,reason,webhookConfig});}
 catch{return {configured:false,delivered:false,status:"not_configured"};}
}
async function processBookingNotifications(organizationId){
 return processBookingNotificationOutbox({db,batchSize:5,organizationId,deliver:async job=>{
  const [org,booking]=await Promise.all([
   db.query("SELECT id,name,slug FROM organizations WHERE id=$1",[job.organization_id]),
   db.query("SELECT state FROM hotel_bookings WHERE id=$1 AND organization_id=$2",[job.booking_id,job.organization_id])
  ]);
  if(!org.rowCount||!booking.rowCount)return {configured:false,delivered:false,status:"not_configured"};
  const saved=await db.query("SELECT encrypted_config FROM organization_staff_webhooks WHERE organization_id=$1 AND status='configured'",[job.organization_id]);
  if(!saved.rowCount||!process.env.STAFF_WEBHOOK_ENCRYPTION_KEY)return {configured:false,delivered:false,status:"not_configured"};
  try{
   const webhookConfig=decryptWebhookConfig(saved.rows[0].encrypted_config,process.env.STAFF_WEBHOOK_ENCRYPTION_KEY);
   return deliverStaffBookingNotification({organization:org.rows[0],bookingId:job.booking_id,notificationId:job.id,state:booking.rows[0].state,webhookConfig});
  }catch{return {configured:false,delivered:false,status:"not_configured"};}
 }});
}
async function readinessSnapshot(){let database="not-configured",humanHandoff=false;if(db){try{await db.query("SELECT 1");database="connected";const handoff=await db.query("SELECT EXISTS(SELECT 1 FROM organization_staff_webhooks w JOIN organization_integration_checks c ON c.organization_id=w.organization_id AND c.integration='staff_webhook' WHERE w.status='configured' AND c.verified_at>now()-interval '30 days') AS configured");humanHandoff=handoff.rows[0]?.configured===true;}catch{database="unavailable";}}const guestDataStorage=process.env.GUEST_DATA_STORAGE_ENABLED==="true";const gate=buildPilotReadiness({databaseConnected:database==="connected",aiConfigured:Boolean(ai),guestDataStorageEnabled:guestDataStorage,staffWebhookConfigured:humanHandoff,productionPmsAdapterTested:process.env.PRODUCTION_PMS_ADAPTER_TESTED==="true"&&pmsRegistry.list().some(item=>item.mode==="production"&&item.capabilities.availability&&item.capabilities.booking&&(item.capabilities.bookingLookup||item.capabilities.bookingLookupByIdempotencyKey)&&item.capabilities.webhooks),livePaymentProviderTested:process.env.LIVE_PAYMENT_PROVIDER_TESTED==="true"&&listPaymentProviderCapabilities().length>0,durableBackupsVerified:process.env.DURABLE_BACKUPS_VERIFIED==="true",tenantIsolationTestsPassed:process.env.TENANT_ISOLATION_TESTS_PASSED==="true",providerOAuthTested:process.env.PROVIDER_OAUTH_TESTED==="true",hotelPrivacyApproved:process.env.HOTEL_PRIVACY_APPROVED==="true",staffHandoffTested:process.env.STAFF_HANDOFF_TESTED==="true",pilotReleaseApproved:process.env.PILOT_RELEASE_APPROVED==="true"});return{service:"Veyra AI",mode:ai?"ai-configured":"demo-no-api-key",model:ai?MODEL:null,database,multiTenant:database==="connected",guestDataStorage,humanHandoff:humanHandoff?"hotel-webhook-verified":"not-configured",readyForPilot:gate.readyForPilot,checks:gate.checks};}
app.get("/api/health",async(_q,r)=>{const state=await readinessSnapshot();r.status(200).json({status:state.readyForPilot?"ready":"degraded",...state});});
app.get("/api/readiness",async(_q,r)=>{const state=await readinessSnapshot();r.status(state.readyForPilot?200:503).json({status:state.readyForPilot?"ready":"not-ready",...state});});
app.post("/api/setup/organization",requireDb,async(q,r,n)=>{
 try{
  if(!process.env.BOOTSTRAP_TOKEN||!equal(q.get("X-Bootstrap-Token"),process.env.BOOTSTRAP_TOKEN))return r.status(403).json({error:"Bootstrap token invalid or disabled."});
  const b=q.body||{};if(typeof b.organizationName!=="string"||b.organizationName.trim().length<2||b.organizationName.length>100)return r.status(400).json({error:"Valid organization name required."});
  if(typeof b.email!=="string"||!/^[-.+\w]+@[-.\w]+\.[A-Za-z]{2,}$/.test(b.email)||b.email.length>254)return r.status(400).json({error:"Valid email required."});
  if(typeof b.password!=="string"||b.password.length<12||b.password.length>200)return r.status(400).json({error:"Password must be at least 12 characters."});
  const c=await db.connect();try{await c.query("BEGIN");await c.query("SELECT pg_advisory_xact_lock(20261111)");const count=await c.query("SELECT count(*)::int AS n FROM users");if(count.rows[0].n>0){await c.query("ROLLBACK");return r.status(409).json({error:"Initial setup already completed."});}
   const o=await c.query("INSERT INTO organizations(name,slug) VALUES($1,$2) RETURNING id,name,slug",[b.organizationName.trim(),slug(b.organizationName)]);
   const u=await c.query("INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,lower($2),$3,'owner') RETURNING email",[o.rows[0].id,b.email,await pwHash(b.password)]);
   await c.query("INSERT INTO audit_logs(organization_id,action,target_type) VALUES($1,'organization.created','organization')",[o.rows[0].id]);await c.query("COMMIT");
   r.status(201).json({organization:{name:o.rows[0].name,slug:o.rows[0].slug},owner:{email:u.rows[0].email},message:"Owner created. Remove BOOTSTRAP_TOKEN and sign in."});
  }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
 }catch(e){n(e);}
});
app.post("/api/platform/organizations",requireDb,async(q,r,n)=>{
 try{
  const secret=process.env.PLATFORM_PROVISIONING_TOKEN;
  if(!secret||!equal(q.get("X-Platform-Provisioning-Token"),secret))return r.status(403).json({error:"Platform provisioning is not authorized."});
  const b=q.body||{};
  if(typeof b.organizationName!=="string"||b.organizationName.trim().length<2||b.organizationName.length>100)return r.status(400).json({error:"Valid organization name required."});
  if(typeof b.email!=="string"||!/^[-.+\w]+@[-.\w]+\.[A-Za-z]{2,}$/.test(b.email)||b.email.length>254)return r.status(400).json({error:"Valid owner email required."});
  if(typeof b.password!=="string"||b.password.length<12||b.password.length>200)return r.status(400).json({error:"Owner password must be 12–200 characters."});
  const organizationSlug=slug(b.organizationName);
  const c=await db.connect();
  try{
   await c.query("BEGIN");
   await c.query("SELECT pg_advisory_xact_lock(20261112)");
   const exists=await c.query("SELECT id FROM organizations WHERE slug=$1",[organizationSlug]);
   if(exists.rowCount){await c.query("ROLLBACK");return r.status(409).json({error:"A hotel workspace with that name already exists. Choose a distinct hotel name."});}
   const o=await c.query("INSERT INTO organizations(name,slug) VALUES($1,$2) RETURNING id,name,slug",[b.organizationName.trim(),organizationSlug]);
   const u=await c.query("INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,lower($2),$3,'owner') RETURNING email",[o.rows[0].id,b.email,await pwHash(b.password)]);
   await c.query("INSERT INTO audit_logs(organization_id,action,target_type) VALUES($1,'organization.created','organization')",[o.rows[0].id]);
   await c.query("COMMIT");
   r.status(201).json({organization:{name:o.rows[0].name,slug:o.rows[0].slug},owner:{email:u.rows[0].email},message:"Hotel workspace created. Its owner can now sign in using this workspace slug."});
  }catch(e){await c.query("ROLLBACK");if(e.code==="23505")return r.status(409).json({error:"That hotel workspace or owner email already exists."});throw e;}finally{c.release();}
 }catch(e){n(e);}
});
app.post("/api/auth/login",requireDb,async(q,r,n)=>{
 try{const b=q.body||{};if(typeof b.email!=="string"||typeof b.password!=="string"||typeof b.organizationSlug!=="string"||b.email.length>254||b.password.length>200||!/^[a-z0-9-]{1,48}$/.test(b.organizationSlug))return r.status(400).json({error:"Enter workspace slug, email and password."});
  const x=await db.query("SELECT u.id,u.email,u.password_hash,u.role FROM users u JOIN organizations o ON o.id=u.organization_id WHERE u.email=lower($1) AND o.slug=$2 AND u.active=true AND o.status<>'suspended' LIMIT 2",[b.email,b.organizationSlug]);
  if(x.rowCount!==1||!(await pwCheck(b.password,x.rows[0].password_hash)))return r.status(401).json({error:"Email or password is incorrect."});
  const t=crypto.randomBytes(32).toString("base64url"),csrf=crypto.randomBytes(24).toString("base64url");
  await db.query("INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '12 hours')",[x.rows[0].id,hash(t),hash(csrf)]);setCookie(r,t);
  r.json({user:{email:x.rows[0].email,role:x.rows[0].role},csrfToken:csrf});
 }catch(e){n(e);}
});
app.post("/api/auth/logout",requireDb,auth,async(q,r,n)=>{try{await db.query("DELETE FROM sessions WHERE id=$1",[q.actor.session_id]);r.clearCookie(cookie,{path:"/",secure:prod,sameSite:"strict"});r.json({ok:true});}catch(e){n(e);}});
app.get("/api/auth/me",requireDb,auth,(q,r)=>r.json({user:{email:q.actor.email,role:q.actor.role},organization:{name:q.actor.organization_name,slug:q.actor.organization_slug}}));
app.get("/api/auth/csrf",requireDb,auth,async(q,r,n)=>{try{const token=crypto.randomBytes(24).toString("base64url");await db.query("UPDATE sessions SET csrf_hash=$1 WHERE id=$2",[hash(token),q.actor.session_id]);r.json({csrfToken:token});}catch(e){n(e);}});


app.get("/api/admin/settings",requireDb,auth,async(q,r,n)=>{try{const x=await db.query("SELECT website_url,support_email,timezone,language,fallback_instructions,updated_at FROM organization_settings WHERE organization_id=$1",[q.actor.organization_id]);r.json({settings:x.rows[0]||{website_url:"",support_email:"",timezone:"UTC",language:"en",fallback_instructions:"",updated_at:null}});}catch(e){n(e);}});
app.put("/api/admin/settings",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const b=q.body||{};let website=typeof b.website_url==="string"?b.website_url.trim():"";const email=typeof b.support_email==="string"?b.support_email.trim().toLowerCase():"";const timezone=typeof b.timezone==="string"?b.timezone.trim():"UTC";const language=typeof b.language==="string"?b.language.trim().toLowerCase():"en";const fallback=typeof b.fallback_instructions==="string"?b.fallback_instructions.trim():"";if(website){let u;try{u=new URL(website);}catch{return r.status(400).json({error:"Enter a valid hotel website URL."});}if(u.protocol!=="https:"||u.username||u.password||u.pathname!=="/"||u.search||u.hash)return r.status(400).json({error:"Use the hotel's HTTPS website origin only, for example https://hotel.example."});website=u.origin;}if(email&&!/^[-.+\w]+@[-.\w]+\.[A-Za-z]{2,}$/.test(email))return r.status(400).json({error:"Enter a valid staff contact email."});if(email.length>254||fallback.length>1500||!/^([a-z]{2,3})(-[A-Z]{2})?$/.test(language))return r.status(400).json({error:"Check the email, language code and fallback instructions."});try{new Intl.DateTimeFormat("en",{timeZone:timezone});}catch{return r.status(400).json({error:"Enter a valid IANA time zone, such as Asia/Bangkok."});}const x=await db.query("INSERT INTO organization_settings(organization_id,website_url,support_email,timezone,language,fallback_instructions,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT(organization_id) DO UPDATE SET website_url=EXCLUDED.website_url,support_email=EXCLUDED.support_email,timezone=EXCLUDED.timezone,language=EXCLUDED.language,fallback_instructions=EXCLUDED.fallback_instructions,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING website_url,support_email,timezone,language,fallback_instructions,updated_at",[q.actor.organization_id,website,email,timezone,language,fallback,q.actor.user_id]);await audit(q.actor,"workspace.settings_updated","organization_settings",q.actor.organization_id);r.json({settings:x.rows[0]});}catch(e){n(e);}});

app.get("/api/admin/retention",requireDb,auth,async(q,r,n)=>{try{const setting=await db.query("SELECT conversation_retention_days FROM organization_settings WHERE organization_id=$1",[q.actor.organization_id]);const days=setting.rows[0]?.conversation_retention_days||0;if(!days)return r.json({retentionDays:0,enabled:false,eligibleConversations:0,note:"Retention cleanup is disabled until the hotel owner sets a retention period."});const count=await db.query("SELECT count(*)::int AS eligible FROM conversations c WHERE c.organization_id=$1 AND c.status='resolved' AND c.last_message_at<now()-($2::int*interval '1 day') AND NOT EXISTS(SELECT 1 FROM escalations e WHERE e.conversation_id=c.id AND e.status<>'resolved')",[q.actor.organization_id,days]);r.json({retentionDays:days,enabled:true,eligibleConversations:count.rows[0].eligible,note:"Only resolved conversations past the configured period with no open escalation are eligible."});}catch(e){n(e);}});
app.put("/api/admin/retention",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const days=q.body?.retentionDays;if(!Number.isInteger(days)||![0,30,60,90,180,365,730,1095,1825,3650].includes(days))return r.status(400).json({error:"Choose 0 (disabled) or one of the supported retention periods."});await db.query("INSERT INTO organization_settings(organization_id,conversation_retention_days,updated_by,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(organization_id) DO UPDATE SET conversation_retention_days=EXCLUDED.conversation_retention_days,updated_by=EXCLUDED.updated_by,updated_at=now()",[q.actor.organization_id,days,q.actor.user_id]);await audit(q.actor,"retention.policy_updated","organization_settings",q.actor.organization_id);r.json({retentionDays:days,enabled:days>0});}catch(e){n(e);}});
app.post("/api/admin/retention/cleanup",requireDb,auth,role("owner","admin"),async(q,r,n)=>{if(q.body?.confirm!==true)return r.status(400).json({error:"Explicit confirmation is required."});try{const setting=await db.query("SELECT conversation_retention_days FROM organization_settings WHERE organization_id=$1",[q.actor.organization_id]);const days=setting.rows[0]?.conversation_retention_days||0;if(!days)return r.status(409).json({error:"Retention is disabled for this hotel."});const c=await db.connect();try{await c.query("BEGIN");const deleted=await c.query("DELETE FROM conversations c WHERE c.organization_id=$1 AND c.status='resolved' AND c.last_message_at<now()-($2::int*interval '1 day') AND NOT EXISTS(SELECT 1 FROM escalations e WHERE e.conversation_id=c.id AND e.status<>'resolved') RETURNING c.id",[q.actor.organization_id,days]);await c.query("INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'retention.cleanup_executed','conversation_batch',$3)",[q.actor.organization_id,q.actor.user_id,String(deleted.rowCount)]);await c.query("COMMIT");r.json({deleted:deleted.rowCount,retentionDays:days});}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}}catch(e){n(e);}});
app.get("/api/admin/onboarding",requireDb,auth,async(q,r,n)=>{try{const [profile,knowledge,storage,integrationChecks,staffWebhook]=await Promise.all([db.query("SELECT website_url,support_email,timezone,language FROM organization_settings WHERE organization_id=$1",[q.actor.organization_id]),db.query("SELECT count(*)::int AS approved_count FROM knowledge_documents WHERE organization_id=$1 AND approved=true AND (review_due_at IS NULL OR review_due_at>=CURRENT_DATE)",[q.actor.organization_id]),db.query("SELECT status,provider FROM organization_storage_connections WHERE organization_id=$1 ORDER BY connected_at DESC LIMIT 1",[q.actor.organization_id]),db.query("SELECT integration,verified_at FROM organization_integration_checks WHERE organization_id=$1 AND verified_at>now()-interval '30 days'",[q.actor.organization_id]),db.query("SELECT status FROM organization_staff_webhooks WHERE organization_id=$1",[q.actor.organization_id])]);const p=profile.rows[0]||{website_url:"",support_email:"",timezone:"UTC",language:"en"};let originAllowed=false;if(p.website_url){try{const u=new URL(p.website_url);originAllowed=u.protocol==="https:"&&u.origin===p.website_url;}catch{}}const verified=Object.fromEntries(integrationChecks.rows.map(x=>[x.integration,x.verified_at]));const aiVerified=Boolean(ai&&verified.ai_provider),handoffConfigured=Boolean(staffWebhook.rowCount&&staffWebhook.rows[0].status==="configured"),handoffVerified=Boolean(handoffConfigured&&verified.staff_webhook);const checks=[{key:"profile",label:"Hotel profile",done:Boolean(p.website_url&&p.support_email),detail:p.website_url&&p.support_email?"Website and staff contact saved.":"Add the official HTTPS website and a staff contact email."},{key:"knowledge",label:"Approved hotel knowledge",done:knowledge.rows[0].approved_count>0,detail:knowledge.rows[0].approved_count+" approved document(s). A manager must verify every fact."},{key:"ai",label:"AI provider",done:aiVerified,detail:!ai?"OPENAI_API_KEY is not configured on the server.":aiVerified?"The configured model was verified for this hotel.":"Run the AI connection test for this hotel."},{key:"origin",label:"Hotel website CORS",done:originAllowed,detail:originAllowed?"This hotel's saved HTTPS origin is automatically allowed for its own widget.":"Save the hotel's exact HTTPS website origin in its profile."},{key:"handoff",label:"Staff notification",done:handoffVerified,detail:!process.env.STAFF_WEBHOOK_ENCRYPTION_KEY?"A dedicated encryption key must be configured by the platform operator.":!handoffConfigured?"Add this hotel's own HTTPS staff webhook and signing secret.":handoffVerified?"This hotel's signed test event was accepted.":"Run a test handoff for this hotel."},{key:"hotel_storage",label:"Hotel-owned storage connection",done:storage.rowCount>0&&storage.rows[0].status==="connected",detail:storage.rowCount?storage.rows[0].provider+" is "+storage.rows[0].status+". OAuth and sync must be verified before this is complete.":"Choose and authorize a hotel storage provider."},{key:"privacy",label:"Privacy and durable storage approval",done:process.env.GUEST_DATA_STORAGE_ENABLED==="true",detail:process.env.GUEST_DATA_STORAGE_ENABLED==="true"?"Storage is enabled; confirm written hotel approval, retention, backups and deletion process.":"Guest-data storage is safely disabled until privacy and retention approval."}];const release=await readinessSnapshot();const releaseChecks=Object.entries(release.checks).map(([key,done])=>({key:"release_"+key,label:key.replace(/([A-Z])/g," $1").replace(/^./,c=>c.toUpperCase()),done,detail:done?"Verified by the server-side pilot release gate.":"This server-side release requirement has not been verified."}));const allChecks=[...checks,...releaseChecks];const readyForPilot=release.readyForPilot;r.json({checks:allChecks,readyForPilot,approvedKnowledgeCount:knowledge.rows[0].approved_count,settings:p,notice:"This checklist is operational guidance, not a legal or security certification. Do not use real guest data until the hotel has approved privacy, retention, backup and staff-response arrangements."});}catch(e){n(e);}});
app.get("/api/admin/integrations/pms",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{
const [tests,connections]=await Promise.all([
db.query("SELECT provider,mode,test_passed,tested_at FROM organization_pms_adapter_tests WHERE organization_id=$1 ORDER BY tested_at DESC",[q.actor.organization_id]),
db.query("SELECT provider,mode,status,scopes,connected_at,last_tested_at,(last_error <> '') AS has_error,updated_at FROM pms_connections WHERE organization_id=$1 ORDER BY provider",[q.actor.organization_id])
]);
const installed=new Map(pmsRegistry.list().map(item=>[item.id,item]));
const productionConnectionConfigured=connections.rows.some(item=>
item.status==="connected"&&installed.get(item.provider)?.mode==="production"&&
tests.rows.some(check=>check.provider===item.provider&&check.mode==="production"&&check.test_passed&&
check.tested_at&&new Date(check.tested_at).getTime()>Date.now()-24*60*60*1000)
);
r.json({
providers:pmsRegistry.list(),
tests:tests.rows,
connections:connections.rows,
productionConnectionConfigured,
notice:productionConnectionConfigured?"A production adapter and hotel connection are recorded. End-to-end booking and event tests are still required before pilot use.":"No verified production PMS adapter and hotel connection are configured. Sandbox checks do not verify room inventory or create bookings."
});
}catch(e){n(e);}});
app.post("/api/admin/integrations/pms/:provider/connect",requireDb,auth,role("owner","admin"),integrationTestLimiter,async(q,r,n)=>{try{
const adapter=pmsRegistry.list().find(item=>item.id===q.params.provider);
if(!adapter)return r.status(404).json({error:"PMS provider adapter is not installed."});
if(adapter.mode!=="production")return r.status(409).json({error:"Only a production provider adapter can be connected to a hotel workspace."});
if(!pmsCredentialVault.configured)return r.status(503).json({error:"PMS credential encryption is not configured on the server."});
const validated=await pmsRegistry.validateCredentials(q.params.provider,q.body?.credentials);
const encrypted=pmsCredentialVault.encrypt(validated.credentials);
await db.query("INSERT INTO pms_connections(organization_id,provider,mode,status,encrypted_credentials,scopes,connected_by,connected_at,last_tested_at,last_error,updated_at) VALUES($1,$2,$3,'pending_authorization',$4,$5,$6,now(),NULL,'',now()) ON CONFLICT(organization_id,provider) DO UPDATE SET mode=EXCLUDED.mode,status='pending_authorization',encrypted_credentials=EXCLUDED.encrypted_credentials,scopes=EXCLUDED.scopes,connected_by=EXCLUDED.connected_by,connected_at=now(),last_tested_at=NULL,last_error='',updated_at=now()",[q.actor.organization_id,q.params.provider,adapter.mode,encrypted,validated.scopes,q.actor.user_id]);
await audit(q.actor,"integration.pms_connection_configured","pms_connection",q.params.provider);
r.status(201).json({provider:q.params.provider,mode:adapter.mode,status:"pending_authorization",scopes:validated.scopes,credentialsStored:true});
}catch(e){if(e instanceof PmsIntegrationError)return r.status(e.status).json({verified:false,code:e.code,error:e.message});console.error("PMS credential validation failed for configured provider.");return r.status(400).json({error:"The provider rejected the connection details or they could not be stored safely."});}});
app.post("/api/admin/integrations/pms/:provider/test",requireDb,auth,role("owner","admin"),integrationTestLimiter,async(q,r,n)=>{let storedConnection=false;try{
const adapter=pmsRegistry.list().find(item=>item.id===q.params.provider);
if(!adapter)return r.status(404).json({verified:false,error:"PMS provider adapter is not installed."});
const connection=await db.query("SELECT mode,status,encrypted_credentials FROM pms_connections WHERE organization_id=$1 AND provider=$2",[q.actor.organization_id,q.params.provider]);
let result;
if(connection.rowCount){
storedConnection=true;
if(!pmsCredentialVault.configured)return r.status(503).json({verified:false,error:"PMS credential encryption is not configured on the server."});
const credentials=pmsCredentialVault.decrypt(connection.rows[0].encrypted_credentials);
result=await pmsRegistry.testConnection(q.params.provider,{credentials,organizationId:q.actor.organization_id});
await db.query("UPDATE pms_connections SET status='connected',last_tested_at=now(),last_error='',updated_at=now() WHERE organization_id=$1 AND provider=$2",[q.actor.organization_id,q.params.provider]);
}else{
if(adapter.mode==="production")return r.status(409).json({verified:false,error:"Configure this hotel's encrypted PMS credentials before testing its production connection."});
result=await pmsRegistry.testConnection(q.params.provider);
result.productionReady=false;
}
await db.query("INSERT INTO organization_pms_adapter_tests(organization_id,provider,mode,test_passed,tested_by,tested_at) VALUES($1,$2,$3,true,$4,now()) ON CONFLICT(organization_id,provider) DO UPDATE SET mode=EXCLUDED.mode,test_passed=true,tested_by=EXCLUDED.tested_by,tested_at=now()",[q.actor.organization_id,result.provider,result.mode,q.actor.user_id]);
await audit(q.actor,"integration.pms_adapter_tested","pms_adapter",result.provider);
r.json({...result,productionConnectionConfigured:storedConnection&&result.mode==="production",notice:storedConnection?"Hotel-specific provider credentials passed the adapter connection test. End-to-end booking and event tests are still required.":"Sandbox adapter contract passed. This is not a live hotel PMS connection."});
}catch(e){
if(storedConnection)await db.query("UPDATE pms_connections SET status='error',last_tested_at=now(),last_error='Connection test failed',updated_at=now() WHERE organization_id=$1 AND provider=$2",[q.actor.organization_id,q.params.provider]).catch(()=>{});
if(e instanceof PmsIntegrationError)return r.status(e.status).json({verified:false,code:e.code,error:e.message});
console.error("PMS connection test failed for configured provider.");
r.status(502).json({verified:false,error:"The PMS connection could not be verified. Check the provider settings with the hotel's authorised administrator."});
}});
app.delete("/api/admin/integrations/pms/:provider",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{
const deleted=await db.query("DELETE FROM pms_connections WHERE organization_id=$1 AND provider=$2",[q.actor.organization_id,q.params.provider]);
await audit(q.actor,"integration.pms_connection_disconnected","pms_connection",q.params.provider);
r.json({disconnected:deleted.rowCount===1});
}catch(e){n(e);}});
app.post("/api/admin/integrations/test-ai",requireDb,auth,role("owner","admin"),integrationTestLimiter,async(q,r,n)=>{try{if(!ai)return r.status(503).json({verified:false,error:"OPENAI_API_KEY is not configured on the server."});const model=await ai.models.retrieve(MODEL,{timeout:10000});await db.query("INSERT INTO organization_integration_checks(organization_id,integration,verified_at,verified_by) VALUES($1,'ai_provider',now(),$2) ON CONFLICT(organization_id,integration) DO UPDATE SET verified_at=now(),verified_by=EXCLUDED.verified_by",[q.actor.organization_id,q.actor.user_id]);await audit(q.actor,"integration.ai_provider_verified","integration",MODEL);r.json({verified:true,model:model.id||MODEL});}catch(e){console.error("AI provider verification failed:",e.message);r.status(502).json({verified:false,error:"The configured AI provider or model could not be verified. Check the server-side key and model access."});}});
app.get("/api/admin/integrations/staff-webhook",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("SELECT status,updated_at FROM organization_staff_webhooks WHERE organization_id=$1",[q.actor.organization_id]);r.json({configured:Boolean(x.rowCount&&x.rows[0].status==="configured"),updatedAt:x.rows[0]?.updated_at||null,encryptionReady:Boolean(process.env.STAFF_WEBHOOK_ENCRYPTION_KEY)});}catch(e){n(e);}});
app.put("/api/admin/integrations/staff-webhook",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{if(!process.env.STAFF_WEBHOOK_ENCRYPTION_KEY)return r.status(503).json({error:"The platform operator must configure the staff webhook encryption key first."});const url=typeof q.body?.url==="string"?q.body.url.trim():"",secret=typeof q.body?.secret==="string"?q.body.secret:"";if(url.length>2048||secret.length<24||secret.length>512)return r.status(400).json({error:"Enter an HTTPS webhook URL and a signing secret between 24 and 512 characters."});await resolvePublicWebhook(url);const encrypted=encryptWebhookConfig({url,secret},process.env.STAFF_WEBHOOK_ENCRYPTION_KEY);await db.query("INSERT INTO organization_staff_webhooks(organization_id,encrypted_config,status,updated_by,updated_at) VALUES($1,$2,'configured',$3,now()) ON CONFLICT(organization_id) DO UPDATE SET encrypted_config=EXCLUDED.encrypted_config,status='configured',updated_by=EXCLUDED.updated_by,updated_at=now()",[q.actor.organization_id,encrypted,q.actor.user_id]);await db.query("DELETE FROM organization_integration_checks WHERE organization_id=$1 AND integration='staff_webhook'",[q.actor.organization_id]);await audit(q.actor,"integration.staff_webhook_configured","integration",q.actor.organization_id);r.json({saved:true,configured:true,requiresVerification:true});}catch(e){r.status(400).json({error:e.message==="STAFF_WEBHOOK_ENCRYPTION_KEY must be a base64-encoded 32-byte key."?e.message:"Webhook URL could not be validated. Use a public HTTPS endpoint with DNS resolving only to public IP addresses."});}});
app.delete("/api/admin/integrations/staff-webhook",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{await db.query("DELETE FROM organization_staff_webhooks WHERE organization_id=$1",[q.actor.organization_id]);await db.query("DELETE FROM organization_integration_checks WHERE organization_id=$1 AND integration='staff_webhook'",[q.actor.organization_id]);await audit(q.actor,"integration.staff_webhook_removed","integration",q.actor.organization_id);r.json({removed:true});}catch(e){n(e);}});
app.post("/api/admin/integrations/test-staff-webhook",requireDb,auth,role("owner","admin"),integrationTestLimiter,async(q,r,n)=>{try{if(!process.env.STAFF_WEBHOOK_ENCRYPTION_KEY)return r.status(503).json({verified:false,error:"The platform webhook encryption key is not configured."});const saved=await db.query("SELECT encrypted_config FROM organization_staff_webhooks WHERE organization_id=$1 AND status='configured'",[q.actor.organization_id]);if(!saved.rowCount)return r.status(409).json({verified:false,error:"Configure this hotel's own staff webhook first."});const config=decryptWebhookConfig(saved.rows[0].encrypted_config,process.env.STAFF_WEBHOOK_ENCRYPTION_KEY);const event={event:"veyra.integration.test",test:true,organizationId:q.actor.organization_id,organizationSlug:q.actor.organization_slug,organization:q.actor.organization_name,createdAt:new Date().toISOString()};const response=await postSignedWebhook(config.url,config.secret,event,{timeoutMs:5000});if(!response.ok)return r.status(502).json({verified:false,error:"The hotel's staff notification receiver did not accept the signed test event."});await db.query("INSERT INTO organization_integration_checks(organization_id,integration,verified_at,verified_by) VALUES($1,'staff_webhook',now(),$2) ON CONFLICT(organization_id,integration) DO UPDATE SET verified_at=now(),verified_by=EXCLUDED.verified_by",[q.actor.organization_id,q.actor.user_id]);await audit(q.actor,"integration.staff_webhook_verified","integration",q.actor.organization_id);r.json({verified:true,event:"veyra.integration.test",organizationSlug:q.actor.organization_slug});}catch(e){console.error("Hotel staff webhook verification failed:",e.message);r.status(502).json({verified:false,error:"Could not validate or reach this hotel's staff notification receiver. Check its HTTPS endpoint and signing secret."});}});
app.get("/api/admin/invitations",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("SELECT id,email,role,expires_at,accepted_at,revoked_at,created_at FROM user_invitations WHERE organization_id=$1 ORDER BY created_at DESC LIMIT 100",[q.actor.organization_id]);r.json({invitations:x.rows});}catch(e){n(e);}});
app.post("/api/admin/invitations",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const b=q.body||{},email=typeof b.email==="string"?b.email.trim().toLowerCase():"",inviteRole=b.role;if(!/^[-.+\w]+@[-.\w]+\.[A-Za-z]{2,}$/.test(email)||email.length>254)return r.status(400).json({error:"Enter a valid staff email address."});if(!["admin","staff","viewer"].includes(inviteRole))return r.status(400).json({error:"Choose admin, staff or viewer."});if(q.actor.role!=="owner"&&inviteRole==="admin")return r.status(403).json({error:"Only the workspace owner can invite an administrator."});const exists=await db.query("SELECT id FROM users WHERE organization_id=$1 AND email=$2",[q.actor.organization_id,email]);if(exists.rowCount)return r.status(409).json({error:"That email already has a workspace account."});const token=crypto.randomBytes(32).toString("base64url");const x=await db.query("INSERT INTO user_invitations(organization_id,email,role,token_hash,expires_at,created_by) VALUES($1,$2,$3,$4,now()+interval '24 hours',$5) RETURNING id,email,role,expires_at",[q.actor.organization_id,email,inviteRole,hash(token),q.actor.user_id]);await audit(q.actor,"invitation.created","user_invitation",x.rows[0].id);r.status(201).json({invitation:x.rows[0],invitePath:"/invite.html?workspace="+encodeURIComponent(q.actor.organization_slug)+"&token="+encodeURIComponent(token),delivery:"manual",message:"Copy this one-time link and send it securely to the invited employee. It expires in 24 hours."});}catch(e){n(e);}});
app.delete("/api/admin/invitations/:id",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("UPDATE user_invitations SET revoked_at=now() WHERE id=$1 AND organization_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id",[q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Pending invitation not found."});await audit(q.actor,"invitation.revoked","user_invitation",q.params.id);r.json({ok:true});}catch(e){n(e);}});

app.get("/api/admin/storage",requireDb,auth,async(q,r,n)=>{try{const x=await db.query("SELECT provider,workspace_reference,root_folder_reference,status,scopes,connected_at,last_sync_at,last_sync_status,last_sync_error,created_at,updated_at FROM organization_storage_connections WHERE organization_id=$1",[q.actor.organization_id]);r.json({connection:x.rows[0]||null,availableProviders:["google_drive","microsoft_sharepoint"],notice:"A saved storage target is not an authenticated connection. OAuth authorization and scoped sync are required before files can be accessed."});}catch(e){n(e);}});
app.put("/api/admin/storage",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const b=q.body||{},provider=b.provider,workspace=typeof b.workspace_reference==="string"?b.workspace_reference.trim():"",folder=typeof b.root_folder_reference==="string"?b.root_folder_reference.trim():"";if(!["google_drive","microsoft_sharepoint"].includes(provider))return r.status(400).json({error:"Choose Google Drive or Microsoft SharePoint."});if(workspace.length>300||folder.length>500)return r.status(400).json({error:"Storage references are too long."});const x=await db.query("INSERT INTO organization_storage_connections(organization_id,provider,workspace_reference,root_folder_reference,status,scopes,connected_by,connected_at,last_sync_at,last_sync_status,last_sync_error,updated_at) VALUES($1,$2,$3,$4,'pending_authorization',ARRAY[]::TEXT[],$5,NULL,NULL,'never','',now()) ON CONFLICT(organization_id,provider) DO UPDATE SET workspace_reference=EXCLUDED.workspace_reference,root_folder_reference=EXCLUDED.root_folder_reference,status='pending_authorization',scopes=ARRAY[]::TEXT[],connected_by=EXCLUDED.connected_by,connected_at=NULL,last_sync_at=NULL,last_sync_status='never',last_sync_error='',updated_at=now() RETURNING provider,workspace_reference,root_folder_reference,status,last_sync_status,updated_at",[q.actor.organization_id,provider,workspace,folder,q.actor.user_id]);await audit(q.actor,"storage.target_configured","storage_connection",q.actor.organization_id);r.status(202).json({connection:x.rows[0],nextStep:"Complete provider OAuth authorization before enabling file access.",notice:"No access token has been stored and no external files have been read."});}catch(e){n(e);}});
app.delete("/api/admin/storage",requireDb,auth,role("owner"),async(q,r,n)=>{try{await db.query("DELETE FROM organization_storage_connections WHERE organization_id=$1",[q.actor.organization_id]);await audit(q.actor,"storage.target_removed","storage_connection",q.actor.organization_id);r.json({ok:true,status:"disconnected"});}catch(e){n(e);}});
app.get("/api/admin/audit",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("SELECT a.id,a.action,a.target_type,a.target_id,a.created_at,COALESCE(u.email,'system') AS actor_email FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id WHERE a.organization_id=$1 ORDER BY a.created_at DESC LIMIT 100",[q.actor.organization_id]);r.json({events:x.rows});}catch(e){n(e);}});
app.get("/api/admin/users",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("SELECT id,email,role,active,created_at FROM users WHERE organization_id=$1 ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'staff' THEN 2 ELSE 3 END,created_at",[q.actor.organization_id]);r.json({users:x.rows,currentUserId:q.actor.user_id});}catch(e){n(e);}});
app.patch("/api/admin/users/:id",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(q.params.id))return r.status(400).json({error:"Invalid user reference."});if(typeof q.body?.active!=="boolean")return r.status(400).json({error:"Choose whether this account should be active."});if(q.params.id===q.actor.user_id)return r.status(400).json({error:"You cannot deactivate your own account."});const target=await db.query("SELECT id,role,active FROM users WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);if(!target.rowCount)return r.status(404).json({error:"Team member not found."});if(target.rows[0].role==="owner")return r.status(403).json({error:"The workspace owner account cannot be changed here."});if(q.actor.role!=="owner"&&target.rows[0].role!=="staff"&&target.rows[0].role!=="viewer")return r.status(403).json({error:"Only the workspace owner can change administrator access."});const c=await db.connect();try{await c.query("BEGIN");const x=await c.query("UPDATE users SET active=$1 WHERE id=$2 AND organization_id=$3 RETURNING id,email,role,active",[q.body.active,q.params.id,q.actor.organization_id]);if(!q.body.active)await c.query("DELETE FROM sessions WHERE user_id=$1",[q.params.id]);await c.query("INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,$3,'user',$4)",[q.actor.organization_id,q.actor.user_id,q.body.active?"user.activated":"user.deactivated",q.params.id]);await c.query("COMMIT");r.json({user:x.rows[0]});}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}}catch(e){n(e);}});
app.post("/api/invitations/accept",requireDb,async(q,r,n)=>{const b=q.body||{};try{if(typeof b.workspace!=="string"||!/^[a-z0-9-]{1,48}$/.test(b.workspace)||typeof b.token!=="string"||!/^[A-Za-z0-9_-]{40,64}$/.test(b.token)||typeof b.email!=="string"||typeof b.password!=="string"||b.password.length<12||b.password.length>200)return r.status(400).json({error:"Check the invitation details. Passwords must be at least 12 characters."});const email=b.email.trim().toLowerCase();if(!/^[-.+\w]+@[-.\w]+\.[A-Za-z]{2,}$/.test(email)||email.length>254)return r.status(400).json({error:"Enter the email address the invitation was sent to."});const c=await db.connect();try{await c.query("BEGIN");const found=await c.query("SELECT i.id,i.organization_id,i.email,i.role,i.expires_at,o.slug FROM user_invitations i JOIN organizations o ON o.id=i.organization_id WHERE i.token_hash=$1 AND o.slug=$2 AND i.email=$3 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at>now() AND o.status<>'suspended' FOR UPDATE OF i",[hash(b.token),b.workspace,email]);if(!found.rowCount){await c.query("ROLLBACK");return r.status(410).json({error:"This invitation is invalid, expired, already used or revoked."});}const i=found.rows[0];const exists=await c.query("SELECT id FROM users WHERE organization_id=$1 AND email=$2",[i.organization_id,email]);if(exists.rowCount){await c.query("ROLLBACK");return r.status(409).json({error:"An account already exists for this email. Ask the owner for help."});}const u=await c.query("INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id",[i.organization_id,email,await pwHash(b.password),i.role]);await c.query("UPDATE user_invitations SET accepted_at=now() WHERE id=$1",[i.id]);await c.query("INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'invitation.accepted','user',$3)",[i.organization_id,u.rows[0].id,u.rows[0].id]);await c.query("COMMIT");r.status(201).json({ok:true,workspace:i.slug,email,role:i.role,message:"Account created. Sign in from the hotel workspace dashboard."});}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}}catch(e){n(e);}});
app.get("/api/admin/conversations/:id",requireDb,auth,async(q,r,n)=>{try{if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(q.params.id))return r.status(400).json({error:"Invalid conversation reference."});const x=await db.query("SELECT id,status,channel,started_at,last_message_at FROM conversations WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Conversation not found."});const m=await db.query("SELECT m.id,m.role,m.content,m.created_at FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.conversation_id=$1 AND c.organization_id=$2 ORDER BY m.created_at DESC LIMIT 200",[q.params.id,q.actor.organization_id]);r.json({conversation:x.rows[0],messages:m.rows.reverse()});}catch(e){n(e);}});
app.delete("/api/admin/conversations/:id",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(q.params.id))return r.status(400).json({error:"Invalid conversation reference."});const c=await db.connect();try{await c.query("BEGIN");const found=await c.query("SELECT id FROM conversations WHERE id=$1 AND organization_id=$2 FOR UPDATE",[q.params.id,q.actor.organization_id]);if(!found.rowCount){await c.query("ROLLBACK");return r.status(404).json({error:"Conversation not found."});}await c.query("DELETE FROM conversations WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);await c.query("INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'conversation.deleted','conversation',$3)",[q.actor.organization_id,q.actor.user_id,q.params.id]);await c.query("COMMIT");r.json({ok:true});}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}}catch(e){n(e);}});
app.post("/api/admin/bookings/:id/reconcile-pms",requireDb,auth,role("owner","admin","staff"),integrationTestLimiter,async(q,r,n)=>{
 try{
  const booking=await db.query("SELECT state,pms_provider,pms_booking_id FROM hotel_bookings WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);
  if(!booking.rowCount)return r.status(404).json({error:"Booking not found."});
  const row=booking.rows[0];
  if(row.state!=="booking_pending"||!row.pms_provider||!row.pms_booking_id)return r.status(409).json({error:"Only a pending booking with a stored PMS reservation reference can be reconciled."});
  const connection=await db.query("SELECT mode,status,encrypted_credentials,scopes FROM pms_connections WHERE organization_id=$1 AND provider=$2",[q.actor.organization_id,row.pms_provider]);
  if(!connection.rowCount||connection.rows[0].mode!=="production"||connection.rows[0].status!=="connected")return r.status(409).json({error:"A connected production PMS account is required for reconciliation."});
  if(!Array.isArray(connection.rows[0].scopes)||!connection.rows[0].scopes.includes("booking:read"))return r.status(403).json({error:"The hotel's PMS connection is missing booking:read permission."});
  if(!pmsCredentialVault.configured)return r.status(503).json({error:"PMS credential encryption is not configured on the server."});
  const credentials=pmsCredentialVault.decrypt(connection.rows[0].encrypted_credentials);
  const lookup=await pmsRegistry.getBookingStatus(row.pms_provider,{bookingId:row.pms_booking_id},{credentials,organizationId:q.actor.organization_id});
  const result=await recordReconciledPmsOutcome(db,q.actor.organization_id,q.params.id,row.pms_provider,lookup);
  let auditRecorded=true;
  try{await audit(q.actor,"booking.pms_reconciled","booking",q.params.id);}catch(auditError){auditRecorded=false;console.error("PMS reconciliation audit write failed.");}
  r.json({bookingId:q.params.id,state:result.state,duplicate:result.duplicate===true,providerStatus:lookup.status,auditRecorded,notice:result.state==="confirmed"?"The PMS explicitly confirmed the matching reservation.":lookup.status==="not_found"?"The PMS did not find the stored reservation reference. The booking remains pending for staff investigation; Veyra will not submit another reservation automatically.":"The PMS still reports this reservation as pending; Veyra has not confirmed it."});
 }catch(e){
  if(e instanceof PmsIntegrationError)return r.status(e.status).json({error:e.message,code:e.code});
  if(e&&e.code&&["BOOKING_NOT_FOUND","PMS_RECONCILIATION_MISMATCH","PMS_ATTEMPT_NOT_RECONCILABLE","INVALID_PMS_RECONCILIATION","INVALID_PMS_REFERENCE"].includes(e.code))return r.status(e.status||409).json({error:e.message,code:e.code});
  console.error("PMS reservation reconciliation failed.");
  r.status(502).json({error:"The PMS reservation could not be safely reconciled. The booking remains unchanged unless the reconciliation transaction completed."});
 }
});

app.post("/api/admin/bookings/:id/reconcile-pms-by-key",requireDb,auth,role("owner","admin","staff"),integrationTestLimiter,async(q,r,n)=>{
 try{
  const booking=await db.query("SELECT state,pms_provider,pms_booking_id,idempotency_key FROM hotel_bookings WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);
  if(!booking.rowCount)return r.status(404).json({error:"Booking not found."});
  const row=booking.rows[0];
  if(row.state!=="booking_pending"||!row.pms_provider||row.pms_booking_id!==null||! /^[A-Za-z0-9_-]{12,100}$/.test(row.idempotency_key||""))return r.status(409).json({error:"Only a pending booking with its original request key and no PMS reference can use this recovery check."});
  const connection=await db.query("SELECT mode,status,encrypted_credentials,scopes FROM pms_connections WHERE organization_id=$1 AND provider=$2",[q.actor.organization_id,row.pms_provider]);
  if(!connection.rowCount||connection.rows[0].mode!=="production"||connection.rows[0].status!=="connected")return r.status(409).json({error:"A connected production PMS account is required for reconciliation."});
  if(!Array.isArray(connection.rows[0].scopes)||!connection.rows[0].scopes.includes("booking:read"))return r.status(403).json({error:"The hotel's PMS connection is missing booking:read permission."});
  if(!pmsCredentialVault.configured)return r.status(503).json({error:"PMS credential encryption is not configured on the server."});
  const credentials=pmsCredentialVault.decrypt(connection.rows[0].encrypted_credentials);
  const lookup=await pmsRegistry.getBookingByIdempotencyKey(row.pms_provider,{idempotencyKey:row.idempotency_key},{credentials,organizationId:q.actor.organization_id});
  const result=await recordReconciledPmsOutcomeByIdempotencyKey(db,q.actor.organization_id,q.params.id,row.pms_provider,{...lookup,idempotencyKey:row.idempotency_key});
  let auditRecorded=true;
  try{await audit(q.actor,"booking.pms_reconciled_by_key","booking",q.params.id);}catch(auditError){auditRecorded=false;console.error("PMS idempotency-key reconciliation audit write failed.");}
  r.json({bookingId:q.params.id,state:result.state,duplicate:result.duplicate===true,providerStatus:lookup.status,auditRecorded,notice:result.state==="confirmed"?"The PMS explicitly confirmed the reservation associated with the original request key.":lookup.status==="not_found"?"The PMS did not find a reservation for the original request key. The booking remains pending for staff investigation; Veyra will not submit another reservation.": "The PMS reports a matching reservation as pending. Its reference has been stored for a later status check; Veyra has not confirmed the stay."});
 }catch(e){
  if(e instanceof PmsIntegrationError)return r.status(e.status).json({error:e.message,code:e.code});
  if(e&&e.code&&["BOOKING_NOT_FOUND","PMS_RECONCILIATION_MISMATCH","PMS_ATTEMPT_NOT_RECONCILABLE","INVALID_PMS_RECONCILIATION","INVALID_PMS_REFERENCE"].includes(e.code))return r.status(e.status||409).json({error:e.message,code:e.code});
  console.error("PMS idempotency-key reconciliation failed.");
  r.status(502).json({error:"The PMS lookup could not be safely reconciled. The booking remains unchanged unless the reconciliation transaction completed."});
 }
});
app.get("/api/admin/bookings",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{
 try{
  const pagination=parseBookingListQuery(q.query);
  const result=await listHotelBookings({
   db,
   organizationId:q.actor.organization_id,
   ...pagination
  });
  const keyLookupProviders=new Set(pmsRegistry.list().filter(item=>item.capabilities.bookingLookupByIdempotencyKey).map(item=>item.id));
  r.json({...result,bookings:result.bookings.map(item=>({...item,pms_idempotency_lookup_available:keyLookupProviders.has(item.pms_provider)}))});
 }catch(e){
  if(e&&["INVALID_BOOKING_STATE_FILTER","INVALID_BOOKING_PAGINATION"].includes(e.code))return r.status(400).json({error:e.message});
  n(e);
 }
});
app.get("/api/admin/booking-attribution",requireDb,auth,role("owner","admin"),async(q,r,n)=>{
  try{
   const report=await getBookingAttributionReport({db,organizationId:q.actor.organization_id});
   r.json(report);
  }catch(e){
   if(e&&["BOOKING_ATTRIBUTION_NOT_CONFIGURED","INVALID_BOOKING_ATTRIBUTION_TENANT","INVALID_BOOKING_ATTRIBUTION_TIME","INVALID_BOOKING_ATTRIBUTION_RESULT"].includes(e.code))return r.status(e.status||500).json({error:e.message,code:e.code});
   n(e);
  }
 });
app.post("/api/admin/booking-change-requests/:id/review",requireDb,auth,role("owner","admin"),async(q,r,n)=>{
 try{
  const result=await reviewBookingChangeRequest(db,{organizationId:q.actor.organization_id,requestId:q.params.id,status:q.body?.status,staffNote:q.body?.staffNote,reviewedBy:q.actor.user_id});
  await audit(q.actor,"booking.change_reviewed","booking_change_request",result.id,{status:result.status});
  r.json({request:result,notice:"Review decision saved. The existing reservation and payment remain unchanged; no PMS cancellation, modification or refund was performed."});
 }catch(e){
  if(e&&e.code&&["INVALID_BOOKING_CHANGE_REVIEW","BOOKING_CHANGE_REQUEST_NOT_FOUND","BOOKING_CHANGE_REQUEST_ALREADY_REVIEWED","BOOKING_CHANGE_REVIEW_PERSISTENCE_FAILED"].includes(e.code))return r.status(e.status||400).json({error:e.message,code:e.code});
  n(e);
 }
});
app.get("/api/admin/booking-change-requests",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{
 try{const requests=await listBookingChangeRequests(db,q.actor.organization_id);r.json({requests});}catch(e){n(e);}
});
app.post("/api/admin/bookings/:id/change-requests",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{
 try{
  const result=await createBookingChangeRequest(db,{organizationId:q.actor.organization_id,bookingId:q.params.id,requestType:q.body?.requestType,reason:q.body?.reason,proposedCheckIn:q.body?.proposedCheckIn,proposedCheckOut:q.body?.proposedCheckOut,proposedRoomTypeId:q.body?.proposedRoomTypeId,createdBy:q.actor.user_id});
  await audit(q.actor,"booking.change_requested","booking_change_request",result.id);
  r.status(201).json({request:result,notice:"Request recorded for hotel review. The existing reservation remains unchanged; no cancellation, modification or refund has been sent to the PMS or payment provider."});
 }catch(e){
  if(e&&e.code&&["INVALID_BOOKING_CHANGE_REQUEST","BOOKING_NOT_FOUND","BOOKING_NOT_CONFIRMED","BOOKING_CHANGE_ALREADY_OPEN"].includes(e.code))return r.status(e.status||400).json({error:e.message,code:e.code});
  n(e);
 }
});
app.get("/api/admin/booking-notifications",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{
 try{const health=await getBookingNotificationHealth(db,q.actor.organization_id);r.json({notifications:health});}
 catch(e){n(e);}
});

app.post("/api/admin/booking-notifications/:notificationId/retry",requireDb,auth,role("owner","admin"),async(q,r,n)=>{
 try{
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(q.params.notificationId))return r.status(404).json({error:"Notification not found or not retryable."});
  const notification=await retryDeadLetterBookingNotification(db,{
   organizationId:q.actor.organization_id,
   notificationId:q.params.notificationId,
   actorUserId:q.actor.user_id
  });
  if(!notification)return r.status(404).json({error:"Notification not found or not retryable."});
  r.json({notification});
 }catch(e){n(e);}
});
app.post("/api/admin/booking-notifications/process",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{
 try{const result=await processBookingNotifications(q.actor.organization_id);r.json(result);}
 catch(e){n(e);}
});
app.get("/api/admin/overview",requireDb,auth,async(q,r,n)=>{try{const org=q.actor.organization_id;const [m,e,c]=await Promise.all([
 db.query("SELECT count(*) FILTER(WHERE started_at>=date_trunc('day',now()))::int AS conversations_today,count(*) FILTER(WHERE started_at>=now()-interval '7 days')::int AS conversations_7d,count(*) FILTER(WHERE status='resolved')::int AS resolved_total FROM conversations WHERE organization_id=$1",[org]),
 db.query("SELECT count(*)::int AS open_escalations FROM escalations WHERE organization_id=$1 AND status<>'resolved'",[org]),
 db.query("SELECT c.id,c.status,c.channel,c.started_at,c.last_message_at,(SELECT left(content,180) FROM messages m WHERE m.conversation_id=c.id ORDER BY created_at DESC LIMIT 1) AS latest_message FROM conversations c WHERE c.organization_id=$1 ORDER BY c.last_message_at DESC LIMIT 20",[org])]);
 r.json({metrics:{...m.rows[0],...e.rows[0]},conversations:c.rows});}catch(e){n(e);}});

app.get("/api/admin/insights",requireDb,auth,async(q,r,n)=>{try{const org=q.actor.organization_id;const [metrics,intents,handoffs,daily,knowledge,responseLatency,staffResponseLatency,staffWorkload]=await Promise.all([
 db.query("SELECT count(*)::int AS conversations_30d,count(*) FILTER(WHERE status='escalated')::int AS currently_escalated,count(*) FILTER(WHERE status='resolved')::int AS resolved_30d FROM conversations WHERE organization_id=$1 AND started_at>=now()-interval '30 days'",[org]),
 db.query("SELECT CASE WHEN m.content ~* '(book|booking|reservation|check.?in|check.?out)' THEN 'Bookings & stays' WHEN m.content ~* '(restaurant|breakfast|dinner|lunch|food|menu|bar)' THEN 'Dining' WHEN m.content ~* '(spa|massage|wellness|gym|pool)' THEN 'Spa & facilities' WHEN m.content ~* '(airport|taxi|transfer|transport|shuttle)' THEN 'Transport' WHEN m.content ~* '(room|suite|upgrade|bed|view)' THEN 'Rooms' WHEN m.content ~* '(policy|refund|cancel|cancellation|deposit|payment)' THEN 'Policies & payments' ELSE 'Other questions' END AS topic,count(DISTINCT m.conversation_id)::int AS conversations FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.organization_id=$1 AND c.started_at>=now()-interval '30 days' AND m.role='guest' GROUP BY topic ORDER BY conversations DESC,topic LIMIT 10",[org]),
 db.query("SELECT CASE WHEN e.reason ~* '(availability|available|sold.?out|fully booked)' THEN 'Availability unclear' WHEN e.reason ~* '(policy|refund|cancel|payment|charge)' THEN 'Policy or payment review' WHEN e.reason ~* '(booking|reservation|modify|change)' THEN 'Booking assistance' WHEN e.reason ~* '(complaint|problem|issue|damage|safety)' THEN 'Complaint or sensitive request' ELSE 'Other staff handoffs' END AS topic,count(*)::int AS count FROM escalations e WHERE e.organization_id=$1 AND e.created_at>=now()-interval '30 days' GROUP BY topic ORDER BY count DESC,topic LIMIT 8",[org]),
 db.query("SELECT to_char(date_trunc('day',started_at),'YYYY-MM-DD') AS day,count(*)::int AS conversations FROM conversations WHERE organization_id=$1 AND started_at>=now()-interval '30 days' GROUP BY date_trunc('day',started_at) ORDER BY date_trunc('day',started_at)",[org]),
 db.query("SELECT category,count(*)::int AS total_documents,count(*) FILTER(WHERE approved=true AND review_due_at IS NOT NULL AND review_due_at>=CURRENT_DATE)::int AS current_approved,count(*) FILTER(WHERE approved=false OR review_due_at IS NULL OR review_due_at<CURRENT_DATE)::int AS needs_review FROM knowledge_documents WHERE organization_id=$1 GROUP BY category ORDER BY category",[org]),
 db.query("SELECT count(*)::int AS measured_responses,round(avg(response_time_ms))::int AS average_ms,percentile_cont(0.5) WITHIN GROUP(ORDER BY response_time_ms)::int AS median_ms,percentile_cont(0.95) WITHIN GROUP(ORDER BY response_time_ms)::int AS p95_ms FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.organization_id=$1 AND m.role='assistant' AND m.response_time_ms IS NOT NULL AND m.created_at>=now()-interval '30 days'",[org]),
 db.query("SELECT count(*)::int AS measured_handoffs,round(avg(EXTRACT(EPOCH FROM (first_staff_response_at-created_at))*1000))::int AS average_ms,percentile_cont(0.5) WITHIN GROUP(ORDER BY EXTRACT(EPOCH FROM (first_staff_response_at-created_at))*1000)::int AS median_ms,percentile_cont(0.95) WITHIN GROUP(ORDER BY EXTRACT(EPOCH FROM (first_staff_response_at-created_at))*1000)::int AS p95_ms FROM escalations WHERE organization_id=$1 AND first_staff_response_at IS NOT NULL AND created_at>=now()-interval '30 days'",[org]),
  db.query("SELECT COALESCE(u.email,'Unassigned') AS staff_member,COALESCE(u.role,'unassigned') AS staff_role,count(*) FILTER(WHERE e.created_at>=now()-interval '30 days')::int AS handoffs_30d,count(*) FILTER(WHERE e.status IN ('open','claimed'))::int AS currently_open,count(*) FILTER(WHERE e.status='resolved' AND e.created_at>=now()-interval '30 days')::int AS resolved_30d FROM escalations e LEFT JOIN users u ON u.id=e.assigned_to AND u.organization_id=e.organization_id WHERE e.organization_id=$1 AND (e.created_at>=now()-interval '30 days' OR e.status IN ('open','claimed')) GROUP BY u.email,u.role,e.assigned_to ORDER BY currently_open DESC,handoffs_30d DESC,staff_member",[org])
]);
const knowledgeCoverage=intents.rows.map(row=>{
 const categoryMap={"Bookings & stays":["rooms","policies","general"],"Dining":["dining","general"],"Spa & facilities":["facilities","general"],"Transport":["transport","general"],"Rooms":["rooms","general"],"Policies & payments":["policies","general"],"Other questions":["general"]};
 const categories=categoryMap[row.topic]||["general"];
 const docs=knowledge.rows.filter(doc=>categories.includes(String(doc.category||"").toLowerCase()));
 return {topic:row.topic,guest_conversations:row.conversations,approved_documents:docs.reduce((n,x)=>n+Number(x.current_approved||0),0),documents_needing_review:docs.reduce((n,x)=>n+Number(x.needs_review||0),0)};
});
r.json({periodDays:30,metrics:metrics.rows[0],topics:intents.rows,handoffTopics:handoffs.rows,daily:daily.rows,knowledgeCoverage,responseLatency:responseLatency.rows[0],staffResponseLatency:staffResponseLatency.rows[0],staffWorkload:staffWorkload.rows});}catch(e){n(e);}});

app.get("/api/admin/offers",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("SELECT id,name,description,category,amount_minor,currency,status,availability_status,availability_verified_at,expires_at,updated_at FROM hotel_offers WHERE organization_id=$1 ORDER BY updated_at DESC",[q.actor.organization_id]);r.json({offers:x.rows});}catch(e){n(e);}});
function validateOfferInput(b){const categories=["dining","spa","transport","room_upgrade","experience"];const name=typeof b.name==="string"?b.name.trim():"",description=typeof b.description==="string"?b.description.trim():"",category=b.category,currency=typeof b.currency==="string"?b.currency.trim().toUpperCase():"",amount=Number(b.amount_minor),expires=typeof b.expires_at==="string"?Date.parse(b.expires_at):NaN,status=b.status||"paused",verify=b.verify_availability===true;if(name.length<2||name.length>120||description.length<5||description.length>400||!categories.includes(category)||!Number.isSafeInteger(amount)||amount<0||!/^[A-Z]{3}$/.test(currency)||!Number.isFinite(expires)||expires<=Date.now()||!["active","paused"].includes(status))return null;return{name,description,category,amount,currency,status,availability:verify?"available":"unknown",verifiedAt:verify?new Date().toISOString():null,expiresAt:new Date(expires).toISOString()};}
app.post("/api/admin/offers",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const data=validateOfferInput(q.body||{});if(!data)return r.status(400).json({error:"Check the offer details, price, currency, category and future expiry date."});const x=await db.query("INSERT INTO hotel_offers(organization_id,name,description,category,amount_minor,currency,status,availability_status,availability_verified_at,expires_at,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id,name,description,category,amount_minor,currency,status,availability_status,availability_verified_at,expires_at,updated_at",[q.actor.organization_id,data.name,data.description,data.category,data.amount,data.currency,data.status,data.availability,data.verifiedAt,data.expiresAt,q.actor.user_id]);await audit(q.actor,"offer.created","hotel_offer",x.rows[0].id);r.status(201).json({offer:x.rows[0]});}catch(e){n(e);}});
app.patch("/api/admin/offers/:id",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const data=validateOfferInput(q.body||{});if(!data)return r.status(400).json({error:"Check the offer details, price, currency, category and future expiry date."});const x=await db.query("UPDATE hotel_offers SET name=$1,description=$2,category=$3,amount_minor=$4,currency=$5,status=$6,availability_status=$7,availability_verified_at=$8,expires_at=$9,updated_by=$10,updated_at=now() WHERE id=$11 AND organization_id=$12 RETURNING id,name,description,category,amount_minor,currency,status,availability_status,availability_verified_at,expires_at,updated_at",[data.name,data.description,data.category,data.amount,data.currency,data.status,data.availability,data.verifiedAt,data.expiresAt,q.actor.user_id,q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Offer not found."});await audit(q.actor,"offer.updated","hotel_offer",q.params.id);r.json({offer:x.rows[0]});}catch(e){n(e);}});
app.post("/api/admin/offers/:id/verify",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("UPDATE hotel_offers SET availability_status='available',availability_verified_at=now(),updated_by=$1,updated_at=now() WHERE id=$2 AND organization_id=$3 AND status='active' AND expires_at>now() RETURNING id,availability_status,availability_verified_at,expires_at",[q.actor.user_id,q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Active, unexpired offer not found for this hotel."});await audit(q.actor,"offer.availability_verified","hotel_offer",q.params.id);r.json({offer:x.rows[0]});}catch(e){n(e);}});
app.delete("/api/admin/offers/:id",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const x=await db.query("UPDATE hotel_offers SET status='paused',availability_status='unknown',availability_verified_at=NULL,updated_by=$1,updated_at=now() WHERE id=$2 AND organization_id=$3 RETURNING id",[q.actor.user_id,q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Offer not found."});await audit(q.actor,"offer.archived","hotel_offer",q.params.id);r.json({archived:true});}catch(e){n(e);}});

app.get("/api/admin/offer-attributions",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{try{const x=await db.query("SELECT a.id,a.status,a.amount_minor,a.currency,a.notes,a.created_at,a.updated_at,o.name AS offer_name,o.category,o.currency AS offer_currency,o.amount_minor AS listed_amount_minor,c.id AS conversation_id FROM hotel_offer_attributions a JOIN hotel_offers o ON o.id=a.offer_id AND o.organization_id=a.organization_id JOIN conversations c ON c.id=a.conversation_id AND c.organization_id=a.organization_id WHERE a.organization_id=$1 ORDER BY a.created_at DESC LIMIT 200",[q.actor.organization_id]);const totals=await db.query("SELECT status,count(*)::int AS count,COALESCE(sum(amount_minor),0)::text AS amount_minor,currency FROM hotel_offer_attributions WHERE organization_id=$1 GROUP BY status,currency ORDER BY status",[q.actor.organization_id]);r.json({attributions:x.rows,totals:totals.rows});}catch(e){n(e);}});
app.patch("/api/admin/offer-attributions/:id",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{try{const status=q.body?.status,notes=typeof q.body?.notes==="string"?q.body.notes.trim():"";if(!["converted","not_converted"].includes(status)||notes.length>500)return r.status(400).json({error:"Choose converted or not converted and keep notes under 500 characters."});let amount=null,currency=null;if(status==="converted"){amount=Number(q.body?.amount_minor);currency=typeof q.body?.currency==="string"?q.body.currency.trim().toUpperCase():"";if(!Number.isSafeInteger(amount)||amount<0||!/^[A-Z]{3}$/.test(currency))return r.status(400).json({error:"A completed sale needs a valid actual amount and three-letter currency code."});}const x=await db.query("UPDATE hotel_offer_attributions SET status=$1,amount_minor=$2,currency=$3,notes=$4,marked_by=$5,updated_at=now() WHERE id=$6 AND organization_id=$7 RETURNING id,status,amount_minor,currency,notes,updated_at",[status,amount,currency,notes,q.actor.user_id,q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Offer enquiry not found."});await audit(q.actor,"offer_attribution."+status,"hotel_offer_attribution",q.params.id);r.json({attribution:x.rows[0]});}catch(e){n(e);}});
app.get("/api/admin/knowledge",requireDb,auth,async(q,r,n)=>{try{const x=await db.query("SELECT id,title,category,content,approved,source_reference,source_version,review_due_at,reviewed_at,updated_at FROM knowledge_documents WHERE organization_id=$1 ORDER BY updated_at DESC",[q.actor.organization_id]);r.json({documents:x.rows});}catch(e){n(e);}});
app.post("/api/admin/knowledge",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const b=q.body||{};if(typeof b.title!=="string"||b.title.trim().length<2||b.title.length>160||typeof b.content!=="string"||b.content.trim().length<5||b.content.length>12000)return r.status(400).json({error:"Valid title and content required."});const source=typeof b.source_reference==="string"?b.source_reference.trim():"";const due=b.review_due_at||null;if(source.length>1200||due!==null&&!isValidReviewDueDate(due))return r.status(400).json({error:"Check the source reference and review date."});if(b.approved!==undefined&&typeof b.approved!=="boolean")return r.status(400).json({error:"Approval must be true or false."});const approved=Boolean(b.approved);if(approved&&(!due||due<new Date().toISOString().slice(0,10)))return r.status(400).json({error:"Set a review date of today or later before approving hotel knowledge."});const x=await db.query("INSERT INTO knowledge_documents(organization_id,title,category,content,approved,source_reference,review_due_at,reviewed_at,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $5 THEN now() ELSE NULL END,$8) RETURNING id,title,category,content,approved,source_reference,review_due_at,reviewed_at,updated_at",[q.actor.organization_id,b.title.trim(),String(b.category||"general").slice(0,60),b.content.trim(),approved,source,due,q.actor.user_id]);const d=x.rows[0];await db.query("INSERT INTO knowledge_document_versions(organization_id,document_id,title,category,content,approved,source_reference,review_due_at,reviewed_at,source_version,changed_by,change_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'created')",[q.actor.organization_id,d.id,d.title,d.category,d.content,d.approved,d.source_reference,d.review_due_at,d.reviewed_at,d.source_version||"",q.actor.user_id]);await audit(q.actor,"knowledge.created","knowledge_document",d.id);r.status(201).json({document:d});}catch(e){n(e);}});app.patch("/api/admin/knowledge/:id",requireDb,auth,role("owner","admin"),async(q,r,n)=>{try{const body=q.body||{},keys=Object.keys(body);if(!keys.length||keys.some(k=>!["title","category","content","approved","source_reference","review_due_at"].includes(k)))return r.status(400).json({error:"Unsupported fields."});
 if(body.title!==undefined&&(typeof body.title!=="string"||body.title.trim().length<2||body.title.length>160))return r.status(400).json({error:"Title must be 2–160 characters."});
 if(body.category!==undefined&&(typeof body.category!=="string"||!body.category.trim()||body.category.length>60))return r.status(400).json({error:"Category must be 1–60 characters."});
 if(body.content!==undefined&&(typeof body.content!=="string"||body.content.trim().length<5||body.content.length>12000))return r.status(400).json({error:"Content must be 5–12,000 characters."});
 if(body.approved!==undefined&&typeof body.approved!=="boolean")return r.status(400).json({error:"Approval must be true or false."});
 if(body.source_reference!==undefined&&(typeof body.source_reference!=="string"||body.source_reference.trim().length>1200))return r.status(400).json({error:"Source reference must be 1,200 characters or fewer."});
 if(body.review_due_at!==undefined&&body.review_due_at!==null&&body.review_due_at!==""&&!isValidReviewDueDate(body.review_due_at))return r.status(400).json({error:"Review date must be a valid YYYY-MM-DD date."});
 const cur=await db.query("SELECT * FROM knowledge_documents WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);if(!cur.rowCount)return r.status(404).json({error:"Document not found."});const v={...cur.rows[0],...body};
 const contentChanged=["title","category","content","source_reference"].some(k=>body[k]!==undefined&&body[k]!==cur.rows[0][k]);
  const approved=contentChanged?false:Boolean(v.approved);const due=v.review_due_at||null;if(approved&&(!due||!isValidReviewDueDate(due)||due<new Date().toISOString().slice(0,10)))return r.status(400).json({error:"Set a review date of today or later before approving hotel knowledge."});const reviewedAt=approved?(body.approved===true?null:cur.rows[0].reviewed_at):null;const sourceContentChanged=body.content!==undefined&&body.content!==cur.rows[0].content;const sourceReference=sourceContentChanged&&body.source_reference===undefined?"":String(v.source_reference||"").trim();const sourceVersion=sourceContentChanged||body.source_reference!==undefined?"":(cur.rows[0].source_version||"");
 await db.query("INSERT INTO knowledge_document_versions(organization_id,document_id,title,category,content,approved,source_reference,review_due_at,reviewed_at,source_version,changed_by,change_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",[q.actor.organization_id,q.params.id,cur.rows[0].title,cur.rows[0].category,cur.rows[0].content,cur.rows[0].approved,cur.rows[0].source_reference,cur.rows[0].review_due_at,cur.rows[0].reviewed_at,cur.rows[0].source_version||"",q.actor.user_id,contentChanged?"edited":"approval_or_review_updated"]);
 const x=await db.query("UPDATE knowledge_documents SET title=$1,category=$2,content=$3,approved=$4,source_reference=$5,source_version=$6,review_due_at=$7,reviewed_at=CASE WHEN $4 THEN COALESCE($8,now()) ELSE NULL END,updated_by=$9,updated_at=now() WHERE id=$10 AND organization_id=$11 RETURNING id,title,category,content,approved,source_reference,source_version,review_due_at,reviewed_at,updated_at",[v.title,v.category,v.content,approved,sourceReference,sourceVersion,v.review_due_at||null,reviewedAt,q.actor.user_id,q.params.id,q.actor.organization_id]);await audit(q.actor,contentChanged&&cur.rows[0].approved?"knowledge.edited_unapproved":"knowledge.updated","knowledge_document",q.params.id);r.json({document:x.rows[0]});}catch(e){n(e);}});app.get("/api/admin/knowledge/:id/versions",requireDb,auth,async(q,r,n)=>{try{const exists=await db.query("SELECT id FROM knowledge_documents WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);if(!exists.rowCount)return r.status(404).json({error:"Document not found."});const x=await db.query("SELECT id,title,category,content,approved,source_reference,source_version,review_due_at,reviewed_at,change_type,created_at,changed_by FROM knowledge_document_versions WHERE document_id=$1 AND organization_id=$2 ORDER BY created_at DESC LIMIT 50",[q.params.id,q.actor.organization_id]);r.json({versions:x.rows});}catch(e){n(e);}});
app.delete("/api/admin/knowledge/:id",requireDb,auth,role("owner","admin"),async(q,r,n)=>{const c=await db.connect();try{await c.query("BEGIN");const found=await c.query("SELECT id FROM knowledge_documents WHERE id=$1 AND organization_id=$2 FOR UPDATE",[q.params.id,q.actor.organization_id]);if(!found.rowCount){await c.query("ROLLBACK");return r.status(404).json({error:"Document not found."});}await c.query("DELETE FROM knowledge_documents WHERE id=$1 AND organization_id=$2",[q.params.id,q.actor.organization_id]);await c.query("INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'knowledge.deleted','knowledge_document',$3)",[q.actor.organization_id,q.actor.user_id,q.params.id]);await c.query("COMMIT");r.json({ok:true});}catch(e){await c.query("ROLLBACK").catch(()=>{});n(e);}finally{c.release();}});
app.get("/api/admin/escalations",requireDb,auth,async(q,r,n)=>{try{const x=await db.query("SELECT e.id,e.reason,e.status,e.created_at,e.resolved_at,e.conversation_id,e.notification_status,e.notification_attempts,e.notification_last_attempt_at,e.first_staff_response_at,e.assigned_to,COALESCE(msg.recent_messages,'[]'::json) AS recent_messages FROM escalations e LEFT JOIN LATERAL (SELECT json_agg(recent ORDER BY recent.created_at ASC) AS recent_messages FROM (SELECT role,content,created_at FROM messages WHERE conversation_id=e.conversation_id ORDER BY created_at DESC LIMIT 8) recent) msg ON true WHERE e.organization_id=$1 ORDER BY e.created_at DESC LIMIT 100",[q.actor.organization_id]);r.json({escalations:x.rows});}catch(e){n(e);}});
app.post("/api/admin/escalations/:id/notify",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{try{const x=await db.query("SELECT e.id,e.reason,e.notification_status,e.notification_attempts,e.conversation_id,o.id AS organization_id,o.name,o.slug FROM escalations e JOIN organizations o ON o.id=e.organization_id WHERE e.id=$1 AND e.organization_id=$2",[q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Handoff not found."});const item=x.rows[0];if(item.notification_status==="delivered")return r.status(409).json({error:"The hotel notification was already delivered."});if(item.notification_attempts>=5)return r.status(429).json({error:"Notification retry limit reached. Use the hotel manual staff contact process."});const result=await notify({id:item.organization_id,name:item.name,slug:item.slug},item.conversation_id,item.reason);await db.query("UPDATE escalations SET notification_status=$1,notification_attempts=notification_attempts+CASE WHEN $2 THEN 1 ELSE 0 END,notification_last_attempt_at=CASE WHEN $2 THEN now() ELSE notification_last_attempt_at END WHERE id=$3 AND organization_id=$4",[result.status,result.configured,item.id,q.actor.organization_id]);await audit(q.actor,"escalation.notification_retry","escalation",item.id);r.json({notificationStatus:result.status,delivered:result.delivered,configured:result.configured});}catch(e){n(e);}});
app.post("/api/admin/escalations/:id/reply",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{const message=typeof q.body?.message==="string"?q.body.message.trim():"";if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(q.params.id))return r.status(400).json({error:"Invalid handoff reference."});if(!message||message.length>4000)return r.status(400).json({error:"Enter a staff reply under 4,000 characters."});const c=await db.connect();try{await c.query("BEGIN");const found=await c.query("SELECT id,conversation_id,status,created_at,first_staff_response_at FROM escalations WHERE id=$1 AND organization_id=$2 FOR UPDATE",[q.params.id,q.actor.organization_id]);if(!found.rowCount){await c.query("ROLLBACK");return r.status(404).json({error:"Handoff not found."});}if(found.rows[0].status==="resolved"){await c.query("ROLLBACK");return r.status(409).json({error:"This handoff is already resolved."});}await c.query("INSERT INTO messages(conversation_id,role,content) VALUES($1,'staff',$2)",[found.rows[0].conversation_id,message]);const updated=await c.query("UPDATE escalations SET first_staff_response_at=COALESCE(first_staff_response_at,now()),status=CASE WHEN status='open' THEN 'claimed' ELSE status END,assigned_to=COALESCE(assigned_to,$1) WHERE id=$2 AND organization_id=$3 RETURNING id,status,assigned_to,first_staff_response_at,created_at",[q.actor.user_id,q.params.id,q.actor.organization_id]);await c.query("UPDATE conversations SET last_message_at=now(),status='escalated' WHERE id=$1 AND organization_id=$2",[found.rows[0].conversation_id,q.actor.organization_id]);await c.query("INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'escalation.staff_reply_sent','escalation',$3)",[q.actor.organization_id,q.actor.user_id,q.params.id]);await c.query("COMMIT");const row=updated.rows[0];r.json({sent:true,escalation:row,firstResponseTimeMs:Math.max(0,Math.round(new Date(row.first_staff_response_at)-new Date(row.created_at)))});}catch(e){await c.query("ROLLBACK").catch(()=>{});n(e);}finally{c.release();}});
 app.patch("/api/admin/escalations/:id",requireDb,auth,role("owner","admin","staff"),async(q,r,n)=>{try{const s=q.body?.status;if(!["open","claimed","resolved"].includes(s))return r.status(400).json({error:"Invalid status."});
 const x=await db.query("UPDATE escalations SET status=$1,assigned_to=CASE WHEN $1='claimed' THEN $2 WHEN $1='open' THEN NULL ELSE assigned_to END,resolved_at=CASE WHEN $1='resolved' THEN now() ELSE NULL END WHERE id=$3 AND organization_id=$4 RETURNING id,status,assigned_to,resolved_at",[s,q.actor.user_id,q.params.id,q.actor.organization_id]);if(!x.rowCount)return r.status(404).json({error:"Escalation not found."});
 await db.query("UPDATE conversations SET status=$1 WHERE organization_id=$3 AND id=(SELECT conversation_id FROM escalations WHERE id=$2 AND organization_id=$3)",[s==="resolved"?"resolved":"escalated",q.params.id,q.actor.organization_id]);await audit(q.actor,"escalation."+s,"escalation",q.params.id);r.json({escalation:x.rows[0]});}catch(e){n(e);}});
app.get("/api/public/:slug/availability",async(q,r,n)=>{
 try{
  if(!db)return r.status(503).json({error:"Hotel platform is not configured.",availabilityStatus:"unknown"});
  const organization=await db.query("SELECT id,status FROM organizations WHERE slug=$1",[q.params.slug]);
  if(!organization.rowCount||organization.rows[0].status==="suspended")return r.status(404).json({error:"Hotel availability unavailable."});
  const result=await createAvailabilityQuotes({
   db,
   vault:pmsCredentialVault,
   pmsRegistry,
   organizationId:organization.rows[0].id,
   checkIn:q.query.checkIn,
   checkOut:q.query.checkOut,
   guestCount:q.query.guestCount===undefined?1:Number(q.query.guestCount)
  });
  if(result.status!=="checked")return r.status(503).json({availabilityStatus:"unknown",reason:result.reason,quotes:[]});
  r.json({availabilityStatus:"checked",checkedAt:result.checkedAt,quotes:result.quotes,reason:result.reason||null});
 }catch(e){
  if(e&&["INVALID_DATE_RANGE","DATE_RANGE_TOO_LARGE"].includes(e.code))return r.status(400).json({error:"Enter valid check-in and check-out dates."});
  if(e&&e.code==="INVALID_GUEST_COUNT")return r.status(400).json({error:"Guest count must be between 1 and 20."});
  n(e);
 }
});
app.post("/api/public/:slug/booking-requests",async(q,r,n)=>{
 try{
  if(!db)return r.status(503).json({error:"Hotel booking service is not configured."});
  if(process.env.GUEST_DATA_STORAGE_ENABLED!=="true")return r.status(503).json({error:"Guest data storage is disabled until the hotel has approved its privacy notice, retention period and data-processing terms."});
  if(q.body?.quoteAccepted!==true)return r.status(400).json({error:"Review and accept the room quote before sending a booking request.",code:"QUOTE_ACCEPTANCE_REQUIRED"});
  const organization=await db.query("SELECT id,name,slug,status FROM organizations WHERE slug=$1",[q.params.slug]);
  if(!organization.rowCount||organization.rows[0].status==="suspended")return r.status(404).json({error:"Hotel booking service unavailable."});
  const result=await createBookingRecordFromQuote(db,organization.rows[0].id,q.body||{});
  // Enqueue on both new and idempotent replay paths so a transient queue-write failure can be repaired by the guest retrying the same request key.
  await enqueueBookingNotification(db,organization.rows[0].id,result.bookingId);
  // Delivery is best-effort here; the durable queue preserves failures for retry.
  try{await processBookingNotifications(organization.rows[0].id);}catch{}
  const status=result.created?201:200;
  r.status(status).json({
   bookingId:result.bookingId,
   state:result.state,
   created:result.created,
   paymentStatus:"not_configured",
   checkoutAvailable:false,
   guestMessage:"Your booking request has been saved but is not confirmed. The hotel team must contact you to arrange payment and confirm availability.",
   ...(result.created?{
    currency:result.currency,
    totalAmountMinor:result.totalAmountMinor,
    depositAmountMinor:result.depositAmountMinor,
    balanceAmountMinor:result.balanceAmountMinor
   }:{})
  });
 }catch(e){
  const clientErrors=new Set(["INVALID_BOOKING_TENANT","INVALID_BOOKING_REQUEST","INVALID_GUEST_DETAILS","INVALID_GUEST_NAME","INVALID_GUEST_PHONE","INVALID_GUEST_EMAIL","BOOKING_IDEMPOTENCY_COLLISION","QUOTE_INVALID_OR_EXPIRED","QUOTE_ALREADY_USED","INVALID_STORED_QUOTE"]);
  if(clientErrors.has(e?.code))return r.status(e.status|| (e.code==="INVALID_BOOKING_TENANT"?400:409)).json({error:e.message,code:e.code});
  n(e);
 }
});
app.post("/api/public/:slug/chat",async(q,r,n)=>{
 try{if(!db)return r.status(503).json({error:"Hotel platform is not configured."});const releaseGate=await readinessSnapshot();if(!releaseGate.readyForPilot)return r.status(503).json({error:"Hotel pilot release gates are not all verified. Please contact hotel staff.",readyForPilot:false});const msg=q.body?.message;if(typeof msg!=="string"||!msg.trim()||msg.length>4000)return r.status(400).json({error:"Enter a message under 4,000 characters."});
 const orgR=await db.query("SELECT id,name,slug,status FROM organizations WHERE slug=$1",[q.params.slug]);if(!orgR.rowCount||orgR.rows[0].status==="suspended")return r.status(404).json({error:"Assistant unavailable."});const org=orgR.rows[0];
 const [hotelIntegrations,hotelStorage]=await Promise.all([db.query("SELECT integration FROM organization_integration_checks WHERE organization_id=$1 AND verified_at>now()-interval '30 days'",[org.id]),db.query("SELECT 1 FROM organization_storage_connections WHERE organization_id=$1 AND status='connected' LIMIT 1",[org.id])]);
 const verifiedForHotel=new Set(hotelIntegrations.rows.map(x=>x.integration));
 if(!verifiedForHotel.has("ai_provider")||!verifiedForHotel.has("staff_webhook"))return r.status(503).json({error:"This hotel's AI and staff notification integrations must be verified in its setup dashboard before guest chat is enabled."});
 if(!hotelStorage.rowCount)return r.status(503).json({error:"This hotel must connect and authorize its own storage provider before guest chat is enabled."});
 const docs=await loadApprovedKnowledge(db,org.id);if(!docs.rowCount)return r.status(503).json({error:"No hotel information has been approved. Please contact the hotel team."});if(process.env.GUEST_DATA_STORAGE_ENABLED!=="true")return r.status(503).json({error:"Guest data storage is disabled until the hotel has approved its privacy notice, retention period and data-processing terms."});if(!ai)return r.status(503).json({error:"Live AI is not configured. Please contact the hotel team."});const liveDocuments=await resolveLiveApprovedKnowledge({db,organizationId:org.id,documents:docs.rows,reader:storageKnowledgeReader});if(!liveDocuments.length)return r.status(503).json({error:"The hotel's approved information is being checked. Please contact the front desk for assistance."});
 const currentOffers=await db.query("SELECT id,name,description,category,amount_minor,currency,status,availability_status,availability_verified_at,expires_at FROM hotel_offers WHERE organization_id=$1 AND status='active' AND availability_status='available' AND availability_verified_at>now()-interval '15 minutes' AND expires_at>now() ORDER BY updated_at DESC LIMIT 30",[org.id]);const matchedOffers=selectRelevantOffers({message:msg,offers:currentOffers.rows.map(o=>({id:o.id,name:o.name,description:o.description,category:o.category,amountMinor:Number(o.amount_minor),currency:o.currency,status:o.status,availabilityStatus:o.availability_status,availabilityVerifiedAt:o.availability_verified_at?.toISOString?.()||String(o.availability_verified_at),expiresAt:o.expires_at?.toISOString?.()||String(o.expires_at)}))});const knowledge=liveDocuments.map(d=>"["+d.category+"] "+d.title+"\n"+d.content).join("\n\n").slice(0,26000)+"\n\n[VERIFIED HOTEL OFFERS]\n"+buildOfferContext(matchedOffers);const flag=escalate(msg);
 const requestedConversation=q.body?.conversationId,requestedToken=q.body?.conversationToken;
 if(requestedConversation!==undefined&&requestedConversation!==null&&requestedConversation!==""&&(typeof requestedConversation!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedConversation)))return r.status(400).json({error:"Invalid conversation reference."});
 if(requestedConversation&&(typeof requestedToken!=="string"||!/^[A-Za-z0-9_-]{40,64}$/.test(requestedToken)))return r.status(400).json({error:"Conversation access token required."});
 let conversationId=null,history=[];
 if(requestedConversation){const existing=await db.query("SELECT id FROM conversations WHERE id=$1 AND organization_id=$2 AND guest_token_hash=$3",[requestedConversation,org.id,hash(requestedToken)]);if(!existing.rowCount)return r.status(404).json({error:"Conversation not found."});conversationId=existing.rows[0].id;const previous=await db.query("SELECT m.role,m.content FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.conversation_id=$1 AND c.organization_id=$2 AND m.role IN ('guest','assistant','staff') ORDER BY m.created_at DESC LIMIT 8",[conversationId,org.id]);history=previous.rows.reverse().map(m=>({role:m.role==="guest"?"user":"assistant",content:String(m.content).slice(0,1500)}));}
 const guestToken=requestedConversation?requestedToken:crypto.randomBytes(32).toString("base64url");
 const aiStartedAt=process.hrtime.bigint();let resolvedAnswer;try{resolvedAnswer=await generateGuestSupportAnswer({ai,model:MODEL,hotelName:org.name,approvedKnowledge:knowledge,history,message:msg.trim()});}catch(error){console.error("Guest support AI request failed:",error.message);resolvedAnswer=createAiUnavailableAnswer();}const aiResponseTimeMs=Math.max(0,Math.min(2147483647,Number((process.hrtime.bigint()-aiStartedAt)/1000000n)));
 const reply=resolvedAnswer.reply;const flagHuman=resolvedAnswer.needsHuman;
 const c=await db.connect();let cid=conversationId,eid,createdEscalation=false,existingNotificationStatus="not_configured";try{await c.query("BEGIN");if(!cid){const x=await c.query("INSERT INTO conversations(organization_id,channel,status,guest_token_hash) VALUES($1,'website',$2,$3) RETURNING id",[org.id,flagHuman?"escalated":"open",hash(guestToken)]);cid=x.rows[0].id;}else{const locked=await c.query("SELECT id FROM conversations WHERE id=$1 AND organization_id=$2 AND guest_token_hash=$3 FOR UPDATE",[cid,org.id,hash(guestToken)]);if(!locked.rowCount){await c.query("ROLLBACK");return r.status(404).json({error:"Conversation not found."});}}
 await c.query("INSERT INTO messages(conversation_id,role,content,response_time_ms) VALUES($1,'guest',$2,NULL),($1,'assistant',$3,$4)",[cid,msg.trim(),reply,aiResponseTimeMs]);for(const offer of matchedOffers){await c.query("INSERT INTO hotel_offer_attributions(organization_id,offer_id,conversation_id,status) VALUES($1,$2,$3,'enquiry') ON CONFLICT(organization_id,offer_id,conversation_id) DO NOTHING",[org.id,offer.id,cid]);}await c.query("UPDATE conversations SET last_message_at=now(),status=CASE WHEN $2 THEN 'escalated' WHEN status='resolved' THEN 'open' ELSE status END WHERE id=$1 AND organization_id=$3",[cid,flagHuman,org.id]);
 if(flagHuman){const prior=await c.query("SELECT id,notification_status FROM escalations WHERE conversation_id=$1 AND organization_id=$2 AND status<>'resolved' ORDER BY created_at DESC LIMIT 1",[cid,org.id]);if(prior.rowCount){eid=prior.rows[0].id;existingNotificationStatus=prior.rows[0].notification_status;}else{const e=await c.query("INSERT INTO escalations(organization_id,conversation_id,reason) VALUES($1,$2,$3) RETURNING id",[org.id,cid,String(resolvedAnswer.handoffReason||"Staff review required").slice(0,300)]);eid=e.rows[0].id;createdEscalation=true;}}
 await c.query("COMMIT");}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
 const notice=createdEscalation?await notify(org,cid,String(resolvedAnswer.handoffReason||"Staff review required").slice(0,300)):{configured:existingNotificationStatus!=="not_configured",delivered:existingNotificationStatus==="delivered",status:flagHuman?existingNotificationStatus:"not_configured"};
 if(createdEscalation)await db.query("UPDATE escalations SET notification_status=$1,notification_attempts=notification_attempts+CASE WHEN $2 THEN 1 ELSE 0 END,notification_last_attempt_at=CASE WHEN $2 THEN now() ELSE notification_last_attempt_at END WHERE id=$3 AND organization_id=$4",[notice.status,notice.configured,eid,org.id]);
 r.json({reply,needsHuman:flagHuman,handoffConfigured:notice.configured,notificationDelivered:notice.delivered,notificationStatus:notice.status,conversationId:cid,conversationToken:guestToken,escalationId:eid||null});
 }catch(e){n(e);}
});
// Legacy prototype route is disabled when multi-tenant DB is active.
app.post("/api/chat",async(q,r)=>{
 if(db)return r.status(400).json({error:"Use /api/public/:slug/chat for tenant-specific support."});
 const msg=q.body?.message;if(typeof msg!=="string"||!msg.trim())return r.status(400).json({error:"Please enter a message."});if(msg.length>4000)return r.status(413).json({error:"Message too long."});if(q.body?.history!==undefined&&!Array.isArray(q.body.history))return r.status(400).json({error:"Conversation history must be a list."});
 const flag=escalate(msg);if(!ai)return r.status(503).json({error:"Live AI is not configured.",demo:true,needsHuman:flag,handoffConfigured:false});
 try{const faq=process.env.BUSINESS_FAQ||"No approved information.";const x=await ai.chat.completions.create({model:MODEL,temperature:0.1,response_format:{type:"json_object"},messages:[{role:"system",content:"Use only these approved facts: "+faq+". Never invent business facts or actions. If uncertain, request staff. Return JSON with reply, needsHuman, handoffReason."},{role:"user",content:msg.trim()}]});let d;try{d=JSON.parse(x.choices[0]?.message?.content||"");}catch{d={reply:"Please contact staff.",needsHuman:true};}r.json({reply:String(d.reply||"Please contact staff.").slice(0,4000),needsHuman:Boolean(d.needsHuman||flag),handoffConfigured:false,mode:"live-ai"});}catch(e){console.error("Legacy chat failed:",e.message);r.status(502).json({error:"Assistant temporarily unavailable.",needsHuman:true,handoffConfigured:false});}
});
function publicFile(file,type){return(_q,r)=>{r.type(type);r.sendFile(path.join(__dirname,file));};}
app.get("/",publicFile("index.html","html"));
app.get("/index.html",publicFile("index.html","html"));
app.get("/dashboard.html",publicFile("dashboard.html","html"));
app.get("/setup.html",publicFile("setup.html","html"));
app.get("/invite.html",publicFile("invite.html","html"));
app.get("/widget.js",publicFile("widget.js","javascript"));
app.use((e,_q,r,_n)=>{console.error("Veyra API error:",e?.message||"unknown");if(!r.headersSent)r.status(500).json({error:"Something went wrong. Please try again."});});
async function start(){if(db){await db.query(schema);await db.query("DELETE FROM sessions WHERE expires_at<now()");await db.query("DELETE FROM storage_oauth_states WHERE expires_at<now()");processBookingNotifications().catch(()=>{});const notificationWorker=setInterval(()=>{processBookingNotifications().catch(()=>{});},60000);notificationWorker.unref?.();}app.listen(PORT,"0.0.0.0",()=>console.log("Veyra listening on "+PORT+(db?" with PostgreSQL":" in demo mode")));}
start().catch(e=>{console.error("Startup failed:",e.message);process.exit(1);});