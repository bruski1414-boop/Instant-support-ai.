"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPmsReservationAfterVerifiedPayment, bookingIdempotencyKey } = require("../pms-reservation-orchestrator");

const baseIntent = {
  id: "intent-123",
  provider: "livepms",
  state: "payment_verified",
  booking_details: {
    checkIn: "2027-02-10",
    checkOut: "2027-02-12",
    roomTypeId: "suite",
    guestCount: 2,
    roomCount: 1,
    guest: { name: "Synthetic Guest", phone: "+447700900123", email: "guest@example.test" },
  },
  payment_provider: "paydemo",
  payment_reference: "checkout-123",
  pms_booking_id: "",
};

function makeHarness({ intent = baseIntent, pmsResult, pmsError, connection = true } = {}) {
  const calls = [];
  const clientFactory = () => ({
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id,provider,state,booking_details")) return { rowCount: 1, rows: [intent] };
      if (sql.startsWith("SELECT mode,status,encrypted_credentials")) {
        return connection ? { rowCount: 1, rows: [{ mode: "production", status: "connected", encrypted_credentials: "ciphertext" }] } : { rowCount: 0, rows: [] };
      }
      if (sql.startsWith("UPDATE booking_intents SET state='booking_pending'")) return { rowCount: 1, rows: [] };
      if (sql.startsWith("UPDATE booking_intents SET state='confirmed'")) return { rowCount: 1, rows: [] };
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ released: true }); },
  });
  const db = { async connect() { return clientFactory(); } };
  const registryCalls = [];
  const pmsRegistry = {
    async createBooking(provider, request, context) {
      registryCalls.push({ provider, request, context });
      if (pmsError) throw pmsError;
      return pmsResult === undefined ? { bookingId: "pms-booking-001", status: "confirmed" } : pmsResult;
    },
  };
  const pmsCredentialVault = { decrypt(value) { assert.equal(value, "ciphertext"); return { accessToken: "server-only" }; } };
  return { db, calls, registryCalls, pmsRegistry, pmsCredentialVault };
}

test("creates and persists a PMS reservation only after payment verification", async () => {
  const h = makeHarness();
  const result = await createPmsReservationAfterVerifiedPayment({
    ...h, organizationId: "hotel-a", bookingIntentId: "intent-123", actorUserId: "staff-1",
  });
  assert.deepEqual(result, {
    accepted: true, duplicate: false, state: "confirmed", pmsBookingId: "pms-booking-001",
  });
  assert.equal(h.registryCalls.length, 1);
  assert.equal(h.registryCalls[0].provider, "livepms");
  assert.equal(h.registryCalls[0].request.guest.name, "Synthetic Guest");
  assert.equal(h.registryCalls[0].request.roomCount, 1);
  assert.match(h.registryCalls[0].request.idempotencyKey, /^veyra_/);
  assert.equal(h.registryCalls[0].context.credentials.accessToken, "server-only");
  assert.ok(h.calls.some(x => x.sql === "COMMIT"));
});

test("refuses to create a PMS reservation before verified payment", async () => {
  const h = makeHarness({ intent: { ...baseIntent, state: "payment_pending" } });
  await assert.rejects(
    createPmsReservationAfterVerifiedPayment({ ...h, organizationId: "hotel-a", bookingIntentId: "intent-123" }),
    error => error.code === "PAYMENT_NOT_VERIFIED" && error.status === 409,
  );
  assert.equal(h.registryCalls.length, 0);
});

test("keeps confirmed reservations idempotent without calling the PMS again", async () => {
  const h = makeHarness({ intent: { ...baseIntent, state: "confirmed", pms_booking_id: "existing-pms-id" } });
  const result = await createPmsReservationAfterVerifiedPayment({ ...h, organizationId: "hotel-a", bookingIntentId: "intent-123" });
  assert.deepEqual(result, { accepted: true, duplicate: true, state: "confirmed", pmsBookingId: "existing-pms-id" });
  assert.equal(h.registryCalls.length, 0);
});

test("does not retry an existing booking_pending attempt", async () => {
  const h = makeHarness({ intent: { ...baseIntent, state: "booking_pending" } });
  const result = await createPmsReservationAfterVerifiedPayment({ ...h, organizationId: "hotel-a", bookingIntentId: "intent-123" });
  assert.equal(result.requiresStaffReview, true);
  assert.equal(result.reason, "previous_pms_attempt_requires_reconciliation");
  assert.equal(h.registryCalls.length, 0);
});

test("fails closed when this hotel's PMS connection is unavailable", async () => {
  const h = makeHarness({ connection: false });
  await assert.rejects(
    createPmsReservationAfterVerifiedPayment({ ...h, organizationId: "hotel-a", bookingIntentId: "intent-123" }),
    error => error.code === "PMS_CONNECTION_NOT_READY",
  );
  assert.equal(h.registryCalls.length, 0);
});

test("uncertain PMS timeout remains pending and is escalated instead of being blindly retried", async () => {
  const h = makeHarness({ pmsError: new Error("synthetic timeout") });
  const result = await createPmsReservationAfterVerifiedPayment({ ...h, organizationId: "hotel-a", bookingIntentId: "intent-123" });
  assert.equal(result.state, "booking_pending");
  assert.equal(result.requiresStaffReview, true);
  assert.equal(result.reason, "pms_result_uncertain");
  assert.ok(h.calls.some(x => typeof x.params?.[2] === "string" && String(x.params[2]).includes("review_required")));
});

test("does not claim confirmation when the PMS returns a pending status", async () => {
  const h = makeHarness({ pmsResult: { bookingId: "pms-pending-1", status: "pending" } });
  const result = await createPmsReservationAfterVerifiedPayment({ ...h, organizationId: "hotel-a", bookingIntentId: "intent-123" });
  assert.equal(result.state, "booking_pending");
  assert.equal(result.requiresStaffReview, true);
  assert.equal(h.calls.some(x => typeof x.sql === "string" && x.sql.startsWith("UPDATE booking_intents SET state='confirmed'")), false);
});

test("does not confirm a PMS response with an invalid reservation reference", async () => {
  const h = makeHarness({ pmsResult: { bookingId: "invalid/id", status: "confirmed" } });
  const result = await createPmsReservationAfterVerifiedPayment({
    ...h, organizationId: "hotel-a", bookingIntentId: "intent-123",
  });
  assert.equal(result.state, "booking_pending");
  assert.equal(result.requiresStaffReview, true);
  assert.equal(result.reason, "invalid_pms_confirmation_reference");
  assert.equal(h.calls.some(x => typeof x.sql === "string" && x.sql.startsWith("UPDATE booking_intents SET state='confirmed'")), false);
});

test("keeps malformed PMS responses pending for staff reconciliation", async () => {
  const cases = [
    { pmsResult: null, reason: "invalid_pms_response" },
    { pmsResult: {}, reason: "invalid_pms_response" },
    { pmsResult: { status: "confirmed" }, reason: "invalid_pms_confirmation_reference" },
    { pmsResult: { status: 42, bookingId: "pms-123" }, reason: "invalid_pms_response" },
  ];
  for (const { pmsResult, reason } of cases) {
    const h = makeHarness({ pmsResult });
    const result = await createPmsReservationAfterVerifiedPayment({
      ...h, organizationId: "hotel-a", bookingIntentId: "intent-123",
    });
    assert.equal(result.state, "booking_pending");
    assert.equal(result.requiresStaffReview, true);
    assert.equal(result.reason, reason);
    assert.equal(h.calls.some(x => typeof x.sql === "string" && x.sql.startsWith("UPDATE booking_intents SET state='confirmed'")), false);
  }
});

test("never reads another hotel's booking intent or PMS credentials", async () => {
  const h = makeHarness();
  await createPmsReservationAfterVerifiedPayment({ ...h, organizationId: "hotel-b", bookingIntentId: "intent-123" });
  assert.ok(h.calls.some(x => x.sql.includes("WHERE organization_id=$1 AND id=$2") && x.params[0] === "hotel-b"));
  assert.ok(h.calls.some(x => x.sql.includes("WHERE organization_id=$1 AND provider=$2") && x.params[0] === "hotel-b"));
});

test("rejects corrupted persisted stay dates before calling the PMS", async () => {
  const h = makeHarness({ intent: { ...baseIntent,
    booking_details: { ...baseIntent.booking_details, checkOut: "2027-02-10" } } });
  await assert.rejects(createPmsReservationAfterVerifiedPayment({
    ...h, organizationId: "hotel-a", bookingIntentId: "intent-123",
  }), error => error.code === "INVALID_DATE_RANGE");
  assert.equal(h.registryCalls.length, 0);
});

test("rejects impossible calendar dates before calling the PMS", async () => {
  const h = makeHarness({ intent: { ...baseIntent,
    booking_details: { ...baseIntent.booking_details, checkIn: "2027-02-31" } } });
  await assert.rejects(createPmsReservationAfterVerifiedPayment({
    ...h, organizationId: "hotel-a", bookingIntentId: "intent-123",
  }), error => error.code === "INVALID_DATE_RANGE");
  assert.equal(h.registryCalls.length, 0);
});


test("booking idempotency keys are deterministic and collision-resistant across lossy-normalization cases", () => {
  const first = bookingIdempotencyKey("intent/a");
  const second = bookingIdempotencyKey("intenta");
  assert.match(first, /^veyra_[a-f0-9]{64}$/);
  assert.match(second, /^veyra_[a-f0-9]{64}$/);
  assert.notEqual(first, second);
  assert.equal(first, bookingIdempotencyKey("intent/a"));
});

test("booking idempotency key rejects empty, non-string, and oversized references", () => {
  for (const value of ["", "   ", null, 123, "x".repeat(257)]) {
    assert.throws(
      () => bookingIdempotencyKey(value),
      error => error.code === "INVALID_BOOKING_IDEMPOTENCY_REFERENCE",
    );
  }
});
