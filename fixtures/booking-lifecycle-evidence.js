"use strict";

// SYNTHETIC TEST DATA ONLY. These IDs and reservation references do not belong to a hotel or guest.
module.exports = Object.freeze({
  label: "SYNTHETIC TEST FIXTURES — NOT HOTEL DATA",
  organizationId: "11111111-1111-4111-8111-111111111111",
  bookings: Object.freeze([
    Object.freeze({
      bookingId: "22222222-2222-4222-8222-222222222221",
      provider: "demo_pms",
      reservationReference: "DEMO-RESERVATION-001",
      snapshots: Object.freeze([
        Object.freeze({ status: "confirmed", providerUpdatedAt: "2026-11-28T10:00:00.000Z", observedAt: "2026-11-28T10:01:00.000Z" }),
        Object.freeze({ status: "cancelled", providerUpdatedAt: "2026-11-29T12:00:00.000Z", observedAt: "2026-11-29T12:01:00.000Z" }),
      ]),
    }),
    Object.freeze({
      bookingId: "22222222-2222-4222-8222-222222222222",
      provider: "demo_pms",
      reservationReference: "DEMO-RESERVATION-002",
      snapshots: Object.freeze([
        Object.freeze({ status: "confirmed", providerUpdatedAt: "2026-11-28T11:00:00.000Z", observedAt: "2026-11-28T11:01:00.000Z" }),
        Object.freeze({ status: "checked_in", providerUpdatedAt: "2026-11-30T08:00:00.000Z", observedAt: "2026-11-30T08:01:00.000Z" }),
      ]),
    }),
    Object.freeze({
      bookingId: "22222222-2222-4222-8222-222222222223",
      provider: "demo_pms",
      reservationReference: "DEMO-RESERVATION-003",
      snapshots: Object.freeze([
        Object.freeze({ status: "confirmed", providerUpdatedAt: "2026-11-28T12:00:00.000Z", observedAt: "2026-11-28T12:01:00.000Z" }),
        Object.freeze({ status: "no_show", providerUpdatedAt: "2026-11-30T09:00:00.000Z", observedAt: "2026-11-30T09:01:00.000Z" }),
      ]),
    }),
  ]),
});
