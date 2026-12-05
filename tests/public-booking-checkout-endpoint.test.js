"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPublicBookingCheckoutHandler } = require("../public-booking-checkout-endpoint");

class CheckoutError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
function response() {
  return { statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; } };
}
const baseDb = { async query(sql, params) {
  assert.match(sql, /WHERE slug=\$1/);
  assert.deepEqual(params, ["hotel-one"]);
  return { rowCount: 1, rows: [{ id: "tenant-uuid", status: "active" }] };
} };

test("public checkout resolves hotel tenant and returns only checkout details", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  let args;
  const handler = createPublicBookingCheckoutHandler({
    db: baseDb,
    CheckoutError,
    createCheckout: async input => {
      args = input;
      return { checkoutId: "checkout-1", checkoutUrl: "https://pay.example/session/1",
        amountMinor: 5001, currency: "THB", status: "pending", duplicate: false,
        guest: { name: "Private Guest", phone: "+447700900123" } };
    },
  });
  const res = response();
  await handler({ params: { slug: "hotel-one", bookingIntentId: "booking-uuid" },
    body: { idempotencyKey: "guest_checkout_key_01", amountMinor: 1, organizationId: "attacker-org", guestAccessToken: "A".repeat(43) } },
    res, error => { throw error; });
  assert.equal(args.organizationId, "tenant-uuid");
  assert.equal(args.bookingIntentId, "booking-uuid");
  assert.equal(args.idempotencyKey, "guest_checkout_key_01");
  assert.equal(args.guestAccessToken, "A".repeat(43));
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, { checkoutId: "checkout-1",
    checkoutUrl: "https://pay.example/session/1", amountMinor: 5001,
    currency: "THB", status: "pending", duplicate: false });
  assert.equal(JSON.stringify(res.body).includes("Private Guest"), false);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public checkout is disabled without guest-data approval", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  delete process.env.GUEST_DATA_STORAGE_ENABLED;
  let called = false;
  const handler = createPublicBookingCheckoutHandler({ db: baseDb, CheckoutError,
    createCheckout: async () => { called = true; } });
  const res = response();
  await handler({ params: { slug: "hotel-one", bookingIntentId: "booking-uuid" }, body: {} },
    res, error => { throw error; });
  assert.equal(res.statusCode, 503);
  assert.equal(called, false);
  if (previous !== undefined) process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public checkout returns a safe disabled-provider error", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const handler = createPublicBookingCheckoutHandler({ db: baseDb, CheckoutError,
    createCheckout: async () => { throw new CheckoutError("PAYMENT_PROVIDER_UNAVAILABLE", "Payment provider is not enabled.", 503); } });
  const res = response();
  await handler({ params: { slug: "hotel-one", bookingIntentId: "booking-uuid" }, body: {} },
    res, error => { throw error; });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { code: "PAYMENT_PROVIDER_UNAVAILABLE", error: "Payment provider is not enabled." });
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public checkout hides suspended hotels", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const handler = createPublicBookingCheckoutHandler({
    db: { async query() { return { rowCount: 1, rows: [{ id: "tenant-uuid", status: "suspended" }] }; } },
    CheckoutError, createCheckout: async () => { throw new Error("must not run"); },
  });
  const res = response();
  await handler({ params: { slug: "hotel-one", bookingIntentId: "booking-uuid" }, body: {} },
    res, error => { throw error; });
  assert.equal(res.statusCode, 404);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});
