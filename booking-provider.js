"use strict";

const REQUIRED_PROVIDER_METHODS = Object.freeze([
  "searchAvailability",
  "getOffer",
  "createHold",
  "getHold",
  "releaseHold",
  "confirmReservation",
  "getReservation",
  "getReservationByIdempotencyKey",
]);

function inspectBookingProvider(adapter) {
  if (!adapter || typeof adapter !== "object") {
    return { ready: false, provider: null, missingMethods: [...REQUIRED_PROVIDER_METHODS] };
  }

  const missingMethods = REQUIRED_PROVIDER_METHODS.filter(
    (method) => typeof adapter[method] !== "function"
  );
  const provider = typeof adapter.provider === "string" && adapter.provider.trim()
    ? adapter.provider.trim().slice(0, 80)
    : null;

  if (!provider) missingMethods.push("provider");

  return {
    ready: missingMethods.length === 0,
    provider,
    missingMethods,
  };
}

function requireBookingProvider(adapter) {
  const result = inspectBookingProvider(adapter);
  if (!result.ready) {
    const error = new Error("Booking provider is not ready for inventory-safe reservations.");
    error.code = "BOOKING_PROVIDER_CAPABILITIES_MISSING";
    error.missingMethods = result.missingMethods;
    throw error;
  }
  return adapter;
}

module.exports = { REQUIRED_PROVIDER_METHODS, inspectBookingProvider, requireBookingProvider };
