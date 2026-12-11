"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { STATES, TRANSITIONS, transitionBooking } = require("./booking-state");

test("booking state graph contains only known states and transitions", () => {
  assert.equal(new Set(STATES).size, STATES.length);
  for (const [from, targets] of Object.entries(TRANSITIONS)) {
    assert.ok(STATES.includes(from));
    for (const target of targets) assert.ok(STATES.includes(target));
  }
  assert.equal(Object.keys(TRANSITIONS).length, STATES.length);
});

test("a hold can only be marked held with a provider reference and future expiry", () => {
  const current = { state: "hold_pending", version: 2 };
  assert.equal(transitionBooking(current, "held").code, "valid_provider_hold_required");
  assert.equal(transitionBooking(current, "held", {
    providerHoldRef: "hold-123",
    providerHoldStatus: "held",
    holdExpiresAt: "2000-01-01T00:00:00.000Z",
  }).code, "valid_provider_hold_required");
  const result = transitionBooking(current, "held", {
    providerHoldRef: "hold-123",
    providerHoldStatus: "held",
    holdExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.version, 3);
});

test("payment cannot start without a live provider hold and positive deposit", () => {
  assert.equal(transitionBooking({ state: "held", providerHoldRef: null, depositAmount: 20 }, "payment_pending").code,
    "active_provider_hold_required");
  assert.equal(transitionBooking({
    state: "held", providerHoldRef: "hold-1", depositAmount: 0,
    holdExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  }, "payment_pending").code, "valid_deposit_amount_required");
  assert.equal(transitionBooking({
    state: "held", providerHoldRef: "hold-1", depositAmount: 20,
    holdExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  }, "payment_pending").ok, true);
  assert.equal(transitionBooking({
    state: "held", providerHoldRef: "hold-1", depositAmount: 20,
    holdExpiresAt: "2000-01-01T00:00:00.000Z",
  }, "payment_pending").code, "active_provider_hold_required");
});

test("payment verification requires trusted verification evidence and a payment reference", () => {
  const current = {
    id: "booking-operation-1", state: "payment_pending", version: 4,
    depositAmount: "1250.00", currency: "THB",
  };
  const evidence = {
    bookingOperationId: "booking-operation-1",
    paymentVerified: true,
    paymentReference: "pay-1",
    paymentVerificationSource: "signed_webhook",
    paymentVerifiedAt: new Date().toISOString(),
    amountMinor: 125000,
    currency: "THB",
  };
  assert.equal(transitionBooking(current, "payment_verified", { paymentReference: "pay-1" }).code,
    "verified_payment_evidence_required");
  assert.equal(transitionBooking(current, "payment_verified", {
    ...evidence, paymentReference: "   ",
  }).code, "verified_payment_evidence_required");
  const result = transitionBooking(current, "payment_verified", evidence);
  assert.equal(result.ok, true);
  assert.equal(result.evidence.paymentAmountMinor, 125000);
  assert.equal(result.evidence.paymentCurrency, "THB");
});

test("PMS confirmation cannot begin before the deposit is verified", () => {
  assert.equal(transitionBooking({ state: "payment_pending" }, "reservation_confirm_pending").code,
    "transition_not_allowed");
  assert.equal(transitionBooking({ state: "payment_verified" }, "reservation_confirm_pending").ok, true);
});

test("guest confirmation requires verified PMS reservation and persisted guest details", () => {
  const current = { state: "reservation_confirm_pending", version: 7 };
  assert.equal(transitionBooking(current, "confirmed", {
    providerReservationRef: "res-123",
    providerStatus: "confirmed",
    guestDetailsPersisted: false,
  }).code, "verified_pms_confirmation_required");
  assert.equal(transitionBooking(current, "confirmed", {
    providerReservationRef: "res-123",
    providerStatus: "pending",
    guestDetailsPersisted: true,
  }).code, "verified_pms_confirmation_required");
  assert.equal(transitionBooking(current, "confirmed", {
    providerReservationRef: "   ",
    providerStatus: "confirmed",
    guestDetailsPersisted: true,
  }).code, "verified_pms_confirmation_required");
  assert.equal(transitionBooking(current, "confirmed", {
    providerReservationRef: "res-123",
    providerStatus: "confirmed",
    guestDetailsPersisted: true,
  }).ok, true);
});

test("payment-pending bookings cannot be cancelled while payment may still complete", () => {
  assert.equal(transitionBooking({ state: "payment_pending" }, "cancelled").code, "transition_not_allowed");
  assert.equal(transitionBooking({ state: "payment_pending" }, "reconciliation_required", {
    reasonCode: "payment_outcome_ambiguous",
  }).ok, true);
});

test("unknown outcomes and reconciliation require an explicit reason", () => {
  assert.equal(transitionBooking({ state: "reservation_confirm_pending" }, "confirmation_unknown").code,
    "unknown_confirmation_reason_required");
  assert.equal(transitionBooking({ state: "payment_pending" }, "reconciliation_required").code,
    "reconciliation_reason_required");
});

test("terminal booking states cannot be reopened by an ordinary transition", () => {
  for (const state of ["confirmed", "cancelled", "unavailable", "hold_expired", "payment_failed", "payment_expired"]) {
    assert.equal(transitionBooking({ state }, "staff_review").code, "transition_not_allowed");
  }
});


test("payment verification rejects a mismatched booking, amount, or currency", () => {
  const current = {
    id: "booking-operation-1", state: "payment_pending", version: 4,
    depositAmount: "1250.00", currency: "THB",
  };
  const evidence = {
    bookingOperationId: "booking-operation-1",
    paymentVerified: true,
    paymentReference: "pay-1",
    paymentVerificationSource: "signed_webhook",
    paymentVerifiedAt: new Date().toISOString(),
    amountMinor: 125000,
    currency: "THB",
  };
  for (const invalid of [
    { ...evidence, bookingOperationId: "another-booking" },
    { ...evidence, amountMinor: 124999 },
    { ...evidence, amountMinor: 125001 },
    { ...evidence, currency: "USD" },
  ]) {
    assert.equal(transitionBooking(current, "payment_verified", invalid).code,
      "verified_payment_evidence_required");
  }
});

test("payment amount conversion uses exact minor units and rejects unsafe values", () => {
  const { amountToMinorUnits } = require("./booking-state");
  assert.equal(amountToMinorUnits("1250.00"), 125000);
  assert.equal(amountToMinorUnits("0.01"), 1);
  assert.equal(amountToMinorUnits(1250.01), 125001);
  assert.equal(amountToMinorUnits(1250.001), null);
  assert.equal(amountToMinorUnits("1250.001"), null);
  assert.equal(amountToMinorUnits("1e3"), null);
  assert.equal(amountToMinorUnits(10_000_000_000), null);
});


test("booking state expiry and payment timestamp checks use an injectable clock", () => {
  const now = new Date("2026-12-11T12:00:00.000Z");
  const hold = {
    state: "hold_pending",
    version: 1,
  };
  const validHold = {
    providerHoldRef: "hold-fixed",
    providerHoldStatus: "held",
    holdExpiresAt: "2026-12-11T12:01:00.000Z",
  };
  assert.equal(transitionBooking(hold, "held", validHold, { now }).ok, true);
  assert.equal(transitionBooking(hold, "held", {
    ...validHold,
    holdExpiresAt: "2026-12-11T12:00:00.000Z",
  }, { now }).code, "valid_provider_hold_required");

  const payment = {
    id: "booking-fixed",
    state: "payment_pending",
    depositAmount: "1250.00",
    currency: "THB",
  };
  const evidence = {
    bookingOperationId: "booking-fixed",
    paymentVerified: true,
    paymentReference: "pay-fixed",
    paymentVerificationSource: "signed_webhook",
    paymentVerifiedAt: "2026-12-11T12:00:01.000Z",
    amountMinor: 125000,
    currency: "THB",
  };
  assert.equal(transitionBooking(payment, "payment_verified", evidence, { now }).code,
    "verified_payment_evidence_required");
  assert.equal(transitionBooking(payment, "payment_verified", {
    ...evidence,
    paymentVerifiedAt: "2026-12-11T11:59:59.000Z",
  }, { now }).ok, true);
});

test("payment cannot start with malformed or exponent-form deposit amounts", () => {
  for (const depositAmount of ["1e3", "10.001", "0.00", -1, Infinity]) {
    assert.equal(transitionBooking({
      state: "held",
      providerHoldRef: "hold-1",
      holdExpiresAt: "2026-12-11T12:01:00.000Z",
      depositAmount,
    }, "payment_pending", {}, { now: new Date("2026-12-11T12:00:00.000Z") }).code,
    "valid_deposit_amount_required");
  }
});
