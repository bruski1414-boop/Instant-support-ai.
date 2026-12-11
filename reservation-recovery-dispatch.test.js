"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { beginReservationRecoverySubmission } = require("./reservation-recovery-dispatch");

const tenantId = "11111111-1111-4111-8111-111111111111";
const bookingOperationId = "22222222-2222-4222-8222-222222222222";
const ownerToken = "test-owner-token-that-is-long-enough-for-validation-123";
const paymentRow = {
  booking_operation_id: bookingOperationId,
  booking_state: "payment_verified",
  deposit_amount: "50.00",
  booking_currency: "THB",
  payment_reference: "pay_123",
  payment_session_id: "33333333-3333-4333-8333-333333333333",
  provider_system: "testpay",
  provider_session_ref: "checkout_123",
  provider_payment_ref: "pay_123",
  amount_minor: "5000",
  session_currency: "THB",
  session_status: "succeeded",
  session_created_at: new Date("2026-12-09T10:00:00.000Z"),
  session_expires_at: new Date("2026-12-12T10:00:00.000Z"),
  paid_at: new Date("2026-12-10T09:00:00.000Z"),
};

function harness({ leaseOwned = true, bookingState = "payment_verified", paymentRows = [paymentRow] } = {}) {
  const state = { queries: [], connects: 0, released: 0, commits: 0, rollbacks: 0, bookingReads: 0, paymentReads: 0, updates: 0, events: 0 };
  const db = { async connect() {
    state.connects++;
    return {
      async query(sql, params = []) {
        state.queries.push(sql);
        if (sql === "BEGIN") return { rowCount: 0, rows: [] };
        if (sql === "COMMIT") { state.commits++; return { rowCount: 0, rows: [] }; }
        if (sql === "ROLLBACK") { state.rollbacks++; return { rowCount: 0, rows: [] }; }
        if (sql.startsWith("SELECT set_config")) return { rowCount: 1, rows: [] };
        if (sql.includes("FROM booking_recovery_leases")) {
          assert.deepEqual(params[2], crypto.createHash("sha256").update(ownerToken).digest());
          return leaseOwned ? { rowCount: 1, rows: [{ claim_count: 3 }] } : { rowCount: 0, rows: [] };
        }
        if (sql.includes("FROM booking_operations") && sql.includes("FOR UPDATE")) {
          state.bookingReads++;
          return { rowCount: 1, rows: [{ id: bookingOperationId, state: bookingState, version: 7, idempotency_key: "veyra-create-00000001", provider: "hotel_pms" }] };
        }
        if (sql.includes("FROM booking_operations b") && sql.includes("JOIN booking_payment_sessions")) {
          state.paymentReads++;
          return { rowCount: paymentRows.length, rows: paymentRows };
        }
        if (sql.includes("UPDATE booking_operations")) {
          state.updates++;
          assert.equal(params[2], 7);
          return { rowCount: 1, rows: [{ id: bookingOperationId, state: "reservation_confirm_pending", version: 8, idempotency_key: "veyra-create-00000001", provider: "hotel_pms" }] };
        }
        if (sql.includes("INSERT INTO booking_events")) {
          state.events++;
          assert.match(sql, /reservation_confirmation_requested/);
          return { rowCount: 1, rows: [] };
        }
        throw new Error("unexpected query: " + sql);
      },
      release() { state.released++; },
    };
  } };
  return { db, state };
}

test("current lease owner atomically records one initial submission intent before provider work", async () => {
  const h = harness();
  const result = await beginReservationRecoverySubmission({ db: h.db, tenantId, bookingOperationId, ownerToken });
  assert.equal(result.started, true);
  assert.equal(result.state, "reservation_confirm_pending");
  assert.equal(result.version, 8);
  assert.equal(result.idempotencyKey, "veyra-create-00000001");
  assert.equal(result.fencingToken, 3);
  assert.equal(result.paymentSessionId, paymentRow.payment_session_id);
  assert.equal(h.state.bookingReads, 1);
  assert.equal(h.state.paymentReads, 1);
  assert.equal(h.state.updates, 1);
  assert.equal(h.state.events, 1);
  assert.equal(h.state.commits, 1);
  assert.equal(h.state.released, 1);
  assert.ok(h.state.queries.indexOf("COMMIT") < h.state.queries.length);
});

test("stale lease owner cannot start a reservation submission", async () => {
  const h = harness({ leaseOwned: false });
  const result = await beginReservationRecoverySubmission({ db: h.db, tenantId, bookingOperationId, ownerToken });
  assert.equal(result.started, false);
  assert.equal(result.code, "lease_lost");
  assert.equal(h.state.bookingReads, 0);
  assert.equal(h.state.updates, 0);
  assert.equal(h.state.commits, 1);
});

test("an already-pending booking cannot create a second submission intent", async () => {
  const h = harness({ bookingState: "reservation_confirm_pending" });
  const result = await beginReservationRecoverySubmission({ db: h.db, tenantId, bookingOperationId, ownerToken });
  assert.equal(result.started, false);
  assert.equal(result.code, "submission_already_started");
  assert.equal(h.state.paymentReads, 0);
  assert.equal(h.state.updates, 0);
  assert.equal(h.state.events, 0);
});

test("missing payment evidence cannot transition a booking into submission-pending", async () => {
  const h = harness({ paymentRows: [] });
  const result = await beginReservationRecoverySubmission({ db: h.db, tenantId, bookingOperationId, ownerToken });
  assert.equal(result.started, false);
  assert.equal(result.code, "verified_deposit_evidence_required");
  assert.equal(h.state.updates, 0);
  assert.equal(h.state.events, 0);
});
