"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { applyVerifiedBookingPayment } = require("../booking-payment-confirmation");

const tenantId = "11111111-1111-4111-8111-111111111111";
const bookingOperationId = "22222222-2222-4222-8222-222222222222";
const now = new Date("2026-12-10T10:00:00.000Z");

function harness(overrides = {}) {
  const state = {
    booking: {
      id: bookingOperationId, state: "payment_pending",
      deposit_amount: "50.00", currency: "THB",
    },
    session: {
      id: "33333333-3333-4333-8333-333333333333",
      status: "pending", provider_payment_ref: null,
      amount_minor: "5000", currency: "THB",
      created_at: "2026-12-09T10:00:00.000Z",
      expires_at: "2026-12-11T10:00:00.000Z",
    },
    events: [],
    audits: [],
    calls: [],
    ...overrides,
  };
  const db = {
    async connect() {
      state.connectCount = (state.connectCount || 0) + 1;
      return {
        async query(sql, params = []) {
          state.calls.push({ sql, params });
          if (state.failOnSql && sql.startsWith(state.failOnSql)) throw new Error("simulated database write failure");
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rowCount: 0, rows: [] };
          if (sql.startsWith("SELECT set_config")) return { rowCount: 1, rows: [{ set_config: tenantId }] };
          if (sql.includes("FROM booking_operations")) return { rowCount: 1, rows: [state.booking] };
          if (sql.includes("FROM booking_payment_sessions")) return { rowCount: 1, rows: [state.session] };
          if (sql.includes("FROM booking_events")) {
            const found = state.events.find(x =>
              x.provider_system === params[1] && x.provider_event_ref === params[2]);
            return { rowCount: found ? 1 : 0, rows: found ? [found] : [] };
          }
          if (sql.startsWith("UPDATE booking_payment_sessions")) {
            if (state.session.status !== "pending") return { rowCount: 0, rows: [] };
            state.session.status = "succeeded";
            state.session.provider_payment_ref = params[0];
            state.session.paid_at = params[1];
            return { rowCount: 1, rows: [] };
          }
          if (sql.startsWith("UPDATE booking_operations")) {
            if (state.booking.state !== "payment_pending") return { rowCount: 0, rows: [] };
            state.booking.state = params[0];
            state.booking.payment_reference = params[1];
            state.booking.version = (state.booking.version || 1) + 1;
            return { rowCount: 1, rows: [] };
          }
          if (sql.startsWith("INSERT INTO booking_events")) {
            state.events.push({
              booking_operation_id: params[1],
              event_type: params[2],
              from_state: params[3],
              to_state: params[4],
              provider_system: params[5],
              provider_event_ref: params[6],
              reason_code: params[7],
            });
            return { rowCount: 1, rows: [] };
          }
          if (sql.startsWith("INSERT INTO audit_events")) {
            state.audits.push({ action: params[1], metadata: params[3] });
            return { rowCount: 1, rows: [] };
          }
          throw new Error("Unexpected SQL in test harness: " + sql);
        },
        release() { state.released = true; },
      };
    },
  };
  return { db, state };
}

function event(overrides = {}) {
  return {
    signatureVerified: true,
    providerSystem: "testpay",
    providerSessionRef: "checkout_001",
    providerPaymentRef: "payment_001",
    providerEventRef: "event_001",
    amountMinor: 5000,
    currency: "THB",
    status: "succeeded",
    paidAt: "2026-12-10T09:59:30.000Z",
    ...overrides,
  };
}

const rawBody = Buffer.from('{"id":"event_001","status":"succeeded"}');

test("rejects unverified evidence before opening a database connection", async () => {
  const h = harness();
  await assert.rejects(
    applyVerifiedBookingPayment({
      db: h.db, tenantId, bookingOperationId,
      verifiedEvent: event({ signatureVerified: false }), rawBody, now,
    }),
    error => error.code === "UNVERIFIED_OR_INVALID_PAYMENT_EVENT",
  );
  assert.equal(h.state.connectCount || 0, 0);
});

test("records an exact verified deposit and advances only to payment_verified", async () => {
  const h = harness();
  const result = await applyVerifiedBookingPayment({
    db: h.db, tenantId, bookingOperationId, verifiedEvent: event(), rawBody, now,
  });
  assert.deepEqual(result, {
    accepted: true, duplicate: false, state: "payment_verified",
    requiresStaffReview: false, reason: undefined,
  });
  assert.equal(h.state.session.status, "succeeded");
  assert.equal(h.state.session.provider_payment_ref, "payment_001");
  assert.equal(h.state.booking.state, "payment_verified");
  assert.equal(h.state.events[0].event_type, "payment_verified");
  assert.equal(h.state.audits[0].action, "booking.payment_verified");
  assert.ok(h.state.calls.some(x => x.sql.includes("set_config('app.tenant_id'") && x.params[0] === tenantId));
  assert.equal(h.state.released, true);
});

test("routes a verified but incorrectly valued payment to staff review without treating it as a deposit", async () => {
  const h = harness();
  const result = await applyVerifiedBookingPayment({
    db: h.db, tenantId, bookingOperationId,
    verifiedEvent: event({ amountMinor: 4999 }), rawBody, now,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.requiresStaffReview, true);
  assert.equal(result.state, "staff_review");
  assert.equal(h.state.booking.state, "staff_review");
  assert.equal(h.state.session.status, "pending");
  assert.equal(h.state.events[0].event_type, "staff_review");
});

test("records a late but verified payment and prevents automatic reservation handoff", async () => {
  const h = harness({
    session: {
      id: "33333333-3333-4333-8333-333333333333",
      status: "pending", provider_payment_ref: null,
      amount_minor: "5000", currency: "THB",
      created_at: "2026-12-09T10:00:00.000Z",
      expires_at: "2026-12-10T09:00:00.000Z",
    },
  });
  const result = await applyVerifiedBookingPayment({
    db: h.db, tenantId, bookingOperationId, verifiedEvent: event(), rawBody, now,
  });
  assert.equal(result.requiresStaffReview, true);
  assert.equal(result.state, "staff_review");
  assert.equal(h.state.session.status, "succeeded");
  assert.equal(h.state.booking.state, "staff_review");
});

test("replays the same provider event idempotently", async () => {
  const h = harness();
  const args = { db: h.db, tenantId, bookingOperationId, verifiedEvent: event(), rawBody, now };
  await applyVerifiedBookingPayment(args);
  const result = await applyVerifiedBookingPayment(args);
  assert.equal(result.accepted, true);
  assert.equal(result.duplicate, true);
  assert.equal(result.state, "payment_verified");
  assert.equal(h.state.events.length, 1);
  assert.equal(h.state.audits.length, 1);
});

test("rejects reuse of a provider event id with different raw content", async () => {
  const h = harness();
  const args = { db: h.db, tenantId, bookingOperationId, verifiedEvent: event(), rawBody, now };
  await applyVerifiedBookingPayment(args);
  await assert.rejects(
    applyVerifiedBookingPayment({ ...args, rawBody: Buffer.from('{"id":"event_001","amount":999}') }),
    error => error.code === "PROVIDER_EVENT_CONFLICT",
  );
  assert.equal(h.state.events.length, 1);
});

test("preserves an already successful payment reference and sends inconsistent state to review", async () => {
  const h = harness({
    booking: { id: bookingOperationId, state: "payment_pending", deposit_amount: "50.00", currency: "THB" },
    session: {
      id: "33333333-3333-4333-8333-333333333333",
      status: "succeeded", provider_payment_ref: "old-payment",
      amount_minor: "5000", currency: "THB",
      created_at: "2026-12-09T10:00:00.000Z",
      expires_at: "2026-12-11T10:00:00.000Z",
    },
  });
  const result = await applyVerifiedBookingPayment({
    db: h.db, tenantId, bookingOperationId, verifiedEvent: event(), rawBody, now,
  });
  assert.equal(result.requiresStaffReview, true);
  assert.equal(result.state, "staff_review");
  assert.equal(h.state.booking.state, "staff_review");
  assert.equal(h.state.session.provider_payment_ref, "old-payment");
});

test("rejects impossible calendar dates and provider timestamps too far in the future", async () => {
  const h = harness();
  await assert.rejects(
    applyVerifiedBookingPayment({
      db: h.db, tenantId, bookingOperationId,
      verifiedEvent: event({ paidAt: "2026-02-31T09:59:30.000Z" }), rawBody, now,
    }),
    error => error.code === "UNVERIFIED_OR_INVALID_PAYMENT_EVENT",
  );
  await assert.rejects(
    applyVerifiedBookingPayment({
      db: h.db, tenantId, bookingOperationId,
      verifiedEvent: event({ paidAt: "2026-12-10T10:10:00.000Z" }), rawBody, now,
    }),
    error => error.code === "INVALID_PAYMENT_TIMESTAMP",
  );
  assert.equal(h.state.connectCount || 0, 0);
});


test("rolls back the whole payment transaction and releases the connection when an audit write fails", async () => {
  const h = harness({ failOnSql: "INSERT INTO audit_events" });
  await assert.rejects(
    applyVerifiedBookingPayment({
      db: h.db, tenantId, bookingOperationId, verifiedEvent: event(), rawBody, now,
    }),
    /simulated database write failure/,
  );
  const statements = h.state.calls.map(call => call.sql);
  assert.ok(statements.includes("BEGIN"));
  assert.ok(statements.includes("ROLLBACK"));
  assert.equal(statements.includes("COMMIT"), false);
  assert.equal(h.state.released, true);
  assert.equal(h.state.connectCount, 1);
});
