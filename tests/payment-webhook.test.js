"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  processPaymentWebhook,
  createPaymentWebhookRequestHandler,
} = require("../payment-webhook");

const evidence = () => ({
  signatureVerified: true,
  eventId: "evt_123",
  bookingId: "booking_123",
  paymentId: "pay_123",
  amountMinor: 125000,
  currency: "THB",
  status: "succeeded",
});

const request = {
  verify: () => evidence(),
  organizationId: "hotel-a",
  provider: "testpay",
  headers: {},
  rawBody: Buffer.from("{}"),
  secret: "test_secret_that_is_long_enough",
};

test("persists only complete, verified successful payment evidence", async () => {
  let args;
  const result = await processPaymentWebhook({
    ...request,
    async recordDeposit(...values) {
      args = values;
      return { accepted: true, duplicate: false, state: "payment_verified" };
    },
  });
  assert.equal(args[0], "hotel-a");
  assert.equal(args[1], "testpay");
  assert.equal(args[2].signatureVerified, true);
  assert.equal(result.state, "payment_verified");
  assert.equal(result.bookingId, "booking_123");
});

test("does not invoke persistence when signature verification fails", async () => {
  let writes = 0;
  await assert.rejects(() => processPaymentWebhook({
    ...request,
    verify: () => ({ ...evidence(), signatureVerified: false }),
    async recordDeposit() { writes += 1; },
  }), error => error.code === "INVALID_VERIFIED_PAYMENT_EVENT");
  assert.equal(writes, 0);
});

test("rejects invalid payment amounts and non-success events before persistence", async () => {
  for (const invalid of [
    { ...evidence(), amountMinor: 0 },
    { ...evidence(), amountMinor: 1.5 },
    { ...evidence(), currency: "THB!" },
    { ...evidence(), status: "pending" },
    { ...evidence(), bookingId: "" },
  ]) {
    let writes = 0;
    await assert.rejects(() => processPaymentWebhook({
      ...request,
      verify: () => invalid,
      async recordDeposit() { writes += 1; },
    }), error => error.code === "INVALID_VERIFIED_PAYMENT_EVENT");
    assert.equal(writes, 0);
  }
});

test("fails closed when durable payment persistence is not configured", async () => {
  let verified = 0;
  await assert.rejects(() => processPaymentWebhook({
    ...request,
    verify() { verified += 1; return evidence(); },
  }), error => error.code === "PAYMENT_WEBHOOK_NOT_CONFIGURED");
  assert.equal(verified, 0);
});

test("fails closed when persistence does not confirm a durable payment state", async () => {
  await assert.rejects(() => processPaymentWebhook({
    ...request,
    async recordDeposit() { return { accepted: true, duplicate: false, state: "pending" }; },
  }), error => error.code === "PAYMENT_PERSISTENCE_UNAVAILABLE");
});

test("endpoint handler derives tenant and provider only from its trusted token resolver", async () => {
  let resolvedToken;
  let recorded;
  const token = "A".repeat(43);
  const handler = createPaymentWebhookRequestHandler({
    async resolveConnection(value) {
      resolvedToken = value;
      return {
        organizationId: "tenant-from-token",
        provider: "testpay",
        secret: "secret-long-enough-for-tests",
      };
    },
    providerVerifiers: { testpay: () => evidence() },
    async recordDeposit(...args) {
      recorded = args;
      return { accepted: true, duplicate: false, state: "payment_verified" };
    },
  });

  const result = await handler({
    endpointToken: token,
    headers: {},
    rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 200);
  assert.equal(resolvedToken, token);
  assert.equal(recorded[0], "tenant-from-token");
  assert.equal(recorded[1], "testpay");
});

test("unknown endpoint tokens and malformed tokens are not processed", async () => {
  let resolutions = 0;
  const handler = createPaymentWebhookRequestHandler({
    async resolveConnection() { resolutions += 1; return null; },
    providerVerifiers: {},
    async recordDeposit() { throw new Error("must not be called"); },
  });
  assert.equal((await handler({ endpointToken: "short" })).status, 404);
  assert.equal((await handler({ endpointToken: "A".repeat(43) })).status, 404);
  assert.equal(resolutions, 1);
});

test("unregistered providers and missing adapters remain disabled", async () => {
  const handler = createPaymentWebhookRequestHandler({
    async resolveConnection() {
      return {
        organizationId: "tenant-a",
        provider: "futurepay",
        secret: "secret-long-enough-for-tests",
      };
    },
    providerVerifiers: {},
    async recordDeposit() {
      throw new Error("must not be called");
    },
  });
  assert.equal((await handler({ endpointToken: "B".repeat(43) })).status, 503);
});

test("persistence failures return a safe response without exposing internal errors", async () => {
  const handler = createPaymentWebhookRequestHandler({
    async resolveConnection() {
      return {
        organizationId: "tenant-a",
        provider: "testpay",
        secret: "secret-long-enough-for-tests",
      };
    },
    providerVerifiers: { testpay: () => evidence() },
    async recordDeposit() { throw new Error("database password leaked"); },
  });
  const result = await handler({
    endpointToken: "C".repeat(43),
    rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 503);
  assert.equal(JSON.stringify(result).includes("database password"), false);
});

test("handler remains disabled without an explicit tenant resolver or persistence adapter", async () => {
  const noResolver = createPaymentWebhookRequestHandler({
    providerVerifiers: { testpay: () => evidence() },
    async recordDeposit() {
      throw new Error("must not be called");
    },
  });
  const noPersistence = createPaymentWebhookRequestHandler({
    async resolveConnection() {
      return {
        organizationId: "tenant-a",
        provider: "testpay",
        secret: "secret-long-enough-for-tests",
      };
    },
    providerVerifiers: { testpay: () => evidence() },
  });
  assert.equal((await noResolver({ endpointToken: "D".repeat(43) })).status, 503);
  assert.equal((await noPersistence({ endpointToken: "E".repeat(43) })).status, 503);
});

test("reports payment event ID collisions as safe client conflicts", async () => {
  const handler = createPaymentWebhookRequestHandler({
    async resolveConnection() {
      return {
        organizationId: "tenant-a",
        provider: "testpay",
        secret: "secret-long-enough-for-tests",
      };
    },
    providerVerifiers: { testpay: () => evidence() },
    async recordDeposit() {
      const error = new Error("internal collision detail");
      error.code = "WEBHOOK_EVENT_ID_COLLISION";
      error.status = 409;
      throw error;
    },
  });
  const result = await handler({
    endpointToken: "F".repeat(43),
    rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "WEBHOOK_EVENT_ID_COLLISION");
  assert.equal(JSON.stringify(result).includes("internal collision detail"), false);
});

test("reports reused payment references as safe client conflicts", async () => {
  const handler = createPaymentWebhookRequestHandler({
    async resolveConnection() {
      return {
        organizationId: "tenant-a",
        provider: "testpay",
        secret: "secret-long-enough-for-tests",
      };
    },
    providerVerifiers: { testpay: () => evidence() },
    async recordDeposit() {
      const error = new Error("database unique constraint detail");
      error.code = "PAYMENT_REFERENCE_ALREADY_USED";
      error.status = 409;
      throw error;
    },
  });
  const result = await handler({
    endpointToken: "G".repeat(43),
    rawBody: Buffer.from("{}"),
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "PAYMENT_REFERENCE_ALREADY_USED");
  assert.equal(JSON.stringify(result).includes("database unique constraint"), false);
});
