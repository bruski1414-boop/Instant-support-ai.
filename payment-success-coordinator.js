"use strict";

const { persistVerifiedPaymentEvent } = require("./payment-lifecycle-persistence");
const { createPmsReservationAfterVerifiedPayment } = require("./pms-reservation-orchestrator");

/**
 * Coordinates the post-verification handoff. The payment transaction must commit
 * before the PMS is called. Replayed successful events may re-enter the handoff:
 * the PMS orchestrator's state/idempotency gates prevent blind duplicate creates.
 *
 * This module deliberately does not verify signatures or resolve hotel/provider
 * credentials. Those must be done by a future tenant-aware webhook HTTP boundary.
 */
async function processVerifiedPaymentWebhook({
  db, organizationId, provider, event, rawBody, pmsRegistry, pmsCredentialVault,
  actorUserId = null, now,
  persistPayment = persistVerifiedPaymentEvent,
  createReservation = createPmsReservationAfterVerifiedPayment,
}) {
  const payment = await persistPayment({
    db, organizationId, provider, event, rawBody, ...(now === undefined ? {} : { now }),
  });

  if (!payment.accepted || event?.status !== "succeeded") {
    return { accepted: payment.accepted, duplicate: Boolean(payment.duplicate), payment, reservation: null };
  }

  // A duplicate is eligible only when the persisted event was already processed.
  // The raw-body digest check in persistence proves it is the same event payload.
  const shouldHandoff = payment.bookingState === "payment_verified" ||
    (payment.duplicate === true && payment.status === "processed");
  if (!shouldHandoff) {
    return { accepted: true, duplicate: Boolean(payment.duplicate), payment, reservation: null };
  }

  const reservation = await createReservation({
    db, pmsRegistry, pmsCredentialVault, organizationId,
    bookingIntentId: event.bookingIntentId, actorUserId,
  });
  return { accepted: true, duplicate: Boolean(payment.duplicate), payment, reservation };
}

module.exports = { processVerifiedPaymentWebhook };
