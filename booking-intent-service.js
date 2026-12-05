"use strict";
const { PmsIntegrationError } = require("./pms-integration");
const { persistBookingIntent } = require("./booking-intent-persistence");

async function createBookingIntentFromLiveAvailability({ db, pmsRegistry, pmsCredentialVault, organizationId, actorUserId, provider, input, publicGuestAccess = false, now = new Date() }) {
  if (!db || typeof db.query !== "function" || !pmsRegistry || typeof pmsRegistry.getAvailability !== "function" ||
      !pmsCredentialVault || typeof pmsCredentialVault.decrypt !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      typeof provider !== "string" || !/^[a-z][a-z0-9_-]{1,39}$/.test(provider)) {
    throw new PmsIntegrationError("INVALID_BOOKING_CONTEXT", "Booking service context is incomplete.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input) || input.guestConfirmed !== true) {
    throw new PmsIntegrationError("GUEST_CONFIRMATION_REQUIRED", "The guest must confirm the exact booking details before a booking intent is saved.", 409);
  }
  const connection = await db.query(
    "SELECT mode,status,encrypted_credentials FROM pms_connections WHERE organization_id=$1 AND provider=$2",
    [organizationId, provider],
  );
  if (!connection.rowCount || connection.rows[0].mode !== "production" || connection.rows[0].status !== "connected") {
    throw new PmsIntegrationError("PMS_CONNECTION_NOT_READY", "This hotel's production PMS connection is not verified and connected.", 409);
  }
  let credentials;
  try { credentials = pmsCredentialVault.decrypt(connection.rows[0].encrypted_credentials); }
  catch { throw new PmsIntegrationError("PMS_CREDENTIALS_UNAVAILABLE", "The hotel's encrypted PMS credentials could not be opened safely.", 503); }

  const roomTypeId = typeof input.roomTypeId === "string" ? input.roomTypeId.trim() : "";
  const guestCount = input.guestCount;
  const roomCount = input.roomCount === undefined ? 1 : input.roomCount;
  if (!roomTypeId || roomTypeId.length > 120 || !Number.isInteger(guestCount) || guestCount < 1 || guestCount > 20 ||
      !Number.isInteger(roomCount) || roomCount < 1 || roomCount > 20 ||
      typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{12,100}$/.test(input.idempotencyKey)) {
    throw new PmsIntegrationError("INVALID_BOOKING_REQUEST", "A valid room type, guest count and unique request key are required.");
  }
  const dates = { checkIn: input.checkIn, checkOut: input.checkOut };
  const rows = await pmsRegistry.getAvailability(provider, dates, { credentials, organizationId });
  const matches = rows.filter(row => row.roomTypeId === roomTypeId);
  if (matches.length !== 1) {
    throw new PmsIntegrationError("ROOM_AVAILABILITY_UNVERIFIED", "The PMS did not return one unambiguous quote for this room type and stay.", 409);
  }
  const room = matches[0];
  if (room.availableUnits < roomCount) {
    throw new PmsIntegrationError("ROOM_NOT_AVAILABLE", "The PMS does not show enough available rooms for this request.", 409);
  }
  const checkedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  return persistBookingIntent({
    db, organizationId, actorUserId, provider, idempotencyKey: input.idempotencyKey, publicGuestAccess,
    input: {
      checkIn: dates.checkIn, checkOut: dates.checkOut, guest: input.guest,
      roomTypeId, guestCount, roomCount, currency: room.currency,
      idempotencyKey: input.idempotencyKey, guestConfirmed: true,
    },
    verifiedQuote: {
      roomTypeId, currency: room.currency, totalAmountMinor: room.totalAmountMinor,
      available: true, checkedAt,
    },
    now,
  });
}
module.exports = { createBookingIntentFromLiveAvailability };
