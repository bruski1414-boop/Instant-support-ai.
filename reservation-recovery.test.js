"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { decideReservationRecovery } = require("./reservation-recovery");

const attempt = {
  state: "unknown",
  tenantId: "hotel-tenant-0001",
  bookingOperationId: "booking-operation-0001",
  idempotencyKey: "veyra-create-00000001",
  requestFingerprint: "request-fingerprint-0001",
  paymentReference: "payment-provider-ref-0001",
  paymentSessionId: "123e4567-e89b-42d3-a456-426614174000",
  paymentProviderSystem: "stripe",
  paymentProviderSessionRef: "checkout-session-0001",
  depositAmountMinor: 5000,
  currency: "THB",
  paymentVerification: {
    source: "booking_payment_session",
    status: "succeeded",
    paymentSessionId: "123e4567-e89b-42d3-a456-426614174000",
    providerSystem: "stripe",
    providerSessionRef: "checkout-session-0001",
    tenantId: "hotel-tenant-0001",
    bookingOperationId: "booking-operation-0001",
    providerPaymentRef: "payment-provider-ref-0001",
    amountMinor: 5000,
    currency: "THB",
    paidAt: "2026-12-10T10:00:00.000Z",
  },
};
const capabilities = { idempotencyKeys: true, lookupByIdempotencyKey: true };
const found = {
  tenantId: attempt.tenantId,
  status: "found",
  reservation: {
    tenantId: attempt.tenantId,
    bookingOperationId: attempt.bookingOperationId,
    idempotencyKey: attempt.idempotencyKey,
    requestFingerprint: attempt.requestFingerprint,
    providerReservationRef: "pms-reservation-123",
    status: "confirmed",
  },
};

test("a never-submitted attempt may be submitted exactly once", () => {
  const result = decideReservationRecovery({
    attempt: { ...attempt, state: "not_submitted" },
  });
  assert.equal(result.action, "submit_once");
  assert.equal(result.idempotencyKey, attempt.idempotencyKey);
});

test("a never-submitted attempt cannot create a reservation without complete persisted payment evidence", () => {
  const invalidEvidence = [
    undefined,
    { ...attempt.paymentVerification, status: "pending" },
    { ...attempt.paymentVerification, status: "refunded" },
    { ...attempt.paymentVerification, paymentSessionId: "123e4567-e89b-42d3-a456-426614174001" },
    { ...attempt.paymentVerification, providerSystem: "other-provider" },
    { ...attempt.paymentVerification, providerSessionRef: "other-checkout-session" },
    { ...attempt.paymentVerification, tenantId: "different-hotel-tenant-02" },
    { ...attempt.paymentVerification, bookingOperationId: "different-booking-0001" },
    { ...attempt.paymentVerification, providerPaymentRef: "different-payment-0001" },
    { ...attempt.paymentVerification, amountMinor: 4999 },
    { ...attempt.paymentVerification, currency: "USD" },
    { ...attempt.paymentVerification, paidAt: "not-a-date" },
  ];
  for (const paymentVerification of invalidEvidence) {
    const result = decideReservationRecovery({
      attempt: { ...attempt, state: "not_submitted", paymentVerification },
    });
    assert.equal(result.action, "staff_review");
    assert.equal(result.code, "verified_deposit_evidence_required");
    assert.equal(result.mayCreateReservation, false);
  }
});

test("a bare paid flag without a persisted payment-session proof is rejected", () => {
  const { paymentVerification, ...withoutProof } = attempt;
  const result = decideReservationRecovery({
    attempt: { ...withoutProof, state: "not_submitted", paymentStatus: "paid" },
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "verified_deposit_evidence_required");
  assert.equal(result.mayCreateReservation, false);
});

test("payment proof must match the attempt's recorded amount and payment reference", () => {
  for (const overrides of [
    { depositAmountMinor: 4999 },
    { paymentReference: "different-payment-reference" },
    { currency: "USD" },
    { paymentSessionId: "123e4567-e89b-42d3-a456-426614174001" },
    { paymentProviderSystem: "other-provider" },
    { paymentProviderSessionRef: "other-checkout-session" },
  ]) {
    const result = decideReservationRecovery({
      attempt: { ...attempt, state: "not_submitted", ...overrides },
    });
    assert.equal(result.action, "staff_review");
    assert.equal(result.mayCreateReservation, false);
  }
});

test("a confirmed persisted attempt never creates another reservation", () => {
  const result = decideReservationRecovery({
    attempt: { ...attempt, state: "confirmed", providerReservationRef: "pms-reservation-123" },
  });
  assert.equal(result.action, "already_confirmed");
  assert.equal(result.mayCreateReservation, false);
});

test("an authoritative matching confirmed provider record is recorded without another create", () => {
  const result = decideReservationRecovery({ attempt, lookup: found });
  assert.equal(result.action, "record_confirmation");
  assert.equal(result.providerReservationRef, "pms-reservation-123");
  assert.equal(result.mayCreateReservation, false);
});

test("a provider record from another hotel is rejected even when booking identifiers match", () => {
  const result = decideReservationRecovery({
    attempt,
    lookup: {
      ...found,
      reservation: { ...found.reservation, tenantId: "different-hotel-tenant-02" },
    },
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "provider_record_does_not_match_booking_attempt");
  assert.equal(result.mayCreateReservation, false);
});

test("an attempt without a tenant identity is rejected before provider reconciliation", () => {
  const { tenantId, ...unscopedAttempt } = attempt;
  const result = decideReservationRecovery({ attempt: unscopedAttempt, lookup: found });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "invalid_or_incomplete_attempt");
  assert.equal(result.mayCreateReservation, false);
});

test("a matching provider record still processing is waited on, not recreated", () => {
  const result = decideReservationRecovery({
    attempt,
    lookup: { ...found, reservation: { ...found.reservation, status: "processing" } },
  });
  assert.equal(result.action, "wait_and_reconcile");
  assert.equal(result.mayCreateReservation, false);
});

test("a final authoritative absence permits retry only with the same provider idempotency key", () => {
  const result = decideReservationRecovery({
    attempt,
    lookup: { tenantId: attempt.tenantId, status: "not_found", authoritative: true, absenceFinal: true },
    providerCapabilities: capabilities,
  });
  assert.equal(result.action, "retry_same_key");
  assert.equal(result.idempotencyKey, attempt.idempotencyKey);
});

test("an authoritative absence cannot trigger a retry until deposit payment is verified", () => {
  const result = decideReservationRecovery({
    attempt: { ...attempt, paymentVerification: { ...attempt.paymentVerification, status: "pending" } },
    lookup: { tenantId: attempt.tenantId, status: "not_found", authoritative: true, absenceFinal: true },
    providerCapabilities: capabilities,
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "verified_deposit_evidence_required");
  assert.equal(result.mayCreateReservation, false);
});

test("a not-found result scoped to another hotel never permits a retry", () => {
  const result = decideReservationRecovery({
    attempt,
    lookup: { tenantId: "different-hotel-tenant-02", status: "not_found", authoritative: true, absenceFinal: true },
    providerCapabilities: capabilities,
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "provider_lookup_tenant_mismatch");
  assert.equal(result.mayCreateReservation, false);
});

test("a non-final not-found result never permits a retry", () => {
  const result = decideReservationRecovery({
    attempt,
    lookup: { tenantId: attempt.tenantId, status: "not_found", authoritative: true, absenceFinal: false },
    providerCapabilities: capabilities,
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.mayCreateReservation, false);
});

test("providers without both lookup and idempotency guarantees cannot trigger a retry", () => {
  for (const providerCapabilities of [
    { idempotencyKeys: false, lookupByIdempotencyKey: true },
    { idempotencyKeys: true, lookupByIdempotencyKey: false },
  ]) {
    const result = decideReservationRecovery({
      attempt,
      lookup: { tenantId: attempt.tenantId, status: "not_found", authoritative: true, absenceFinal: true },
      providerCapabilities,
    });
    assert.equal(result.action, "staff_review");
    assert.equal(result.mayCreateReservation, false);
  }
});

test("a reservation belonging to another booking or request is never accepted", () => {
  for (const reservation of [
    { ...found.reservation, bookingOperationId: "different-booking-0001" },
    { ...found.reservation, idempotencyKey: "different-idempotency-0001" },
    { ...found.reservation, requestFingerprint: "different-fingerprint-0001" },
    { ...found.reservation, providerReservationRef: "" },
  ]) {
    const result = decideReservationRecovery({ attempt, lookup: { tenantId: attempt.tenantId, status: "found", reservation } });
    assert.equal(result.action, "staff_review");
    assert.equal(result.mayCreateReservation, false);
  }
});

test("provider outage, malformed attempts, and definitive rejections fail closed", () => {
  assert.equal(decideReservationRecovery({ attempt }).action, "staff_review");
  assert.equal(decideReservationRecovery({ attempt, lookup: { status: "unavailable" } }).action, "staff_review");
  assert.equal(decideReservationRecovery({ attempt: { ...attempt, idempotencyKey: "x" } }).action, "staff_review");
  assert.equal(decideReservationRecovery({ attempt: { ...attempt, state: "rejected" } }).action, "staff_review");
});

test("unknown provider statuses never permit automatic creation", () => {
  const result = decideReservationRecovery({
    attempt,
    lookup: { status: "found", reservation: { ...found.reservation, status: "cancelled" } },
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.mayCreateReservation, false);
});
