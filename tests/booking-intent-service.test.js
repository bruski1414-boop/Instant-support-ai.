"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBookingIntentFromLiveAvailability } = require("../booking-intent-service");
const now = new Date();
const input = {
  checkIn: "2027-01-10", checkOut: "2027-01-13",
  guest: { name: "Synthetic Guest", phone: "+447700900123", email: "guest@example.test" },
  roomTypeId: "deluxe-king", guestCount: 2, roomCount: 1, idempotencyKey: "booking_service_key_01",
  guestConfirmed: true,
};
function makeDb(connection = { mode: "production", status: "connected", encrypted_credentials: "ciphertext" }) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id,provider,request_sha256")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO booking_intents")) return { rowCount: 1, rows: [{
        id: "intent-service-1", provider: "livepms", state: "awaiting_payment", currency: "EUR",
        total_amount_minor: "240000", deposit_amount_minor: "120000",
        balance_amount_minor: "120000", created_at: now.toISOString(),
      }] };
      return { rowCount: 1, rows: [] };
    },
    release() {},
  };
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      return connection ? { rowCount: 1, rows: [connection] } : { rowCount: 0, rows: [] };
    },
    async connect() { return client; },
  };
}
function deps(rows = [{
  roomTypeId: "deluxe-king", roomTypeName: "Deluxe King", currency: "EUR",
  totalAmountMinor: 240000, availableUnits: 4,
}]) {
  const seen = [];
  return {
    seen,
    pmsCredentialVault: { decrypt(value) { seen.push(["decrypt", value]); return { accessToken: "server-secret" }; } },
    pmsRegistry: { async getAvailability(provider, dates, context) {
      seen.push(["availability", provider, dates, context]); return rows;
    } },
  };
}
test("uses encrypted hotel credentials and live PMS quote, never client price fields", async () => {
  const db = makeDb(); const d = deps();
  const result = await createBookingIntentFromLiveAvailability({
    db, ...d, organizationId: "hotel-a", actorUserId: "staff-1", provider: "livepms",
    input: { ...input, totalAmountMinor: 1, currency: "USD" }, now,
  });
  assert.equal(result.totalAmountMinor, 240000);
  assert.equal(result.depositAmountMinor, 120000);
  assert.equal(result.currency, "EUR");
  assert.equal(d.seen[0][0], "decrypt");
  assert.equal(d.seen[1][0], "availability");
  assert.equal(d.seen[1][3].credentials.accessToken, "server-secret");
  assert.ok(db.calls.some(x => x.sql.startsWith("INSERT INTO booking_intents")));
  assert.ok(db.calls.some(x => x.sql.startsWith("INSERT INTO audit_logs")));
});
test("fails closed when the hotel PMS connection is not connected", async () => {
  const db = makeDb({ mode: "production", status: "pending_authorization", encrypted_credentials: "ciphertext" });
  const d = deps();
  await assert.rejects(
    createBookingIntentFromLiveAvailability({ db, ...d, organizationId: "hotel-a", provider: "livepms", input, now }),
    error => error.code === "PMS_CONNECTION_NOT_READY" && error.status === 409,
  );
  assert.equal(d.seen.length, 0);
});
test("fails closed when PMS does not return one matching room quote", async () => {
  const db = makeDb(); const d = deps([]);
  await assert.rejects(
    createBookingIntentFromLiveAvailability({ db, ...d, organizationId: "hotel-a", provider: "livepms", input, now }),
    error => error.code === "ROOM_AVAILABILITY_UNVERIFIED" && error.status === 409,
  );
  assert.equal(db.calls.some(x => x.sql.startsWith("INSERT INTO booking_intents")), false);
});
test("allows two guests to share one available room", async () => {
  const db = makeDb(); const d = deps([{ roomTypeId: "deluxe-king", roomTypeName: "Deluxe King", currency: "EUR", totalAmountMinor: 240000, availableUnits: 1 }]);
  const result = await createBookingIntentFromLiveAvailability({ db, ...d, organizationId: "hotel-a", provider: "livepms", input, now });
  assert.equal(result.state, "awaiting_payment");
});
test("rejects inventory below the requested room count", async () => {
  const db = makeDb(); const d = deps([{
    roomTypeId: "deluxe-king", roomTypeName: "Deluxe King", currency: "EUR",
    totalAmountMinor: 240000, availableUnits: 1,
  }]);
  await assert.rejects(
    createBookingIntentFromLiveAvailability({ db, ...d, organizationId: "hotel-a", provider: "livepms", input: { ...input, roomCount: 2 }, now }),
    error => error.code === "ROOM_NOT_AVAILABLE" && error.status === 409,
  );
});
test("requires guest confirmation before contacting PMS", async () => {
  const db = makeDb(); const d = deps();
  await assert.rejects(
    createBookingIntentFromLiveAvailability({ db, ...d, organizationId: "hotel-a", provider: "livepms", input: { ...input, guestConfirmed: false }, now }),
    error => error.code === "GUEST_CONFIRMATION_REQUIRED" && error.status === 409,
  );
  assert.equal(d.seen.length, 0);
});
