"use strict";

const { PmsIntegrationError } = require("./pms-integration");

function safeFailureCode(error) {
  // Preserve only typed, application-owned errors. Raw network/provider codes
  // can disclose infrastructure details and are not reliable retry signals.
  if (error instanceof PmsIntegrationError && error.code === "INVALID_PROVIDER_RESPONSE") {
    return "PMS_INVALID_CONFIRMATION";
  }
  if (error instanceof PmsIntegrationError &&
      /^(?:PMS|BOOKING)_[A-Z0-9_]{2,59}$/.test(error.code || "")) {
    return error.code;
  }
  return "PMS_REQUEST_UNCERTAIN";
}

/**
 * Coordinates one persisted fulfilment claim with an explicitly supplied PMS
 * registry. The caller must resolve booking data and credentials inside the
 * authenticated tenant boundary; this module never chooses a provider or
 * enables a live integration by default.
 */
async function fulfilBooking(options = {}) {
  const {
    db,
    organizationId,
    bookingId,
    provider,
    registry,
    context = {},
    claim = require("./payment-persistence").claimBookingFulfilment,
    recordOutcome = require("./payment-persistence").recordBookingFulfilmentOutcome,
    loadBooking,
  } = options;

  if (!db || typeof organizationId !== "string" || !organizationId.trim() ||
      typeof bookingId !== "string" || !bookingId.trim() ||
      typeof provider !== "string" || !provider.trim() ||
      !registry || typeof registry.createBooking !== "function" ||
      typeof loadBooking !== "function" || typeof claim !== "function" ||
      typeof recordOutcome !== "function") {
    throw new PmsIntegrationError(
      "INVALID_FULFILMENT_CONFIGURATION",
      "A tenant, booking, explicit PMS adapter and persistence functions are required.",
      400,
    );
  }

  const attempt = await claim(db, organizationId, bookingId);
  if (!attempt.claimed) {
    return {
      submitted: false,
      duplicate: true,
      status: attempt.status,
      idempotencyKey: attempt.idempotencyKey,
      pmsBookingId: attempt.pmsBookingId || null,
    };
  }

  let outcome;
  try {
    const booking = await loadBooking(db, organizationId, bookingId);
    if (!booking || booking.state !== "booking_pending") {
      throw new PmsIntegrationError(
        "BOOKING_NOT_READY",
        "The tenant-scoped booking is not ready for PMS submission.",
        409,
      );
    }

    const request = {
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      roomTypeId: booking.roomTypeId,
      guestCount: booking.guestCount,
      idempotencyKey: attempt.idempotencyKey,
    };
    const providerResult = await registry.createBooking(provider, request, context);

    if (providerResult?.status === "confirmed" &&
        typeof providerResult.bookingId === "string" &&
        providerResult.bookingId.trim().length > 0 &&
        providerResult.bookingId.trim().length <= 200 &&
        !/[\u0000-\u001f]/.test(providerResult.bookingId)) {
      outcome = {
        status: "confirmed",
        pmsBookingId: providerResult.bookingId.trim(),
      };
    } else {
      // A malformed "confirmed" response is not proof of a durable PMS
      // reservation reference. Keep it uncertain for manual reconciliation.
      outcome = {
        status: "reconciliation_required",
        failureCode: providerResult?.status === "confirmed"
          ? "PMS_INVALID_CONFIRMATION"
          : "PMS_NON_FINAL_RESPONSE",
      };
    }
  } catch (error) {
    // A timeout or adapter exception may occur after the PMS created a
    // reservation. Never classify it as a definitive failure or retry it.
    outcome = {
      status: "reconciliation_required",
      failureCode: safeFailureCode(error),
    };
  }

  const persisted = await recordOutcome(
    db,
    organizationId,
    bookingId,
    attempt.idempotencyKey,
    outcome,
  );

  return {
    submitted: true,
    duplicate: false,
    status: persisted.status,
    pmsBookingId: persisted.pmsBookingId || null,
    idempotencyKey: attempt.idempotencyKey,
  };
}

module.exports = { fulfilBooking };
