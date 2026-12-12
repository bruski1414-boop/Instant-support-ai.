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
