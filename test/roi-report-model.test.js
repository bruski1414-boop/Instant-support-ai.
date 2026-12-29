"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { aggregateHotelRoi } = require("../roi-report-model");
const { syntheticRoiEvents } = require("../test/fixtures/roi-demo-fixtures");

const window = { organizationId: "hotel-northstar-demo", windowStart: "2026-12-01T00:00:00Z", windowEnd: "2027-01-01T00:00:00Z" };

test("reports confirmed booking value separately from settled payments and paid add-ons", () => {
  const report = aggregateHotelRoi({ ...window, events: syntheticRoiEvents });
  const eur = report.currencies.find(row => row.currency === "EUR");
  assert.equal(eur.providerVerifiedBookingValueMinor, 250000);
  assert.equal(eur.providerVerifiedPaymentsMinor, 50000);
  assert.equal(eur.providerVerifiedAddonsMinor, 2500);
  assert.equal(eur.providerVerifiedAdjustmentsMinor, 5000);
  assert.equal(eur.providerVerifiedCollectedNetMinor, 47500);
  assert.equal(eur.hotelAttestedBookingValueMinor, 100000);
  assert.equal(eur.veyraLinkedHotelAttestedBookingValueMinor, 100000);
  assert.equal(eur.veyraLinkedHotelAttestedCollectedMinor, 0);
});

test("a confirmed reservation is booking value, not proof that money was collected", () => {
  const booking = syntheticRoiEvents[0];
  const report = aggregateHotelRoi({ ...window, events: [booking] });
  const eur = report.currencies[0];
  assert.equal(eur.providerVerifiedBookingValueMinor, 250000);
  assert.equal(eur.providerVerifiedPaymentsMinor, 0);
  assert.equal(eur.providerVerifiedCollectedNetMinor, 0);
});

test("does not turn demo, unverified, or another hotel's events into actual revenue", () => {
  const report = aggregateHotelRoi({ ...window, events: syntheticRoiEvents });
  assert.equal(report.excludedEventCount, 1);
  assert.equal(report.currencies.length, 1);
});

test("deduplicates repeated event IDs within the organization", () => {
  const events = [syntheticRoiEvents[0], { ...syntheticRoiEvents[0] }];
  const report = aggregateHotelRoi({ ...window, events });
  assert.equal(report.currencies[0].providerVerifiedBookingValueMinor, 250000);
  assert.equal(report.excludedEventCount, 1);
});

test("deduplicates adjustment references even when provider event IDs differ", () => {
  const payment = syntheticRoiEvents[1];
  const refund = syntheticRoiEvents[3];
  const duplicateRefund = { ...refund, eventId: "different-delivery-id" };
  const report = aggregateHotelRoi({ ...window, events: [payment, refund, duplicateRefund] });
  assert.equal(report.currencies[0].providerVerifiedAdjustmentsMinor, 5000);
  assert.equal(report.excludedEventCount, 1);
});

test("uses an inclusive start and exclusive end reporting window", () => {
  const events = [
    { ...syntheticRoiEvents[0], eventId: "start", occurredAt: window.windowStart },
    { ...syntheticRoiEvents[0], eventId: "end", occurredAt: window.windowEnd }
  ];
  const report = aggregateHotelRoi({ ...window, events });
  assert.equal(report.currencies[0].providerVerifiedBookingValueMinor, 250000);
});

test("demo or invalid evidence cannot suppress a verified event sharing an ID", () => {
  const booking = syntheticRoiEvents[0];
  const demo = { ...booking, evidenceLevel: "demo_fixture" };
  const report = aggregateHotelRoi({ ...window, events: [demo, booking] });
  assert.equal(report.currencies[0].providerVerifiedBookingValueMinor, 250000);
  assert.equal(report.excludedEventCount, 1);
});

test("does not let an out-of-window duplicate suppress an in-window event", () => {
  const booking = syntheticRoiEvents[0];
  const events = [
    { ...booking, occurredAt: "2026-11-30T23:59:59Z" },
    { ...booking, occurredAt: window.windowStart }
  ];
  const report = aggregateHotelRoi({ ...window, events });
  assert.equal(report.currencies[0].providerVerifiedBookingValueMinor, 250000);
  assert.equal(report.excludedEventCount, 0);
});

test("applies refunds after settled payments regardless of input array order", () => {
  const payment = syntheticRoiEvents[1];
  const refund = syntheticRoiEvents[3];
  const report = aggregateHotelRoi({ ...window, events: [refund, payment] });
  assert.equal(report.currencies[0].providerVerifiedAdjustmentsMinor, 5000);
  assert.equal(report.currencies[0].providerVerifiedCollectedNetMinor, 45000);
  assert.equal(report.excludedEventCount, 0);
});

test("does not allow a refund to treat confirmed booking value as collected payment", () => {
  const booking = syntheticRoiEvents[0];
  const invalidRefund = {
    ...syntheticRoiEvents[3],
    eventId: "refund-booking-value",
    originalType: "booking_confirmed",
    originalExternalReference: booking.externalReference
  };
  const report = aggregateHotelRoi({ ...window, events: [booking, invalidRefund] });
  assert.equal(report.currencies[0].providerVerifiedBookingValueMinor, 250000);
  assert.equal(report.currencies[0].providerVerifiedAdjustmentsMinor, 0);
  assert.equal(report.excludedEventCount, 1);
});

test("excludes refunds that exceed the remaining settled amount", () => {
  const payment = syntheticRoiEvents[1];
  const oversizedRefund = {
    ...syntheticRoiEvents[3],
    eventId: "oversized-refund",
    amountMinor: payment.amountMinor + 1
  };
  const report = aggregateHotelRoi({ ...window, events: [payment, oversizedRefund] });
  assert.equal(report.currencies[0].providerVerifiedAdjustmentsMinor, 0);
  assert.equal(report.currencies[0].providerVerifiedCollectedNetMinor, 50000);
  assert.equal(report.excludedEventCount, 1);
});

test("keeps currencies separate instead of combining incomparable amounts", () => {
  const eurPayment = syntheticRoiEvents[1];
  const usdPayment = { ...eurPayment, eventId: "usd-payment", externalReference: "SYNTH-PAY-USD", currency: "USD" };
  const report = aggregateHotelRoi({ ...window, events: [eurPayment, usdPayment] });
  assert.equal(report.currencies.length, 2);
  assert.deepEqual(report.currencies.map(row => row.currency), ["EUR", "USD"]);
  assert.equal(report.currencies.find(row => row.currency === "EUR").providerVerifiedCollectedNetMinor, 50000);
  assert.equal(report.currencies.find(row => row.currency === "USD").providerVerifiedCollectedNetMinor, 50000);
});

test("never invents influenced-conversation or staff-time metrics", () => {
  const report = aggregateHotelRoi({ ...window, events: syntheticRoiEvents });
  assert.equal(report.influencedConversations, null);
  assert.equal(report.estimatedStaffTimeSavedMinutes, null);
  assert.equal(report.causationClaimed, false);
});

test("rejects invalid tenant scope and invalid reporting windows", () => {
  assert.throws(() => aggregateHotelRoi({ ...window, organizationId: "", events: [] }));
  assert.throws(() => aggregateHotelRoi({ ...window, windowStart: window.windowEnd, events: [] }));
});

test("does not apply hotel-attested adjustments to provider-verified payments", () => {
  const payment = syntheticRoiEvents[1];
  const hotelRefund = {
    ...syntheticRoiEvents[3],
    eventId: "hotel-attested-refund",
    evidenceLevel: "hotel_attested"
  };
  const report = aggregateHotelRoi({ ...window, events: [payment, hotelRefund] });
  assert.equal(report.currencies[0].providerVerifiedAdjustmentsMinor, 0);
  assert.equal(report.currencies[0].providerVerifiedCollectedNetMinor, 50000);
  assert.equal(report.excludedEventCount, 1);
});

test("does not apply an adjustment in a different currency", () => {
  const payment = syntheticRoiEvents[1];
  const usdRefund = { ...syntheticRoiEvents[3], eventId: "usd-refund", currency: "USD" };
  const report = aggregateHotelRoi({ ...window, events: [payment, usdRefund] });
  assert.equal(report.currencies.find(row => row.currency === "EUR").providerVerifiedAdjustmentsMinor, 0);
  assert.equal(report.currencies.find(row => row.currency === "EUR").providerVerifiedCollectedNetMinor, 50000);
  assert.equal(report.excludedEventCount, 1);
});


test("counts a current-window refund against a payment settled before the window without recounting the payment", () => {
  const payment = { ...syntheticRoiEvents[1], occurredAt: "2026-11-20T10:00:00Z" };
  const refund = { ...syntheticRoiEvents[3], occurredAt: "2026-12-05T10:00:00Z" };
  const report = aggregateHotelRoi({ ...window, events: [payment, refund] });
  const eur = report.currencies[0];
  assert.equal(eur.providerVerifiedPaymentsMinor, 0);
  assert.equal(eur.providerVerifiedAdjustmentsMinor, 5000);
  assert.equal(eur.providerVerifiedCollectedNetMinor, -5000);
  assert.equal(report.excludedEventCount, 0);
});

test("prior-window refunds reduce the remaining balance available to current-window adjustments", () => {
  const payment = { ...syntheticRoiEvents[1], occurredAt: "2026-11-20T10:00:00Z" };
  const earlierRefund = { ...syntheticRoiEvents[3], externalReference: "SYNTH-REFUND-PRIOR", amountMinor: 30000, occurredAt: "2026-11-25T10:00:00Z" };
  const currentRefund = { ...syntheticRoiEvents[3], externalReference: "SYNTH-REFUND-CURRENT", amountMinor: 25000, occurredAt: "2026-12-05T10:00:00Z" };
  const report = aggregateHotelRoi({ ...window, events: [payment, earlierRefund, currentRefund] });
  // No eligible in-window financial event remains: the only current-window
  // adjustment is rejected because an earlier refund exhausted the payment.
  // The report therefore has no currency bucket rather than a fabricated zero row.
  assert.equal(report.currencies.length, 0);
  assert.equal(report.excludedEventCount, 1);
});


test("requires timezone-qualified ISO timestamps for windows and scoped events", () => {
  for (const invalidTimestamp of [
    "2026-12-01",
    "2026-12-01T00:00:00",
    "2026-02-30T00:00:00Z",
    "2026-12-01T24:00:00Z",
    "2026-12-01T00:00:00+15:00",
    "2026-12-01T00:00:00+14:30"
  ]) {
    assert.throws(() => aggregateHotelRoi({
      ...window, windowStart: invalidTimestamp, events: []
    }), /timezone-qualified/);
    assert.throws(() => aggregateHotelRoi({
      ...window,
      events: [{ ...syntheticRoiEvents[0], occurredAt: invalidTimestamp }]
    }), /timezone-qualified/);
  }
});

test("normalizes valid offset timestamps to UTC for reporting boundaries", () => {
  const report = aggregateHotelRoi({
    organizationId: window.organizationId,
    windowStart: "2026-12-01T01:00:00+01:00",
    windowEnd: "2027-01-01T01:00:00+01:00",
    events: [{
      ...syntheticRoiEvents[0],
      occurredAt: "2026-12-01T01:00:00+01:00"
    }]
  });
  assert.equal(report.windowStart, "2026-12-01T00:00:00.000Z");
  assert.equal(report.currencies[0].providerVerifiedBookingValueMinor, 250000);
});


test("deduplicates confirmed bookings sharing an external reference even when event IDs differ", () => {
  const booking = syntheticRoiEvents[0];
  const duplicate = { ...booking, eventId: "different-booking-delivery-id" };
  const report = aggregateHotelRoi({ ...window, events: [booking, duplicate] });
  assert.equal(report.currencies[0].providerVerifiedBookingValueMinor, booking.amountMinor);
  assert.equal(report.excludedEventCount, 1);
});


test("fails closed when aggregated minor-unit totals exceed JavaScript safe integer precision", () => {
  const booking = syntheticRoiEvents[0];
  const events = [
    { ...booking, eventId: "large-booking-a", externalReference: "LARGE-A", amountMinor: Number.MAX_SAFE_INTEGER },
    { ...booking, eventId: "large-booking-b", externalReference: "LARGE-B", amountMinor: 1 }
  ];
  assert.throws(
    () => aggregateHotelRoi({ ...window, events }),
    { name: "RangeError", message: /safe integer range/ }
  );
});
