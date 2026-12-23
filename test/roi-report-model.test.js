"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { aggregateHotelRoi } = require("../roi-report-model");
const { syntheticRoiEvents } = require("../test/fixtures/roi-demo-fixtures");

const window = { organizationId: "hotel-northstar-demo", windowStart: "2026-12-01T00:00:00Z", windowEnd: "2027-01-01T00:00:00Z" };

test("reports provider-verified and hotel-attested amounts separately using synthetic fixtures", () => {
  const report = aggregateHotelRoi({ ...window, events: syntheticRoiEvents });
  const eur = report.currencies.find(row => row.currency === "EUR");
  assert.equal(eur.providerVerifiedBookingsMinor, 250000);
  assert.equal(eur.providerVerifiedAddonsMinor, 2500);
  assert.equal(eur.providerVerifiedAdjustmentsMinor, 5000);
  assert.equal(eur.verifiedNetMinor, 247500);
  assert.equal(eur.hotelAttestedBookingsMinor, 100000);
  assert.equal(eur.veyraLinkedHotelAttestedMinor, 100000);
});

test("does not turn demo, unverified, or another hotel's events into actual revenue", () => {
  const report = aggregateHotelRoi({ ...window, events: syntheticRoiEvents });
  assert.equal(report.excludedEventCount, 1);
  assert.equal(report.currencies.length, 1);
});

test("deduplicates repeated event IDs within the organization", () => {
  const events = [syntheticRoiEvents[0], { ...syntheticRoiEvents[0] }];
  const report = aggregateHotelRoi({ ...window, events });
  assert.equal(report.currencies[0].providerVerifiedBookingsMinor, 250000);
  assert.equal(report.excludedEventCount, 1);
});

test("deduplicates adjustment references even when provider event IDs differ", () => {
  const booking = syntheticRoiEvents[0];
  const refund = syntheticRoiEvents[2];
  const duplicateRefund = { ...refund, eventId: "different-delivery-id" };
  const report = aggregateHotelRoi({ ...window, events: [booking, refund, duplicateRefund] });
  assert.equal(report.currencies[0].providerVerifiedAdjustmentsMinor, 5000);
  assert.equal(report.excludedEventCount, 1);
});

test("uses an inclusive start and exclusive end reporting window", () => {
  const events = [
    { ...syntheticRoiEvents[0], eventId: "start", occurredAt: window.windowStart },
    { ...syntheticRoiEvents[0], eventId: "end", occurredAt: window.windowEnd }
  ];
  const report = aggregateHotelRoi({ ...window, events });
  assert.equal(report.currencies[0].providerVerifiedBookingsMinor, 250000);
});

test("demo or invalid evidence cannot suppress a verified event sharing an ID", () => {
  const booking = syntheticRoiEvents[0];
  const demo = { ...booking, evidenceLevel: "demo_fixture" };
  const report = aggregateHotelRoi({ ...window, events: [demo, booking] });
  assert.equal(report.currencies[0].providerVerifiedBookingsMinor, 250000);
  assert.equal(report.excludedEventCount, 1);
});

test("does not let an out-of-window duplicate suppress an in-window event", () => {
  const booking = syntheticRoiEvents[0];
  const events = [
    { ...booking, occurredAt: "2026-11-30T23:59:59Z" },
    { ...booking, occurredAt: window.windowStart }
  ];
  const report = aggregateHotelRoi({ ...window, events });
  assert.equal(report.currencies[0].providerVerifiedBookingsMinor, 250000);
  assert.equal(report.excludedEventCount, 0);
});

test("applies refunds after original charges regardless of input array order", () => {
  const booking = syntheticRoiEvents[0];
  const refund = syntheticRoiEvents[2];
  const report = aggregateHotelRoi({ ...window, events: [refund, booking] });
  assert.equal(report.currencies[0].providerVerifiedAdjustmentsMinor, 5000);
  assert.equal(report.currencies[0].verifiedNetMinor, 245000);
  assert.equal(report.excludedEventCount, 0);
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
