"use strict";

const crypto = require("node:crypto");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_LEASE_SECONDS = 10;
const MAX_LEASE_SECONDS = 300;

function validInput({ db, tenantId, bookingOperationId, leaseSeconds }) {
  return Boolean(
    db && typeof db.connect === "function" &&
    UUID.test(tenantId || "") &&
    UUID.test(bookingOperationId || "") &&
    Number.isInteger(leaseSeconds) &&
    leaseSeconds >= MIN_LEASE_SECONDS &&
    leaseSeconds <= MAX_LEASE_SECONDS
  );
}

/**
 * Atomically claims recovery work for one paid booking.
 * The database upsert is the concurrency boundary: only an absent or expired
 * lease can be acquired. The raw random token is returned once; only its hash
 * is persisted. This function never calls a PMS or changes booking state.
 */
async function claimReservationRecoveryLease({
  db, tenantId, bookingOperationId, leaseSeconds = 60,
} = {}) {
  if (!validInput({ db, tenantId, bookingOperationId, leaseSeconds })) {
    return { claimed: false, code: "invalid_lease_request" };
  }

  const ownerToken = crypto.randomBytes(32).toString("base64url");
  const ownerTokenHash = crypto.createHash("sha256").update(ownerToken).digest();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await client.query(`
      INSERT INTO booking_recovery_leases (
        tenant_id, booking_operation_id, owner_token_hash, lease_expires_at
      )
      SELECT b.tenant_id, b.id, $3,
        now() + ($4::integer * interval '1 second')
      FROM booking_operations b
      WHERE b.tenant_id = $1 AND b.id = $2
        AND b.state IN (
          'payment_verified', 'reservation_confirm_pending',
          'confirmation_unknown', 'reconciliation_required'
        )
        AND EXISTS (
          SELECT 1
          FROM booking_payment_sessions s
          WHERE s.tenant_id = b.tenant_id
            AND s.booking_operation_id = b.id
            AND s.status = 'succeeded'
            AND s.provider_payment_ref IS NOT NULL
            AND s.provider_payment_ref = b.payment_reference
            AND s.paid_at IS NOT NULL
            AND s.paid_at >= s.created_at
            AND s.paid_at <= s.expires_at
            AND s.currency = b.currency
            AND s.amount_minor = round(b.deposit_amount * 100)::bigint
        )
      ON CONFLICT (tenant_id, booking_operation_id) DO UPDATE
        SET owner_token_hash = EXCLUDED.owner_token_hash,
            lease_expires_at = EXCLUDED.lease_expires_at,
            claim_count = booking_recovery_leases.claim_count + 1,
            updated_at = now()
        WHERE booking_recovery_leases.lease_expires_at <= now()
      RETURNING lease_expires_at, claim_count
    `, [tenantId, bookingOperationId, ownerTokenHash, leaseSeconds]);

    if (result.rowCount !== 1) {
      await client.query("COMMIT");
      return { claimed: false, code: "lease_unavailable" };
    }

    await client.query("COMMIT");
    return {
      claimed: true,
      ownerToken,
      leaseExpiresAt: result.rows[0].lease_expires_at,
      claimCount: result.rows[0].claim_count,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Releases only the caller's still-current lease. A stale worker cannot
 * release a lease that has expired and been acquired by another worker.
 */
async function releaseReservationRecoveryLease({
  db, tenantId, bookingOperationId, ownerToken,
} = {}) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(tenantId || "") || !UUID.test(bookingOperationId || "") ||
      typeof ownerToken !== "string" || ownerToken.length < 32 || ownerToken.length > 128) {
    return false;
  }

  const ownerTokenHash = crypto.createHash("sha256").update(ownerToken).digest();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await client.query(`
      UPDATE booking_recovery_leases
      SET lease_expires_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND booking_operation_id = $2
        AND owner_token_hash = $3
        AND lease_expires_at > now()
      RETURNING booking_operation_id
    `, [tenantId, bookingOperationId, ownerTokenHash]);
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}


/**
 * Extends a still-active lease owned by this worker. Expired leases cannot
 * be revived: another worker may already have acquired them.
 */
async function renewReservationRecoveryLease({
  db, tenantId, bookingOperationId, ownerToken, leaseSeconds = 60,
} = {}) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(tenantId || "") || !UUID.test(bookingOperationId || "") ||
      typeof ownerToken !== "string" || ownerToken.length < 32 || ownerToken.length > 128 ||
      !Number.isInteger(leaseSeconds) || leaseSeconds < MIN_LEASE_SECONDS ||
      leaseSeconds > MAX_LEASE_SECONDS) {
    return { renewed: false, code: "invalid_lease_renewal" };
  }

  const ownerTokenHash = crypto.createHash("sha256").update(ownerToken).digest();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await client.query(`
      UPDATE booking_recovery_leases
      SET lease_expires_at = now() + ($4::integer * interval '1 second'),
          updated_at = now()
      WHERE tenant_id = $1 AND booking_operation_id = $2
        AND owner_token_hash = $3
        AND lease_expires_at > now()
      RETURNING lease_expires_at, claim_count
    `, [tenantId, bookingOperationId, ownerTokenHash, leaseSeconds]);
    await client.query("COMMIT");
    if (result.rowCount !== 1) return { renewed: false, code: "lease_lost" };
    return {
      renewed: true,
      leaseExpiresAt: result.rows[0].lease_expires_at,
      claimCount: result.rows[0].claim_count,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  claimReservationRecoveryLease,
  renewReservationRecoveryLease,
  releaseReservationRecoveryLease,
};
