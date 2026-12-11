"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeBookingIntent } = require("../payment-persistence");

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
