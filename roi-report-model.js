"use strict";

const TYPES = new Set(["booking_confirmed", "addon_paid", "refund", "chargeback"]);
const EVIDENCE = new Set(["provider_verified", "hotel_attested", "demo_fixture", "unverified"]);
const CURRENCY = /^[A-Z]{3}$/;

function validDate(value) {
  const time = Date.parse(value);
  if (typeof value !== "string" || !Number.isFinite(time)) throw new Error("A valid event timestamp is required.");
  return time;
}

function aggregateHotelRoi({ organizationId, windowStart, windowEnd, events }) {
  if (typeof organizationId !== "string" || !organizationId.trim()) throw new Error("An organization scope is required.");
  const start = validDate(windowStart);
  const end = validDate(windowEnd);
  if (start >= end) throw new Error("The reporting window must have a positive duration.");
  if (!Array.isArray(events)) throw new Error("Events must be an array.");

  const seen = new Set();
  const scoped = [];
  let excluded = 0;
  for (const event of events) {
    if (!event || event.organizationId !== organizationId) continue;
    if (typeof event.eventId !== "string" || !event.eventId.trim()) throw new Error("Every scoped event requires an event ID.");
    const at = validDate(event.occurredAt);
    if (at < start || at >= end) continue;
    if (!TYPES.has(event.type) || !EVIDENCE.has(event.evidenceLevel) ||
        !Number.isSafeInteger(event.amountMinor) || event.amountMinor <= 0 ||
        typeof event.currency !== "string" || !CURRENCY.test(event.currency)) {
      excluded += 1;
      continue;
    }
    if (!["provider_verified", "hotel_attested"].includes(event.evidenceLevel)) {
      excluded += 1;
      continue;
    }
    if (seen.has(event.eventId)) { excluded += 1; continue; }
    seen.add(event.eventId);
    scoped.push({ event, at });
  }

  // Process financial lifecycle events chronologically, with original charges
  // before adjustments at an identical timestamp. This makes input ordering
  // irrelevant and prevents a refund from being rejected merely because a
  // caller supplied it before its original booking/payment event.
  scoped.sort((a, b) => a.at - b.at ||
    ((a.event.type === "refund" || a.event.type === "chargeback") ? 1 : 0) -
    ((b.event.type === "refund" || b.event.type === "chargeback") ? 1 : 0) ||
    a.event.eventId.localeCompare(b.event.eventId));

  const totals = new Map();
  const byReference = new Map();
  const adjustmentReferences = new Set();
  const bucket = (currency) => {
    if (!totals.has(currency)) totals.set(currency, {
      currency, providerVerifiedBookingsMinor: 0, providerVerifiedAddonsMinor: 0,
      providerVerifiedAdjustmentsMinor: 0, hotelAttestedBookingsMinor: 0,
      hotelAttestedAddonsMinor: 0, hotelAttestedAdjustmentsMinor: 0,
      veyraLinkedHotelAttestedMinor: 0, verifiedNetMinor: 0, hotelAttestedNetMinor: 0
    });
    return totals.get(currency);
  };

  for (const item of scoped) {
    const event = item.event;
    const key = event.evidenceLevel + ":" + event.externalReference;
    if (event.type === "refund" || event.type === "chargeback") {
      if (typeof event.externalReference !== "string" || !event.externalReference.trim() ||
          typeof event.originalExternalReference !== "string" || !event.originalExternalReference.trim()) {
        excluded += 1;
        continue;
      }
      const adjustmentKey = event.evidenceLevel + ":" + event.type + ":" + event.externalReference;
      if (adjustmentReferences.has(adjustmentKey)) { excluded += 1; continue; }
      const original = byReference.get(event.evidenceLevel + ":" + event.originalExternalReference);
      if (!original || original.currency !== event.currency || original.remainingMinor < event.amountMinor) {
        excluded += 1;
        continue;
      }
      adjustmentReferences.add(adjustmentKey);
      original.remainingMinor -= event.amountMinor;
      const row = bucket(event.currency);
      const prefix = event.evidenceLevel === "provider_verified" ? "providerVerified" : "hotelAttested";
      row[prefix + "AdjustmentsMinor"] += event.amountMinor;
      continue;
    }
    if (![ "booking_confirmed", "addon_paid" ].includes(event.type) ||
        typeof event.externalReference !== "string" || !event.externalReference.trim()) {
      excluded += 1;
      continue;
    }
    if (byReference.has(key)) { excluded += 1; continue; }
    byReference.set(key, { currency: event.currency, remainingMinor: event.amountMinor });
    const row = bucket(event.currency);
    const prefix = event.evidenceLevel === "provider_verified" ? "providerVerified" : "hotelAttested";
    row[prefix + (event.type === "booking_confirmed" ? "BookingsMinor" : "AddonsMinor")] += event.amountMinor;
    if (event.evidenceLevel === "hotel_attested" && typeof event.conversationId === "string" && event.conversationId) {
      row.veyraLinkedHotelAttestedMinor += event.amountMinor;
    }
  }

  const reports = [...totals.values()].map(row => {
    row.verifiedNetMinor = row.providerVerifiedBookingsMinor + row.providerVerifiedAddonsMinor - row.providerVerifiedAdjustmentsMinor;
    row.hotelAttestedNetMinor = row.hotelAttestedBookingsMinor + row.hotelAttestedAddonsMinor - row.hotelAttestedAdjustmentsMinor;
    return Object.freeze(row);
  }).sort((a, b) => a.currency.localeCompare(b.currency));

  return Object.freeze({
    organizationId,
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(end).toISOString(),
    windowSemantics: "occurredAt in [windowStart, windowEnd)",
    currencies: Object.freeze(reports),
    excludedEventCount: excluded,
    influencedConversations: null,
    estimatedStaffTimeSavedMinutes: null,
    causationClaimed: false
  });
}

module.exports = { aggregateHotelRoi };
