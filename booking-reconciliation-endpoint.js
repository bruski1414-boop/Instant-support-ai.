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


function createBookingReconciliationDecisionHandler({ db }) {
  return async function bookingReconciliationDecisionHandler(req, res, next) {
    const organizationId = req.actor?.organization_id;
    const actorUserId = req.actor?.user_id;
    const bookingIntentId = req.params?.id;
    const pmsBookingId = typeof req.body?.pmsBookingId === "string" ? req.body.pmsBookingId.trim() : "";
    if (typeof organizationId !== "string" || !organizationId ||
        typeof actorUserId !== "string" || !actorUserId) {
      return res.status(401).json({ error: "A signed-in hotel administrator is required." });
    }
    if (typeof bookingIntentId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingIntentId)) {
      return res.status(400).json({ error: "Invalid booking reference." });
    }
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(pmsBookingId)) {
      return res.status(400).json({ error: "Enter the reservation reference verified in the hotel's PMS." });
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query(
        "SELECT id,provider,state,pms_booking_id FROM booking_intents WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, bookingIntentId],
      );
      if (!selected.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Booking not found for this hotel." });
      }
      const booking = selected.rows[0];
      if (booking.state !== "booking_pending" || booking.pms_booking_id) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "This booking is no longer awaiting reconciliation." });
      }
      const duplicate = await client.query(
        "SELECT id FROM booking_intents WHERE organization_id=$1 AND provider=$2 AND pms_booking_id=$3 AND state='confirmed' AND id<>$4 LIMIT 1",
        [organizationId, booking.provider, pmsBookingId, bookingIntentId],
      );
      if (duplicate.rowCount) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "That PMS reservation reference is already linked to another booking." });
      }
      const updated = await client.query(
        "UPDATE booking_intents SET state='confirmed',pms_booking_id=$1,updated_at=now() WHERE organization_id=$2 AND id=$3 AND state='booking_pending' AND pms_booking_id='' RETURNING id,state,pms_booking_id",
        [pmsBookingId, organizationId, bookingIntentId],
      );
      if (updated.rowCount !== 1) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "The booking changed during reconciliation. Refresh and review it again." });
      }
      await client.query(
        "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'booking.pms_reconciled_confirmed','booking_intent',$3)",
        [organizationId, actorUserId, bookingIntentId],
      );
      await client.query("COMMIT");
      return res.json({ reconciled: true, booking: updated.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  };
}

module.exports = { createBookingReconciliationHandler, createBookingReconciliationDecisionHandler };
