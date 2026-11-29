"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BOOKING_SCHEMA } = require("../booking-repository");
const { normalizeRequest, createBookingChangeRequest, reviewBookingChangeRequest, listBookingChangeRequests } = require("../booking-change-requests");

function makeDb({ booking = { id: "booking-1", state: "confirmed" }, duplicate = false, changeRequest = { id: "change-1", status: "pending_review" }, reviewUpdateRows = 1 } = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.includes("FROM hotel_booking_change_requests")) {
        return changeRequest ? { rowCount: 1, rows: [changeRequest] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes("FROM hotel_bookings")) {
        return booking ? { rowCount: 1, rows: [booking] } : { rowCount: 0, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_booking_change_requests")) {
        if (!reviewUpdateRows) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [{
          id: params[0], booking_id: "booking-1", request_type: "cancellation",
          status: params[2], staff_note: params[3], reviewed_by: params[4],
        }] };
      }
      if (sql.startsWith("INSERT INTO hotel_booking_change_requests")) {
        if (duplicate) throw Object.assign(new Error("unique violation"), { code: "23505" });
        return { rowCount: 1, rows: [{
          id: "change-1", booking_id: params[1], request_type: params[2],
          reason: params[3], status: "pending_review",
        }] };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() {},
  };
  return {
    calls,
    async connect() { return client; },
    async query(sql, params) {
      calls.push({ sql, params });
      return { rowCount: 0, rows: [] };
    },
  };
}

test("booking schema creates tenant-scoped change requests with one open request per type", () => {
  const sql = BOOKING_SCHEMA.join("\n");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS hotel_booking_change_requests/);
  assert.match(sql, /organization_id UUID NOT NULL/);
  assert.match(sql, /request_type IN \('cancellation','modification'\)/);
  assert.match(sql, /hotel_booking_change_one_open_idx/);
});

test("normalizes cancellation requests without changing proposed stay details", () => {
  assert.deepEqual(normalizeRequest({ requestType: "cancellation", reason: "Guest plans changed" }), {
    requestType: "cancellation", reason: "Guest plans changed",
    proposedCheckIn: null, proposedCheckOut: null, proposedRoomTypeId: null,
  });
});

test("requires a meaningful modification and valid paired dates", () => {
  assert.throws(() => normalizeRequest({ requestType: "modification", reason: "Change dates" }), e => e.code === "INVALID_BOOKING_CHANGE_REQUEST");
  assert.throws(() => normalizeRequest({ requestType: "modification", reason: "Change dates", proposedCheckIn: "2027-03-12" }), e => e.code === "INVALID_BOOKING_CHANGE_REQUEST");
  assert.throws(() => normalizeRequest({ requestType: "modification", reason: "Change dates", proposedCheckIn: "2027-03-13", proposedCheckOut: "2027-03-12" }), e => e.code === "INVALID_BOOKING_CHANGE_REQUEST");
});

test("records a cancellation request for a confirmed booking but does not alter booking state", async () => {
  const db = makeDb();
  const result = await createBookingChangeRequest(db, {
    organizationId: "hotel-a", bookingId: "booking-1", createdBy: "staff-1",
    requestType: "cancellation", reason: "Guest requested cancellation",
  });
  assert.equal(result.status, "pending_review");
  assert.equal(result.request_type, "cancellation");
  assert.deepEqual(db.calls.filter(x => x.sql === "COMMIT").length, 1);
  assert.equal(db.calls.some(x => /UPDATE hotel_bookings/.test(x.sql)), false);
});

test("records a modification proposal without changing the confirmed reservation", async () => {
  const db = makeDb();
  const result = await createBookingChangeRequest(db, {
    organizationId: "hotel-a", bookingId: "booking-1", createdBy: "staff-1",
    requestType: "modification", reason: "Guest requested later dates",
    proposedCheckIn: "2027-03-12", proposedCheckOut: "2027-03-15",
  });
  assert.equal(result.request_type, "modification");
  assert.equal(db.calls.some(x => /UPDATE hotel_bookings/.test(x.sql)), false);
});

test("rejects change requests for non-confirmed bookings", async () => {
  const db = makeDb({ booking: { id: "booking-1", state: "booking_pending" } });
  await assert.rejects(
    () => createBookingChangeRequest(db, {
      organizationId: "hotel-a", bookingId: "booking-1",
      requestType: "cancellation", reason: "Please cancel",
    }),
    e => e.code === "BOOKING_NOT_CONFIRMED"
  );
  assert.equal(db.calls.some(x => x.sql === "ROLLBACK"), true);
  assert.equal(db.calls.some(x => x.sql === "COMMIT"), false);
});

test("does not reveal or accept a booking from another tenant", async () => {
  const db = makeDb({ booking: null });
  await assert.rejects(
    () => createBookingChangeRequest(db, {
      organizationId: "hotel-b", bookingId: "booking-1",
      requestType: "cancellation", reason: "Please cancel",
    }),
    e => e.code === "BOOKING_NOT_FOUND"
  );
});

test("rejects duplicate open change requests", async () => {
  const db = makeDb({ duplicate: true });
  await assert.rejects(
    () => createBookingChangeRequest(db, {
      organizationId: "hotel-a", bookingId: "booking-1",
      requestType: "cancellation", reason: "Please cancel",
    }),
    e => e.code === "BOOKING_CHANGE_ALREADY_OPEN"
  );
  assert.equal(db.calls.some(x => x.sql === "ROLLBACK"), true);
});

test("lists change requests using the hotel tenant boundary", async () => {
  const db = makeDb();
  await listBookingChangeRequests(db, "hotel-a");
  const call = db.calls.find(x => x.sql.includes("FROM hotel_booking_change_requests"));
  assert.deepEqual(call.params, ["hotel-a"]);
  assert.match(call.sql, /r.organization_id=\$1/);
  assert.match(call.sql, /r.reviewed_by/);
  assert.match(call.sql, /r.reviewed_at/);
});


test("owner/admin review decisions update only the change request, not the reservation", async () => {
  const db = makeDb();
  const result = await reviewBookingChangeRequest(db, {
    organizationId: "hotel-a", requestId: "change-1", status: "reviewed",
    staffNote: "Reviewed against the hotel policy.", reviewedBy: "admin-1",
  });
  assert.equal(result.status, "reviewed");
  assert.equal(result.reviewed_by, "admin-1");
  assert.equal(db.calls.some(x => /UPDATE hotel_bookings/.test(x.sql)), false);
  assert.equal(db.calls.some(x => x.sql === "COMMIT"), true);
});

test("requires an explanatory staff note when rejecting a request", async () => {
  const db = makeDb();
  await assert.rejects(
    () => reviewBookingChangeRequest(db, {
      organizationId: "hotel-a", requestId: "change-1", status: "rejected",
      staffNote: "   ", reviewedBy: "admin-1",
    }),
    e => e.code === "INVALID_BOOKING_CHANGE_REVIEW"
  );
  assert.equal(db.calls.length, 0);
});

test("rejects a second decision for a request already reviewed", async () => {
  const db = makeDb({ changeRequest: { id: "change-1", status: "rejected" } });
  await assert.rejects(
    () => reviewBookingChangeRequest(db, {
      organizationId: "hotel-a", requestId: "change-1", status: "reviewed",
      staffNote: "", reviewedBy: "admin-1",
    }),
    e => e.code === "BOOKING_CHANGE_REQUEST_ALREADY_REVIEWED"
  );
  assert.equal(db.calls.some(x => x.sql === "ROLLBACK"), true);
  assert.equal(db.calls.some(x => x.sql === "COMMIT"), false);
});

test("does not report a review decision if its database update affects no row", async () => {
  const db = makeDb({ reviewUpdateRows: 0 });
  await assert.rejects(
    () => reviewBookingChangeRequest(db, {
      organizationId: "hotel-a", requestId: "change-1", status: "rejected",
      staffNote: "Not eligible under policy.", reviewedBy: "admin-1",
    }),
    e => e.code === "BOOKING_CHANGE_REVIEW_PERSISTENCE_FAILED"
  );
  assert.equal(db.calls.some(x => x.sql === "ROLLBACK"), true);
  assert.equal(db.calls.some(x => x.sql === "COMMIT"), false);
});

test("does not allow a review to cross hotel tenant boundaries", async () => {
  const db = makeDb({ changeRequest: null });
  await assert.rejects(
    () => reviewBookingChangeRequest(db, {
      organizationId: "hotel-b", requestId: "change-1", status: "rejected",
      staffNote: "Not eligible under hotel policy.", reviewedBy: "admin-1",
    }),
    e => e.code === "BOOKING_CHANGE_REQUEST_NOT_FOUND"
  );
});
