"use strict";

const crypto = require("node:crypto");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER = /^[a-z][a-z0-9_-]{0,79}$/;
const SAFE_REFERENCE = /^[A-Za-z0-9._:-]{1,200}$/;
const CURRENCY = /^[A-Z]{3}$/;

class BookingPaymentError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "BookingPaymentError";
    this.code = code;
    this.status = status;
  }
}

function decimalToMinorUnits(value) {
  const raw = typeof value === "string" ? value : String(value ?? "");
  const match = /^(0|[1-9][0-9]{0,9})(?:\.([0-9]{1,2}))?$/.exec(raw);
  if (!match) return null;
  const minor = BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0") || "0");
  return minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : null;
}

function canonicalTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const datePart = value.slice(0, 10);
  const calendarDate = new Date(datePart + "T00:00:00.000Z");
  if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== datePart) return null;
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) return null;
  return time.toISOString();
}

function validateInput({ db, tenantId, bookingOperationId, verifiedEvent, rawBody, now }) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(tenantId || "") || !UUID.test(bookingOperationId || "")) {
    throw new BookingPaymentError("INVALID_PAYMENT_CONTEXT", "A valid tenant and booking context is required.", 400);
  }
  if (!verifiedEvent || typeof verifiedEvent !== "object" || Array.isArray(verifiedEvent) ||
      verifiedEvent.signatureVerified !== true ||
      !PROVIDER.test(verifiedEvent.providerSystem || "") ||
      !SAFE_REFERENCE.test(verifiedEvent.providerSessionRef || "") ||
      !SAFE_REFERENCE.test(verifiedEvent.providerPaymentRef || "") ||
      !SAFE_REFERENCE.test(verifiedEvent.providerEventRef || "") ||
      !Number.isSafeInteger(verifiedEvent.amountMinor) || verifiedEvent.amountMinor <= 0 ||
      !CURRENCY.test(verifiedEvent.currency || "") ||
      verifiedEvent.status !== "succeeded" ||
      !canonicalTimestamp(verifiedEvent.paidAt)) {
    throw new BookingPaymentError("UNVERIFIED_OR_INVALID_PAYMENT_EVENT", "A complete, provider-verified successful payment event is required.", 400);
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > 256 * 1024) {
    throw new BookingPaymentError("INVALID_PAYMENT_BODY", "The original webhook body is unavailable or exceeds the size limit.", 400);
  }
  const current = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const paidAt = new Date(verifiedEvent.paidAt).getTime();
  if (!Number.isFinite(current)) {
    throw new BookingPaymentError("INVALID_RECEIVED_TIME", "The payment event processing time is invalid.", 400);
  }
  if (!Number.isFinite(paidAt) || paidAt > current + 5 * 60 * 1000) {
    throw new BookingPaymentError("INVALID_PAYMENT_TIMESTAMP", "The provider payment timestamp is invalid or too far in the future.", 400);
  }
}

async function applyVerifiedBookingPayment({
  db, tenantId, bookingOperationId, verifiedEvent, rawBody, now = new Date(),
}) {
  validateInput({ db, tenantId, bookingOperationId, verifiedEvent, rawBody, now });

  const paidAt = canonicalTimestamp(verifiedEvent.paidAt);
  const digest = crypto.createHash("sha256").update(rawBody).digest("hex");
  const digestReason = "payment_sha256:" + digest;
  const client = await db.connect();

  try {
    await client.query("BEGIN");
    // RLS scope is transaction-local and comes from the server-resolved endpoint,
    // never from the payment payload.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

    const bookingResult = await client.query(
      "SELECT id,state,deposit_amount,currency FROM booking_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
      [tenantId, bookingOperationId],
    );
    if (!bookingResult.rowCount) {
      throw new BookingPaymentError("BOOKING_NOT_FOUND", "The booking operation was not found for this hotel.", 404);
    }
    const booking = bookingResult.rows[0];

    const sessionResult = await client.query(
      "SELECT id,status,provider_payment_ref,amount_minor,currency,expires_at,created_at FROM booking_payment_sessions WHERE tenant_id=$1 AND booking_operation_id=$2 AND provider_system=$3 AND provider_session_ref=$4 FOR UPDATE",
      [tenantId, bookingOperationId, verifiedEvent.providerSystem, verifiedEvent.providerSessionRef],
    );
    if (!sessionResult.rowCount) {
      throw new BookingPaymentError("PAYMENT_SESSION_NOT_FOUND", "The payment session does not belong to this booking and hotel.", 404);
    }
    const session = sessionResult.rows[0];

    const priorEvent = await client.query(
      "SELECT booking_operation_id,event_type,to_state,reason_code FROM booking_events WHERE tenant_id=$1 AND provider_system=$2 AND provider_event_ref=$3 AND provider_event_dedup_enabled=true",
      [tenantId, verifiedEvent.providerSystem, verifiedEvent.providerEventRef],
    );
    if (priorEvent.rowCount) {
      const prior = priorEvent.rows[0];
      if (prior.booking_operation_id !== bookingOperationId ||
          !String(prior.reason_code || "").endsWith(";sha256:" + digest) ||
          !["payment_verified", "staff_review"].includes(prior.event_type)) {
        throw new BookingPaymentError("PROVIDER_EVENT_CONFLICT", "The provider reused an event reference with different payment content.", 409);
      }
      await client.query("COMMIT");
      return { accepted: true, duplicate: true, state: prior.to_state, requiresStaffReview: prior.event_type === "staff_review" };
    }

    const expectedMinor = Number(session.amount_minor);
    const depositMinor = decimalToMinorUnits(booking.deposit_amount);
    const amountMatches = Number.isSafeInteger(expectedMinor) &&
      expectedMinor === verifiedEvent.amountMinor &&
      depositMinor === verifiedEvent.amountMinor;
    const currencyMatches = session.currency === verifiedEvent.currency &&
      booking.currency === verifiedEvent.currency;
    const sessionCreatedAt = new Date(session.created_at).getTime();
    const paidAtMs = new Date(paidAt).getTime();
    const expiresAtMs = new Date(session.expires_at).getTime();
    const paidAfterCreation = Number.isFinite(sessionCreatedAt) && paidAtMs >= sessionCreatedAt;
    const latePayment = !Number.isFinite(expiresAtMs) || paidAtMs > expiresAtMs;
    const evidenceMatches = amountMatches && currencyMatches && paidAfterCreation;

    // A verified but mismatched/late payment is recorded for staff review, never
    // converted into an automatic reservation.
    let nextState = booking.state;
    let eventType = "staff_review";
    let reasonCode = !evidenceMatches ? "payment_evidence_mismatch" :
      latePayment ? "payment_received_after_session_expiry" : "payment_for_non_pending_booking";

    if (session.status === "succeeded") {
      if (session.provider_payment_ref === verifiedEvent.providerPaymentRef &&
          evidenceMatches && booking.state !== "payment_pending") {
        await client.query("COMMIT");
        return { accepted: true, duplicate: true, state: booking.state, requiresStaffReview: booking.state === "staff_review" };
      }
      reasonCode = "payment_session_already_succeeded_or_conflicted";
      if (booking.state === "payment_pending") nextState = "staff_review";
    } else if (session.status !== "pending") {
      reasonCode = "payment_session_not_pending";
      if (booking.state === "payment_pending") nextState = "staff_review";
    } else if (booking.state === "payment_pending" && evidenceMatches && !latePayment) {
      nextState = "payment_verified";
      eventType = "payment_verified";
      reasonCode = "payment_verified";
    } else if (booking.state === "payment_pending" && evidenceMatches && latePayment) {
      nextState = "staff_review";
    } else if (booking.state === "payment_pending") {
      nextState = "staff_review";
    }

    if (session.status === "pending" && evidenceMatches) {
      const sessionUpdate = await client.query(
        "UPDATE booking_payment_sessions SET status='succeeded',provider_payment_ref=$1,paid_at=$2::timestamptz WHERE tenant_id=$3 AND id=$4 AND status='pending'",
        [verifiedEvent.providerPaymentRef, paidAt, tenantId, session.id],
      );
      if (sessionUpdate.rowCount !== 1) {
        throw new BookingPaymentError("PAYMENT_SESSION_STATE_RACE", "The payment session changed while the verified event was being applied.", 409);
      }
    }

    if (booking.state === "payment_pending" && nextState !== booking.state) {
      const bookingUpdate = await client.query(
        "UPDATE booking_operations SET state=$1,payment_reference=$2,version=version+1,updated_at=now() WHERE tenant_id=$3 AND id=$4 AND state='payment_pending'",
        [nextState, evidenceMatches ? verifiedEvent.providerPaymentRef : null, tenantId, bookingOperationId],
      );
      if (bookingUpdate.rowCount !== 1) {
        throw new BookingPaymentError("BOOKING_STATE_RACE", "The booking changed while the verified payment was being applied.", 409);
      }
    }

    const storedReasonCode = reasonCode.slice(0, 40) + ";sha256:" + digest;
    await client.query(
      "INSERT INTO booking_events (tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,provider_system,provider_event_ref,provider_event_dedup_enabled,reason_code) VALUES ($1,$2,'provider',$3,$4,$5,$6,$7,true,$8)",
      [tenantId, bookingOperationId, eventType, booking.state, nextState, verifiedEvent.providerSystem, verifiedEvent.providerEventRef, storedReasonCode],
    );
    await client.query(
      "INSERT INTO audit_events (tenant_id,actor_user_id,action,resource_type,resource_id,metadata) VALUES ($1,NULL,$2,'booking_operation',$3,$4::jsonb)",
      [tenantId, eventType === "payment_verified" ? "booking.payment_verified" : "booking.payment_review_required",
        bookingOperationId, JSON.stringify({ provider: verifiedEvent.providerSystem, eventDigest: digest, reasonCode })],
    );

    await client.query("COMMIT");
    return {
      accepted: eventType === "payment_verified",
      duplicate: false,
      state: nextState,
      requiresStaffReview: eventType === "staff_review",
      reason: eventType === "staff_review" ? reasonCode : undefined,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { BookingPaymentError, applyVerifiedBookingPayment, decimalToMinorUnits };
