"use strict";

const REPORTING_WINDOW_HOURS = 720;
const REPORTING_WINDOW_MS = REPORTING_WINDOW_HOURS * 60 * 60 * 1000;

const BOOKING_ATTRIBUTION_SQL = `
WITH scoped_confirmed AS (
  SELECT b.id, b.conversation_id, b.currency, b.total_amount_minor
  FROM hotel_bookings b
  WHERE b.organization_id = $1
    AND b.state = 'confirmed'
    AND b.confirmed_at >= $2::timestamptz
    AND b.confirmed_at < $3::timestamptz
    AND NULLIF(BTRIM(b.pms_provider), '') IS NOT NULL
    AND NULLIF(BTRIM(b.pms_booking_id), '') IS NOT NULL
),
classified AS (
  SELECT s.*,
    (
      s.conversation_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM booking_attribution_events a
        WHERE a.organization_id = $1
          AND a.booking_id = s.id
          AND a.conversation_id = s.conversation_id
          AND a.event_type = 'conversation_linked'
          AND a.source = 'guest_booking_request'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM booking_attribution_events a
        WHERE a.organization_id = $1
          AND a.booking_id = s.id
          AND a.conversation_id = s.conversation_id
          AND a.event_type = 'conversation_unlinked'
      )
    ) AS currently_linked,
    (
      s.conversation_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM booking_attribution_events a
        WHERE a.organization_id = $1
          AND a.booking_id = s.id
          AND a.event_type = 'conversation_unlinked'
          AND a.source = 'conversation_deleted'
      )
    ) AS retained_unlinked
  FROM scoped_confirmed s
)
SELECT
  COUNT(*)::text AS provider_confirmed_reservations,
  COUNT(*) FILTER (WHERE currently_linked)::text AS conversation_linked_confirmed_reservations,
  COUNT(*) FILTER (WHERE NOT currently_linked)::text AS confirmed_reservations_without_current_conversation_link,
  COUNT(*) FILTER (WHERE retained_unlinked)::text AS retained_unlinked_after_conversation_deletion,
  COUNT(DISTINCT conversation_id) FILTER (WHERE currently_linked)::text AS distinct_linked_conversations,
  (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'currency', totals.currency,
          'reservationCount', totals.reservation_count::text,
          'acceptedQuoteTotalMinor', totals.accepted_quote_total_minor
        ) ORDER BY totals.currency
      ),
      '[]'::jsonb
    )
    FROM (
      SELECT currency, COUNT(*) AS reservation_count,
        SUM(total_amount_minor)::text AS accepted_quote_total_minor
      FROM classified
      GROUP BY currency
    ) totals
  ) AS provider_confirmed_quote_totals,
  (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'currency', totals.currency,
          'reservationCount', totals.reservation_count::text,
          'acceptedQuoteTotalMinor', totals.accepted_quote_total_minor
        ) ORDER BY totals.currency
      ),
      '[]'::jsonb
    )
    FROM (
      SELECT currency, COUNT(*) AS reservation_count,
        SUM(total_amount_minor)::text AS accepted_quote_total_minor
      FROM classified
      WHERE currently_linked
      GROUP BY currency
    ) totals
  ) AS conversation_linked_quote_totals
FROM classified
`;

function reportError(code, status, message) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function normalizeCount(value, field) {
  if (value === null || value === undefined) throw reportError("INVALID_BOOKING_ATTRIBUTION_RESULT", 500, `The booking attribution result for ${field} is missing.`);
  const text = String(value);
  if (!/^\d+$/.test(text)) {
    throw reportError("INVALID_BOOKING_ATTRIBUTION_RESULT", 500, `The booking attribution result for ${field} is invalid.`);
  }
  return text;
}

function normalizeQuoteTotals(value, field) {
  if (value === null || value === undefined || !Array.isArray(value)) {
    throw reportError("INVALID_BOOKING_ATTRIBUTION_RESULT", 500, `The booking quote totals for ${field} are invalid.`);
  }
  return value.map(row => {
    const currency = typeof row.currency === "string" ? row.currency.trim().toUpperCase() : "";
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw reportError("INVALID_BOOKING_ATTRIBUTION_RESULT", 500, `A currency in ${field} is invalid.`);
    }
    return {
      currency,
      reservationCount: normalizeCount(row.reservationCount, field + ".reservationCount"),
      acceptedQuoteTotalMinor: normalizeCount(row.acceptedQuoteTotalMinor, field + ".acceptedQuoteTotalMinor"),
    };
  }).sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * Report only current, PMS-confirmed booking records. A conversation link is
 * accepted only when the current booking foreign key and its append-only
 * guest_booking_request link event agree. Amounts are accepted quote totals,
 * never payment revenue or incremental revenue.
 */
async function getBookingAttributionReport({ db, organizationId, now = new Date() } = {}) {
  if (!db || typeof db.query !== "function") {
    throw reportError("BOOKING_ATTRIBUTION_NOT_CONFIGURED", 503, "Booking attribution reporting is unavailable.");
  }
  if (typeof organizationId !== "string" || !organizationId.trim()) {
    throw reportError("INVALID_BOOKING_ATTRIBUTION_TENANT", 400, "A hotel workspace is required.");
  }
  const end = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (!Number.isFinite(end.getTime())) {
    throw reportError("INVALID_BOOKING_ATTRIBUTION_TIME", 400, "A valid reporting time is required.");
  }
  const start = new Date(end.getTime() - REPORTING_WINDOW_MS);
  const startAt = start.toISOString();
  const endAt = end.toISOString();
  const result = await db.query(BOOKING_ATTRIBUTION_SQL, [organizationId.trim(), startAt, endAt]);
  if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) {
    throw reportError("INVALID_BOOKING_ATTRIBUTION_RESULT", 500, "The booking attribution report could not be read safely.");
  }
  const row = result.rows[0];
  return {
    reportingWindow: {
      durationHours: REPORTING_WINDOW_HOURS,
      startAt,
      endAt,
      startInclusive: true,
      endExclusive: true,
      timestampField: "confirmed_at",
    },
    metrics: {
      providerConfirmedReservations: normalizeCount(row.provider_confirmed_reservations, "providerConfirmedReservations"),
      conversationLinkedConfirmedReservations: normalizeCount(row.conversation_linked_confirmed_reservations, "conversationLinkedConfirmedReservations"),
      confirmedReservationsWithoutCurrentConversationLink: normalizeCount(row.confirmed_reservations_without_current_conversation_link, "confirmedReservationsWithoutCurrentConversationLink"),
      retainedUnlinkedAfterConversationDeletion: normalizeCount(row.retained_unlinked_after_conversation_deletion, "retainedUnlinkedAfterConversationDeletion"),
      distinctLinkedConversations: normalizeCount(row.distinct_linked_conversations, "distinctLinkedConversations"),
    },
    acceptedQuoteTotals: {
      providerConfirmed: normalizeQuoteTotals(row.provider_confirmed_quote_totals, "providerConfirmed"),
      conversationLinked: normalizeQuoteTotals(row.conversation_linked_quote_totals, "conversationLinked"),
    },
    paymentRevenue: {
      status: "not_available",
      reason: "No payment-provider adapter is registered for live verification, and refunds or chargebacks are not reconciled.",
    },
    influencedConversations: { status: "not_measured" },
    staffTimeSaved: { status: "not_calculated" },
    attributionNote: "A current conversation link shows booking-request origin, not causation or incremental lift. Accepted quote totals are not paid or settled revenue.",
  };
}

module.exports = {
  REPORTING_WINDOW_HOURS,
  BOOKING_ATTRIBUTION_SQL,
  getBookingAttributionReport,
};
