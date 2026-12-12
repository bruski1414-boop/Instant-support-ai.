"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PaymentProviderAdapterError,
  createHostedCheckout,
  verifyProviderWebhook,
} = require("../payment-provider-adapter");

const adapter = {
  providerKey: "paydemo",
  supportsIdempotency: true,
  allowedCheckoutHosts: ["checkout.example.test"],
  async createCheckout(request) {
    return {
      checkoutId: "checkout_001",
      merchantAccountId: "merchant_hotel_a",
      checkoutUrl: "https://checkout.example.test/session/001",
      amountMinor: request.amountMinor,
      currency: request.currency,
      status: "pending",
    };
  },
  async verifyWebhook({ rawBody }) {
    assert.equal(rawBody.toString("utf8"), '{"synthetic":true}');
    return {
      eventId: "evt_001",
      checkoutId: "checkout_001",
      bookingIntentId: "intent_001",
      merchantAccountId: "merchant_hotel_a",
      amountMinor: 60000,
      currency: "EUR",
      status: "succeeded",
      occurredAt: "2026-12-04T12:00:00.000Z",
    };
  },
};

const checkoutRequest = {
  amountMinor: 60000,
  currency: "EUR",
  bookingReference: "intent_001",
  idempotencyKey: "checkout_request_001",
};

test("creates a hosted checkout only when provider response matches the persisted request", async () => {
  const result = await createHostedCheckout({ adapter, request: checkoutRequest });
  assert.deepEqual(result, {
    checkoutId: "checkout_001",
    merchantAccountId: "merchant_hotel_a",
    checkoutUrl: "https://checkout.example.test/session/001",
    amountMinor: 60000,
    currency: "EUR",
    status: "pending",
  });
});


test("rejects adapters that do not explicitly guarantee provider-side checkout idempotency", async () => {
  const provider = { ...adapter, supportsIdempotency: false };
  await assert.rejects(
    createHostedCheckout({ adapter: provider, request: checkoutRequest }),
    error => error instanceof PaymentProviderAdapterError && error.code === "INVALID_PAYMENT_ADAPTER",
  );
});

test("rejects invalid amounts and currencies before calling the provider", async () => {
  let called = false;
  const provider = { ...adapter, async createCheckout() { called = true; } };
  await assert.rejects(
    createHostedCheckout({ adapter: provider, request: { ...checkoutRequest, amountMinor: "60000" } }),
    error => error instanceof PaymentProviderAdapterError && error.code === "INVALID_CHECKOUT_REQUEST",
  );
  assert.equal(called, false);
});

test("rejects provider checkout responses with a mismatched amount", async () => {
  const provider = { ...adapter, async createCheckout() {
    return {
      checkoutId: "checkout_001", merchantAccountId: "merchant_hotel_a",
      checkoutUrl: "https://checkout.example.test/session/001",
      amountMinor: 1, currency: "EUR", status: "pending",
    };
  } };
  await assert.rejects(
    createHostedCheckout({ adapter: provider, request: checkoutRequest }),
    error => error.code === "INVALID_CHECKOUT_RESPONSE",
  );
});

test("rejects non-HTTPS and unapproved checkout hosts", async () => {
  for (const checkoutUrl of [
    "http://checkout.example.test/session/001",
    "https://attacker.example/session/001",
    "https://user:pass@checkout.example.test/session/001",
  ]) {
    const provider = { ...adapter, async createCheckout(request) {
      return {
        checkoutId: "checkout_001", merchantAccountId: "merchant_hotel_a",
        checkoutUrl, amountMinor: request.amountMinor, currency: request.currency, status: "pending",
      };
    } };
    await assert.rejects(
      createHostedCheckout({ adapter: provider, request: checkoutRequest }),
      error => error.code === "UNTRUSTED_CHECKOUT_URL",
    );
  }
});

test("passes original raw bytes to provider verification and returns normalized evidence", async () => {
  const rawBody = Buffer.from('{"synthetic":true}');
  const result = await verifyProviderWebhook({
    adapter,
    headers: { "x-demo-signature": "synthetic-only" },
    rawBody,
    secret: "synthetic_test_secret_123",
    receivedAt: new Date("2026-12-04T12:00:01.000Z"),
  });
  assert.deepEqual(result, {
    eventId: "evt_001",
    checkoutId: "checkout_001",
    bookingIntentId: "intent_001",
    merchantAccountId: "merchant_hotel_a",
    amountMinor: 60000,
    currency: "EUR",
    status: "succeeded",
    occurredAt: "2026-12-04T12:00:00.000Z",
  });
});

test("rejects incomplete provider evidence even if adapter returns a verification flag", async () => {
  const provider = { ...adapter, async verifyWebhook() {
    return { verified: true, eventId: "evt_001" };
  } };
  await assert.rejects(
    verifyProviderWebhook({
      adapter: provider, rawBody: Buffer.from("synthetic"),
      secret: "synthetic_test_secret_123",
    }),
    error => error instanceof PaymentProviderAdapterError && error.code === "INVALID_VERIFIED_EVENT",
  );
});

test("rejects a webhook without original bytes or a provider secret before verification", async () => {
  let called = false;
  const provider = { ...adapter, async verifyWebhook() { called = true; } };
  await assert.rejects(
    verifyProviderWebhook({ adapter: provider, rawBody: "not-a-buffer", secret: "synthetic_test_secret_123" }),
    error => error.code === "INVALID_WEBHOOK_BODY",
  );
  assert.equal(called, false);
});

test("rejects ambiguous or timezone-free provider event timestamps", async () => {
  for (const occurredAt of [
    1796385600000,
    "2026-12-04",
    "2026-12-04T12:00:00",
    "not-a-timestamp",
  ]) {
    const provider = { ...adapter, async verifyWebhook() {
      return {
        eventId: "evt_001",
        checkoutId: "checkout_001",
        bookingIntentId: "intent_001",
        merchantAccountId: "merchant_hotel_a",
        amountMinor: 60000,
        currency: "EUR",
        status: "succeeded",
        occurredAt,
      };
    } };
    await assert.rejects(
      verifyProviderWebhook({
        adapter: provider,
        rawBody: Buffer.from("synthetic"),
        secret: "synthetic_test_secret_123",
      }),
      error => error instanceof PaymentProviderAdapterError &&
        error.code === "INVALID_VERIFIED_EVENT_TIME",
    );
  }
});

test("rejects impossible calendar dates, clock values and timezone offsets", async () => {
  for (const occurredAt of [
    "2026-02-30T12:00:00Z",
    "2026-13-01T12:00:00Z",
    "2026-12-01T24:00:00Z",
    "2026-12-01T12:60:00Z",
    "2026-12-01T12:00:00+25:00",
    "2026-12-01T12:00:00+15:00",
    "2026-12-01T12:00:00+14:01",
    "2026-12-01T12:00:00-23:59",
    "2025-02-29T12:00:00Z",
  ]) {
    const provider = { ...adapter, async verifyWebhook() {
      return {
        eventId: "evt_001",
        checkoutId: "checkout_001",
        bookingIntentId: "intent_001",
        merchantAccountId: "merchant_hotel_a",
        amountMinor: 60000,
        currency: "EUR",
        status: "succeeded",
        occurredAt,
      };
    } };
    await assert.rejects(
      verifyProviderWebhook({
        adapter: provider,
        rawBody: Buffer.from("synthetic"),
        secret: "synthetic_test_secret_123",
      }),
      error => error instanceof PaymentProviderAdapterError &&
        error.code === "INVALID_VERIFIED_EVENT_TIME",
    );
  }
});

test("normalizes valid timezone offsets and leap-day timestamps", async () => {
  const provider = { ...adapter, async verifyWebhook() {
    return {
      eventId: "evt_001",
      checkoutId: "checkout_001",
      bookingIntentId: "intent_001",
      merchantAccountId: "merchant_hotel_a",
      amountMinor: 60000,
      currency: "EUR",
      status: "succeeded",
      occurredAt: "2024-02-29T14:30:00+02:00",
    };
  } };
  const result = await verifyProviderWebhook({
    adapter: provider,
    rawBody: Buffer.from("synthetic"),
    secret: "synthetic_test_secret_123",
  });
  assert.equal(result.occurredAt, "2024-02-29T12:30:00.000Z");

  const boundaryProvider = { ...provider, async verifyWebhook() {
    return {
      eventId: "evt_002",
      checkoutId: "checkout_001",
      bookingIntentId: "intent_001",
      merchantAccountId: "merchant_hotel_a",
      amountMinor: 60000,
      currency: "EUR",
      status: "succeeded",
      occurredAt: "2024-02-29T14:30:00+14:00",
    };
  } };
  const boundaryResult = await verifyProviderWebhook({
    adapter: boundaryProvider,
    rawBody: Buffer.from("synthetic"),
    secret: "synthetic_test_secret_123",
  });
  assert.equal(boundaryResult.occurredAt, "2024-02-29T00:30:00.000Z");
});
