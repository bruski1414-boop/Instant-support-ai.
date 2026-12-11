"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  claimReservationRecoveryLease,
  renewReservationRecoveryLease,
  releaseReservationRecoveryLease,
} = require("./reservation-recovery-lease");

const tenantId = "11111111-1111-4111-8111-111111111111";
const bookingOperationId = "22222222-2222-4222-8222-222222222222";

function harness({ claimRows = [{ lease_expires_at: "2026-12-11T12:01:00.000Z", claim_count: 1 }], releaseRows = [{ booking_operation_id: bookingOperationId }], fail = false } = {}) {
  const calls = [];
  const db = { async connect() {
    return {
      async query(sql, params) {
        calls.push({ sql, params });
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
        if (sql.startsWith("SELECT set_config")) return { rowCount: 1, rows: [] };
        if (sql.includes("INSERT INTO booking_recovery_leases")) {
          if (fail) throw new Error("lease database unavailable");
          return { rowCount: claimRows.length, rows: claimRows };
        }
        if (sql.includes("UPDATE booking_recovery_leases")) {
          if (fail) throw new Error("lease database unavailable");
          if (sql.includes("now() + ($4::integer * interval")) {
            return { rowCount: releaseRows.length, rows: [{ lease_expires_at: "2026-12-11T12:02:00.000Z", claim_count: 2 }] };
          }
          return { rowCount: releaseRows.length, rows: releaseRows };
        }
        throw new Error("unexpected query");
      },
      release() { calls.push({ released: true }); },
    };
  } };
  return { db, calls };
}

test("claims one lease with a random token while persisting only its hash", async () => {
  const h = harness();
  const result = await claimReservationRecoveryLease({ db: h.db, tenantId, bookingOperationId });
  assert.equal(result.claimed, true);
  assert.equal(typeof result.ownerToken, "string");
  assert.ok(result.ownerToken.length >= 32);
  const claim = h.calls.find(x => x.sql?.includes("INSERT INTO booking_recovery_leases"));
  assert.ok(claim.sql.includes("ON CONFLICT (tenant_id, booking_operation_id) DO UPDATE"));
  assert.ok(claim.sql.includes("lease_expires_at <= now()"));
  assert.ok(claim.sql.includes("FOR UPDATE") === false);
  assert.equal(claim.params[0], tenantId);
  assert.equal(claim.params[1], bookingOperationId);
  assert.ok(Buffer.isBuffer(claim.params[2]));
  assert.deepEqual(claim.params[2], crypto.createHash("sha256").update(result.ownerToken).digest());
  assert.equal(claim.params[3], 60);
});

test("claim fails closed when the booking is ineligible, unpaid, or already leased", async () => {
  const h = harness({ claimRows: [] });
  const result = await claimReservationRecoveryLease({ db: h.db, tenantId, bookingOperationId });
  assert.deepEqual(result, { claimed: false, code: "lease_unavailable" });
  const sql = h.calls.find(x => x.sql?.includes("INSERT INTO booking_recovery_leases")).sql;
  assert.ok(sql.includes("b.state IN"));
  assert.ok(sql.includes("s.status = 'succeeded'"));
  assert.ok(sql.includes("s.provider_payment_ref = b.payment_reference"));
});

test("rejects invalid identifiers and unsafe lease durations without connecting", async () => {
  let connects = 0;
  const db = { async connect() { connects++; } };
  for (const args of [
    { tenantId: "bad", bookingOperationId },
    { tenantId, bookingOperationId, leaseSeconds: 9 },
    { tenantId, bookingOperationId, leaseSeconds: 301 },
    { tenantId, bookingOperationId, leaseSeconds: 1.5 },
  ]) {
    const result = await claimReservationRecoveryLease({ db, ...args });
    assert.equal(result.claimed, false);
    assert.equal(result.code, "invalid_lease_request");
  }
  assert.equal(connects, 0);
});

test("release hashes the owner token and updates only the matching unexpired lease", async () => {
  const h = harness();
  const token = "a".repeat(48);
  const released = await releaseReservationRecoveryLease({ db: h.db, tenantId, bookingOperationId, ownerToken: token });
  assert.equal(released, true);
  const update = h.calls.find(x => x.sql?.includes("UPDATE booking_recovery_leases"));
  assert.deepEqual(update.params[2], crypto.createHash("sha256").update(token).digest());
  assert.ok(update.sql.includes("owner_token_hash = $3"));
  assert.ok(update.sql.includes("lease_expires_at > now()"));
});

test("stale or wrong lease owner cannot release another worker's lease", async () => {
  const h = harness({ releaseRows: [] });
  const released = await releaseReservationRecoveryLease({
    db: h.db, tenantId, bookingOperationId, ownerToken: "b".repeat(48),
  });
  assert.equal(released, false);
});

test("database failures roll back and propagate", async () => {
  const h = harness({ fail: true });
  await assert.rejects(
    claimReservationRecoveryLease({ db: h.db, tenantId, bookingOperationId }),
    /lease database unavailable/,
  );
  assert.ok(h.calls.some(x => x.sql === "ROLLBACK"));
});

test("renews only a live lease owned by the supplied token", async () => {
  const h = harness();
  const token = "c".repeat(48);
  const result = await renewReservationRecoveryLease({
    db: h.db, tenantId, bookingOperationId, ownerToken: token, leaseSeconds: 90,
  });
  assert.equal(result.renewed, true);
  assert.equal(result.claimCount, 2);
  const update = h.calls.find(x => x.sql?.includes("UPDATE booking_recovery_leases"));
  assert.deepEqual(update.params[2], crypto.createHash("sha256").update(token).digest());
  assert.equal(update.params[3], 90);
  assert.ok(update.sql.includes("lease_expires_at > now()"));
});

test("expired, replaced, or invalid lease cannot be renewed", async () => {
  const h = harness({ releaseRows: [] });
  const result = await renewReservationRecoveryLease({
    db: h.db, tenantId, bookingOperationId, ownerToken: "d".repeat(48),
  });
  assert.deepEqual(result, { renewed: false, code: "lease_lost" });
  const invalid = await renewReservationRecoveryLease({
    db: h.db, tenantId, bookingOperationId, ownerToken: "short", leaseSeconds: 500,
  });
  assert.deepEqual(invalid, { renewed: false, code: "invalid_lease_renewal" });
});

test("invalid release credentials fail without connecting", async () => {
  let connects = 0;
  const db = { async connect() { connects++; } };
  assert.equal(await releaseReservationRecoveryLease({ db, tenantId, bookingOperationId, ownerToken: "short" }), false);
  assert.equal(connects, 0);
});
