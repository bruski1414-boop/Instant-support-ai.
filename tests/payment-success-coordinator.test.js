"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { processVerifiedPaymentWebhook } = require("../payment-success-coordinator");

const base = {
  db: {}, organizationId: "hotel-a", provider: "paydemo",
  event: { eventId: "evt-1", bookingIntentId: "intent-1", status: "succeeded" },
  rawBody: Buffer.from('{"event":"synthetic"}'),
  pmsRegistry: {}, pmsCredentialVault: {},
};

test("committed successful payment triggers the tenant-scoped reservation handoff", async () => {
  const calls = [];
  const result = await processVerifiedPaymentWebhook({
    ...base,
    persistPayment: async args => { calls.push(["persist", args.organizationId]); return { accepted: true, duplicate: false, bookingState: "payment_verified" }; },
    createReservation: async args => { calls.push(["reserve", args.organizationId, args.bookingIntentId]); return { state: "confirmed" }; },
  });
  assert.deepEqual(calls, [["persist", "hotel-a"], ["reserve", "hotel-a", "intent-1"]]);
  assert.equal(result.reservation.state, "confirmed");
});

test("does not trigger PMS when the payment event is rejected", async () => {
  let called = false;
  const result = await processVerifiedPaymentWebhook({
    ...base,
    persistPayment: async () => ({ accepted: false, duplicate: false, reason: "payment_evidence_mismatch" }),
    createReservation: async () => { called = true; },
  });
  assert.equal(called, false);
  assert.equal(result.reservation, null);
});

test("does not trigger PMS for a failed payment", async () => {
  let called = false;
  const result = await processVerifiedPaymentWebhook({
    ...base, event: { ...base.event, status: "failed" },
    persistPayment: async () => ({ accepted: true, duplicate: false, bookingState: "payment_failed" }),
    createReservation: async () => { called = true; },
  });
  assert.equal(called, false);
  assert.equal(result.reservation, null);
});

test("does not hand off an ignored duplicate payment event to the PMS", async () => {
  let called = false;
  const result = await processVerifiedPaymentWebhook({
    ...base,
    persistPayment: async () => ({ accepted: true, duplicate: true, status: "ignored" }),
    createReservation: async () => { called = true; },
  });
  assert.equal(called, false);
  assert.equal(result.reservation, null);
  assert.equal(result.duplicate, true);
});

test("a replay of the same processed successful event re-enters the idempotent handoff", async () => {
  let calls = 0;
  const result = await processVerifiedPaymentWebhook({
    ...base,
    persistPayment: async () => ({ accepted: true, duplicate: true, status: "processed" }),
    createReservation: async args => { calls++; assert.equal(args.bookingIntentId, "intent-1"); return { state: "booking_pending", requiresStaffReview: true }; },
  });
  assert.equal(calls, 1);
  assert.equal(result.duplicate, true);
  assert.equal(result.reservation.requiresStaffReview, true);
});
