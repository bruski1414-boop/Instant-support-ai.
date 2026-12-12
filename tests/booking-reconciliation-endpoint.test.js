"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBookingReconciliationHandler } = require("../booking-reconciliation-endpoint");

function responseHarness() {
  return {
    result: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.result = body; return this; },
  };
}

test("lists only unresolved PMS attempts belonging to the signed-in hotel", async () => {
  let query;
  const handler = createBookingReconciliationHandler({
    db: { async query(sql, params) {
      query = { sql, params };
      return { rows: [{
        id: "intent-1",
        provider: "sandboxpms",
        state: "booking_pending",
        booking_details: {
          guest: { name: "Synthetic Guest", phone: "+447700900123", email: "private@example.test" },
          checkIn: "2027-04-10",
          checkOut: "2027-04-12",
          roomTypeId: "suite",
          guestCount: 2,
          roomCount: 1,
        },
        created_at: "2027-04-01T10:00:00.000Z",
        updated_at: "2027-04-01T10:01:00.000Z",
      }] };
    } },
  });
  const res = responseHarness();
  await handler({ actor: { organization_id: "hotel-a" } }, res, error => { throw error; });

  assert.equal(query.params[0], "hotel-a");
  assert.match(query.sql, /organization_id=\$1/);
  assert.match(query.sql, /state='booking_pending'/);
  assert.match(query.sql, /pms_booking_id=''/);
  assert.match(query.sql, /LIMIT 100/);
  assert.equal(res.result.count, 1);
  assert.equal(res.result.bookings[0].guestName, "Synthetic Guest");
  assert.equal(res.result.bookings[0].requiresStaffReview, true);
  assert.equal(res.result.bookings[0].checkIn, "2027-04-10");
  assert.equal("phone" in res.result.bookings[0], false);
  assert.equal("email" in res.result.bookings[0], false);
  assert.equal(JSON.stringify(res.result).includes("+447700900123"), false);
  assert.equal(JSON.stringify(res.result).includes("private@example.test"), false);
});

test("does not query bookings without a signed-in hotel identity", async () => {
  let queried = false;
  const handler = createBookingReconciliationHandler({
    db: { async query() { queried = true; return { rows: [] }; } },
  });
  const res = responseHarness();
  await handler({ actor: null }, res, error => { throw error; });
  assert.equal(res.statusCode, 401);
  assert.equal(queried, false);
});

test("forwards database failures to the application error handler", async () => {
  const expected = new Error("synthetic database failure");
  const handler = createBookingReconciliationHandler({
    db: { async query() { throw expected; } },
  });
  const res = responseHarness();
  let forwarded;
  await handler({ actor: { organization_id: "hotel-a" } }, res, error => { forwarded = error; });
  assert.strictEqual(forwarded, expected);
});


const { createBookingReconciliationDecisionHandler } = require("../booking-reconciliation-endpoint");

function decisionHarness({ selected = [{ id: "123e4567-e89b-42d3-a456-426614174000", provider: "sandboxpms", state: "booking_pending", pms_booking_id: "" }], duplicate = [], updateRows = 1 } = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id,provider,state,pms_booking_id")) return { rowCount: selected.length, rows: selected };
      if (sql.startsWith("SELECT id FROM booking_intents")) return { rowCount: duplicate.length, rows: duplicate };
      if (sql.startsWith("UPDATE booking_intents")) return { rowCount: updateRows, rows: updateRows ? [{ id: params[2], state: "confirmed", pms_booking_id: params[0] }] : [] };
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ released: true }); },
  };
  return { calls, db: { async connect() { return client; } } };
}

test("manual reconciliation confirms only a tenant-owned pending booking and audits the staff decision", async () => {
  const h = decisionHarness();
  const handler = createBookingReconciliationDecisionHandler({ db: h.db });
  const res = responseHarness();
  await handler({
    actor: { organization_id: "hotel-a", user_id: "admin-1" },
    params: { id: "123e4567-e89b-42d3-a456-426614174000" },
    body: { pmsBookingId: "PMS-RES-7788" },
  }, res, error => { throw error; });

  assert.equal(res.result.reconciled, true);
  assert.equal(res.result.booking.state, "confirmed");
  assert.ok(h.calls.some(x => x.sql.includes("WHERE organization_id=$1 AND id=$2 FOR UPDATE") && x.params[0] === "hotel-a"));
  assert.ok(h.calls.some(x => x.sql.startsWith("UPDATE booking_intents SET state='confirmed'")));
  assert.ok(h.calls.some(x => x.sql.includes("booking.pms_reconciled_confirmed") && x.params[1] === "admin-1"));
  assert.ok(h.calls.some(x => x.sql === "COMMIT"));
  assert.ok(h.calls.some(x => x.released));
});

test("manual reconciliation rejects a PMS reference already linked to another booking", async () => {
  const h = decisionHarness({ duplicate: [{ id: "another-intent" }] });
  const handler = createBookingReconciliationDecisionHandler({ db: h.db });
  const res = responseHarness();
  await handler({
    actor: { organization_id: "hotel-a", user_id: "admin-1" },
    params: { id: "123e4567-e89b-42d3-a456-426614174000" },
    body: { pmsBookingId: "PMS-RES-7788" },
  }, res, error => { throw error; });
  assert.equal(res.statusCode, 409);
  assert.equal(h.calls.some(x => x.sql === "COMMIT"), false);
  assert.ok(h.calls.some(x => x.sql === "ROLLBACK"));
});

test("manual reconciliation refuses non-pending bookings and invalid PMS references", async () => {
  const h = decisionHarness({ selected: [{ id: "123e4567-e89b-42d3-a456-426614174000", provider: "sandboxpms", state: "confirmed", pms_booking_id: "already-set" }] });
  const handler = createBookingReconciliationDecisionHandler({ db: h.db });
  const res = responseHarness();
  await handler({
    actor: { organization_id: "hotel-a", user_id: "admin-1" },
    params: { id: "123e4567-e89b-42d3-a456-426614174000" },
    body: { pmsBookingId: "PMS-RES-7788" },
  }, res, error => { throw error; });
  assert.equal(res.statusCode, 409);
  assert.equal(h.calls.some(x => typeof x.sql === "string" && x.sql.startsWith("UPDATE booking_intents")), false);

  const invalid = responseHarness();
  await handler({
    actor: { organization_id: "hotel-a", user_id: "admin-1" },
    params: { id: "123e4567-e89b-42d3-a456-426614174000" },
    body: { pmsBookingId: "invalid/reference" },
  }, invalid, error => { throw error; });
  assert.equal(invalid.statusCode, 400);
});

test("manual reconciliation requires a signed-in administrator identity", async () => {
  let connected = false;
  const handler = createBookingReconciliationDecisionHandler({ db: { async connect() { connected = true; } } });
  const res = responseHarness();
  await handler({ actor: null, params: { id: "123e4567-e89b-42d3-a456-426614174000" }, body: { pmsBookingId: "PMS-1" } }, res, error => { throw error; });
  assert.equal(res.statusCode, 401);
  assert.equal(connected, false);
});
