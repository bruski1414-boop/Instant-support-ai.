"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createWebhookEndpointToken, hashWebhookEndpointToken, provisionPaymentWebhookConnection,
  resolvePaymentWebhookConnection, createPaymentWebhookHandler,
} = require("../payment-webhook-endpoint");

test("webhook endpoint tokens are high entropy and only their hashes are used for lookup", async () => {
  const token = createWebhookEndpointToken();
  assert.match(token, /^[A-Za-z0-9_-]{40,64}$/);
  const hash = hashWebhookEndpointToken(token);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hashWebhookEndpointToken("short"), null);
  let queryArgs;
  const connection = await resolvePaymentWebhookConnection({
    endpointToken: token,
    db: { query: async (_sql, args) => { queryArgs = args; return { rowCount: 1, rows: [{
      organization_id: "org-1", provider: "paydemo", merchant_account_id: "acct-1",
      encrypted_webhook_secret: "encrypted",
    }] }; } },
    credentialVault: { decrypt: value => { assert.equal(value, "encrypted"); return { webhookSecret: "a".repeat(32) }; } },
  });
  assert.deepEqual(queryArgs, [hash]);
  assert.deepEqual(connection, {
    organizationId: "org-1", provider: "paydemo", merchantAccountId: "acct-1",
    webhookSecret: "a".repeat(32),
  });
});

test("unknown or malformed endpoint tokens do not resolve a tenant", async () => {
  let queried = false;
  const result = await resolvePaymentWebhookConnection({
    endpointToken: "invalid",
    db: { query: async () => { queried = true; return { rowCount: 0, rows: [] }; } },
    credentialVault: { decrypt: () => ({}) },
  });
  assert.equal(result, null);
  assert.equal(queried, false);
});

test("webhook handler fails closed when the endpoint is not provisioned", async () => {
  let response;
  const handler = createPaymentWebhookHandler({
    db: { query: async () => ({ rowCount: 0, rows: [] }) },
    paymentAdapters: new Map(),
    credentialVault: { decrypt: () => ({}) },
  });
  await handler({ params: { endpointToken: "A".repeat(43) } }, {
    status(code) { response = { code }; return this; },
    json(body) { response.body = body; return this; },
  });
  assert.equal(response.code, 404);
  assert.equal(response.body.error, "Webhook endpoint unavailable.");
});

test("webhook handler checks tenant merchant identity before persisting", async () => {
  let persisted = false;
  let response;
  const handler = createPaymentWebhookHandler({
    db: { query: async () => ({ rowCount: 1, rows: [{
      organization_id: "org-1", provider: "paydemo", merchant_account_id: "acct-expected",
      encrypted_webhook_secret: "enc",
    }] }) },
    paymentAdapters: new Map([["paydemo", { providerKey: "paydemo" }]]),
    credentialVault: { decrypt: () => ({ webhookSecret: "x".repeat(32) }) },
    verifyWebhook: async () => ({ merchantAccountId: "acct-other" }),
    processPayment: async () => { persisted = true; },
  });
  await handler({ params: { endpointToken: "A".repeat(43) }, headers: {}, rawBody: Buffer.from("{}") }, {
    status(code) { response = { code }; return this; },
    json(body) { response.body = body; return this; },
  });
  assert.equal(response.code, 400);
  assert.equal(persisted, false);
});

test("connection provisioning requires an explicitly registered provider adapter", async () => {
  let inserted = false;
  await assert.rejects(() => provisionPaymentWebhookConnection({
    db: { query: async () => { inserted = true; } },
    organizationId: "org-1", provider: "paydemo", merchantAccountId: "acct-1",
    webhookSecret: "s".repeat(32), paymentAdapters: new Map(),
    credentialVault: { encrypt: () => "encrypted" },
  }), /approved provider adapter/);
  assert.equal(inserted, false);
});

test("provisioning stores only the endpoint-token hash and encrypted secret", async () => {
  let args;
  const result = await provisionPaymentWebhookConnection({
    db: { query: async (_sql, values) => { args = values; } },
    organizationId: "org-1", provider: "paydemo", merchantAccountId: "acct-1",
    webhookSecret: "s".repeat(32), paymentAdapters: new Map([["paydemo", { providerKey: "paydemo" }]]),
    credentialVault: { encrypt: value => { assert.equal(value.webhookSecret, "s".repeat(32)); return "encrypted-secret"; } },
  });
  assert.match(result.endpointToken, /^[A-Za-z0-9_-]{40,64}$/);
  assert.equal(args[0], "org-1");
  assert.equal(args[1], "paydemo");
  assert.equal(args[2], "acct-1");
  assert.equal(args[3], hashWebhookEndpointToken(result.endpointToken));
  assert.equal(args[4], "encrypted-secret");
  assert.equal(args.includes(result.endpointToken), false);
  assert.equal(args.includes("s".repeat(32)), false);
});

test("provisioning rejects a registry entry whose provider key does not match", async () => {
  let inserted = false;
  await assert.rejects(() => provisionPaymentWebhookConnection({
    db: { query: async () => { inserted = true; } },
    organizationId: "org-1", provider: "paydemo", merchantAccountId: "acct-1",
    webhookSecret: "s".repeat(32), paymentAdapters: new Map([["paydemo", { providerKey: "other-provider" }]]),
    credentialVault: { encrypt: () => "encrypted" },
  }), /approved provider adapter/);
  assert.equal(inserted, false);
});


test("webhook handler rejects absent, empty, and oversized raw bodies before signature verification", async () => {
  for (const rawBody of [undefined, Buffer.alloc(0), Buffer.alloc(256 * 1024 + 1)]) {
    let verified = false;
    let response;
    const handler = createPaymentWebhookHandler({
      db: { query: async () => ({ rowCount: 1, rows: [{
        organization_id: "org-1", provider: "paydemo", merchant_account_id: "acct-expected",
        encrypted_webhook_secret: "enc",
      }] }) },
      paymentAdapters: new Map([["paydemo", { providerKey: "paydemo" }]]),
      credentialVault: { decrypt: () => ({ webhookSecret: "x".repeat(32) }) },
      verifyWebhook: async () => { verified = true; return { merchantAccountId: "acct-expected" }; },
      processPayment: async () => ({ accepted: true }),
    });
    await handler({ params: { endpointToken: "A".repeat(43) }, headers: {}, rawBody }, {
      status(code) { response = { code }; return this; },
      json(body) { response.body = body; return this; },
    });
    assert.equal(response.code, 400);
    assert.equal(response.body.error, "Webhook body is invalid.");
    assert.equal(verified, false);
  }
});


test("passes the exact original raw bytes to verification and payment processing", async () => {
  const rawBody = Buffer.from('{ "id": "evt-original", "amount": 12500 }');
  let verifiedBody;
  let processedBody;
  let response;
  const handler = createPaymentWebhookHandler({
    db: { query: async () => ({ rowCount: 1, rows: [{
      organization_id: "org-1", provider: "paydemo", merchant_account_id: "acct-expected",
      encrypted_webhook_secret: "enc",
    }] }) },
    paymentAdapters: new Map([["paydemo", { providerKey: "paydemo" }]]),
    credentialVault: { decrypt: () => ({ webhookSecret: "x".repeat(32) }) },
    verifyWebhook: async ({ rawBody: bytes }) => {
      verifiedBody = bytes;
      return { merchantAccountId: "acct-expected", status: "succeeded" };
    },
    processPayment: async ({ rawBody: bytes }) => {
      processedBody = bytes;
      return { accepted: true, reservation: null };
    },
  });
  await handler({ params: { endpointToken: "A".repeat(43) }, headers: {}, rawBody }, {
    status(code) { response = { code }; return this; },
    json(body) { response.body = body; return this; },
  });
  assert.equal(response.code, 200);
  assert.strictEqual(verifiedBody, rawBody);
  assert.strictEqual(processedBody, rawBody);
  assert.deepEqual(processedBody, Buffer.from('{ "id": "evt-original", "amount": 12500 }'));
});
