"use strict";

const { PmsIntegrationError } = require("./pms-integration");
const {
  recordReconciledPmsOutcome,
  recordReconciledPmsOutcomeByIdempotencyKey,
} = require("./booking-repository");

const STAFF_ROLES = new Set(["owner", "admin", "staff"]);

function fail(code, message, status = 400) {
  throw new PmsIntegrationError(code, message, status);
}

/**
 * Staff-controlled recovery for an uncertain PMS submission.
 *
 * This service performs a read-only lookup. It never calls createBooking and
 * never retries a reservation write. The lookup key is selected from the
 * persisted booking row, not from caller-supplied guest or payment data.
 */
function createBookingReconciliationService({
  db,
  pmsRegistry,
  persistByReference = recordReconciledPmsOutcome,
  persistByIdempotencyKey = recordReconciledPmsOutcomeByIdempotencyKey,
}) {
  if (!db || typeof db.query !== "function" ||
      !pmsRegistry || (typeof pmsRegistry.getBookingStatus !== "function" &&
        typeof pmsRegistry.getBookingByIdempotencyKey !== "function")) {
    fail("BOOKING_RECONCILIATION_NOT_CONFIGURED",
      "Read-only PMS reconciliation is not configured.", 503);
  }

  return async function reconcileBooking({ actor, organizationId, bookingId, context = {} } = {}) {
    if (!actor || !STAFF_ROLES.has(actor.role) ||
        typeof actor.organizationId !== "string" ||
        actor.organizationId !== organizationId) {
      fail("BOOKING_RECONCILIATION_FORBIDDEN",
        "An authenticated staff member for this hotel is required.", 403);
    }
    if (typeof organizationId !== "string" || !organizationId ||
        typeof bookingId !== "string" || !bookingId) {
      fail("INVALID_BOOKING_RECONCILIATION",
        "A hotel and booking reference are required.");
    }

    const found = await db.query(
      "SELECT id,state,pms_provider,pms_booking_id,idempotency_key FROM hotel_bookings WHERE id=$1 AND organization_id=$2",
      [bookingId, organizationId]
    );
    if (!found.rowCount) {
      fail("BOOKING_NOT_FOUND", "The booking was not found for this hotel.", 404);
    }
    const booking = found.rows[0];
    if (booking.state !== "booking_pending" || !booking.pms_provider) {
      fail("BOOKING_NOT_RECONCILABLE",
        "Only a pending PMS booking can be reconciled.", 409);
    }

    const hasReference = typeof booking.pms_booking_id === "string" &&
      booking.pms_booking_id.trim().length > 0;
    const lookupKey = hasReference
      ? { reservationReference: booking.pms_booking_id }
      : { idempotencyKey: booking.idempotency_key };

    let lookup;
    try {
      if (hasReference) {
        if (typeof pmsRegistry.getBookingStatus !== "function") {
          fail("PMS_LOOKUP_CAPABILITY_UNAVAILABLE", "This PMS adapter cannot look up reservations by reference.", 409);
        }
        lookup = await pmsRegistry.getBookingStatus(
          booking.pms_provider,
          { bookingId: lookupKey.reservationReference },
          { ...context, organizationId }
        );
      } else {
        if (typeof pmsRegistry.getBookingByIdempotencyKey !== "function") {
          fail("PMS_LOOKUP_CAPABILITY_UNAVAILABLE", "This PMS adapter cannot recover reservations by idempotency key.", 409);
        }
        lookup = await pmsRegistry.getBookingByIdempotencyKey(
          booking.pms_provider,
          { idempotencyKey: lookupKey.idempotencyKey },
          { ...context, organizationId }
        );
      }
    } catch {
      return {
        state: "booking_pending",
        confirmed: false,
        requiresStaffReview: true,
        reason: "pms_lookup_unavailable",
      };
    }

    if (!lookup || !["confirmed", "pending", "not_found"].includes(lookup.status)) {
      fail("INVALID_PMS_LOOKUP_RESULT",
        "The PMS adapter returned an invalid lookup result.", 502);
    }

    const result = hasReference
      ? await persistByReference(db, organizationId, bookingId, booking.pms_provider, {
          status: lookup.status,
          bookingId: booking.pms_booking_id,
        })
      : await persistByIdempotencyKey(db, organizationId, bookingId, booking.pms_provider, {
          status: lookup.status,
          bookingId: lookup.status === "not_found" ? undefined : lookup.bookingId,
          idempotencyKey: booking.idempotency_key,
        });

    return {
      state: result.state,
      confirmed: result.state === "confirmed",
      requiresStaffReview: result.state !== "confirmed",
      lookupStatus: result.lookupStatus || lookup.status,
      duplicate: Boolean(result.duplicate),
      referenceStored: Boolean(result.referenceStored),
    };
  };
}

module.exports = { createBookingReconciliationService, STAFF_ROLES };
