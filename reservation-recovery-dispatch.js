"use strict";

const crypto = require("node:crypto");
const { loadVerifiedReservationPaymentEvidence } = require("./reservation-payment-evidence");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Atomically records the one initial reservation-submission intent.
 *
 * The lease row is locked and ownership checked in the same transaction as
 * the booking transition. The durable transition to reservation_confirm_pending
 * happens BEFORE any provider call. After a crash, recovery must perform an
 * authoritative lookup; it must never infer that the create call did not happen.
 * This function deliberately does not call a PMS.
 */
async function beginReservationRecoverySubmission({
  db, tenantId, bookingOperationId, ownerToken,
} = {}) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(tenantId || "") || !UUID.test(bookingOperationId || "") ||
      typeof ownerToken !== "string" || ownerToken.length < 32 || ownerToken.length > 128) {
    return { started: false, code: "invalid_submission_request" };
  }

  const ownerTokenHash = crypto.createHash("sha256").update(ownerToken).digest();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

    const lease = await client.query(`
      SELECT claim_count
      FROM booking_recovery_leases
      WHERE tenant_id=$1 AND booking_operation_id=$2
        AND owner_token_hash=$3 AND lease_expires_at > now()
      FOR UPDATE
    `, [tenantId, bookingOperationId, ownerTokenHash]);
    if (lease.rowCount !== 1) {
      await client.query("COMMIT");
      return { started: false, code: "lease_lost" };
    }

    const booking = await client.query(`
      SELECT id,state,version,idempotency_key,provider
      FROM booking_operations
      WHERE tenant_id=$1 AND id=$2
      FOR UPDATE
    `, [tenantId, bookingOperationId]);
    if (booking.rowCount !== 1) {
      await client.query("COMMIT");
      return { started: false, code: "booking_not_found" };
    }

    const row = booking.rows[0];
    if (row.state !== "payment_verified") {
      await client.query("COMMIT");
      return {
        started: false,
        code: row.state === "reservation_confirm_pending" ? "submission_already_started" : "booking_not_ready",
        state: row.state,
      };
    }

    const evidence = await loadVerifiedReservationPaymentEvidence({
      db, client, tenantId, bookingOperationId,
    });
    if (!evidence) {
      await client.query("COMMIT");
      return { started: false, code: "verified_deposit_evidence_required" };
    }

    const changed = await client.query(`
      UPDATE booking_operations
      SET state='reservation_confirm_pending', version=version+1, updated_at=now()
      WHERE tenant_id=$1 AND id=$2 AND state='payment_verified' AND version=$3
      RETURNING id,state,version,idempotency_key,provider
    `, [tenantId, bookingOperationId, row.version]);
    if (changed.rowCount !== 1) {
      await client.query("COMMIT");
      return { started: false, code: "booking_state_changed" };
    }

    await client.query(`
      INSERT INTO booking_events (
        tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,reason_code
      ) VALUES ($1,$2,'system','reservation_confirmation_requested',
        'payment_verified','reservation_confirm_pending','recovery_submission_intent')
    `, [tenantId, bookingOperationId]);

    await client.query("COMMIT");
    return {
      started: true,
      state: "reservation_confirm_pending",
      version: changed.rows[0].version,
      idempotencyKey: changed.rows[0].idempotency_key,
      provider: changed.rows[0].provider,
      fencingToken: lease.rows[0].claim_count,
      paymentSessionId: evidence.paymentSessionId,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { beginReservationRecoverySubmission };
