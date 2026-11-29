"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { processPaymentWebhook, createPaymentWebhookRequestHandler } = require("../payment-webhook");

const request = {
  verify: () => ({
    signatureVerified: true, eventId: "evt_123", bookingId: "booking_123",
    paymentId: "pay_123", amountMinor: 125000, currency: "THB", status: "succeeded",
  }),
  db: { connect() {} }, organizationId: "hotel-a", provider: "testpay",
  headers: {}, rawBody: Buffer.from("{}"), secret: "test_secret_that_is_long_enough",
};

test("passes only verified evidence into tenant-scoped durable deposit recording", async () => {
  let args;
  const result = await processPaymentWebhook({
    ...request,
    async recordDeposit(...values) {
      args = values;
      return { accepted: true, duplicate: false, state: "payment_verified" };
    },
  });
  assert.equal(args[1], "hotel-a");
  assert.equal(args[2], "testpay");
  assert.equal(args[3].signatureVerified, true);
  assert.equal(result.state, "payment_verified");
  assert.equal(result.bookingId, "booking_123");
});

test("does not write payment evidence when signature verification fails", async () => {
  let writes = 0;
  await assert.rejects(() => processPaymentWebhook({
    ...request,
    verify() { throw Object.assign(new Error("bad signature"), { code: "INVALID_PAYMENT_WEBHOOK_SIGNATURE" }); },
    async recordDeposit() { writes += 1; },
  }), e => e.code === "INVALID_PAYMENT_WEBHOOK_SIGNATURE");
  assert.equal(writes, 0);
});

test("rejects missing tenant or raw body before verification", async () => {
  let verified = 0;
  await assert.rejects(() => processPaymentWebhook({
    ...request, organizationId: "", verify() { verified += 1; },
  }), e => e.code === "PAYMENT_WEBHOOK_NOT_CONFIGURED");
  assert.equal(verified, 0);
});

test("default payment persistence fails closed when booking storage is unavailable", async () => {
  await assert.rejects(
    () => processPaymentWebhook({ ...request, db: {}, recordDeposit: undefined }),
    error => ["BOOKING_REPOSITORY_UNAVAILABLE", "DATABASE_UNAVAILABLE"].includes(error.code) && error.status === 503
  );
});

test("endpoint handler derives tenant and provider only from the opaque token mapping", async () => {
  let lookupArgs;
  let recordArgs;
  const handler = createPaymentWebhookRequestHandler({
    db: {},
    vault: { configured: true },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt_1", bookingId: "booking_1",
      paymentId: "pay_1", amountMinor: 5000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit(...args) { recordArgs = args; return { accepted: true, duplicate: false, state: "payment_verified" }; },
  });
  // Inject the tenant resolver so this boundary test does not depend on the separately stacked credential-vault implementation.
  const crypto = require("node:crypto");
  const token = "A".repeat(43);
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const db = { async query(sql, params) {
    lookupArgs = params;
    assert.match(sql, /payment_connections/);
    assert.equal(params[0], tokenHash);
    return { rowCount: 1, rows: [{ organization_id: "tenant-from-token", provider: "testpay" }] };
  }};
  const routed = createPaymentWebhookRequestHandler({
    db, vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    loadConnection: async ({ endpointToken, db: resolverDb }) => {
      assert.equal(endpointToken, token);
      assert.equal(resolverDb, db);
      const tokenHash = crypto.createHash("sha256").update(endpointToken).digest("hex");
      const lookup = await resolverDb.query("SELECT organization_id,provider FROM payment_connections WHERE token_hash=$1", [tokenHash]);
      return lookup.rowCount ? {
        organizationId: lookup.rows[0].organization_id,
        provider: lookup.rows[0].provider,
        secret: "secret-long-enough-for-test",
      } : null;
    },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt_1", bookingId: "booking_1",
      paymentId: "pay_1", amountMinor: 5000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit(...args) { recordArgs = args; return { accepted: true, duplicate: false, state: "payment_verified" }; },
  });
  const result = await routed({ endpointToken: token, headers: {}, rawBody: Buffer.from("{}") });
  assert.equal(result.status, 200);
  assert.equal(recordArgs[1], "tenant-from-token");
  assert.equal(recordArgs[2], "testpay");
  assert.equal(lookupArgs[0], tokenHash);
});

test("endpoint handler fails closed for unknown tokens and unregistered providers", async () => {
  const missing = createPaymentWebhookRequestHandler({
    db: {}, vault: { configured: true }, providerVerifiers: {},
    loadConnection: async () => null,
  });
  assert.equal((await missing({ endpointToken: "A".repeat(43), headers: {}, rawBody: Buffer.from("{}") })).status, 404);
  const token = "B".repeat(43);
  const unregistered = createPaymentWebhookRequestHandler({
    db: {}, vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    loadConnection: async ({ endpointToken }) => {
      assert.equal(endpointToken, token);
      return { organizationId: "tenant-a", provider: "futurepay", secret: "secret-long-enough-for-test" };
    },
    providerVerifiers: {},
  });
  assert.equal((await unregistered({ endpointToken: token, headers: {}, rawBody: Buffer.from("{}") })).status, 503);
});
