"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { validateBookingIntake, isRealDate } = require("./booking-operation-input");

const NOW = new Date("2026-12-11T12:00:00.000Z");
const validBody = Object.freeze({
  provider: " Synthetic-PMS ",
  guestFullName: " Alex Example ",
  guestPhone: "+447700900123",
  arrivalDate: "2026-12-20",
  departureDate: "2026-12-23",
  roomType: " Ocean Villa ",
  occupancy: 2,
  currency: "eur",
  totalAmount: "1250.5",
  availabilityConfirmed: true,
});
const KEY = "booking-request-0001";

test("valid staff intake is normalized to canonical values and minor units", () => {
  const result = validateBookingIntake(validBody, KEY, NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, {
    idempotencyKey: KEY,
    provider: "synthetic-pms",
    guestFullName: "Alex Example",
    guestPhone: "+447700900123",
    arrivalDate: "2026-12-20",
    departureDate: "2026-12-23",
    roomType: "Ocean Villa",
    occupancy: 2,
    currency: "EUR",
    totalAmount: "1250.50",
    totalMinor: 125050,
  });
});

test("booking dates must be real canonical calendar dates", () => {
  for (const date of ["2026-02-30", "2026-13-01", "2026-2-01", "2026-12-11T00:00:00Z", ""]) {
    assert.equal(isRealDate(date), false, date);
  }
  assert.equal(isRealDate("2028-02-29"), true);
});

test("intake rejects missing availability confirmation and malformed idempotency keys", () => {
  assert.equal(validateBookingIntake({ ...validBody, availabilityConfirmed: false }, KEY, NOW).ok, false);
  for (const key of ["", "short", "has spaces in it!", "x".repeat(129)]) {
    assert.equal(validateBookingIntake(validBody, key, NOW).ok, false, key);
  }
});

test("intake rejects invalid guest identity, phone, occupancy, and room text", () => {
  const invalidBodies = [
    { guestFullName: "A" },
    { guestFullName: "Alex\u0000Example" },
    { guestPhone: "07700900123" },
    { occupancy: 0 },
    { occupancy: 21 },
    { occupancy: 1.5 },
    { roomType: "  " },
    { roomType: "Villa\u0000" },
  ];
  for (const change of invalidBodies) {
    assert.equal(validateBookingIntake({ ...validBody, ...change }, KEY, NOW).ok, false, JSON.stringify(change));
  }
});

test("intake rejects past, same-day, reversed, and impossible stay dates", () => {
  const invalidBodies = [
    { arrivalDate: "2026-12-10" },
    { arrivalDate: "2026-12-23", departureDate: "2026-12-23" },
    { arrivalDate: "2026-12-24", departureDate: "2026-12-23" },
    { arrivalDate: "2026-02-30" },
  ];
  for (const change of invalidBodies) {
    assert.equal(validateBookingIntake({ ...validBody, ...change }, KEY, NOW).ok, false, JSON.stringify(change));
  }
});

test("amounts must be positive, finite, and representable to two decimal places", () => {
  for (const totalAmount of ["0", "-1", "1.001", "1e3", "01.00", "99999999999.00", NaN, Infinity]) {
    assert.equal(validateBookingIntake({ ...validBody, totalAmount }, KEY, NOW).ok, false, String(totalAmount));
  }
  assert.equal(validateBookingIntake({ ...validBody, totalAmount: "0.01" }, KEY, NOW).value.totalMinor, 1);
});

test("invalid validation clocks fail closed", () => {
  assert.equal(validateBookingIntake(validBody, KEY, "not-a-date").ok, false);
});
