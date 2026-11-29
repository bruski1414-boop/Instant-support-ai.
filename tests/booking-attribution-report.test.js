"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {
  REPORTING_WINDOW_HOURS,
  BOOKING_ATTRIBUTION_SQL,
  getBookingAttributionReport,
} = require("../booking-attribution-report");

function databaseReturning(row) {
  const calls = [];
  return {
    calls,
    db: {
      async query(sql, params) {
        calls.push({ sql, params });
        return { rows: [row], rowCount: 1 };
      },
    },
  };
}

const baseRow = {
  provider_confirmed_reservations: "3",
  conversation_linked_confirmed_reservations: "1",
  confirmed_reservations_without_current_conversation_link: "2",
  retained_unlinked_after_conversation_deletion: "1",
  distinct_linked_conversations: "1",
  provider_confirmed_quote_totals: [
    { currency: "THB", reservationCount: "3", acceptedQuoteTotalMinor: "1050000" },
  ],
  conversation_linked_quote_totals: [
    { currency: "THB", reservationCount: "1", acceptedQuoteTotalMinor: "250000" },
  ],
};

test("booking attribution report uses an exact rolling 720-hour UTC window", async () => {
  const { db, calls } = databaseReturning(baseRow);
  const now = new Date("2026-11-29T09:43:30.000Z");
  const report = await getBookingAttributionReport({ db, organizationId: "tenant-a", now });

  assert.equal(REPORTING_WINDOW_HOURS, 720);
  assert.deepEqual(report.reportingWindow, {
    durationHours: 720,
    startAt: "2026-10-30T09:43:30.000Z",
    endAt: "2026-11-29T09:43:30.000Z",
    startInclusive: true,
    endExclusive: true,
    timestampField: "confirmed_at",
  });
  assert.deepEqual(calls[0].params, [
    "tenant-a",
    "2026-10-30T09:43:30.000Z",
    "2026-11-29T09:43:30.000Z",
  ]);
});

test("report separates provider-confirmed bookings from currently linked conversations", async () => {
  const { db } = databaseReturning(baseRow);
  const report = await getBookingAttributionReport({
    db,
    organizationId: "tenant-a",
    now: new Date("2026-11-29T09:43:30.000Z"),
  });

  assert.deepEqual(report.metrics, {
    providerConfirmedReservations: "3",
    conversationLinkedConfirmedReservations: "1",
    confirmedReservationsWithoutCurrentConversationLink: "2",
    retainedUnlinkedAfterConversationDeletion: "1",
    distinctLinkedConversations: "1",
  });
  assert.deepEqual(report.acceptedQuoteTotals, {
    providerConfirmed: [
      { currency: "THB", reservationCount: "3", acceptedQuoteTotalMinor: "1050000" },
    ],
    conversationLinked: [
      { currency: "THB", reservationCount: "1", acceptedQuoteTotalMinor: "250000" },
    ],
  });
});

test("large quote totals remain exact decimal strings and currencies stay separate", async () => {
  const row = {
    ...baseRow,
    provider_confirmed_quote_totals: [
      { currency: "JPY", reservationCount: "1", acceptedQuoteTotalMinor: "900719925474099312345" },
      { currency: "KWD", reservationCount: "2", acceptedQuoteTotalMinor: "123456789012345678" },
    ],
  };
  const { db } = databaseReturning(row);
  const report = await getBookingAttributionReport({ db, organizationId: "tenant-a" });
  assert.deepEqual(report.acceptedQuoteTotals.providerConfirmed.map(x => x.currency), ["JPY", "KWD"]);
  assert.equal(report.acceptedQuoteTotals.providerConfirmed[1].acceptedQuoteTotalMinor, "123456789012345678");
});

test("financial and causal metrics remain explicitly unavailable", async () => {
  const { db } = databaseReturning(baseRow);
  const report = await getBookingAttributionReport({ db, organizationId: "tenant-a" });
  assert.equal(report.paymentRevenue.status, "not_available");
  assert.match(report.paymentRevenue.reason, /refunds or chargebacks are not reconciled/);
  assert.deepEqual(report.influencedConversations, { status: "not_measured" });
  assert.deepEqual(report.staffTimeSaved, { status: "not_calculated" });
  assert.match(report.attributionNote, /not causation/);
});

test("SQL scopes every booking and event lookup to the authenticated organization", () => {
  assert.match(BOOKING_ATTRIBUTION_SQL, /b\.organization_id = \$1/);
  assert.match(BOOKING_ATTRIBUTION_SQL, /a\.organization_id = \$1/g);
  assert.match(BOOKING_ATTRIBUTION_SQL, /b\.state = 'confirmed'/);
  assert.match(BOOKING_ATTRIBUTION_SQL, /b\.confirmed_at >= \$2::timestamptz/);
  assert.match(BOOKING_ATTRIBUTION_SQL, /b\.confirmed_at < \$3::timestamptz/);
  assert.match(BOOKING_ATTRIBUTION_SQL, /a\.event_type = 'conversation_linked'/);
  assert.match(BOOKING_ATTRIBUTION_SQL, /a\.source = 'guest_booking_request'/);
  assert.match(BOOKING_ATTRIBUTION_SQL, /a\.event_type = 'conversation_unlinked'/);
  assert.doesNotMatch(BOOKING_ATTRIBUTION_SQL, /guest_name|guest_phone|guest_email|conversation_id\s+AS/i);
});

test("report rejects missing database, tenant and invalid reporting time", async () => {
  await assert.rejects(
    getBookingAttributionReport({ organizationId: "tenant-a" }),
    error => error.code === "BOOKING_ATTRIBUTION_NOT_CONFIGURED" && error.status === 503,
  );
  await assert.rejects(
    getBookingAttributionReport({ db: { query: async () => ({ rows: [baseRow] }) }, organizationId: " " }),
    error => error.code === "INVALID_BOOKING_ATTRIBUTION_TENANT",
  );
  await assert.rejects(
    getBookingAttributionReport({ db: { query: async () => ({ rows: [baseRow] }) }, organizationId: "tenant-a", now: "not-a-date" }),
    error => error.code === "INVALID_BOOKING_ATTRIBUTION_TIME",
  );
});

test("report fails closed on malformed database counts and quote totals", async () => {
  const invalidCount = databaseReturning({ ...baseRow, provider_confirmed_reservations: "-1" });
  await assert.rejects(
    getBookingAttributionReport({ db: invalidCount.db, organizationId: "tenant-a" }),
    error => error.code === "INVALID_BOOKING_ATTRIBUTION_RESULT",
  );
  const invalidCurrency = databaseReturning({
    ...baseRow,
    provider_confirmed_quote_totals: [{ currency: "TH", reservationCount: "1", acceptedQuoteTotalMinor: "100" }],
  });
  await assert.rejects(
    getBookingAttributionReport({ db: invalidCurrency.db, organizationId: "tenant-a" }),
    error => error.code === "INVALID_BOOKING_ATTRIBUTION_RESULT",
  );
  const missingCount = databaseReturning({ ...baseRow, provider_confirmed_reservations: undefined });
  await assert.rejects(
    getBookingAttributionReport({ db: missingCount.db, organizationId: "tenant-a" }),
    error => error.code === "INVALID_BOOKING_ATTRIBUTION_RESULT",
  );
  const missingTotals = databaseReturning({ ...baseRow, provider_confirmed_quote_totals: undefined });
  await assert.rejects(
    getBookingAttributionReport({ db: missingTotals.db, organizationId: "tenant-a" }),
    error => error.code === "INVALID_BOOKING_ATTRIBUTION_RESULT",
  );
});

test("server exposes booking attribution only to owner/admin using the authenticated tenant", () => {
  const server = fs.readFileSync("server.js", "utf8");
  const start = server.indexOf('app.get("/api/admin/booking-attribution"');
  assert.ok(start >= 0, "booking attribution endpoint exists");
  const end = server.indexOf("\n });", start);
  const route = server.slice(start, end);
  assert.match(route, /requireDb,auth,role\("owner","admin"\)/);
  assert.match(route, /organizationId:q\.actor\.organization_id/);
  assert.doesNotMatch(route, /q\.query\.organizationId|q\.body\.organizationId/);
});

test("revenue dashboard labels provider-confirmed booking value as quote value, not revenue", () => {
  const dashboard = fs.readFileSync("dashboard.html", "utf8");
  assert.match(dashboard, /Provider-confirmed booking attribution/);
  assert.match(dashboard, /Accepted quote totals are not payment revenue/);
  assert.match(dashboard, /bookingAttributionConfirmed/);
  assert.match(dashboard, /bookingAttributionLinked/);
  assert.match(dashboard, /bookingAttributionNoLink/);
  assert.match(dashboard, /loadBookingAttributionReport/);
  assert.match(dashboard, /paymentRevenue\?\.status/);
});
