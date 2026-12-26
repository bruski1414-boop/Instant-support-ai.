"use strict";

// Fictional Northstar Hotel examples for tests only. These are not hotel results,
// provider responses, guest records, or production-ready evidence.
const syntheticRoiEvents = Object.freeze([
  { organizationId: "hotel-northstar-demo", eventId: "demo-booking-1", type: "booking_confirmed", externalReference: "SYNTH-PMS-BOOK-1", amountMinor: 250000, currency: "EUR", occurredAt: "2026-12-10T10:00:00Z", evidenceLevel: "provider_verified" },
  { organizationId: "hotel-northstar-demo", eventId: "demo-payment-1", type: "payment_settled", externalReference: "SYNTH-PAY-DEPOSIT-1", amountMinor: 50000, currency: "EUR", occurredAt: "2026-12-10T11:00:00Z", evidenceLevel: "provider_verified" },
  { organizationId: "hotel-northstar-demo", eventId: "demo-addon-1", type: "addon_paid", externalReference: "SYNTH-PAY-ADDON-1", amountMinor: 2500, currency: "EUR", occurredAt: "2026-12-11T10:00:00Z", evidenceLevel: "provider_verified" },
  { organizationId: "hotel-northstar-demo", eventId: "demo-refund-1", type: "refund", originalType: "payment_settled", externalReference: "SYNTH-REFUND-1", originalExternalReference: "SYNTH-PAY-DEPOSIT-1", amountMinor: 5000, currency: "EUR", occurredAt: "2026-12-12T10:00:00Z", evidenceLevel: "provider_verified" },
  { organizationId: "hotel-northstar-demo", eventId: "demo-attested-1", type: "booking_confirmed", externalReference: "SYNTH-HOTEL-BOOK-2", amountMinor: 100000, currency: "EUR", occurredAt: "2026-12-13T10:00:00Z", evidenceLevel: "hotel_attested", conversationId: "synthetic-conversation-1" },
  { organizationId: "hotel-northstar-demo", eventId: "demo-estimate-1", type: "booking_confirmed", externalReference: "SYNTH-ESTIMATE-1", amountMinor: 999999, currency: "EUR", occurredAt: "2026-12-14T10:00:00Z", evidenceLevel: "demo_fixture" },
  { organizationId: "hotel-other-demo", eventId: "other-hotel-booking", type: "booking_confirmed", externalReference: "SYNTH-OTHER-1", amountMinor: 999999, currency: "EUR", occurredAt: "2026-12-14T10:00:00Z", evidenceLevel: "provider_verified" }
]);

module.exports = { syntheticRoiEvents };
