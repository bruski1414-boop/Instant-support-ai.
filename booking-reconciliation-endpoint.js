"use strict";

function createBookingReconciliationHandler({ db }) {
  return async function bookingReconciliationHandler(req, res, next) {
    try {
      const organizationId = req.actor?.organization_id;
      if (typeof organizationId !== "string" || !organizationId) {
        return res.status(401).json({ error: "A signed-in hotel staff account is required." });
      }
      const result = await db.query(
        "SELECT id,provider,state,booking_details,created_at,updated_at FROM booking_intents WHERE organization_id=$1 AND state='booking_pending' AND pms_booking_id='' ORDER BY updated_at ASC LIMIT 100",
        [organizationId],
      );
      const bookings = result.rows.map(row => {
        const details = row.booking_details && typeof row.booking_details === "object" &&
          !Array.isArray(row.booking_details) ? row.booking_details : {};
        const guest = details.guest && typeof details.guest === "object" &&
          !Array.isArray(details.guest) ? details.guest : {};
        return {
          id: row.id,
          provider: row.provider,
          state: "booking_pending",
          requiresStaffReview: true,
          guestName: typeof guest.name === "string" ? guest.name.trim().slice(0, 120) : "",
          checkIn: typeof details.checkIn === "string" ? details.checkIn : null,
          checkOut: typeof details.checkOut === "string" ? details.checkOut : null,
          roomTypeId: typeof details.roomTypeId === "string" ? details.roomTypeId : "",
          guestCount: Number.isInteger(details.guestCount) ? details.guestCount : null,
          roomCount: Number.isInteger(details.roomCount) ? details.roomCount : 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      });
      return res.json({ bookings, count: bookings.length, limit: 100 });
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { createBookingReconciliationHandler };
