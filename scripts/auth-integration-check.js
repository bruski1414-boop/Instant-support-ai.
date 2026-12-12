const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createApp } = require("../server");
const { hashPassword } = require("../auth");

const USER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TENANT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_TENANT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ROLE = "veyra_auth_test";
const PASSWORD = "ci-only-test-password";

async function main() {
  const admin = new Pool({
    host: process.env.PGHOST || "127.0.0.1",
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || "postgres",
    password: process.env.PGPASSWORD || "postgres",
    database: process.env.PGDATABASE || "postgres",
  });
  let runtimePool;
  let server;
  let blockedServer;
  const slackDeliveries = [];
  const encryptionKey = Buffer.alloc(32, 7).toString("base64");
  const aiCalls = [];
  let syntheticNoticeVerified = true;
  try {
    await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT CONNECT ON DATABASE postgres TO ${ROLE}`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);

    const passwordHash = await hashPassword("a-ci-only-long-password");
    await admin.query("INSERT INTO organizations (id, name) VALUES ($1, 'Auth Test Hotel'), ($2, 'Other Test Hotel')", [TENANT_ID, OTHER_TENANT_ID]);
    await admin.query(
      "INSERT INTO users (id, email, password_hash) VALUES ($1, 'auth-test@example.test', $2)",
      [USER_ID, passwordHash]
    );
    await admin.query(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')",
      [TENANT_ID, USER_ID]
    );
    await admin.query(
      "INSERT INTO auth_credentials (user_id, email, password_hash) VALUES ($1, 'auth-test@example.test', $2)",
      [USER_ID, passwordHash]
    );

    runtimePool = new Pool({
      host: process.env.PGHOST || "127.0.0.1",
      port: Number(process.env.PGPORT || 5432),
      user: ROLE,
      password: PASSWORD,
      database: process.env.PGDATABASE || "postgres",
      max: 3,
    });
    const app = createApp({ dbPool: runtimePool, rateLimitLimit: 1000, env: { NODE_ENV: "test", TENANT_INTEGRATION_ENCRYPTION_KEY: encryptionKey, VEYRA_PRIVACY_POLICY_VERSION: "ci-2026-12", VEYRA_PRIVACY_POLICY_SHA256: "a".repeat(64), VEYRA_GUEST_PROCESSING_ENABLED: "true", VEYRA_BOOKING_PROCESSING_ENABLED: "true" }, guestNoticeVerifier: async ({ tenantId, scope }) => syntheticNoticeVerified && tenantId === TENANT_ID && ["guest_conversation_processing", "booking_data_processing"].includes(scope), fetchImpl: async (url, init) => { slackDeliveries.push({ url, payload: JSON.parse(init.body) }); return { ok: true, status: 200 }; }, openaiClient: { chat: { completions: { create: async (payload) => { aiCalls.push(payload); return { choices: [{ message: { content: JSON.stringify({ reply: "Breakfast is served from 7 AM to 10 AM.", needsHuman: false, handoffReason: "" }) } }] }; } } } }, logger: { error() {} } });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const origin = base;

    const invalid = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email: "auth-test@example.test", password: "incorrect-password" }),
    });
    assert.equal(invalid.status, 401, "invalid password must be rejected");

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email: "AUTH-TEST@example.test", password: "a-ci-only-long-password" }),
    });
    assert.equal(login.status, 200, "valid credentials should create a session");
    const cookieHeader = login.headers.get("set-cookie") || "";
    const sessionMatch = cookieHeader.match(/veyra_session=([^;,]+)/);
    const csrfMatch = cookieHeader.match(/veyra_csrf=([^;,]+)/);
    assert.ok(sessionMatch && csrfMatch, "login must set session and CSRF cookies");
    const cookies = `veyra_session=${sessionMatch[1]}; veyra_csrf=${csrfMatch[1]}`;

    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookies } });
    assert.equal(me.status, 200, "session should authenticate");
    const profile = await me.json();
    assert.equal(profile.authenticated, true);
    assert.equal(profile.user.email, "auth-test@example.test");
    assert.equal(profile.memberships.length, 1);
    assert.equal(profile.memberships[0].role, "owner");

    const dashboard = await fetch(`${base}/dashboard.html`, { headers: { cookie: cookies }, redirect: "manual" });
    assert.equal(dashboard.status, 200, "valid session and membership should open the dashboard");
    assert.match(await dashboard.text(), /Veyra AI command centre/);


    const workspacesResponse = await fetch(base + "/api/workspaces", { headers: { cookie: cookies } });
    assert.equal(workspacesResponse.status, 200);
    const workspaces = await workspacesResponse.json();
    assert.equal(workspaces.workspaces.length, 1, "only the user's own workspace should be listed");
    assert.equal(workspaces.workspaces[0].id, TENANT_ID);

    const csrfToken = decodeURIComponent(csrfMatch[1]);
    const workspaceHeaders = { cookie: cookies, "content-type": "application/json", "x-veyra-workspace": TENANT_ID, "x-csrf-token": csrfToken, origin };
    // Production-default app has no notice verifier and must deny guest processing.
    const blockedApp = createApp({
      dbPool: runtimePool,
      rateLimitLimit: 1000,
      env: { NODE_ENV: "test", VEYRA_PRIVACY_POLICY_VERSION: "ci-2026-12", VEYRA_PRIVACY_POLICY_SHA256: "a".repeat(64), VEYRA_GUEST_PROCESSING_ENABLED: "true", VEYRA_BOOKING_PROCESSING_ENABLED: "true" },
      openaiClient: { chat: { completions: { create: async (payload) => { aiCalls.push(payload); return { choices: [{ message: { content: JSON.stringify({ reply: "This should never run.", needsHuman: false }) } }] }; } } } },
      logger: { error() {} },
    });
    blockedServer = blockedApp.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
      blockedServer.once("listening", resolve);
      blockedServer.once("error", reject);
    });
    const blockedBase = `http://127.0.0.1:${blockedServer.address().port}`;

    const badPrivacyScope = await fetch(base + "/api/privacy/approvals", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ scope: "all_processing" }) });
    assert.equal(badPrivacyScope.status, 400, "privacy API must reject unsupported approval scopes");
    const guestApprovalResponse = await fetch(base + "/api/privacy/approvals", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ scope: "guest_conversation_processing", expiresAt: "2027-01-01T00:00:00.000Z" }) });
    assert.equal(guestApprovalResponse.status, 201, "workspace owner should be able to record scoped privacy authorization");
    const guestApproval = (await guestApprovalResponse.json()).approval;
    assert.equal(guestApproval.policy_version, "ci-2026-12");
    assert.equal(guestApproval.policy_sha256, "a".repeat(64));
    const bookingApprovalResponse = await fetch(base + "/api/privacy/approvals", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ scope: "booking_data_processing" }) });
    assert.equal(bookingApprovalResponse.status, 201, "booking-data authorization must be recorded as a separate scope");
    const privacyStatus = await fetch(base + "/api/privacy/approvals", { headers: workspaceHeaders });
    const privacyStatusBody = await privacyStatus.json();
    assert.equal(privacyStatus.status, 200);
    assert.equal(privacyStatusBody.policyConfigured, true);
    assert.equal(privacyStatusBody.approvals.length, 2);
    const revokeApproval = await fetch(base + "/api/privacy/approvals/" + guestApproval.id + "/revoke", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ reasonCode: "hotel_request" }) });
    assert.equal(revokeApproval.status, 200, "workspace owner should be able to revoke an active approval");
    assert.equal((await revokeApproval.json()).approval.revocation_reason_code, "hotel_request");
    const revokeAgain = await fetch(base + "/api/privacy/approvals/" + guestApproval.id + "/revoke", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ reasonCode: "hotel_request" }) });
    assert.equal(revokeAgain.status, 404, "privacy approval revocation must be one-way");
    const renewedGuestApproval = await fetch(base + "/api/privacy/approvals", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ scope: "guest_conversation_processing" }) });
    assert.equal(renewedGuestApproval.status, 201, "a new explicit grant should be required after revocation");
    const staleApprovalRevoke = await fetch(base + "/api/privacy/approvals/" + guestApproval.id + "/revoke", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ reasonCode: "hotel_request" }) });
    assert.equal(staleApprovalRevoke.status, 404, "revoking an old approval must not report success while a newer grant is current");
    const aiCallsBeforeDefaultBlock = aiCalls.length;
    const defaultBlockedGuest = await fetch(blockedBase + "/api/public/" + TENANT_ID + "/chat", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "What time is breakfast?" }),
    });
    assert.equal(defaultBlockedGuest.status, 503, "default production configuration must deny guest processing without a trusted notice verifier");
    assert.equal(aiCalls.length, aiCallsBeforeDefaultBlock, "default-denied guest messages must not reach the AI provider");
    const privacyAudit = await admin.query("SELECT action FROM audit_events WHERE tenant_id = $1 AND resource_type = 'tenant_privacy_approval' AND resource_id = $2 ORDER BY created_at", [TENANT_ID, guestApproval.id]);
    assert.deepEqual(privacyAudit.rows.map((row) => row.action), ["privacy.approval_granted", "privacy.approval_revoked"], "grant and revoke must be audited");

    const invalidDomains = await fetch(base + "/api/widget/domains", { method: "PUT", headers: workspaceHeaders, body: JSON.stringify({ origins: ["http://hotel.example"] }) });
    assert.equal(invalidDomains.status, 400, "website allowlist must reject non-HTTPS origins");
    const saveDomains = await fetch(base + "/api/widget/domains", { method: "PUT", headers: workspaceHeaders, body: JSON.stringify({ origins: ["https://www.hotel.example", "https://hotel.example"] }) });
    assert.equal(saveDomains.status, 200, "workspace owner should save approved website origins");
    const domainStatus = await fetch(base + "/api/widget/domains", { headers: workspaceHeaders });
    assert.deepEqual((await domainStatus.json()).origins, ["https://www.hotel.example", "https://hotel.example"]);
    const widgetAllowed = await fetch(base + "/widget.js?workspace=" + TENANT_ID, { headers: { referer: "https://www.hotel.example/" } });
    assert.equal(widgetAllowed.status, 200, "approved website origin should load the tenant launcher");
    assert.equal(widgetAllowed.headers.get("cache-control"), "no-store", "origin checks should not be bypassed by a shared cache");
    const widgetDenied = await fetch(base + "/widget.js?workspace=" + TENANT_ID, { headers: { referer: "https://attacker.example/" } });
    assert.equal(widgetDenied.status, 403, "unapproved website origin must be denied");
    const draftResponse = await fetch(base + "/api/knowledge", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ title: "Breakfast", content: "Breakfast is served from 7 AM to 10 AM." }) });
    assert.equal(draftResponse.status, 201, "owner should be able to create a draft knowledge document");
    const draft = (await draftResponse.json()).document;
    assert.equal(draft.approved_at, null, "new knowledge must start as a draft");
    const approveResponse = await fetch(base + "/api/knowledge/" + draft.id + "/approve", { method: "POST", headers: workspaceHeaders, body: "{}" });
    assert.equal(approveResponse.status, 200, "owner should be able to approve knowledge");
    const editResponse = await fetch(base + "/api/knowledge/" + draft.id, { method: "PUT", headers: workspaceHeaders, body: JSON.stringify({ title: "Breakfast", content: "Breakfast is served from 7 AM to 10 AM.", version: 1 }) });
    assert.equal(editResponse.status, 200, "owner should be able to edit knowledge");
    const edited = (await editResponse.json()).document;
    assert.equal(edited.version, 2, "knowledge edit should increment version");
    assert.equal(edited.approved_at, null, "editing approved facts must revoke approval");
    const reapproveResponse = await fetch(base + "/api/knowledge/" + draft.id + "/approve", { method: "POST", headers: workspaceHeaders, body: "{}" });
    assert.equal(reapproveResponse.status, 200, "edited knowledge should be approvable again");

    const otherTenantResponse = await fetch(base + "/api/knowledge", { headers: { cookie: cookies, "x-veyra-workspace": OTHER_TENANT_ID } });
    assert.equal(otherTenantResponse.status, 403, "membership check must block another hotel's data");

    const conversationResponse = await fetch(base + "/api/conversations", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ channel: "website" }) });
    assert.equal(conversationResponse.status, 201, "staff should be able to create a conversation");
    const conversation = (await conversationResponse.json()).conversation;
    const staffMessage = await fetch(base + "/api/conversations/" + conversation.id + "/messages", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ body: "Our team will review this request." }) });
    assert.equal(staffMessage.status, 201, "staff message should be stored");
    const statusResponse = await fetch(base + "/api/conversations/" + conversation.id + "/status", { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ status: "resolved" }) });
    assert.equal(statusResponse.status, 200, "staff should be able to resolve a conversation");
    const detail = await fetch(base + "/api/conversations/" + conversation.id, { headers: workspaceHeaders });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).messages.length, 1);

    const taskPayload = { category: "buggy_transport_request", title: "Synthetic buggy pickup", description: "Test-only staff task", conversationId: conversation.id };
    const taskHeaders = { ...workspaceHeaders, "idempotency-key": "ci-task-create-key-0001" };
    const taskCreate = await fetch(base + "/api/tasks", { method: "POST", headers: taskHeaders, body: JSON.stringify(taskPayload) });
    assert.equal(taskCreate.status, 201, "workspace owner should create a tenant-scoped task");
    const createdTask = (await taskCreate.json()).task;
    assert.equal(createdTask.status, "pending");
    assert.equal(createdTask.version, 1);

    const taskDuplicate = await fetch(base + "/api/tasks", { method: "POST", headers: taskHeaders, body: JSON.stringify(taskPayload) });
    assert.equal(taskDuplicate.status, 200, "identical idempotent task request should return the original task");
    assert.equal((await taskDuplicate.json()).task.id, createdTask.id);

    const taskKeyConflict = await fetch(base + "/api/tasks", { method: "POST", headers: taskHeaders, body: JSON.stringify({ ...taskPayload, title: "Different task with reused key" }) });
    assert.equal(taskKeyConflict.status, 409, "reusing an idempotency key for a different payload must conflict");

    const taskList = await fetch(base + "/api/tasks", { headers: workspaceHeaders });
    assert.equal(taskList.status, 200);
    assert.ok((await taskList.json()).tasks.some((task) => task.id === createdTask.id));

    const taskOtherTenant = await fetch(base + "/api/tasks", { headers: { cookie: cookies, "x-veyra-workspace": OTHER_TENANT_ID } });
    assert.equal(taskOtherTenant.status, 403, "task API must reject a workspace without membership");

    const skippedTaskState = await fetch(base + "/api/tasks/" + createdTask.id, { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ version: 1, status: "completed" }) });
    assert.equal(skippedTaskState.status, 409, "a task must not skip directly from pending to completed");
    const taskAfterRejectedTransition = await fetch(base + "/api/tasks/" + createdTask.id, { headers: workspaceHeaders });
    assert.equal(taskAfterRejectedTransition.status, 200);
    assert.equal((await taskAfterRejectedTransition.json()).events.length, 1, "a rejected transition must not append a history event");

    const assignTask = await fetch(base + "/api/tasks/" + createdTask.id, { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ version: 1, status: "assigned", assignedToUserId: USER_ID }) });
    assert.equal(assignTask.status, 200, "task should be assignable to a member of the same workspace");
    const assignedTask = (await assignTask.json()).task;
    assert.equal(assignedTask.status, "assigned");
    assert.equal(assignedTask.version, 2);

    const staleTaskUpdate = await fetch(base + "/api/tasks/" + createdTask.id, { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ version: 1, status: "in_progress" }) });
    assert.equal(staleTaskUpdate.status, 409, "stale task versions must not overwrite newer changes");

    const startTask = await fetch(base + "/api/tasks/" + createdTask.id, { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ version: 2, status: "in_progress" }) });
    assert.equal(startTask.status, 200);
    const progressTask = (await startTask.json()).task;

    const completeTask = await fetch(base + "/api/tasks/" + createdTask.id, { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ version: progressTask.version, status: "completed" }) });
    assert.equal(completeTask.status, 200);
    const completedTask = (await completeTask.json()).task;
    assert.equal(completedTask.status, "completed");
    assert.ok(completedTask.completed_at, "completion timestamp should be recorded");

    const reopenCompleted = await fetch(base + "/api/tasks/" + createdTask.id, { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ version: completedTask.version, status: "pending" }) });
    assert.equal(reopenCompleted.status, 409, "completed tasks must remain terminal in the first release");

    const reassignCompleted = await fetch(base + "/api/tasks/" + createdTask.id, { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ version: completedTask.version, assignedToUserId: null }) });
    assert.equal(reassignCompleted.status, 409, "terminal tasks must not be reassigned");

    const taskDetail = await fetch(base + "/api/tasks/" + createdTask.id, { headers: workspaceHeaders });
    assert.equal(taskDetail.status, 200);
    const taskHistory = await taskDetail.json();
    assert.equal(taskHistory.events.length, 5, "task history should record creation, assignment and each status transition");

    // Booking intake API: staff-confirmed availability, tenant deposit policy,
    // idempotent creation, and read-only access to the operation history.
    const bookingPolicyResponse = await fetch(base + "/api/deposit-policy", {
      method: "PUT",
      headers: workspaceHeaders,
      body: JSON.stringify({ depositType: "percentage", percentage: 50, fixedAmount: null, currency: "THB", enabled: true, minDepositAmount: "0.01", maxDepositAmount: null }),
    });
    assert.equal(bookingPolicyResponse.status, 200, "workspace owner should configure the booking deposit policy");
    const arrivalDate = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const departureDate = new Date(Date.now() + 32 * 86400000).toISOString().slice(0, 10);
    const bookingPayload = {
      provider: "test-pms",
      availabilityConfirmed: true,
      guestFullName: "CI Booking Guest",
      guestPhone: "+66812345678",
      arrivalDate,
      departureDate,
      roomType: "Deluxe",
      occupancy: 2,
      currency: "THB",
      totalAmount: "10000.00",
    };
    const bookingHeaders = { ...workspaceHeaders, "idempotency-key": "ci-booking-api-key-0001" };
    syntheticNoticeVerified = false;
    const defaultBlockedBooking = await fetch(base + "/api/bookings", {
      method: "POST", headers: bookingHeaders, body: JSON.stringify(bookingPayload),
    });
    syntheticNoticeVerified = true;
    assert.equal(defaultBlockedBooking.status, 503, "booking intake must deny when the trusted notice verifier cannot verify the guest");
    const defaultBlockedBookingRows = await admin.query("SELECT count(*)::int AS count FROM booking_operations WHERE tenant_id = $1 AND guest_phone = $2", [TENANT_ID, bookingPayload.guestPhone]);
    assert.equal(defaultBlockedBookingRows.rows[0].count, 0, "denied booking intake must not persist guest personal data");

    const bookingCreateResponse = await fetch(base + "/api/bookings", {
      method: "POST", headers: bookingHeaders, body: JSON.stringify(bookingPayload),
    });
    assert.equal(bookingCreateResponse.status, 201, "staff should create an availability-checked booking operation");
    const bookingCreated = await bookingCreateResponse.json();
    assert.equal(bookingCreated.booking.state, "availability_checked");
    assert.equal(bookingCreated.booking.deposit_amount, "5000.00", "50 percent deposit policy should be applied");
    assert.equal(bookingCreated.quote.remainingAmount, "5000.00");
    assert.equal(bookingCreated.replayed, false);
    assert.match(bookingCreated.message, /No payment was taken and no hotel reservation was created/);

    const bookingReplayResponse = await fetch(base + "/api/bookings", {
      method: "POST", headers: bookingHeaders, body: JSON.stringify(bookingPayload),
    });
    assert.equal(bookingReplayResponse.status, 200, "same idempotency key and payload should replay the original booking");
    const bookingReplay = await bookingReplayResponse.json();
    assert.equal(bookingReplay.booking.id, bookingCreated.booking.id);
    assert.equal(bookingReplay.replayed, true);

    const concurrentBookingHeaders = { ...workspaceHeaders, "idempotency-key": "ci-booking-concurrent-0001" };
    const concurrentBookingRequests = await Promise.all([
      fetch(base + "/api/bookings", { method: "POST", headers: concurrentBookingHeaders, body: JSON.stringify(bookingPayload) }),
      fetch(base + "/api/bookings", { method: "POST", headers: concurrentBookingHeaders, body: JSON.stringify(bookingPayload) }),
    ]);
    assert.deepEqual(concurrentBookingRequests.map((response) => response.status).sort(), [200, 201]);
    const concurrentBookingBodies = await Promise.all(concurrentBookingRequests.map((response) => response.json()));
    assert.equal(concurrentBookingBodies[0].booking.id, concurrentBookingBodies[1].booking.id, "concurrent duplicate requests must create only one booking operation");

    const bookingConflictResponse = await fetch(base + "/api/bookings", {
      method: "POST", headers: bookingHeaders, body: JSON.stringify({ ...bookingPayload, roomType: "Suite" }),
    });
    assert.equal(bookingConflictResponse.status, 409, "reusing a booking idempotency key with changed details must conflict");

    const unverifiedAvailability = await fetch(base + "/api/bookings", {
      method: "POST",
      headers: { ...workspaceHeaders, "idempotency-key": "ci-booking-unverified-0001" },
      body: JSON.stringify({ ...bookingPayload, availabilityConfirmed: false }),
    });
    assert.equal(unverifiedAvailability.status, 400, "booking intake must require explicit staff availability confirmation");

    const bookingListResponse = await fetch(base + "/api/bookings", { headers: workspaceHeaders });
    assert.equal(bookingListResponse.status, 200);
    assert.ok((await bookingListResponse.json()).bookings.some((item) => item.id === bookingCreated.booking.id));

    const firstBookingPageResponse = await fetch(base + "/api/bookings?limit=1", { headers: workspaceHeaders });
    assert.equal(firstBookingPageResponse.status, 200);
    const firstBookingPage = await firstBookingPageResponse.json();
    assert.equal(firstBookingPage.bookings.length, 1);
    assert.equal(firstBookingPage.page.limit, 1);
    assert.equal(firstBookingPage.page.hasMore, true, "the booking queue should signal another page when records remain");
    assert.equal(typeof firstBookingPage.page.nextCursor, "string");
    const secondBookingPageResponse = await fetch(base + "/api/bookings?limit=1&cursor=" + encodeURIComponent(firstBookingPage.page.nextCursor), { headers: workspaceHeaders });
    assert.equal(secondBookingPageResponse.status, 200);
    const secondBookingPage = await secondBookingPageResponse.json();
    assert.equal(secondBookingPage.bookings.length, 1);
    assert.notEqual(firstBookingPage.bookings[0].id, secondBookingPage.bookings[0].id, "cursor pagination must not repeat a booking");
    assert.equal(secondBookingPage.page.hasMore, false, "the final booking page should not advertise another page");
    const invalidBookingLimit = await fetch(base + "/api/bookings?limit=101", { headers: workspaceHeaders });
    assert.equal(invalidBookingLimit.status, 400, "booking page size must be bounded");
    const invalidBookingCursor = await fetch(base + "/api/bookings?cursor=not-a-valid-cursor", { headers: workspaceHeaders });
    assert.equal(invalidBookingCursor.status, 400, "malformed booking cursors must be rejected");

    const bookingDetailResponse = await fetch(base + "/api/bookings/" + bookingCreated.booking.id, { headers: workspaceHeaders });
    assert.equal(bookingDetailResponse.status, 200);
    const bookingDetail = await bookingDetailResponse.json();
    assert.equal(bookingDetail.booking.guest_phone, "+66812345678");
    assert.equal(bookingDetail.events.length, 1);
    assert.equal(bookingDetail.events[0].event_type, "created");

    const bookingOtherTenant = await fetch(base + "/api/bookings", {
      headers: { cookie: cookies, "x-veyra-workspace": OTHER_TENANT_ID },
    });
    assert.equal(bookingOtherTenant.status, 403, "booking API must reject a workspace without membership");

    // Booking state-machine integration: payment must succeed before reservation confirmation.
    const bookingInsert = await admin.query(
      "INSERT INTO booking_operations (tenant_id, provider, guest_full_name, guest_phone, arrival_date, departure_date, room_type, occupancy, currency, total_amount, deposit_amount, idempotency_key) VALUES ($1, 'test-pms', 'CI Guest', '+66812345678', CURRENT_DATE + 30, CURRENT_DATE + 32, 'Deluxe', 2, 'THB', 10000.00, 5000.00, $2) RETURNING id",
      [TENANT_ID, "booking-ci-valid-0001"],
    );
    const bookingId = bookingInsert.rows[0].id;
    await assert.rejects(
      admin.query("UPDATE booking_operations SET state = 'confirmed' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]),
      /invalid booking operation state transition/,
      "booking must not jump directly to confirmed",
    );
    await admin.query("UPDATE booking_operations SET state = 'hold_pending' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]);
    await admin.query("UPDATE booking_operations SET state = 'held' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]);
    await admin.query("UPDATE booking_operations SET state = 'payment_pending' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]);
    await assert.rejects(
      admin.query("UPDATE booking_operations SET state = 'payment_verified' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]),
      /successful payment session is required/,
      "booking must not be marked paid without a successful provider payment session",
    );
    const paymentSession = await admin.query(
      "INSERT INTO booking_payment_sessions (tenant_id, booking_operation_id, provider_system, provider_session_ref, idempotency_key, amount_minor, currency, expires_at) VALUES ($1, $2, 'test-payments', 'ci-session-0001', 'booking-ci-payment-0001', 500000, 'THB', now() + interval '15 minutes') RETURNING id",
      [TENANT_ID, bookingId],
    );
    await admin.query("UPDATE booking_payment_sessions SET status = 'pending' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, paymentSession.rows[0].id]);
    await admin.query("UPDATE booking_payment_sessions SET status = 'succeeded', provider_payment_ref = 'ci-payment-0001', paid_at = now() WHERE tenant_id = $1 AND id = $2", [TENANT_ID, paymentSession.rows[0].id]);
    await admin.query("UPDATE booking_operations SET state = 'payment_verified' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]);
    await admin.query("UPDATE booking_operations SET state = 'reservation_confirm_pending' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]);
    await assert.rejects(
      admin.query("UPDATE booking_operations SET state = 'confirmed' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]),
      /provider reservation reference/,
      "payment alone must not mark a reservation confirmed",
    );
    await admin.query("UPDATE booking_operations SET state = 'confirmed', provider_reservation_ref = 'ci-reservation-0001' WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]);
    const confirmedBooking = await admin.query("SELECT state, provider_reservation_ref FROM booking_operations WHERE tenant_id = $1 AND id = $2", [TENANT_ID, bookingId]);
    assert.equal(confirmedBooking.rows[0].state, "confirmed");
    assert.equal(confirmedBooking.rows[0].provider_reservation_ref, "ci-reservation-0001");

    const noteFollowup = await fetch(base + "/api/public/" + TENANT_ID + "/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: conversation.id, message: "What time is breakfast?" }) });
    assert.equal(noteFollowup.status, 200, "guest should be able to continue after an internal staff note");
    const latestAiPrompt = aiCalls.at(-1);
    assert.ok(latestAiPrompt, "guest follow-up should invoke the AI provider");
    assert.equal(latestAiPrompt.messages.some((item) => item.content === "Our team will review this request."), false, "internal staff notes must never be included in guest-facing AI context");
    assert.ok(latestAiPrompt.messages.some((item) => item.role === "user" && item.content === "What time is breakfast?"), "the current guest message should remain in AI context");

    const missingCsrf = await fetch(base + "/api/integrations/slack", { method: "POST", headers: { cookie: cookies, "content-type": "application/json", "x-veyra-workspace": TENANT_ID, origin }, body: JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/test/tenant/secret" }) });
    assert.equal(missingCsrf.status, 403, "authenticated mutations must reject requests without CSRF validation");
    const invalidIntegration = await fetch(base + "/api/integrations/slack", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ webhookUrl: "https://example.com/steal" }) });
    assert.equal(invalidIntegration.status, 400, "only approved Slack webhook hosts should be accepted");
    const saveIntegration = await fetch(base + "/api/integrations/slack", { method: "POST", headers: workspaceHeaders, body: JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/test/tenant/secret" }) });
    assert.equal(saveIntegration.status, 201, "workspace owner should be able to save an encrypted Slack integration");
    assert.equal((await saveIntegration.json()).secretReturned, false, "webhook secret must never be returned to the browser");
    const integrationStatus = await fetch(base + "/api/integrations/slack", { headers: workspaceHeaders });
    const integrationInfo = await integrationStatus.json();
    assert.equal(integrationInfo.configured, true);
    assert.equal(integrationInfo.encryptionReady, true);
    assert.equal(JSON.stringify(integrationInfo).includes("secret"), false, "integration status must not expose credentials");
    const testNotification = await fetch(base + "/api/integrations/slack/test", { method: "POST", headers: workspaceHeaders, body: "{}" });
    assert.equal(testNotification.status, 200, "owner should be able to send a test notification");
    assert.equal((await testNotification.json()).delivered, true);
    assert.equal(slackDeliveries.length, 1, "test endpoint should send one Slack notification");

    const guestResponse = await fetch(base + "/api/public/" + TENANT_ID + "/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "What time is breakfast?" }) });
    assert.equal(guestResponse.status, 200, "public guest chat should answer from approved tenant knowledge");
    const guestBody = await guestResponse.json();
    assert.match(guestBody.reply, /7 AM to 10 AM/);
    assert.ok(guestBody.conversationId);
    const guestHistory = await fetch(base + "/api/conversations/" + guestBody.conversationId, { headers: workspaceHeaders });
    assert.equal((await guestHistory.json()).messages.length, 2, "guest and assistant messages should be persisted");

    const escalationResponse = await fetch(base + "/api/public/" + TENANT_ID + "/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "I need a refund for my booking." }) });
    assert.equal(escalationResponse.status, 200, "sensitive guest requests should be safely escalated");
    const escalation = await escalationResponse.json();
    assert.equal(escalation.needsHuman, true);
    assert.equal(escalation.handoffStatus, "staff-queue");
    assert.equal(escalation.notificationStatus, "notified", "tenant Slack notification should be delivered for a handoff");
    assert.equal(slackDeliveries.length, 2, "guest escalation should trigger a tenant-specific Slack notification");
    assert.match(slackDeliveries[1].payload.text, /Guest message content was not forwarded/);
    assert.match(slackDeliveries[1].payload.text, new RegExp(escalation.conversationId));
    const guestFollowup = await fetch(base + "/api/public/" + TENANT_ID + "/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: escalation.conversationId, message: "Thank you, can someone please help me?" }) });
    assert.equal(guestFollowup.status, 200, "guest should be able to continue an existing conversation");
    const preservedQueue = await admin.query("SELECT status FROM conversations WHERE tenant_id = $1 AND id = $2", [TENANT_ID, escalation.conversationId]);
    assert.equal(preservedQueue.rows[0].status, "waiting_staff", "a guest follow-up must not silently remove an unresolved conversation from the staff queue");
    const retentionRead = await fetch(base + "/api/privacy/retention", { headers: workspaceHeaders });
    assert.equal((await retentionRead.json()).conversationRetentionDays, 90, "new workspaces should have a 90-day retention default");
    const retentionWrite = await fetch(base + "/api/privacy/retention", { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ conversationRetentionDays: 30 }) });
    assert.equal(retentionWrite.status, 200, "workspace owner should be able to set retention");
    const oldConversation = (await admin.query("INSERT INTO conversations (tenant_id, channel, status, started_at, updated_at) VALUES ($1, 'website', 'resolved', now() - interval '40 days', now() - interval '40 days') RETURNING id", [TENANT_ID])).rows[0].id;
    await fetch(base + "/api/handoffs", { headers: workspaceHeaders });
    const oldConversationCheck = await admin.query("SELECT id FROM conversations WHERE tenant_id = $1 AND id = $2", [TENANT_ID, oldConversation]);
    assert.equal(oldConversationCheck.rowCount, 0, "expired conversations should be purged on workspace access");
    const retentionAudit = await admin.query("SELECT metadata FROM audit_events WHERE tenant_id = $1 AND action = 'conversations.retention_purged' ORDER BY created_at DESC LIMIT 1", [TENANT_ID]);
    assert.equal(retentionAudit.rows[0].metadata.deleted_count, 1, "retention purge should create an audit record");

    const handoffInbox = await fetch(base + "/api/handoffs", { headers: workspaceHeaders });
    assert.equal(handoffInbox.status, 200, "authenticated workspace staff should be able to load the handoff inbox");
    const inboxBody = await handoffInbox.json();
    assert.equal(inboxBody.delivery, "dashboard-queue-only", "the API must not imply external notification delivery");
    assert.ok(inboxBody.handoffs.some((item) => item.id === escalation.conversationId), "escalated guest conversation should appear in the staff queue");
    const resolveEscalation = await fetch(base + "/api/conversations/" + escalation.conversationId + "/status", { method: "PATCH", headers: workspaceHeaders, body: JSON.stringify({ status: "resolved" }) });
    assert.equal(resolveEscalation.status, 200, "staff should be able to resolve an escalated handoff");
    const deleteConversation = await fetch(base + "/api/conversations/" + escalation.conversationId, { method: "DELETE", headers: workspaceHeaders });
    assert.equal(deleteConversation.status, 200, "workspace owner should be able to permanently delete a conversation");
    assert.equal((await deleteConversation.json()).deleted, true);
    const deletedDetail = await fetch(base + "/api/conversations/" + escalation.conversationId, { headers: workspaceHeaders });
    assert.equal(deletedDetail.status, 404, "deleted conversation and its messages must no longer be accessible");
    const deleteAudit = await admin.query("SELECT action FROM audit_events WHERE tenant_id = $1 AND resource_id = $2 AND action = 'conversation.deleted'", [TENANT_ID, escalation.conversationId]);
    assert.equal(deleteAudit.rowCount, 1, "permanent deletion must leave an audit record");

    const removeIntegration = await fetch(base + "/api/integrations/slack", { method: "DELETE", headers: workspaceHeaders });
    assert.equal(removeIntegration.status, 200, "owner should be able to remove the Slack integration");
    const disabledStatus = await fetch(base + "/api/integrations/slack", { headers: workspaceHeaders });
    assert.equal((await disabledStatus.json()).configured, false);
    const emptyInbox = await fetch(base + "/api/handoffs", { headers: workspaceHeaders });
    assert.equal((await emptyInbox.json()).handoffs.some((item) => item.id === escalation.conversationId), false, "resolved handoffs should leave the active queue");

    const csrf = decodeURIComponent(csrfMatch[1]);
    const logout = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: cookies, "x-csrf-token": csrf, origin },
    });
    assert.equal(logout.status, 200, "CSRF-protected logout should revoke session");
    const afterLogout = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookies } });
    assert.equal(afterLogout.status, 401, "revoked session must no longer authenticate");
    const dashboardAfterLogout = await fetch(`${base}/dashboard.html`, { headers: { cookie: cookies }, redirect: "manual" });
    assert.equal(dashboardAfterLogout.status, 303, "revoked session must not open the dashboard");
    assert.equal(dashboardAfterLogout.headers.get("location"), "/login.html");

    process.stdout.write("PostgreSQL-backed login, tenant-scoped knowledge, conversations, guest chat, cross-tenant denial, dashboard gate, CSRF logout, and session revocation passed.\n");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (blockedServer) await new Promise((resolve) => blockedServer.close(resolve));
    if (runtimePool) await runtimePool.end();
    try {
      await admin.query("ALTER TABLE tenant_privacy_approvals DISABLE TRIGGER tenant_privacy_approvals_immutable");
      try {
        await admin.query("DELETE FROM organizations WHERE id = ANY($1::uuid[])", [[TENANT_ID, OTHER_TENANT_ID]]);
      } finally {
        await admin.query("ALTER TABLE tenant_privacy_approvals ENABLE TRIGGER tenant_privacy_approvals_immutable");
      }
      await admin.query("DELETE FROM users WHERE id = $1", [USER_ID]);
      await admin.query(`DROP OWNED BY ${ROLE}`);
      await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
    } catch (error) {
      process.stderr.write(`Test cleanup warning: ${error.message}\n`);
    }
    await admin.end();
  }
}

main().catch((error) => {
  process.stderr.write(`Authentication integration test failed: ${error.stack || error.message}\n`);
  process.exitCode = 1;
});
