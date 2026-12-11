"use strict";

const { loadPersistedReservationAttempt } = require("./reservation-recovery-attempt");
const { loadVerifiedReservationPaymentEvidence } = require("./reservation-payment-evidence");
const { decideReservationRecovery } = require("./reservation-recovery");

/**
 * Loads the recovery attempt from the authenticated tenant's booking row.
 * No caller-supplied attempt fields are accepted. This is a read/decision
 * boundary only: it does not claim a work lease, mutate booking state, or call a PMS.
 */
async function decidePersistedReservationRecovery({
  db, tenantId, bookingOperationId, lookup, providerCapabilities,
} = {}) {
  const attempt = await loadPersistedReservationAttempt({ db, tenantId, bookingOperationId });
  if (!attempt) {
    return { action: "staff_review", code: "persisted_recovery_attempt_not_found_or_invalid", mayCreateReservation: false };
  }

  const evidence = await loadVerifiedReservationPaymentEvidence({
    db, tenantId, bookingOperationId: attempt.bookingOperationId,
  });

  // Payment evidence is independently reloaded from the tenant-scoped ledger.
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
