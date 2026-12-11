"use strict";

const { validateProviderOutcome } = require("./booking-provider-result");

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


function safeProviderResult(method, raw) {
  const fields = {
    getOffer: ["offerReference", "roomTypeReference", "totalAmountMinor", "currency", "expiresAt"],
    createHold: ["providerHoldRef", "providerHoldStatus", "holdExpiresAt"],
    getHold: ["providerHoldRef", "providerHoldStatus", "holdExpiresAt"],
    releaseHold: ["providerHoldRef"],
    confirmReservation: ["providerReservationRef", "providerStatus", "guestDetailsPersisted"],
    getReservation: ["providerReservationRef", "providerStatus", "guestDetailsPersisted"],
    getReservationByIdempotencyKey: ["providerReservationRef", "providerStatus", "guestDetailsPersisted", "authoritative", "absenceFinal", "tenantId", "bookingOperationId", "idempotencyKey", "requestFingerprint"],
  };
  if (method === "searchAvailability") {
    return {
      offers: raw.offers.map(offer => ({
        offerReference: offer.offerReference,
        roomTypeReference: offer.roomTypeReference,
        totalAmountMinor: offer.totalAmountMinor,
        currency: offer.currency,
        expiresAt: offer.expiresAt,
      })),
    };
  }
  const result = {};
  for (const field of fields[method] || []) result[field] = raw[field];
  return result;
}

async function invokeBookingProvider(adapter, method, args = [], options = {}) {
  const provider = requireBookingProvider(adapter);
  if (!REQUIRED_PROVIDER_METHODS.includes(method)) {
    return { ok: false, status: "needs_staff", actionable: false, code: "unsupported_provider_method" };
  }
  try {
    const raw = await provider[method](...args);
    const validated = validateProviderOutcome(method, raw, options);
    if (!validated.ok || !validated.actionable) return validated;
    return { ...validated, result: safeProviderResult(method, raw) };
  } catch {
    // A timeout/error after a write may mean the provider completed the action.
    // Never retry here or report success; reconciliation must query by idempotency key.
    return { ok: true, status: "unknown", actionable: false, reasonCode: "provider_call_outcome_unknown" };
  }
}

module.exports = { REQUIRED_PROVIDER_METHODS, inspectBookingProvider, requireBookingProvider, invokeBookingProvider };
