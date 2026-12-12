"use strict";

const { createHostedCheckout } = require("./payment-provider-adapter");
const { matchesGuestBookingAccessToken } = require("./guest-booking-access");

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{12,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class BookingCheckoutError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "BookingCheckoutError";
    this.code = code;
    this.status = status;
  }
}

async function createBookingCheckout({
  db, organizationId, bookingIntentId, idempotencyKey, paymentAdapters, guestAccessToken, staffAuthorized = false,
}) {
  if (!db || typeof db.connect !== "function" ||
      typeof organizationId !== "string" || !UUID.test(organizationId) ||
      typeof bookingIntentId !== "string" || !UUID.test(bookingIntentId) ||
      typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey) ||
      !(paymentAdapters instanceof Map)) {
    throw new BookingCheckoutError("INVALID_CHECKOUT_CONTEXT", "A valid tenant, booking and idempotency context is required.", 400);
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      organizationId, bookingIntentId + ":" + idempotencyKey,
    ]);

    const bookingResult = await client.query(
      "SELECT id,provider,state,total_amount_minor,deposit_amount_minor,currency,guest_access_token_sha256 FROM booking_intents WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [bookingIntentId, organizationId],
    );
    if (!bookingResult.rowCount) {
      throw new BookingCheckoutError("BOOKING_NOT_FOUND", "Booking request not found.", 404);
    }
    const booking = bookingResult.rows[0];
    if (!staffAuthorized && !matchesGuestBookingAccessToken(guestAccessToken, booking.guest_access_token_sha256)) {
      throw new BookingCheckoutError("GUEST_BOOKING_ACCESS_DENIED", "The booking access details are invalid or expired.", 403);
    }

    if (!["awaiting_payment", "payment_pending"].includes(booking.state)) {
      throw new BookingCheckoutError("BOOKING_NOT_PAYABLE", "This booking is no longer eligible for guest checkout.", 409);
    }

    const prior = await client.query(
      "SELECT provider_checkout_id,merchant_account_id,hosted_checkout_url,expected_amount_minor,currency,status FROM payment_checkout_attempts WHERE organization_id=$1 AND booking_intent_id=$2 AND idempotency_key=$3",
      [organizationId, bookingIntentId, idempotencyKey],
    );
    if (prior.rowCount) {
      const item = prior.rows[0];
      await client.query("COMMIT");
      return {
        checkoutId: item.provider_checkout_id,
        checkoutUrl: item.hosted_checkout_url,
        amountMinor: Number(item.expected_amount_minor),
        currency: item.currency,
        status: item.status,
        duplicate: true,
      };
    }

    if (booking.state !== "awaiting_payment") {
      throw new BookingCheckoutError("BOOKING_NOT_AWAITING_PAYMENT", "This booking already has a checkout or is not ready for a new payment checkout.", 409);
    }
    const amountMinor = Number(booking.deposit_amount_minor);
    const totalAmountMinor = Number(booking.total_amount_minor);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
        !Number.isSafeInteger(totalAmountMinor) || totalAmountMinor <= 0 ||
        amountMinor !== Math.round(totalAmountMinor * 0.5) ||
        !/^[A-Z]{3}$/.test(booking.currency || "")) {
      throw new BookingCheckoutError("INVALID_BOOKING_DEPOSIT", "The saved booking deposit does not match the required 50% deposit.", 409);
    }

    const connection = await client.query(
      "SELECT provider,merchant_account_id FROM organization_payment_connections WHERE organization_id=$1 AND status='active'",
      [organizationId],
    );
    if (!connection.rowCount) {
      throw new BookingCheckoutError("PAYMENT_CONNECTION_NOT_READY", "This hotel's payment connection is not active for the booking provider.", 409);
    }
    const { provider, merchant_account_id: merchantAccountId } = connection.rows[0];
    const adapter = paymentAdapters.get(provider);
    if (!adapter || adapter.providerKey !== provider) {
      throw new BookingCheckoutError("PAYMENT_PROVIDER_UNAVAILABLE", "The hotel's payment provider is not enabled.", 503);
    }

    const checkout = await createHostedCheckout({
      adapter,
      request: {
        amountMinor,
        currency: booking.currency,
        bookingReference: bookingIntentId,
        idempotencyKey,
        accountContext: { merchantAccountId, organizationId },
      },
    });
    if (checkout.merchantAccountId !== merchantAccountId) {
      throw new BookingCheckoutError("PAYMENT_ACCOUNT_MISMATCH", "The payment provider returned a different merchant account.", 502);
    }

    await client.query(
      "INSERT INTO payment_checkout_attempts(organization_id,booking_intent_id,provider,provider_checkout_id,merchant_account_id,hosted_checkout_url,expected_amount_minor,currency,status,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)",
      [organizationId, bookingIntentId, provider, checkout.checkoutId, merchantAccountId,
        checkout.checkoutUrl, amountMinor, booking.currency, idempotencyKey],
    );
    const updated = await client.query(
      "UPDATE booking_intents SET state='payment_pending',updated_at=now() WHERE id=$1 AND organization_id=$2 AND state='awaiting_payment'",
      [bookingIntentId, organizationId],
    );
    if (updated.rowCount !== 1) {
      throw new BookingCheckoutError("BOOKING_STATE_RACE", "The booking state changed while checkout was being created.", 409);
    }
    await client.query(
      "INSERT INTO audit_logs(organization_id,action,target_type,target_id) VALUES($1,'booking.payment_checkout_created','booking_intent',$2)",
      [organizationId, bookingIntentId],
    );
    await client.query("COMMIT");
    return {
      checkoutId: checkout.checkoutId,
      checkoutUrl: checkout.checkoutUrl,
      amountMinor,
      currency: booking.currency,
      status: "pending",
      duplicate: false,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { BookingCheckoutError, createBookingCheckout };
