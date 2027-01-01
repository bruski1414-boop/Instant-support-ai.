"use strict";

const ISO_TIMESTAMP_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function validTimestamp(value, label) {
  if (typeof value !== "string" || !ISO_TIMESTAMP_WITH_ZONE.test(value)) {
    throw new TypeError(label + " must be a timezone-qualified ISO date-time.");
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || calendar.getUTCFullYear() !== year ||
      calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day ||
      hour > 23 || minute > 59 || second > 59) {
    throw new TypeError(label + " must be a valid calendar date and time.");
  }
  const zone = value.endsWith("Z") ? "Z" : value.slice(-6);
  if (zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
      throw new TypeError(label + " has an invalid UTC offset.");
    }
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new TypeError(label + " is invalid.");
  return parsed;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function nonNegativeMinutes(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10000000) {
    throw new TypeError(label + " must be a non-negative safe integer.");
  }
  return value;
}

function aggregateOperationalEvidence({
  organizationId,
  windowStart,
  windowEnd,
  staffEffortObservations,
  conversationEvidence
}) {
  if (!nonEmpty(organizationId)) throw new TypeError("An organization scope is required.");
  const start = validTimestamp(windowStart, "windowStart");
  const end = validTimestamp(windowEnd, "windowEnd");
  if (start >= end) throw new RangeError("The reporting window must have a positive duration.");
  if (!Array.isArray(staffEffortObservations) || !Array.isArray(conversationEvidence)) {
    throw new TypeError("Operational evidence collections must be arrays.");
  }

  const observations = new Map();
  let duplicateObservationCount = 0;
  for (const item of staffEffortObservations) {
    if (!item || item.organizationId !== organizationId) continue;
    const occurredAt = validTimestamp(item.occurredAt, "staff observation occurredAt");
    if (occurredAt < start || occurredAt >= end) continue;
    if (!nonEmpty(item.observationId) || !nonEmpty(item.workflowReference) ||
        !nonEmpty(item.measuredBy) || !nonEmpty(item.sourceReference) ||
        item.evidenceLevel !== "hotel_attested") {
      throw new TypeError("Staff-effort observations require hotel attestation and auditable opaque references.");
    }
    const baselineMinutes = nonNegativeMinutes(item.baselineMinutes, "baselineMinutes");
    const observedMinutes = nonNegativeMinutes(item.observedMinutes, "observedMinutes");
    const normalized = {
      observationId: item.observationId.trim(),
      workflowReference: item.workflowReference.trim(),
      occurredAt: new Date(occurredAt).toISOString(),
      baselineMinutes,
      observedMinutes,
      measuredBy: item.measuredBy.trim(),
      sourceReference: item.sourceReference.trim(),
      evidenceLevel: item.evidenceLevel
    };
    const prior = observations.get(normalized.observationId);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(normalized)) {
        throw new Error("A staff observation ID was reused with conflicting evidence.");
      }
      duplicateObservationCount += 1;
      continue;
    }
    observations.set(normalized.observationId, normalized);
  }

  let measuredBaselineStaffMinutes = 0;
  let observedStaffMinutes = 0;
  for (const item of observations.values()) {
    measuredBaselineStaffMinutes += item.baselineMinutes;
    observedStaffMinutes += item.observedMinutes;
    if (!Number.isSafeInteger(measuredBaselineStaffMinutes) || !Number.isSafeInteger(observedStaffMinutes)) {
      throw new RangeError("Aggregated staff minutes exceed the safe integer range.");
    }
  }

  const conversations = new Map();
  let duplicateConversationCount = 0;
  for (const item of conversationEvidence) {
    if (!item || item.organizationId !== organizationId) continue;
    const occurredAt = validTimestamp(item.occurredAt, "conversation occurredAt");
    if (occurredAt < start || occurredAt >= end) continue;
    const attestedAt = validTimestamp(item.attestedAt, "conversation attestedAt");
    if (!nonEmpty(item.conversationReference) || !nonEmpty(item.attestedBy) ||
        !nonEmpty(item.sourceReference) || item.evidenceLevel !== "hotel_attested" ||
        !["influenced", "not_influenced"].includes(item.influenceStatus)) {
      throw new TypeError("Conversation influence requires explicit hotel-attested evidence and an opaque reference.");
    }
    const normalized = {
      conversationReference: item.conversationReference.trim(),
      influenceStatus: item.influenceStatus,
      attestedBy: item.attestedBy.trim(),
      attestedAt: new Date(attestedAt).toISOString(),
      sourceReference: item.sourceReference.trim()
    };
    const prior = conversations.get(normalized.conversationReference);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(normalized)) {
        throw new Error("A conversation reference was reused with conflicting influence evidence.");
      }
      duplicateConversationCount += 1;
      continue;
    }
    conversations.set(normalized.conversationReference, normalized);
  }

  const hotelAttestedInfluencedConversationCount = [...conversations.values()]
    .filter(item => item.influenceStatus === "influenced").length;

  return Object.freeze({
    organizationId,
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(end).toISOString(),
    windowSemantics: "occurredAt in [windowStart, windowEnd)",
    staffEffortObservationCount: observations.size,
    duplicateObservationCount,
    measuredBaselineStaffMinutes: observations.size ? measuredBaselineStaffMinutes : null,
    observedStaffMinutes: observations.size ? observedStaffMinutes : null,
    measuredStaffEffortDifferenceMinutes: observations.size ? measuredBaselineStaffMinutes - observedStaffMinutes : null,
    hotelAttestedConversationCount: conversations.size ? conversations.size : null,
    hotelAttestedInfluencedConversationCount: conversations.size ? hotelAttestedInfluencedConversationCount : null,
    duplicateConversationCount,
    staffTimeSavedMinutes: null,
    causationClaimed: false,
    limitations: Object.freeze([
      "Staff-effort difference is a descriptive comparison of hotel-attested paired observations, not proof that Veyra caused the difference.",
      "No extrapolation is made from sampled observations to unobserved conversations or future periods.",
      "Influenced-conversation counts are explicit hotel attestations, not causal or incremental revenue claims.",
      "Missing or unmeasured evidence is not converted to zero."
    ])
  });
}

module.exports = { aggregateOperationalEvidence };
