"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeBookingRecord,
  createBookingRecord,
  recordVerifiedDeposit,
  loadVerifiedBookingForPms,
  recordReconciledPmsOutcome,
  recordReconciledPmsOutcomeByIdempotencyKey,
} = require("../booking-repository");

function validInput(overrides = {}) {
  return {
    checkIn: "2027-03-10",
    checkOut: "2027-03-12",
    guest: { name: "Alex Guest", phone: "+66812345678", email: "alex@example.test" },
    roomTypeId: "ocean-villa",
    guestCount: 2,
    currency: "THB",
    totalAmountMinor: 250001,
    idempotencyKey: "booking_req_12345",
    ...overrides,
  };
}

function fakeDb(options = {}) {
  const bookings = new Map();
  const byId = new Map();
  const events = new Map();
  let nextId = 1;
  const client = {
    async query(sql, p = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO hotel_bookings")) {
        const key = p[0] + ":" + p[1];
        if (bookings.has(key)) return { rowCount: 0, rows: [] };
        const row = {
          id: "booking-" + nextId++, organization_id: p[0], idempotency_key: p[1],
          guest_name: p[2], guest_phone: p[3], guest_email: p[4],
          check_in: p[5], check_out: p[6], room_type_id: p[7], guest_count: p[8],
          currency: p[9], total_amount_minor: String(p[10]), deposit_amount_minor: String(p[11]),
          balance_amount_minor: String(p[12]), state: "awaiting_payment",
        };
        bookings.set(key, row); byId.set(row.id, row);
        return { rowCount: 1, rows: [{ id: row.id, state: row.state }] };
      }
      if (sql.startsWith("SELECT id,guest_name")) {
        const row = bookings.get(p[0] + ":" + p[1]);
        return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
      }
      if (sql.startsWith("INSERT INTO payment_webhook_events")) {
        const key = p[0] + ":" + p[1] + ":" + p[2];
        if (events.has(key)) return { rowCount: 0, rows: [] };
        events.set(key, { payload_sha256: p[3], status: "received" });
        return { rowCount: 1, rows: [{ id: "event-" + events.size }] };
      }
      if (sql.startsWith("SELECT payload_sha256")) {
        const event = events.get(p[0] + ":" + p[1] + ":" + p[2]);
        return { rowCount: event ? 1 : 0, rows: event ? [event] : [] };
      }
      if (sql.startsWith("SELECT id,state,deposit_amount_minor")) {
        const row = byId.get(p[0]);
        return { rowCount: row && row.organization_id === p[1] ? 1 : 0, rows: row && row.organization_id === p[1] ? [row] : [] };
      }
      if (sql.startsWith("SELECT id FROM hotel_bookings WHERE organization_id=$1 AND payment_provider=$2 AND payment_provider_payment_id=$3 AND id<>$4")) {
        const row = [...byId.values()].find(x => x.organization_id === p[0] && x.payment_provider === p[1] && x.payment_provider_payment_id === p[2] && x.id !== p[3]);
        return { rowCount: row ? 1 : 0, rows: row ? [{ id: row.id }] : [] };
      }
      if (sql.startsWith("SELECT id FROM hotel_bookings WHERE organization_id=$1 AND payment_provider")) {
        const row = byId.get(p[3]);
        return { rowCount: row && row.payment_provider === p[1] && row.payment_provider_payment_id === p[2] ? 1 : 0, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='payment_verified'")) {
        if (options.paymentBookingUpdateRows === 0) return { rowCount: 0, rows: [] };
        const row = byId.get(p[0]);
        Object.assign(row, { state: "payment_verified", payment_provider: p[2], payment_provider_payment_id: p[3] });
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE payment_webhook_events SET status=")) return { rowCount: 1, rows: [] };
      throw new Error("Unexpected SQL in fake database: " + sql);
    },
    release() {},
  };
  return { bookings, events, async connect() { return client; } };
}

test("normalizes a booking and calculates the exact 50 percent deposit", () => {
  const value = normalizeBookingRecord(validInput());
  assert.equal(value.depositAmountMinor, 125001);
  assert.equal(value.balanceAmountMinor, 125000);
  assert.equal(value.currency, "THB");
});

test("rejects invalid guest, date, currency and idempotency data", () => {
  assert.throws(() => normalizeBookingRecord(validInput({ currency: "THB!" })), e => e.code === "INVALID_BOOKING_RECORD");
  assert.throws(() => normalizeBookingRecord(validInput({ checkOut: "2027-03-09" })), e => e.code === "INVALID_DATE_RANGE");
  assert.throws(() => normalizeBookingRecord(validInput({ idempotencyKey: "x" })), e => e.code === "INVALID_BOOKING_RECORD");
  assert.throws(() => normalizeBookingRecord(validInput({ guest: { name: "A", phone: "123" } })), e => e.code === "INVALID_GUEST_NAME");
});

test("creates tenant-scoped booking records idempotently", async () => {
  const db = fakeDb();
  const first = await createBookingRecord(db, "hotel-a", validInput());
  const repeat = await createBookingRecord(db, "hotel-a", validInput());
  const otherTenant = await createBookingRecord(db, "hotel-b", validInput());
  assert.equal(first.created, true);
  assert.equal(repeat.created, false);
  assert.equal(repeat.bookingId, first.bookingId);
  assert.equal(otherTenant.created, true);
  assert.notEqual(otherTenant.bookingId, first.bookingId);
  await assert.rejects(
    () => createBookingRecord(db, "hotel-a", validInput({ totalAmountMinor: 300000 })),
    e => e.code === "BOOKING_IDEMPOTENCY_COLLISION"
  );
});

test("accepts a verified exact deposit and makes duplicate webhook delivery harmless", async () => {
  const db = fakeDb();
  const booking = await createBookingRecord(db, "hotel-a", validInput());
  const event = {
    signatureVerified: true,
    eventId: "evt_deposit_123",
    bookingId: booking.bookingId,
    paymentId: "pay_123",
    amountMinor: 125001,
    currency: "THB",
    status: "succeeded",
  };
  const first = await recordVerifiedDeposit(db, "hotel-a", "testpay", event);
  const duplicate = await recordVerifiedDeposit(db, "hotel-a", "testpay", event);
  assert.deepEqual(first, { accepted: true, duplicate: false, state: "payment_verified" });
  assert.deepEqual(duplicate, { accepted: false, duplicate: true, state: "already_processed" });
});

test("rejects reuse of one provider payment reference across two hotel bookings", async () => {
  const db = fakeDb();
  const firstBooking = await createBookingRecord(db, "hotel-a", validInput({ idempotencyKey: "booking_req_first123" }));
  const secondBooking = await createBookingRecord(db, "hotel-a", validInput({ idempotencyKey: "booking_req_second123" }));
  const event = {
    signatureVerified: true, eventId: "evt_first_payment_123",
    bookingId: firstBooking.bookingId, paymentId: "pay_reused_123",
    amountMinor: 125001, currency: "THB", status: "succeeded",
  };
  assert.equal((await recordVerifiedDeposit(db, "hotel-a", "testpay", event)).state, "payment_verified");
  await assert.rejects(
    () => recordVerifiedDeposit(db, "hotel-a", "testpay", {
      ...event, eventId: "evt_replay_to_other_booking_123",
      bookingId: secondBooking.bookingId,
    }),
    error => error.code === "PAYMENT_REFERENCE_REUSED"
  );
  assert.equal(db.bookings.get("hotel-a:booking_req_second123").state, "awaiting_payment");
});

test("normalizes payment event identifiers before deduplication", async () => {
  const db = fakeDb();
  const booking = await createBookingRecord(db, "hotel-a", validInput());
  const event = {
    signatureVerified: true,
    eventId: " evt_trimmed_123 ",
    bookingId: ` ${booking.bookingId} `,
    paymentId: " pay_trimmed_123 ",
    amountMinor: 125001,
    currency: " thb ",
    status: "succeeded",
  };
  const result = await recordVerifiedDeposit(db, "hotel-a", "testpay", event);
  assert.equal(result.state, "payment_verified");
  const duplicate = await recordVerifiedDeposit(db, "hotel-a", "testpay", {
    ...event, eventId: "evt_trimmed_123", bookingId: booking.bookingId,
    paymentId: "pay_trimmed_123", currency: "THB",
  });
  assert.equal(duplicate.duplicate, true);
});

test("rejects payment events without verified signatures or matching tenant bookings", async () => {
  const db = fakeDb();
  const booking = await createBookingRecord(db, "hotel-a", validInput());
  const base = {
    eventId: "evt_deposit_456", bookingId: booking.bookingId,
    paymentId: "pay_456", amountMinor: 125001, currency: "THB", status: "succeeded",
  };
  await assert.rejects(() => recordVerifiedDeposit(db, "hotel-a", "testpay", {
    ...base, signatureVerified: false,
  }), e => e.code === "INVALID_VERIFIED_PAYMENT_EVENT");
  await assert.rejects(() => recordVerifiedDeposit(db, "hotel-b", "testpay", {
    ...base, signatureVerified: true,
  }), e => e.code === "BOOKING_NOT_FOUND");
});


test("loads PMS booking and payment evidence only from the tenant-scoped persisted row", async () => {
  const calls = [];
  const db = { async query(sql, params) {
    calls.push({ sql, params });
    return { rowCount: 1, rows: [{
      id: "booking-verified-1", state: "payment_verified",
      idempotency_key: "booking_req_12345", guest_name: "Alex Guest",
      guest_phone: "+66812345678", guest_email: "alex@example.test",
      check_in: "2027-03-10", check_out: "2027-03-12",
      room_type_id: "ocean-villa", guest_count: 2, currency: "THB",
      total_amount_minor: "250001", deposit_amount_minor: "125001",
      payment_provider: "testpay", payment_provider_payment_id: "pay_persisted_123",
      payment_verified_at: "2026-11-28T10:00:00.000Z",
    }] };
  } };
  const stored = await loadVerifiedBookingForPms(db, "hotel-a", "booking-verified-1");
  assert.deepEqual(calls[0].params, ["booking-verified-1", "hotel-a"]);
  assert.equal(stored.booking.totalAmountMinor, 250001);
  assert.equal(stored.booking.depositAmountMinor, 125001);
  assert.equal(stored.booking.guest.name, "Alex Guest");
  assert.equal(stored.paymentEvidence.providerPaymentId, "pay_persisted_123");
  assert.equal(stored.paymentEvidence.amountMinor, 125001);
  assert.equal(stored.paymentProvider, "testpay");
});

test("refuses to load a booking for PMS when persisted payment is not verified", async () => {
  const db = { async query() {
    return { rowCount: 1, rows: [{
      id: "booking-pending-1", state: "booking_pending",
      payment_provider: "testpay", payment_provider_payment_id: "pay_123",
      payment_verified_at: "2026-11-28T10:00:00.000Z",
    }] };
  } };
  await assert.rejects(
    () => loadVerifiedBookingForPms(db, "hotel-a", "booking-pending-1"),
    e => e.code === "PAYMENT_NOT_VERIFIED"
  );
});


function reconciliationDb(overrides = {}) {
  const booking = {
    id: "booking-reconcile-1",
    state: "booking_pending",
    pms_provider: "hotelpms",
    pms_booking_id: "reservation-123",
    ...overrides.booking,
  };
  const attempt = {
    provider: "hotelpms",
    status: "pending",
    pms_booking_id: "reservation-123",
    ...overrides.attempt,
  };
  const updates = [];
  const client = {
    async query(sql, params = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT id,state,pms_provider,pms_booking_id")) {
        const tenantMatches = params[1] === "hotel-a" && params[0] === booking.id;
        return { rowCount: tenantMatches ? 1 : 0, rows: tenantMatches ? [booking] : [] };
      }
      if (sql.startsWith("SELECT provider,status,pms_booking_id")) {
        return { rowCount: 1, rows: [attempt] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET last_error_code='pms_lookup_not_found'")) {
        updates.push("not_found");
        booking.last_error_code = "pms_lookup_not_found";
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='confirmed'")) {
        updates.push("booking");
        booking.state = "confirmed";
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='confirmed'")) {
        updates.push("attempt");
        attempt.status = "confirmed";
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected reconciliation SQL: " + sql);
    },
    release() {},
  };
  return { booking, attempt, updates, async connect() { return client; } };
}

test("reconciles a matching pending PMS reservation only after authoritative confirmation", async () => {
  const db = reconciliationDb();
  const result = await recordReconciledPmsOutcome(db, "hotel-a", "booking-reconcile-1", "hotelpms", {
    bookingId: "reservation-123", status: "confirmed",
  });
  assert.deepEqual(result, { state: "confirmed", duplicate: false });
  assert.equal(db.booking.state, "confirmed");
  assert.equal(db.attempt.status, "confirmed");
  assert.deepEqual(db.updates, ["booking", "attempt"]);
});

test("keeps a matching PMS reservation pending when lookup is still pending", async () => {
  const db = reconciliationDb();
  const result = await recordReconciledPmsOutcome(db, "hotel-a", "booking-reconcile-1", "hotelpms", {
    bookingId: "reservation-123", status: "pending",
  });
  assert.deepEqual(result, { state: "booking_pending", duplicate: false, lookupStatus: "pending" });
  assert.equal(db.booking.state, "booking_pending");
  assert.deepEqual(db.updates, []);
});

test("refuses PMS reconciliation across tenants or mismatched provider references", async () => {
  const db = reconciliationDb();
  await assert.rejects(
    () => recordReconciledPmsOutcome(db, "hotel-b", "booking-reconcile-1", "hotelpms", {
      bookingId: "reservation-123", status: "confirmed",
    }),
    error => error.code === "BOOKING_NOT_FOUND"
  );
  await assert.rejects(
    () => recordReconciledPmsOutcome(db, "hotel-a", "booking-reconcile-1", "otherpms", {
      bookingId: "reservation-123", status: "confirmed",
    }),
    error => error.code === "PMS_RECONCILIATION_MISMATCH"
  );
  await assert.rejects(
    () => recordReconciledPmsOutcome(db, "hotel-a", "booking-reconcile-1", "hotelpms", {
      bookingId: "different-reservation", status: "confirmed",
    }),
    error => error.code === "PMS_RECONCILIATION_MISMATCH"
  );
  assert.deepEqual(db.updates, []);
});

test("does not reconcile unverified statuses or malformed PMS references", async () => {
  const db = reconciliationDb();
  await assert.rejects(
    () => recordReconciledPmsOutcome(db, "hotel-a", "booking-reconcile-1", "hotelpms", {
      bookingId: "reservation-123", status: "cancelled",
    }),
    error => error.code === "INVALID_PMS_RECONCILIATION"
  );
  await assert.rejects(
    () => recordReconciledPmsOutcome(db, "hotel-a", "booking-reconcile-1", "hotelpms", {
      bookingId: "bad\nreference", status: "confirmed",
    }),
    error => error.code === "INVALID_PMS_REFERENCE"
  );
  assert.deepEqual(db.updates, []);
});


test("PMS not-found lookup stays pending and records manual-review reason without resubmitting", async () => {
  const db = reconciliationDb();
  const result = await recordReconciledPmsOutcome(db, "hotel-a", "booking-reconcile-1", "hotelpms", {
    bookingId: "reservation-123", status: "not_found",
  });
  assert.deepEqual(result, { state: "booking_pending", duplicate: false, lookupStatus: "not_found" });
  assert.equal(db.booking.state, "booking_pending");
  assert.equal(db.booking.last_error_code, "pms_lookup_not_found");
  assert.deepEqual(db.updates, ["not_found"]);
  assert.equal(db.attempt.status, "pending");
});


function keyReconciliationDb(overrides = {}) {
  const booking = {
    id: "booking-key-1",
    state: "booking_pending",
    pms_provider: "hotelpms",
    pms_booking_id: null,
    idempotency_key: "booking_req_12345",
    ...overrides.booking,
  };
  const attempt = {
    provider: "hotelpms",
    status: "pending",
    pms_booking_id: null,
    ...overrides.attempt,
  };
  const updates = [];
  const client = {
    async query(sql, params = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT id,state,pms_provider,pms_booking_id,idempotency_key")) {
        const match = params[0] === booking.id && params[1] === "hotel-a";
        return { rowCount: match ? 1 : 0, rows: match ? [booking] : [] };
      }
      if (sql.startsWith("SELECT provider,status,pms_booking_id")) {
        return { rowCount: 1, rows: [attempt] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET state='confirmed'")) {
        updates.push("booking_confirmed");
        booking.state = "confirmed";
        booking.pms_booking_id = params[3];
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='confirmed'")) {
        updates.push("attempt_confirmed");
        attempt.status = "confirmed";
        attempt.pms_booking_id = params[2];
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET pms_booking_id=")) {
        updates.push("booking_reference_stored");
        booking.pms_booking_id = params[3];
        booking.last_error_code = "pms_lookup_pending_by_key";
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_pms_booking_attempts SET status='pending',pms_booking_id=")) {
        updates.push("attempt_reference_stored");
        attempt.status = "pending";
        attempt.pms_booking_id = params[2];
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith("UPDATE hotel_bookings SET last_error_code='pms_lookup_not_found_by_key'")) {
        updates.push("not_found");
        booking.last_error_code = "pms_lookup_not_found_by_key";
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected idempotency-key reconciliation SQL: " + sql);
    },
    release() {},
  };
  return { booking, attempt, updates, async connect() { return client; } };
}

test("reconciles a reference-free PMS attempt by its exact original key", async () => {
  const db = keyReconciliationDb();
  const result = await recordReconciledPmsOutcomeByIdempotencyKey(
    db, "hotel-a", "booking-key-1", "hotelpms",
    { idempotencyKey: "booking_req_12345", bookingId: "reservation-key-1", status: "confirmed" }
  );
  assert.deepEqual(result, { state: "confirmed", duplicate: false, lookupStatus: "confirmed" });
  assert.equal(db.booking.state, "confirmed");
  assert.equal(db.booking.pms_booking_id, "reservation-key-1");
  assert.equal(db.attempt.status, "confirmed");
  assert.deepEqual(db.updates, ["booking_confirmed", "attempt_confirmed"]);
});

test("reconciles a crash-left started PMS attempt using read-only idempotency lookup", async () => {
  const db = keyReconciliationDb({ attempt: { status: "started" } });
  const result = await recordReconciledPmsOutcomeByIdempotencyKey(
    db, "hotel-a", "booking-key-1", "hotelpms",
    { idempotencyKey: "booking_req_12345", bookingId: "reservation-after-crash", status: "confirmed" }
  );
  assert.deepEqual(result, { state: "confirmed", duplicate: false, lookupStatus: "confirmed" });
  assert.equal(db.booking.state, "confirmed");
  assert.equal(db.booking.pms_booking_id, "reservation-after-crash");
  assert.equal(db.attempt.status, "confirmed");
});

test("stores a recovered pending PMS reference without confirming the booking", async () => {
  const db = keyReconciliationDb();
  const result = await recordReconciledPmsOutcomeByIdempotencyKey(
    db, "hotel-a", "booking-key-1", "hotelpms",
    { idempotencyKey: "booking_req_12345", bookingId: "reservation-key-2", status: "pending" }
  );
  assert.deepEqual(result, { state: "booking_pending", duplicate: false, lookupStatus: "pending", referenceStored: true });
  assert.equal(db.booking.state, "booking_pending");
  assert.equal(db.booking.pms_booking_id, "reservation-key-2");
  assert.equal(db.attempt.pms_booking_id, "reservation-key-2");
  assert.equal(db.attempt.status, "pending");
  assert.deepEqual(db.updates, ["booking_reference_stored", "attempt_reference_stored"]);
});

test("a not-found key lookup stays pending and never invokes reservation creation", async () => {
  const db = keyReconciliationDb();
  const result = await recordReconciledPmsOutcomeByIdempotencyKey(
    db, "hotel-a", "booking-key-1", "hotelpms",
    { idempotencyKey: "booking_req_12345", bookingId: "", status: "not_found" }
  );
  assert.deepEqual(result, { state: "booking_pending", duplicate: false, lookupStatus: "not_found", referenceStored: false });
  assert.equal(db.booking.state, "booking_pending");
  assert.equal(db.booking.pms_booking_id, null);
  assert.equal(db.booking.last_error_code, "pms_lookup_not_found_by_key");
  assert.deepEqual(db.updates, ["not_found"]);
});

test("refuses cross-tenant, wrong-key, wrong-provider and pre-existing-reference recovery", async () => {
  const db = keyReconciliationDb();
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(db, "hotel-b", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "BOOKING_NOT_FOUND"
  );
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(db, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_DIFFERENT", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "PMS_RECONCILIATION_MISMATCH"
  );
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(db, "hotel-a", "booking-key-1", "otherpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "PMS_RECONCILIATION_MISMATCH"
  );
  const withReference = keyReconciliationDb({ booking: { pms_booking_id: "existing-reference" } });
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(withReference, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "PMS_RECONCILIATION_MISMATCH"
  );
});

test("rejects an empty-string legacy PMS reference instead of treating it as absent", async () => {
  const db = keyReconciliationDb({ booking: { pms_booking_id: "" } });
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(db, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "PMS_RECONCILIATION_MISMATCH"
  );
  assert.deepEqual(db.updates, []);
});

test("refuses key-based recovery for a completed attempt or one with an existing reference", async () => {
  const completed = keyReconciliationDb({ attempt: { status: "confirmed" } });
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(completed, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "PMS_ATTEMPT_NOT_RECONCILABLE"
  );
  const otherProvider = keyReconciliationDb({ attempt: { provider: "otherpms" } });
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(otherProvider, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "PMS_ATTEMPT_NOT_RECONCILABLE"
  );
  const attemptHasReference = keyReconciliationDb({ attempt: { pms_booking_id: "already-linked" } });
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(attemptHasReference, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "PMS_ATTEMPT_NOT_RECONCILABLE"
  );
  assert.deepEqual(completed.updates, []);
  assert.deepEqual(otherProvider.updates, []);
  assert.deepEqual(attemptHasReference.updates, []);
});

test("rejects malformed idempotency keys and untrusted PMS statuses", async () => {
  const db = keyReconciliationDb();
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(db, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "bad key", bookingId: "reservation-1", status: "confirmed",
    }),
    error => error.code === "INVALID_PMS_RECONCILIATION"
  );
  await assert.rejects(
    () => recordReconciledPmsOutcomeByIdempotencyKey(db, "hotel-a", "booking-key-1", "hotelpms", {
      idempotencyKey: "booking_req_12345", bookingId: "reservation-1", status: "cancelled",
    }),
    error => error.code === "INVALID_PMS_RECONCILIATION"
  );
  assert.deepEqual(db.updates, []);
});


test("rejects a succeeded payment with an amount different from the exact deposit", async () => {
  const db = fakeDb();
  const booking = await createBookingRecord(db, "hotel-a", validInput());
  await assert.rejects(
    () => recordVerifiedDeposit(db, "hotel-a", "testpay", {
      signatureVerified: true,
      eventId: "evt_wrong_amount_123",
      bookingId: booking.bookingId,
      paymentId: "pay_wrong_amount",
      amountMinor: 125000,
      currency: "THB",
      status: "succeeded",
    }),
    error => error.code === "PAYMENT_AMOUNT_MISMATCH" && error.status === 409,
  );
  assert.equal(db.bookings.get("hotel-a:" + "booking_req_12345").state, "awaiting_payment");
});

test("rejects a succeeded payment in a different currency even when its numeric amount matches", async () => {
  const db = fakeDb();
  const booking = await createBookingRecord(db, "hotel-a", validInput());
  await assert.rejects(
    () => recordVerifiedDeposit(db, "hotel-a", "testpay", {
      signatureVerified: true,
      eventId: "evt_wrong_currency_123",
      bookingId: booking.bookingId,
      paymentId: "pay_wrong_currency",
      amountMinor: 125001,
      currency: "USD",
      status: "succeeded",
    }),
    error => error.code === "PAYMENT_AMOUNT_MISMATCH" && error.status === 409,
  );
  assert.equal(db.bookings.get("hotel-a:" + "booking_req_12345").state, "awaiting_payment");
});


test("rejects reuse of a payment event ID with altered payment details", async () => {
  const db = fakeDb();
  const booking = await createBookingRecord(db, "hotel-a", validInput());
  const event = {
    signatureVerified: true,
    eventId: "evt_collision_123",
    bookingId: booking.bookingId,
    paymentId: "pay_collision_123",
    amountMinor: 125001,
    currency: "THB",
    status: "succeeded",
  };
  await recordVerifiedDeposit(db, "hotel-a", "testpay", event);
  await assert.rejects(
    () => recordVerifiedDeposit(db, "hotel-a", "testpay", {
      ...event,
      amountMinor: 250002,
    }),
    error => error.code === "PAYMENT_EVENT_ID_COLLISION" && error.status === 409,
  );
});


test("does not report a verified deposit when the booking payment update affects no row", async () => {
  const db = fakeDb({ paymentBookingUpdateRows: 0 });
  const booking = await createBookingRecord(db, "hotel-a", validInput());
  await assert.rejects(
    () => recordVerifiedDeposit(db, "hotel-a", "testpay", {
      signatureVerified: true,
      eventId: "evt_persist_failure_123",
      bookingId: booking.bookingId,
      paymentId: "pay_persist_failure_123",
      amountMinor: 125001,
      currency: "THB",
      status: "succeeded",
    }),
    error => error.code === "PAYMENT_VERIFICATION_PERSISTENCE_FAILED"
  );
  assert.equal(db.bookings.get("hotel-a:booking_req_12345").state, "awaiting_payment");
});


test("PMS submission claim allows only one concurrent attempt for a booking", async () => {
  const attempts = new Set();
  const bookingStates = new Map([
    ["hotel-a:booking-1", "payment_verified"],
    ["hotel-b:booking-1", "payment_verified"],
  ]);
  const db = {
    async connect() {
      return {
        async query(sql, params = []) {
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
          if (sql.includes("SELECT state FROM hotel_bookings")) {
            const state = bookingStates.get(params[1] + ":" + params[0]);
            return { rowCount: state ? 1 : 0, rows: state ? [{ state }] : [] };
          }
          if (sql.startsWith("UPDATE hotel_bookings SET state='booking_pending',pms_provider")) { return { rowCount: 1, rows: [] }; }
          if (sql.startsWith("INSERT INTO hotel_pms_booking_attempts")) {
            const key = params[0] + ":" + params[1];
            if (attempts.has(key)) return { rowCount: 0, rows: [] };
            attempts.add(key);
            return { rowCount: 1, rows: [{ booking_id: params[1] }] };
          }
          throw new Error("Unexpected SQL in PMS claim test: " + sql);
        },
        release() {},
      };
    },
  };

  const { claimPmsBookingAttempt } = require("../booking-repository");
  const claims = await Promise.all([
    claimPmsBookingAttempt(db, "hotel-a", "booking-1", "hotelpms"),
    claimPmsBookingAttempt(db, "hotel-a", "booking-1", "hotelpms"),
  ]);
  assert.equal(claims.filter(result => result.claimed).length, 1);
  assert.equal(claims.filter(result => !result.claimed).length, 1);
  const otherTenant = await claimPmsBookingAttempt(db, "hotel-b", "booking-1", "hotelpms");
  assert.equal(otherTenant.claimed, true);
  assert.equal(attempts.size, 2);
});

test("PMS submission claim rejects bookings that are not payment verified", async () => {
  const db = {
    async connect() {
      return {
        async query(sql) {
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
          if (sql.includes("SELECT state FROM hotel_bookings")) {
            return { rowCount: 1, rows: [{ state: "booking_pending" }] };
          }
          throw new Error("A PMS attempt must not be inserted for a pending booking.");
        },
        release() {},
      };
    },
  };
  const { claimPmsBookingAttempt } = require("../booking-repository");
  await assert.rejects(
    () => claimPmsBookingAttempt(db, "hotel-a", "booking-1", "hotelpms"),
    error => error.code === "PAYMENT_NOT_VERIFIED" && error.status === 409,
  );
});
