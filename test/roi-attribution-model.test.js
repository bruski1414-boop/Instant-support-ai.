"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { attributeConfirmedBookings } = require("../roi-attribution-model");

const window = {
  organizationId: "hotel-northstar-demo",
  windowStart: "2026-12-01T00:00:00Z",
  windowEnd: "2027-01-01T00:00:00Z"
};

const enquiries = [
  { organizationId: window.organizationId, enquiryReference: "enq_opaque_001", occurredAt: "2026-11-28T10:00:00Z" },
  { organizationId: window.organizationId, enquiryReference: "enq_opaque_002", occurredAt: "2026-12-02T10:00:00Z" },
  { organizationId: "hotel-other-demo", enquiryReference: "enq_opaque_other", occurredAt: "2026-12-02T10:00:00Z" }
];

const bookings = [
  {
    organizationId: window.organizationId, bookingReference: "booking_opaque_001",
    status: "confirmed", confirmedAt: "2026-12-05T10:00:00Z",
    evidenceLevel: "provider_verified", attributionMethod: "provider_correlated",
    enquiryReference: "enq_opaque_001"
  },
  {
    organizationId: window.organizationId, bookingReference: "booking_opaque_002",
    status: "confirmed", confirmedAt: "2026-12-06T10:00:00Z",
    evidenceLevel: "hotel_attested", attributionMethod: "hotel_attested",
    enquiryReference: "enq_opaque_002", attestedBy: "hotel_admin_opaque",
    attestedAt: "2026-12-06T11:00:00Z"
  }
];

test("attributes only exact provider-correlated and explicitly hotel-attested enquiry references", () => {
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings });
  assert.equal(report.confirmedBookingCount, 2);
  assert.equal(report.attributedBookingCount, 2);
  assert.equal(report.providerCorrelatedBookingCount, 1);
  assert.equal(report.hotelAttestedBookingCount, 1);
  assert.equal(report.causationClaimed, false);
});

test("does not infer attribution from guest identity, text, or timestamp proximity", () => {
  const unrelated = {
    ...bookings[0], bookingReference: "booking_unrelated",
    enquiryReference: undefined, confirmedAt: "2026-12-05T10:01:00Z"
  };
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [unrelated] });
  assert.equal(report.attributedBookingCount, 0);
  assert.equal(report.unattributedBookingCount, 1);
});

test("does not attribute across organizations", () => {
  const crossTenant = {
    ...bookings[0], bookingReference: "booking_cross_tenant",
    organizationId: "hotel-other-demo"
  };
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [crossTenant] });
  assert.equal(report.confirmedBookingCount, 0);
  assert.equal(report.attributedBookingCount, 0);
});

test("rejects ambiguous duplicate enquiry references", () => {
  const duplicateEnquiries = [
    ...enquiries,
    { ...enquiries[0], occurredAt: "2026-11-29T10:00:00Z" }
  ];
  const report = attributeConfirmedBookings({ ...window, enquiries: duplicateEnquiries, bookings: [bookings[0]] });
  assert.equal(report.attributedBookingCount, 0);
  assert.equal(report.unattributedBookingCount, 1);
});

test("excludes duplicate booking references instead of counting them twice", () => {
  const duplicateBookings = [bookings[0], { ...bookings[0], confirmedAt: "2026-12-07T10:00:00Z" }];
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings: duplicateBookings });
  assert.equal(report.confirmedBookingCount, 0);
  assert.equal(report.excludedBookingCount, 2);
});

test("requires explicit attestation metadata for hotel-attested attribution", () => {
  const missingAttestation = { ...bookings[1], bookingReference: "booking_missing_attestation", attestedBy: "" };
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [missingAttestation] });
  assert.equal(report.attributedBookingCount, 0);
  assert.equal(report.unattributedBookingCount, 1);
});

test("requires confirmed status and supported evidence-method pairing", () => {
  const pending = { ...bookings[0], bookingReference: "booking_pending", status: "pending" };
  const mismatched = { ...bookings[0], bookingReference: "booking_mismatch", attributionMethod: "hotel_attested" };
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [pending, mismatched] });
  assert.equal(report.excludedBookingCount, 1);
  assert.equal(report.unattributedBookingCount, 1);
});

test("uses inclusive start and exclusive end of the UTC reporting window", () => {
  const atStart = { ...bookings[0], bookingReference: "booking_start", confirmedAt: window.windowStart };
  const atEnd = { ...bookings[0], bookingReference: "booking_end", confirmedAt: window.windowEnd };
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [atStart, atEnd] });
  assert.equal(report.confirmedBookingCount, 1);
  assert.equal(report.attributedBookingCount, 1);
});

test("returns only opaque references and attribution metadata, not guest fields", () => {
  const withGuestFields = {
    ...bookings[0], guestName: "Synthetic Guest", guestEmail: "guest@example.invalid",
    guestPhone: "+000000000", messageText: "synthetic test message"
  };
  const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [withGuestFields] });
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("Synthetic Guest"), false);
  assert.equal(serialized.includes("guest@example.invalid"), false);
  assert.equal(serialized.includes("+000000000"), false);
  assert.equal(serialized.includes("synthetic test message"), false);
});

test("rejects invalid organization scopes and reporting windows", () => {
  assert.throws(() => attributeConfirmedBookings({ ...window, organizationId: "", enquiries, bookings }));
  assert.throws(() => attributeConfirmedBookings({ ...window, windowStart: window.windowEnd, enquiries, bookings }));
  assert.throws(() => attributeConfirmedBookings({ ...window, enquiries: {}, bookings }));
});

test("requires timezone-qualified ISO timestamps for reporting windows", () => {
  assert.throws(() => attributeConfirmedBookings({
    ...window, windowStart: "2026-12-01T00:00:00", enquiries, bookings
  }), /timezone-qualified/);
});

test("rejects organization-scoped bookings with missing or timezone-naive confirmation timestamps", () => {
  for (const confirmedAt of [undefined, "2026-12-05T10:00:00", 1796464800000]) {
    const invalid = { ...bookings[0], bookingReference: "booking_invalid_time", confirmedAt };
    assert.throws(() => attributeConfirmedBookings({ ...window, enquiries, bookings: [invalid] }), /timezone-qualified/);
  }
});

test("does not accept numeric or timezone-naive hotel attestation timestamps", () => {
  for (const attestedAt of [1796554800000, "2026-12-06T11:00:00"]) {
    const invalid = { ...bookings[1], bookingReference: "booking_invalid_attestation", attestedAt };
    const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [invalid] });
    assert.equal(report.attributedBookingCount, 0);
    assert.equal(report.unattributedBookingCount, 1);
  }
});

test("rejects syntactically shaped but impossible ISO timestamps", () => {
  assert.throws(() => attributeConfirmedBookings({
    ...window, windowStart: "2026-13-40T00:00:00Z", enquiries, bookings
  }), /timezone-qualified/);
});

test("rejects impossible calendar dates and out-of-range clock times", () => {
  for (const invalidTimestamp of [
    "2026-02-30T10:00:00Z",
    "2026-04-31T10:00:00Z",
    "2026-12-01T24:00:00Z",
    "2026-12-01T10:60:00Z",
    "2026-12-01T10:00:60Z"
  ]) {
    assert.throws(() => attributeConfirmedBookings({
      ...window, windowStart: invalidTimestamp, enquiries, bookings
    }), /timezone-qualified/);
  }
});

test("normalizes timezone-offset timestamps to UTC before applying the reporting window", () => {
  const offsetWindow = {
    ...window,
    windowStart: "2026-12-01T01:00:00+01:00",
    windowEnd: "2027-01-01T01:00:00+01:00"
  };
  const offsetBooking = {
    ...bookings[0],
    bookingReference: "booking_offset",
    confirmedAt: "2026-12-05T11:00:00+01:00"
  };
  const report = attributeConfirmedBookings({
    ...offsetWindow, enquiries, bookings: [offsetBooking]
  });
  assert.equal(report.attributedBookingCount, 1);
  assert.equal(report.attributions[0].confirmedAt, "2026-12-05T10:00:00.000Z");
  assert.equal(report.windowStart, "2026-12-01T00:00:00.000Z");
});


test("rejects timezone offsets beyond the supported UTC range", () => {
  for (const invalidTimestamp of [
    "2026-12-01T00:00:00+15:00",
    "2026-12-01T00:00:00-14:30",
    "2026-12-01T00:00:00+14:01"
  ]) {
    assert.throws(() => attributeConfirmedBookings({
      ...window, windowStart: invalidTimestamp, enquiries, bookings
    }), /timezone-qualified/);
  }
});

test("does not accept impossible or out-of-range hotel attestation timestamps", () => {
  for (const attestedAt of [
    "2026-02-30T11:00:00Z",
    "2026-12-06T11:00:00+15:00",
    "2026-12-06T24:00:00Z"
  ]) {
    const invalid = { ...bookings[1], bookingReference: "booking_bad_attestation", attestedAt };
    const report = attributeConfirmedBookings({ ...window, enquiries, bookings: [invalid] });
    assert.equal(report.attributedBookingCount, 0);
    assert.equal(report.unattributedBookingCount, 1);
  }
});


test("rejects years outside the supported four-digit reporting range", () => {
  for (const invalidTimestamp of [
    "0001-01-01T00:00:00Z",
    "0099-12-31T23:59:59Z"
  ]) {
    assert.throws(() => attributeConfirmedBookings({
      ...window, windowStart: invalidTimestamp, enquiries, bookings
    }), /timezone-qualified/);
  }
});
