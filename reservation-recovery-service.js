"use strict";

const { loadPersistedReservationAttempt } = require("./reservation-recovery-attempt");
const { loadVerifiedReservationPaymentEvidence } = require("./reservation-payment-evidence");
const { decideReservationRecovery } = require("./reservation-recovery");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Reads the booking and its successful payment session under one PostgreSQL
 * transaction. Both rows remain share-locked until the decision inputs have
 * been assembled, preventing a refund or booking-state change from slipping
 * between two independent snapshots.
 */
async function decidePersistedReservationRecovery({
  db, tenantId, bookingOperationId,
} = {}) {
  if (!db || typeof db.connect !== "function") {
    throw new TypeError("database connection pool is required");
  }
  if (!UUID.test(tenantId || "") || !UUID.test(bookingOperationId || "")) {
    return {
      action: "staff_review",
      code: "invalid_tenant_or_booking_identifier",
      mayCreateReservation: false,
    };
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

    const attempt = await loadPersistedReservationAttempt({
      db, client, tenantId, bookingOperationId,
    });
    if (!attempt) {
      await client.query("COMMIT");
      return {
        action: "staff_review",
        code: "persisted_recovery_attempt_not_found_or_invalid",
        mayCreateReservation: false,
      };
    }

    const evidence = await loadVerifiedReservationPaymentEvidence({
      db, client, tenantId, bookingOperationId: attempt.bookingOperationId,
    });

    const trustedAttempt = {
      ...attempt,
      paymentSessionId: evidence?.paymentSessionId,
      paymentProviderSystem: evidence?.paymentProviderSystem,
      paymentProviderSessionRef: evidence?.paymentProviderSessionRef,
      paymentVerification: evidence?.paymentVerification,
    };

    const decision = decideReservationRecovery({
      attempt: trustedAttempt,
      // Provider lookup is deliberately not accepted from this public service boundary.
      // Until a configured server-side adapter is wired here, uncertain attempts fail closed.
    });
    await client.query("COMMIT");
    return decision;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { decidePersistedReservationRecovery };
