"use strict";

const ISO_TIMESTAMP_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function timestamp(value, field) {
  if (typeof value !== "string" || !ISO_TIMESTAMP_WITH_ZONE.test(value)) {
    throw new Error(`A valid timezone-qualified ${field} timestamp is required.`);
  }
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(":").map(Number);
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 ||
      calendarDate.getUTCFullYear() !== year ||
      calendarDate.getUTCMonth() !== month - 1 ||
      calendarDate.getUTCDate() !== day ||
      hour > 23 || minute > 59 || second > 59) {
    throw new Error(`A valid timezone-qualified ${field} timestamp is required.`);
  }
  const zone = value.slice(-6);
  if (zone !== value && /^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
      throw new Error(`A valid timezone-qualified ${field} timestamp is required.`);
    }
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`A valid timezone-qualified ${field} timestamp is required.`);
  }
  return parsed;
}

function tryTimestamp(value) {
  try {
    return timestamp(value, "attestation");
  } catch {
    return null;
  }
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Attribute confirmed bookings only through an exact opaque enquiry reference.
 * This function intentionally does not match guest names, email addresses,
 * phone numbers, message text, or timestamp proximity.
 */
function attributeConfirmedBookings({ organizationId, windowStart, windowEnd, enquiries, bookings }) {
  if (!nonEmpty(organizationId)) throw new Error("An organization scope is required.");
  const start = timestamp(windowStart, "window start");
  const end = timestamp(windowEnd, "window end");
  if (start >= end) throw new Error("The reporting window must have a positive duration.");
  if (!Array.isArray(enquiries) || !Array.isArray(bookings)) {
    throw new Error("Enquiries and bookings must be arrays.");
  }

  const enquiryRefs = new Map();
  for (const enquiry of enquiries) {
    if (!enquiry || enquiry.organizationId !== organizationId) continue;
    if (!nonEmpty(enquiry.enquiryReference)) continue;
    const ref = enquiry.enquiryReference.trim();
    enquiryRefs.set(ref, (enquiryRefs.get(ref) || 0) + 1);
  }

  const scoped = [];
  for (const booking of bookings) {
    if (!booking || booking.organizationId !== organizationId) continue;
    const confirmedAt = tryTimestamp(booking.confirmedAt);
    if (confirmedAt === null) {
      throw new Error("Every organization-scoped booking requires a timezone-qualified confirmation timestamp.");
    }
    if (confirmedAt >= start && confirmedAt < end) scoped.push({ booking, confirmedAt });
  }

  const bookingRefCounts = new Map();
  for (const { booking } of scoped) {
    if (nonEmpty(booking.bookingReference)) {
      const ref = booking.bookingReference.trim();
      bookingRefCounts.set(ref, (bookingRefCounts.get(ref) || 0) + 1);
    }
  }

  const attributions = [];
  let unattributedBookingCount = 0;
  let excludedBookingCount = 0;

  for (const { booking, confirmedAt } of scoped) {
    if (booking.status !== "confirmed" ||
        !nonEmpty(booking.bookingReference) ||
        !nonEmpty(booking.evidenceLevel) ||
        !nonEmpty(booking.attributionMethod)) {
      excludedBookingCount += 1;
      continue;
    }

    const bookingReference = booking.bookingReference.trim();
    if (bookingRefCounts.get(bookingReference) !== 1) {
      excludedBookingCount += 1;
      continue;
    }

    const providerEvidence =
      booking.evidenceLevel === "provider_verified" &&
      booking.attributionMethod === "provider_correlated";
    const hotelEvidence =
      booking.evidenceLevel === "hotel_attested" &&
      booking.attributionMethod === "hotel_attested" &&
      nonEmpty(booking.attestedBy) &&
      tryTimestamp(booking.attestedAt) !== null;

    if (!providerEvidence && !hotelEvidence) {
      unattributedBookingCount += 1;
      continue;
    }

    if (!nonEmpty(booking.enquiryReference)) {
      unattributedBookingCount += 1;
      continue;
    }

    const enquiryReference = booking.enquiryReference.trim();
    if (enquiryRefs.get(enquiryReference) !== 1) {
      unattributedBookingCount += 1;
      continue;
    }

    attributions.push(Object.freeze({
      bookingReference,
      enquiryReference,
      attributionType: providerEvidence ? "provider_correlated" : "hotel_attested",
      confirmedAt: new Date(confirmedAt).toISOString()
    }));
  }

  attributions.sort((a, b) =>
    a.confirmedAt.localeCompare(b.confirmedAt) ||
    a.bookingReference.localeCompare(b.bookingReference)
  );

  const confirmedBookingCount = scoped.length - excludedBookingCount;
  return Object.freeze({
    organizationId,
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(end).toISOString(),
    windowSemantics: "confirmedAt in [windowStart, windowEnd)",
    confirmedBookingCount,
    attributedBookingCount: attributions.length,
    providerCorrelatedBookingCount: attributions.filter(x => x.attributionType === "provider_correlated").length,
    hotelAttestedBookingCount: attributions.filter(x => x.attributionType === "hotel_attested").length,
    unattributedBookingCount,
    excludedBookingCount,
    attributions: Object.freeze(attributions),
    causationClaimed: false
  });
}

module.exports = { attributeConfirmedBookings };
