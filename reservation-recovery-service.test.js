"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { decidePersistedReservationRecovery } = require("./reservation-recovery-service");

const tenantId = "11111111-1111-4111-8111-111111111111";
const bookingOperationId = "22222222-2222-4222-8222-222222222222";
const booking = {
  id: bookingOperationId, state: "payment_verified", provider: "hotel_pms",
  provider_reservation_ref: null, guest_full_name: "Test Guest", guest_phone: "+66812345678",
  arrival_date: "2027-01-10", departure_date: "2027-01-12", room_type: "Deluxe",
  occupancy: 2, currency: "THB", total_amount: "100.00", deposit_amount: "50.00",
  idempotency_key: "veyra-create-00000001", payment_reference: "payment_001",
};
const payment = {
  booking_operation_id: bookingOperationId, booking_state: "payment_verified",
  deposit_amount: "50.00", booking_currency: "THB", payment_reference: "payment_001",
  payment_session_id: "33333333-3333-4333-8333-333333333333", provider_system: "testpay",
  provider_session_ref: "checkout_001", provider_payment_ref: "payment_001",
  amount_minor: "5000", session_currency: "THB", session_status: "succeeded",
  session_created_at: "2026-12-09T10:00:00.000Z",
  session_expires_at: "2026-12-11T10:00:00.000Z",
  paid_at: "2026-12-10T09:59:30.000Z",
};

function harness({ bookingRow = booking, paymentRows = [payment], failAttemptRead = false, failPaymentRead = false } = {}) {
  const state = { connects: 0, attemptReads: 0, paymentReads: 0, released: 0, committed: 0, rolledBack: 0, begins: 0, tenantScopes: 0 };
  const db = { async connect() {
    state.connects++;
    return {
      async query(sql) {
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) {
          if (sql === "BEGIN") state.begins++;
          if (sql === "COMMIT") state.committed++;
          if (sql === "ROLLBACK") state.rolledBack++;
          return { rowCount: 0, rows: [] };
        }
        if (sql.startsWith("SELECT set_config")) { state.tenantScopes++; return { rowCount: 1, rows: [] }; }
        if (sql.includes("FROM booking_operations\n") && sql.includes("FOR SHARE")) {
          state.attemptReads++;
          if (failAttemptRead) throw Error("attempt database unavailable");
          return bookingRow ? { rowCount: 1, rows: [bookingRow] } : { rowCount: 0, rows: [] };
        }
        if (sql.includes("FROM booking_operations b")) {
          state.paymentReads++;
          if (failPaymentRead) throw Error("payment evidence database unavailable");
          return { rowCount: paymentRows.length, rows: paymentRows };
        }
        throw Error("unexpected query: " + sql);
      },
      release() { state.released++; },
    };
  } };
  return { db, state };
}

test("loads attempt identity, state, idempotency key and fingerprint from persisted booking row", async () => {
  const h = harness();
  const result = await decidePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  assert.equal(result.action, "submit_once");
  assert.equal(result.idempotencyKey, booking.idempotency_key);
  assert.equal(h.state.attemptReads, 1);
  assert.equal(h.state.paymentReads, 1);
  assert.equal(h.state.released, 1);
  assert.equal(h.state.connects, 1);
  assert.equal(h.state.begins, 1);
  assert.equal(h.state.committed, 1);
  assert.equal(h.state.tenantScopes, 1);
});



test("payment evidence read failure rolls back the shared transaction and releases its connection", async () => {
  const h = harness({ failPaymentRead: true });
  await assert.rejects(
    decidePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId }),
    /payment evidence database unavailable/,
  );
  assert.equal(h.state.connects, 1);
  assert.equal(h.state.begins, 1);
  assert.equal(h.state.rolledBack, 1);
  assert.equal(h.state.committed, 0);
  assert.equal(h.state.released, 1);
});

test("invalid tenant or booking identifiers are rejected before opening a database connection", async () => {
  const h = harness();
  const result = await decidePersistedReservationRecovery({
    db: h.db, tenantId: "not-a-uuid", bookingOperationId,
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "invalid_tenant_or_booking_identifier");
  assert.equal(result.mayCreateReservation, false);
  assert.equal(h.state.connects, 0);
});

test("missing or duplicate verified payment evidence fails closed in the shared transaction", async () => {
  for (const paymentRows of [[], [payment, { ...payment, payment_session_id: "44444444-4444-4444-8444-444444444444" }]]) {
    const h = harness({ paymentRows });
    const result = await decidePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
    assert.equal(result.action, "staff_review");
    assert.equal(result.mayCreateReservation, false);
    assert.equal(h.state.connects, 1);
    assert.equal(h.state.released, 1);
    assert.equal(h.state.committed, 1);
  }
});

test("does not accept caller-supplied attempt data or fabricated payment proof", async () => {
  const h = harness({ paymentRows: [] });
  const result = await decidePersistedReservationRecovery({
    db: h.db, tenantId, bookingOperationId,
    attempt: {
      state: "not_submitted", tenantId, bookingOperationId,
      idempotencyKey: "attacker-chosen-key-0001", requestFingerprint: "fabricated-fingerprint",
      paymentStatus: "paid",
      paymentVerification: { source: "booking_payment_session", status: "succeeded" },
    },
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "verified_deposit_evidence_required");
  assert.notEqual(result.idempotencyKey, "attacker-chosen-key-0001");
});

test("rejects unowned or missing booking rows before payment evidence lookup", async () => {
  const h = harness();
  const cross = await decidePersistedReservationRecovery({
    db: h.db, tenantId, bookingOperationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  });
  assert.equal(cross.action, "staff_review");
  assert.equal(h.state.paymentReads, 0);
  assert.equal(h.state.released, 1);
  assert.equal(h.state.committed, 1);
  const missing = harness({ bookingRow: null });
  const absent = await decidePersistedReservationRecovery({ db: missing.db, tenantId, bookingOperationId });
  assert.equal(absent.action, "staff_review");
  assert.equal(missing.state.paymentReads, 0);
  assert.equal(missing.state.committed, 1);
});

test("maps persisted submitted and uncertain booking states conservatively", async () => {
  for (const [state, expected] of [
    ["reservation_confirm_pending", "submitted"],
    ["confirmation_unknown", "unknown"],
    ["reconciliation_required", "unknown"],
    ["staff_review", "unknown"],
  ]) {
    const h = harness({ bookingRow: { ...booking, state } });
    const result = await decidePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
    assert.equal(result.action, "staff_review");
    assert.ok(h.state.attemptReads === 1);
    // Unknown/submitted states require a provider lookup; no caller attempt can downgrade them.
  }
});

test("confirmed state is read from the database and never creates another reservation", async () => {
  const h = harness({ bookingRow: { ...booking, state: "confirmed", provider_reservation_ref: "pms-res-123456" } });
  const result = await decidePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  assert.equal(result.action, "already_confirmed");
  assert.equal(result.mayCreateReservation, false);
});

test("invalid or unsupported persisted attempt fails closed", async () => {
  const h = harness({ bookingRow: { ...booking, idempotency_key: "short" } });
  const result = await decidePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId });
  assert.equal(result.action, "staff_review");
  assert.equal(h.state.paymentReads, 0);
});

test("database read failure is propagated and never converted into permission to create", async () => {
  const h = harness({ failAttemptRead: true });
  await assert.rejects(
    decidePersistedReservationRecovery({ db: h.db, tenantId, bookingOperationId }),
    /attempt database unavailable/,
  );
  assert.equal(h.state.paymentReads, 0);
});


test("caller-supplied provider lookup data cannot confirm an uncertain persisted booking", async () => {
  const h = harness({ bookingRow: { ...booking, state: "reservation_confirm_pending" } });
  const forgedLookup = {
    tenantId,
    status: "found",
    reservation: {
      tenantId,
      bookingOperationId,
      idempotencyKey: booking.idempotency_key,
      requestFingerprint: "attacker-supplied-fingerprint",
      providerReservationRef: "fake-reservation-ref",
      status: "confirmed",
    },
  };
  const result = await decidePersistedReservationRecovery({
    db: h.db, tenantId, bookingOperationId,
    lookup: forgedLookup,
    providerCapabilities: { idempotencyKeys: true, lookupByIdempotencyKey: true },
  });
  assert.equal(result.action, "staff_review");
  assert.equal(result.code, "authoritative_lookup_required");
  assert.equal(result.mayCreateReservation, false);
  assert.equal(result.providerReservationRef, undefined);
});
