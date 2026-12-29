"use strict";

const crypto = require("node:crypto");
const { PmsIntegrationError } = require("./pms-integration");

const PAYMENT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS booking_intents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    guest_name TEXT NOT NULL CHECK (char_length(guest_name) BETWEEN 2 AND 120),
    guest_phone TEXT NOT NULL CHECK (guest_phone ~ '^\\+[1-9][0-9]{7,14}$'),
    check_in DATE NOT NULL,
    check_out DATE NOT NULL CHECK (check_out > check_in),
    room_type_id TEXT NOT NULL CHECK (char_length(room_type_id) BETWEEN 1 AND 120),
    guest_count INTEGER NOT NULL CHECK (guest_count BETWEEN 1 AND 20),
    total_amount_minor BIGINT NOT NULL CHECK (total_amount_minor > 0),
    deposit_amount_minor BIGINT NOT NULL CHECK (deposit_amount_minor > 0 AND deposit_amount_minor <= total_amount_minor),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 100),
    request_sha256 CHAR(64) NOT NULL,
    state TEXT NOT NULL DEFAULT 'awaiting_payment'
      CHECK (state IN ('awaiting_payment','payment_pending','payment_verified','booking_pending','confirmed','payment_failed','booking_failed','cancelled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (organization_id, id),
    UNIQUE (organization_id, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS booking_intents_org_state_idx
    ON booking_intents(organization_id, state, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS payment_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    external_event_id TEXT NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 200),
    payment_id TEXT NOT NULL CHECK (char_length(payment_id) BETWEEN 1 AND 200),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    payload_sha256 CHAR(64) NOT NULL,
    provider_occurred_at TIMESTAMPTZ,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    UNIQUE (organization_id, provider, external_event_id),
    UNIQUE (organization_id, provider, payment_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_events_org_time_idx
    ON payment_events(organization_id, received_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS payment_events_org_booking_provider_payment_key
    ON payment_events(organization_id, booking_id, provider, payment_id)`,
  `CREATE TABLE IF NOT EXISTS payment_refund_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    external_event_id TEXT NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 200),
    refund_id TEXT NOT NULL CHECK (char_length(refund_id) BETWEEN 1 AND 200),
    payment_id TEXT NOT NULL CHECK (char_length(payment_id) BETWEEN 1 AND 200),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
    provider_occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, booking_id, provider, payment_id)
      REFERENCES payment_events(organization_id, booking_id, provider, payment_id) ON DELETE CASCADE,
    UNIQUE (organization_id, provider, external_event_id),
    UNIQUE (organization_id, provider, refund_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_refund_events_org_booking_time_idx
    ON payment_refund_events(organization_id, booking_id, provider_occurred_at DESC)`,
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function recordVerifiedRefund(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.refundId,1,200) ||
      !requiredText(evidence.paymentId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !Number.isSafeInteger(evidence.amountMinor) || evidence.amountMinor <= 0 ||
      !/^[A-Z]{3}$/.test(evidence.currency || "") || !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_REFUND_EVENT", "Verified refund evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,refundId:evidence.refundId,paymentId:evidence.paymentId,
    bookingId:evidence.bookingId,amountMinor:evidence.amountMinor,currency:evidence.currency,
    status:evidence.status,occurredAt:evidence.occurredAt,
  })).digest("hex");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const original = await client.query(
      `SELECT id,amount_minor,currency FROM payment_events
       WHERE organization_id=$1 AND booking_id=$2 AND provider=$3 AND payment_id=$4
         AND provider_occurred_at IS NOT NULL FOR UPDATE`,
      [organizationId,evidence.bookingId,provider,evidence.paymentId],
    );
    if (!original.rowCount) {
      throw new PmsIntegrationError("ORIGINAL_PAYMENT_NOT_FOUND", "The original verified payment could not be found for this hotel and booking.", 404);
    }
    if (original.rows[0].currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("REFUND_CURRENCY_MISMATCH", "The refund currency does not match the original payment.", 409);
    }
    const prior = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (prior.rowCount) {
      if (prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_EVENT_ID_COLLISION", "The provider reused a refund event ID with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const priorRefund = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND refund_id=$3",
      [organizationId,provider,evidence.refundId],
    );
    if (priorRefund.rowCount) {
      if (priorRefund.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "The provider reused a refund reference with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const totals = await client.query(
      `SELECT COALESCE(SUM(amount_minor),0)::text AS refunded_minor
       FROM payment_refund_events
       WHERE organization_id=$1 AND provider=$2 AND payment_id=$3`,
      [organizationId,provider,evidence.paymentId],
    );
    const alreadyRefunded = Number(totals.rows[0].refunded_minor);
    const originalAmount = Number(original.rows[0].amount_minor);
    if (!Number.isSafeInteger(alreadyRefunded) || !Number.isSafeInteger(originalAmount) ||
        !Number.isSafeInteger(alreadyRefunded + evidence.amountMinor) ||
        alreadyRefunded + evidence.amountMinor > originalAmount) {
      throw new PmsIntegrationError("REFUND_EXCEEDS_ORIGINAL_PAYMENT", "The refund exceeds the remaining amount of the original payment.", 409);
    }
    await client.query(
      `INSERT INTO payment_refund_events
        (organization_id,booking_id,provider,external_event_id,refund_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.refundId,evidence.paymentId,
        evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "This refund reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  const refundResult = await db.query(
    `SELECT provider,external_event_id,refund_id,payment_id,amount_minor,currency,
            provider_occurred_at,received_at
       FROM payment_refund_events
      WHERE organization_id=$1 AND booking_id=$2
      ORDER BY provider_occurred_at ASC,id ASC`,
    [organizationId,bookingId],
  );
  const refunds = refundResult.rows.map(row => ({
    provider:row.provider,
    eventId:row.external_event_id,
    refundId:row.refund_id,
    paymentId:row.payment_id,
    amountMinor:Number(row.amount_minor),
    currency:row.currency.trim(),
    occurredAt:new Date(row.provider_occurred_at).toISOString(),
    receivedAt:new Date(row.received_at).toISOString(),
  }));
  const refundedMinor = refunds.reduce((sum, refund) => {
    if (!Number.isSafeInteger(refund.amountMinor) || !Number.isSafeInteger(sum + refund.amountMinor)) {
      throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "The refund total exceeds the supported reporting range.", 500);
    }
    return sum + refund.amountMinor;
  },0);
  if (refundedMinor > verifiedDepositMinor) {
    throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "Refund evidence exceeds verified payment evidence.", 500);
  }
  const netPaidMinor = verifiedDepositMinor - refundedMinor;
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    refunds,
    refundedMinor,
    netPaidMinor,
    balanceDueMinor: Math.max(0, totalAmountMinor - netPaidMinor),
    payoutStatus: "not_tracked",
    refundsStatus: refunds.length ? "recorded" : "not_recorded",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  recordVerifiedRefund,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    external_event_id TEXT NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 200),
    refund_id TEXT NOT NULL CHECK (char_length(refund_id) BETWEEN 1 AND 200),
    payment_id TEXT NOT NULL CHECK (char_length(payment_id) BETWEEN 1 AND 200),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  recordVerifiedRefund,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    provider_occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, provider, payment_id)
      REFERENCES payment_events(organization_id, provider, payment_id) ON DELETE CASCADE,
    UNIQUE (organization_id, provider, external_event_id),
    UNIQUE (organization_id, provider, refund_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_refund_events_org_booking_idx
    ON payment_refund_events(organization_id, booking_id, provider_occurred_at DESC)`,
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    external_event_id TEXT NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 200),
    refund_id TEXT NOT NULL CHECK (char_length(refund_id) BETWEEN 1 AND 200),
    payment_id TEXT NOT NULL CHECK (char_length(payment_id) BETWEEN 1 AND 200),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function recordVerifiedRefund(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.refundId,1,200) ||
      !requiredText(evidence.paymentId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !Number.isSafeInteger(evidence.amountMinor) || evidence.amountMinor <= 0 ||
      !/^[A-Z]{3}$/.test(evidence.currency || "") || !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_REFUND_EVENT", "Verified refund evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,refundId:evidence.refundId,paymentId:evidence.paymentId,
    bookingId:evidence.bookingId,amountMinor:evidence.amountMinor,currency:evidence.currency,
    status:evidence.status,occurredAt:evidence.occurredAt,
  })).digest("hex");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const original = await client.query(
      `SELECT id,amount_minor,currency FROM payment_events
       WHERE organization_id=$1 AND booking_id=$2 AND provider=$3 AND payment_id=$4
         AND provider_occurred_at IS NOT NULL FOR UPDATE`,
      [organizationId,evidence.bookingId,provider,evidence.paymentId],
    );
    if (!original.rowCount) {
      throw new PmsIntegrationError("ORIGINAL_PAYMENT_NOT_FOUND", "The original verified payment could not be found for this hotel and booking.", 404);
    }
    if (original.rows[0].currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("REFUND_CURRENCY_MISMATCH", "The refund currency does not match the original payment.", 409);
    }
    const prior = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (prior.rowCount) {
      if (prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_EVENT_ID_COLLISION", "The provider reused a refund event ID with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const priorRefund = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND refund_id=$3",
      [organizationId,provider,evidence.refundId],
    );
    if (priorRefund.rowCount) {
      if (priorRefund.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "The provider reused a refund reference with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const totals = await client.query(
      `SELECT COALESCE(SUM(amount_minor),0)::text AS refunded_minor
       FROM payment_refund_events
       WHERE organization_id=$1 AND provider=$2 AND payment_id=$3`,
      [organizationId,provider,evidence.paymentId],
    );
    const alreadyRefunded = Number(totals.rows[0].refunded_minor);
    const originalAmount = Number(original.rows[0].amount_minor);
    if (!Number.isSafeInteger(alreadyRefunded) || !Number.isSafeInteger(originalAmount) ||
        !Number.isSafeInteger(alreadyRefunded + evidence.amountMinor) ||
        alreadyRefunded + evidence.amountMinor > originalAmount) {
      throw new PmsIntegrationError("REFUND_EXCEEDS_ORIGINAL_PAYMENT", "The refund exceeds the remaining amount of the original payment.", 409);
    }
    await client.query(
      `INSERT INTO payment_refund_events
        (organization_id,booking_id,provider,external_event_id,refund_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.refundId,evidence.paymentId,
        evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "This refund reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  const refundResult = await db.query(
    `SELECT provider,external_event_id,refund_id,payment_id,amount_minor,currency,
            provider_occurred_at,received_at
       FROM payment_refund_events
      WHERE organization_id=$1 AND booking_id=$2
      ORDER BY provider_occurred_at ASC,id ASC`,
    [organizationId,bookingId],
  );
  const refunds = refundResult.rows.map(row => ({
    provider:row.provider,
    eventId:row.external_event_id,
    refundId:row.refund_id,
    paymentId:row.payment_id,
    amountMinor:Number(row.amount_minor),
    currency:row.currency.trim(),
    occurredAt:new Date(row.provider_occurred_at).toISOString(),
    receivedAt:new Date(row.received_at).toISOString(),
  }));
  const refundedMinor = refunds.reduce((sum, refund) => {
    if (!Number.isSafeInteger(refund.amountMinor) || !Number.isSafeInteger(sum + refund.amountMinor)) {
      throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "The refund total exceeds the supported reporting range.", 500);
    }
    return sum + refund.amountMinor;
  },0);
  if (refundedMinor > verifiedDepositMinor) {
    throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "Refund evidence exceeds verified payment evidence.", 500);
  }
  const netPaidMinor = verifiedDepositMinor - refundedMinor;
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    refunds,
    refundedMinor,
    netPaidMinor,
    balanceDueMinor: Math.max(0, totalAmountMinor - netPaidMinor),
    payoutStatus: "not_tracked",
    refundsStatus: refunds.length ? "recorded" : "not_recorded",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  recordVerifiedRefund,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    external_event_id TEXT NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 200),
    refund_id TEXT NOT NULL CHECK (char_length(refund_id) BETWEEN 1 AND 200),
    payment_id TEXT NOT NULL CHECK (char_length(payment_id) BETWEEN 1 AND 200),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    provider_occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, provider, payment_id)
      REFERENCES payment_events(organization_id, provider, payment_id) ON DELETE CASCADE,
    UNIQUE (organization_id, provider, external_event_id),
    UNIQUE (organization_id, provider, refund_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_refund_events_org_booking_idx
    ON payment_refund_events(organization_id, booking_id, provider_occurred_at DESC)`,
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function recordVerifiedRefund(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.refundId,1,200) ||
      !requiredText(evidence.paymentId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !Number.isSafeInteger(evidence.amountMinor) || evidence.amountMinor <= 0 ||
      !/^[A-Z]{3}$/.test(evidence.currency || "") || !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_REFUND_EVENT", "Verified refund evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,refundId:evidence.refundId,paymentId:evidence.paymentId,
    bookingId:evidence.bookingId,amountMinor:evidence.amountMinor,currency:evidence.currency,
    status:evidence.status,occurredAt:evidence.occurredAt,
  })).digest("hex");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const original = await client.query(
      `SELECT id,amount_minor,currency FROM payment_events
       WHERE organization_id=$1 AND booking_id=$2 AND provider=$3 AND payment_id=$4
         AND provider_occurred_at IS NOT NULL FOR UPDATE`,
      [organizationId,evidence.bookingId,provider,evidence.paymentId],
    );
    if (!original.rowCount) {
      throw new PmsIntegrationError("ORIGINAL_PAYMENT_NOT_FOUND", "The original verified payment could not be found for this hotel and booking.", 404);
    }
    if (original.rows[0].currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("REFUND_CURRENCY_MISMATCH", "The refund currency does not match the original payment.", 409);
    }
    const prior = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (prior.rowCount) {
      if (prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_EVENT_ID_COLLISION", "The provider reused a refund event ID with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const priorRefund = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND refund_id=$3",
      [organizationId,provider,evidence.refundId],
    );
    if (priorRefund.rowCount) {
      if (priorRefund.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "The provider reused a refund reference with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const totals = await client.query(
      `SELECT COALESCE(SUM(amount_minor),0)::text AS refunded_minor
       FROM payment_refund_events
       WHERE organization_id=$1 AND provider=$2 AND payment_id=$3`,
      [organizationId,provider,evidence.paymentId],
    );
    const alreadyRefunded = Number(totals.rows[0].refunded_minor);
    const originalAmount = Number(original.rows[0].amount_minor);
    if (!Number.isSafeInteger(alreadyRefunded) || !Number.isSafeInteger(originalAmount) ||
        !Number.isSafeInteger(alreadyRefunded + evidence.amountMinor) ||
        alreadyRefunded + evidence.amountMinor > originalAmount) {
      throw new PmsIntegrationError("REFUND_EXCEEDS_ORIGINAL_PAYMENT", "The refund exceeds the remaining amount of the original payment.", 409);
    }
    await client.query(
      `INSERT INTO payment_refund_events
        (organization_id,booking_id,provider,external_event_id,refund_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.refundId,evidence.paymentId,
        evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "This refund reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  const refundResult = await db.query(
    `SELECT provider,external_event_id,refund_id,payment_id,amount_minor,currency,
            provider_occurred_at,received_at
       FROM payment_refund_events
      WHERE organization_id=$1 AND booking_id=$2
      ORDER BY provider_occurred_at ASC,id ASC`,
    [organizationId,bookingId],
  );
  const refunds = refundResult.rows.map(row => ({
    provider:row.provider,
    eventId:row.external_event_id,
    refundId:row.refund_id,
    paymentId:row.payment_id,
    amountMinor:Number(row.amount_minor),
    currency:row.currency.trim(),
    occurredAt:new Date(row.provider_occurred_at).toISOString(),
    receivedAt:new Date(row.received_at).toISOString(),
  }));
  const refundedMinor = refunds.reduce((sum, refund) => {
    if (!Number.isSafeInteger(refund.amountMinor) || !Number.isSafeInteger(sum + refund.amountMinor)) {
      throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "The refund total exceeds the supported reporting range.", 500);
    }
    return sum + refund.amountMinor;
  },0);
  if (refundedMinor > verifiedDepositMinor) {
    throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "Refund evidence exceeds verified payment evidence.", 500);
  }
  const netPaidMinor = verifiedDepositMinor - refundedMinor;
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    refunds,
    refundedMinor,
    netPaidMinor,
    balanceDueMinor: Math.max(0, totalAmountMinor - netPaidMinor),
    payoutStatus: "not_tracked",
    refundsStatus: refunds.length ? "recorded" : "not_recorded",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  recordVerifiedRefund,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    external_event_id TEXT NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 200),
    refund_id TEXT NOT NULL CHECK (char_length(refund_id) BETWEEN 1 AND 200),
    payment_id TEXT NOT NULL CHECK (char_length(payment_id) BETWEEN 1 AND 200),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    provider_occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, provider, payment_id)
      REFERENCES payment_events(organization_id, provider, payment_id) ON DELETE CASCADE,
    UNIQUE (organization_id, provider, external_event_id),
    UNIQUE (organization_id, provider, refund_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_refund_events_org_booking_idx
    ON payment_refund_events(organization_id, booking_id, provider_occurred_at DESC)`,
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    provider_occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, provider, payment_id)
      REFERENCES payment_events(organization_id, provider, payment_id) ON DELETE CASCADE,
    UNIQUE (organization_id, provider, external_event_id),
    UNIQUE (organization_id, provider, refund_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_refund_events_org_booking_time_idx
    ON payment_refund_events(organization_id, booking_id, provider_occurred_at DESC)`,
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function recordVerifiedRefund(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.refundId,1,200) ||
      !requiredText(evidence.paymentId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !Number.isSafeInteger(evidence.amountMinor) || evidence.amountMinor <= 0 ||
      !/^[A-Z]{3}$/.test(evidence.currency || "") || !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_REFUND_EVENT", "Verified refund evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,refundId:evidence.refundId,paymentId:evidence.paymentId,
    bookingId:evidence.bookingId,amountMinor:evidence.amountMinor,currency:evidence.currency,
    status:evidence.status,occurredAt:evidence.occurredAt,
  })).digest("hex");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const original = await client.query(
      `SELECT id,amount_minor,currency FROM payment_events
       WHERE organization_id=$1 AND booking_id=$2 AND provider=$3 AND payment_id=$4
         AND provider_occurred_at IS NOT NULL FOR UPDATE`,
      [organizationId,evidence.bookingId,provider,evidence.paymentId],
    );
    if (!original.rowCount) {
      throw new PmsIntegrationError("ORIGINAL_PAYMENT_NOT_FOUND", "The original verified payment could not be found for this hotel and booking.", 404);
    }
    if (original.rows[0].currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("REFUND_CURRENCY_MISMATCH", "The refund currency does not match the original payment.", 409);
    }
    const prior = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (prior.rowCount) {
      if (prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_EVENT_ID_COLLISION", "The provider reused a refund event ID with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const priorRefund = await client.query(
      "SELECT payload_sha256 FROM payment_refund_events WHERE organization_id=$1 AND provider=$2 AND refund_id=$3",
      [organizationId,provider,evidence.refundId],
    );
    if (priorRefund.rowCount) {
      if (priorRefund.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "The provider reused a refund reference with different data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true };
    }
    const totals = await client.query(
      `SELECT COALESCE(SUM(amount_minor),0)::text AS refunded_minor
       FROM payment_refund_events
       WHERE organization_id=$1 AND provider=$2 AND payment_id=$3`,
      [organizationId,provider,evidence.paymentId],
    );
    const alreadyRefunded = Number(totals.rows[0].refunded_minor);
    const originalAmount = Number(original.rows[0].amount_minor);
    if (!Number.isSafeInteger(alreadyRefunded) || !Number.isSafeInteger(originalAmount) ||
        !Number.isSafeInteger(alreadyRefunded + evidence.amountMinor) ||
        alreadyRefunded + evidence.amountMinor > originalAmount) {
      throw new PmsIntegrationError("REFUND_EXCEEDS_ORIGINAL_PAYMENT", "The refund exceeds the remaining amount of the original payment.", 409);
    }
    await client.query(
      `INSERT INTO payment_refund_events
        (organization_id,booking_id,provider,external_event_id,refund_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.refundId,evidence.paymentId,
        evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("REFUND_REFERENCE_ALREADY_USED", "This refund reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  const refundResult = await db.query(
    `SELECT provider,external_event_id,refund_id,payment_id,amount_minor,currency,
            provider_occurred_at,received_at
       FROM payment_refund_events
      WHERE organization_id=$1 AND booking_id=$2
      ORDER BY provider_occurred_at ASC,id ASC`,
    [organizationId,bookingId],
  );
  const refunds = refundResult.rows.map(row => ({
    provider:row.provider,
    eventId:row.external_event_id,
    refundId:row.refund_id,
    paymentId:row.payment_id,
    amountMinor:Number(row.amount_minor),
    currency:row.currency.trim(),
    occurredAt:new Date(row.provider_occurred_at).toISOString(),
    receivedAt:new Date(row.received_at).toISOString(),
  }));
  const refundedMinor = refunds.reduce((sum, refund) => {
    if (!Number.isSafeInteger(refund.amountMinor) || !Number.isSafeInteger(sum + refund.amountMinor)) {
      throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "The refund total exceeds the supported reporting range.", 500);
    }
    return sum + refund.amountMinor;
  },0);
  if (refundedMinor > verifiedDepositMinor) {
    throw new PmsIntegrationError("REFUND_TOTAL_OUT_OF_RANGE", "Refund evidence exceeds verified payment evidence.", 500);
  }
  const netPaidMinor = verifiedDepositMinor - refundedMinor;
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    refunds,
    refundedMinor,
    netPaidMinor,
    balanceDueMinor: Math.max(0, totalAmountMinor - netPaidMinor),
    payoutStatus: "not_tracked",
    refundsStatus: refunds.length ? "recorded" : "not_recorded",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  recordVerifiedRefund,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    external_event_id TEXT NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 200),
    refund_id TEXT NOT NULL CHECK (char_length(refund_id) BETWEEN 1 AND 200),
    payment_id TEXT NOT NULL CHECK (char_length(payment_id) BETWEEN 1 AND 200),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
),
    provider_occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, provider, payment_id)
      REFERENCES payment_events(organization_id, provider, payment_id) ON DELETE CASCADE,
    UNIQUE (organization_id, provider, external_event_id),
    UNIQUE (organization_id, provider, refund_id)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_refund_events_org_booking_idx
    ON payment_refund_events(organization_id, booking_id, provider_occurred_at DESC)`,
  `ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS provider_occurred_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS payment_webhook_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,39}$'),
    endpoint_token_sha256 CHAR(64) NOT NULL UNIQUE CHECK (endpoint_token_sha256 ~ '^[a-f0-9]{64}$'),
    encrypted_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (organization_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS payment_webhook_connections_org_status_idx
    ON payment_webhook_connections(organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS booking_fulfilment (
    organization_id UUID NOT NULL,
    booking_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress','confirmed','failed','reconciliation_required')),
    idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 12 AND 160),
    pms_booking_id TEXT,
    failure_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
    last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, booking_id),
    UNIQUE (organization_id, idempotency_key),
    FOREIGN KEY (organization_id, booking_id)
      REFERENCES booking_intents(organization_id, id) ON DELETE CASCADE,
    CHECK ((status = 'confirmed') = (pms_booking_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS booking_fulfilment_status_idx
    ON booking_fulfilment(organization_id, status, updated_at DESC)`,
];

function requiredText(value, min, max) {
  return typeof value === "string" && value.trim().length >= min &&
    value.trim().length <= max && !/[\u0000-\u001f]/.test(value);
}

function validProviderTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return false;
  const zone = value.slice(-6);
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return true;
}

async function ensurePaymentSchema(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A PostgreSQL query client is required.");
  }
  for (const statement of PAYMENT_SCHEMA) await db.query(statement);
}

function normalizeBookingIntent(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Booking details are invalid.", 400);
  }
  const guestName = typeof input.guestName === "string" ? input.guestName.trim().replace(/\s+/g, " ") : "";
  const guestPhone = typeof input.guestPhone === "string" ? input.guestPhone.trim() : "";
  const checkIn = typeof input.checkIn === "string" ? input.checkIn : "";
  const checkOut = typeof input.checkOut === "string" ? input.checkOut : "";
  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  const guestCount = input.guestCount;
  const totalAmountMinor = input.totalAmountMinor;
  const depositAmountMinor = input.depositAmountMinor;
  const inDate = /^\d{4}-\d{2}-\d{2}$/.test(checkIn) ? new Date(checkIn + "T00:00:00.000Z") : null;
  const outDate = /^\d{4}-\d{2}-\d{2}$/.test(checkOut) ? new Date(checkOut + "T00:00:00.000Z") : null;
  const validDate = date => date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === (date === inDate ? checkIn : checkOut);
  if (!requiredText(guestName, 2, 120) || !/^\+[1-9]\d{7,14}$/.test(guestPhone) ||
      !validDate(inDate) || !validDate(outDate) || outDate <= inDate ||
      !requiredText(roomTypeId, 1, 120) || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
      !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor !== Math.ceil(totalAmountMinor / 2) ||
      !/^[A-Z]{3}$/.test(currency) || !/^[A-Za-z0-9_-]{12,100}$/.test(idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_INTENT", "Valid guest, stay, room and 50% deposit details are required.", 400);
  }
  return {
    guestName, guestPhone, checkIn, checkOut, roomTypeId, guestCount,
    totalAmountMinor, depositAmountMinor, currency, idempotencyKey,
  };
}

async function createBookingIntent(db, organizationId, input) {
  if (!db || typeof db.query !== "function" || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A hotel account is required.", 400);
  }
  const value = normalizeBookingIntent(input);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const inserted = await db.query(
    `INSERT INTO booking_intents
      (organization_id,guest_name,guest_phone,check_in,check_out,room_type_id,guest_count,
       total_amount_minor,deposit_amount_minor,currency,idempotency_key,request_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (organization_id,idempotency_key) DO NOTHING
     RETURNING id,state,deposit_amount_minor,currency`,
    [organizationId,value.guestName,value.guestPhone,value.checkIn,value.checkOut,value.roomTypeId,
      value.guestCount,value.totalAmountMinor,value.depositAmountMinor,value.currency,value.idempotencyKey,requestHash],
  );
  if (inserted.rowCount === 1) return { ...inserted.rows[0], duplicate: false };
  const existing = await db.query(
    "SELECT id,state,deposit_amount_minor,currency,request_sha256 FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2",
    [organizationId,value.idempotencyKey],
  );
  if (!existing.rowCount || existing.rows[0].request_sha256 !== requestHash) {
    throw new PmsIntegrationError("BOOKING_IDEMPOTENCY_CONFLICT", "This booking request key was already used for different details.", 409);
  }
  const { request_sha256: _hash, ...booking } = existing.rows[0];
  return { ...booking, duplicate: true };
}

async function markBookingPaymentPending(db, organizationId, bookingId) {
  const result = await db.query(
    "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment' RETURNING id,state",
    [bookingId,organizationId],
  );
  if (!result.rowCount) {
    throw new PmsIntegrationError("BOOKING_NOT_READY_FOR_PAYMENT", "The booking is not awaiting its first payment attempt.", 409);
  }
  return result.rows[0];
}

async function recordVerifiedDeposit(db, organizationId, provider, evidence, receivedAt = new Date()) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" ||
      !organizationId.trim() || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider || "") ||
      !evidence || evidence.signatureVerified !== true || evidence.status !== "succeeded" ||
      !requiredText(evidence.eventId,1,200) || !requiredText(evidence.bookingId,1,160) ||
      !requiredText(evidence.paymentId,1,200) || !Number.isSafeInteger(evidence.amountMinor) ||
      evidence.amountMinor <= 0 || !/^[A-Z]{3}$/.test(evidence.currency || "") ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError("INVALID_VERIFIED_PAYMENT_EVENT", "Verified payment evidence is incomplete.", 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.bookingId)) {
    throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
  }
  const client = await db.connect();
  const payloadHash = crypto.createHash("sha256").update(JSON.stringify({
    eventId:evidence.eventId,bookingId:evidence.bookingId,paymentId:evidence.paymentId,
    amountMinor:evidence.amountMinor,currency:evidence.currency,status:evidence.status,
    occurredAt:evidence.occurredAt,
  })).digest("hex");
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state,deposit_amount_minor,currency FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [evidence.bookingId,organizationId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const row = booking.rows[0];
    const priorEvent = await client.query(
      "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
      [organizationId,provider,evidence.eventId],
    );
    if (priorEvent.rowCount) {
      if (priorEvent.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    if (Number(row.deposit_amount_minor) !== evidence.amountMinor || row.currency.trim() !== evidence.currency) {
      throw new PmsIntegrationError("PAYMENT_AMOUNT_MISMATCH", "The verified payment does not match the booking deposit.", 409);
    }
    if (row.state !== "payment_pending") {
      throw new PmsIntegrationError("INVALID_BOOKING_PAYMENT_STATE", "The booking is not awaiting a verified deposit.", 409);
    }
    const inserted = await client.query(
      `INSERT INTO payment_events
        (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256,provider_occurred_at,received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (organization_id,provider,external_event_id) DO NOTHING
       RETURNING id`,
      [organizationId,evidence.bookingId,provider,evidence.eventId,evidence.paymentId,evidence.amountMinor,evidence.currency,payloadHash,evidence.occurredAt,receivedAt],
    );
    if (inserted.rowCount === 0) {
      const prior = await client.query(
        "SELECT payload_sha256 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
        [organizationId,provider,evidence.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== payloadHash) {
        throw new PmsIntegrationError("WEBHOOK_EVENT_ID_COLLISION", "The provider reused an event ID with different payment data.", 409);
      }
      await client.query("COMMIT");
      return { accepted:false,duplicate:true,state:row.state };
    }
    await client.query(
      "UPDATE booking_intents SET state='payment_verified',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='payment_pending'",
      [evidence.bookingId,organizationId],
    );
    await client.query("COMMIT");
    return { accepted:true,duplicate:false,state:"payment_verified" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error && error.code === "23505") {
      throw new PmsIntegrationError("PAYMENT_REFERENCE_ALREADY_USED", "This payment reference has already been recorded.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentReconciliation(db, organizationId, bookingId) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const result = await db.query(
    `SELECT b.id,b.state,b.total_amount_minor,b.deposit_amount_minor,b.currency,
            p.provider,p.external_event_id,p.payment_id,p.amount_minor,p.currency AS payment_currency,
            p.provider_occurred_at,p.received_at
       FROM booking_intents b
       LEFT JOIN payment_events p
         ON p.organization_id=b.organization_id AND p.booking_id=b.id
      WHERE b.organization_id=$1 AND b.id=$2
      ORDER BY p.provider_occurred_at ASC NULLS LAST,p.id ASC`,
    [organizationId, bookingId],
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const events = result.rows.filter(row => row.external_event_id !== null).map(row => ({
    provider: row.provider,
    eventId: row.external_event_id,
    paymentId: row.payment_id,
    amountMinor: Number(row.amount_minor),
    currency: row.payment_currency.trim(),
    occurredAt: row.provider_occurred_at ? new Date(row.provider_occurred_at).toISOString() : null,
    receivedAt: new Date(row.received_at).toISOString(),
    evidenceStatus: row.provider_occurred_at ? "provider_timestamped" : "historical_unverified",
  }));
  const totalAmountMinor = Number(booking.total_amount_minor);
  const depositAmountMinor = Number(booking.deposit_amount_minor);
  const verifiedDepositMinor = events.reduce((sum, event) => {
    if (event.evidenceStatus !== "provider_timestamped") return sum;
    if (!Number.isSafeInteger(event.amountMinor) || !Number.isSafeInteger(sum + event.amountMinor)) {
      throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The verified payment total exceeds the supported reporting range.", 500);
    }
    return sum + event.amountMinor;
  }, 0);
  if (!Number.isSafeInteger(totalAmountMinor) || !Number.isSafeInteger(depositAmountMinor)) {
    throw new PmsIntegrationError("PAYMENT_TOTAL_OUT_OF_RANGE", "The booking amount exceeds the supported reporting range.", 500);
  }
  return {
    bookingId: booking.id,
    bookingState: booking.state,
    currency: booking.currency.trim(),
    totalAmountMinor,
    depositAmountMinor,
    verifiedDepositMinor,
    depositStatus: verifiedDepositMinor > 0 ? "verified" : events.length ? "historical_unverified" : "not_recorded",
    events,
    balanceDueMinor: Math.max(0, totalAmountMinor - verifiedDepositMinor),
    payoutStatus: "not_tracked",
    refundsStatus: "not_tracked",
  };
}

async function claimBookingFulfilment(db, organizationId, bookingId) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "A valid hotel and booking are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!booking.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const current = await client.query(
      "SELECT status,idempotency_key,pms_booking_id,attempts FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (current.rowCount) {
      const row = current.rows[0];
      if (row.status !== "failed") {
        await client.query("COMMIT");
        return { claimed:false,status:row.status,idempotencyKey:row.idempotency_key,pmsBookingId:row.pms_booking_id || null,attempts:row.attempts };
      }
      if (booking.rows[0].state !== "booking_failed") {
        throw new PmsIntegrationError("BOOKING_STATE_MISMATCH", "The booking and reservation recovery records need reconciliation.", 409);
      }
      await client.query(
        "UPDATE booking_fulfilment SET status='in_progress',failure_code=NULL,attempts=attempts+1,last_attempt_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_failed'",
        [organizationId, bookingId],
      );
      await client.query("COMMIT");
      return { claimed:true,status:"in_progress",idempotencyKey:row.idempotency_key,pmsBookingId:null,attempts:Number(row.attempts)+1 };
    }
    if (booking.rows[0].state !== "payment_verified") {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified deposit is required before reservation fulfilment.", 409);
    }
    const idempotencyKey = "veyra-booking-" + bookingId;
    await client.query(
      "INSERT INTO booking_fulfilment(organization_id,booking_id,status,idempotency_key) VALUES($1,$2,'in_progress',$3)",
      [organizationId, bookingId, idempotencyKey],
    );
    await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingId],
    );
    await client.query("COMMIT");
    return { claimed:true,status:"in_progress",idempotencyKey,pmsBookingId:null,attempts:1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordBookingFulfilmentOutcome(db, organizationId, bookingId, idempotencyKey, outcome) {
  const validStatus = outcome && ["confirmed","failed","reconciliation_required"].includes(outcome.status);
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId.trim() ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId || "") ||
      !requiredText(idempotencyKey,12,160) || !validStatus ||
      (outcome.status === "confirmed" && !requiredText(outcome.pmsBookingId,1,200)) ||
      (outcome.status === "failed" && !/^[A-Z0-9_]{2,64}$/.test(outcome.failureCode || ""))) {
    throw new PmsIntegrationError("INVALID_BOOKING_OUTCOME", "A valid reservation outcome and matching reference are required.", 400);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query(
      "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!bookingResult.rowCount) throw new PmsIntegrationError("BOOKING_NOT_FOUND", "The booking could not be found for this hotel.", 404);
    const rowResult = await client.query(
      "SELECT status,idempotency_key,pms_booking_id FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2 FOR UPDATE",
      [organizationId, bookingId],
    );
    if (!rowResult.rowCount) throw new PmsIntegrationError("BOOKING_FULFILMENT_NOT_FOUND", "No reservation attempt exists for this booking.", 404);
    const row = rowResult.rows[0];
    if (row.idempotency_key !== idempotencyKey) throw new PmsIntegrationError("BOOKING_ATTEMPT_KEY_MISMATCH", "The reservation attempt key does not match.", 409);
    if (row.status === "confirmed") {
      if (outcome.status === "confirmed" && row.pms_booking_id === outcome.pmsBookingId) {
        await client.query("COMMIT");
        return { updated:false,duplicate:true,status:"confirmed",pmsBookingId:row.pms_booking_id };
      }
      throw new PmsIntegrationError("BOOKING_ALREADY_CONFIRMED", "A confirmed reservation cannot be overwritten.", 409);
    }
    if (!["in_progress","reconciliation_required"].includes(row.status)) {
      throw new PmsIntegrationError("BOOKING_ATTEMPT_NOT_ACTIVE", "This reservation attempt is not awaiting an outcome.", 409);
    }
    if (outcome.status === "confirmed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='confirmed',pms_booking_id=$3,failure_code=NULL,confirmed_at=now(),updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.pmsBookingId],
      );
      await client.query(
        "UPDATE booking_intents SET state='confirmed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else if (outcome.status === "failed") {
      await client.query(
        "UPDATE booking_fulfilment SET status='failed',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode],
      );
      await client.query(
        "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
        [organizationId, bookingId],
      );
    } else {
      await client.query(
        "UPDATE booking_fulfilment SET status='reconciliation_required',failure_code=$3,updated_at=now() WHERE organization_id=$1 AND booking_id=$2",
        [organizationId, bookingId, outcome.failureCode || "UNKNOWN_PMS_OUTCOME"],
      );
    }
    await client.query("COMMIT");
    return { updated:true,duplicate:false,status:outcome.status,pmsBookingId:outcome.pmsBookingId || null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensurePaymentSchema,
  normalizeBookingIntent,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  recordVerifiedRefund,
  getPaymentReconciliation,
  claimBookingFulfilment,
  recordBookingFulfilmentOutcome,
  validProviderTimestamp,
};
