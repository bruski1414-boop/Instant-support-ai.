"use strict";
const crypto = require("node:crypto");
const { PmsIntegrationError } = require("./pms-integration");
const { buildBookingIntent } = require("./booking-workflow");
const { createGuestBookingAccessToken, hashGuestBookingAccessToken } = require("./guest-booking-access");
const PROVIDER_KEY = /^[a-z][a-z0-9_-]{1,39}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{12,100}$/;

function safeResult(row, duplicate) {
  return {
    id: row.id, state: row.state, provider: row.provider, currency: row.currency,
    totalAmountMinor: Number(row.total_amount_minor),
    depositAmountMinor: Number(row.deposit_amount_minor),
    balanceAmountMinor: Number(row.balance_amount_minor),
    createdAt: row.created_at, duplicate,
  };
}

async function persistBookingIntent({ db, organizationId, actorUserId = null, provider, idempotencyKey, input, verifiedQuote, publicGuestAccess = false, now = new Date() }) {
  if (!db || typeof db.connect !== "function" || typeof organizationId !== "string" || !organizationId ||
      !PROVIDER_KEY.test(provider || "") || !IDEMPOTENCY_KEY.test(idempotencyKey || "")) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "Booking persistence context is incomplete.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      input.guestConfirmed !== true || input.idempotencyKey !== idempotencyKey) {
    throw new PmsIntegrationError("GUEST_CONFIRMATION_REQUIRED", "The guest must confirm the exact booking details before a booking intent is saved.", 409);
  }
  if (!verifiedQuote || typeof verifiedQuote !== "object" || Array.isArray(verifiedQuote) ||
      verifiedQuote.roomTypeId !== input.roomTypeId || typeof verifiedQuote.checkedAt !== "string" ||
      !Number.isSafeInteger(verifiedQuote.totalAmountMinor) || verifiedQuote.totalAmountMinor <= 0 ||
      verifiedQuote.currency !== input.currency || verifiedQuote.available !== true) {
    throw new PmsIntegrationError("VERIFIED_QUOTE_REQUIRED", "A server-verified room quote and availability result are required.", 409);
  }
  const checkedAt = Date.parse(verifiedQuote.checkedAt);
  const current = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(checkedAt) || !Number.isFinite(current) || checkedAt > current || current - checkedAt > 300000) {
    throw new PmsIntegrationError("AVAILABILITY_NOT_VERIFIED", "Room availability must be checked again before saving a booking intent.", 409);
  }
  const booking = buildBookingIntent({
    ...input, idempotencyKey, totalAmountMinor: verifiedQuote.totalAmountMinor,
    currency: verifiedQuote.currency, availabilityVerified: true,
    availabilityVerifiedAt: verifiedQuote.checkedAt,
  });
  const details = {
    checkIn: booking.checkIn, checkOut: booking.checkOut, guest: booking.guest,
    roomTypeId: booking.roomTypeId, guestCount: booking.guestCount, roomCount: booking.roomCount,
    currency: booking.currency, totalAmountMinor: booking.totalAmountMinor,
    depositAmountMinor: booking.depositAmountMinor, balanceAmountMinor: booking.balanceAmountMinor,
  };
  const requestHash = crypto.createHash("sha256")
    .update(JSON.stringify({ provider, details })).digest("hex");
  const guestAccessToken = publicGuestAccess ? createGuestBookingAccessToken() : null;
  const guestAccessTokenHash = guestAccessToken ? hashGuestBookingAccessToken(guestAccessToken) : null;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [organizationId, idempotencyKey]);
    const existing = await client.query(
      "SELECT id,provider,request_sha256,state,currency,total_amount_minor,deposit_amount_minor,balance_amount_minor,created_at FROM booking_intents WHERE organization_id=$1 AND idempotency_key=$2 FOR UPDATE",
      [organizationId, idempotencyKey],
    );
    if (existing.rowCount) {
      const row = existing.rows[0];
      if (row.request_sha256 !== requestHash || row.provider !== provider) {
        throw new PmsIntegrationError("IDEMPOTENCY_KEY_REUSED", "This request key was already used for different booking details.", 409);
      }
      if (guestAccessTokenHash) {
        await client.query(
          "UPDATE booking_intents SET guest_access_token_sha256=$1,updated_at=now() WHERE id=$2 AND organization_id=$3",
          [guestAccessTokenHash, row.id, organizationId],
        );
      }
      await client.query("COMMIT");
      return { ...safeResult(row, true), ...(guestAccessToken ? { guestAccessToken } : {}) };
    }
    const inserted = await client.query(
      "INSERT INTO booking_intents(organization_id,provider,idempotency_key,request_sha256,booking_details,state,currency,total_amount_minor,deposit_amount_minor,balance_amount_minor,guest_access_token_sha256) VALUES($1,$2,$3,$4,$5::jsonb,'awaiting_payment',$6,$7,$8,$9,$10) RETURNING id,provider,state,currency,total_amount_minor,deposit_amount_minor,balance_amount_minor,created_at",
      [organizationId, provider, idempotencyKey, requestHash, JSON.stringify(details),
        booking.currency, booking.totalAmountMinor, booking.depositAmountMinor, booking.balanceAmountMinor, guestAccessTokenHash],
    );
    if (inserted.rowCount !== 1) throw new Error("Booking intent was not persisted.");
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'booking.intent_created','booking_intent',$3)",
      [organizationId, actorUserId, inserted.rows[0].id],
    );
    await client.query("COMMIT");
    return { ...safeResult(inserted.rows[0], false), ...(guestAccessToken ? { guestAccessToken } : {}) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
module.exports = { persistBookingIntent };
