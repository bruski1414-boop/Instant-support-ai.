"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { persistVerifiedPaymentEvent, PaymentPersistenceError } = require("../payment-lifecycle-persistence");

const event = {
  eventId: "evt_synthetic_001",
  checkoutId: "checkout_synthetic_001",
  bookingIntentId: "intent_synthetic_001",
  merchantAccountId: "merchant_hotel_a",
  amountMinor: 60000,
  currency: "EUR",
  status: "succeeded",
  occurredAt: "2026-12-02T11:59:59.000Z",
};
const rawBody = Buffer.from('{"synthetic":true}');
function fakeDb({ duplicate = false, mismatch = false, bookingState = "payment_pending", failAudit = false } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (failAudit && sql.startsWith("INSERT INTO audit_logs")) throw new Error("synthetic audit failure");
      if (sql.startsWith("INSERT INTO payment_webhook_events")) {
        return duplicate ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [{ id: "event-row" }] };
      }
      if (sql.startsWith("SELECT payload_sha256")) {
        return { rowCount: 1, rows: [{ payload_sha256: crypto.createHash("sha256").update(rawBody).digest("hex"), status: "processed" }] };
      }
      if (sql.startsWith("SELECT bi.id AS booking_intent_id")) {
        return mismatch ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [{
          booking_intent_id: event.bookingIntentId,
          booking_state: bookingState,
          deposit_amount_minor: "60000",
          booking_currency: "EUR",
          checkout_attempt_id: "attempt-001",
          expected_amount_minor: "60000",
          checkout_currency: "EUR",
          merchant_account_id: "merchant_hotel_a",
          checkout_status: "pending",
        }] };
      }
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return { calls, get released() { return released; }, db: { async connect() { return client; } } };
}

test("persists a verified exact-deposit event and advances only to payment_verified", async () => {
  const fake = fakeDb();
  const result = await persistVerifiedPaymentEvent({
    db: fake.db, organizationId: "hotel-a", provider: "paydemo",
    event, rawBody, now: new Date("2026-12-02T12:00:00.000Z"),
  });
  assert.deepEqual(result, { accepted: true, duplicate: false, bookingState: "payment_verified" });
  assert.ok(fake.calls.some(x => x.sql.startsWith("UPDATE booking_intents SET state=$1")));
  assert.ok(fake.calls.some(x => x.sql.startsWith("UPDATE payment_checkout_attempts SET status=$1")));
  assert.ok(fake.calls.some(x => x.sql.startsWith("INSERT INTO audit_logs")));
  assert.ok(fake.calls.some(x => x.sql === "COMMIT"));
  assert.equal(fake.released, true);
});

test("same event ID and same raw-body digest is idempotent", async () => {
  const fake = fakeDb({ duplicate: true });
  const result = await persistVerifiedPaymentEvent({
    db: fake.db, organizationId: "hotel-a", provider: "paydemo", event, rawBody,
  });
  assert.deepEqual(result, { accepted: true, duplicate: true, status: "processed" });
  assert.equal(fake.calls.some(x => x.sql.startsWith("SELECT bi.id AS booking_intent_id")), false);
});

test("does not transition when checkout cannot be matched to this tenant", async () => {
  const fake = fakeDb({ mismatch: true });
  const result = await persistVerifiedPaymentEvent({
    db: fake.db, organizationId: "hotel-a", provider: "paydemo", event, rawBody,
  });
  assert.equal(result.accepted, false);
  assert.equal(fake.calls.some(x => x.sql.startsWith("UPDATE booking_intents SET state=$1")), false);
});

test("does not transition a booking that is not payment_pending", async () => {
  const fake = fakeDb({ bookingState: "awaiting_payment" });
  const result = await persistVerifiedPaymentEvent({
    db: fake.db, organizationId: "hotel-a", provider: "paydemo", event, rawBody,
  });
  assert.equal(result.reason, "booking_not_awaiting_payment");
  assert.equal(fake.calls.some(x => x.sql.startsWith("UPDATE booking_intents SET state=$1")), false);
});

test("rejects missing cryptographically verified evidence before database access", async () => {
  const fake = fakeDb();
  await assert.rejects(
    persistVerifiedPaymentEvent({ db: fake.db, organizationId: "hotel-a", provider: "paydemo", event: { ...event, amountMinor: "60000" }, rawBody }),
    error => error instanceof PaymentPersistenceError && error.code === "INVALID_VERIFIED_EVENT",
  );
  assert.equal(fake.calls.length, 0);
});

test("rejects missing, ambiguous, or non-canonical event timestamps before database access", async () => {
  for (const occurredAt of [undefined, "2026-12-02", "2026-12-02T12:00:00Z", "2026-02-30T12:00:00.000Z", "0000-01-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"]) {
    const fake = fakeDb();
    const invalidEvent = { ...event };
    if (occurredAt === undefined) delete invalidEvent.occurredAt;
    else invalidEvent.occurredAt = occurredAt;
    await assert.rejects(
      persistVerifiedPaymentEvent({
        db: fake.db, organizationId: "hotel-a", provider: "paydemo",
        event: invalidEvent, rawBody,
      }),
      error => error instanceof PaymentPersistenceError && error.code === "INVALID_VERIFIED_EVENT",
    );
    assert.equal(fake.calls.length, 0);
  }
});

test("rejects reuse of an event ID with a different raw-body digest", async () => {
  const fake = fakeDb({ duplicate: true });
  await assert.rejects(
    persistVerifiedPaymentEvent({
      db: fake.db, organizationId: "hotel-a", provider: "paydemo",
      event, rawBody: Buffer.from('{"synthetic":false}'),
    }),
    error => error instanceof PaymentPersistenceError && error.code === "PAYMENT_EVENT_CONFLICT",
  );
  assert.ok(fake.calls.some(x => x.sql === "ROLLBACK"));
});


test("rolls back payment and checkout transitions when the audit write fails", async () => {
  const fake = fakeDb({ failAudit: true });
  await assert.rejects(
    persistVerifiedPaymentEvent({
      db: fake.db, organizationId: "hotel-a", provider: "paydemo", event, rawBody,
    }),
    /synthetic audit failure/,
  );
  assert.ok(fake.calls.some(x => x.sql.startsWith("UPDATE booking_intents SET state=$1")));
  assert.ok(fake.calls.some(x => x.sql.startsWith("UPDATE payment_checkout_attempts SET status=$1")));
  assert.ok(fake.calls.some(x => x.sql === "ROLLBACK"));
  assert.equal(fake.calls.some(x => x.sql === "COMMIT"), false);
  assert.equal(fake.released, true);
});
