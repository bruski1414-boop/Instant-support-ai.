"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBookingCheckout } = require("../booking-checkout-service");
const { hashGuestBookingAccessToken } = require("../guest-booking-access");
const guestToken = "A".repeat(43);
const guestTokenHash = hashGuestBookingAccessToken(guestToken);

const org = "11111111-1111-4111-8111-111111111111";
const bookingId = "22222222-2222-4222-8222-222222222222";
const key = "checkout_request_12345";

function harness({ booking = {}, prior = null, connection = null, adapter = null } = {}) {
  const calls = [];
  const client = { async query(sql, args) {
    calls.push({ sql, args });
    if (sql.includes("SELECT id,provider,state,total_amount_minor")) return {
      rowCount: 1, rows: [{ id: bookingId, provider: "pmsdemo", state: "awaiting_payment",
        total_amount_minor: "10001", deposit_amount_minor: "5001", currency: "THB", guest_access_token_sha256: guestTokenHash, ...booking }],
    };
    if (sql.includes("SELECT provider_checkout_id")) return prior
      ? { rowCount: 1, rows: [prior] } : { rowCount: 0, rows: [] };
    if (sql.includes("SELECT provider,merchant_account_id")) return connection === false
      ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [connection || { provider: "paydemo", merchant_account_id: "acct-1" }] };
    if (sql.includes("UPDATE booking_intents")) return { rowCount: 1, rows: [] };
    return { rowCount: 1, rows: [] };
  }, release() {} };
  const db = { connect: async () => client };
  const paymentAdapter = adapter || {
    providerKey: "paydemo", supportsIdempotency: true, allowedCheckoutHosts: ["checkout.example"],
    async createCheckout(request) {
      assert.equal(request.amountMinor, 5001);
      assert.equal(request.accountContext.merchantAccountId, "acct-1");
      return { checkoutId: "checkout-1", merchantAccountId: "acct-1",
        checkoutUrl: "https://checkout.example/session/1", amountMinor: 5001,
        currency: "THB", status: "pending" };
    },
    async verifyWebhook() {},
  };
  return { db, calls, paymentAdapters: new Map([["paydemo", paymentAdapter]]) };
}

test("checkout amount is derived from saved 50% deposit, never client supplied", async () => {
  const h = harness();
  const result = await createBookingCheckout({ ...h, organizationId: org, bookingIntentId: bookingId, idempotencyKey: key, staffAuthorized: true });
  assert.equal(result.amountMinor, 5001);
  assert.equal(result.checkoutUrl, "https://checkout.example/session/1");
  assert.equal(result.duplicate, false);
  const insert = h.calls.find(x => x.sql.includes("INSERT INTO payment_checkout_attempts"));
  assert.equal(insert.args[6], 5001);
  assert.equal(h.calls.some(x => x.sql === "COMMIT"), true);
});

test("checkout refuses a booking that is not awaiting payment", async () => {
  const h = harness({ booking: { state: "payment_pending" } });
  await assert.rejects(() => createBookingCheckout({ ...h, organizationId: org, bookingIntentId: bookingId, idempotencyKey: key, staffAuthorized: true }), /not ready/);
});

test("checkout fails closed without an active matching hotel payment connection", async () => {
  const h = harness({ connection: false });
  await assert.rejects(() => createBookingCheckout({ ...h, organizationId: org, bookingIntentId: bookingId, idempotencyKey: key, staffAuthorized: true }), /not active/);
});

test("checkout rejects a provider response for another merchant account", async () => {
  const h = harness({ adapter: {
    providerKey: "paydemo", supportsIdempotency: true, allowedCheckoutHosts: ["checkout.example"],
    async createCheckout() { return { checkoutId: "checkout-1", merchantAccountId: "acct-other",
      checkoutUrl: "https://checkout.example/session/1", amountMinor: 5001, currency: "THB", status: "pending" }; },
    async verifyWebhook() {},
  } });
  await assert.rejects(() => createBookingCheckout({ ...h, organizationId: org, bookingIntentId: bookingId, idempotencyKey: key, staffAuthorized: true }), /different merchant/);
});

test("idempotent retry returns the existing checkout without calling provider", async () => {
  let providerCalls = 0;
  const h = harness({ prior: { provider_checkout_id: "old-checkout", merchant_account_id: "acct-1",
    hosted_checkout_url: "https://checkout.example/session/old", expected_amount_minor: "5001",
    currency: "THB", status: "pending" }, adapter: {
      providerKey: "paydemo", supportsIdempotency: true, allowedCheckoutHosts: ["checkout.example"],
      async createCheckout() { providerCalls++; throw new Error("must not call"); },
      async verifyWebhook() {},
    } });
  const result = await createBookingCheckout({ ...h, organizationId: org, bookingIntentId: bookingId, idempotencyKey: key, staffAuthorized: true });
  assert.equal(result.duplicate, true);
  assert.equal(result.checkoutId, "old-checkout");
  assert.equal(providerCalls, 0);
});

test("checkout validates tenant and idempotency identifiers", async () => {
  const h = harness();
  await assert.rejects(() => createBookingCheckout({ ...h, organizationId: "org", bookingIntentId: bookingId, idempotencyKey: key, staffAuthorized: true }), /valid tenant/);
});

test("public checkout requires the guest token bound to the booking", async () => {
  const h = harness();
  await assert.rejects(() => createBookingCheckout({ ...h, organizationId: org,
    bookingIntentId: bookingId, idempotencyKey: key, guestAccessToken: "B".repeat(43) }),
    /access details are invalid/);
  const result = await createBookingCheckout({ ...h, organizationId: org,
    bookingIntentId: bookingId, idempotencyKey: key, guestAccessToken: guestToken });
  assert.equal(result.duplicate, false);
});

test("checkout does not reveal an old payment link after payment is verified", async () => {
  const h = harness({ booking: { state: "payment_verified" },
    prior: { provider_checkout_id: "old-checkout", merchant_account_id: "acct-1",
      hosted_checkout_url: "https://checkout.example/session/old", expected_amount_minor: "5001",
      currency: "THB", status: "pending" } });
  await assert.rejects(() => createBookingCheckout({ ...h, organizationId: org,
    bookingIntentId: bookingId, idempotencyKey: key, guestAccessToken: guestToken }),
    /no longer eligible/);
});
