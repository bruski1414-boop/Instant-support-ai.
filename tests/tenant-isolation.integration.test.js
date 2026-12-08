const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { encryptWebhookConfig } = require("../staff-webhook-security");
const { loadApprovedKnowledge } = require("../hotel-knowledge");
const { generateGuestSupportAnswer } = require("../guest-support-engine");

const databaseUrl = process.env.TEST_DATABASE_URL;
test("two hotel workspaces remain isolated across live API resources", { skip: !databaseUrl }, async (t) => {
  const pool = new Pool({ connectionString: databaseUrl });
  let child;
  let baseUrl;
  let mockAiServer;
  const capturedAiPrompts = [];
  const capturedAiRequests = [];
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
    if (mockAiServer) await new Promise((resolve) => mockAiServer.close(resolve));
    await pool.end();
  });

  mockAiServer = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url.startsWith("/v1/models/")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "gpt-4.1-mini",
        object: "model",
        created: 1,
        owned_by: "integration-test",
      }));
      return;
    }
    const chunks = [];

    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const systemPrompt = payload.messages?.[0]?.content || "";
    capturedAiPrompts.push(systemPrompt);
    capturedAiRequests.push(payload.messages);
    const isAlpha = systemPrompt.includes("Alpha serves breakfast at 7am.");
    const evidence = isAlpha
      ? "Alpha serves breakfast at 7am."
      : "Beta serves breakfast at 8am.";
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "chatcmpl-tenant-isolation",
      object: "chat.completion",
      created: 1,
      model: "tenant-isolation-test",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: JSON.stringify({
            reply: isAlpha ? "Breakfast is served at 7am." : "Breakfast is served at 8am.",
            needsHuman: false,
            handoffReason: "",
            evidence: [evidence],
          }),
        },
        finish_reason: "stop",
      }],
    }));
  });
  await new Promise((resolve, reject) => {
    mockAiServer.once("error", reject);
    mockAiServer.listen(0, "127.0.0.1", resolve);
  });
  const mockAiUrl = `http://127.0.0.1:${mockAiServer.address().port}/v1`;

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
      OPENAI_API_KEY: "integration-test-key",
      OPENAI_BASE_URL: mockAiUrl,
      BOOTSTRAP_TOKEN: bootstrapToken,
      PLATFORM_PROVISIONING_TOKEN: provisioningToken,
      STAFF_WEBHOOK_ENCRYPTION_KEY: webhookEncryptionKey,
      GUEST_DATA_STORAGE_ENABLED: "true",
      DURABLE_BACKUPS_VERIFIED: "true",
      TENANT_ISOLATION_TESTS_PASSED: "true",
      PROVIDER_OAUTH_TESTED: "true",
      HOTEL_PRIVACY_APPROVED: "true",
      STAFF_HANDOFF_TESTED: "true",
      PILOT_RELEASE_APPROVED: "true",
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
    "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,review_due_at,updated_by) VALUES($1,'Alpha breakfast','food','Alpha serves breakfast at 7am.',true,CURRENT_DATE + INTERVAL '30 days',$2) RETURNING id",
    [alphaId, alphaUser.rows[0].id]
  );
  const betaDoc = await pool.query(
    "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,review_due_at,updated_by) VALUES($1,'Beta breakfast','food','Beta serves breakfast at 8am.',true,CURRENT_DATE + INTERVAL '30 days',$2) RETURNING id",
    [betaId, betaUser.rows[0].id]
  );
  await pool.query(
    "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,review_due_at) VALUES($1,'Alpha unapproved note','internal','Alpha unapproved staff-only note.',false,CURRENT_DATE + INTERVAL '30 days'),($2,'Beta unapproved note','internal','Beta unapproved staff-only note.',false,CURRENT_DATE + INTERVAL '30 days'),($1,'Alpha expired policy','internal','Alpha expired policy details.',true,CURRENT_DATE - INTERVAL '1 day'),($2,'Beta expired policy','internal','Beta expired policy details.',true,CURRENT_DATE - INTERVAL '1 day')",
    [alphaId, betaId]
  );
  const [alphaApprovedKnowledge, betaApprovedKnowledge] = await Promise.all([
    loadApprovedKnowledge(pool, alphaId),
    loadApprovedKnowledge(pool, betaId),
  ]);
  assert.deepEqual(alphaApprovedKnowledge.rows.map((document) => document.title), ["Alpha breakfast"]);
  assert.deepEqual(betaApprovedKnowledge.rows.map((document) => document.title), ["Beta breakfast"]);
  assert.ok(!JSON.stringify(alphaApprovedKnowledge.rows).includes("Beta serves breakfast"));
  assert.ok(!JSON.stringify(betaApprovedKnowledge.rows).includes("Alpha serves breakfast"));

  async function captureGuestAiPrompt(hotelName, documents) {
    let systemPrompt = "";
    const approvedKnowledge = documents.map((document) =>
      "[" + document.category + "] " + document.title + "\n" + document.content
    ).join("\n\n").slice(0, 26000);
    await generateGuestSupportAnswer({
      ai: {
        chat: {
          completions: {
            async create(request) {
              systemPrompt = request.messages[0].content;
              return { choices: [{ message: { content: "not-json" } }] };
            },
          },
        },
      },
      model: "tenant-isolation-test",
      hotelName,
      approvedKnowledge,
      message: "What time is breakfast?",
    });
    return systemPrompt;
  }

  const [alphaGuestPrompt, betaGuestPrompt] = await Promise.all([
    captureGuestAiPrompt("Hotel Alpha", alphaApprovedKnowledge.rows),
    captureGuestAiPrompt("Hotel Beta", betaApprovedKnowledge.rows),
  ]);
  assert.match(alphaGuestPrompt, /Alpha serves breakfast at 7am/);
  assert.doesNotMatch(alphaGuestPrompt, /Beta serves breakfast at 8am/);
  assert.match(betaGuestPrompt, /Beta serves breakfast at 8am/);
  assert.doesNotMatch(betaGuestPrompt, /Alpha serves breakfast at 7am/);
  for (const prompt of [alphaGuestPrompt, betaGuestPrompt]) {
    assert.doesNotMatch(prompt, /unapproved staff-only note/);
    assert.doesNotMatch(prompt, /expired policy details/);
  }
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
  await pool.query(
    "INSERT INTO organization_integration_checks(organization_id,integration,verified_at) VALUES($1,'ai_provider',now()),($1,'staff_webhook',now()),($2,'ai_provider',now()),($2,'staff_webhook',now())",
    [alphaId, betaId]
  );

  const alphaSession = await login("hotel-alpha", "owner@alpha.test");
  const betaSession = await login("hotel-beta", "owner@beta.test");

  const normalizedAlphaSettings = await request("/api/admin/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ website_url: "https://alpha.test/", support_email: "alpha@alpha.test", timezone: "UTC", language: "en" })
  }, alphaSession);
  assert.equal(normalizedAlphaSettings.status, 200, "hotel profile should accept and normalize a trailing slash on the website origin: " + await normalizedAlphaSettings.clone().text());

  const alphaCors = await fetch(baseUrl + "/api/public/hotel-alpha/chat", { method: "OPTIONS", headers: { Origin: "https://alpha.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  const betaCors = await fetch(baseUrl + "/api/public/hotel-beta/chat", { method: "OPTIONS", headers: { Origin: "https://beta.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  const alphaToBetaCors = await fetch(baseUrl + "/api/public/hotel-beta/chat", { method: "OPTIONS", headers: { Origin: "https://alpha.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  const betaToAlphaCors = await fetch(baseUrl + "/api/public/hotel-alpha/chat", { method: "OPTIONS", headers: { Origin: "https://beta.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  assert.equal(alphaCors.headers.get("access-control-allow-origin"), "https://alpha.test", "Hotel Alpha's saved website origin should be allowed");
  assert.equal(betaCors.headers.get("access-control-allow-origin"), "https://beta.test", "Hotel Beta's saved website origin should be allowed");
  assert.equal(alphaToBetaCors.headers.get("access-control-allow-origin"), null, "Hotel Alpha's website must not be allowed to call Hotel Beta's guest API");
  assert.equal(betaToAlphaCors.headers.get("access-control-allow-origin"), null, "Hotel Beta's website must not be allowed to call Hotel Alpha's guest API");

  const alphaAiCheck = await request("/api/admin/integrations/test-ai", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, alphaSession);
  assert.equal(alphaAiCheck.status, 200, "the isolated mock AI provider should pass the model-access verification");
  assert.equal((await alphaAiCheck.json()).verified, true);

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

  for (const [session, expectedHandoff] of [
    [alphaSession, false],
    [betaSession, true],
  ]) {
    const onboarding = await request("/api/admin/onboarding", {}, session);
    assert.equal(onboarding.status, 200);
    const state = await onboarding.json();
    assert.equal(
      state.checks.find((item) => item.key === "handoff").done,
      expectedHandoff,
      "each hotel should see only its own verified staff handoff state"
    );
    assert.equal(state.checks.find((item) => item.key === "ai").done, true);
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
    assert.ok(payload.includes(result.isAlpha ? "Private Alpha guest message" : "Private Beta guest message"));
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

  await pool.query(
    "INSERT INTO organization_staff_webhooks(organization_id,encrypted_config,status) VALUES($1,$2,'configured') ON CONFLICT(organization_id) DO UPDATE SET encrypted_config=EXCLUDED.encrypted_config,status='configured'",
    [alphaId, encryptWebhookConfig({ url: "https://alpha.example.test/veyra", secret: "alpha-signing-secret-for-integration-test" }, webhookEncryptionKey)]
  );
  await pool.query(
    "INSERT INTO organization_integration_checks(organization_id,integration,verified_at) VALUES($1,'staff_webhook',now()) ON CONFLICT(organization_id,integration) DO UPDATE SET verified_at=now()",
    [alphaId]
  );

  const [alphaGuestChat, betaGuestChat] = await Promise.all([
    request("/api/public/hotel-alpha/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "What time is breakfast?" }),
    }),
    request("/api/public/hotel-beta/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "What time is breakfast?" }),
    }),
  ]);
  assert.equal(alphaGuestChat.status, 200, "Hotel Alpha guest chat should use its verified tenant context: " + await alphaGuestChat.clone().text());
  assert.equal(betaGuestChat.status, 200, "Hotel Beta guest chat should use its verified tenant context: " + await betaGuestChat.clone().text());
  const [alphaGuestBody, betaGuestBody] = await Promise.all([alphaGuestChat.json(), betaGuestChat.json()]);
  assert.equal(alphaGuestBody.reply, "Breakfast is served at 7am.");
  assert.equal(betaGuestBody.reply, "Breakfast is served at 8am.");
  assert.ok(alphaGuestBody.conversationId);
  assert.ok(betaGuestBody.conversationId);
  assert.equal(capturedAiPrompts.length, 2);
  assert.ok(capturedAiPrompts.some((prompt) =>
    prompt.includes("Alpha serves breakfast at 7am.") && !prompt.includes("Beta serves breakfast at 8am.")
  ));
  assert.ok(capturedAiPrompts.some((prompt) =>
    prompt.includes("Beta serves breakfast at 8am.") && !prompt.includes("Alpha serves breakfast at 7am.")
  ));

  const crossTenantGuestReplay = await request("/api/public/hotel-beta/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "What time is breakfast?",
      conversationId: alphaGuestBody.conversationId,
      conversationToken: alphaGuestBody.conversationToken,
    }),
  });
  assert.equal(
    crossTenantGuestReplay.status,
    404,
    "a guest conversation ID and access token from Hotel Alpha must not work on Hotel Beta's endpoint"
  );

  const alphaFollowUp = await request("/api/public/hotel-alpha/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Can you repeat the breakfast time?",
      conversationId: alphaGuestBody.conversationId,
      conversationToken: alphaGuestBody.conversationToken,
    }),
  });
  assert.equal(alphaFollowUp.status, 200, "a guest's valid token should continue its own hotel's conversation");
  const alphaFollowUpBody = await alphaFollowUp.json();
  assert.equal(alphaFollowUpBody.conversationId, alphaGuestBody.conversationId);
  assert.equal(alphaFollowUpBody.conversationToken, alphaGuestBody.conversationToken);
  assert.equal(alphaFollowUpBody.reply, "Breakfast is served at 7am.");
  assert.equal(capturedAiRequests.length, 3);
  assert.ok(capturedAiRequests[2].some((message) =>
    message.role === "user" && message.content === "What time is breakfast?"
  ), "the AI should receive the guest's prior message for same-hotel continuity");
  assert.ok(capturedAiRequests[2].some((message) =>
    message.role === "assistant" && message.content === "Breakfast is served at 7am."
  ), "the AI should receive the prior assistant reply for same-hotel continuity");
  assert.ok(!capturedAiPrompts[2].includes("Beta serves breakfast at 8am."));

  const aiCallsBeforeBlockedTenant = capturedAiRequests.length;
  await pool.query(
    "DELETE FROM organization_integration_checks WHERE organization_id=$1 AND integration='ai_provider'",
    [betaId]
  );
  const betaWithoutVerifiedAi = await request("/api/public/hotel-beta/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "What time is breakfast?" }),
  });
  assert.equal(betaWithoutVerifiedAi.status, 503);
  assert.match((await betaWithoutVerifiedAi.json()).error, /AI and staff notification integrations must be verified/);
  assert.equal(
    capturedAiRequests.length,
    aiCallsBeforeBlockedTenant,
    "a hotel with an unverified AI integration must be blocked before any AI request is made"
  );

  await pool.query(
    "INSERT INTO organization_integration_checks(organization_id,integration,verified_at) VALUES($1,'ai_provider',now()) ON CONFLICT(organization_id,integration) DO UPDATE SET verified_at=now()",
    [betaId]
  );
  await pool.query(
    "UPDATE organization_storage_connections SET status='paused' WHERE organization_id=$1",
    [betaId]
  );
  const betaWithoutStorage = await request("/api/public/hotel-beta/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "What time is breakfast?" }),
  });
  assert.equal(betaWithoutStorage.status, 503);
  assert.match((await betaWithoutStorage.json()).error, /connect and authorize its own storage provider/);
  assert.equal(
    capturedAiRequests.length,
    aiCallsBeforeBlockedTenant,
    "a hotel without an active storage connection must be blocked before any AI request is made"
  );
});
