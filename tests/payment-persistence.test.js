"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeBookingIntent, createBookingIntent, ensurePaymentSchema } = require("../payment-persistence");


test("payment schema enforces the rounded-up 50 percent deposit at database level", async () => {
  const statements = [];
  await ensurePaymentSchema({ async query(sql) { statements.push(sql); return { rowCount: 0, rows: [] }; } });
  assert.ok(statements.some(sql => sql.includes("booking_intents_deposit_half_check") &&
    sql.includes("NOT VALID") &&
    sql.includes("(total_amount_minor / 2) + (total_amount_minor % 2)")));
  assert.ok(statements.some(sql => sql === "ALTER TABLE booking_intents VALIDATE CONSTRAINT booking_intents_deposit_half_check"));
});

test("payment schema does not add a duplicate constraint and still validates an existing one", async () => {
  const statements = [];
  await ensurePaymentSchema({
    async query(sql) {
      statements.push(sql);
      if (sql.includes("FROM pg_constraint")) return { rowCount: 1, rows: [{ convalidated: false }] };
      return { rowCount: 0, rows: [] };
    },
  });
  assert.equal(statements.some(sql => sql.startsWith("ALTER TABLE booking_intents ADD CONSTRAINT")), false);
  assert.ok(statements.includes("ALTER TABLE booking_intents VALIDATE CONSTRAINT booking_intents_deposit_half_check"));
});

test("payment schema skips a redundant scan when the constraint is already validated", async () => {
  const statements = [];
  await ensurePaymentSchema({
    async query(sql) {
      statements.push(sql);
      if (sql.includes("FROM pg_constraint")) return { rowCount: 1, rows: [{ convalidated: true }] };
      return { rowCount: 0, rows: [] };
    },
  });
  assert.equal(statements.some(sql => sql.startsWith("ALTER TABLE booking_intents ADD CONSTRAINT")), false);
  assert.equal(statements.includes("ALTER TABLE booking_intents VALIDATE CONSTRAINT booking_intents_deposit_half_check"), false);
});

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

test("booking intent creation scopes idempotency to the hotel and returns the original record for an identical retry", async () => {
  const organizationId = "11111111-1111-4111-8111-111111111111";
  let storedHash;
  const db = {
    async query(sql, params) {
      assert.equal(params[0], organizationId, "every booking lookup must include the tenant ID");
      if (sql.includes("INSERT INTO booking_intents")) {
        storedHash = params[11];
        return { rowCount: 1, rows: [{ id: "22222222-2222-4222-8222-222222222222", state: "awaiting_payment", deposit_amount_minor: "50001", currency: "THB" }] };
      }
      throw new Error("Unexpected query on first insert");
    },
  };
  const created = await createBookingIntent(db, organizationId, valid());
  assert.equal(created.duplicate, false);
  assert.equal(created.id, "22222222-2222-4222-8222-222222222222");
  assert.equal(typeof storedHash, "string");
  assert.equal(storedHash.length, 64);

  const retryDb = {
    async query(sql, params) {
      assert.equal(params[0], organizationId, "idempotency lookup must remain tenant-scoped");
      if (sql.includes("INSERT INTO booking_intents")) return { rowCount: 0, rows: [] };
      if (sql.includes("SELECT id,state,deposit_amount_minor,currency,request_sha256")) {
        assert.equal(params[1], valid().idempotencyKey);
        return { rowCount: 1, rows: [{
          id: "22222222-2222-4222-8222-222222222222",
          state: "awaiting_payment",
          deposit_amount_minor: "50001",
          currency: "THB",
          request_sha256: storedHash,
        }] };
      }
      throw new Error("Unexpected query during retry");
    },
  };
  const retried = await createBookingIntent(retryDb, organizationId, valid());
  assert.equal(retried.duplicate, true);
  assert.equal(retried.id, created.id);
  assert.equal(Object.hasOwn(retried, "request_sha256"), false);
});

test("booking intent idempotency rejects reuse of a key with different guest or stay details", async () => {
  const organizationId = "33333333-3333-4333-8333-333333333333";
  const db = {
    async query(sql, params) {
      assert.equal(params[0], organizationId);
      if (sql.includes("INSERT INTO booking_intents")) return { rowCount: 0, rows: [] };
      if (sql.includes("SELECT id,state,deposit_amount_minor,currency,request_sha256")) {
        return { rowCount: 1, rows: [{
          id: "44444444-4444-4444-8444-444444444444",
          state: "awaiting_payment",
          deposit_amount_minor: "50001",
          currency: "THB",
          request_sha256: "a".repeat(64),
        }] };
      }
      throw new Error("Unexpected query");
    },
  };
  await assert.rejects(
    createBookingIntent(db, organizationId, { ...valid(), guestName: "Different Guest" }),
    error => error.code === "BOOKING_IDEMPOTENCY_CONFLICT" && error.status === 409,
  );
});

