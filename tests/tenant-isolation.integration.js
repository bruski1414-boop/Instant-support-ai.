import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import knowledgeLoader from "../hotel-knowledge.js";
const { loadApprovedKnowledge } = knowledgeLoader;
import pmsIntegration from "../pms-integration.js";
import bookingRepository from "../booking-repository.js";
import paymentWebhook from "../payment-webhook.js";
import bookingService from "../booking-service.js";
import bookingNotificationOutbox from "../booking-notification-outbox.js";
const { recordWebhookEvent } = pmsIntegration;
const { Pool } = pg;

if (process.env.CI !== "true" || process.env.VEYRA_TENANT_TEST_DATABASE !== "true") {
  throw new Error("Refusing to run tenant integration tests outside the dedicated CI test database.");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for tenant integration tests.");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false" ? false : undefined,
});
const tag = randomUUID().replace(/-/g, "").slice(0, 10);
const port = 31000 + Math.floor(Math.random() * 20000);
const baseUrl = `http://127.0.0.1:${port}`;
const token = `ci-provision-${randomUUID()}`;
const tenants = [
  { name: `Veyra Tenant A ${tag}`, email: `tenant-a-${tag}@example.test`, password: `A-long-test-password-${tag}`, message: `PRIVATE MESSAGE FOR TENANT A ${tag}` },
  { name: `Veyra Tenant B ${tag}`, email: `tenant-b-${tag}@example.test`, password: `B-long-test-password-${tag}`, message: `PRIVATE MESSAGE FOR TENANT B ${tag}` },
];
let child;
let childOutput = "";
let serverReady = false;

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Veyra server exited early. ${childOutput}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) {
        const body = await response.json();
        if (body.database === "connected") return;
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Veyra server did not become database-ready. ${childOutput}`);
}

async function provision(tenant) {
  const response = await fetch(`${baseUrl}/api/platform/organizations`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Platform-Provisioning-Token": token },
    body: JSON.stringify({
      organizationName: tenant.name,
      email: tenant.email,
      password: tenant.password,
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  tenant.slug = body.organization.slug;
}

async function login(tenant) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      organizationSlug: tenant.slug,
      email: tenant.email,
      password: tenant.password,
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  tenant.csrfToken = body.csrfToken;
  const setCookie = response.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0];
  assert.match(cookie, /^veyra_session=/, "login must issue the expected session cookie");
  return cookie;
}

async function seedConversation(tenant) {
  const org = await pool.query("SELECT id FROM organizations WHERE slug=$1", [tenant.slug]);
  assert.equal(org.rowCount, 1);
  const conversation = await pool.query(
    "INSERT INTO conversations(organization_id,channel,status) VALUES($1,'website','open') RETURNING id",
    [org.rows[0].id],
  );
  tenant.conversationId = conversation.rows[0].id;
  await pool.query(
    "INSERT INTO messages(conversation_id,role,content) VALUES($1,'guest',$2)",
    [tenant.conversationId, tenant.message],
  );
}

async function readTranscript(cookie, conversationId) {
  return fetch(`${baseUrl}/api/admin/conversations/${conversationId}`, {
    headers: { cookie },
  });
}

async function seedKnowledge(tenant) {
  const org = await pool.query("SELECT id FROM organizations WHERE slug=$1", [tenant.slug]);
  const title = "Private policy " + tenant.name;
  const privateContent = "PRIVATE KNOWLEDGE FOR " + tenant.name;
  const inserted = await pool.query("INSERT INTO knowledge_documents(organization_id,title,category,content,approved) VALUES($1,$2,'general',$3,false) RETURNING id", [org.rows[0].id, title, privateContent]);
  tenant.knowledgeId = inserted.rows[0].id;
  tenant.privateKnowledge = privateContent;
  tenant.approvedKnowledge = "APPROVED KNOWLEDGE FOR " + tenant.name;
  const approved = await pool.query("INSERT INTO knowledge_documents(organization_id,title,category,content,approved,review_due_at) VALUES($1,$2,'general',$3,true,CURRENT_DATE + INTERVAL '30 days') RETURNING id", [org.rows[0].id, "Approved policy " + tenant.name, tenant.approvedKnowledge]);
  tenant.approvedKnowledgeId = approved.rows[0].id;
  await pool.query("INSERT INTO knowledge_documents(organization_id,title,category,content,approved,review_due_at) VALUES($1,$2,'general',$3,true,CURRENT_DATE - INTERVAL '1 day')", [org.rows[0].id, "Expired policy " + tenant.name, "EXPIRED KNOWLEDGE FOR " + tenant.name]);
  await pool.query("INSERT INTO knowledge_document_versions(organization_id,document_id,title,category,content,approved,change_type) VALUES($1,$2,$3,'general',$4,false,'created')", [org.rows[0].id, tenant.knowledgeId, title, privateContent]);
}

async function readKnowledgeVersions(cookie, documentId) {
  return fetch(baseUrl + "/api/admin/knowledge/" + documentId + "/versions", { headers: { cookie } });
}

async function seedStorageConnection(tenant, provider) {
  const org = await pool.query("SELECT id FROM organizations WHERE slug=$1", [tenant.slug]);
  const organizationId = org.rows[0].id;
  const email = "storage-" + provider + "-" + tenant.email;
  const organizationProvider = provider === "google" ? "google_drive" : "microsoft_sharepoint";
  const scope = provider === "google" ? "drive.readonly" : "Files.Read.All";
  await pool.query(
    "INSERT INTO storage_connections(organization_id,provider,account_email,encrypted_tokens,status,connected_by) VALUES($1,$2,$3,'test-encrypted-token','connected',(SELECT id FROM users WHERE organization_id=$1 AND email=$4))",
    [organizationId, provider, email, tenant.email]
  );
  await pool.query(
    "INSERT INTO organization_storage_connections(organization_id,provider,workspace_reference,status,scopes,connected_by,connected_at,last_sync_status) VALUES($1,$2,$3,'connected',ARRAY[$4],(SELECT id FROM users WHERE organization_id=$1 AND email=$5),now(),'never')",
    [organizationId, organizationProvider, email, scope, tenant.email]
  );
}

async function seedOffer(tenant) {
  const org = await pool.query("SELECT id FROM organizations WHERE slug=$1", [tenant.slug]);
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const inserted = await pool.query(
    "INSERT INTO hotel_offers(organization_id,name,description,category,amount_minor,currency,status,availability_status,availability_verified_at,expires_at) VALUES($1,$2,$3,'spa',250000,'THB','active','available',now(),$4) RETURNING id",
    [org.rows[0].id, "Private spa offer " + tenant.name, "Only for " + tenant.name, expires]
  );
  tenant.offerId = inserted.rows[0].id;
}
async function seedOfferAttribution(tenant) {
  const inserted = await pool.query(
    "INSERT INTO hotel_offer_attributions(organization_id,offer_id,conversation_id,status) VALUES((SELECT id FROM organizations WHERE slug=$1),$2,$3,'enquiry') RETURNING id",
    [tenant.slug, tenant.offerId, tenant.conversationId]
  );
  tenant.attributionId = inserted.rows[0].id;
}
async function readStorageConnections(cookie) {
  return fetch(baseUrl + "/api/admin/storage/connections", { headers: { cookie } });
}

try {
  child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      DATABASE_SSL: "false",
      BOOTSTRAP_TOKEN: `bootstrap-${tag}`,
      PLATFORM_PROVISIONING_TOKEN: token,
      OPENAI_API_KEY: "",
      STAFF_WEBHOOK_URL: "",
      STAFF_WEBHOOK_SECRET: "",
      GUEST_DATA_STORAGE_ENABLED: "false",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { childOutput = (childOutput + chunk).slice(-5000); });
  await waitForServer();
  serverReady = true;

  for (const tenant of tenants) await provision(tenant);
  const [cookieA, cookieB] = await Promise.all(tenants.map(login));
  const pmsTestResponse = await fetch(baseUrl + "/api/admin/integrations/pms/sandbox/test", {
    method: "POST",
    headers: { cookie: cookieA, "content-type": "application/json", "X-CSRF-Token": tenants[0].csrfToken },
    body: "{}",
  });
  assert.equal(pmsTestResponse.status, 200, "tenant A owner can test the sandbox adapter");
  const pmsTestBody = await pmsTestResponse.json();
  assert.equal(pmsTestBody.mode, "sandbox");
  assert.equal(pmsTestBody.productionReady, false, "sandbox must never be represented as a production connection");
  const tenantBOrg = await pool.query("SELECT id FROM organizations WHERE slug=$1", [tenants[1].slug]);
  const tenantBUser = await pool.query("SELECT id FROM users WHERE organization_id=$1 AND email=$2", [tenantBOrg.rows[0].id, tenants[1].email]);
  await pool.query("INSERT INTO organization_pms_adapter_tests(organization_id,provider,mode,test_passed,tested_by) VALUES($1,'tenant-b-private-adapter','sandbox',true,$2)", [tenantBOrg.rows[0].id, tenantBUser.rows[0].id]);
  await pool.query("INSERT INTO pms_connections(organization_id,provider,mode,status,encrypted_credentials,scopes,connected_by,connected_at) VALUES($1,'tenant-b-private-adapter','sandbox','connected','test-ciphertext-not-a-secret',ARRAY['availability.read'],$2,now())", [tenantBOrg.rows[0].id, tenantBUser.rows[0].id]);
  const pmsAResponse = await fetch(baseUrl + "/api/admin/integrations/pms", { headers: { cookie: cookieA } });
  const pmsABody = await pmsAResponse.json();
  assert.equal(pmsAResponse.status, 200);
  assert.equal(pmsABody.tests.some(x => x.provider === "tenant-b-private-adapter"), false, "tenant A must not see tenant B PMS test records");
  assert.equal(pmsABody.connections.some(x => x.provider === "tenant-b-private-adapter"), false, "tenant A must not see tenant B PMS connection metadata");
  assert.equal(pmsABody.productionConnectionConfigured, false, "a sandbox connection must never be reported as production-ready");
  assert.equal(pmsABody.connections.some(x => Object.hasOwn(x, "encrypted_credentials")), false, "PMS credential ciphertext must never be exposed by the status API");
  const pmsBResponse = await fetch(baseUrl + "/api/admin/integrations/pms", { headers: { cookie: cookieB } });
  const pmsBBody = await pmsBResponse.json();
  assert.equal(pmsBResponse.status, 200);
  assert.equal(pmsBBody.tests.some(x => x.provider === "tenant-b-private-adapter"), true, "tenant B can see its own PMS test record");
  assert.equal(pmsBBody.connections.some(x => x.provider === "tenant-b-private-adapter"), true, "tenant B can see its own PMS connection metadata");
  const sandboxCredentialConnect = await fetch(baseUrl + "/api/admin/integrations/pms/sandbox/connect", {
    method: "POST",
    headers: { cookie: cookieA, "content-type": "application/json", "X-CSRF-Token": tenants[0].csrfToken },
    body: JSON.stringify({ credentials: { clientSecret: "not-used" } }),
  });
  assert.equal(sandboxCredentialConnect.status, 409, "the framework sandbox must not accept production hotel credentials");
  const crossPmsDisconnect = await fetch(baseUrl + "/api/admin/integrations/pms/tenant-b-private-adapter", {
    method: "DELETE",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
  });
  assert.equal(crossPmsDisconnect.status, 200);
  assert.equal((await crossPmsDisconnect.json()).disconnected, false, "tenant A cannot disconnect tenant B's PMS connection");
  const pmsBAfterCrossDisconnect = await fetch(baseUrl + "/api/admin/integrations/pms", { headers: { cookie: cookieB } });
  const pmsBAfterCrossDisconnectBody = await pmsBAfterCrossDisconnect.json();
  assert.equal(pmsBAfterCrossDisconnectBody.connections.some(x => x.provider === "tenant-b-private-adapter"), true, "tenant B's PMS connection must remain intact after tenant A's disconnect attempt");
  await Promise.all(tenants.map(seedConversation));
  await Promise.all(tenants.map(seedKnowledge));
  await Promise.all(tenants.map(seedOffer));
  await Promise.all(tenants.map(seedOfferAttribution));
  await Promise.all([
    seedStorageConnection(tenants[0], "google"),
    seedStorageConnection(tenants[0], "microsoft"),
    seedStorageConnection(tenants[1], "google"),
  ]);


  const offersAResponse = await fetch(baseUrl + "/api/admin/offers", { headers: { cookie: cookieA } });
  assert.equal(offersAResponse.status, 200, "tenant A must read its own offers");
  const offersABody = await offersAResponse.json();
  assert.equal(offersABody.offers.length, 1);
  assert.equal(offersABody.offers[0].id, tenants[0].offerId);
  assert.equal(JSON.stringify(offersABody).includes(tenants[1].name), false, "tenant A must not see tenant B offer data");
  const offersBResponse = await fetch(baseUrl + "/api/admin/offers", { headers: { cookie: cookieB } });
  assert.equal(offersBResponse.status, 200, "tenant B must read its own offers");
  const offersBBody = await offersBResponse.json();
  assert.equal(offersBBody.offers.length, 1);
  assert.equal(offersBBody.offers[0].id, tenants[1].offerId);
  const attributionAResponse = await fetch(baseUrl + "/api/admin/offer-attributions", { headers: { cookie: cookieA } });
  assert.equal(attributionAResponse.status, 200, "tenant A can view its revenue attribution");
  const attributionABody = await attributionAResponse.json();
  assert.equal(attributionABody.attributions.length, 1);
  assert.equal(attributionABody.attributions[0].id, tenants[0].attributionId);
  assert.equal(JSON.stringify(attributionABody).includes(tenants[1].name), false, "tenant A must not see tenant B attribution");
  const crossAttributionUpdate = await fetch(baseUrl + "/api/admin/offer-attributions/" + tenants[1].attributionId, {
    method: "PATCH",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ status: "converted", amount_minor: 250000, currency: "THB" }),
  });
  assert.equal(crossAttributionUpdate.status, 404, "tenant A must not confirm tenant B's sale");
  const invalidConversion = await fetch(baseUrl + "/api/admin/offer-attributions/" + tenants[0].attributionId, {
    method: "PATCH",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ status: "converted", amount_minor: -1, currency: "THB" }),
  });
  assert.equal(invalidConversion.status, 400, "completed sale requires a valid non-negative actual amount");
  const ownAttributionUpdate = await fetch(baseUrl + "/api/admin/offer-attributions/" + tenants[0].attributionId, {
    method: "PATCH",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ status: "converted", amount_minor: 235000, currency: "THB", notes: "Confirmed by hotel staff" }),
  });
  assert.equal(ownAttributionUpdate.status, 200, "tenant A can confirm its own sale");
  const confirmedAttribution = await ownAttributionUpdate.json();
  assert.equal(confirmedAttribution.attribution.amount_minor, "235000");
  assert.equal(confirmedAttribution.attribution.status, "converted");
  const attributionBAfter = await fetch(baseUrl + "/api/admin/offer-attributions", { headers: { cookie: cookieB } });
  const attributionBBody = await attributionBAfter.json();
  assert.equal(attributionBBody.attributions[0].status, "enquiry", "tenant A's confirmation must not affect tenant B");

  const crossOfferVerify = await fetch(baseUrl + "/api/admin/offers/" + tenants[1].offerId + "/verify", {
    method: "POST",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(crossOfferVerify.status, 404, "tenant A must not refresh availability for tenant B's offer");
  const ownOfferVerify = await fetch(baseUrl + "/api/admin/offers/" + tenants[0].offerId + "/verify", {
    method: "POST",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(ownOfferVerify.status, 200, "tenant A must be able to refresh availability for its own active offer");
  const crossOfferEdit = await fetch(baseUrl + "/api/admin/offers/" + tenants[1].offerId, {
    method: "PATCH",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ name: "Unauthorised edit", description: "Attempt to edit another hotel's offer", category: "spa", amount_minor: 1, currency: "THB", status: "paused", verify_availability: false, expires_at: new Date(Date.now() + 3600000).toISOString() }),
  });
  assert.equal(crossOfferEdit.status, 404, "tenant A must not edit tenant B's offer");
  const crossOfferDelete = await fetch(baseUrl + "/api/admin/offers/" + tenants[1].offerId, {
    method: "DELETE",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
  });
  assert.equal(crossOfferDelete.status, 404, "tenant A must not delete tenant B's offer");
  const ownOfferDelete = await fetch(baseUrl + "/api/admin/offers/" + tenants[0].offerId, {
    method: "DELETE",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
  });
  assert.equal(ownOfferDelete.status, 200, "tenant A must be able to archive its own offer");
  const offerAArchived = await pool.query("SELECT id,status FROM hotel_offers WHERE id=$1 AND organization_id=(SELECT id FROM organizations WHERE slug=$2)", [tenants[0].offerId, tenants[0].slug]);
  const offerBPreserved = await pool.query("SELECT id,status FROM hotel_offers WHERE id=$1 AND organization_id=(SELECT id FROM organizations WHERE slug=$2)", [tenants[1].offerId, tenants[1].slug]);
  assert.equal(offerAArchived.rowCount, 1, "tenant A's offer history must be preserved");
  assert.equal(offerAArchived.rows[0].status, "paused", "archived offer must no longer be active");
  assert.equal(offerBPreserved.rowCount, 1, "tenant A archive must not affect tenant B's offer");
  const preservedAttribution = await pool.query("SELECT status,amount_minor FROM hotel_offer_attributions WHERE id=$1", [tenants[0].attributionId]);
  assert.equal(preservedAttribution.rowCount, 1, "archiving an offer must preserve its revenue attribution");
  assert.equal(preservedAttribution.rows[0].status, "converted", "historical confirmed sale must remain intact");

  const storageA = await readStorageConnections(cookieA);
  assert.equal(storageA.status, 200);
  const storageABody = await storageA.json();
  assert.deepEqual(storageABody.connections.map(connection => connection.provider), ["google", "microsoft"]);
  assert.equal(storageABody.connections[0].account_email, "storage-google-" + tenants[0].email);
  assert.equal(storageABody.connections[1].account_email, "storage-microsoft-" + tenants[0].email);
  assert.equal(Object.hasOwn(storageABody.connections[0], "encrypted_tokens"), false, "storage tokens must never be returned by the dashboard API");
  assert.equal(JSON.stringify(storageABody).includes("test-encrypted-token"), false, "storage token ciphertext must never be exposed");
  assert.equal(JSON.stringify(storageABody).includes(tenants[1].email), false, "tenant A must not see tenant B's storage account");
  const storageB = await readStorageConnections(cookieB);
  assert.equal(storageB.status, 200);
  const storageBBody = await storageB.json();
  assert.deepEqual(storageBBody.connections.map(connection => connection.provider), ["google"]);
  assert.equal(storageBBody.connections[0].account_email, "storage-google-" + tenants[1].email);
  assert.equal(JSON.stringify(storageBBody).includes(tenants[0].email), false, "tenant B must not see tenant A's storage account");

  const crossDisconnect = await fetch(baseUrl + "/api/admin/storage/connections/google", {
    method: "DELETE",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
  });
  assert.equal(crossDisconnect.status, 200, "disconnecting an unowned provider should safely report no local connection");
  const storageBAfter = await readStorageConnections(cookieB);
  assert.equal(storageBAfter.status, 200);
  const storageBAfterBody = await storageBAfter.json();
  assert.equal(storageBAfterBody.connections[0].account_email, "storage-google-" + tenants[1].email, "tenant A must not disconnect tenant B's storage connection");
  const storageAAfter = await readStorageConnections(cookieA);
  const storageAAfterBody = await storageAAfter.json();
  assert.deepEqual(storageAAfterBody.connections.map(connection => connection.provider), ["microsoft"], "disconnecting Google must preserve the same hotel's Microsoft connection");

  const ownA = await readTranscript(cookieA, tenants[0].conversationId);
  assert.equal(ownA.status, 200, "tenant A must read its own conversation");
  const ownABody = await ownA.json();
  assert.ok(ownABody.messages.some(message => message.content === tenants[0].message));

  const ownB = await readTranscript(cookieB, tenants[1].conversationId);
  assert.equal(ownB.status, 200, "tenant B must read its own conversation");
  const ownBBody = await ownB.json();
  assert.ok(ownBBody.messages.some(message => message.content === tenants[1].message));

  const crossAtoB = await readTranscript(cookieA, tenants[1].conversationId);
  assert.equal(crossAtoB.status, 404, "tenant A must not read tenant B's conversation");
  const crossBtoA = await readTranscript(cookieB, tenants[0].conversationId);
  assert.equal(crossBtoA.status, 404, "tenant B must not read tenant A's conversation");

  const ownKnowledgeA = await readKnowledgeVersions(cookieA, tenants[0].knowledgeId);
  assert.equal(ownKnowledgeA.status, 200, "tenant A must read its own knowledge history");
  const ownKnowledgeABody = await ownKnowledgeA.json();
  assert.ok(ownKnowledgeABody.versions.some(v => v.content === "PRIVATE KNOWLEDGE FOR " + tenants[0].name));
  const ownKnowledgeB = await readKnowledgeVersions(cookieB, tenants[1].knowledgeId);
  assert.equal(ownKnowledgeB.status, 200, "tenant B must read its own knowledge history");
  const ownKnowledgeBBody = await ownKnowledgeB.json();
  assert.ok(ownKnowledgeBBody.versions.some(v => v.content === "PRIVATE KNOWLEDGE FOR " + tenants[1].name));
  const crossKnowledgeAtoB = await readKnowledgeVersions(cookieA, tenants[1].knowledgeId);
  assert.equal(crossKnowledgeAtoB.status, 404, "tenant A must not read tenant B knowledge history");
  const crossKnowledgeBtoA = await readKnowledgeVersions(cookieB, tenants[0].knowledgeId);
  assert.equal(crossKnowledgeBtoA.status, 404, "tenant B must not read tenant A knowledge history");

  const orgA = (await pool.query("SELECT id FROM organizations WHERE slug=$1", [tenants[0].slug])).rows[0].id;
  const orgB = (await pool.query("SELECT id FROM organizations WHERE slug=$1", [tenants[1].slug])).rows[0].id;

  // Booking attribution is bound to the same tenant as the conversation.
  const correlationConversationA = await pool.query(
    "INSERT INTO conversations(organization_id,channel,status) VALUES($1,'website','open') RETURNING id",
    [orgA],
  );
  const correlationConversationB = await pool.query(
    "INSERT INTO conversations(organization_id,channel,status) VALUES($1,'website','open') RETURNING id",
    [orgB],
  );
  const correlationBooking = await pool.query(
    "INSERT INTO hotel_bookings(organization_id,conversation_id,idempotency_key,guest_name,guest_phone,guest_email,check_in,check_out,room_type_id,guest_count,currency,total_amount_minor,deposit_amount_minor,balance_amount_minor,state) VALUES($1,$2,$3,'Synthetic Guest','+66812345678','correlation@example.test','2027-03-10','2027-03-12','ocean-villa',2,'THB',250000,125000,125000,'awaiting_payment') RETURNING id",
    [orgA,correlationConversationA.rows[0].id,"correlation-"+tag],
  );
  await pool.query(
    "INSERT INTO booking_attribution_events(organization_id,booking_id,conversation_id,event_type,source) VALUES($1,$2,$3,'conversation_linked','guest_booking_request')",
    [orgA,correlationBooking.rows[0].id,correlationConversationA.rows[0].id],
  );
  await assert.rejects(
    pool.query(
      "INSERT INTO hotel_bookings(organization_id,conversation_id,idempotency_key,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,currency,total_amount_minor,deposit_amount_minor,balance_amount_minor,state) VALUES($1,$2,$3,'Synthetic Guest','+66812345678','2027-03-10','2027-03-12','ocean-villa',2,'THB',250000,125000,125000,'awaiting_payment')",
      [orgA,correlationConversationB.rows[0].id,"cross-tenant-correlation-"+tag],
    ),
    error => error.code === "23503",
    "a booking cannot reference a conversation owned by another hotel",
  );
  await pool.query("DELETE FROM conversations WHERE id=$1 AND organization_id=$2", [correlationConversationA.rows[0].id,orgA]);
  const detachedBooking = await pool.query("SELECT conversation_id FROM hotel_bookings WHERE id=$1 AND organization_id=$2", [correlationBooking.rows[0].id,orgA]);
  assert.equal(detachedBooking.rows[0].conversation_id, null, "conversation deletion must unlink, not delete, the booking");
  const correlationEvents = await pool.query(
    "SELECT event_type,source FROM booking_attribution_events WHERE organization_id=$1 AND booking_id=$2 ORDER BY created_at,event_type",
    [orgA,correlationBooking.rows[0].id],
  );
  assert.deepEqual(correlationEvents.rows.map(row => row.event_type).sort(), ["conversation_linked","conversation_unlinked"]);
  assert.equal(correlationEvents.rows.find(row => row.event_type === "conversation_unlinked").source, "conversation_deleted");
  const detachAudit = await pool.query(
    "SELECT count(*)::int AS count FROM audit_logs WHERE organization_id=$1 AND action='booking.conversation_unlinked' AND target_id=$2",
    [orgA,correlationBooking.rows[0].id],
  );
  assert.equal(detachAudit.rows[0].count, 1);
  await assert.rejects(
    pool.query("UPDATE booking_attribution_events SET source='changed' WHERE booking_id=$1", [correlationBooking.rows[0].id]),
    /append-only/i,
  );

  // Exercise the real PostgreSQL booking table and authenticated admin API:
  // each hotel must see its own guest booking and never the other tenant's row.
  async function seedBooking(organizationId, suffix, state) {
    const result = await pool.query(
      "INSERT INTO hotel_bookings(organization_id,idempotency_key,guest_name,guest_phone,guest_email,check_in,check_out,room_type_id,guest_count,currency,total_amount_minor,deposit_amount_minor,balance_amount_minor,state) VALUES($1,$2,$3,$4,$5,'2027-03-10','2027-03-12','ocean-villa',2,'THB',250000,125000,125000,$6) RETURNING id",
      [organizationId, "tenant-booking-" + tag + "-" + suffix, "Guest " + suffix, "+66812345678", suffix.toLowerCase() + "@example.test", state],
    );
    return result.rows[0].id;
  }
  const bookingAId = await seedBooking(orgA, "A", "awaiting_payment");
  const bookingBId = await seedBooking(orgB, "B", "booking_pending");
  const bookingCId = await seedBooking(orgA, "C", "awaiting_payment");
  const bookingChangeAId = await seedBooking(orgA, "CHANGE-A", "confirmed");
  const bookingChangeBId = await seedBooking(orgB, "CHANGE-B", "confirmed");
  const changeAResponse = await fetch(baseUrl + "/api/admin/bookings/" + bookingChangeAId + "/change-requests", {
    method: "POST",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ requestType: "cancellation", reason: "Guest asked the front desk to cancel." }),
  });
  assert.equal(changeAResponse.status, 201, "tenant A staff can record a cancellation request");
  const changeABody = await changeAResponse.json();
  assert.equal(changeABody.request.status, "pending_review");
  assert.match(changeABody.notice, /reservation remains unchanged/);
  const changeBResponse = await fetch(baseUrl + "/api/admin/bookings/" + bookingChangeBId + "/change-requests", {
    method: "POST",
    headers: { cookie: cookieB, "X-CSRF-Token": tenants[1].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ requestType: "modification", reason: "Guest asked to move dates.", proposedCheckIn: "2027-03-12", proposedCheckOut: "2027-03-15" }),
  });
  assert.equal(changeBResponse.status, 201, "tenant B staff can record a modification request");
  const changeBBody = await changeBResponse.json();
  const changeQueueA = await fetch(baseUrl + "/api/admin/booking-change-requests", { headers: { cookie: cookieA } });
  const changeQueueABody = await changeQueueA.json();
  assert.equal(changeQueueA.status, 200);
  assert.ok(changeQueueABody.requests.some(row => row.id === changeABody.request.id));
  assert.equal(changeQueueABody.requests.some(row => row.id === changeBBody.request.id), false,
    "tenant A must not see tenant B cancellation or modification requests");
  const crossTenantChangeReview = await fetch(baseUrl + "/api/admin/booking-change-requests/" + changeBBody.request.id + "/review", {
    method: "POST",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ status: "rejected", staffNote: "Cross-tenant attempt" }),
  });
  assert.equal(crossTenantChangeReview.status, 404, "tenant A cannot review tenant B's change request");
  const reviewAResponse = await fetch(baseUrl + "/api/admin/booking-change-requests/" + changeABody.request.id + "/review", {
    method: "POST",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ status: "reviewed", staffNote: "Reviewed against hotel policy." }),
  });
  assert.equal(reviewAResponse.status, 200, "tenant A owner can record a review decision");
  const reviewedChangeA = await pool.query(
    "SELECT r.status,r.reviewed_by,b.state FROM hotel_booking_change_requests r JOIN hotel_bookings b ON b.id=r.booking_id AND b.organization_id=r.organization_id WHERE r.id=$1 AND r.organization_id=$2",
    [changeABody.request.id, orgA],
  );
  assert.equal(reviewedChangeA.rows[0].status, "reviewed");
  assert.equal(reviewedChangeA.rows[0].state, "confirmed",
    "reviewing a cancellation request must not cancel the actual reservation");


  // The PostgreSQL notification outbox must deduplicate booking requests and
  // process only the requesting hotel's queue when a tenant scope is supplied.
  const queuedA = await bookingNotificationOutbox.enqueueBookingNotification(pool, orgA, bookingAId);
  const duplicateQueuedA = await bookingNotificationOutbox.enqueueBookingNotification(pool, orgA, bookingAId);
  const queuedB = await bookingNotificationOutbox.enqueueBookingNotification(pool, orgB, bookingBId);
  assert.equal(queuedA.enqueued, true);
  assert.equal(duplicateQueuedA.enqueued, false, "a repeated booking request must not create a second notification");
  assert.equal(queuedB.enqueued, true);
  const deliveredForA = [];
  const processedA = await bookingNotificationOutbox.processBookingNotificationOutbox({
    db: pool,
    organizationId: orgA,
    batchSize: 5,
    async deliver(job) {
      deliveredForA.push(job);
      return { delivered: true, status: "delivered" };
    },
  });
  assert.equal(processedA.processed, 1);
  assert.equal(deliveredForA.length, 1);
  assert.equal(deliveredForA[0].organization_id, orgA);
  assert.equal(deliveredForA[0].booking_id, bookingAId);
  const notificationHealthA = await bookingNotificationOutbox.getBookingNotificationHealth(pool, orgA);
  const notificationHealthB = await bookingNotificationOutbox.getBookingNotificationHealth(pool, orgB);
  assert.equal(notificationHealthA.delivered, 1);
  assert.equal(notificationHealthA.pending, 0);
  assert.equal(notificationHealthB.pending, 1);
  assert.equal(notificationHealthB.delivered, 0,
    "processing tenant A's outbox must leave tenant B's notification untouched");


  // Manual dead-letter recovery is tenant-scoped and audited in the same
  // PostgreSQL transaction. It reuses the same outbox row/event identity.
  const retryQueued = await bookingNotificationOutbox.enqueueBookingNotification(pool, orgA, bookingCId);
  assert.equal(retryQueued.enqueued, true);
  await pool.query(
    "UPDATE staff_booking_notification_outbox SET status='dead_letter',attempts=8,last_error_code='webhook_delivery_failed' WHERE id=$1 AND organization_id=$2",
    [retryQueued.notification.id, orgA],
  );
  const ownerA = await pool.query(
    "SELECT id FROM users WHERE organization_id=$1 AND email=$2",
    [orgA, tenants[0].email],
  );
  assert.equal(ownerA.rowCount, 1);
  const crossTenantRetry = await bookingNotificationOutbox.retryDeadLetterBookingNotification(pool, {
    organizationId: orgB,
    notificationId: retryQueued.notification.id,
    actorUserId: ownerA.rows[0].id,
  });
  assert.equal(crossTenantRetry, null, "another hotel cannot retry this notification");
  const retriedNotification = await bookingNotificationOutbox.retryDeadLetterBookingNotification(pool, {
    organizationId: orgA,
    notificationId: retryQueued.notification.id,
    actorUserId: ownerA.rows[0].id,
  });
  assert.equal(retriedNotification.id, retryQueued.notification.id);
  assert.equal(retriedNotification.status, "pending");
  assert.equal(retriedNotification.attempts, 0);
  const retryAudit = await pool.query(
    "SELECT action,target_type,target_id FROM audit_logs WHERE organization_id=$1 AND actor_user_id=$2 AND target_id=$3",
    [orgA, ownerA.rows[0].id, retryQueued.notification.id],
  );
  assert.equal(retryAudit.rowCount, 1, "successful manual retry must have one audit record");
  assert.equal(retryAudit.rows[0].action, "booking.notification_retry_requested");
  assert.equal(retryAudit.rows[0].target_type, "booking_notification");
  const secondManualRetry = await bookingNotificationOutbox.retryDeadLetterBookingNotification(pool, {
    organizationId: orgA,
    notificationId: retryQueued.notification.id,
    actorUserId: ownerA.rows[0].id,
  });
  assert.equal(secondManualRetry, null, "a duplicate retry request cannot requeue an already pending notification");
  await pool.query(
    "UPDATE staff_booking_notification_outbox SET status='dead_letter',attempts=8,last_error_code='webhook_delivery_failed' WHERE id=$1 AND organization_id=$2",
    [retryQueued.notification.id, orgA],
  );
  const retryWithoutCsrf = await fetch(
    baseUrl + "/api/admin/booking-notifications/" + retryQueued.notification.id + "/retry",
    { method: "POST", headers: { cookie: cookieA } },
  );
  assert.equal(retryWithoutCsrf.status, 403, "manual retry must require the authenticated CSRF token");
  const retryViaAdminApi = await fetch(
    baseUrl + "/api/admin/booking-notifications/" + retryQueued.notification.id + "/retry",
    {
      method: "POST",
      headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
    },
  );
  assert.equal(retryViaAdminApi.status, 200, "an authenticated hotel owner can retry its own dead-letter notification");
  const retryViaAdminBody = await retryViaAdminApi.json();
  assert.equal(retryViaAdminBody.notification.id, retryQueued.notification.id);
  assert.equal(retryViaAdminBody.notification.status, "pending");
  const duplicateApiRetry = await fetch(
    baseUrl + "/api/admin/booking-notifications/" + retryQueued.notification.id + "/retry",
    {
      method: "POST",
      headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
    },
  );
  assert.equal(duplicateApiRetry.status, 404, "the API must reject a repeated retry after the notification leaves dead letter");


  // Reclaimed leases fence off the original worker using real CI PostgreSQL.
  const firstLease = await bookingNotificationOutbox.claimNext(pool, orgB);
  assert.ok(firstLease, "tenant B's pending notification should be claimable");
  assert.ok(firstLease.lease_token, "each claim must receive a lease token");
  await pool.query("UPDATE staff_booking_notification_outbox SET lease_expires_at=now()-interval '1 second' WHERE id=$1 AND lease_token=$2", [firstLease.id, firstLease.lease_token]);
  const reclaimedLease = await bookingNotificationOutbox.claimNext(pool, orgB);
  assert.ok(reclaimedLease, "an expired processing lease should be reclaimable");
  assert.notEqual(reclaimedLease.lease_token, firstLease.lease_token);
  const staleCompletion = await pool.query("UPDATE staff_booking_notification_outbox SET status='delivered',delivered_at=now(),lease_expires_at=NULL WHERE id=$1 AND status='processing' AND lease_token=$2", [firstLease.id, firstLease.lease_token]);
  assert.equal(staleCompletion.rowCount, 0, "the old worker must not complete a reclaimed job");
  const currentCompletion = await pool.query("UPDATE staff_booking_notification_outbox SET status='delivered',delivered_at=now(),lease_expires_at=NULL WHERE id=$1 AND status='processing' AND lease_token=$2", [reclaimedLease.id, reclaimedLease.lease_token]);
  assert.equal(currentCompletion.rowCount, 1, "the current lease owner can complete the job");
  // Exercise payment idempotency and tenant scoping against real PostgreSQL
  // transactions, not the in-memory fake database used by unit tests.
  const paymentEvent = {
    signatureVerified: true,
    eventId: "deposit-event-" + tag,
    bookingId: bookingAId,
    paymentId: "deposit-payment-" + tag,
    amountMinor: 125000,
    currency: "THB",
    status: "succeeded",
  };
  const acceptedDeposit = await bookingRepository.recordVerifiedDeposit(
    pool, orgA, "integrationpay", paymentEvent,
  );
  assert.deepEqual(acceptedDeposit, {
    accepted: true, duplicate: false, state: "payment_verified",
  }, "an exact verified deposit must advance the booking in PostgreSQL");
  const duplicateDeposit = await bookingRepository.recordVerifiedDeposit(
    pool, orgA, "integrationpay", paymentEvent,
  );
  assert.deepEqual(duplicateDeposit, {
    accepted: false, duplicate: true, state: "already_processed",
  }, "a repeated payment event must be idempotent in PostgreSQL");
  await assert.rejects(
    () => bookingRepository.recordVerifiedDeposit(pool, orgA, "integrationpay", {
      ...paymentEvent, amountMinor: 125001,
    }),
    error => error.code === "PAYMENT_EVENT_ID_COLLISION",
    "reusing an event ID with altered payment details must be rejected",
  );
  await assert.rejects(
    () => bookingRepository.recordVerifiedDeposit(pool, orgB, "integrationpay", paymentEvent),
    error => error.code === "BOOKING_NOT_FOUND",
    "a different hotel must not apply a payment to another hotel's booking",
  );
  await assert.rejects(
    () => bookingRepository.recordVerifiedDeposit(pool, orgA, "integrationpay", {
      ...paymentEvent,
      eventId: "wrong-amount-" + tag,
      bookingId: bookingCId,
      paymentId: "wrong-amount-payment-" + tag,
      amountMinor: 124999,
    }),
    error => error.code === "PAYMENT_AMOUNT_MISMATCH",
    "a payment below the exact deposit must be rejected by PostgreSQL",
  );
  await assert.rejects(
    () => bookingRepository.recordVerifiedDeposit(pool, orgA, "integrationpay", {
      ...paymentEvent,
      eventId: "wrong-currency-" + tag,
      bookingId: bookingCId,
      paymentId: "wrong-currency-payment-" + tag,
      currency: "USD",
    }),
    error => error.code === "PAYMENT_AMOUNT_MISMATCH",
    "a numerically matching payment in the wrong currency must be rejected by PostgreSQL",
  );
  const rejectedPaymentBooking = await pool.query(
    "SELECT state FROM hotel_bookings WHERE id=$1 AND organization_id=$2",
    [bookingCId, orgA],
  );
  assert.equal(rejectedPaymentBooking.rows[0].state, "awaiting_payment",
    "rejected amount/currency events must not advance the booking");
  const rejectedPaymentEvents = await pool.query(
    "SELECT count(*)::int AS count FROM payment_webhook_events WHERE organization_id=$1 AND provider=$2 AND external_event_id = ANY($3::text[])",
    [orgA, "integrationpay", ["wrong-amount-" + tag, "wrong-currency-" + tag]],
  );
  assert.equal(rejectedPaymentEvents.rows[0].count, 0,
    "failed payment validation must roll back the webhook event rows too");
  const persistedPayment = await pool.query(
    "SELECT state,payment_provider,payment_provider_payment_id FROM hotel_bookings WHERE id=$1 AND organization_id=$2",
    [bookingAId, orgA],
  );
  assert.equal(persistedPayment.rows[0].state, "payment_verified");
  assert.equal(persistedPayment.rows[0].payment_provider, "integrationpay");
  assert.equal(persistedPayment.rows[0].payment_provider_payment_id, paymentEvent.paymentId);
  const paymentEventCount = await pool.query(
    "SELECT count(*)::int AS count FROM payment_webhook_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
    [orgA, "integrationpay", paymentEvent.eventId],
  );
  assert.equal(paymentEventCount.rows[0].count, 1, "PostgreSQL must persist only one row for a repeated payment event");

  // Exercise the complete verified-deposit -> PostgreSQL -> PMS -> PostgreSQL
  // lifecycle with a simulated provider adapter and CI-only credentials.
  // This never contacts a real payment processor or hotel reservation system.
  const bookingDId = await seedBooking(orgA, "D", "awaiting_payment");
  await pool.query(
    "INSERT INTO pms_connections(organization_id,provider,mode,status,encrypted_credentials,scopes,connected_at) VALUES($1,'mews','production','connected','ci-only-encrypted-credentials',ARRAY['booking:write'],now()) ON CONFLICT(organization_id,provider) DO UPDATE SET mode='production',status='connected',encrypted_credentials='ci-only-encrypted-credentials',scopes=ARRAY['booking:write'],connected_at=now()",
    [orgA],
  );
  const verifiedWebhook = await paymentWebhook.processPaymentWebhook({
    db: pool,
    organizationId: orgA,
    provider: "integrationpay",
    headers: {},
    rawBody: Buffer.from('{"event":"synthetic-ci-payment"}'),
    secret: "ci-only-secret",
    verify({ rawBody, secret }) {
      assert.equal(secret, "ci-only-secret");
      assert.equal(rawBody.toString(), '{"event":"synthetic-ci-payment"}');
      return {
        signatureVerified: true,
        eventId: "full-lifecycle-event-" + tag,
        bookingId: bookingDId,
        paymentId: "full-lifecycle-payment-" + tag,
        amountMinor: 125000,
        currency: "THB",
        status: "succeeded",
      };
    },
  });
  assert.equal(verifiedWebhook.state, "payment_verified");
  let pmsCreateCalls = 0;
  const orchestrateVerifiedDeposit = bookingService.createVerifiedDepositPmsOrchestrator({
    db: pool,
    vault: {
      configured: true,
      decrypt(value) {
        assert.equal(value, "ci-only-encrypted-credentials");
        return { accessToken: "ci-only-pms-token" };
      },
    },
    pmsRegistry: {
      async createBooking(provider, request, context) {
        pmsCreateCalls += 1;
        assert.equal(provider, "mews");
        assert.equal(context.credentials.accessToken, "ci-only-pms-token");
        assert.equal(request.idempotencyKey, "tenant-booking-" + tag + "-D");
        return { bookingId: "ci-mews-reservation-" + tag, status: "confirmed" };
      },
    },
  });
  const lifecycleOutcome = await orchestrateVerifiedDeposit({
    organizationId: orgA,
    bookingId: bookingDId,
  });
  assert.equal(lifecycleOutcome.state, "confirmed");
  assert.equal(lifecycleOutcome.confirmed, true);
  assert.equal(pmsCreateCalls, 1);
  const durableLifecycle = await pool.query(
    "SELECT b.state,b.confirmed_at,b.payment_provider,b.payment_provider_payment_id,b.pms_provider,b.pms_booking_id,a.status AS attempt_status,a.pms_booking_id AS attempt_booking_id FROM hotel_bookings b JOIN hotel_pms_booking_attempts a ON a.organization_id=b.organization_id AND a.booking_id=b.id WHERE b.id=$1 AND b.organization_id=$2",
    [bookingDId, orgA],
  );
  assert.equal(durableLifecycle.rowCount, 1);
  assert.equal(durableLifecycle.rows[0].state, "confirmed");
  assert.ok(durableLifecycle.rows[0].confirmed_at instanceof Date || Number.isFinite(Date.parse(durableLifecycle.rows[0].confirmed_at)), "provider-confirmed bookings must have a durable confirmation timestamp");
  assert.equal(durableLifecycle.rows[0].payment_provider, "integrationpay");
  assert.equal(durableLifecycle.rows[0].payment_provider_payment_id, "full-lifecycle-payment-" + tag);
  assert.equal(durableLifecycle.rows[0].pms_provider, "mews");
  assert.equal(durableLifecycle.rows[0].pms_booking_id, "ci-mews-reservation-" + tag);
  assert.equal(durableLifecycle.rows[0].attempt_status, "confirmed");
  assert.equal(durableLifecycle.rows[0].attempt_booking_id, "ci-mews-reservation-" + tag);
  const duplicateLifecycle = await orchestrateVerifiedDeposit({
    organizationId: orgA,
    bookingId: bookingDId,
  });
  assert.equal(duplicateLifecycle.state, "confirmed");
  assert.equal(pmsCreateCalls, 1, "a repeated orchestration call must not create a second PMS reservation");

  // A PMS timeout is ambiguous: persist booking_pending and never blindly
  // submit a second reservation on webhook redelivery.
  const bookingEId = await seedBooking(orgA, "E", "awaiting_payment");
  const timeoutWebhook = await paymentWebhook.processPaymentWebhook({
    db: pool,
    organizationId: orgA,
    provider: "integrationpay",
    headers: {},
    rawBody: Buffer.from('{"event":"synthetic-ci-timeout-payment"}'),
    secret: "ci-only-secret",
    verify() {
      return {
        signatureVerified: true,
        eventId: "timeout-lifecycle-event-" + tag,
        bookingId: bookingEId,
        paymentId: "timeout-lifecycle-payment-" + tag,
        amountMinor: 125000,
        currency: "THB",
        status: "succeeded",
      };
    },
  });
  assert.equal(timeoutWebhook.state, "payment_verified");
  let timeoutPmsCalls = 0;
  const orchestrateTimeout = bookingService.createVerifiedDepositPmsOrchestrator({
    db: pool,
    vault: {
      configured: true,
      decrypt: () => ({ accessToken: "ci-only-pms-token" }),
    },
    pmsRegistry: {
      async createBooking() {
        timeoutPmsCalls += 1;
        throw Object.assign(new Error("synthetic provider timeout"), { code: "PROVIDER_TIMEOUT" });
      },
    },
  });
  const timeoutOutcome = await orchestrateTimeout({
    organizationId: orgA,
    bookingId: bookingEId,
  });
  assert.equal(timeoutOutcome.state, "booking_pending");
  assert.equal(timeoutOutcome.confirmed, false);
  assert.equal(timeoutOutcome.requiresStaffReview, true);
  assert.equal(timeoutOutcome.reason, "pms_result_unknown");
  assert.equal(timeoutPmsCalls, 1);
  const pendingAfterTimeout = await pool.query(
    "SELECT b.state,b.pms_booking_id,a.status AS attempt_status FROM hotel_bookings b JOIN hotel_pms_booking_attempts a ON a.organization_id=b.organization_id AND a.booking_id=b.id WHERE b.id=$1 AND b.organization_id=$2",
    [bookingEId, orgA],
  );
  assert.equal(pendingAfterTimeout.rowCount, 1);
  assert.equal(pendingAfterTimeout.rows[0].state, "booking_pending");
  assert.equal(pendingAfterTimeout.rows[0].pms_booking_id, null);
  assert.equal(pendingAfterTimeout.rows[0].attempt_status, "pending");
  const timeoutRedeliveryOutcome = await orchestrateTimeout({
    organizationId: orgA,
    bookingId: bookingEId,
  });
  assert.equal(timeoutRedeliveryOutcome.state, "booking_pending");
  assert.equal(timeoutRedeliveryOutcome.confirmed, false);
  assert.equal(timeoutPmsCalls, 1,
    "an ambiguous PMS timeout must not trigger a second automatic reservation submission");

  // Staff reconciliation must use authoritative provider lookups. A pending
  // lookup stays pending; only an explicit confirmed result advances state.
  const bookingFId = await seedBooking(orgA, "F", "booking_pending");
  const storedReference = "ci-mews-existing-" + tag;
  await pool.query(
    "UPDATE hotel_bookings SET pms_provider='mews',pms_booking_id=$3 WHERE id=$1 AND organization_id=$2",
    [bookingFId, orgA, storedReference],
  );
  await pool.query(
    "INSERT INTO hotel_pms_booking_attempts(organization_id,booking_id,provider,status,pms_booking_id) VALUES($1,$2,'mews','pending',$3)",
    [orgA, bookingFId, storedReference],
  );
  const reconciledF = await bookingRepository.recordReconciledPmsOutcome(
    pool, orgA, bookingFId, "mews",
    { status: "confirmed", bookingId: storedReference },
  );
  assert.deepEqual(reconciledF, { state: "confirmed", duplicate: false });
  const confirmedF = await pool.query(
    "SELECT state,pms_provider,pms_booking_id FROM hotel_bookings WHERE id=$1 AND organization_id=$2",
    [bookingFId, orgA],
  );
  assert.equal(confirmedF.rows[0].state, "confirmed");
  assert.equal(confirmedF.rows[0].pms_booking_id, storedReference);

  const bookingGId = await seedBooking(orgA, "G", "booking_pending");
  const originalRequestKey = "tenant-booking-" + tag + "-G";
  await pool.query(
    "UPDATE hotel_bookings SET pms_provider='mews' WHERE id=$1 AND organization_id=$2",
    [bookingGId, orgA],
  );
  await pool.query(
    "INSERT INTO hotel_pms_booking_attempts(organization_id,booking_id,provider,status,pms_booking_id) VALUES($1,$2,'mews','pending',NULL)",
    [orgA, bookingGId],
  );
  const discoveredReference = "ci-mews-discovered-" + tag;
  const discoveredPending = await bookingRepository.recordReconciledPmsOutcomeByIdempotencyKey(
    pool, orgA, bookingGId, "mews",
    { status: "pending", bookingId: discoveredReference, idempotencyKey: originalRequestKey },
  );
  assert.deepEqual(discoveredPending, {
    state: "booking_pending", duplicate: false, lookupStatus: "pending", referenceStored: true,
  });
  const stillPendingG = await pool.query(
    "SELECT state,pms_booking_id,last_error_code FROM hotel_bookings WHERE id=$1 AND organization_id=$2",
    [bookingGId, orgA],
  );
  assert.equal(stillPendingG.rows[0].state, "booking_pending");
  assert.equal(stillPendingG.rows[0].pms_booking_id, discoveredReference);
  const confirmedG = await bookingRepository.recordReconciledPmsOutcome(
    pool, orgA, bookingGId, "mews",
    { status: "confirmed", bookingId: discoveredReference },
  );
  assert.deepEqual(confirmedG, { state: "confirmed", duplicate: false });
  const durableG = await pool.query(
    "SELECT b.state,a.status AS attempt_status,a.pms_booking_id FROM hotel_bookings b JOIN hotel_pms_booking_attempts a ON a.organization_id=b.organization_id AND a.booking_id=b.id WHERE b.id=$1 AND b.organization_id=$2",
    [bookingGId, orgA],
  );
  assert.equal(durableG.rows[0].state, "confirmed");
  assert.equal(durableG.rows[0].attempt_status, "confirmed");
  assert.equal(durableG.rows[0].pms_booking_id, discoveredReference);

  await assert.rejects(
    () => bookingRepository.recordReconciledPmsOutcome(
      pool, orgB, bookingFId, "mews",
      { status: "confirmed", bookingId: storedReference },
    ),
    error => error.code === "BOOKING_NOT_FOUND",
    "a different hotel must not reconcile another hotel's PMS reservation",
  );



  const bookingsAResponse = await fetch(baseUrl + "/api/admin/bookings", { headers: { cookie: cookieA } });
  const bookingsBResponse = await fetch(baseUrl + "/api/admin/bookings", { headers: { cookie: cookieB } });
  assert.equal(bookingsAResponse.status, 200, "tenant A staff can read its booking queue");
  assert.equal(bookingsBResponse.status, 200, "tenant B staff can read its booking queue");
  const bookingsABody = await bookingsAResponse.json();
  const bookingsBBody = await bookingsBResponse.json();
  assert.ok(bookingsABody.bookings.some(row => row.id === bookingAId), "tenant A must see its own booking");
  assert.ok(!bookingsABody.bookings.some(row => row.id === bookingBId), "tenant A must not see tenant B's booking");
  assert.ok(bookingsBBody.bookings.some(row => row.id === bookingBId), "tenant B must see its own booking");
  assert.ok(!bookingsBBody.bookings.some(row => row.id === bookingAId), "tenant B must not see tenant A's booking");
  assert.equal(JSON.stringify(bookingsABody).includes("Guest B"), false, "tenant A response must not expose tenant B guest details");
  assert.equal(JSON.stringify(bookingsBBody).includes("Guest A"), false, "tenant B response must not expose tenant A guest details");
  const filteredBookingsA = await fetch(baseUrl + "/api/admin/bookings?state=awaiting_payment&limit=1&offset=0", { headers: { cookie: cookieA } });
  const filteredBookingsABody = await filteredBookingsA.json();
  assert.equal(filteredBookingsA.status, 200, "tenant A can filter its own booking queue");
  assert.equal(filteredBookingsABody.bookings.length, 1);
  assert.equal(filteredBookingsABody.bookings[0].id, bookingCId, "the still-unpaid booking should remain in the awaiting-payment queue");
  assert.equal(filteredBookingsABody.limit, 1);
  assert.equal(filteredBookingsABody.offset, 0);
  const filteredBookingsB = await fetch(baseUrl + "/api/admin/bookings?state=booking_pending", { headers: { cookie: cookieB } });
  const filteredBookingsBBody = await filteredBookingsB.json();
  assert.equal(filteredBookingsB.status, 200, "tenant B can filter its own booking queue");
  assert.equal(filteredBookingsBBody.bookings.length, 1);
  assert.equal(filteredBookingsBBody.bookings[0].id, bookingBId);
  const invalidBookingState = await fetch(baseUrl + "/api/admin/bookings?state=not-a-real-state", { headers: { cookie: cookieA } });
  assert.equal(invalidBookingState.status, 400, "invalid booking state filters must be rejected");
  const invalidBookingLimit = await fetch(baseUrl + "/api/admin/bookings?limit=101", { headers: { cookie: cookieA } });
  assert.equal(invalidBookingLimit.status, 400, "oversized booking page requests must be rejected");
  // Synthetic fixtures for provider-confirmed booking attribution. These rows
  // exercise reporting only; they are not real PMS or payment-provider events.
  async function seedReportBooking({ organizationId, conversationId = null, suffix, currency, amountMinor, state = "confirmed" }) {
    const inserted = await pool.query(
      "INSERT INTO hotel_bookings(organization_id,conversation_id,idempotency_key,guest_name,guest_phone,guest_email,check_in,check_out,room_type_id,guest_count,currency,total_amount_minor,deposit_amount_minor,balance_amount_minor,state,pms_provider,pms_booking_id) VALUES($1,$2,$3,$4,'+66812345678',$5,'2027-03-10','2027-03-12','roi-test-room',2,$6,$7,$8,$9,$10,'test-provider',$11) RETURNING id,confirmed_at",
      [organizationId,conversationId,"roi-report-"+tag+"-"+suffix,"REPORT PRIVATE GUEST "+suffix,suffix.toLowerCase()+"@example.test",currency,amountMinor,Math.floor(amountMinor/2),amountMinor-Math.floor(amountMinor/2),state,"roi-pms-"+tag+"-"+suffix],
    );
    if (conversationId) {
      await pool.query(
        "INSERT INTO booking_attribution_events(organization_id,booking_id,conversation_id,event_type,source) VALUES($1,$2,$3,'conversation_linked','guest_booking_request')",
        [organizationId,inserted.rows[0].id,conversationId],
      );
    }
    return inserted.rows[0].id;
  }

  const linkedReportBookingA = await seedReportBooking({
    organizationId: orgA, conversationId: tenants[0].conversationId, suffix: "A-LINKED",
    currency: "USD", amountMinor: 250000,
  });
  await seedReportBooking({
    organizationId: orgA, suffix: "A-UNLINKED", currency: "USD", amountMinor: 350000,
  });
  const deletedReportConversationA = await pool.query(
    "INSERT INTO conversations(organization_id,channel,status) VALUES($1,'website','open') RETURNING id",
    [orgA],
  );
  const deletedReportBookingA = await seedReportBooking({
    organizationId: orgA, conversationId: deletedReportConversationA.rows[0].id,
    suffix: "A-DELETED", currency: "USD", amountMinor: 450000,
  });
  await pool.query("DELETE FROM conversations WHERE id=$1 AND organization_id=$2", [deletedReportConversationA.rows[0].id,orgA]);
  const detachedReportBookingA = await pool.query(
    "SELECT conversation_id FROM hotel_bookings WHERE id=$1 AND organization_id=$2",
    [deletedReportBookingA,orgA],
  );
  assert.equal(detachedReportBookingA.rows[0].conversation_id,null,"conversation deletion must retain the booking while detaching its link");
  await seedReportBooking({
    organizationId: orgA, suffix: "A-PENDING", currency: "USD", amountMinor: 150000, state: "booking_pending",
  });
  const oldReportBookingA = await seedReportBooking({
    organizationId: orgA, suffix: "A-OUTSIDE-WINDOW", currency: "USD", amountMinor: 125000,
  });
  await pool.query(
    "UPDATE hotel_bookings SET confirmed_at=now()-interval '721 hours' WHERE id=$1 AND organization_id=$2",
    [oldReportBookingA,orgA],
  );
  await seedReportBooking({
    organizationId: orgB, conversationId: tenants[1].conversationId, suffix: "B-LINKED",
    currency: "EUR", amountMinor: 500000,
  });

  const bookingAttributionAResponse = await fetch(baseUrl + "/api/admin/booking-attribution", { headers: { cookie: cookieA } });
  const bookingAttributionBResponse = await fetch(baseUrl + "/api/admin/booking-attribution", { headers: { cookie: cookieB } });
  assert.equal(bookingAttributionAResponse.status,200,"tenant A owner can read its booking attribution aggregates");
  assert.equal(bookingAttributionBResponse.status,200,"tenant B owner can read its booking attribution aggregates");
  const bookingAttributionA = await bookingAttributionAResponse.json();
  const bookingAttributionB = await bookingAttributionBResponse.json();
  assert.ok(Number(bookingAttributionA.metrics.providerConfirmedReservations)>=3,"tenant A report includes only its current PMS-confirmed synthetic fixtures and any other qualifying provider-confirmed records");
  assert.equal(bookingAttributionA.metrics.conversationLinkedConfirmedReservations,"1","only the current tenant A conversation link is attributed");
  assert.equal(bookingAttributionA.metrics.distinctLinkedConversations,"1","linked conversations are counted distinctly");
  assert.ok(Number(bookingAttributionA.metrics.confirmedReservationsWithoutCurrentConversationLink)>=2);
  assert.equal(bookingAttributionA.metrics.retainedUnlinkedAfterConversationDeletion,"1","deleted conversations are retained as unlinked evidence, not current attribution");
  assert.equal(bookingAttributionA.acceptedQuoteTotals.conversationLinked.find(row=>row.currency==="USD").acceptedQuoteTotalMinor,"250000");
  assert.equal(bookingAttributionA.acceptedQuoteTotals.providerConfirmed.find(row=>row.currency==="USD").acceptedQuoteTotalMinor,"1050000");
  assert.equal(bookingAttributionB.metrics.conversationLinkedConfirmedReservations,"1","tenant B sees only its own linked reservation");
  assert.equal(bookingAttributionB.acceptedQuoteTotals.conversationLinked.find(row=>row.currency==="EUR").acceptedQuoteTotalMinor,"500000");
  assert.equal(JSON.stringify(bookingAttributionA).includes("REPORT PRIVATE GUEST"),false,"booking attribution reports must not expose guest names");
  assert.equal(JSON.stringify(bookingAttributionA).includes("+66812345678"),false,"booking attribution reports must not expose guest phone numbers");
  assert.equal(JSON.stringify(bookingAttributionA).includes("@example.test"),false,"booking attribution reports must not expose guest emails");
  assert.equal(JSON.stringify(bookingAttributionA).includes(linkedReportBookingA),false,"booking attribution reports must not expose booking identifiers");
  assert.equal(bookingAttributionA.paymentRevenue.status,"not_available","payment revenue must remain unavailable without a registered provider and adjustment reconciliation");
  assert.equal(bookingAttributionA.influencedConversations.status,"not_measured");
  assert.equal(bookingAttributionA.staffTimeSaved.status,"not_calculated");
  const anonymousBookingAttribution = await fetch(baseUrl + "/api/admin/booking-attribution");
  assert.equal(anonymousBookingAttribution.status,401,"booking attribution requires an authenticated owner/admin session");

  const webhookReceivedAt = new Date();
  const webhookEvent = {
    eventId: "tenant-isolation-event-" + tag,
    eventType: "reservation.confirmed",
    occurredAt: new Date(webhookReceivedAt.getTime() - 60_000).toISOString(),
    data: { reservationReference: "synthetic-" + tag },
  };
  const webhookAFirst = await recordWebhookEvent(pool, orgA, "test-provider", webhookEvent, webhookReceivedAt);
  const webhookADuplicate = await recordWebhookEvent(pool, orgA, "test-provider", webhookEvent, webhookReceivedAt);
  const webhookBFirst = await recordWebhookEvent(pool, orgB, "test-provider", webhookEvent, webhookReceivedAt);
  assert.equal(webhookAFirst.accepted, true, "tenant A's first provider event must be accepted");
  assert.equal(webhookADuplicate.duplicate, true, "repeated provider event must be idempotently rejected for tenant A");
  assert.equal(webhookBFirst.accepted, true, "the same provider event ID is independent in tenant B");
  const webhookRows = await pool.query(
    "SELECT organization_id,provider,external_event_id,payload_sha256 FROM pms_webhook_events WHERE external_event_id=$1 ORDER BY organization_id",
    [webhookEvent.eventId],
  );
  assert.equal(webhookRows.rowCount, 2, "the event inbox must keep one record per tenant, not one global record");
  assert.notEqual(webhookRows.rows[0].organization_id, webhookRows.rows[1].organization_id);
  assert.equal(webhookRows.rows.every(row => /^[a-f0-9]{64}$/.test(row.payload_sha256)), true);
  const approvedA = await loadApprovedKnowledge(pool, orgA);
  const approvedB = await loadApprovedKnowledge(pool, orgB);
  assert.equal(approvedA.rows.length, 1, "tenant A guest context must include only its current approved document");
  assert.equal(approvedB.rows.length, 1, "tenant B guest context must include only its current approved document");
  assert.equal(approvedA.rows[0].content, tenants[0].approvedKnowledge);
  assert.equal(approvedB.rows[0].content, tenants[1].approvedKnowledge);
  assert.equal(JSON.stringify(approvedA.rows).includes(tenants[0].privateKnowledge), false, "unapproved tenant A knowledge must never enter guest context");
  assert.equal(JSON.stringify(approvedA.rows).includes("EXPIRED KNOWLEDGE"), false, "expired tenant A knowledge must never enter guest context");
  assert.equal(JSON.stringify(approvedA.rows).includes(tenants[1].approvedKnowledge), false, "tenant A guest context must never include tenant B knowledge");
  assert.equal(JSON.stringify(approvedB.rows).includes(tenants[0].approvedKnowledge), false, "tenant B guest context must never include tenant A knowledge");

  const crossEdit = await fetch(baseUrl + "/api/admin/knowledge/" + tenants[1].approvedKnowledgeId, {
    method: "PATCH",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ content: "Unauthorized cross-hotel edit attempt" }),
  });
  assert.equal(crossEdit.status, 404, "tenant A must not edit tenant B's approved knowledge");
  const ownEdit = await fetch(baseUrl + "/api/admin/knowledge/" + tenants[0].approvedKnowledgeId, {
    method: "PATCH",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ content: "Updated policy content requiring fresh approval" }),
  });
  assert.equal(ownEdit.status, 200, "tenant A must be able to update its own knowledge");
  const ownEditBody = await ownEdit.json();
  assert.equal(ownEditBody.document.approved, false, "editing approved content must automatically revoke approval");
  const afterEditA = await loadApprovedKnowledge(pool, orgA);
  assert.equal(afterEditA.rows.length, 0, "edited content must not return to guest context before reapproval");
  const afterEditB = await loadApprovedKnowledge(pool, orgB);
  assert.equal(afterEditB.rows.length, 1, "editing tenant A content must not affect tenant B guest context");

  const crossDelete = await fetch(baseUrl + "/api/admin/knowledge/" + tenants[1].knowledgeId, {
    method: "DELETE",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
  });
  assert.equal(crossDelete.status, 404, "tenant A must not delete tenant B's knowledge");
  const ownDelete = await fetch(baseUrl + "/api/admin/knowledge/" + tenants[0].knowledgeId, {
    method: "DELETE",
    headers: { cookie: cookieA, "X-CSRF-Token": tenants[0].csrfToken },
  });
  assert.equal(ownDelete.status, 200, "tenant A must be able to delete its own knowledge");
  const deletedA = await pool.query("SELECT id FROM knowledge_documents WHERE id=$1 AND organization_id=$2", [tenants[0].knowledgeId, orgA]);
  const preservedB = await pool.query("SELECT id FROM knowledge_documents WHERE id=$1 AND organization_id=$2", [tenants[1].knowledgeId, orgB]);
  assert.equal(deletedA.rowCount, 0, "tenant A's selected document must be deleted");
  assert.equal(preservedB.rowCount, 1, "tenant A deletion must not affect tenant B's document");
  console.log("PASS: tenant-scoped transcripts, knowledge, storage connections, PMS connections, guest booking queues, revenue offers, sale attribution and webhook inbox verified for two hotel workspaces.");
} finally {
  if (serverReady) {
    for (const tenant of tenants) {
      if (tenant.slug) {
        await pool.query("DELETE FROM organizations WHERE slug=$1", [tenant.slug]).catch(() => {});
      }
    }
  }
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      const timeout = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3000);
      child.once("exit", () => { clearTimeout(timeout); resolve(); });
    });
  }
  await pool.end();
}
