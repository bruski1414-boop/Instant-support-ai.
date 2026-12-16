"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeBookingIntent, markStaleBookingFulfilmentForReconciliation, listBookingReconciliation, listBookingReconciliationHistory, resolveBookingReconciliation } = require("../payment-persistence");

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


test("reconciliation queue discovers stale attempts before listing tenant-scoped cases", async () => {
  const queries = [];
  const db = { async query(sql, params) {
    queries.push({ sql, params });
    if (sql.includes("UPDATE booking_fulfilment")) {
      return { rowCount: 1, rows: [{ booking_id: "booking-stale" }] };
    }
    return { rows: [{ booking_id: "booking-a", status: "reconciliation_required" }] };
  } };
  const rows = await listBookingReconciliation(db, "organization-a", 25);
  assert.equal(rows.length, 1);
  assert.equal(queries.length, 2);
  assert.deepEqual(queries[0].params, ["organization-a", 900]);
  assert.match(queries[0].sql, /WHERE organization_id=\$1/);
  assert.match(queries[0].sql, /status='in_progress'/);
  assert.match(queries[0].sql, /last_attempt_at <= now\(\)/);
  assert.match(queries[0].sql, /status='reconciliation_required'/);
  assert.deepEqual(queries[1].params, ["organization-a", 25]);
  assert.match(queries[1].sql, /f.organization_id=\$1/);
  assert.match(queries[1].sql, /f.status='reconciliation_required'/);
  assert.match(queries[1].sql, /ORDER BY f\.last_attempt_at ASC, f\.booking_id ASC/);
  assert.doesNotMatch(queries[1].sql, /guest_name|guest_phone|deposit_amount_minor|total_amount_minor/);
});

test("reconciliation queue rejects invalid limits and tenant context", async () => {
  const db = { async query() { throw new Error("Database must not be queried for invalid input."); } };
  for (const [organizationId, limit] of [["", 50], ["organization-a", 0], ["organization-a", 101], ["organization-a", 1.5]]) {
    await assert.rejects(
      () => listBookingReconciliation(db, organizationId, limit),
      error => error.code === "INVALID_BOOKING_RECOVERY_CONTEXT" && error.status === 400,
    );
  }
});

test("staff reconciliation validates all required verification fields before connecting", async () => {
  const db = { async connect() { throw new Error("Database must not be connected for invalid input."); } };
  const valid = { resolution: "confirmed", pmsBookingId: "PMS-12345", staffNote: "Checked the PMS record." };
  for (const input of [
    {},
    { ...valid, pmsBookingId: "" },
    { ...valid, staffNote: "no" },
    { ...valid, staffNote: "Checked guest contact +66812345678." },
    { ...valid, staffNote: "Guest email is guest@example.com." },
    { ...valid, staffNote: "Card number 4242 4242 4242 4242 was supplied." },
    { resolution: "not_found", pmsBookingId: "PMS-12345", staffNote: "Checked the PMS record." },
    { resolution: "unknown", staffNote: "Checked the PMS record." },
  ]) {
    await assert.rejects(
      () => resolveBookingReconciliation(db, "organization-a", "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", input),
      error => error.code === "INVALID_BOOKING_RECONCILIATION" && error.status === 400,
    );
  }
});


test("reconciliation history is tenant-scoped and retains deleted-staff attribution", async () => {
  let query;
  const db = { async query(sql, params) {
    query = { sql, params };
    return { rows: [{ booking_id: "booking-a", verified_by: "Former staff account" }] };
  } };
  const rows = await listBookingReconciliationHistory(db, "organization-a", 20);
  assert.equal(rows[0].verified_by, "Former staff account");
  assert.deepEqual(query.params, ["organization-a", 20]);
  assert.match(query.sql, /e.organization_id=\$1/);
  assert.match(query.sql, /LEFT JOIN users/);
  assert.match(query.sql, /Former staff account/);
  assert.doesNotMatch(query.sql, /guest_name|guest_phone/);
});

test("reconciliation history rejects invalid limits", async () => {
  const db = { async query() { throw new Error("Database must not be queried for invalid input."); } };
  await assert.rejects(
    () => listBookingReconciliationHistory(db, "organization-a", 101),
    error => error.code === "INVALID_BOOKING_RECOVERY_CONTEXT" && error.status === 400,
  );
});
