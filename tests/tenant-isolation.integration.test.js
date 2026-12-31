const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { encryptWebhookConfig } = require("../staff-webhook-security");

const databaseUrl = process.env.TEST_DATABASE_URL;
test("two hotel workspaces remain isolated across live API resources", { skip: !databaseUrl }, async (t) => {
  const pool = new Pool({ connectionString: databaseUrl });
  let child;
  let baseUrl;
  const webhookEncryptionKey = crypto.randomBytes(32).toString("base64");
  const password = "test-password-for-hotel-owner";

  async function freePort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  async function request(path, options = {}, session) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined && !Object.keys(headers).some(key => key.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
    if (session) {
      headers.cookie = session.cookie;
      if (options.method && !["GET", "HEAD"].includes(options.method)) {
        headers["X-CSRF-Token"] = session.csrfToken;
      }
    }
    return fetch(baseUrl + path, { ...options, headers });
  }

  async function login(slug, email) {
    const response = await request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ organizationSlug: slug, email, password })
    });
    assert.equal(response.status, 200, "each hotel's owner should be able to sign in");
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    const body = await response.json();
    assert.ok(cookie, "login should issue a session cookie");
    assert.ok(body.csrfToken, "login should issue a CSRF token");
    return { cookie, csrfToken: body.csrfToken };
  }

  t.after(async () => {
    if (child && child.exitCode === null) child.kill("SIGTERM");
    await pool.end();
  });

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  const bootstrapToken = crypto.randomBytes(24).toString("hex");
  const provisioningToken = crypto.randomBytes(24).toString("hex");
  child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      DATABASE_URL: databaseUrl,
      DATABASE_SSL: "false",
      OPENAI_API_KEY: "",
      BOOTSTRAP_TOKEN: bootstrapToken,
      PLATFORM_PROVISIONING_TOKEN: provisioningToken,
      STAFF_WEBHOOK_ENCRYPTION_KEY: webhookEncryptionKey,
      GUEST_DATA_STORAGE_ENABLED: "false",
      ALLOWED_ORIGINS: "http://localhost:3000"
    },
    stdio: "ignore"
  });

  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Database-backed Veyra server exited during startup");
    try {
      const response = await fetch(baseUrl + "/api/health");
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, "database-backed server should initialize its schema");
  const valueReportIndex = await pool.query(
    "SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname='escalations_org_created_idx'"
  );
  assert.equal(valueReportIndex.rowCount, 1, "schema bootstrap should create the tenant/time index used by value reports");
  assert.match(valueReportIndex.rows[0].indexdef, /organization_id, created_at DESC/i);


  const firstSetup = await request("/api/setup/organization", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Bootstrap-Token": bootstrapToken },
    body: JSON.stringify({ organizationName: "Hotel Alpha", email: "owner@alpha.test", password })
  });
  assert.equal(firstSetup.status, 201);
  const alpha = await pool.query("SELECT id,slug FROM organizations WHERE slug='hotel-alpha'");
  assert.equal(alpha.rowCount, 1);

  const deniedProvision = await request("/api/platform/organizations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ organizationName: "Hotel Beta", email: "owner@beta.test", password })
  });
  assert.equal(deniedProvision.status, 403, "additional hotel creation must require the platform provisioning secret");

  const provisionBeta = await request("/api/platform/organizations", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Platform-Provisioning-Token": provisioningToken },
    body: JSON.stringify({ organizationName: "Hotel Beta", email: "owner@beta.test", password })
  });
  assert.equal(provisionBeta.status, 201, "platform operator should be able to create another hotel workspace");
  const duplicateProvision = await request("/api/platform/organizations", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Platform-Provisioning-Token": provisioningToken },
    body: JSON.stringify({ organizationName: "Hotel Beta", email: "owner@other-beta.test", password })
  });
  assert.equal(duplicateProvision.status, 409, "duplicate hotel slugs must be rejected");

  const betaOrg = await pool.query("SELECT id,slug FROM organizations WHERE slug='hotel-beta'");
  const betaUser = await pool.query("SELECT id FROM users WHERE organization_id=$1 AND email='owner@beta.test'", [betaOrg.rows[0].id]);
  const alphaId = alpha.rows[0].id;
  const betaId = betaOrg.rows[0].id;
  await pool.query(
    "INSERT INTO organization_staff_webhooks(organization_id,encrypted_config,status) VALUES($1,$2,'configured'),($3,$4,'configured')",
    [
      alphaId,
      encryptWebhookConfig({ url: "https://alpha.example.test/veyra", secret: "alpha-signing-secret-for-integration-test" }, webhookEncryptionKey),
      betaId,
      encryptWebhookConfig({ url: "https://beta.example.test/veyra", secret: "beta-signing-secret-for-integration-test" }, webhookEncryptionKey)
    ]
  );
  const alphaUser = await pool.query("SELECT id FROM users WHERE organization_id=$1 AND email='owner@alpha.test'", [alphaId]);
  const alphaDoc = await pool.query(
    "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,updated_by) VALUES($1,'Alpha breakfast','food','Alpha serves breakfast at 7am.',true,$2) RETURNING id",
    [alphaId, alphaUser.rows[0].id]
  );
  const betaDoc = await pool.query(
    "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,updated_by) VALUES($1,'Beta breakfast','food','Beta serves breakfast at 8am.',true,$2) RETURNING id",
    [betaId, betaUser.rows[0].id]
  );
  const alphaRelatedDoc = await pool.query(
    "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,source_reference,updated_by) VALUES($1,'Alpha dining policy','food','Alpha dining policy details.',true,'Alpha handbook',$2) RETURNING id",
    [alphaId, alphaUser.rows[0].id]
  );
  await pool.query(
    "INSERT INTO knowledge_document_versions(organization_id,document_id,title,category,content,approved,changed_by) VALUES($1,$2,'Alpha breakfast','food','Alpha serves breakfast at 7am.',true,$3)",
    [alphaId, alphaDoc.rows[0].id, alphaUser.rows[0].id]
  );
  await pool.query(
    "INSERT INTO organization_settings(organization_id,website_url,support_email) VALUES($1,'https://alpha.test','alpha@alpha.test'),($2,'https://beta.test','beta@beta.test')",
    [alphaId, betaId]
  );
  const alphaConversation = await pool.query(
    "INSERT INTO conversations(organization_id,status) VALUES($1,'escalated') RETURNING id",
    [alphaId]
  );
  const betaConversation = await pool.query(
    "INSERT INTO conversations(organization_id,status) VALUES($1,'open') RETURNING id",
    [betaId]
  );
  await pool.query(
    "INSERT INTO messages(conversation_id,role,content) VALUES($1,'guest','Private Alpha guest message'),($2,'guest','Private Beta guest message')",
    [alphaConversation.rows[0].id, betaConversation.rows[0].id]
  );
  const alphaAssistantMessage = await pool.query(
    "INSERT INTO messages(conversation_id,role,content) VALUES($1,'assistant','Breakfast is served at 7am.') RETURNING id",
    [alphaConversation.rows[0].id]
  );
  await pool.query(
    "INSERT INTO message_knowledge_evidence(organization_id,message_id,knowledge_document_id,document_title,document_category,effective_from,effective_until,source_reference,evidence_quote) VALUES($1,$2,$3,'Alpha breakfast','food','2026-12-01','2027-12-31','Alpha handbook','Alpha serves breakfast at 7am.')",
    [alphaId, alphaAssistantMessage.rows[0].id, alphaDoc.rows[0].id]
  );
  const alphaEscalation = await pool.query(
    "INSERT INTO escalations(organization_id,conversation_id,reason) VALUES($1,$2,'Alpha private escalation') RETURNING id",
    [alphaId, alphaConversation.rows[0].id]
  );
  const betaEscalation = await pool.query(
    "INSERT INTO escalations(organization_id,conversation_id,reason) VALUES($1,$2,'Beta private escalation') RETURNING id",
    [betaId, betaConversation.rows[0].id]
  );
  await pool.query(
    "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type) VALUES($1,$2,'alpha.private_event','test'),($3,$4,'beta.private_event','test')",
    [alphaId, alphaUser.rows[0].id, betaId, betaUser.rows[0].id]
  );
  await pool.query(
    "INSERT INTO organization_storage_connections(organization_id,provider,workspace_reference,status) VALUES($1,'google_drive','alpha-drive','connected'),($2,'microsoft_sharepoint','beta-sharepoint','connected')",
    [alphaId, betaId]
  );
  await pool.query(
    "INSERT INTO storage_connections(organization_id,provider,account_email,encrypted_tokens,status) VALUES($1,'google','storage@alpha.test','encrypted-alpha-placeholder','connected'),($2,'microsoft','storage@beta.test','encrypted-beta-placeholder','connected')",
    [alphaId, betaId]
  );


  const alphaSession = await login("hotel-alpha", "owner@alpha.test");
  const betaSession = await login("hotel-beta", "owner@beta.test");

  // Revenue Intelligence offer health must be isolated by currency and hotel.
  const offerExpiry = "2027-12-31T00:00:00.000Z";
  const offerSeed = async (organizationId, name, currency, availabilityStatus, verifiedAt) => pool.query(
    "INSERT INTO hotel_offers(organization_id,name,description,category,amount_minor,currency,status,availability_status,availability_verified_at,expires_at) VALUES($1,$2,'Integration test offer','experience',10000,$3,'active',$4,$5,$6) RETURNING id",
    [organizationId,name,currency,availabilityStatus,verifiedAt,offerExpiry]
  );
  await offerSeed(alphaId,"Alpha EUR stale","EUR","unknown",null);
  await offerSeed(alphaId,"Alpha EUR fresh","EUR","available",new Date());
  await offerSeed(alphaId,"Alpha GBP fresh","GBP","available",new Date());
  await offerSeed(betaId,"Beta EUR stale","EUR","unknown",null);
  await pool.query(
    "INSERT INTO hotel_offer_attributions(organization_id,offer_id,conversation_id,status,amount_minor,currency) SELECT $1,o.id,$2,'converted',7500,'EUR' FROM hotel_offers o WHERE o.organization_id=$1 AND o.name='Alpha EUR fresh'",
    [alphaId,alphaConversation.rows[0].id]
  );
  await pool.query(
    "INSERT INTO hotel_offer_attributions(organization_id,offer_id,conversation_id,status,created_at) SELECT $1,o.id,$2,'enquiry',now()-interval '25 hours' FROM hotel_offers o WHERE o.organization_id=$1 AND o.name='Beta EUR stale'",
    [betaId,betaConversation.rows[0].id]
  );
  const saveRevenueTarget = (session,currency) => request("/api/admin/revenue-intelligence", {
    method:"PUT",
    body:JSON.stringify({period:"2026-12",currency,actualRevenue:"65000",achievableRevenue:"100000",actualSource:"Integration test finance report",estimateBasis:"Integration test capacity estimate"})
  },session);
  for (const [session,currency] of [[alphaSession,"EUR"],[alphaSession,"GBP"],[betaSession,"EUR"]]) {
    const saved=await saveRevenueTarget(session,currency);
    assert.equal(saved.status,200,"valid currency-specific revenue targets should save");
  }
  const savePrecisionTarget=(currency,actualRevenue,achievableRevenue)=>request("/api/admin/revenue-intelligence",{
    method:"PUT",body:JSON.stringify({period:"2026-12",currency,actualRevenue,achievableRevenue,actualSource:"Integration test finance report",estimateBasis:"Integration test currency precision check"})
  },alphaSession);
  const jpyTargetResponse=await savePrecisionTarget("JPY","1200","2000");
  assert.equal(jpyTargetResponse.status,200,"zero-decimal currencies should accept whole-unit revenue");
  const jpyTarget=(await jpyTargetResponse.json()).record;
  assert.equal(jpyTarget.actual_revenue_minor,"1200","JPY should store zero-decimal minor units");
  const jpyFractionRejected=await savePrecisionTarget("JPY","1200.50","2000");
  assert.equal(jpyFractionRejected.status,400,"JPY should reject fractional minor units");
  const kwdTargetResponse=await savePrecisionTarget("KWD","1.234","2.000");
  assert.equal(kwdTargetResponse.status,200,"three-decimal currencies should preserve thousandths");
  const kwdTarget=(await kwdTargetResponse.json()).record;
  assert.equal(kwdTarget.actual_revenue_minor,"1234","KWD should store three-decimal minor units");
  const kwdExcessPrecision=await savePrecisionTarget("KWD","1.2345","2.000");
  assert.equal(kwdExcessPrecision.status,400,"KWD should reject more than three fractional digits");
  const alphaRevenueResponse=await request("/api/admin/revenue-intelligence",{},alphaSession);
  assert.equal(alphaRevenueResponse.status,200);
  const alphaRevenue=await alphaRevenueResponse.json();
  const alphaEuro=alphaRevenue.reports.find(report=>report.currency==="EUR");
  const alphaPound=alphaRevenue.reports.find(report=>report.currency==="GBP");
  assert.ok(alphaEuro&&alphaPound,"Alpha should receive separate EUR and GBP reports");
  assert.equal(alphaEuro.activeOffers,2,"EUR report must count only Alpha's active EUR offers");
  assert.equal(alphaEuro.staleOffers,1,"EUR report must count only Alpha's stale EUR offers");
  assert.equal(alphaPound.activeOffers,1,"GBP report must not inherit EUR offer counts");
  assert.equal(alphaPound.staleOffers,0,"GBP report must not inherit EUR stale offers");
  const betaRevenueResponse=await request("/api/admin/revenue-intelligence",{},betaSession);
  assert.equal(betaRevenueResponse.status,200);
  const betaRevenue=await betaRevenueResponse.json();
  assert.equal(betaRevenue.reports.length,1,"Beta must not see Alpha's revenue currencies");
  assert.equal(betaRevenue.reports[0].currency,"EUR");
  assert.equal(betaRevenue.reports[0].activeOffers,1,"Beta's offer health must remain tenant-scoped");
  assert.equal(betaRevenue.reports[0].staleOffers,1,"Beta's stale offers must not be combined with Alpha's");

  const recoveryPayload={
    period:"2026-12",currency:"EUR",recommendationId:"review-offer-conversion",
    title:"Review Alpha offer conversion",detail:"Review the guest offer journey and staff follow-up.",
    evidence:"Three conversions from twenty enquiries in this reporting period.",evidenceStrength:"Recorded enquiry and conversion counts",priority:"high",dueAt:"2027-01-15",assignedTo:alphaUser.rows[0].id
  };
  const createdActionResponse=await request("/api/admin/revenue-recovery/actions",{
    method:"POST",body:JSON.stringify(recoveryPayload)
  },alphaSession);
  assert.equal(createdActionResponse.status,201,"Alpha owner should be able to create a tracked recovery action");
  const createdAction=(await createdActionResponse.json()).action;
  assert.equal(createdAction.status,"pending");
  assert.equal(createdAction.currency,"EUR");
  assert.equal(createdAction.assigned_to,alphaUser.rows[0].id,"action owner must be a user from the same hotel");
  assert.equal(createdAction.evidence_strength,"Recorded enquiry and conversion counts","evidence strength must be stored with the action snapshot");
  const crossTenantAssignee=await request("/api/admin/revenue-recovery/actions",{
    method:"POST",body:JSON.stringify({...recoveryPayload,assignedTo:alphaUser.rows[0].id,title:"Invalid cross-tenant assignment"})
  },betaSession);
  assert.equal(crossTenantAssignee.status,400,"a hotel cannot assign an action to another hotel's user");
  const incompleteCompletion=await request("/api/admin/revenue-recovery/actions/"+createdAction.id,{
    method:"PATCH",body:JSON.stringify({status:"completed",outcomeNote:"",dueAt:"2027-01-15"})
  },alphaSession);
  assert.equal(incompleteCompletion.status,400,"completion must require an outcome note");
  const completedActionResponse=await request("/api/admin/revenue-recovery/actions/"+createdAction.id,{
    method:"PATCH",body:JSON.stringify({status:"completed",outcomeNote:"Reviewed the offer journey; staff follow-up is now documented.",dueAt:"2027-01-15"})
  },alphaSession);
  assert.equal(completedActionResponse.status,200,"Alpha owner should be able to record an action outcome");
  const completedAction=(await completedActionResponse.json()).action;
  assert.equal(completedAction.status,"completed");
  assert.ok(completedAction.completed_at,"completed action should record completion time");
  const betaCannotReadRecoveryActions=await request("/api/admin/revenue-recovery",{},betaSession);
  assert.equal(betaCannotReadRecoveryActions.status,200);
  const betaRecovery=(await betaCannotReadRecoveryActions.json());
  assert.equal(betaRecovery.actions.length,0,"Beta must not see Alpha recovery actions");
  assert.equal(betaRecovery.outcomes.length,1,"Beta should see only its own currency outcome summary");
  assert.equal(betaRecovery.categoryOutcomes.length,1,"Beta category outcomes must remain tenant-scoped");
  assert.equal(betaRecovery.outcomes[0].awaiting_over_24h,1,"aged unresolved enquiry should be flagged without being called lost revenue");
  const betaCannotUpdateAlphaAction=await request("/api/admin/revenue-recovery/actions/"+createdAction.id,{
    method:"PATCH",body:JSON.stringify({status:"dismissed",outcomeNote:"Not applicable",dueAt:null})
  },betaSession);
  assert.equal(betaCannotUpdateAlphaAction.status,404,"another tenant cannot update Alpha's recovery action");
  const alphaRecoveryResponse=await request("/api/admin/revenue-recovery",{},alphaSession);
  assert.equal(alphaRecoveryResponse.status,200);
  const alphaRecovery=(await alphaRecoveryResponse.json());
  assert.equal(alphaRecovery.actions.length,1);
  assert.equal(alphaRecovery.actions[0].status,"completed");
  assert.equal(alphaRecovery.actions[0].assigned_to,alphaUser.rows[0].id,"action owner must remain visible to the owning hotel");
  assert.equal(alphaRecovery.categoryOutcomes.length,1,"Alpha should receive its own category-level offer outcomes");
  assert.equal(alphaRecovery.categoryOutcomes[0].category,"experience");
  assert.equal(alphaRecovery.categoryOutcomes[0].count,1);
  assert.equal(alphaRecovery.definitions.not_converted.includes("not a verified lost-revenue amount"),true);
  assert.ok(alphaRecovery.staffResponse,"staff handoff response metrics should be returned with explicit scope");


  const alphaTranscriptResponse = await request("/api/admin/conversations/" + alphaConversation.rows[0].id, {}, alphaSession);
  assert.equal(alphaTranscriptResponse.status, 200);
  const alphaEvidenceTranscript = await alphaTranscriptResponse.json();
  const assistantTranscriptMessage = alphaEvidenceTranscript.messages.find(message => message.role === "assistant");
  assert.equal(assistantTranscriptMessage.knowledge_evidence.length, 1);
  assert.equal(assistantTranscriptMessage.knowledge_evidence[0].title, "Alpha breakfast");
  assert.equal(assistantTranscriptMessage.knowledge_evidence[0].sourceReference, "Alpha handbook");
  assert.equal(String(assistantTranscriptMessage.knowledge_evidence[0].effectiveFrom).slice(0, 10), "2026-12-01");
  assert.equal(String(assistantTranscriptMessage.knowledge_evidence[0].effectiveUntil).slice(0, 10), "2027-12-31");
  const betaCannotReadAlphaTranscript = await request("/api/admin/conversations/" + alphaConversation.rows[0].id, {}, betaSession);
  assert.equal(betaCannotReadAlphaTranscript.status, 404, "conversation evidence must remain tenant-scoped");

  await pool.query(
    "INSERT INTO integration_health_events(organization_id,provider,event_type,status,error_code) VALUES($1,'google','file_list','success',''),($2,'microsoft','file_list','failure','provider_request_failed')",
    [alphaId, betaId]
  );
  await pool.query("UPDATE storage_connections SET last_sync_at=now()-interval '8 days' WHERE organization_id=$1 AND provider='google'", [alphaId]);
  await pool.query(
    "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,source_reference) VALUES($1,'Breakfast Hours','dining','Breakfast is served in the restaurant.',false,''),($1,' breakfast   hours ','Dining','Manager review required.',false,''),($2,'Breakfast Hours','dining','Private beta content.',false,'Beta handbook')",
    [alphaId, betaId]
  );
  const anonymousKnowledgeSummary = await request("/api/admin/knowledge/review-summary");
  assert.equal(anonymousKnowledgeSummary.status, 401);
  const alphaKnowledgeSummaryResponse = await request("/api/admin/knowledge/review-summary", {}, alphaSession);
  assert.equal(alphaKnowledgeSummaryResponse.status, 200);
  const alphaKnowledgeSummary = (await alphaKnowledgeSummaryResponse.json()).summary;
  assert.equal(alphaKnowledgeSummary.possibleDuplicateGroups, 1);
  assert.equal(alphaKnowledgeSummary.missingSource, 3, "includes the earlier Alpha breakfast document, which also has no source reference");
  assert.ok(!JSON.stringify(alphaKnowledgeSummary).includes("Manager review required."));
  const betaKnowledgeSummaryResponse = await request("/api/admin/knowledge/review-summary", {}, betaSession);
  assert.equal(betaKnowledgeSummaryResponse.status, 200);
  const betaKnowledgeSummary = (await betaKnowledgeSummaryResponse.json()).summary;
  assert.ok(!JSON.stringify(betaKnowledgeSummary).includes("Alpha breakfast"), "Beta review summary must not expose Alpha document titles");
  assert.ok(betaKnowledgeSummary.possibleDuplicates.every(group => !group.documentIds.includes(alphaDoc.rows[0].id)), "Beta duplicate candidates must not include Alpha document IDs");
  assert.equal(betaKnowledgeSummary.missingSource, 1, "only Beta's own document without a source is counted");
  const alphaImpactResponse = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/impact", {}, alphaSession);
  assert.equal(alphaImpactResponse.status, 200);
  const alphaImpact = await alphaImpactResponse.json();
  assert.equal(alphaImpact.candidates.length, 1, "same-category policy review should return the Alpha candidate");
  assert.equal(alphaImpact.candidates[0].id, alphaRelatedDoc.rows[0].id);
  assert.ok(!JSON.stringify(alphaImpact).includes("Beta breakfast"), "policy impact candidates must remain tenant-scoped");
  const betaImpactResponse = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/impact", {}, betaSession);
  assert.equal(betaImpactResponse.status, 404, "other tenants cannot inspect a document's policy impact");
  const alphaConflictsResponse = await request("/api/admin/knowledge/conflicts", {}, alphaSession);
  assert.equal(alphaConflictsResponse.status, 200);
  const alphaConflicts = await alphaConflictsResponse.json();
  assert.equal(alphaConflicts.conflicts.length, 1);
  assert.ok(!JSON.stringify(alphaConflicts).includes("Manager review required."), "conflict comparison must not expose document content");
  const betaConflictsResponse = await request("/api/admin/knowledge/conflicts", {}, betaSession);
  assert.equal(betaConflictsResponse.status, 200);
  const betaConflicts = await betaConflictsResponse.json();
  assert.ok(!JSON.stringify(betaConflicts).includes("Alpha breakfast"), "conflict comparison must remain tenant-scoped");
  assert.ok(betaConflicts.conflicts.every(group => group.documents.every(doc => ![alphaDoc.rows[0].id, alphaDoc.rows[1].id].includes(doc.id))), "Beta conflict candidates must not include Alpha document IDs");
  const effectiveDateUpdate = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id, { method: "PATCH", body: JSON.stringify({ effective_from: "2026-12-01", effective_until: "2027-12-31" }) }, alphaSession);
  assert.equal(effectiveDateUpdate.status, 200);
  const effectiveDateDocument = (await effectiveDateUpdate.json()).document;
  assert.equal(effectiveDateDocument.approved, false, "changing effective dates must revoke prior approval");
  assert.equal(String(effectiveDateDocument.effective_from).slice(0, 10), "2026-12-01");
  assert.equal(String(effectiveDateDocument.effective_until).slice(0, 10), "2027-12-31");
  const invalidEffectiveRange = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id, { method: "PATCH", body: JSON.stringify({ effective_from: "2027-12-31", effective_until: "2027-01-01" }) }, alphaSession);
  assert.equal(invalidEffectiveRange.status, 400, "reversed effective date ranges must be rejected");

  const anonymousSourceVerification = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/verify-source", { method: "POST" });
  assert.equal(anonymousSourceVerification.status, 401, "source verification must require authentication");
  const betaCannotVerifyAlphaSource = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/verify-source", { method: "POST" }, betaSession);
  assert.equal(betaCannotVerifyAlphaSource.status, 404, "source verification must be tenant-scoped");
  const missingSourceVerification = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/verify-source", { method: "POST" }, alphaSession);
  assert.equal(missingSourceVerification.status, 400, "a source reference is required before verification");
  await request("/api/admin/knowledge/" + alphaDoc.rows[0].id, { method: "PATCH", body: JSON.stringify({ source_reference: "Alpha operations handbook v3" }) }, alphaSession);
  const approveForSourceCheck = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id, { method: "PATCH", body: JSON.stringify({ approved: true }) }, alphaSession);
  assert.equal(approveForSourceCheck.status, 200);
  const verifiedSourceResponse = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/verify-source", { method: "POST" }, alphaSession);
  assert.equal(verifiedSourceResponse.status, 200);
  const verifiedSource = (await verifiedSourceResponse.json()).verification;
  assert.ok(verifiedSource.source_verified_at, "source verification timestamp must be recorded");
  assert.equal(verifiedSource.source_verified_by, alphaUser.rows[0].id, "verifier must be the authenticated manager");
  const sourceVerificationAudit = await pool.query("SELECT action,target_type,target_id FROM audit_logs WHERE organization_id=$1 AND actor_user_id=$2 AND action='knowledge.source_verified' AND target_id=$3", [alphaId, alphaUser.rows[0].id, alphaDoc.rows[0].id]);
  assert.equal(sourceVerificationAudit.rowCount, 1, "source verification must be audit logged");
  const sourceChange = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id, { method: "PATCH", body: JSON.stringify({ source_reference: "Alpha operations handbook v4" }) }, alphaSession);
  assert.equal(sourceChange.status, 200);
  const changedSourceDocument = (await sourceChange.json()).document;
  assert.equal(changedSourceDocument.approved, false, "source changes must revoke approval");
  assert.equal(changedSourceDocument.source_verified_at, null, "source changes must invalidate prior verification");
  assert.equal(changedSourceDocument.source_verified_by, null, "source changes must clear the prior verifier");
  await request("/api/admin/knowledge/" + alphaDoc.rows[0].id, { method: "PATCH", body: JSON.stringify({ source_reference: "Alpha operations handbook v5", review_due_at: "2020-01-01" }) }, alphaSession);
  const overdueSourceVerification = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/verify-source", { method: "POST" }, alphaSession);
  assert.equal(overdueSourceVerification.status, 409, "overdue knowledge must be reviewed before source verification");
  await request("/api/admin/knowledge/" + alphaDoc.rows[0].id, { method: "PATCH", body: JSON.stringify({ review_due_at: "2027-12-31", approved: true }) }, alphaSession);
  const reverifiedSourceResponse = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/verify-source", { method: "POST" }, alphaSession);
  assert.equal(reverifiedSourceResponse.status, 200, "a reviewed document can be source-verified again");


  await pool.query("UPDATE users SET role='staff' WHERE id=$1 AND organization_id=$2", [alphaUser.rows[0].id, alphaId]);
  try {
    const staffConflictsResponse = await request("/api/admin/knowledge/conflicts", {}, alphaSession);
    assert.equal(staffConflictsResponse.status, 403, "staff must not access manager-only knowledge conflict comparisons");
    const staffSourceVerification = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/verify-source", { method: "POST" }, alphaSession);
    assert.equal(staffSourceVerification.status, 403, "staff must not verify knowledge sources");
    const staffImpactReview = await request("/api/admin/knowledge/" + alphaDoc.rows[0].id + "/impact", {}, alphaSession);
    assert.equal(staffImpactReview.status, 403, "staff must not access manager-only policy impact review");
  } finally {
    await pool.query("UPDATE users SET role='owner' WHERE id=$1 AND organization_id=$2", [alphaUser.rows[0].id, alphaId]);
  }
  const anonymousHealth = await request("/api/admin/integration-health");
  assert.equal(anonymousHealth.status, 401, "integration health must require authentication");
  const alphaHealthResponse = await request("/api/admin/integration-health", {}, alphaSession);
  assert.equal(alphaHealthResponse.status, 200);
  const alphaHealth = await alphaHealthResponse.json();
  assert.ok(alphaHealth.items.some((x) => x.id === "staff_webhook" && x.status === "needs_verification"));
  assert.ok(alphaHealth.items.some((x) => x.id === "storage_google_drive" && x.status === "check_overdue"));
  assert.ok(!JSON.stringify(alphaHealth).includes("beta-sharepoint"));
  assert.equal(alphaHealth.recentEvents.length, 1);
  assert.equal(alphaHealth.recentEvents[0].provider, "google");
  assert.equal(alphaHealth.recentEvents[0].status, "success");
  const betaHealthResponse = await request("/api/admin/integration-health", {}, betaSession);
  assert.equal(betaHealthResponse.status, 200);
  const betaHealth = await betaHealthResponse.json();
  assert.ok(betaHealth.items.some((x) => x.id === "storage_microsoft_sharepoint"));
  assert.ok(!betaHealth.items.some((x) => x.id === "storage_google_drive"));
  assert.ok(!JSON.stringify(betaHealth).includes("alpha-drive"));
  assert.equal(betaHealth.recentEvents.length, 1);
  assert.equal(betaHealth.recentEvents[0].provider, "microsoft");
  assert.equal(betaHealth.recentEvents[0].status, "failure");
  assert.equal(betaHealth.recentEvents[0].errorCode, "provider_request_failed");

  await pool.query("UPDATE users SET role='staff' WHERE id=$1", [alphaUser.rows[0].id]);
  try {
    const staffHealth = await request("/api/admin/integration-health", {}, alphaSession);
    assert.equal(staffHealth.status, 403, "staff must not access owner/admin integration health");
  } finally {
    await pool.query("UPDATE users SET role='owner' WHERE id=$1", [alphaUser.rows[0].id]);
  }


  // Value reporting must enforce authentication, role policy and tenant isolation.
  const anonymousValueReport = await request("/api/admin/value-report?days=7");
  assert.equal(anonymousValueReport.status, 401);
  const invalidValuePeriod = await request("/api/admin/value-report?days=6", {}, alphaSession);
  assert.equal(invalidValuePeriod.status, 400);
  const invalidValuePeriodUpper = await request("/api/admin/value-report?days=91", {}, alphaSession);
  assert.equal(invalidValuePeriodUpper.status, 400);

  const reportSeeds = [
    [alphaId, alphaConversation.rows[0].id, -2, 12, 90],
    [alphaId, alphaConversation.rows[0].id, -3, 18, 120],
    [alphaId, alphaConversation.rows[0].id, -9, 24, 150],
    [alphaId, alphaConversation.rows[0].id, -10, 30, 180]
  ];
  for (const [orgId, conversationId, daysAgo, responseMinutes, resolutionMinutes] of reportSeeds) {
    await pool.query(
      "INSERT INTO escalations(organization_id,conversation_id,reason,created_at,first_staff_response_at,resolved_at,status) VALUES($1,$2,'Value report test handoff',now()+($3::int*interval '1 day'),now()+($3::int*interval '1 day')+($4::int*interval '1 minute'),now()+($3::int*interval '1 day')+($5::int*interval '1 minute'),'resolved')",
      [orgId, conversationId, daysAgo, responseMinutes, resolutionMinutes]
    );
  }
  await pool.query(
    "INSERT INTO escalations(organization_id,conversation_id,reason,created_at,first_staff_response_at,resolved_at,status) VALUES($1,$2,'Invalid timing test handoff',now()-interval '4 days',now()-interval '4 days 1 minute',now()-interval '4 days 2 minutes','resolved')",
    [alphaId, alphaConversation.rows[0].id]
  );
  const alphaValueReportResponse = await request("/api/admin/value-report?days=7", {}, alphaSession);
  assert.equal(alphaValueReportResponse.status, 200);
  const alphaValueReport = await alphaValueReportResponse.json();
  assert.equal(alphaValueReport.periodDays, 7);
  assert.equal(alphaValueReport.status, "evidence_attached");
  assert.equal(alphaValueReport.metricDefinitions.sampleCounts.currentMeasuredResponses, 2);
  assert.equal(alphaValueReport.metricDefinitions.sampleCounts.currentResolvedHandoffs, 2);
  assert.equal(alphaValueReport.metricDefinitions.sampleCounts.baselineMeasuredResponses, 2);
  assert.equal(alphaValueReport.metricDefinitions.sampleCounts.baselineResolvedHandoffs, 2);
  assert.ok(alphaValueReport.evidenceRefs.every(ref => ref.includes(alphaId)));
  assert.equal(JSON.stringify(alphaValueReport).includes("Beta private escalation"), false);

  const alphaCurrentEvidenceResponse = await request("/api/admin/value-report/evidence?days=7&period=current", {}, alphaSession);
  assert.equal(alphaCurrentEvidenceResponse.status, 200);
  const alphaCurrentEvidence = await alphaCurrentEvidenceResponse.json();
  assert.equal(alphaCurrentEvidence.records.length, 4, "evidence includes handoffs with incomplete or invalid measurements as well as measured records");
  assert.ok(alphaCurrentEvidence.records.every(record => typeof record.evidenceId === "string"));
  assert.equal(alphaCurrentEvidence.records.filter(record => Number.isFinite(record.firstResponseMinutes)).length, 2);
  assert.equal(alphaCurrentEvidence.records.filter(record => Number.isFinite(record.resolutionMinutes)).length, 2);
  assert.equal(JSON.stringify(alphaCurrentEvidence).includes("Private Alpha guest message"), false);
  assert.equal(JSON.stringify(alphaCurrentEvidence).includes("Alpha private escalation"), false);
  const evidenceAudit = await pool.query(
    "SELECT action,target_type,target_id FROM audit_logs WHERE organization_id=$1 AND actor_user_id=$2 AND action='value_report.evidence_viewed' ORDER BY created_at DESC LIMIT 1",
    [alphaId, alphaUser.rows[0].id]
  );
  assert.equal(evidenceAudit.rowCount, 1, "evidence access must be audited within the requesting tenant");
  assert.equal(evidenceAudit.rows[0].target_type, "value_report");
  assert.equal(evidenceAudit.rows[0].target_id, "current:7d");

  assert.equal(alphaCurrentEvidence.totalCount, 4);
  assert.equal(alphaCurrentEvidence.hasMore, false);
  const pagedEvidenceResponse = await request("/api/admin/value-report/evidence?days=7&period=current&limit=1&offset=0", {}, alphaSession);
  assert.equal(pagedEvidenceResponse.status, 200);
  const pagedEvidence = await pagedEvidenceResponse.json();
  assert.equal(pagedEvidence.records.length, 1);
  assert.equal(pagedEvidence.totalCount, 4);
  assert.equal(pagedEvidence.hasMore, true);

  const emptyPageResponse = await request("/api/admin/value-report/evidence?days=7&period=current&limit=1&offset=10000", {}, alphaSession);
  assert.equal(emptyPageResponse.status, 200);
  const emptyPage = await emptyPageResponse.json();
  assert.equal(emptyPage.records.length, 0);
  assert.equal(emptyPage.totalCount, 4);
  assert.equal(emptyPage.hasMore, false);

  const alphaBaselineEvidenceResponse = await request("/api/admin/value-report/evidence?days=7&period=baseline", {}, alphaSession);
  assert.equal(alphaBaselineEvidenceResponse.status, 200);
  assert.equal((await alphaBaselineEvidenceResponse.json()).records.length, 2);
  const betaEvidenceResponse = await request("/api/admin/value-report/evidence?days=7&period=current", {}, betaSession);
  assert.equal(betaEvidenceResponse.status, 200);
  const betaEvidence = await betaEvidenceResponse.json();
  assert.equal(betaEvidence.records.length, 1);
  assert.equal(JSON.stringify(betaEvidence).includes(alphaId), false);

  for (const query of ["days=6&period=current", "days=7&period=unknown", "days=7&period=current&limit=101", "days=7&period=current&offset=-1"]) {
    const invalidEvidence = await request("/api/admin/value-report/evidence?" + query, {}, alphaSession);
    assert.equal(invalidEvidence.status, 400);
  }
  await pool.query("UPDATE users SET role='staff' WHERE id=$1 AND organization_id=$2", [alphaUser.rows[0].id, alphaId]);
  try {
    const staffEvidence = await request("/api/admin/value-report/evidence?days=7&period=current", {}, alphaSession);
    assert.equal(staffEvidence.status, 403, "staff must not access owner/admin evidence records");
  } finally {
    await pool.query("UPDATE users SET role='owner' WHERE id=$1 AND organization_id=$2", [alphaUser.rows[0].id, alphaId]);
  }

  const betaValueReportResponse = await request("/api/admin/value-report?days=7", {}, betaSession);
  assert.equal(betaValueReportResponse.status, 200);
  const betaValueReport = await betaValueReportResponse.json();
  assert.equal(betaValueReport.status, "insufficient_data");
  assert.equal(betaValueReport.sample.currentHandoffs, 1);
  assert.equal(JSON.stringify(betaValueReport).includes("Alpha private escalation"), false);

  await pool.query("UPDATE users SET role='staff' WHERE id=$1 AND organization_id=$2", [alphaUser.rows[0].id, alphaId]);
  try {
    const staffValueReport = await request("/api/admin/value-report?days=7", {}, alphaSession);
    assert.equal(staffValueReport.status, 403, "staff must not access owner/admin value reports");
  } finally {
    await pool.query("UPDATE users SET role='owner' WHERE id=$1 AND organization_id=$2", [alphaUser.rows[0].id, alphaId]);
  }


  const normalizedAlphaSettings = await request("/api/admin/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ website_url: "https://alpha.test/", support_email: "alpha@alpha.test", timezone: "UTC", language: "en" })
  }, alphaSession);
  assert.equal(normalizedAlphaSettings.status, 200, "hotel profile should accept and normalize a trailing slash on the website origin: " + await normalizedAlphaSettings.clone().text());

  const alphaCors = await fetch(baseUrl + "/api/public/hotel-alpha/chat", { method: "OPTIONS", headers: { Origin: "https://alpha.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  const betaCors = await fetch(baseUrl + "/api/public/hotel-beta/chat", { method: "OPTIONS", headers: { Origin: "https://beta.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  const unknownCors = await fetch(baseUrl + "/api/public/hotel-alpha/chat", { method: "OPTIONS", headers: { Origin: "https://unregistered.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  const alphaToBetaCors = await fetch(baseUrl + "/api/public/hotel-beta/chat", { method: "OPTIONS", headers: { Origin: "https://alpha.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  const betaToAlphaCors = await fetch(baseUrl + "/api/public/hotel-alpha/chat", { method: "OPTIONS", headers: { Origin: "https://beta.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  assert.equal(alphaCors.headers.get("access-control-allow-origin"), "https://alpha.test", "Hotel Alpha's saved website origin should be allowed");
  assert.equal(betaCors.headers.get("access-control-allow-origin"), "https://beta.test", "Hotel Beta's saved website origin should be allowed");
  assert.equal(unknownCors.headers.get("access-control-allow-origin"), null, "unregistered websites must not be allowed");
  assert.equal(alphaToBetaCors.headers.get("access-control-allow-origin"), null, "Hotel Alpha's website must not be allowed to call Hotel Beta's guest API");
  assert.equal(betaToAlphaCors.headers.get("access-control-allow-origin"), null, "Hotel Beta's website must not be allowed to call Hotel Alpha's guest API");

  const alphaAiCheck = await request("/api/admin/integrations/test-ai", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, alphaSession);
  assert.equal(alphaAiCheck.status, 503, "missing provider key must be reported rather than pretending AI is verified");

  for (const [session, expectedSlug] of [
    [alphaSession, "hotel-alpha"],
    [betaSession, "hotel-beta"]
  ]) {
    const config = await request("/api/admin/integrations/staff-webhook", {}, session);
    assert.equal(config.status, 200);
    const body = await config.json();
    assert.equal(body.configured, true, expectedSlug + " should see only its own configured webhook status");
    assert.equal(body.encryptionReady, true);
    assert.equal(JSON.stringify(body).includes("signing-secret"), false, "API must not reveal webhook secrets");
    assert.equal(JSON.stringify(body).includes("example.test"), false, "API must not reveal private webhook URLs");
  }

  const rejectedLocalWebhook = await request("/api/admin/integrations/staff-webhook", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "http://127.0.0.1:8080/private", secret: "alpha-signing-secret-for-integration-test" })
  }, alphaSession);
  assert.equal(rejectedLocalWebhook.status, 400, "local and non-HTTPS webhook targets must be rejected");

  const crossTenantRemove = await request("/api/admin/integrations/staff-webhook", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: "{}"
  }, alphaSession);
  assert.equal(crossTenantRemove.status, 200);
  const alphaWebhookAfter = await request("/api/admin/integrations/staff-webhook", {}, alphaSession);
  const betaWebhookAfter = await request("/api/admin/integrations/staff-webhook", {}, betaSession);
  assert.equal((await alphaWebhookAfter.json()).configured, false, "Hotel Alpha should remove only its own webhook");
  assert.equal((await betaWebhookAfter.json()).configured, true, "Hotel Beta's webhook must remain untouched");

  for (const session of [alphaSession, betaSession]) {
    const onboarding = await request("/api/admin/onboarding", {}, session);
    assert.equal(onboarding.status, 200);
    const state = await onboarding.json();
    assert.equal(state.checks.find((item) => item.key === "handoff").done, false, "a configured endpoint is not verified until its signed test succeeds");
    assert.equal(state.checks.find((item) => item.key === "ai").done, false);
  }

  for (const [session, ownTitle, otherTitle, ownUrl, otherUrl, ownEmail, otherEmail, ownEvent, otherEvent, ownStorage, otherStorage] of [
    [alphaSession, "Alpha breakfast", "Beta breakfast", "https://alpha.test", "https://beta.test", "owner@alpha.test", "owner@beta.test", "alpha.private_event", "beta.private_event", "google", "microsoft"],
    [betaSession, "Beta breakfast", "Alpha breakfast", "https://beta.test", "https://alpha.test", "owner@beta.test", "owner@alpha.test", "beta.private_event", "alpha.private_event", "microsoft", "google"]
  ]) {
    const [knowledge, settings, users, audit, escalations, storage, overview] = await Promise.all([
      request("/api/admin/knowledge", {}, session),
      request("/api/admin/settings", {}, session),
      request("/api/admin/users", {}, session),
      request("/api/admin/audit", {}, session),
      request("/api/admin/escalations", {}, session),
      request("/api/admin/storage/connections", {}, session),
      request("/api/admin/overview", {}, session)
    ]);
    for (const response of [knowledge, settings, users, audit, escalations, storage, overview]) assert.equal(response.status, 200);
    const [k, s, u, a, e, st, o] = await Promise.all([
      knowledge.json(), settings.json(), users.json(), audit.json(), escalations.json(), storage.json(), overview.json()
    ]);
    assert.ok(k.documents.some((item) => item.title === ownTitle));
    assert.ok(!k.documents.some((item) => item.title === otherTitle));
    assert.equal(s.settings.website_url, ownUrl);
    assert.ok(u.users.some((item) => item.email === ownEmail));
    assert.ok(!u.users.some((item) => item.email === otherEmail));
    assert.ok(a.events.some((item) => item.action === ownEvent));
    assert.ok(!a.events.some((item) => item.action === otherEvent));
    assert.ok(e.escalations.some((item) => item.reason.includes(ownTitle.split(" ")[0])));
    assert.ok(!e.escalations.some((item) => item.reason.includes(otherTitle.split(" ")[0])));
    assert.ok(st.connections.some((item) => item.provider === ownStorage));
    assert.ok(!st.connections.some((item) => item.provider === otherStorage));
    assert.equal(o.conversations.length, 1);
    assert.ok(!JSON.stringify(o).includes("Private " + (ownTitle.startsWith("Alpha") ? "Beta" : "Alpha") + " guest message"));
  }

  const parallelOverview = await Promise.all(Array.from({ length: 12 }, (_, index) => {
    const isAlpha = index % 2 === 0;
    const session = isAlpha ? alphaSession : betaSession;
    return request("/api/admin/overview", {}, session).then(async (response) => ({
      isAlpha,
      status: response.status,
      body: await response.json()
    }));
  }));
  for (const result of parallelOverview) {
    assert.equal(result.status, 200, "both hotels should serve concurrent dashboard requests");
    assert.equal(result.body.conversations.length, 1);
    const payload = JSON.stringify(result.body);
    assert.ok(payload.includes(result.isAlpha ? "Breakfast is served at 7am." : "Private Beta guest message"));
    assert.ok(!payload.includes(result.isAlpha ? "Private Beta guest message" : "Private Alpha guest message"));
  }

  const crossTenantChecks = [
    ["GET", `/api/admin/knowledge/${alphaDoc.rows[0].id}/versions`, undefined, betaSession, 404],
    ["PATCH", `/api/admin/knowledge/${alphaDoc.rows[0].id}`, { content: "Attempted cross-hotel edit." }, betaSession, 404],
    ["DELETE", `/api/admin/knowledge/${alphaDoc.rows[0].id}`, undefined, betaSession, 404],
    ["GET", `/api/admin/conversations/${alphaConversation.rows[0].id}`, undefined, betaSession, 404],
    ["DELETE", `/api/admin/conversations/${alphaConversation.rows[0].id}`, undefined, betaSession, 404],
    ["PATCH", `/api/admin/escalations/${alphaEscalation.rows[0].id}`, { status: "resolved" }, betaSession, 404],
    ["PATCH", `/api/admin/users/${alphaUser.rows[0].id}`, { active: false }, betaSession, 404]
  ];
  for (const [method, path, body, session, expected] of crossTenantChecks) {
    const response = await request(path, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      ...(body ? { body: JSON.stringify(body) } : {})
    }, session);
    assert.equal(response.status, expected, `${method} ${path} must not cross hotel boundaries`);
  }

  const alphaTranscript = await request(`/api/admin/conversations/${alphaConversation.rows[0].id}`, {}, alphaSession);
  assert.equal(alphaTranscript.status, 200);
  assert.match((await alphaTranscript.text()), /Private Alpha guest message/);
  const betaTranscript = await request(`/api/admin/conversations/${alphaConversation.rows[0].id}`, {}, betaSession);
  assert.equal(betaTranscript.status, 404);
});
