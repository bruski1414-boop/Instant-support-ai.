"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { persistBookingIntent } = require("../booking-intent-persistence");
const { hashGuestBookingAccessToken } = require("../guest-booking-access");
const now = new Date();
const input = {
  checkIn: "2027-01-10", checkOut: "2027-01-13",
  guest: { name: "Synthetic Guest", phone: "+447700900123", email: "guest@example.test" },
  roomTypeId: "deluxe-king", guestCount: 2, roomCount: 1, currency: "EUR",
  idempotencyKey: "booking_test_key_001", guestConfirmed: true,
};
const quote = {
  roomTypeId: "deluxe-king", currency: "EUR", totalAmountMinor: 120000,
  available: true, checkedAt: new Date(now.getTime() - 30000).toISOString(),
};
function makeDb(existing = null) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id,provider,request_sha256")) return existing ? { rowCount: 1, rows: [existing] } : { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO booking_intents")) return { rowCount: 1, rows: [{
        id: "intent-001", provider: "sandbox", state: "awaiting_payment", currency: "EUR",
        total_amount_minor: "120000", deposit_amount_minor: "60000",
        balance_amount_minor: "60000", created_at: now.toISOString(),
      }] };
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return { calls, get released() { return released; }, db: { async connect() { return client; } } };
}
function hashDetails() {
  const details = {
    checkIn: "2027-01-10", checkOut: "2027-01-13",
    guest: { name: "Synthetic Guest", phone: "+447700900123", email: "guest@example.test" },
    roomTypeId: "deluxe-king", guestCount: 2, roomCount: 1, currency: "EUR",
    totalAmountMinor: 120000, depositAmountMinor: 60000, balanceAmountMinor: 60000,
  };
  return crypto.createHash("sha256").update(JSON.stringify({ provider: "sandbox", details })).digest("hex");
}
test("persists a confirmed intent with a 50% deposit split", async () => {
  const fake = makeDb();
  const result = await persistBookingIntent({ db: fake.db, organizationId: "hotel-a", provider: "sandbox", idempotencyKey: input.idempotencyKey, input, verifiedQuote: quote, now });
  assert.equal(result.state, "awaiting_payment");
  assert.equal(result.totalAmountMinor, 120000);
  assert.equal(result.depositAmountMinor, 60000);
  assert.equal(result.balanceAmountMinor, 60000);
  assert.equal(result.duplicate, false);
  assert.ok(fake.calls.some(x => x.sql.includes("pg_advisory_xact_lock")));
  assert.ok(fake.calls.some(x => x.sql.startsWith("INSERT INTO booking_intents")));
  assert.ok(fake.calls.some(x => x.sql.startsWith("INSERT INTO audit_logs")));
  assert.ok(fake.calls.some(x => x.sql === "COMMIT"));
  assert.equal(fake.released, true);
});
test("returns the original intent on an identical retry", async () => {
  const fake = makeDb({
    id: "intent-existing", provider: "sandbox", request_sha256: hashDetails(),
    state: "awaiting_payment", currency: "EUR", total_amount_minor: "120000",
    deposit_amount_minor: "60000", balance_amount_minor: "60000", created_at: now.toISOString(),
  });
  const result = await persistBookingIntent({ db: fake.db, organizationId: "hotel-a", provider: "sandbox", idempotencyKey: input.idempotencyKey, input, verifiedQuote: quote, now });
  assert.equal(result.id, "intent-existing");
  assert.equal(result.duplicate, true);
  assert.equal(fake.calls.some(x => x.sql.startsWith("INSERT INTO booking_intents")), false);
});
test("rejects an idempotency key reused for different details", async () => {
  const fake = makeDb({
    id: "intent-existing", provider: "sandbox", request_sha256: "different-hash",
    state: "awaiting_payment", currency: "EUR", total_amount_minor: "120000",
    deposit_amount_minor: "60000", balance_amount_minor: "60000", created_at: now.toISOString(),
  });
  await assert.rejects(
    persistBookingIntent({ db: fake.db, organizationId: "hotel-a", provider: "sandbox", idempotencyKey: input.idempotencyKey, input, verifiedQuote: quote, now }),
    error => error.code === "IDEMPOTENCY_KEY_REUSED" && error.status === 409,
  );
  assert.ok(fake.calls.some(x => x.sql === "ROLLBACK"));
});
test("rejects stale availability and missing guest confirmation before database access", async () => {
  const fake = makeDb();
  await assert.rejects(
    persistBookingIntent({ db: fake.db, organizationId: "hotel-a", provider: "sandbox", idempotencyKey: input.idempotencyKey, input, verifiedQuote: { ...quote, checkedAt: new Date(now.getTime() - 3600000).toISOString() }, now }),
    error => error.code === "AVAILABILITY_NOT_VERIFIED",
  );
  await assert.rejects(
    persistBookingIntent({ db: fake.db, organizationId: "hotel-a", provider: "sandbox", idempotencyKey: input.idempotencyKey, input: { ...input, guestConfirmed: false }, verifiedQuote: quote, now }),
    error => error.code === "GUEST_CONFIRMATION_REQUIRED",
  );
  assert.equal(fake.calls.length, 0);
});

test("public booking stores only a hash of its guest access token", async () => {
  const fake = makeDb();
  const result = await persistBookingIntent({ db: fake.db, organizationId: "hotel-a",
    provider: "sandbox", idempotencyKey: input.idempotencyKey, input, verifiedQuote: quote,
    publicGuestAccess: true, now });
  assert.match(result.guestAccessToken, /^[A-Za-z0-9_-]{43}$/);
  const insert = fake.calls.find(x => x.sql.startsWith("INSERT INTO booking_intents"));
  assert.equal(insert.params[9], hashGuestBookingAccessToken(result.guestAccessToken));
  assert.notEqual(insert.params[9], result.guestAccessToken);
});

test("public idempotent retry rotates the guest access token hash", async () => {
  const fake = makeDb({
    id: "intent-existing", provider: "sandbox", request_sha256: hashDetails(),
    state: "awaiting_payment", currency: "EUR", total_amount_minor: "120000",
    deposit_amount_minor: "60000", balance_amount_minor: "60000", created_at: now.toISOString(),
  });
  const result = await persistBookingIntent({ db: fake.db, organizationId: "hotel-a",
    provider: "sandbox", idempotencyKey: input.idempotencyKey, input, verifiedQuote: quote,
    publicGuestAccess: true, now });
  const rotation = fake.calls.find(x => x.sql.startsWith("UPDATE booking_intents SET guest_access_token_sha256"));
  assert.ok(rotation);
  assert.equal(rotation.params[0], hashGuestBookingAccessToken(result.guestAccessToken));
  assert.equal(result.duplicate, true);
});
