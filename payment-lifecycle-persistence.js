"use strict";

const crypto = require("node:crypto");

const PROVIDER_KEY = /^[a-z][a-z0-9_-]{1,39}$/;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,180}$/;
const CURRENCY = /^[A-Z]{3}$/;

class PaymentPersistenceError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "PaymentPersistenceError";
    this.code = code;
    this.status = status;
  }
}

function validateEvidence({ db, organizationId, provider, event, rawBody }) {
  if (!db || typeof db.connect !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      !PROVIDER_KEY.test(provider || "")) {
    throw new PaymentPersistenceError("INVALID_PAYMENT_CONTEXT", "Payment processing context is incomplete.", 400);
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > 256 * 1024) {
    throw new PaymentPersistenceError("INVALID_WEBHOOK_BODY", "The verified webhook body is unavailable or exceeds the size limit.", 400);
  }
  if (!event || typeof event !== "object" || Array.isArray(event) ||
      !SAFE_ID.test(event.eventId || "") ||
      !SAFE_ID.test(event.checkoutId || "") ||
      !SAFE_ID.test(event.bookingIntentId || "") ||
      !SAFE_ID.test(event.merchantAccountId || "") ||
      !Number.isSafeInteger(event.amountMinor) || event.amountMinor <= 0 ||
      !CURRENCY.test(event.currency || "") ||
      !["succeeded", "failed"].includes(event.status) ||
      typeof event.occurredAt !== "string" ||
      !/^(?!0000)\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$/.test(event.occurredAt) ||
      !Number.isFinite(new Date(event.occurredAt).getTime()) ||
      new Date(event.occurredAt).toISOString() !== event.occurredAt) {
    throw new PaymentPersistenceError("INVALID_VERIFIED_EVENT", "The payment adapter returned incomplete verified evidence.", 400);
  }
}

async function persistVerifiedPaymentEvent({ db, organizationId, provider, event, rawBody, now = new Date() }) {
  validateEvidence({ db, organizationId, provider, event, rawBody });
  const digest = crypto.createHash("sha256").update(rawBody).digest("hex");
  const receivedAt = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(receivedAt.getTime())) {
    throw new PaymentPersistenceError("INVALID_RECEIVED_TIME", "The webhook received time is invalid.", 400);
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      "INSERT INTO payment_webhook_events(organization_id,provider,provider_event_id,payload_sha256,event_type,status,received_at) VALUES($1,$2,$3,$4,$5,'received',$6) ON CONFLICT(organization_id,provider,provider_event_id) DO NOTHING RETURNING id",
      [organizationId, provider, event.eventId, digest, event.status, receivedAt.toISOString()],
    );
    if (!inserted.rowCount) {
      const prior = await client.query(
        "SELECT payload_sha256,status FROM payment_webhook_events WHERE organization_id=$1 AND provider=$2 AND provider_event_id=$3 FOR UPDATE",
        [organizationId, provider, event.eventId],
      );
      if (!prior.rowCount || prior.rows[0].payload_sha256 !== digest) {
        throw new PaymentPersistenceError("PAYMENT_EVENT_CONFLICT", "A payment event identifier was reused with different content.", 409);
      }
      await client.query("COMMIT");
      return { accepted: true, duplicate: true, status: prior.rows[0].status };
    }

    const matched = await client.query(
      "SELECT bi.id AS booking_intent_id,bi.state AS booking_state,bi.deposit_amount_minor,bi.currency AS booking_currency,ca.id AS checkout_attempt_id,ca.expected_amount_minor,ca.currency AS checkout_currency,ca.merchant_account_id,ca.status AS checkout_status FROM booking_intents bi JOIN payment_checkout_attempts ca ON ca.organization_id=bi.organization_id AND ca.booking_intent_id=bi.id WHERE bi.organization_id=$1 AND bi.id=$2 AND ca.provider=$3 AND ca.provider_checkout_id=$4 FOR UPDATE OF bi,ca",
      [organizationId, event.bookingIntentId, provider, event.checkoutId],
    );
    if (!matched.rowCount) {
      await client.query(
        "UPDATE payment_webhook_events SET status='ignored',processed_at=now() WHERE organization_id=$1 AND provider=$2 AND provider_event_id=$3",
        [organizationId, provider, event.eventId],
      );
      await client.query("COMMIT");
      return { accepted: false, duplicate: false, reason: "checkout_not_found" };
    }

    const row = matched.rows[0];
    const expectedAmount = Number(row.expected_amount_minor);
    const depositAmount = Number(row.deposit_amount_minor);
    const accountMatches = row.merchant_account_id === event.merchantAccountId;
    const amountMatches = Number.isSafeInteger(expectedAmount) && expectedAmount === depositAmount &&
      expectedAmount === event.amountMinor;
    const currencyMatches = row.checkout_currency === event.currency && row.booking_currency === event.currency;
    if (!accountMatches || !amountMatches || !currencyMatches || row.checkout_status !== "pending") {
      await client.query(
        "UPDATE payment_webhook_events SET status='ignored',processed_at=now() WHERE organization_id=$1 AND provider=$2 AND provider_event_id=$3",
        [organizationId, provider, event.eventId],
      );
      await client.query("COMMIT");
      return { accepted: false, duplicate: false, reason: "payment_evidence_mismatch" };
    }

    if (row.booking_state !== "payment_pending") {
      await client.query(
        "UPDATE payment_webhook_events SET status='ignored',processed_at=now() WHERE organization_id=$1 AND provider=$2 AND provider_event_id=$3",
        [organizationId, provider, event.eventId],
      );
      await client.query("COMMIT");
      return { accepted: false, duplicate: false, reason: "booking_not_awaiting_payment" };
    }

    const nextBookingState = event.status === "succeeded" ? "payment_verified" : "payment_failed";
    const nextCheckoutState = event.status === "succeeded" ? "completed" : "failed";
    const bookingUpdate = await client.query(
      "UPDATE booking_intents SET state=$1,payment_provider=$2,payment_reference=$3,updated_at=now() WHERE id=$4 AND organization_id=$5 AND state='payment_pending'",
      [nextBookingState, provider, event.checkoutId, event.bookingIntentId, organizationId],
    );
    if (bookingUpdate.rowCount !== 1) {
      throw new PaymentPersistenceError("PAYMENT_STATE_RACE", "The booking payment state changed before the verified event could be applied.", 409);
    }
    const checkoutUpdate = await client.query(
      "UPDATE payment_checkout_attempts SET status=$1,updated_at=now() WHERE id=$2 AND organization_id=$3 AND status='pending'",
      [nextCheckoutState, row.checkout_attempt_id, organizationId],
    );
    if (checkoutUpdate.rowCount !== 1) {
      throw new PaymentPersistenceError("CHECKOUT_STATE_RACE", "The checkout state changed before the verified event could be applied.", 409);
    }
    await client.query(
      "INSERT INTO audit_logs(organization_id,action,target_type,target_id) VALUES($1,$2,'booking_intent',$3)",
      [organizationId, "booking.payment_" + event.status, event.bookingIntentId],
    );
    await client.query(
      "UPDATE payment_webhook_events SET status='processed',processed_at=now() WHERE organization_id=$1 AND provider=$2 AND provider_event_id=$3",
      [organizationId, provider, event.eventId],
    );
    await client.query("COMMIT");
    return { accepted: true, duplicate: false, bookingState: nextBookingState };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { PaymentPersistenceError, persistVerifiedPaymentEvent };
