"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { recordPmsOutcome, claimPmsBookingAttempt, recordReconciledPmsOutcome, recordReconciledPmsOutcomeByIdempotencyKey } = require("../booking-repository");

function makeDb(initialState = "payment_verified", options = {}) {
  const row = { id: "booking-1", organization_id: "hotel-a", state: initialState, pms_provider: "mews", pms_booking_id: null };
  const attempt = { status: "started", pms_booking_id: null };
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT id,state FROM hotel_bookings")) {
        const matches = row.id === params[0] && row.organization_id === params[1];
        return { rowCount: matches ? 1 : 0, rows: matches ? [{ id: row.id, state: row.state }] : [] };
      }
      if (sql.startsWith("SELECT provider,status FROM hotel_pms_booking_attempts")) {
        return { rowCount: 1, rows: [{ provider: "mews", status: attempt.status }] };
      }
      if (sql.startsWith("SELECT id FROM hotel_bookings WHERE id=$1 AND organization_id=$2 AND state='booking_pending'")) { return { rowCount: row.state === "booking_pending" && row.pms_provider === params[2] && row.pms_booking_id === null ? 1 : 0, rows: [] }; }
      if (sql.startsWith("SELECT id FROM hotel_bookings WHERE id=$1 AND organization_id=$2 AND pms_provider")) {
        return { rowCount: row.pms_provider === params[2] && row.pms_booking_id === params[3] ? 1 : 0, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='confirmed'")) {
        if (options.bookingUpdateRows === 0) return { rowCount: 0, rows: [] };
        Object.assign(row, { state: "confirmed", pms_provider: params[2], pms_booking_id: params[3] });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='booking_pending'")) {
        Object.assign(row, { state: "booking_pending", pms_provider: params[2], pms_booking_id: params[3], last_error_code: params[4] });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='confirmed'")) {
        if (options.attemptUpdateRows === 0) return { rowCount: 0, rows: [] };
        Object.assign(attempt, { status: "confirmed", pms_booking_id: params[2] });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='pending'")) {
        Object.assign(attempt, { status: "pending", pms_booking_id: params[2] });
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() {},
  };
  return { row, attempt, queries, async connect() { return client; } };
}

test("persists confirmed PMS reference only after verified payment", async () => {
  const db = makeDb();
  const result = await recordPmsOutcome(db, "hotel-a", "booking-1", "mews", {
    state: "confirmed", pmsBookingId: "mews-res-987",
  });
  assert.deepEqual(result, { state: "confirmed", duplicate: false });
  assert.equal(db.row.state, "confirmed");
  assert.equal(db.row.pms_booking_id, "mews-res-987");
  assert.deepEqual(db.attempt, { status: "confirmed", pms_booking_id: "mews-res-987" });
  const attemptUpdate = db.queries.findLast(entry => entry.sql.startsWith("UPDATE hotel_pms_booking_attempts SET status="));
  assert.equal(attemptUpdate.params[3], "mews");
});

test("persists uncertain PMS outcomes as pending, never confirmed", async () => {
  const db = makeDb();
  const result = await recordPmsOutcome(db, "hotel-a", "booking-1", "mews", {
    state: "booking_pending", reason: "pms_result_unknown",
  });
  assert.deepEqual(result, { state: "booking_pending", duplicate: false });
  assert.equal(db.row.state, "booking_pending");
  assert.equal(db.row.pms_booking_id, null);
  assert.equal(db.row.last_error_code, "pms_result_unknown");
  assert.deepEqual(db.attempt, { status: "pending", pms_booking_id: null });
});

test("rejects confirmation without a PMS reference and wrong hotel scope", async () => {
  const db = makeDb();
  await assert.rejects(
    () => recordPmsOutcome(db, "hotel-a", "booking-1", "mews", { state: "confirmed" }),
    e => e.code === "PMS_CONFIRMATION_REFERENCE_REQUIRED"
  );
  await assert.rejects(
    () => recordPmsOutcome(db, "hotel-b", "booking-1", "mews", { state: "confirmed", pmsBookingId: "res-1" }),
    e => e.code === "BOOKING_NOT_FOUND"
  );
});

test("confirmed records cannot be overwritten by a pending result", async () => {
  const db = makeDb("confirmed");
  await assert.rejects(
    () => recordPmsOutcome(db, "hotel-a", "booking-1", "mews", { state: "booking_pending", reason: "timeout" }),
    e => e.code === "BOOKING_ALREADY_CONFIRMED"
  );
});

test("refuses to persist a PMS result without the matching active attempt", async () => {
  const db = makeDb();
  db.attempt.status = "pending";
  await assert.rejects(
    () => recordPmsOutcome(db, "hotel-a", "booking-1", "mews", { state: "confirmed", pmsBookingId: "res-1" }),
    e => e.code === "PMS_ATTEMPT_NOT_ACTIVE"
  );
  assert.equal(db.row.state, "booking_pending");
});

test("refuses a PMS result from a different provider than the claimed attempt", async () => {
  const db = makeDb();
  await assert.rejects(
    () => recordPmsOutcome(db, "hotel-a", "booking-1", "otherpms", { state: "confirmed", pmsBookingId: "res-1" }),
    e => e.code === "PMS_ATTEMPT_NOT_ACTIVE"
  );
  assert.equal(db.row.state, "payment_verified");
});


test("claims a single automatic PMS submission per tenant booking", async () => {
  const attempts = new Set();
  const client = {
    async query(sql, params = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT state FROM hotel_bookings")) {
        return { rowCount: 1, rows: [{ state: "payment_verified" }] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='booking_pending',pms_provider")) { return { rowCount: 1, rows: [] }; }
      if (sql.startsWith("INSERT INTO hotel_pms_booking_attempts")) {
        const key = params[0] + ":" + params[1];
        if (attempts.has(key)) return { rowCount: 0, rows: [] };
        attempts.add(key);
        return { rowCount: 1, rows: [{ booking_id: params[1] }] };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() {},
  };
  const db = { async connect() { return client; } };
  const first = await claimPmsBookingAttempt(db, "hotel-a", "booking-1", "mews");
  const duplicate = await claimPmsBookingAttempt(db, "hotel-a", "booking-1", "mews");
  assert.deepEqual(first, { claimed: true });
  assert.deepEqual(duplicate, { claimed: false });
});

test("does not claim a PMS attempt before payment verification", async () => {
  const client = {
    async query(sql) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT state FROM hotel_bookings")) {
        return { rowCount: 1, rows: [{ state: "awaiting_payment" }] };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() {},
  };
  const db = { async connect() { return client; } };
  await assert.rejects(
    () => claimPmsBookingAttempt(db, "hotel-a", "booking-1", "mews"),
    e => e.code === "PAYMENT_NOT_VERIFIED"
  );
});


test("repeated idempotency-key reconciliation after confirmation is an idempotent duplicate", async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT id,state,pms_provider,pms_booking_id,idempotency_key FROM hotel_bookings")) {
        return {
          rowCount: 1,
          rows: [{
            id: "booking-1", state: "confirmed", pms_provider: "mews",
            pms_booking_id: "mews-res-123", idempotency_key: "booking_req_12345",
          }],
        };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() {},
  };
  const db = { async connect() { return client; } };
  const result = await recordReconciledPmsOutcomeByIdempotencyKey(
    db, "hotel-a", "booking-1", "mews",
    { status: "confirmed", bookingId: "mews-res-123", idempotencyKey: "booking_req_12345" }
  );
  assert.deepEqual(result, { state: "confirmed", duplicate: true, lookupStatus: "confirmed" });
  assert.equal(queries.some(entry => entry.sql.startsWith("UPDATE ")), false);
});


function makeReferenceReconciliationDb({ bookingUpdateRows = 1, attemptUpdateRows = 1 } = {}) {
  const row = { state: "booking_pending", pms_provider: "mews", pms_booking_id: "mews-res-987" };
  const attempt = { status: "pending", pms_booking_id: "mews-res-987" };
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT id,state,pms_provider,pms_booking_id FROM hotel_bookings")) {
        return { rowCount: 1, rows: [{ id: "booking-1", ...row }] };
      }
      if (sql.startsWith("SELECT provider,status,pms_booking_id FROM hotel_pms_booking_attempts")) {
        return { rowCount: 1, rows: [{ provider: "mews", ...attempt }] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='confirmed'")) {
        if (!bookingUpdateRows) return { rowCount: 0, rows: [] };
        row.state = "confirmed";
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='confirmed'")) {
        if (!attemptUpdateRows) return { rowCount: 0, rows: [] };
        attempt.status = "confirmed";
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() {},
  };
  return { row, attempt, queries, async connect() { return client; } };
}

test("reference-based PMS reconciliation confirms only when both booking and attempt updates persist", async () => {
  const db = makeReferenceReconciliationDb();
  const result = await recordReconciledPmsOutcome(db, "hotel-a", "booking-1", "mews", {
    status: "confirmed", bookingId: "mews-res-987",
  });
  assert.deepEqual(result, { state: "confirmed", duplicate: false });
  assert.equal(db.row.state, "confirmed");
  assert.equal(db.attempt.status, "confirmed");
  assert.ok(db.queries.some(entry => entry.sql === "COMMIT"));
});

test("reference-based reconciliation refuses to report confirmed when the attempt update affects no row", async () => {
  const db = makeReferenceReconciliationDb({ attemptUpdateRows: 0 });
  await assert.rejects(
    () => recordReconciledPmsOutcome(db, "hotel-a", "booking-1", "mews", {
      status: "confirmed", bookingId: "mews-res-987",
    }),
    error => error.code === "PMS_ATTEMPT_NOT_RECONCILABLE"
  );
  assert.ok(db.queries.some(entry => entry.sql === "ROLLBACK"));
  assert.equal(db.queries.some(entry => entry.sql === "COMMIT"), false);
});


test("does not report direct PMS confirmation if the booking update affects no row", async () => {
  const db = makeDb("booking_pending", { bookingUpdateRows: 0 });
  await assert.rejects(
    () => recordPmsOutcome(db, "hotel-a", "booking-1", "mews", {
      state: "confirmed", pmsBookingId: "mews-res-987",
    }),
    error => error.code === "PMS_BOOKING_PERSISTENCE_FAILED"
  );
  assert.ok(db.queries.some(entry => entry.sql === "ROLLBACK"));
  assert.equal(db.queries.some(entry => entry.sql === "COMMIT"), false);
});

test("does not report direct PMS confirmation if the attempt update affects no row", async () => {
  const db = makeDb("booking_pending", { attemptUpdateRows: 0 });
  await assert.rejects(
    () => recordPmsOutcome(db, "hotel-a", "booking-1", "mews", {
      state: "confirmed", pmsBookingId: "mews-res-987",
    }),
    error => error.code === "PMS_ATTEMPT_PERSISTENCE_FAILED"
  );
  assert.ok(db.queries.some(entry => entry.sql === "ROLLBACK"));
  assert.equal(db.queries.some(entry => entry.sql === "COMMIT"), false);
});
