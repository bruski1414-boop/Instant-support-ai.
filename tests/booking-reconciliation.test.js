"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBookingReconciliationService } = require("../booking-reconciliation");

function fixture({ reference = "pms-ref-1", state = "booking_pending", organizationId = "hotel-a" } = {}) {
  const calls = [];
  const db = {
    async query(sql, params) {
      calls.push({ sql, params });
      return {
        rowCount: 1,
        rows: [{
          id: "booking-1", state, pms_provider: "mews",
          pms_booking_id: reference, idempotency_key: "booking_req_12345",
        }],
      };
    },
  };
  return { db, calls };
}

test("staff reconciliation uses the persisted PMS reference and confirms only after persistence", async () => {
  const { db } = fixture();
  let lookupArgs;
  let persistedArgs;
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: {
      async getBookingStatus(provider, input, context) {
        const key = { reservationReference: input.bookingId };
        lookupArgs = { provider, key, context };
        return { bookingId: "pms-ref-1", status: "confirmed" };
      },
    },
    async persistByReference(...args) {
      persistedArgs = args;
      return { state: "confirmed", duplicate: false };
    },
  });
  const result = await reconcile({
    actor: { role: "staff", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  });
  assert.deepEqual(lookupArgs, {
    provider: "mews", key: { reservationReference: "pms-ref-1" },
    context: { organizationId: "hotel-a" },
  });
  assert.equal(persistedArgs[1], "hotel-a");
  assert.equal(persistedArgs[2], "booking-1");
  assert.deepEqual(persistedArgs[4], { status: "confirmed", bookingId: "pms-ref-1" });
  assert.equal(result.confirmed, true);
  assert.equal(result.state, "confirmed");
});

test("pending PMS lookup remains pending for staff review", async () => {
  const { db } = fixture();
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: { async getBookingStatus() { return { bookingId: "pms-ref-1", status: "pending" }; } },
    async persistByReference() { return { state: "booking_pending", lookupStatus: "pending" }; },
  });
  const result = await reconcile({
    actor: { role: "admin", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  });
  assert.equal(result.confirmed, false);
  assert.equal(result.requiresStaffReview, true);
  assert.equal(result.state, "booking_pending");
});

test("not-found lookup does not retry PMS reservation creation", async () => {
  const { db } = fixture();
  let createCalls = 0;
  let persisted;
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: {
      async getBookingStatus() { return { bookingId: "pms-ref-1", status: "not_found" }; },
      async createBooking() { createCalls += 1; },
    },
    async persistByReference(...args) {
      persisted = args[4];
      return { state: "booking_pending", lookupStatus: "not_found" };
    },
  });
  const result = await reconcile({
    actor: { role: "owner", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  });
  assert.deepEqual(persisted, { status: "not_found", bookingId: "pms-ref-1" });
  assert.equal(createCalls, 0);
  assert.equal(result.confirmed, false);
});

test("reference-free timeout is looked up only by the original idempotency key", async () => {
  const { db } = fixture({ reference: null });
  let lookupKey;
  let persistenceInput;
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: {
      async getBookingByIdempotencyKey(_provider, input) {
        const key = { idempotencyKey: input.idempotencyKey };
        lookupKey = key;
        return { status: "confirmed", bookingId: "mews-recovered-9" };
      },
    },
    async persistByIdempotencyKey(...args) {
      persistenceInput = args[4];
      return { state: "confirmed", duplicate: false };
    },
  });
  const result = await reconcile({
    actor: { role: "staff", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  });
  assert.deepEqual(lookupKey, { idempotencyKey: "booking_req_12345" });
  assert.deepEqual(persistenceInput, {
    status: "confirmed", bookingId: "mews-recovered-9",
    idempotencyKey: "booking_req_12345",
  });
  assert.equal(result.confirmed, true);
});

test("reference-free not-found lookup persists no invented PMS reference", async () => {
  const { db } = fixture({ reference: null });
  let persistenceInput;
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: { async getBookingByIdempotencyKey() { return { bookingId: "", status: "not_found" }; } },
    async persistByIdempotencyKey(...args) {
      persistenceInput = args[4];
      return { state: "booking_pending", lookupStatus: "not_found" };
    },
  });
  await reconcile({
    actor: { role: "staff", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  });
  assert.deepEqual(persistenceInput, {
    status: "not_found", bookingId: undefined,
    idempotencyKey: "booking_req_12345",
  });
});

test("lookup outage stays pending and never confirms", async () => {
  const { db } = fixture();
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: { async getBookingStatus() { throw new Error("network timeout"); } },
  });
  const result = await reconcile({
    actor: { role: "staff", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  });
  assert.equal(result.state, "booking_pending");
  assert.equal(result.confirmed, false);
  assert.equal(result.reason, "pms_lookup_unavailable");
});

test("viewer and cross-tenant staff are denied before the PMS is queried", async () => {
  const { db, calls } = fixture();
  let lookupCalls = 0;
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: { async getBookingStatus() { lookupCalls += 1; return { bookingId: "pms-ref-1", status: "confirmed" }; } },
  });
  await assert.rejects(() => reconcile({
    actor: { role: "viewer", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  }), error => error.code === "BOOKING_RECONCILIATION_FORBIDDEN");
  await assert.rejects(() => reconcile({
    actor: { role: "staff", organizationId: "hotel-b" },
    organizationId: "hotel-a", bookingId: "booking-1",
  }), error => error.code === "BOOKING_RECONCILIATION_FORBIDDEN");
  assert.equal(calls.length, 0);
  assert.equal(lookupCalls, 0);
});

test("booking lookup is tenant-scoped and missing bookings never reach PMS", async () => {
  const db = {
    async query(sql, params) {
      assert.match(sql, /id=\$1 AND organization_id=\$2/);
      assert.deepEqual(params, ["booking-1", "hotel-a"]);
      return { rowCount: 0, rows: [] };
    },
  };
  let lookupCalls = 0;
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: { async getBookingStatus() { lookupCalls += 1; return { bookingId: "pms-ref-1", status: "confirmed" }; } },
  });
  await assert.rejects(() => reconcile({
    actor: { role: "staff", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  }), error => error.code === "BOOKING_NOT_FOUND");
  assert.equal(lookupCalls, 0);
});

test("non-pending booking cannot be reconciled", async () => {
  const { db } = fixture({ state: "confirmed" });
  let lookupCalls = 0;
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: { async getBookingStatus() { lookupCalls += 1; return { bookingId: "pms-ref-1", status: "confirmed" }; } },
  });
  await assert.rejects(() => reconcile({
    actor: { role: "staff", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  }), error => error.code === "BOOKING_NOT_RECONCILABLE");
  assert.equal(lookupCalls, 0);
});

test("duplicate confirmed reconciliation is safe when repository reports an idempotent result", async () => {
  const { db } = fixture();
  const reconcile = createBookingReconciliationService({
    db,
    pmsRegistry: { async getBookingStatus() { return { bookingId: "pms-ref-1", status: "confirmed" }; } },
    async persistByReference() { return { state: "confirmed", duplicate: true }; },
  });
  const result = await reconcile({
    actor: { role: "staff", organizationId: "hotel-a" },
    organizationId: "hotel-a", bookingId: "booking-1",
  });
  assert.equal(result.confirmed, true);
  assert.equal(result.duplicate, true);
});
