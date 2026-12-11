"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  preparePersistedReservationRecovery,
  renewPreparedReservationRecovery,
  releasePreparedReservationRecovery,
  beginPreparedReservationSubmission,
} = require("./reservation-recovery-worker");

const tenantId = "11111111-1111-4111-8111-111111111111";
const bookingOperationId = "22222222-2222-4222-8222-222222222222";
const booking = {
  id: bookingOperationId, state: "payment_verified", provider: "hotel_pms",
  provider_reservation_ref: null, guest_full_name: "Test Guest", guest_phone: "+66812345678",
  arrival_date: "2027-01-10", departure_date: "2027-01-12", room_type: "Deluxe",
  occupancy: 2, currency: "THB", total_amount: "100.00", deposit_amount: "50.00",
  idempotency_key: "veyra-create-00000001", payment_reference: "payment_001",
};
const paidSession = {
  booking_operation_id: bookingOperationId, booking_state: "payment_verified",
  deposit_amount: "50.00", booking_currency: "THB", payment_reference: "payment_001",
  payment_session_id: "33333333-3333-4333-8333-333333333333", provider_system: "testpay",
  provider_session_ref: "checkout_001", provider_payment_ref: "payment_001",
  amount_minor: "5000", session_currency: "THB", session_status: "succeeded",
  session_created_at: new Date("2026-12-09T10:00:00.000Z"),
  session_expires_at: new Date("2026-12-11T10:00:00.000Z"),
  paid_at: new Date("2026-12-10T09:59:30.000Z"),
};

function harness({ leaseClaim = true, leaseRenew = true, failAttempt = false } = {}) {
  const state = { claimCalls: 0, attemptReads: 0, paymentReads: 0, renewals: 0, releases: 0, commits: 0, rollbacks: 0, ownerHash: null };
  const db = { async connect() {
    return {
      async query(sql, params = []) {
        if (sql === "BEGIN") return { rowCount: 0, rows: [] };
        if (sql === "COMMIT") { state.commits++; return { rowCount: 0, rows: [] }; }
        if (sql === "ROLLBACK") { state.rollbacks++; return { rowCount: 0, rows: [] }; }
        if (sql.startsWith("SELECT set_config")) return { rowCount: 1, rows: [] };
        if (sql.includes("INSERT INTO booking_recovery_leases")) {
          state.claimCalls++;
          state.ownerHash = params[2];
          return leaseClaim
            ? { rowCount: 1, rows: [{ lease_expires_at: new Date(Date.now() + 60000), claim_count: 1 }] }
            : { rowCount: 0, rows: [] };
        }
        if (sql.includes("UPDATE booking_recovery_leases") && sql.includes("now() + ($4::integer * interval")) {
          state.renewals++;
          state.renewHash = params[2];
          return leaseRenew
            ? { rowCount: 1, rows: [{ lease_expires_at: new Date(Date.now() + 60000), claim_count: 1 }] }
            : { rowCount: 0, rows: [] };
        }
        if (sql.includes("UPDATE booking_recovery_leases")) {
          state.releases++;
          state.releaseHash = params[2];
          return { rowCount: 1, rows: [{ booking_operation_id: bookingOperationId }] };
        }
        if (sql.includes("FROM booking_operations b") && sql.includes("JOIN booking_payment_sessions")) {
          state.paymentReads++;
          return { rowCount: 1, rows: [paidSession] };
        }
        if (sql.includes("FROM booking_operations") && sql.includes("FOR SHARE")) {
          state.attemptReads++;
          if (failAttempt) throw new Error("booking read failed");
          return { rowCount: 1, rows: [booking] };
        }
        throw new Error("unexpected query: " + sql);
      },
      release() {},
    };
  } };
  return { db, state };
}

test("recovery decision is only prepared after a lease is acquired", async () => {
  const h = harness({ leaseClaim: false });
  const result = await preparePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  assert.equal(result.status, "not_claimed");
  assert.equal(result.decision.action, "wait_for_existing_worker");
  assert.equal(h.state.attemptReads, 0);
  assert.equal(h.state.paymentReads, 0);
});

test("acquired lease gates the persisted decision and returns an owner token", async () => {
  const h = harness();
  const result = await preparePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  assert.equal(result.status, "claimed");
  assert.equal(result.decision.action, "submit_once");
  assert.equal(result.decision.mayCreateReservation, false);
  assert.equal(result.decision.submissionIntentRequired, true);
  assert.equal(h.state.claimCalls, 1);
  assert.equal(h.state.attemptReads, 1);
  assert.equal(h.state.paymentReads, 1);
  assert.equal(h.state.renewals, 1);
  assert.equal(typeof result.ownerToken, "string");
  assert.ok(Buffer.isBuffer(h.state.ownerHash));
  assert.deepEqual(h.state.ownerHash, crypto.createHash("sha256").update(result.ownerToken).digest());
});

test("caller can release the prepared lease using its owner token", async () => {
  const h = harness();
  const result = await preparePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  const released = await releasePreparedReservationRecovery({
    db: h.db, tenantId, bookingOperationId, ownerToken: result.ownerToken,
  });
  assert.equal(released, true);
  assert.equal(h.state.releases, 1);
  assert.deepEqual(h.state.releaseHash, crypto.createHash("sha256").update(result.ownerToken).digest());
});

test("worker refuses to hand off a decision after losing its lease", async () => {
  const h = harness({ leaseRenew: false });
  const result = await preparePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  assert.equal(result.status, "lease_lost");
  assert.equal(result.decision.action, "wait_for_existing_worker");
  assert.equal(result.decision.mayCreateReservation, false);
  assert.equal(result.ownerToken, undefined);
});

test("prepared worker can renew its lease during longer work", async () => {
  const h = harness();
  const prepared = await preparePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  const renewed = await renewPreparedReservationRecovery({
    db: h.db, tenantId, bookingOperationId, ownerToken: prepared.ownerToken, leaseSeconds: 120,
  });
  assert.equal(renewed.renewed, true);
  assert.equal(h.state.renewals, 2);
  assert.deepEqual(h.state.renewHash, crypto.createHash("sha256").update(prepared.ownerToken).digest());
});

test("decision read failure releases the lease and propagates the error", async () => {
  const h = harness({ failAttempt: true });
  await assert.rejects(
    preparePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId }),
    /booking read failed/,
  );
  assert.equal(h.state.releases, 1);
  assert.equal(h.state.rollbacks, 1);
});

test("worker exposes the atomic submission-intent gate", async () => {
  assert.equal(typeof beginPreparedReservationSubmission, "function");
});


test("worker API ignores caller-supplied lookup and capability claims", async () => {
  const h = harness();
  const result = await preparePersistedReservationRecovery({
    db: h.db, tenantId, bookingOperationId,
    lookup: { tenantId, status: "not_found", authoritative: true, absenceFinal: true },
    providerCapabilities: { idempotencyKeys: true, lookupByIdempotencyKey: true },
  });
  assert.equal(result.status, "claimed");
  assert.equal(result.decision.action, "submit_once");
  assert.equal(result.decision.mayCreateReservation, false);
  assert.equal(result.decision.submissionIntentRequired, true);
});
