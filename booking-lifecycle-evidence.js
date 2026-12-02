"use strict";

const { createHash } = require("node:crypto");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER = /^[a-z][a-z0-9_-]{1,39}$/;
const STATUSES = new Set(["confirmed", "modified", "checked_in", "checked_out", "cancelled", "no_show"]);
const SOURCES = Object.freeze({
  read_only_lookup: "pms_adapter_lookup",
  verified_webhook: "pms_adapter_webhook",
});
const VERIFIED = new WeakSet();
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function fail(code, message) {
  const error = new TypeError(message);
  error.code = code;
  throw error;
}

function requiredUuid(value, field) {
  if (typeof value !== "string" || !UUID.test(value)) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", field + " must be a valid UUID.");
  }
  return value.toLowerCase();
}

function requiredProvider(value) {
  if (typeof value !== "string" || !PROVIDER.test(value)) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "A normalized PMS provider identifier is required.");
  }
  return value;
}

function requiredReference(value) {
  if (typeof value !== "string") fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "A PMS reservation reference is required.");
  const reference = value.trim();
  if (!reference || reference.length > 160 || /[\x00-\x1f\x7f]/.test(reference) || /^https?:\/\//i.test(reference)) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "The PMS reservation reference must be an opaque, non-URL identifier.");
  }
  return reference;
}

function requiredTimestamp(value, field) {
  if (typeof value !== "string") fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", field + " must include an explicit timezone.");
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", field + " must be an ISO-8601 timestamp with an explicit timezone.");
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day ||
      hour > 23 || minute > 59 || second > 59) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", field + " must be a real calendar timestamp.");
  }
  if (match[7] !== "Z") {
    const offset = /[+-](\d{2}):(\d{2})$/.exec(match[7]);
    const offsetHours = Number(offset[1]), offsetMinutes = Number(offset[2]);
    if (offsetMinutes > 59 || offsetHours > 14 || (offsetHours === 14 && offsetMinutes !== 0)) {
      fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", field + " has an invalid timezone offset.");
    }
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", field + " is invalid.");
  return new Date(milliseconds).toISOString();
}

/**
 * Create a provider-lifecycle snapshot only after a trusted PMS adapter has
 * verified and normalized its source. A caller-supplied boolean is not proof:
 * the verifier must return the source-specific method expected below.
 */
async function createVerifiedBookingLifecycleEvidence(input = {}) {
  const organizationId = requiredUuid(input.organizationId, "organizationId");
  const bookingId = requiredUuid(input.bookingId, "bookingId");
  const provider = requiredProvider(input.provider);
  const reservationReference = requiredReference(input.reservationReference);
  const status = typeof input.status === "string" ? input.status.trim().toLowerCase() : "";
  if (!STATUSES.has(status)) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "A supported provider reservation lifecycle status is required.");
  }
  const source = input.source;
  if (!Object.hasOwn(SOURCES, source)) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "Evidence source must be a read-only lookup or a verified provider webhook.");
  }
  const providerUpdatedAt = requiredTimestamp(input.providerUpdatedAt, "providerUpdatedAt");
  const observedAt = requiredTimestamp(input.observedAt, "observedAt");
  if (Date.parse(providerUpdatedAt) > Date.parse(observedAt) + MAX_FUTURE_SKEW_MS) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "Provider update time is too far in the future.");
  }

  const sourceEventId = input.sourceEventId === undefined || input.sourceEventId === null
    ? null
    : typeof input.sourceEventId === "string" ? input.sourceEventId.trim() : "";
  if (source === "verified_webhook" && (!sourceEventId || sourceEventId.length > 200 || /[\x00-\x1f\x7f]/.test(sourceEventId))) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "A verified webhook lifecycle event requires a valid provider event ID.");
  }
  if (source === "read_only_lookup" && sourceEventId !== null) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "Read-only lookup snapshots must not invent a provider event ID.");
  }
  if (typeof input.verify !== "function") {
    fail("BOOKING_LIFECYCLE_VERIFIER_REQUIRED", "A trusted PMS adapter verifier is required.");
  }

  const claim = Object.freeze({
    organizationId, bookingId, provider, reservationReference, status,
    providerUpdatedAt, observedAt, source, sourceEventId,
  });
  let decision;
  try {
    decision = await input.verify(claim);
  } catch {
    fail("BOOKING_LIFECYCLE_VERIFICATION_FAILED", "The PMS lifecycle evidence could not be verified.");
  }
  if (!decision || decision.verified !== true || decision.method !== SOURCES[source]) {
    fail("BOOKING_LIFECYCLE_VERIFICATION_FAILED", "The PMS lifecycle evidence did not pass the required provider verification.");
  }

  // Status identity excludes local observation time and webhook event identity.
  // Re-reading the same provider state later must not manufacture a new status.
  const statusIdentity = {
    organizationId, bookingId, provider, reservationReference, status, providerUpdatedAt,
  };
  const statusFingerprint = createHash("sha256").update(JSON.stringify(statusIdentity)).digest("hex");
  const payloadIdentity = { ...statusIdentity, source, sourceEventId };
  const payloadSha256 = createHash("sha256").update(JSON.stringify(payloadIdentity)).digest("hex");
  const evidence = Object.freeze({
    ...claim,
    statusFingerprint,
    payloadSha256,
    evidenceKey: sourceEventId ? "event:" + sourceEventId : "snapshot:" + statusFingerprint,
    evidenceStatus: "provider_verified",
  });
  VERIFIED.add(evidence);
  return evidence;
}

/**
 * Resolve two provider snapshots without relying on arrival order.
 * Equal timestamps with different provider states are ambiguous and never
 * overwrite the existing current status.
 */
function resolveBookingLifecycleEvidence(current, incoming) {
  if (!VERIFIED.has(incoming)) {
    fail("UNVERIFIED_BOOKING_LIFECYCLE_EVIDENCE", "Incoming lifecycle evidence must be created by the trusted verifier.");
  }
  if (current !== null && current !== undefined && !VERIFIED.has(current)) {
    fail("UNVERIFIED_BOOKING_LIFECYCLE_EVIDENCE", "Current lifecycle evidence must be verifier-created evidence.");
  }
  if (!current) return Object.freeze({ outcome: "applied", current: incoming });

  for (const field of ["organizationId", "bookingId", "provider", "reservationReference"]) {
    if (current[field] !== incoming[field]) {
      fail("BOOKING_LIFECYCLE_IDENTITY_MISMATCH", "Lifecycle snapshots must refer to the same tenant, booking and provider reservation.");
    }
  }

  const currentTime = Date.parse(current.providerUpdatedAt);
  const incomingTime = Date.parse(incoming.providerUpdatedAt);
  if (incomingTime < currentTime) return Object.freeze({ outcome: "stale", current });
  if (incomingTime === currentTime) {
    if (current.statusFingerprint === incoming.statusFingerprint) {
      return Object.freeze({ outcome: "duplicate", current });
    }
    return Object.freeze({
      outcome: "ambiguous",
      current,
      reason: "conflicting_provider_status_at_same_timestamp",
    });
  }
  return Object.freeze({ outcome: "applied", current: incoming });
}

function classifyBookingLifecycleStatus(status) {
  if (!STATUSES.has(status)) fail("INVALID_BOOKING_LIFECYCLE_STATUS", "A supported provider reservation lifecycle status is required.");
  const countsAsProviderConfirmedReservation = !["cancelled", "no_show"].includes(status);
  const countsAsCurrentStay = ["confirmed", "modified", "checked_in"].includes(status);
  const classification = status === "cancelled" ? "cancelled"
    : status === "no_show" ? "no_show"
    : status === "checked_out" ? "completed"
    : status === "checked_in" ? "in_house"
    : "confirmed";
  return Object.freeze({ status, classification, countsAsProviderConfirmedReservation, countsAsCurrentStay });
}

function summarizeBookingLifecycleEvidence({ snapshots, organizationId, windowStart, windowEnd } = {}) {
  const tenantId = requiredUuid(organizationId, "organizationId");
  const start = requiredTimestamp(windowStart, "windowStart");
  const end = requiredTimestamp(windowEnd, "windowEnd");
  if (Date.parse(start) >= Date.parse(end)) {
    fail("INVALID_BOOKING_LIFECYCLE_WINDOW", "The lifecycle reporting window must have a positive duration.");
  }
  if (!Array.isArray(snapshots) || snapshots.length > 100000) {
    fail("INVALID_BOOKING_LIFECYCLE_EVIDENCE", "A bounded lifecycle snapshot array is required.");
  }
  if (!snapshots.length) {
    return Object.freeze({
      status: "not_available",
      windowStart: start,
      windowEnd: end,
      providerStatusEventsInWindow: null,
      trackedReservations: null,
      providerConfirmedReservations: null,
      currentStays: null,
      completedStays: null,
      cancelledReservations: null,
      noShowReservations: null,
      ambiguousReservations: null,
      duplicateSnapshotCount: 0,
      staleSnapshotCount: 0,
      reason: "No verified provider lifecycle snapshots were supplied.",
    });
  }

  const grouped = new Map();
  const eventKeysInWindow = new Set();
  let duplicateSnapshotCount = 0;
  let staleSnapshotCount = 0;

  for (const snapshot of snapshots) {
    if (!VERIFIED.has(snapshot)) {
      fail("UNVERIFIED_BOOKING_LIFECYCLE_EVIDENCE", "Every lifecycle snapshot must be created by the trusted provider verifier.");
    }
    if (snapshot.organizationId !== tenantId) {
      fail("BOOKING_LIFECYCLE_TENANT_MISMATCH", "Lifecycle evidence belongs to a different hotel workspace.");
    }
    if (Date.parse(snapshot.providerUpdatedAt) >= Date.parse(start) &&
        Date.parse(snapshot.providerUpdatedAt) < Date.parse(end)) {
      eventKeysInWindow.add(snapshot.evidenceKey);
    }
    const identity = {
      organizationId: snapshot.organizationId,
      bookingId: snapshot.bookingId,
      provider: snapshot.provider,
      reservationReference: snapshot.reservationReference,
    };
    const entry = grouped.get(snapshot.bookingId) || { current: null, ambiguousAt: null, identity };
    // Preserve and enforce reservation identity even while a timestamp
    // conflict has temporarily cleared entry.current. Otherwise a later
    // snapshot for a different provider reservation could bypass the
    // identity checks in resolveBookingLifecycleEvidence during recovery.
    for (const field of ["organizationId", "bookingId", "provider", "reservationReference"]) {
      if (entry.identity[field] !== identity[field]) {
        fail("BOOKING_LIFECYCLE_IDENTITY_MISMATCH", "Lifecycle snapshots must refer to the same tenant, booking and provider reservation.");
      }
    }
    if (entry.ambiguousAt) {
      const incomingTime = Date.parse(snapshot.providerUpdatedAt);
      if (incomingTime <= entry.ambiguousAt) {
        staleSnapshotCount += 1;
      } else {
        entry.current = snapshot;
        entry.ambiguousAt = null;
      }
      grouped.set(snapshot.bookingId, entry);
      continue;
    }
    if (!entry.current) {
      entry.current = snapshot;
      grouped.set(snapshot.bookingId, entry);
      continue;
    }
    const result = resolveBookingLifecycleEvidence(entry.current, snapshot);
    if (result.outcome === "duplicate") duplicateSnapshotCount += 1;
    else if (result.outcome === "stale") staleSnapshotCount += 1;
    else if (result.outcome === "ambiguous") {
      entry.current = null;
      entry.ambiguousAt = Date.parse(snapshot.providerUpdatedAt);
    } else {
      entry.current = result.current;
    }
    grouped.set(snapshot.bookingId, entry);
  }

  const counts = {
    trackedReservations: grouped.size,
    providerConfirmedReservations: 0,
    currentStays: 0,
    completedStays: 0,
    cancelledReservations: 0,
    noShowReservations: 0,
  };
  let ambiguousReservations = 0;
  for (const entry of grouped.values()) {
    if (entry.ambiguousAt) {
      ambiguousReservations += 1;
      continue;
    }
    const snapshot = entry.current;
    if (!snapshot) continue;
    const classification = classifyBookingLifecycleStatus(snapshot.status);
    if (classification.countsAsProviderConfirmedReservation) counts.providerConfirmedReservations += 1;
    if (classification.countsAsCurrentStay) counts.currentStays += 1;
    if (classification.classification === "completed") counts.completedStays += 1;
    if (classification.classification === "cancelled") counts.cancelledReservations += 1;
    if (classification.classification === "no_show") counts.noShowReservations += 1;
  }

  return Object.freeze({
    status: ambiguousReservations ? "partial_ambiguous" : "available",
    windowStart: start,
    windowEnd: end,
    providerStatusEventsInWindow: eventKeysInWindow.size,
    ...counts,
    ambiguousReservations,
    duplicateSnapshotCount,
    staleSnapshotCount,
    note: "Current status is derived from the newest verified provider timestamp across the supplied snapshots. Equal-time conflicts are excluded unless a later provider timestamp resolves them. This summary is not payment settlement, incremental revenue or proof of Veyra causation.",
  });
}

module.exports = {
  STATUSES: Object.freeze(Array.from(STATUSES)),
  SOURCES,
  createVerifiedBookingLifecycleEvidence,
  resolveBookingLifecycleEvidence,
  classifyBookingLifecycleStatus,
  summarizeBookingLifecycleEvidence,
};
