"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fixture = require("../fixtures/booking-lifecycle-evidence");
const {
  createVerifiedBookingLifecycleEvidence,
  resolveBookingLifecycleEvidence,
  classifyBookingLifecycleStatus,
  summarizeBookingLifecycleEvidence,
} = require("../booking-lifecycle-evidence");

const verifyLookup = async () => ({ verified: true, method: "pms_adapter_lookup" });
const verifyWebhook = async () => ({ verified: true, method: "pms_adapter_webhook" });

async function snapshot(booking, value, overrides = {}) {
  return createVerifiedBookingLifecycleEvidence({
    organizationId: fixture.organizationId,
    bookingId: booking.bookingId,
    provider: booking.provider,
    reservationReference: booking.reservationReference,
    source: "read_only_lookup",
    ...value,
    ...overrides,
    verify: verifyLookup,
  });
}

test("synthetic fixtures are explicitly labelled and contain no guest contact fields", () => {
  assert.match(fixture.label, /SYNTHETIC TEST FIXTURES/);
  for (const booking of fixture.bookings) {
    assert.equal(Object.hasOwn(booking, "guestName"), false);
    assert.equal(Object.hasOwn(booking, "guestPhone"), false);
    assert.equal(Object.hasOwn(booking, "guestEmail"), false);
  }
});

test("normalizes offset timestamps and requires a source-specific trusted verifier", async () => {
  const booking = fixture.bookings[0];
  const value = await snapshot(booking, {
    status: "confirmed",
    providerUpdatedAt: "2026-11-28T17:00:00+07:00",
    observedAt: "2026-11-28T10:01:00Z",
  });
  assert.equal(value.providerUpdatedAt, "2026-11-28T10:00:00.000Z");
  assert.equal(value.evidenceStatus, "provider_verified");
  await assert.rejects(
    createVerifiedBookingLifecycleEvidence({
      organizationId: fixture.organizationId,
      bookingId: booking.bookingId,
      provider: booking.provider,
      reservationReference: booking.reservationReference,
      status: "cancelled",
      providerUpdatedAt: "2026-11-29T12:00:00Z",
      observedAt: "2026-11-29T12:01:00Z",
      source: "verified_webhook",
      sourceEventId: "event-001",
      verify: verifyLookup,
    }),
    error => error.code === "BOOKING_LIFECYCLE_VERIFICATION_FAILED",
  );
});

test("rejects caller-supplied verified flags without an internal verifier", async () => {
  const booking = fixture.bookings[0];
  await assert.rejects(
    createVerifiedBookingLifecycleEvidence({
      organizationId: fixture.organizationId,
      bookingId: booking.bookingId,
      provider: booking.provider,
      reservationReference: booking.reservationReference,
      status: "confirmed",
      providerUpdatedAt: "2026-11-28T10:00:00Z",
      observedAt: "2026-11-28T10:01:00Z",
      source: "read_only_lookup",
      verified: true,
    }),
    error => error.code === "BOOKING_LIFECYCLE_VERIFIER_REQUIRED",
  );
});

test("rejects invalid statuses, malformed references and timezone-free timestamps", async () => {
  const booking = fixture.bookings[0];
  const base = {
    organizationId: fixture.organizationId,
    bookingId: booking.bookingId,
    provider: booking.provider,
    reservationReference: booking.reservationReference,
    source: "read_only_lookup",
    observedAt: "2026-11-29T12:01:00Z",
    verify: verifyLookup,
  };
  await assert.rejects(
    createVerifiedBookingLifecycleEvidence({ ...base, status: "pending", providerUpdatedAt: "2026-11-29T12:00:00Z" }),
    error => error.code === "INVALID_BOOKING_LIFECYCLE_EVIDENCE",
  );
  await assert.rejects(
    createVerifiedBookingLifecycleEvidence({ ...base, reservationReference: "https://example.test/guest", status: "cancelled", providerUpdatedAt: "2026-11-29T12:00:00Z" }),
    error => error.code === "INVALID_BOOKING_LIFECYCLE_EVIDENCE",
  );
  await assert.rejects(
    createVerifiedBookingLifecycleEvidence({ ...base, status: "cancelled", providerUpdatedAt: "2026-11-29T12:00:00" }),
    error => error.code === "INVALID_BOOKING_LIFECYCLE_EVIDENCE",
  );
});

test("rejects impossible calendar dates and provider timestamps too far in the future", async () => {
  const booking = fixture.bookings[0];
  await assert.rejects(
    snapshot(booking, { status: "confirmed", providerUpdatedAt: "2026-02-30T10:00:00Z", observedAt: "2026-11-29T12:01:00Z" }),
    error => error.code === "INVALID_BOOKING_LIFECYCLE_EVIDENCE",
  );
  await assert.rejects(
    snapshot(booking, { status: "cancelled", providerUpdatedAt: "2026-11-29T12:10:01Z", observedAt: "2026-11-29T12:01:00Z" }),
    error => error.code === "INVALID_BOOKING_LIFECYCLE_EVIDENCE",
  );
});

test("requires a provider event ID for verified webhooks and forbids invented IDs for read-only lookups", async () => {
  const booking = fixture.bookings[0];
  const base = {
    organizationId: fixture.organizationId,
    bookingId: booking.bookingId,
    provider: booking.provider,
    reservationReference: booking.reservationReference,
    status: "cancelled",
    providerUpdatedAt: "2026-11-29T12:00:00Z",
    observedAt: "2026-11-29T12:01:00Z",
  };
  await assert.rejects(
    createVerifiedBookingLifecycleEvidence({ ...base, source: "verified_webhook", verify: verifyWebhook }),
    error => error.code === "INVALID_BOOKING_LIFECYCLE_EVIDENCE",
  );
  await assert.rejects(
    createVerifiedBookingLifecycleEvidence({ ...base, source: "read_only_lookup", sourceEventId: "invented-event", verify: verifyLookup }),
    error => error.code === "INVALID_BOOKING_LIFECYCLE_EVIDENCE",
  );
  const webhook = await createVerifiedBookingLifecycleEvidence({
    ...base, source: "verified_webhook", sourceEventId: "provider-event-001", verify: verifyWebhook,
  });
  assert.equal(webhook.evidenceKey, "event:provider-event-001");
});

test("newer cancellation supersedes confirmation but remains a booking status, not a refund", async () => {
  const booking = fixture.bookings[0];
  const confirmed = await snapshot(booking, booking.snapshots[0]);
  const cancelled = await snapshot(booking, booking.snapshots[1]);
  const result = resolveBookingLifecycleEvidence(confirmed, cancelled);
  assert.equal(result.outcome, "applied");
  assert.equal(result.current.status, "cancelled");
  assert.deepEqual(classifyBookingLifecycleStatus("cancelled"), {
    status: "cancelled",
    classification: "cancelled",
    countsAsProviderConfirmedReservation: false,
    countsAsCurrentStay: false,
  });
});

test("older snapshots are retained as stale evidence and cannot overwrite a newer status", async () => {
  const booking = fixture.bookings[0];
  const cancelled = await snapshot(booking, booking.snapshots[1]);
  const olderConfirmed = await snapshot(booking, booking.snapshots[0]);
  const result = resolveBookingLifecycleEvidence(cancelled, olderConfirmed);
  assert.equal(result.outcome, "stale");
  assert.equal(result.current.status, "cancelled");
});

test("identical provider snapshots are idempotent across repeated read-only observations", async () => {
  const booking = fixture.bookings[0];
  const first = await snapshot(booking, booking.snapshots[0]);
  const replay = await snapshot(booking, {
    ...booking.snapshots[0],
    observedAt: "2026-11-28T10:05:00Z",
  });
  const duplicate = resolveBookingLifecycleEvidence(first, replay);
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(first.statusFingerprint, replay.statusFingerprint);
  assert.equal(first.payloadSha256, replay.payloadSha256);
});

test("same-time conflicting provider statuses are ambiguous and never overwrite current status", async () => {
  const booking = fixture.bookings[0];
  const first = await snapshot(booking, booking.snapshots[0]);
  const conflict = await snapshot(booking, {
    status: "cancelled",
    providerUpdatedAt: booking.snapshots[0].providerUpdatedAt,
    observedAt: "2026-11-28T10:02:00Z",
  });
  const ambiguous = resolveBookingLifecycleEvidence(first, conflict);
  assert.equal(ambiguous.outcome, "ambiguous");
  assert.equal(ambiguous.current.status, "confirmed");
});

test("rejects cross-tenant and cross-reservation snapshots", async () => {
  const booking = fixture.bookings[0];
  const current = await snapshot(booking, booking.snapshots[0]);
  const otherTenant = await createVerifiedBookingLifecycleEvidence({
    organizationId: "33333333-3333-4333-8333-333333333333",
    bookingId: booking.bookingId,
    provider: booking.provider,
    reservationReference: booking.reservationReference,
    status: "cancelled",
    providerUpdatedAt: "2026-11-29T12:00:00Z",
    observedAt: "2026-11-29T12:01:00Z",
    source: "read_only_lookup",
    verify: verifyLookup,
  });
  assert.throws(
    () => resolveBookingLifecycleEvidence(current, otherTenant),
    error => error.code === "BOOKING_LIFECYCLE_IDENTITY_MISMATCH",
  );
});

test("classifies checked-in and checked-out reservations without treating them as cancellations", () => {
  assert.equal(classifyBookingLifecycleStatus("checked_in").countsAsProviderConfirmedReservation, true);
  assert.equal(classifyBookingLifecycleStatus("checked_in").countsAsCurrentStay, true);
  assert.equal(classifyBookingLifecycleStatus("checked_out").countsAsProviderConfirmedReservation, true);
  assert.equal(classifyBookingLifecycleStatus("checked_out").countsAsCurrentStay, false);
  assert.equal(classifyBookingLifecycleStatus("no_show").countsAsProviderConfirmedReservation, false);
});

test("a newer provider event resolves an earlier same-timestamp ambiguity", async () => {
  const booking = fixture.bookings[0];
  const first = await snapshot(booking, booking.snapshots[0]);
  const conflict = await snapshot(booking, {
    status: "cancelled",
    providerUpdatedAt: booking.snapshots[0].providerUpdatedAt,
    observedAt: "2026-11-28T10:02:00Z",
  });
  const later = await snapshot(booking, {
    status: "cancelled",
    providerUpdatedAt: "2026-11-29T12:00:00Z",
    observedAt: "2026-11-29T12:01:00Z",
  });
  const report = summarizeBookingLifecycleEvidence({
    snapshots: [first, conflict, later],
    organizationId: fixture.organizationId,
    windowStart: "2026-11-28T00:00:00Z",
    windowEnd: "2026-12-01T00:00:00Z",
  });
  assert.equal(report.status, "available");
  assert.equal(report.ambiguousReservations, 0);
  assert.equal(report.cancelledReservations, 1);
});

test("summary uses latest provider timestamps and excludes ambiguous reservations", async () => {
  const [confirmed, cancelled] = fixture.bookings[0].snapshots;
  const [confirmed2, checkedIn] = fixture.bookings[1].snapshots;
  const [confirmed3, noShow] = fixture.bookings[2].snapshots;
  const snapshots = [
    await snapshot(fixture.bookings[0], confirmed),
    await snapshot(fixture.bookings[0], cancelled),
    await snapshot(fixture.bookings[1], confirmed2),
    await snapshot(fixture.bookings[1], checkedIn),
    await snapshot(fixture.bookings[2], confirmed3),
    await snapshot(fixture.bookings[2], noShow),
  ];
  const report = summarizeBookingLifecycleEvidence({
    snapshots,
    organizationId: fixture.organizationId,
    windowStart: "2026-11-28T00:00:00Z",
    windowEnd: "2026-12-01T00:00:00Z",
  });
  assert.equal(report.status, "available");
  assert.equal(report.trackedReservations, 3);
  assert.equal(report.providerConfirmedReservations, 1);
  assert.equal(report.currentStays, 1);
  assert.equal(report.cancelledReservations, 1);
  assert.equal(report.noShowReservations, 1);
  assert.equal(report.providerStatusEventsInWindow, 6);
});

test("summary does not invent zero counts when no provider evidence is supplied", () => {
  const report = summarizeBookingLifecycleEvidence({
    snapshots: [],
    organizationId: fixture.organizationId,
    windowStart: "2026-11-28T00:00:00Z",
    windowEnd: "2026-12-01T00:00:00Z",
  });
  assert.equal(report.status, "not_available");
  assert.equal(report.providerConfirmedReservations, null);
  assert.equal(report.cancelledReservations, null);
});


test("rejects a different reservation reference even within the same hotel", async () => {
  const booking = fixture.bookings[0];
  const current = await snapshot(booking, booking.snapshots[0]);
  const otherReservation = await createVerifiedBookingLifecycleEvidence({
    organizationId: fixture.organizationId,
    bookingId: booking.bookingId,
    provider: booking.provider,
    reservationReference: "DEMO-RESERVATION-OTHER",
    status: "cancelled",
    providerUpdatedAt: "2026-11-29T12:00:00Z",
    observedAt: "2026-11-29T12:01:00Z",
    source: "read_only_lookup",
    verify: verifyLookup,
  });
  assert.throws(
    () => resolveBookingLifecycleEvidence(current, otherReservation),
    error => error.code === "BOOKING_LIFECYCLE_IDENTITY_MISMATCH",
  );
});

test("summary reports same-time conflicts as ambiguous instead of choosing a status", async () => {
  const booking = fixture.bookings[0];
  const confirmed = await snapshot(booking, booking.snapshots[0]);
  const cancelledAtSameTime = await snapshot(booking, {
    status: "cancelled",
    providerUpdatedAt: booking.snapshots[0].providerUpdatedAt,
    observedAt: "2026-11-28T10:02:00Z",
  });
  const report = summarizeBookingLifecycleEvidence({
    snapshots: [confirmed, cancelledAtSameTime],
    organizationId: fixture.organizationId,
    windowStart: "2026-11-28T00:00:00Z",
    windowEnd: "2026-12-01T00:00:00Z",
  });
  assert.equal(report.status, "partial_ambiguous");
  assert.equal(report.trackedReservations, 1);
  assert.equal(report.ambiguousReservations, 1);
  assert.equal(report.providerConfirmedReservations, 0);
  assert.equal(report.cancelledReservations, 0);
});

test("summary uses an inclusive start and exclusive end for provider status events", async () => {
  const booking = fixture.bookings[0];
  const atStart = await snapshot(booking, {
    status: "confirmed",
    providerUpdatedAt: "2026-11-28T00:00:00Z",
    observedAt: "2026-11-28T00:01:00Z",
  });
  const atEnd = await snapshot(booking, {
    status: "cancelled",
    providerUpdatedAt: "2026-12-01T00:00:00Z",
    observedAt: "2026-12-01T00:01:00Z",
  });
  const report = summarizeBookingLifecycleEvidence({
    snapshots: [atStart, atEnd],
    organizationId: fixture.organizationId,
    windowStart: "2026-11-28T00:00:00Z",
    windowEnd: "2026-12-01T00:00:00Z",
  });
  assert.equal(report.providerStatusEventsInWindow, 1);
  assert.equal(report.cancelledReservations, 1);
});
