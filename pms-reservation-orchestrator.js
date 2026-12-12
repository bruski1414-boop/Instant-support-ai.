"use strict";

const crypto = require("node:crypto");
const { PmsIntegrationError, validateDateRange } = require("./pms-integration");

const PROVIDER_KEY = /^[a-z][a-z0-9_-]{1,39}$/;

function bookingIdempotencyKey(intentId) {
  if (typeof intentId !== "string" || !intentId.trim() || intentId.length > 256) {
    throw new PmsIntegrationError("INVALID_BOOKING_IDEMPOTENCY_REFERENCE", "A valid booking intent reference is required.");
  }
  // Hash the complete stable reference instead of sanitizing/truncating it: lossy
  // normalization could make distinct intent IDs share a provider idempotency key.
  const digest = crypto.createHash("sha256").update(intentId, "utf8").digest("hex");
  return "veyra_" + digest;
}

function safeBookingDetails(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PmsIntegrationError("BOOKING_DETAILS_UNAVAILABLE", "The saved booking details are unavailable.", 409);
  }
  const guest = value.guest;
  if (!guest || typeof guest !== "object" || Array.isArray(guest) ||
      typeof guest.name !== "string" || guest.name.trim().length < 2 ||
      typeof guest.phone !== "string" || !/^\+[1-9]\d{7,14}$/.test(guest.phone) ||
      (guest.email !== null && guest.email !== undefined &&
        (typeof guest.email !== "string" || guest.email.length > 254))) {
    throw new PmsIntegrationError("BOOKING_GUEST_DETAILS_INVALID", "Saved guest details are incomplete; staff review is required.", 409);
  }
  if (typeof value.checkIn !== "string" || typeof value.checkOut !== "string" ||
      typeof value.roomTypeId !== "string" || !value.roomTypeId.trim() ||
      !Number.isInteger(value.guestCount) || value.guestCount < 1 || value.guestCount > 20 ||
      !Number.isInteger(value.roomCount ?? 1) || (value.roomCount ?? 1) < 1 || (value.roomCount ?? 1) > 20) {
    throw new PmsIntegrationError("BOOKING_DETAILS_INVALID", "Saved room or stay details are invalid; staff review is required.", 409);
  }
  const dates = validateDateRange(value);
  return {
    ...dates,
    roomTypeId: value.roomTypeId.trim(),
    guestCount: value.guestCount,
    roomCount: value.roomCount ?? 1,
    guest: { name: guest.name.trim(), phone: guest.phone, email: guest.email || null },
  };
}

/**
 * Creates the PMS reservation only from a tenant-owned payment_verified intent.
 * The claim is committed before the network call. A booking_pending intent is
 * never blindly resubmitted: its outcome must be reconciled by staff/provider.
 */
async function createPmsReservationAfterVerifiedPayment({
  db, pmsRegistry, pmsCredentialVault, organizationId, bookingIntentId, actorUserId = null,
}) {
  if (!db || typeof db.connect !== "function" ||
      !pmsRegistry || typeof pmsRegistry.createBooking !== "function" ||
      !pmsCredentialVault || typeof pmsCredentialVault.decrypt !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      typeof bookingIntentId !== "string" || !bookingIntentId) {
    throw new PmsIntegrationError("INVALID_RESERVATION_CONTEXT", "Reservation orchestration context is incomplete.");
  }

  const client = await db.connect();
  let intent;
  let encryptedCredentials;
  try {
    await client.query("BEGIN");
    const selected = await client.query(
      "SELECT id,provider,state,booking_details,payment_provider,payment_reference,pms_booking_id FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [organizationId, bookingIntentId],
    );
    if (!selected.rowCount) {
      throw new PmsIntegrationError("BOOKING_INTENT_NOT_FOUND", "The booking intent was not found for this hotel.", 404);
    }
    intent = selected.rows[0];

    if (intent.state === "confirmed" && intent.pms_booking_id) {
      await client.query("COMMIT");
      return { accepted: true, duplicate: true, state: "confirmed", pmsBookingId: intent.pms_booking_id };
    }
    if (intent.state === "booking_pending") {
      await client.query("COMMIT");
      return { accepted: false, duplicate: true, state: "booking_pending", requiresStaffReview: true, reason: "previous_pms_attempt_requires_reconciliation" };
    }
    if (intent.state !== "payment_verified" || !intent.payment_provider || !intent.payment_reference) {
      throw new PmsIntegrationError("PAYMENT_NOT_VERIFIED", "A verified and persisted deposit is required before creating a PMS reservation.", 409);
    }
    if (!PROVIDER_KEY.test(intent.provider || "")) {
      throw new PmsIntegrationError("INVALID_PMS_PROVIDER", "The booking intent has an invalid PMS provider.", 409);
    }

    const connection = await client.query(
      "SELECT mode,status,encrypted_credentials FROM pms_connections WHERE organization_id=$1 AND provider=$2 FOR UPDATE",
      [organizationId, intent.provider],
    );
    if (!connection.rowCount || connection.rows[0].mode !== "production" ||
        connection.rows[0].status !== "connected" || !connection.rows[0].encrypted_credentials) {
      throw new PmsIntegrationError("PMS_CONNECTION_NOT_READY", "This hotel's production PMS connection is not verified and connected.", 409);
    }
    encryptedCredentials = connection.rows[0].encrypted_credentials;
    const claimed = await client.query(
      "UPDATE booking_intents SET state='booking_pending',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='payment_verified'",
      [organizationId, bookingIntentId],
    );
    if (claimed.rowCount !== 1) {
      throw new PmsIntegrationError("BOOKING_CLAIM_CONFLICT", "The booking changed before PMS creation could start.", 409);
    }
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'booking.pms_creation_started','booking_intent',$3)",
      [organizationId, actorUserId, bookingIntentId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  let credentials;
  try {
    credentials = pmsCredentialVault.decrypt(encryptedCredentials);
  } catch {
    await markBookingFailed({ db, organizationId, bookingIntentId, actorUserId, reason: "pms_credentials_unavailable" });
    throw new PmsIntegrationError("PMS_CREDENTIALS_UNAVAILABLE", "The hotel's encrypted PMS credentials could not be opened safely.", 503);
  }

  let details;
  try {
    details = safeBookingDetails(intent.booking_details);
  } catch (error) {
    await markBookingFailed({ db, organizationId, bookingIntentId, actorUserId, reason: error.code || "invalid_booking_details" });
    throw error;
  }

  let result;
  try {
    result = await pmsRegistry.createBooking(intent.provider, {
      ...details,
      idempotencyKey: bookingIdempotencyKey(bookingIntentId),
    }, { credentials, organizationId });
  } catch {
    // The PMS may have accepted the request before a timeout or connection loss.
    // Keep booking_pending and require reconciliation; never retry blindly.
    await recordNeedsReview({ db, organizationId, bookingIntentId, actorUserId, reason: "pms_result_uncertain" });
    return { accepted: false, duplicate: false, state: "booking_pending", requiresStaffReview: true, reason: "pms_result_uncertain" };
  }

  if (!result || typeof result !== "object" || Array.isArray(result) ||
      typeof result.status !== "string") {
    await recordNeedsReview({ db, organizationId, bookingIntentId, actorUserId, reason: "invalid_pms_response" });
    return { accepted: false, duplicate: false, state: "booking_pending", requiresStaffReview: true, reason: "invalid_pms_response" };
  }

  const pmsStatus = result.status.trim().toLowerCase();
  const pmsBookingId = typeof result.bookingId === "string" ? result.bookingId.trim() : "";
  if (pmsStatus === "confirmed" && !/^[A-Za-z0-9._:-]{1,160}$/.test(pmsBookingId)) {
    await recordNeedsReview({ db, organizationId, bookingIntentId, actorUserId, reason: "invalid_pms_confirmation_reference" });
    return { accepted: false, duplicate: false, state: "booking_pending", requiresStaffReview: true, reason: "invalid_pms_confirmation_reference" };
  }
  if (pmsStatus !== "confirmed") {
    await recordNeedsReview({ db, organizationId, bookingIntentId, actorUserId, reason: "pms_did_not_confirm_reservation" });
    return { accepted: false, duplicate: false, state: "booking_pending", requiresStaffReview: true, reason: "pms_did_not_confirm_reservation" };
  }

  const finalize = await db.connect();
  try {
    await finalize.query("BEGIN");
    const updated = await finalize.query(
      "UPDATE booking_intents SET state='confirmed',pms_booking_id=$1,updated_at=now() WHERE organization_id=$2 AND id=$3 AND state='booking_pending' AND pms_booking_id=''",
      [pmsBookingId, organizationId, bookingIntentId],
    );
    if (updated.rowCount !== 1) {
      throw new PmsIntegrationError("PMS_CONFIRMATION_PERSISTENCE_CONFLICT", "The PMS returned a reservation reference but Veyra could not safely persist it. Staff reconciliation is required.", 409);
    }
    await finalize.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'booking.pms_confirmed','booking_intent',$3)",
      [organizationId, actorUserId, bookingIntentId],
    );
    await finalize.query("COMMIT");
    return { accepted: true, duplicate: false, state: "confirmed", pmsBookingId };
  } catch (error) {
    await finalize.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    finalize.release();
  }
}

async function markBookingFailed({ db, organizationId, bookingIntentId, actorUserId, reason }) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE booking_intents SET state='booking_failed',updated_at=now() WHERE organization_id=$1 AND id=$2 AND state='booking_pending'",
      [organizationId, bookingIntentId],
    );
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,$3,'booking_intent',$4)",
      [organizationId, actorUserId, "booking.pms_failed:" + String(reason).slice(0, 80), bookingIntentId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function recordNeedsReview({ db, organizationId, bookingIntentId, actorUserId, reason }) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,$3,'booking_intent',$4)",
      [organizationId, actorUserId, "booking.pms_review_required:" + String(reason).slice(0, 80), bookingIntentId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { createPmsReservationAfterVerifiedPayment, bookingIdempotencyKey };
