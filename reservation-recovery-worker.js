"use strict";

const { claimReservationRecoveryLease, renewReservationRecoveryLease, releaseReservationRecoveryLease } =
  require("./reservation-recovery-lease");
const { decidePersistedReservationRecovery } =
  require("./reservation-recovery-service");
const { beginReservationRecoverySubmission } =
  require("./reservation-recovery-dispatch");

/**
 * Acquires the database lease before loading the recovery decision.
 * This is coordination only: no PMS request and no booking-state mutation occurs.
 * The caller must retain the returned ownerToken for its entire protected work,
 * then release it in a finally block. Errors release the lease automatically.
 */
async function preparePersistedReservationRecovery({
  db, tenantId, bookingOperationId, lookup, providerCapabilities, leaseSeconds = 60,
} = {}) {
  const lease = await claimReservationRecoveryLease({
    db, tenantId, bookingOperationId, leaseSeconds,
  });
  if (!lease.claimed) {
    return {
      status: "not_claimed",
      code: lease.code,
      decision: { action: "wait_for_existing_worker", mayCreateReservation: false },
    };
  }

  try {
    const decision = await decidePersistedReservationRecovery({
      db, tenantId, bookingOperationId, lookup, providerCapabilities,
    });

    const renewed = await renewReservationRecoveryLease({
      db, tenantId, bookingOperationId, ownerToken: lease.ownerToken, leaseSeconds,
    });
    if (!renewed.renewed) {
      return {
        status: "lease_lost",
        code: renewed.code,
        decision: { action: "wait_for_existing_worker", mayCreateReservation: false },
      };
    }

    if (decision.action === "staff_review" || decision.action === "already_confirmed") {
      await releaseReservationRecoveryLease({
        db, tenantId, bookingOperationId, ownerToken: lease.ownerToken,
      });
      return { status: "completed_without_worker_action", decision };
    }

    const safeDecision = decision.action === "submit_once"
      ? { ...decision, mayCreateReservation: false, submissionIntentRequired: true }
      : decision;

    return {
      status: "claimed",
      ownerToken: lease.ownerToken,
      leaseExpiresAt: renewed.leaseExpiresAt,
      claimCount: lease.claimCount,
      decision: safeDecision,
    };
  } catch (error) {
    await releaseReservationRecoveryLease({
      db, tenantId, bookingOperationId, ownerToken: lease.ownerToken,
    }).catch(() => false);
    throw error;
  }
}

async function beginPreparedReservationSubmission({
  db, tenantId, bookingOperationId, ownerToken,
} = {}) {
  return beginReservationRecoverySubmission({
    db, tenantId, bookingOperationId, ownerToken,
  });
}

async function renewPreparedReservationRecovery({
  db, tenantId, bookingOperationId, ownerToken, leaseSeconds = 60,
} = {}) {
  return renewReservationRecoveryLease({
    db, tenantId, bookingOperationId, ownerToken, leaseSeconds,
  });
}

async function releasePreparedReservationRecovery({
  db, tenantId, bookingOperationId, ownerToken,
} = {}) {
  return releaseReservationRecoveryLease({
    db, tenantId, bookingOperationId, ownerToken,
  });
}

module.exports = {
  preparePersistedReservationRecovery,
  beginPreparedReservationSubmission,
  renewPreparedReservationRecovery,
  releasePreparedReservationRecovery,
};
