"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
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

test("endpoint handler derives tenant and provider from token lookup, not request payload", async () => {
  const crypto = require("node:crypto");
  const token = "A".repeat(43);
  const expectedHash = crypto.createHash("sha256").update(token).digest("hex");
  let recordArgs;
  const handler = createPaymentWebhookRequestHandler({
    db: { async query(sql, params) {
      assert.match(sql, /webhook_endpoint_token_hash/);
      assert.equal(params[0], expectedHash);
      return { rowCount: 1, rows: [{ organization_id: "tenant-from-token", provider: "testpay", encrypted_webhook_secret: "ciphertext" }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt_1", bookingId: "booking_1",
      paymentId: "pay_1", amountMinor: 5000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit(...args) {
      recordArgs = args;
      return { accepted: true, duplicate: false, state: "payment_verified" };
    },
  });
  const result = await handler({ endpointToken: token, headers: {}, rawBody: Buffer.from("{}") });
  assert.equal(result.status, 200);
  assert.equal(recordArgs[1], "tenant-from-token");
  assert.equal(recordArgs[2], "testpay");
});

test("endpoint handler rejects unknown tokens and providers without an adapter", async () => {
  const missing = createPaymentWebhookRequestHandler({
    db: { async query() { return { rowCount: 0, rows: [] }; } },
    vault: { configured: true }, providerVerifiers: {},
  });
  assert.equal((await missing({ endpointToken: "A".repeat(43), headers: {}, rawBody: Buffer.from("{}") })).status, 404);
  const token = "B".repeat(43);
  const crypto = require("node:crypto");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const unsupported = createPaymentWebhookRequestHandler({
    db: { async query(_sql, params) {
      assert.equal(params[0], tokenHash);
      return { rowCount: 1, rows: [{ organization_id: "tenant-a", provider: "constructor", encrypted_webhook_secret: "ciphertext" }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: {},
  });
  assert.equal((await unsupported({ endpointToken: token, headers: {}, rawBody: Buffer.from("{}") })).status, 503);
});


test("returns a retryable server error for transient database failures without leaking internals", async () => {
  const token = "C".repeat(43);
  const handler = createPaymentWebhookRequestHandler({
    db: { async query() { throw new Error("database password or connection details"); } },
    vault: { configured: true },
    providerVerifiers: {},
  });
  const result = await handler({ endpointToken: token, headers: {}, rawBody: Buffer.from("{}") });
  assert.equal(result.status, 500);
  assert.deepEqual(result.body, {
    error: "Payment webhook could not be processed.",
    code: "PAYMENT_WEBHOOK_REJECTED",
  });
  assert.equal(JSON.stringify(result.body).includes("database password"), false);
});

test("preserves explicit retryable configuration status codes", async () => {
  const token = "D".repeat(43);
  const handler = createPaymentWebhookRequestHandler({
    db: { async query() { throw Object.assign(new Error("vault unavailable"), { status: 503, code: "PAYMENT_WEBHOOK_NOT_CONFIGURED" }); } },
    vault: { configured: true },
    providerVerifiers: {},
  });
  const result = await handler({ endpointToken: token, headers: {}, rawBody: Buffer.from("{}") });
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "PAYMENT_WEBHOOK_REJECTED");
});


test("invokes post-verification orchestration with tenant and booking from trusted sources", async () => {
  const token = "E".repeat(43);
  const crypto = require("node:crypto");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  let orchestrationArgs;
  const handler = createPaymentWebhookRequestHandler({
    db: { async query(_sql, params) {
      assert.equal(params[0], tokenHash);
      return { rowCount: 1, rows: [{
        organization_id: "tenant-from-token",
        provider: "testpay",
        encrypted_webhook_secret: "ciphertext",
      }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt_verified_55",
      bookingId: "booking-from-signed-event", paymentId: "pay_verified_55",
      amountMinor: 125000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit(_db, organizationId, provider, event) {
      assert.equal(organizationId, "tenant-from-token");
      assert.equal(provider, "testpay");
      assert.equal(event.signatureVerified, true);
      return { accepted: true, duplicate: false, state: "payment_verified" };
    },
    async onVerifiedDeposit(args) {
      orchestrationArgs = args;
      return { state: "booking_pending", requiresStaffReview: true };
    },
  });
  const result = await handler({
    endpointToken: token, headers: {}, rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(orchestrationArgs, {
    organizationId: "tenant-from-token",
    bookingId: "booking-from-signed-event",
    paymentProvider: "testpay",
  });
  assert.equal(result.body.orchestration.state, "booking_pending");
});

test("does not invoke PMS orchestration for an unverified or ignored payment event", async () => {
  let calls = 0;
  const handler = createPaymentWebhookRequestHandler({
    db: { async query() {
      return { rowCount: 1, rows: [{
        organization_id: "tenant-a", provider: "testpay",
        encrypted_webhook_secret: "ciphertext",
      }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt_failed_55",
      bookingId: "booking-1", paymentId: "pay-failed",
      amountMinor: 125000, currency: "THB", status: "failed",
    }) },
    async recordDeposit() {
      return { accepted: true, duplicate: false, state: "ignored_non_success" };
    },
    async onVerifiedDeposit() { calls += 1; },
  });
  const result = await handler({
    endpointToken: "F".repeat(43), headers: {}, rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 200);
  assert.equal(calls, 0);
});

test("retries PMS recovery orchestration when a duplicate payment event is already processed", async () => {
  let orchestrationCalls = 0;
  const handler = createPaymentWebhookRequestHandler({
    db: { async query() {
      return { rowCount: 1, rows: [{
        organization_id: "tenant-a", provider: "testpay",
        encrypted_webhook_secret: "ciphertext",
      }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt-retry-77",
      bookingId: "booking-recovery-1", paymentId: "pay-recovery-1",
      amountMinor: 125000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit() {
      return { accepted: false, duplicate: true, state: "already_processed" };
    },
    async onVerifiedDeposit(args) {
      orchestrationCalls += 1;
      assert.deepEqual(args, {
        organizationId: "tenant-a",
        bookingId: "booking-recovery-1",
        paymentProvider: "testpay",
      });
      return { state: "booking_pending", requiresStaffReview: true };
    },
  });
  const result = await handler({
    endpointToken: "F".repeat(43), headers: {}, rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.state, "already_processed");
  assert.equal(orchestrationCalls, 1);
});


test("returns a safe conflict code when a provider reuses an event ID with altered data", async () => {
  const handler = createPaymentWebhookRequestHandler({
    db: { async query() {
      return { rowCount: 1, rows: [{
        organization_id: "tenant-a", provider: "testpay",
        encrypted_webhook_secret: "ciphertext",
      }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt-collision-1",
      bookingId: "booking-1", paymentId: "pay-1",
      amountMinor: 125000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit() {
      throw Object.assign(new Error("internal collision detail"), {
        status: 409, code: "PAYMENT_EVENT_ID_COLLISION",
      });
    },
  });
  const result = await handler({
    endpointToken: "G".repeat(43), headers: {}, rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, {
    error: "Payment webhook was rejected.",
    code: "PAYMENT_EVENT_ID_COLLISION",
  });
  assert.equal(JSON.stringify(result.body).includes("internal collision detail"), false);
});

test("returns a safe conflict code when a payment reference is reused across bookings", async () => {
  const handler = createPaymentWebhookRequestHandler({
    db: { async query() {
      return { rowCount: 1, rows: [{
        organization_id: "tenant-a", provider: "testpay",
        encrypted_webhook_secret: "ciphertext",
      }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt-payment-reference-reuse",
      bookingId: "booking-second", paymentId: "pay-already-used",
      amountMinor: 125000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit() {
      throw Object.assign(new Error("private payment reference details"), {
        status: 409, code: "PAYMENT_REFERENCE_REUSED",
      });
    },
  });
  const result = await handler({
    endpointToken: "J".repeat(43), headers: {}, rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, {
    error: "Payment webhook was rejected.",
    code: "PAYMENT_REFERENCE_REUSED",
  });
  assert.equal(JSON.stringify(result.body).includes("private payment reference"), false);
});

test("returns retryable failure when post-payment orchestration fails so provider delivery can recover", async () => {
  let orchestrationCalls = 0;
  const handler = createPaymentWebhookRequestHandler({
    db: { async query() {
      return { rowCount: 1, rows: [{
        organization_id: "tenant-a", provider: "testpay",
        encrypted_webhook_secret: "ciphertext",
      }] };
    }},
    vault: { configured: true, decrypt: () => "secret-long-enough-for-test" },
    providerVerifiers: { testpay: () => ({
      signatureVerified: true, eventId: "evt-orchestration-retry",
      bookingId: "booking-retry", paymentId: "pay-retry",
      amountMinor: 125000, currency: "THB", status: "succeeded",
    }) },
    async recordDeposit() {
      return orchestrationCalls === 0
        ? { accepted: true, duplicate: false, state: "payment_verified" }
        : { accepted: false, duplicate: true, state: "already_processed" };
    },
    async onVerifiedDeposit() {
      orchestrationCalls += 1;
      if (orchestrationCalls === 1) throw new Error("temporary orchestration outage");
      return { state: "booking_pending", requiresStaffReview: true };
    },
  });
  const input = {
    endpointToken: "H".repeat(43), headers: {}, rawBody: Buffer.from("{}"),
  };
  const first = await handler(input);
  assert.equal(first.status, 500);
  assert.deepEqual(first.body, {
    error: "Payment webhook could not be processed.",
    code: "PAYMENT_WEBHOOK_REJECTED",
  });
  const retry = await handler(input);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.state, "already_processed");
  assert.equal(retry.body.orchestration.state, "booking_pending");
  assert.equal(orchestrationCalls, 2,
    "a duplicate verified event must retry recovery after a transient orchestration failure");
});
