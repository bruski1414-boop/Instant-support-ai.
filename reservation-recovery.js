"use strict";

const SAFE_KEY = /^[A-Za-z0-9._:-]{16,128}$/;
const SAFE_REF = /^[A-Za-z0-9._:-]{1,200}$/;
const SAFE_TENANT = /^[A-Za-z0-9._:-]{1,128}$/;
const CURRENCY = /^[A-Z]{3}$/;
const SAFE_PROVIDER = /^[a-z0-9._:-]{1,80}$/;
const SAFE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATES = new Set(["not_submitted", "submitted", "unknown", "rejected", "confirmed"]);

function review(code) {
  return { action: "staff_review", code, mayCreateReservation: false };
}

function hasVerifiedDeposit(attempt) {
  const payment = attempt.paymentVerification;
  return Boolean(
    payment &&
    typeof payment === "object" &&
    !Array.isArray(payment) &&
    payment.source === "booking_payment_session" &&
    payment.status === "succeeded" &&
    SAFE_SESSION_ID.test(attempt.paymentSessionId || "") &&
    payment.paymentSessionId === attempt.paymentSessionId &&
    SAFE_PROVIDER.test(attempt.paymentProviderSystem || "") &&
    payment.providerSystem === attempt.paymentProviderSystem &&
    SAFE_REF.test(attempt.paymentProviderSessionRef || "") &&
    payment.providerSessionRef === attempt.paymentProviderSessionRef &&
    payment.tenantId === attempt.tenantId &&
    payment.bookingOperationId === attempt.bookingOperationId &&
    SAFE_REF.test(payment.providerPaymentRef || "") &&
    attempt.paymentReference === payment.providerPaymentRef &&
    Number.isSafeInteger(attempt.depositAmountMinor) &&
    attempt.depositAmountMinor > 0 &&
    payment.amountMinor === attempt.depositAmountMinor &&
    CURRENCY.test(attempt.currency || "") &&
    payment.currency === attempt.currency &&
    typeof payment.paidAt === "string" &&
    Number.isFinite(Date.parse(payment.paidAt))
  );
}

/**
 * Decide the next safe action after a reservation-create attempt.
 * This function never calls a PMS. Its inputs must come from persisted server
 * state and an authenticated, tenant-scoped provider lookup.
 */
function decideReservationRecovery({ attempt, lookup, providerCapabilities = {} } = {}) {
  if (!attempt || typeof attempt !== "object" || Array.isArray(attempt) ||
      !STATES.has(attempt.state) ||
      !SAFE_TENANT.test(attempt.tenantId || "") ||
      !SAFE_KEY.test(attempt.idempotencyKey || "") ||
      !SAFE_KEY.test(attempt.bookingOperationId || "") ||
      !SAFE_KEY.test(attempt.requestFingerprint || "")) {
    return review("invalid_or_incomplete_attempt");
  }

  if (attempt.state === "confirmed") {
    if (!SAFE_REF.test(attempt.providerReservationRef || "")) {
      return review("confirmed_attempt_missing_provider_reference");
    }
    return {
      action: "already_confirmed",
      code: "persisted_confirmation",
      providerReservationRef: attempt.providerReservationRef,
      mayCreateReservation: false,
    };
  }

  if (attempt.state === "not_submitted") {
    if (!hasVerifiedDeposit(attempt)) {
      return review("verified_deposit_evidence_required");
    }
    return {
      action: "submit_once",
      code: "no_create_request_has_been_sent",
      idempotencyKey: attempt.idempotencyKey,
      mayCreateReservation: true,
    };
  }

  if (attempt.state === "rejected") {
    return review("provider_rejection_requires_staff_resolution");
  }

  if (!lookup || typeof lookup !== "object" || Array.isArray(lookup)) {
    return review("authoritative_lookup_required");
  }
  if (lookup.tenantId !== attempt.tenantId) {
    return review("provider_lookup_tenant_mismatch");
  }
  if (lookup.status === "unavailable" || lookup.status === "unknown") {
    return review("provider_lookup_unavailable_or_ambiguous");
  }

  if (lookup.status === "found") {
    const reservation = lookup.reservation;
    if (!reservation ||
        reservation.tenantId !== attempt.tenantId ||
        reservation.bookingOperationId !== attempt.bookingOperationId ||
        reservation.idempotencyKey !== attempt.idempotencyKey ||
        reservation.requestFingerprint !== attempt.requestFingerprint ||
        !SAFE_REF.test(reservation.providerReservationRef || "")) {
      return review("provider_record_does_not_match_booking_attempt");
    }
    if (reservation.status === "confirmed") {
      return {
        action: "record_confirmation",
        code: "authoritative_matching_reservation_found",
        providerReservationRef: reservation.providerReservationRef,
        mayCreateReservation: false,
      };
    }
    if (["pending", "processing"].includes(reservation.status)) {
      return {
        action: "wait_and_reconcile",
        code: "provider_reservation_still_processing",
        mayCreateReservation: false,
      };
    }
    return review("matching_provider_record_has_unexpected_status");
  }

  if (lookup.status === "not_found") {
    if (!hasVerifiedDeposit(attempt)) {
      return review("verified_deposit_evidence_required");
    }
    if (lookup.authoritative !== true || lookup.absenceFinal !== true) {
      return review("provider_absence_not_final");
    }
    if (providerCapabilities.idempotencyKeys !== true ||
        providerCapabilities.lookupByIdempotencyKey !== true) {
      return review("provider_cannot_guarantee_safe_retry");
    }
    return {
      action: "retry_same_key",
      code: "authoritative_absence_and_provider_idempotency_confirmed",
      idempotencyKey: attempt.idempotencyKey,
      mayCreateReservation: true,
    };
  }

  return review("unrecognized_provider_lookup_result");
}

module.exports = { decideReservationRecovery };
