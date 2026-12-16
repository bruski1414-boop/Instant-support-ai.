"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeBookingIntent, markStaleBookingFulfilmentForReconciliation } = require("../payment-persistence");

const valid = () => ({
  guestName:"Alex Guest",guestPhone:"+66812345678",checkIn:"2027-01-10",checkOut:"2027-01-12",
  roomTypeId:"ocean-villa",guestCount:2,totalAmountMinor:100001,depositAmountMinor:50001,
  currency:"THB",idempotencyKey:"booking_req_123456",
});

test("normalizes valid booking details and requires an exact 50% rounded-up deposit", () => {
  const result = normalizeBookingIntent(valid());
  assert.equal(result.depositAmountMinor,50001);
  assert.equal(result.currency,"THB");
});

test("rejects malformed dates, invalid phone numbers and mismatched deposits", () => {
  for (const change of [
    {checkIn:"2027-02-30"},
    {checkOut:"2027-01-09"},
    {guestPhone:"0812345678"},
    {depositAmountMinor:50000},
    {currency:"THB!"},
    {guestCount:0},
  ]) {
    assert.throws(() => normalizeBookingIntent({...valid(),...change}), error => error.code === "INVALID_BOOKING_INTENT");
  }
});

test("rejects invalid or missing booking input", () => {
  assert.throws(() => normalizeBookingIntent(null), error => error.code === "INVALID_BOOKING_INTENT");
});


test("stale PMS attempts are moved to reconciliation without being retried", async () => {
  let query;
  const db = {
    async query(sql, params) {
      query = { sql, params };
      return { rowCount: 2, rows: [{ booking_id: "booking-a" }, { booking_id: "booking-b" }] };
    },
  };
  const result = await markStaleBookingFulfilmentForReconciliation(db, "organization-a", 900);
  assert.deepEqual(result, {
    updated: 2,
    bookingIds: ["booking-a", "booking-b"],
  });
  assert.deepEqual(query.params, ["organization-a", 900]);
  assert.match(query.sql, /WHERE organization_id=\$1/);
  assert.match(query.sql, /status='in_progress'/);
  assert.match(query.sql, /last_attempt_at <= now\(\)/);
  assert.match(query.sql, /status='reconciliation_required'/);
  assert.match(query.sql, /PMS_WORKER_INTERRUPTED/);
  assert.match(query.sql, /RETURNING booking_id/);
});

test("stale PMS recovery requires a bounded interval and tenant context", async () => {
  const db = { async query() { throw new Error("Database must not be queried for invalid input."); } };
  for (const [organizationId, seconds] of [
    ["organization-a", 299],
    ["organization-a", 86401],
    ["organization-a", 1.5],
    ["", 900],
    [null, 900],
  ]) {
    await assert.rejects(
      () => markStaleBookingFulfilmentForReconciliation(db, organizationId, seconds),
      error => error.code === "INVALID_BOOKING_RECOVERY_CONTEXT" && error.status === 400,
    );
  }
});
