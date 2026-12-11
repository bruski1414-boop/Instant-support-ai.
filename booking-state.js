"use strict";

const STATES = Object.freeze([
  "availability_checked",
  "hold_pending",
  "held",
  "payment_pending",
  "payment_verified",
  "reservation_confirm_pending",
  "confirmed",
  "unavailable",
  "hold_expired",
  "payment_failed",
  "payment_expired",
  "confirmation_unknown",
  "reconciliation_required",
  "staff_review",
  "cancelled",
]);

const TRANSITIONS = Object.freeze({
  availability_checked: ["hold_pending", "unavailable", "staff_review"],
  hold_pending: ["held", "hold_expired", "staff_review", "cancelled"],
  held: ["payment_pending", "hold_expired", "staff_review", "cancelled"],
  payment_pending: ["payment_verified", "payment_failed", "payment_expired", "reconciliation_required", "staff_review"],
  payment_verified: ["reservation_confirm_pending", "reconciliation_required", "staff_review"],
  reservation_confirm_pending: ["confirmed", "confirmation_unknown", "reconciliation_required", "staff_review"],
  confirmation_unknown: ["confirmed", "reconciliation_required", "staff_review"],
  reconciliation_required: ["confirmed", "staff_review", "cancelled"],
  staff_review: ["confirmed", "reconciliation_required", "cancelled"],
  unavailable: [],
  hold_expired: [],
  payment_failed: [],
  payment_expired: [],
  confirmed: [],
  cancelled: [],
});

// Booking amounts are stored as numeric(12,2). Convert decimal strings to
// integer minor units before comparing them with provider webhook evidence.
function amountToMinorUnits(value) {
  // Reject numbers that would need rounding: silently rounding a deposit
  // could make a payment amount differ from the hotel's quoted amount.
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || value >= 10_000_000_000) return null;
    const scaled = value * 100;
    const rounded = Math.round(scaled);
    if (Math.abs(scaled - rounded) > 1e-7 || !Number.isSafeInteger(rounded)) return null;
    return rounded;
  }

  const raw = String(value ?? "");
  if (!/^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,2})?$/.test(raw)) return null;
  const [whole, fraction = ""] = raw.split(".");
  const minor = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  return Number.isSafeInteger(minor) ? minor : null;
}

function hasText(value, maxLength = 200) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength;
}

function transitionBooking(current, nextState, evidence = {}, options = {}) {
  const suppliedNow = options.now instanceof Date ? options.now.getTime() : options.now;
  const nowMs = Number.isFinite(suppliedNow) ? suppliedNow : Date.now();
  if (!current || !STATES.includes(current.state)) {
    return { ok: false, code: "invalid_current_state" };
  }
  if (!STATES.includes(nextState)) {
    return { ok: false, code: "invalid_next_state" };
  }
  if (!TRANSITIONS[current.state].includes(nextState)) {
    return { ok: false, code: "transition_not_allowed" };
  }

  if (nextState === "held") {
    const expiry = Date.parse(evidence.holdExpiresAt || "");
    if (evidence.providerHoldStatus !== "held" || !evidence.providerHoldRef || !Number.isFinite(expiry) || expiry <= nowMs) {
      return { ok: false, code: "valid_provider_hold_required" };
    }
  }

  if (nextState === "payment_pending") {
    const holdExpiry = Date.parse(current.holdExpiresAt || "");
    if (current.state !== "held" || !current.providerHoldRef ||
        !Number.isFinite(holdExpiry) || holdExpiry <= nowMs) {
      return { ok: false, code: "active_provider_hold_required" };
    }
    if (amountToMinorUnits(current.depositAmount) === null || amountToMinorUnits(current.depositAmount) <= 0) {
      return { ok: false, code: "valid_deposit_amount_required" };
    }
  }

  if (nextState === "payment_verified") {
    const verifiedAt = Date.parse(evidence.paymentVerifiedAt || "");
    const expectedAmountMinor = amountToMinorUnits(current.depositAmount);
    const operationMatches = typeof current.id === "string" &&
      current.id.length > 0 &&
      evidence.bookingOperationId === current.id;
    const amountMatches = expectedAmountMinor !== null &&
      Number.isSafeInteger(evidence.amountMinor) &&
      evidence.amountMinor > 0 &&
      evidence.amountMinor === expectedAmountMinor;
    const currencyMatches = typeof current.currency === "string" &&
      /^[A-Z]{3}$/.test(current.currency) &&
      evidence.currency === current.currency;

    if (evidence.paymentVerified !== true || !hasText(evidence.paymentReference) ||
        !["signed_webhook", "server_lookup"].includes(evidence.paymentVerificationSource) ||
        !Number.isFinite(verifiedAt) || verifiedAt > nowMs ||
        !operationMatches || !amountMatches || !currencyMatches) {
      return { ok: false, code: "verified_payment_evidence_required" };
    }
  }

  if (nextState === "reservation_confirm_pending" && current.state !== "payment_verified") {
    return { ok: false, code: "verified_deposit_required" };
  }

  if (nextState === "confirmed") {
    if (!hasText(evidence.providerReservationRef) ||
        evidence.providerStatus !== "confirmed" ||
        evidence.guestDetailsPersisted !== true) {
      return { ok: false, code: "verified_pms_confirmation_required" };
    }
  }

  if (nextState === "confirmation_unknown" && !evidence.reasonCode) {
    return { ok: false, code: "unknown_confirmation_reason_required" };
  }

  if (nextState === "reconciliation_required" && !evidence.reasonCode) {
    return { ok: false, code: "reconciliation_reason_required" };
  }

  if (nextState === "staff_review" && !evidence.reasonCode) {
    return { ok: false, code: "staff_review_reason_required" };
  }

  return {
    ok: true,
    fromState: current.state,
    toState: nextState,
    version: Number(current.version || 0) + 1,
    evidence: {
      providerHoldRef: nextState === "held" ? evidence.providerHoldRef : undefined,
      holdExpiresAt: nextState === "held" ? evidence.holdExpiresAt : undefined,
      paymentReference: nextState === "payment_verified" ? evidence.paymentReference : undefined,
      paymentAmountMinor: nextState === "payment_verified" ? evidence.amountMinor : undefined,
      paymentCurrency: nextState === "payment_verified" ? evidence.currency : undefined,
      paymentVerificationSource: nextState === "payment_verified" ? evidence.paymentVerificationSource : undefined,
      paymentVerifiedAt: nextState === "payment_verified" ? evidence.paymentVerifiedAt : undefined,
      providerReservationRef: nextState === "confirmed" ? evidence.providerReservationRef : undefined,
    },
  };
}

module.exports = { STATES, TRANSITIONS, transitionBooking, amountToMinorUnits };
