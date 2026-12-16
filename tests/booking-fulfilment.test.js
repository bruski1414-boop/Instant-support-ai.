"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { fulfilBooking } = require("../booking-fulfilment");
const { createPmsRegistry } = require("../pms-integration");

function setup(providerResult, options = {}) {
  const calls = [];
  const outcomes = [];
  const attempt = options.attempt || {
    claimed: true, status: "in_progress",
    idempotencyKey: "veyra-booking-12345678", attempts: 1,
  };
  const registry = createPmsRegistry([{
    id: "sandboxbooking",
    name: "Deterministic booking sandbox",
    mode: "sandbox",
    capabilities: { booking: true },
    async testConnection() { return { ok: true }; },
    async createBooking(request) {
      calls.push(request);
      if (options.throwError) throw options.throwError;
      return providerResult;
    },
  }]);
  const dependencies = {
    db: {},
    organizationId: "tenant-a",
    bookingId: "12345678",
    provider: "sandboxbooking",
    registry,
    loadBooking: async (_db, organizationId, bookingId) => {
      assert.equal(organizationId, "tenant-a");
      assert.equal(bookingId, "12345678");
      return {
        state: "booking_pending",
        checkIn: "2027-01-10",
        checkOut: "2027-01-12",
        roomTypeId: "deluxe",
        guestCount: 2,
      };
    },
    claim: async (_db, organizationId, bookingId) => {
      assert.equal(organizationId, "tenant-a");
      assert.equal(bookingId, "12345678");
      return attempt;
    },
    recordOutcome: async (...args) => {
      outcomes.push(args);
      const outcome = args[4];
      return { status: outcome.status, pmsBookingId: outcome.pmsBookingId || null };
    },
  };
  return { dependencies, calls, outcomes };
}

test("fulfilment submits only after a persisted claim and stores a confirmed PMS reference", async () => {
  const state = setup({ bookingId: "PMS-123", status: "confirmed" });
  const result = await fulfilBooking(state.dependencies);
  assert.equal(state.calls.length, 1);
  assert.deepEqual(state.calls[0], {
    checkIn: "2027-01-10",
    checkOut: "2027-01-12",
    roomTypeId: "deluxe",
    guestCount: 2,
    idempotencyKey: "veyra-booking-12345678",
  });
  assert.deepEqual(state.outcomes[0][4], {
    status: "confirmed",
    pmsBookingId: "PMS-123",
  });
  assert.equal(result.status, "confirmed");
  assert.equal(result.pmsBookingId, "PMS-123");
});

test("a duplicate or already-running claim never calls the PMS adapter", async () => {
  const state = setup({ bookingId: "must-not-be-created", status: "confirmed" }, {
    attempt: {
      claimed: false, status: "in_progress",
      idempotencyKey: "veyra-booking-12345678",
    },
  });
  const result = await fulfilBooking(state.dependencies);
  assert.equal(result.duplicate, true);
  assert.equal(result.status, "in_progress");
  assert.equal(state.calls.length, 0);
  assert.equal(state.outcomes.length, 0);
});

test("a non-final PMS response is sent to reconciliation, not marked confirmed", async () => {
  const state = setup({ bookingId: "PMS-456", status: "pending" });
  const result = await fulfilBooking(state.dependencies);
  assert.equal(result.status, "reconciliation_required");
  assert.deepEqual(state.outcomes[0][4], {
    status: "reconciliation_required",
    failureCode: "PMS_NON_FINAL_RESPONSE",
  });
});

test("an adapter timeout is treated as uncertain and is never converted to a blind retry", async () => {
  const state = setup(null, { throwError: Object.assign(new Error("socket timeout"), { code: "ETIMEDOUT" }) });
  const result = await fulfilBooking(state.dependencies);
  assert.equal(result.status, "reconciliation_required");
  assert.deepEqual(state.outcomes[0][4], {
    status: "reconciliation_required",
    failureCode: "PMS_REQUEST_UNCERTAIN",
  });
  assert.equal(state.calls.length, 1);
});

test("invalid tenant-scoped booking data is recorded as uncertain without PMS submission", async () => {
  const state = setup({ bookingId: "unused", status: "confirmed" });
  state.dependencies.loadBooking = async () => ({ state: "payment_verified" });
  const result = await fulfilBooking(state.dependencies);
  assert.equal(result.status, "reconciliation_required");
  assert.equal(state.calls.length, 0);
  assert.equal(state.outcomes[0][4].failureCode, "BOOKING_NOT_READY");
});

test("a malformed PMS confirmation is held for reconciliation instead of persisted as confirmed", async () => {
  const state = setup({ status: "confirmed" });
  const result = await fulfilBooking(state.dependencies);
  assert.equal(result.status, "reconciliation_required");
  assert.deepEqual(state.outcomes[0][4], {
    status: "reconciliation_required",
    failureCode: "PMS_INVALID_CONFIRMATION",
  });
  assert.equal(result.pmsBookingId, null);
});

test("malformed PMS booking references are never persisted as confirmed", async () => {
  for (const bookingId of ["   ", "PMS-\u0000-123", "P".repeat(201)]) {
    const state = setup({ bookingId, status: "confirmed" });
    const result = await fulfilBooking(state.dependencies);
    assert.equal(result.status, "reconciliation_required");
    assert.equal(result.pmsBookingId, null);
    assert.deepEqual(state.outcomes[0][4], {
      status: "reconciliation_required",
      failureCode: "PMS_INVALID_CONFIRMATION",
    });
  }
});
