"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fixture = require("../fixtures/booking-lifecycle-evidence");
const {
  createVerifiedBookingLifecycleEvidence,
  summarizeBookingLifecycleEvidence,
} = require("../booking-lifecycle-evidence");

const verifyLookup = async () => ({ verified: true, method: "pms_adapter_lookup" });

async function evidence(booking, reservationReference, status, providerUpdatedAt, observedAt) {
  return createVerifiedBookingLifecycleEvidence({
    organizationId: fixture.organizationId,
    bookingId: booking.bookingId,
    provider: booking.provider,
    reservationReference,
    status,
    providerUpdatedAt,
    observedAt,
    source: "read_only_lookup",
    verify: verifyLookup,
  });
}

test("ambiguity recovery cannot switch the provider reservation identity", async () => {
  const booking = fixture.bookings[0];
  const first = await evidence(
    booking, booking.reservationReference, "confirmed",
    "2026-11-28T10:00:00Z", "2026-11-28T10:01:00Z",
  );
  const conflict = await evidence(
    booking, booking.reservationReference, "cancelled",
    "2026-11-28T10:00:00Z", "2026-11-28T10:02:00Z",
  );
  const unrelatedLaterReservation = await evidence(
    booking, "DIFFERENT-PMS-RESERVATION", "cancelled",
    "2026-11-29T12:00:00Z", "2026-11-29T12:01:00Z",
  );

  assert.throws(
    () => summarizeBookingLifecycleEvidence({
      snapshots: [first, conflict, unrelatedLaterReservation],
      organizationId: fixture.organizationId,
      windowStart: "2026-11-28T00:00:00Z",
      windowEnd: "2026-12-01T00:00:00Z",
    }),
    error => error.code === "BOOKING_LIFECYCLE_IDENTITY_MISMATCH",
  );
});
