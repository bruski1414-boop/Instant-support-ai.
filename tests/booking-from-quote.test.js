"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { BOOKING_SCHEMA, createBookingRecordFromQuote } = require("../booking-repository");

const QUOTE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_QUOTE = "22222222-2222-4222-8222-222222222222";
const CONVERSATION_ID = "33333333-3333-4333-8333-333333333333";
const CONVERSATION_TOKEN = "C".repeat(43);
const CONVERSATION_TOKEN_HASH = crypto.createHash("sha256").update(CONVERSATION_TOKEN).digest("hex");
const request = (overrides = {}) => ({
  quoteId: QUOTE_ID,
  idempotencyKey: "guest_booking_12345",
  quoteAccepted: true,
  guest: { name: "Alex Guest", phone: "+66812345678", email: "alex@example.test" },
  ...overrides,
});

function fixture({ quote = {}, tenant = "hotel-a" } = {}) {
  const state = {
    tenant,
    consumed: false,
    expired: false,
    stale: false,
    bookings: new Map(),
    attributionEvents: [],
    auditEvents: [],
    conversation: { id: CONVERSATION_ID, tenant, tokenHash: CONVERSATION_TOKEN_HASH },
    calls: [],
    quote: {
      id: QUOTE_ID,
      room_type_id: "ocean-villa",
      check_in: "2027-03-10",
      check_out: "2027-03-12",
      guest_count: 2,
      currency: "THB",
      amount_minor: "250001",
      available_units: 1,
      ...quote,
    },
  };
  const client = {
    async query(sql, params = []) {
      state.calls.push({ sql, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT pg_advisory_xact_lock")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT id FROM conversations WHERE")) {
        if (params[0] !== state.conversation.id || params[1] !== state.conversation.tenant || params[2] !== state.conversation.tokenHash) {
          return { rowCount: 0, rows: [] };
        }
        return { rowCount: 1, rows: [{ id: state.conversation.id }] };
      }
      if (sql.startsWith("SELECT id,quote_id")) {
        const row = state.bookings.get(params[0] + ":" + params[1]);
        return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
      }
      if (sql.startsWith("SELECT id,room_type_id")) {
        if (params[1] !== state.tenant || params[0] !== state.quote.id || state.consumed || state.expired || state.stale) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [state.quote] };
      }
      if (sql.startsWith("UPDATE hotel_availability_quotes")) {
        if (params[1] !== state.tenant || params[0] !== state.quote.id || state.consumed) return { rowCount: 0, rows: [] };
        state.consumed = true;
        return { rowCount: 1, rows: [{ id: state.quote.id }] };
      }
      if (sql.startsWith("INSERT INTO hotel_bookings")) {
        const row = {
          id: "booking-" + (state.bookings.size + 1),
          conversation_id: params[1],
          quote_id: params[2],
          guest_name: params[4],
          guest_phone: params[5],
          guest_email: params[6],
          state: "awaiting_payment",
          total_amount_minor: String(params[12]),
          deposit_amount_minor: String(params[13]),
        };
        state.bookings.set(params[0] + ":" + params[3], row);
        return { rowCount: 1, rows: [{ id: row.id, state: row.state }] };
      }
      if (sql.startsWith("INSERT INTO booking_attribution_events")) {
        state.attributionEvents.push({ organization_id: params[0], booking_id: params[1], conversation_id: params[2], event_type: "conversation_linked", source: "guest_booking_request" });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("INSERT INTO audit_logs")) {
        state.auditEvents.push({ organization_id: params[0], action: "booking.conversation_linked", target_id: params[1] });
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() {},
  };
  return { state, db: { async connect() { return client; } } };
}

test("booking schema upgrades existing hotel booking tables with quote acceptance evidence", () => {
  const acceptanceTimestamp = BOOKING_SCHEMA.find(statement =>
    statement === "ALTER TABLE hotel_bookings ADD COLUMN IF NOT EXISTS quote_accepted_at TIMESTAMPTZ"
  );
  const acceptanceVersion = BOOKING_SCHEMA.find(statement =>
    statement === "ALTER TABLE hotel_bookings ADD COLUMN IF NOT EXISTS quote_acceptance_version TEXT"
  );
  assert.ok(acceptanceTimestamp, "existing bookings receive the quote acceptance timestamp column");
  assert.ok(acceptanceVersion, "existing bookings receive the quote acceptance version column");
  assert.ok(BOOKING_SCHEMA.indexOf(acceptanceTimestamp) > BOOKING_SCHEMA.findIndex(statement => statement.startsWith("CREATE TABLE IF NOT EXISTS hotel_bookings")));
});

test("booking schema adds tenant-bound conversation links, immutable attribution history and provider confirmation time", () => {
  assert.ok(BOOKING_SCHEMA.some(statement => statement.includes("ADD COLUMN IF NOT EXISTS conversation_id UUID")));
  assert.ok(BOOKING_SCHEMA.some(statement => statement.includes("hotel_bookings_conversation_tenant_fk")));
  assert.ok(BOOKING_SCHEMA.some(statement => statement.includes("booking_attribution_events")));
  assert.ok(BOOKING_SCHEMA.some(statement => statement.includes("veyra_guard_booking_attribution_event")));
  assert.ok(BOOKING_SCHEMA.some(statement => statement.includes("veyra_stamp_booking_confirmed_at")));
});

test("creates a booking from the saved quote and ignores client-supplied commercial fields", async () => {
  const notAccepted = fixture();
  await assert.rejects(
    () => createBookingRecordFromQuote(notAccepted.db, "hotel-a", request({ quoteAccepted: false })),
    error => error.code === "QUOTE_ACCEPTANCE_REQUIRED"
  );
  assert.equal(notAccepted.state.calls.some(x => x.sql.startsWith("INSERT INTO hotel_bookings")), false);

  const f = fixture();
  const result = await createBookingRecordFromQuote(f.db, "hotel-a", request({
    roomTypeId: "attacker-room",
    checkIn: "2030-01-01",
    checkOut: "2030-01-02",
    guestCount: 19,
    currency: "USD",
    totalAmountMinor: 1,
  }));
  assert.equal(result.created, true);
  assert.equal(result.state, "awaiting_payment");
  assert.equal(result.currency, "THB");
  assert.equal(result.totalAmountMinor, 250001);
  assert.equal(result.depositAmountMinor, 125001);
  assert.equal(result.balanceAmountMinor, 125000);
  assert.equal(f.state.consumed, true);
  const insert = f.state.calls.find(x => x.sql.startsWith("INSERT INTO hotel_bookings"));
  assert.equal(insert.params[7], "2027-03-10");
  assert.equal(insert.params[8], "2027-03-12");
  assert.equal(insert.params[9], "ocean-villa");
  assert.equal(insert.params[10], 2);
  assert.equal(insert.params[11], "THB");
  assert.equal(insert.params[12], 250001);
  assert.match(insert.sql, /quote_accepted_at,quote_acceptance_version/);
  assert.match(insert.sql, /now\(\),'guest-quote-v1'/);
});

test("scopes quote lookup to the hotel and rejects a quote from another tenant", async () => {
  const f = fixture();
  await assert.rejects(
    () => createBookingRecordFromQuote(f.db, "hotel-b", request()),
    error => error.code === "QUOTE_INVALID_OR_EXPIRED"
  );
  const lookup = f.state.calls.find(x => x.sql.startsWith("SELECT id,room_type_id"));
  assert.deepEqual(lookup.params, [QUOTE_ID, "hotel-b"]);
  assert.equal(f.state.consumed, false);
});

test("does not reuse expired, consumed or zero-availability quotes", async () => {
  for (const quote of [{ available_units: 0 }, { amount_minor: "0" }]) {
    const f = fixture({ quote });
    await assert.rejects(
      () => createBookingRecordFromQuote(f.db, "hotel-a", request()),
      error => error.code === "INVALID_STORED_QUOTE"
    );
    assert.equal(f.state.consumed, false);
  }
  const f = fixture();
  f.state.consumed = true;
  await assert.rejects(
    () => createBookingRecordFromQuote(f.db, "hotel-a", request()),
    error => error.code === "QUOTE_INVALID_OR_EXPIRED"
  );
  const expired = fixture();
  expired.state.expired = true;
  await assert.rejects(
    () => createBookingRecordFromQuote(expired.db, "hotel-a", request()),
    error => error.code === "QUOTE_INVALID_OR_EXPIRED"
  );
  const stale = fixture();
  stale.state.stale = true;
  await assert.rejects(
    () => createBookingRecordFromQuote(stale.db, "hotel-a", request()),
    error => error.code === "QUOTE_INVALID_OR_EXPIRED"
  );
});

test("same idempotency key and same quote returns existing booking without consuming twice", async () => {
  const f = fixture();
  const first = await createBookingRecordFromQuote(f.db, "hotel-a", request());
  const row = f.state.bookings.get("hotel-a:guest_booking_12345");
  const second = await createBookingRecordFromQuote(f.db, "hotel-a", request());
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.bookingId, row.id);
  assert.equal(f.state.calls.filter(x => x.sql.startsWith("UPDATE hotel_availability_quotes")).length, 1);
});

test("links a booking request only after tenant-scoped guest-token verification and audits once", async () => {
  const f = fixture();
  const linkedRequest = request({ conversationId: CONVERSATION_ID, conversationToken: CONVERSATION_TOKEN });
  const first = await createBookingRecordFromQuote(f.db, "hotel-a", linkedRequest);
  assert.equal(first.created, true);
  assert.equal(first.conversationLinked, true);
  const tokenLookup = f.state.calls.find(x => x.sql.startsWith("SELECT id FROM conversations WHERE"));
  assert.equal(tokenLookup.params[0], CONVERSATION_ID);
  assert.equal(tokenLookup.params[1], "hotel-a");
  assert.equal(tokenLookup.params[2], CONVERSATION_TOKEN_HASH);
  assert.equal(tokenLookup.params.includes(CONVERSATION_TOKEN), false);
  const insert = f.state.calls.find(x => x.sql.startsWith("INSERT INTO hotel_bookings"));
  assert.equal(insert.params[1], CONVERSATION_ID);
  assert.equal(insert.params.includes(CONVERSATION_TOKEN), false);
  assert.equal(f.state.attributionEvents.length, 1);
  assert.equal(f.state.auditEvents.length, 1);

  const replay = await createBookingRecordFromQuote(f.db, "hotel-a", linkedRequest);
  assert.equal(replay.created, false);
  assert.equal(replay.conversationLinked, true);
  assert.equal(f.state.attributionEvents.length, 1, "an idempotent retry must not create another link event");
});

test("booking conversation linkage rejects missing, invalid and cross-tenant guest tokens", async () => {
  const missing = fixture();
  await assert.rejects(
    () => createBookingRecordFromQuote(missing.db, "hotel-a", request({ conversationId: CONVERSATION_ID })),
    error => error.code === "INVALID_BOOKING_CONVERSATION"
  );
  const wrong = fixture();
  await assert.rejects(
    () => createBookingRecordFromQuote(wrong.db, "hotel-a", request({ conversationId: CONVERSATION_ID, conversationToken: "D".repeat(43) })),
    error => error.code === "BOOKING_CONVERSATION_NOT_FOUND"
  );
  const crossTenant = fixture();
  await assert.rejects(
    () => createBookingRecordFromQuote(crossTenant.db, "hotel-b", request({ conversationId: CONVERSATION_ID, conversationToken: CONVERSATION_TOKEN })),
    error => error.code === "BOOKING_CONVERSATION_NOT_FOUND"
  );
  assert.equal(wrong.state.consumed, false);
  assert.equal(crossTenant.state.consumed, false);
});

test("an idempotency key cannot be rebound to a different conversation", async () => {
  const f = fixture();
  await createBookingRecordFromQuote(f.db, "hotel-a", request());
  await assert.rejects(
    () => createBookingRecordFromQuote(f.db, "hotel-a", request({ conversationId: CONVERSATION_ID, conversationToken: CONVERSATION_TOKEN })),
    error => error.code === "BOOKING_IDEMPOTENCY_COLLISION"
  );
});

test("rejects reuse of an idempotency key for different guest or quote", async () => {
  const f = fixture();
  await createBookingRecordFromQuote(f.db, "hotel-a", request());
  await assert.rejects(
    () => createBookingRecordFromQuote(f.db, "hotel-a", request({ quoteId: OTHER_QUOTE })),
    error => error.code === "BOOKING_IDEMPOTENCY_COLLISION"
  );
  await assert.rejects(
    () => createBookingRecordFromQuote(f.db, "hotel-a", request({ guest: { name: "Other Guest", phone: "+66812345678" } })),
    error => error.code === "BOOKING_IDEMPOTENCY_COLLISION"
  );
});
