"use strict";

const OUTCOMES = Object.freeze(["available", "unavailable", "held", "released", "confirmed", "not_found", "pending", "rejected", "unknown", "needs_staff"]);
const REF = /^[A-Za-z0-9._:-]{1,200}$/;
const CURRENCY = /^[A-Z]{3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function validTimestamp(value, nowMs = Date.now()) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const datePart = value.slice(0, 10);
  const date = new Date(`${datePart}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== datePart) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > nowMs;
}

function validRef(value) {
  return typeof value === "string" && REF.test(value);
}

function validMoney(amountMinor, currency) {
  return Number.isSafeInteger(amountMinor) && amountMinor > 0 &&
    typeof currency === "string" && CURRENCY.test(currency);
}

function validLookupIdentity(result) {
  return ["tenantId", "bookingOperationId", "idempotencyKey", "requestFingerprint"]
    .every(key => typeof result[key] === "string" && result[key].trim().length > 0 && result[key].length <= 200);
}

function invalid(code) {
  return { ok: false, status: "needs_staff", code };
}

function validateProviderOutcome(method, result, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() :
    options.now === undefined ? Date.now() : new Date(options.now).getTime();
  if (!Number.isFinite(nowMs)) return invalid("invalid_validation_clock");
  if (!result || typeof result !== "object" || Array.isArray(result)) return invalid("invalid_provider_response");
  if (!OUTCOMES.includes(result.status)) return invalid("unknown_provider_status");

  if (method === "getReservationByIdempotencyKey" && !validLookupIdentity(result)) {
    return invalid("provider_lookup_identity_incomplete");
  }

  if (result.status === "not_found") {
    if (method !== "getReservationByIdempotencyKey" || result.authoritative !== true || result.absenceFinal !== true) {
      return invalid("provider_absence_not_authoritative");
    }
    return { ok: true, status: "not_found", actionable: true };
  }

  // Unknown, pending, rejected and staff-required outcomes are never promoted.
  if (["unknown", "pending", "rejected", "needs_staff"].includes(result.status)) {
    return { ok: true, status: result.status, actionable: false, reasonCode: result.reasonCode || null };
  }

  if (method === "searchAvailability") {
    if (!["available", "unavailable"].includes(result.status)) return invalid("invalid_availability_status");
    if (result.status === "available" &&
        (!Array.isArray(result.offers) || result.offers.length === 0 ||
         result.offers.some(offer => !offer || !validRef(offer.offerReference) ||
           !validRef(offer.roomTypeReference) || !validMoney(offer.totalAmountMinor, offer.currency) ||
           !validTimestamp(offer.expiresAt, nowMs)))) {
      return invalid("invalid_provider_offer");
    }
    return { ok: true, status: result.status, actionable: result.status === "available" };
  }

  if (method === "getOffer") {
    if (result.status !== "available" || !validRef(result.offerReference) ||
        !validRef(result.roomTypeReference) || !validMoney(result.totalAmountMinor, result.currency) ||
        !validTimestamp(result.expiresAt, nowMs)) return invalid("invalid_provider_offer");
    return { ok: true, status: "available", actionable: true };
  }

  if (method === "createHold" || method === "getHold") {
    if (result.status !== "held" || !validRef(result.providerHoldRef) ||
        result.providerHoldStatus !== "held" || !validTimestamp(result.holdExpiresAt, nowMs)) {
      return invalid("verified_provider_hold_required");
    }
    return { ok: true, status: "held", actionable: true };
  }

  if (method === "confirmReservation" || method === "getReservation" ||
      method === "getReservationByIdempotencyKey") {
    if (result.status !== "confirmed" || !validRef(result.providerReservationRef) ||
        result.providerStatus !== "confirmed" || result.guestDetailsPersisted !== true) {
      return invalid("verified_pms_confirmation_required");
    }
    return { ok: true, status: "confirmed", actionable: true };
  }

  if (method === "releaseHold") {
    if (result.status !== "released" || !validRef(result.providerHoldRef)) {
      return invalid("unverified_hold_release");
    }
    return { ok: true, status: "released", actionable: true };
  }

  return invalid("unsupported_provider_method");
}

module.exports = { OUTCOMES, validateProviderOutcome };
