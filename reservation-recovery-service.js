"use strict";

const { loadVerifiedReservationPaymentEvidence } = require("./reservation-payment-evidence");
const { decideReservationRecovery } = require("./reservation-recovery");

/**
 * Connects tenant-scoped persisted payment evidence to the pure recovery
 * decision. The attempt and provider lookup must already be loaded by the
 * authenticated recovery caller; this function never calls a PMS or creates
 * a reservation.
 */
async function decidePersistedReservationRecovery({
  db, tenantId, attempt, lookup, providerCapabilities,
} = {}) {
  if (!attempt || typeof attempt !== "object" || Array.isArray(attempt) ||
      attempt.tenantId !== tenantId ||
      typeof attempt.bookingOperationId !== "string") {
    return { action: "staff_review", code: "invalid_or_unscoped_recovery_attempt", mayCreateReservation: false };
  }

  const evidence = await loadVerifiedReservationPaymentEvidence({
    db, tenantId, bookingOperationId: attempt.bookingOperationId,
  });

  // Never trust payment proof supplied by the caller. Replace it exclusively
  // with proof loaded from the tenant-scoped booking/payment-session records.
  const trustedAttempt = {
    ...attempt,
    paymentSessionId: evidence?.paymentSessionId,
    paymentProviderSystem: evidence?.paymentProviderSystem,
    paymentProviderSessionRef: evidence?.paymentProviderSessionRef,
    paymentVerification: evidence?.paymentVerification,
  };

  return decideReservationRecovery({
    attempt: trustedAttempt,
    lookup,
    providerCapabilities,
  });
}

module.exports = { decidePersistedReservationRecovery };
