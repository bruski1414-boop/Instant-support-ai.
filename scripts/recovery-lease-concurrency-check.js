"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const {
  claimReservationRecoveryLease,
  renewReservationRecoveryLease,
  releaseReservationRecoveryLease,
} = require("../reservation-recovery-lease");

const pool = new Pool({
  host: process.env.PGHOST || "127.0.0.1",
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || "postgres",
  password: process.env.PGPASSWORD || "postgres",
  database: process.env.PGDATABASE || "postgres",
  max: 8,
});

async function main() {
  const tenantId = crypto.randomUUID();
  const bookingOperationId = crypto.randomUUID();
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 20);

  try {
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1, $2)", [
      tenantId, "Recovery lease concurrency test " + suffix,
    ]);

    await pool.query(`
      INSERT INTO booking_operations (
        tenant_id, id, state, provider, guest_full_name, guest_phone,
        arrival_date, departure_date, room_type, occupancy, currency,
        total_amount, deposit_amount, idempotency_key
      ) VALUES (
        $1, $2, 'availability_checked', 'synthetic-pms', 'Test Guest',
        '+66812345678', DATE '2027-01-10', DATE '2027-01-12',
        'Deluxe', 2, 'THB', 1000.00, 500.00, $3
      )
    `, [tenantId, bookingOperationId, "lease-booking-" + suffix]);

    for (const [from, to] of [
      ["availability_checked", "hold_pending"],
      ["hold_pending", "held"],
      ["held", "payment_pending"],
    ]) {
      await pool.query(
        "UPDATE booking_operations SET state=$1 WHERE tenant_id=$2 AND id=$3 AND state=$4",
        [to, tenantId, bookingOperationId, from],
      );
    }

    await pool.query(`
      INSERT INTO booking_payment_sessions (
        tenant_id, booking_operation_id, provider_system, provider_session_ref,
        idempotency_key, amount_minor, currency, status, expires_at
      ) VALUES ($1,$2,'synthetic-payments',$3,$4,50000,'THB','pending',now()+interval '10 minutes')
    `, [tenantId, bookingOperationId, "checkout-" + suffix, "lease-payment-" + suffix]);

    const paymentRef = "payment-" + suffix;
    await pool.query(`
      UPDATE booking_payment_sessions
      SET status='succeeded', provider_payment_ref=$1, paid_at=now()
      WHERE tenant_id=$2 AND booking_operation_id=$3
    `, [paymentRef, tenantId, bookingOperationId]);
    await pool.query(`
      UPDATE booking_operations
      SET state='payment_verified', payment_reference=$1, version=version+1
      WHERE tenant_id=$2 AND id=$3 AND state='payment_pending'
    `, [paymentRef, tenantId, bookingOperationId]);

    const claims = await Promise.all([
      claimReservationRecoveryLease({ db: pool, tenantId, bookingOperationId, leaseSeconds: 30 }),
      claimReservationRecoveryLease({ db: pool, tenantId, bookingOperationId, leaseSeconds: 30 }),
    ]);
    assert.equal(claims.filter(x => x.claimed).length, 1,
      "exactly one concurrent worker must acquire the booking lease");
    assert.equal(claims.filter(x => !x.claimed && x.code === "lease_unavailable").length, 1,
      "the competing worker must fail closed");

    const firstOwner = claims.find(x => x.claimed);
    const renewed = await renewReservationRecoveryLease({
      db: pool, tenantId, bookingOperationId, ownerToken: firstOwner.ownerToken, leaseSeconds: 45,
    });
    assert.equal(renewed.renewed, true, "current lease owner should be able to renew");

    await pool.query(
      "UPDATE booking_recovery_leases SET lease_expires_at=now()+interval '1 second' WHERE tenant_id=$1 AND booking_operation_id=$2",
      [tenantId, bookingOperationId],
    );
    await new Promise(resolve => setTimeout(resolve, 1100));
    const secondOwner = await claimReservationRecoveryLease({
      db: pool, tenantId, bookingOperationId, leaseSeconds: 30,
    });
    assert.equal(secondOwner.claimed, true, "an expired lease should be reclaimable");
    assert.equal(secondOwner.claimCount, 2, "reclaim should increment the fencing generation");

    const staleRelease = await releaseReservationRecoveryLease({
      db: pool, tenantId, bookingOperationId, ownerToken: firstOwner.ownerToken,
    });
    assert.equal(staleRelease, false, "a stale owner must not release the replacement lease");

    const currentRelease = await releaseReservationRecoveryLease({
      db: pool, tenantId, bookingOperationId, ownerToken: secondOwner.ownerToken,
    });
    assert.equal(currentRelease, true, "current owner should be able to release its lease");

    console.log("Reservation recovery lease PostgreSQL concurrency checks passed.");
  } finally {
    // The payment-session ledger intentionally forbids deletion, including cascades.
    // This database is disposable CI state, so retain these synthetic fixture rows.
    await pool.end();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
