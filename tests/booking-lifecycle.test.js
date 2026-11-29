"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createVerifiedDepositPmsOrchestrator } = require("../booking-service");

function lifecycleDb() {
  const booking = {
    id: "booking-lifecycle-1",
    state: "payment_verified",
    idempotency_key: "booking_req_12345",
    guest_name: "Alex Guest",
    guest_phone: "+66812345678",
    guest_email: null,
    check_in: "2027-02-10",
    check_out: "2027-02-12",
    room_type_id: "ocean-villa",
    guest_count: 2,
    currency: "THB",
    total_amount_minor: "250000",
    deposit_amount_minor: "125000",
    payment_provider: "testpay",
    payment_provider_payment_id: "pay_verified_123",
    payment_verified_at: new Date("2026-11-28T10:00:00.000Z"),
    pms_provider: null,
    pms_booking_id: null,
    last_error_code: "",
  };
  const attempt = { provider: "mews", status: null, pms_booking_id: null };

  const client = {
    async query(sql, params = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT state FROM hotel_bookings")) {
        const matches = params[0] === booking.id && params[1] === "hotel-a";
        return { rowCount: matches ? 1 : 0, rows: matches ? [{ state: booking.state }] : [] };
      }
      if (sql.startsWith("INSERT INTO hotel_pms_booking_attempts")) {
        if (attempt.status !== null) return { rowCount: 0, rows: [] };
        attempt.provider = params[2];
        attempt.status = "started";
        return { rowCount: 1, rows: [{ booking_id: booking.id }] };
      }
      if (sql.startsWith("SELECT id,state FROM hotel_bookings")) {
        const matches = params[0] === booking.id && params[1] === "hotel-a";
        return { rowCount: matches ? 1 : 0, rows: matches ? [{ id: booking.id, state: booking.state }] : [] };
      }
      if (sql.startsWith("SELECT provider,status FROM hotel_pms_booking_attempts")) {
        return { rowCount: attempt.status === null ? 0 : 1, rows: attempt.status === null ? [] : [{
          provider: attempt.provider, status: attempt.status,
        }] };
      }
      if (sql.startsWith("SELECT id FROM hotel_bookings WHERE id=$1 AND organization_id=$2 AND state='booking_pending'")) {
        const matches = booking.state === "booking_pending" &&
          booking.pms_provider === params[2] && booking.pms_booking_id === null;
        return { rowCount: matches ? 1 : 0, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='confirmed'")) {
        Object.assign(booking, {
          state: "confirmed", pms_provider: params[2], pms_booking_id: params[3], last_error_code: "",
        });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='confirmed'")) {
        Object.assign(attempt, { status: "confirmed", pms_booking_id: params[2] });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='booking_pending'")) {
        Object.assign(booking, {
          state: "booking_pending",
          pms_provider: params[2],
          pms_booking_id: params[3] ?? null,
          last_error_code: params[4] ?? "pms_submission_in_progress",
        });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='pending'")) {
        Object.assign(attempt, { status: "pending", pms_booking_id: params[2] });
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected transaction SQL: " + sql);
    },
    release() {},
  };

  const connection = {
    provider: "mews",
    mode: "production",
    scopes: ["booking:write", "booking:read"],
    encrypted_credentials: "hotel-pms-ciphertext",
  };

  const db = {
    booking,
    attempt,
    async connect() { return client; },
    async query(sql, params = []) {
      if (sql.startsWith("SELECT state FROM hotel_bookings")) {
        const matches = params[0] === booking.id && params[1] === "hotel-a";
        return { rowCount: matches ? 1 : 0, rows: matches ? [{ state: booking.state }] : [] };
      }
      if (sql.startsWith("SELECT provider,mode,scopes,encrypted_credentials FROM pms_connections")) {
        return { rowCount: 1, rows: [connection] };
      }
      if (sql.startsWith("SELECT id,state,idempotency_key,guest_name")) {
        const matches = params[0] === booking.id && params[1] === "hotel-a";
        return { rowCount: matches ? 1 : 0, rows: matches ? [booking] : [] };
      }
      throw new Error("Unexpected database SQL: " + sql);
    },
  };
  return db;
}

for (const scenario of [
  {
    name: "confirmed PMS result",
    pmsResult: { bookingId: "mews-reservation-55", status: "confirmed" },
    expectedState: "confirmed",
    expectedAttempt: "confirmed",
  },
  {
    name: "ambiguous PMS timeout",
    pmsError: new Error("simulated network timeout"),
    expectedState: "booking_pending",
    expectedAttempt: "pending",
  },
]) {
  test("full verified-deposit lifecycle " + scenario.name + " is persisted and never automatically resubmitted", async () => {
    const db = lifecycleDb();
    let createCalls = 0;
    let sentRequest;
    const orchestrate = createVerifiedDepositPmsOrchestrator({
      db,
      vault: {
        configured: true,
        decrypt(value) {
          assert.equal(value, "hotel-pms-ciphertext");
          return { accessToken: "hotel-only-token" };
        },
      },
      pmsRegistry: {
        async createBooking(provider, request, context) {
          createCalls += 1;
          sentRequest = { provider, request, context };
          if (scenario.pmsError) throw scenario.pmsError;
          return scenario.pmsResult;
        },
      },
    });

    const first = await orchestrate({ organizationId: "hotel-a", bookingId: "booking-lifecycle-1" });
    assert.equal(first.state, scenario.expectedState);
    assert.equal(first.confirmed, scenario.expectedState === "confirmed");
    assert.equal(db.booking.state, scenario.expectedState);
    assert.equal(db.attempt.status, scenario.expectedAttempt);
    assert.equal(createCalls, 1);
    assert.equal(sentRequest.provider, "mews");
    assert.equal(sentRequest.request.idempotencyKey, "booking_req_12345");
    assert.deepEqual(sentRequest.context.credentials, { accessToken: "hotel-only-token" });

    const second = await orchestrate({ organizationId: "hotel-a", bookingId: "booking-lifecycle-1" });
    assert.equal(second.state, scenario.expectedState);
    assert.equal(createCalls, 1, "a duplicate webhook/retry must not submit another PMS reservation");
  });
}


function guardedOrchestratorDb({ state = "payment_verified", connection = null } = {}) {
  return {
    async query(sql, params = []) {
      if (sql.startsWith("SELECT state FROM hotel_bookings")) {
        return { rowCount: 1, rows: [{ state }] };
      }
      if (sql.startsWith("SELECT provider,mode,scopes,encrypted_credentials FROM pms_connections")) {
        return { rowCount: connection ? 1 : 0, rows: connection ? [connection] : [] };
      }
      throw new Error("Unexpected guard-test SQL: " + sql);
    },
  };
}

for (const scenario of [
  {
    name: "unverified payment",
    db: guardedOrchestratorDb({ state: "awaiting_payment" }),
    expectedState: "awaiting_payment",
    expectedReason: "payment_not_verified",
  },
  {
    name: "missing production connection",
    db: guardedOrchestratorDb(),
    expectedState: "payment_verified",
    expectedReason: "pms_production_connection_missing",
  },
  {
    name: "missing booking write permission",
    db: guardedOrchestratorDb({
      connection: {
        provider: "mews",
        mode: "production",
        scopes: ["booking:read"],
        encrypted_credentials: "hotel-pms-ciphertext",
      },
    }),
    expectedState: "payment_verified",
    expectedReason: "pms_booking_write_scope_missing",
  },
]) {
  test("PMS safety gate blocks reservation creation for " + scenario.name, async () => {
    let createCalls = 0;
    const orchestrate = createVerifiedDepositPmsOrchestrator({
      db: scenario.db,
      vault: {
        configured: true,
        decrypt() { return { accessToken: "must-not-be-used" }; },
      },
      pmsRegistry: {
        async createBooking() {
          createCalls += 1;
          throw new Error("PMS create must not be called by a blocked scenario");
        },
      },
      createReservation: async () => {
        throw new Error("Reservation service must not be called by a blocked scenario");
      },
    });

    const result = await orchestrate({ organizationId: "hotel-a", bookingId: "booking-guard-1" });
    assert.equal(result.state, scenario.expectedState);
    assert.equal(result.confirmed, false);
    assert.equal(result.requiresStaffReview, true);
    assert.equal(result.reason, scenario.expectedReason);
    assert.equal(createCalls, 0, "blocked payment/connection/scope must never call the PMS");
  });
}
