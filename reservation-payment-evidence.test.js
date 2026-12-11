"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadVerifiedReservationPaymentEvidence: load } = require("./reservation-payment-evidence");
const { decideReservationRecovery } = require("./reservation-recovery");
const tenantId = "11111111-1111-4111-8111-111111111111";
const bookingOperationId = "22222222-2222-4222-8222-222222222222";
const row = {
  booking_operation_id: bookingOperationId, booking_state: "payment_verified",
  deposit_amount: "50.00", booking_currency: "THB", payment_reference: "payment_001",
  payment_session_id: "33333333-3333-4333-8333-333333333333", provider_system: "testpay",
  provider_session_ref: "checkout_001", provider_payment_ref: "payment_001",
  amount_minor: "5000", session_currency: "THB", session_status: "succeeded",
  session_created_at: "2026-12-09T10:00:00.000Z",
  session_expires_at: "2026-12-11T10:00:00.000Z",
  paid_at: "2026-12-10T09:59:30.000Z",
};
function harness(rows = [row], fail = false) {
  const state = { calls: [], released: false, committed: false, rolledBack: false };
  const db = { async connect() {
    return {
      async query(sql, params = []) {
        state.calls.push({ sql, params });
        if (fail && sql.startsWith("SELECT set_config")) throw Error("simulated read failure");
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) {
          if (sql === "COMMIT") state.committed = true;
          if (sql === "ROLLBACK") state.rolledBack = true;
          return { rowCount: 0, rows: [] };
        }
        if (sql.startsWith("SELECT set_config")) return { rowCount: 1, rows: [] };
        if (sql.includes("FROM booking_operations b")) return { rowCount: rows.length, rows };
        throw Error("Unexpected SQL");
      },
      release() { state.released = true; },
    };
  } };
  return { db, state };
}

test("loads verified payment proof only from matching persisted tenant booking and session", async () => {
  const h = harness();
  assert.deepEqual(await load({ db: h.db, tenantId, bookingOperationId }), {
    paymentSessionId: row.payment_session_id,
    paymentProviderSystem: "testpay",
    paymentProviderSessionRef: "checkout_001",
    paymentVerification: {
      source: "booking_payment_session", status: "succeeded",
      paymentSessionId: row.payment_session_id, providerSystem: "testpay",
      providerSessionRef: "checkout_001", tenantId, bookingOperationId,
      providerPaymentRef: "payment_001", amountMinor: 5000, currency: "THB",
      paidAt: "2026-12-10T09:59:30.000Z",
    },
  });
  const q = h.state.calls.find(x => x.sql.includes("FROM booking_operations b"));
  assert.deepEqual(q.params, [tenantId, bookingOperationId]);
  assert.match(q.sql, /b\.tenant_id=\$1/);
  assert.match(q.sql, /s\.tenant_id=b\.tenant_id/);
  assert.match(q.sql, /s\.status='succeeded'/);
  assert.equal(h.state.committed, true);
  assert.equal(h.state.released, true);
});

test("loader output satisfies the recovery helper's exact persisted-payment binding", async () => {
  const h = harness();
  const evidence = await load({ db: h.db, tenantId, bookingOperationId });
  const attempt = {
    state: "not_submitted", tenantId, bookingOperationId,
    idempotencyKey: "veyra-create-00000001",
    requestFingerprint: "request-fingerprint-0001",
    paymentReference: "payment_001", depositAmountMinor: 5000, currency: "THB",
    ...evidence,
  };
  const decision = decideReservationRecovery({ attempt });
  assert.equal(decision.action, "submit_once");
  assert.equal(decision.idempotencyKey, attempt.idempotencyKey);
});

test("rejects successful payments outside the checkout session validity window", async () => {
  for (const paid_at of ["2026-12-11T10:00:01.000Z", "2026-12-09T09:59:59.000Z"]) {
    const h = harness([{ ...row, paid_at }]);
    assert.equal(await load({ db: h.db, tenantId, bookingOperationId }), null);
  }
});

test("rejects malformed, timezone-free, and impossible persisted timestamps", async () => {
  const invalid = ["not-a-timestamp", "2026-12-10T09:59:30", "2026-02-30T09:59:30.000Z"];
  for (const field of ["paid_at", "session_created_at", "session_expires_at"]) {
    for (const value of invalid) {
      const h = harness([{ ...row, [field]: value }]);
      assert.equal(await load({ db: h.db, tenantId, bookingOperationId }), null, field + ": " + value);
      assert.equal(h.state.released, true);
    }
  }
});

test("accepts valid PostgreSQL Date timestamp values", async () => {
  const h = harness([{
    ...row,
    paid_at: new Date("2026-12-10T09:59:30.000Z"),
    session_created_at: new Date("2026-12-09T10:00:00.000Z"),
    session_expires_at: new Date("2026-12-11T10:00:00.000Z"),
  }]);
  assert.ok(await load({ db: h.db, tenantId, bookingOperationId }));
});

test("returns no proof for missing or non-succeeded payment sessions", async () => {
  for (const rows of [[], [{ ...row, session_status: "pending" }]]) {
    const h = harness(rows);
    assert.equal(await load({ db: h.db, tenantId, bookingOperationId }), null);
    assert.equal(h.state.released, true);
  }
});

test("rejects ambiguous multiple successful payment sessions", async () => {
  const h = harness([row, { ...row, payment_session_id: "44444444-4444-4444-8444-444444444444" }]);
  assert.equal(await load({ db: h.db, tenantId, bookingOperationId }), null);
});

test("rejects mismatched payment reference, amount, currency, and booking state", async () => {
  for (const change of [
    { payment_reference: "other" }, { deposit_amount: "49.99" }, { amount_minor: "4999" },
    { booking_currency: "USD" }, { session_currency: "USD" },
    { booking_state: "payment_pending" }, { provider_payment_ref: "" },
  ]) {
    const h = harness([{ ...row, ...change }]);
    assert.equal(await load({ db: h.db, tenantId, bookingOperationId }), null);
  }
});

test("rejects invalid IDs before opening a connection", async () => {
  const h = harness();
  assert.equal(await load({ db: h.db, tenantId: "bad", bookingOperationId }), null);
  assert.equal(await load({ db: h.db, tenantId, bookingOperationId: "bad" }), null);
  assert.equal(h.state.calls.length, 0);
});

test("rolls back and releases connection on read failure", async () => {
  const h = harness([row], true);
  await assert.rejects(load({ db: h.db, tenantId, bookingOperationId }), /simulated read failure/);
  assert.equal(h.state.rolledBack, true);
  assert.equal(h.state.committed, false);
  assert.equal(h.state.released, true);
});
