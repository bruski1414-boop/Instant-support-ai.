"use strict";

const { validateDateRange } = require("./pms-integration");

function parseCount(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const text = String(value);
  if (!/^\d{1,2}$/.test(text)) {
    const error = new Error(name + " must be a whole number from 1 to 20.");
    error.code = "INVALID_" + name.toUpperCase();
    error.status = 400;
    throw error;
  }
  const count = Number(text);
  if (!Number.isInteger(count) || count < 1 || count > 20) {
    const error = new Error(name + " must be a whole number from 1 to 20.");
    error.code = "INVALID_" + name.toUpperCase();
    error.status = 400;
    throw error;
  }
  return count;
}

function createPublicBookingAvailabilityHandler({ db, pmsRegistry, pmsCredentialVault, IntegrationError }) {
  if (typeof IntegrationError !== "function") {
    throw new TypeError("The PMS integration error type is required.");
  }

  return async function publicBookingAvailabilityHandler(req, res, next) {
    try {
      res.setHeader?.("Cache-Control", "no-store");
      res.setHeader?.("Pragma", "no-cache");

      if (!db || !pmsRegistry || !pmsCredentialVault) {
        return res.status(503).json({ error: "Hotel availability is unavailable." });
      }
      // Platform-wide emergency gate only. This is not tenant-level privacy approval.
      // Production guest-data paths must also require a current organization-scoped approval.
      if (process.env.GUEST_DATA_STORAGE_ENABLED !== "true") {
        return res.status(503).json({
          error: "Guest booking is unavailable until the hotel's privacy and data-retention approval is in place.",
        });
      }

      const slug = typeof req.params?.slug === "string" ? req.params.slug : "";
      const provider = typeof req.params?.provider === "string" ? req.params.provider : "";
      if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(slug) ||
          !/^[a-z][a-z0-9_-]{1,39}$/.test(provider)) {
        return res.status(404).json({ error: "Hotel availability is unavailable." });
      }

      const dates = validateDateRange({
        checkIn: req.query?.checkIn,
        checkOut: req.query?.checkOut,
      });
      const roomCount = parseCount(req.query?.roomCount, 1, "room count");

      const org = await db.query(
        "SELECT id,status FROM organizations WHERE slug=$1",
        [slug],
      );
      if (!org.rowCount || org.rows[0].status !== "active") {
        return res.status(404).json({ error: "Hotel availability is unavailable." });
      }
      const organizationId = org.rows[0].id;

      const connection = await db.query(
        "SELECT mode,status,encrypted_credentials FROM pms_connections WHERE organization_id=$1 AND provider=$2",
        [organizationId, provider],
      );
      if (!connection.rowCount || connection.rows[0].mode !== "production" ||
          connection.rows[0].status !== "connected") {
        return res.status(409).json({
          code: "PMS_CONNECTION_NOT_READY",
          error: "Live availability is not configured for this hotel.",
        });
      }

      let credentials;
      try {
        credentials = pmsCredentialVault.decrypt(connection.rows[0].encrypted_credentials);
      } catch {
        return res.status(503).json({
          code: "PMS_CREDENTIALS_UNAVAILABLE",
          error: "Live availability is temporarily unavailable.",
        });
      }

      const available = await pmsRegistry.getAvailability(provider, dates, {
        credentials,
        organizationId,
      });
      const rooms = available
        .filter(room => room.availableUnits >= roomCount)
        .map(room => ({
          roomTypeId: room.roomTypeId,
          roomTypeName: room.roomTypeName,
          currency: room.currency,
          totalAmountMinor: room.totalAmountMinor,
          availableUnits: room.availableUnits,
        }));

      return res.json({ checkIn: dates.checkIn, checkOut: dates.checkOut, roomCount, rooms });
    } catch (error) {
      if (error instanceof IntegrationError) {
        return res.status(error.status).json({ code: error.code, error: error.message });
      }
      if (error?.code && /^INVALID_(CHECK|ROOM|DATE)/.test(error.code)) {
        return res.status(error.status || 400).json({ code: error.code, error: error.message });
      }
      return next(error);
    }
  };
}

module.exports = { createPublicBookingAvailabilityHandler };
