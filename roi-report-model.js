"use strict";

const TYPES = new Set(["booking_confirmed", "payment_settled", "addon_paid", "refund", "chargeback"]);
const COLLECTED_TYPES = new Set(["payment_settled", "addon_paid"]);
const EVIDENCE = new Set(["provider_verified", "hotel_attested", "demo_fixture", "unverified"]);
const CURRENCY = /^[A-Z]{3}$/;

function addMinor(row, field, amount) {
  const next = row[field] + amount;
  if (!Number.isSafeInteger(next)) {
    throw new RangeError("ROI totals exceed the safe integer range for minor currency units.");
  }
  row[field] = next;
}

const ISO_TIMESTAMP_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|([+-])(\d{2}):(\d{2}))$/;

function validDate(value) {
  if (typeof value !== "string") throw new Error("A valid timezone-qualified event timestamp is required.");
  const match = ISO_TIMESTAMP_WITH_ZONE.exec(value);
  if (!match) throw new Error("A valid timezone-qualified event timestamp is required.");

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone, , offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const calendarDate = new Date(Date.UTC(year, month - 1, day));

  if (year < 1000 ||
      calendarDate.getUTCFullYear() !== year ||
      calendarDate.getUTCMonth() !== month - 1 ||
      calendarDate.getUTCDate() !== day ||
      hour > 23 || minute > 59 || second > 59) {
    throw new Error("A valid timezone-qualified event timestamp is required.");
  }

  if (zone !== "Z") {
    const offsetHour = Number(offsetHourText);
    const offsetMinute = Number(offsetMinuteText);
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
      throw new Error("A valid timezone-qualified event timestamp is required.");
    }
  }

  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("A valid timezone-qualified event timestamp is required.");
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

  // Rebuild the remaining balance of eligible collections from before this
  // reporting window. This lets a refund in the current window refer to a
  // payment settled in an earlier window without counting that old payment
  // again in current-period cash totals.
  const lifecycleOrder = (a, b) => a.at - b.at ||
    ((a.event.type === "refund" || a.event.type === "chargeback") ? 1 : 0) -
    ((b.event.type === "refund" || b.event.type === "chargeback") ? 1 : 0) ||
    a.event.eventId.localeCompare(b.event.eventId);
  const historical = [];
  for (const event of events) {
    if (!event || event.organizationId !== organizationId) continue;
    const at = validDate(event.occurredAt);
    if (at >= start) continue;
    if (!TYPES.has(event.type) ||
        !["provider_verified", "hotel_attested"].includes(event.evidenceLevel) ||
        !Number.isSafeInteger(event.amountMinor) || event.amountMinor <= 0 ||
        typeof event.currency !== "string" || !CURRENCY.test(event.currency)) continue;
    historical.push({ event, at });
  }
  historical.sort(lifecycleOrder);

  const byReference = new Map();
  const adjustmentReferences = new Set();
  const historicalEventIds = new Set();
  for (const item of historical) {
    const event = item.event;
    if (typeof event.eventId !== "string" || !event.eventId.trim() ||
        historicalEventIds.has(event.eventId)) continue;
    historicalEventIds.add(event.eventId);

    if (COLLECTED_TYPES.has(event.type)) {
      if (typeof event.externalReference !== "string" || !event.externalReference.trim()) continue;
      const key = event.evidenceLevel + ":" + event.type + ":" + event.externalReference;
      if (byReference.has(key)) byReference.set(key, null);
      else byReference.set(key, { currency: event.currency, remainingMinor: event.amountMinor });
      continue;
    }

    if (event.type !== "refund" && event.type !== "chargeback") continue;
    if (!COLLECTED_TYPES.has(event.originalType) ||
        typeof event.externalReference !== "string" || !event.externalReference.trim() ||
        typeof event.originalExternalReference !== "string" || !event.originalExternalReference.trim()) continue;
    const adjustmentKey = event.evidenceLevel + ":" + event.type + ":" + event.externalReference;
    if (adjustmentReferences.has(adjustmentKey)) continue;
    const original = byReference.get(event.evidenceLevel + ":" + event.originalType + ":" + event.originalExternalReference);
    if (!original || original.currency !== event.currency || original.remainingMinor < event.amountMinor) continue;
    adjustmentReferences.add(adjustmentKey);
    original.remainingMinor -= event.amountMinor;
  }

  // Process in-window lifecycle events chronologically, with original charges
  // before adjustments at identical timestamps. Only in-window events affect
  // this period's totals; historical events above are validation context only.
  scoped.sort(lifecycleOrder);

  const totals = new Map();
  const bucket = (currency) => {
    if (!totals.has(currency)) totals.set(currency, {
      currency,
      providerVerifiedBookingValueMinor: 0,
      providerVerifiedPaymentsMinor: 0,
      providerVerifiedAddonsMinor: 0,
      providerVerifiedAdjustmentsMinor: 0,
      providerVerifiedCollectedNetMinor: 0,
      hotelAttestedBookingValueMinor: 0,
      hotelAttestedPaymentsMinor: 0,
      hotelAttestedAddonsMinor: 0,
      hotelAttestedAdjustmentsMinor: 0,
      hotelAttestedCollectedNetMinor: 0,
      veyraLinkedHotelAttestedBookingValueMinor: 0,
      veyraLinkedHotelAttestedCollectedMinor: 0
    });
    return totals.get(currency);
  };

  for (const item of scoped) {
    const event = item.event;
    if (event.type === "refund" || event.type === "chargeback") {
      if (!COLLECTED_TYPES.has(event.originalType) ||
          typeof event.externalReference !== "string" || !event.externalReference.trim() ||
          typeof event.originalExternalReference !== "string" || !event.originalExternalReference.trim()) {
        excluded += 1;
        continue;
      }
      const adjustmentKey = event.evidenceLevel + ":" + event.type + ":" + event.externalReference;
      if (adjustmentReferences.has(adjustmentKey)) { excluded += 1; continue; }
      const original = byReference.get(event.evidenceLevel + ":" + event.originalType + ":" + event.originalExternalReference);
      if (!original || original.currency !== event.currency || original.remainingMinor < event.amountMinor) {
        excluded += 1;
        continue;
      }
      adjustmentReferences.add(adjustmentKey);
      original.remainingMinor -= event.amountMinor;
      const row = bucket(event.currency);
      const prefix = event.evidenceLevel === "provider_verified" ? "providerVerified" : "hotelAttested";
      addMinor(row, prefix + "AdjustmentsMinor", event.amountMinor);
      continue;
    }

    if (!["booking_confirmed", "payment_settled", "addon_paid"].includes(event.type) ||
        typeof event.externalReference !== "string" || !event.externalReference.trim()) {
      excluded += 1;
      continue;
    }
    const referenceKey = event.evidenceLevel + ":" + event.type + ":" + event.externalReference;
    if (byReference.has(referenceKey)) { excluded += 1; continue; }
    // Reserve every accepted external reference, including booking
    // confirmations. Otherwise repeated booking events with distinct event IDs
    // could inflate confirmed reservation value.
    byReference.set(referenceKey, COLLECTED_TYPES.has(event.type)
      ? { currency: event.currency, remainingMinor: event.amountMinor }
      : { currency: event.currency, remainingMinor: 0 });
    const row = bucket(event.currency);
    const prefix = event.evidenceLevel === "provider_verified" ? "providerVerified" : "hotelAttested";
    if (event.type === "booking_confirmed") {
      addMinor(row, prefix + "BookingValueMinor", event.amountMinor);
      if (event.evidenceLevel === "hotel_attested" && typeof event.conversationId === "string" && event.conversationId) {
        addMinor(row, "veyraLinkedHotelAttestedBookingValueMinor", event.amountMinor);
      }
    } else {
      addMinor(row, prefix + (event.type === "payment_settled" ? "PaymentsMinor" : "AddonsMinor"), event.amountMinor);
      if (event.evidenceLevel === "hotel_attested" && typeof event.conversationId === "string" && event.conversationId) {
        addMinor(row, "veyraLinkedHotelAttestedCollectedMinor", event.amountMinor);
      }
    }
  }

  const reports = [...totals.values()].map(row => {
    const providerCollectedMinor = row.providerVerifiedPaymentsMinor + row.providerVerifiedAddonsMinor;
    const hotelCollectedMinor = row.hotelAttestedPaymentsMinor + row.hotelAttestedAddonsMinor;
    if (!Number.isSafeInteger(providerCollectedMinor) || !Number.isSafeInteger(hotelCollectedMinor)) {
      throw new RangeError("ROI collected totals exceed the safe integer range for minor currency units.");
    }
    row.providerVerifiedCollectedNetMinor = providerCollectedMinor - row.providerVerifiedAdjustmentsMinor;
    row.hotelAttestedCollectedNetMinor = hotelCollectedMinor - row.hotelAttestedAdjustmentsMinor;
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
