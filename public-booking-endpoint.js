"use strict";

function createPublicBookingIntentHandler({ db, pmsRegistry, pmsCredentialVault, createIntent, IntegrationError }) {
  if (typeof createIntent !== "function" || typeof IntegrationError !== "function") {
    throw new TypeError("A booking-intent service and its integration error type are required.");
  }
  return async function publicBookingIntentHandler(req, res, next) {
    try {
      res.setHeader?.("Cache-Control", "no-store");
      res.setHeader?.("Pragma", "no-cache");
      if (!db) return res.status(503).json({ error: "Hotel booking is unavailable." });
      if (process.env.GUEST_DATA_STORAGE_ENABLED !== "true") {
        return res.status(503).json({ error: "Guest booking is unavailable until the hotel's privacy and data-retention approval is in place." });
      }
      if (req.body?.privacyAccepted !== true) {
        return res.status(400).json({ code: "GUEST_PRIVACY_CONFIRMATION_REQUIRED", error: "Please confirm the hotel's guest-data notice before continuing." });
      }
      const slug = typeof req.params?.slug === "string" ? req.params.slug : "";
      if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(slug)) {
        return res.status(404).json({ error: "Hotel booking is unavailable." });
      }
      const org = await db.query(
        "SELECT id,status FROM organizations WHERE slug=$1",
        [slug],
      );
      if (!org.rowCount || org.rows[0].status === "suspended") {
        return res.status(404).json({ error: "Hotel booking is unavailable." });
      }
      const result = await createIntent({
        db, pmsRegistry, pmsCredentialVault,
        organizationId: org.rows[0].id,
        provider: req.params.provider,
        input: req.body || {},
        publicGuestAccess: true,
      });
      return res.status(result.duplicate ? 200 : 201).json({
        bookingIntentId: result.id,
        guestAccessToken: result.guestAccessToken,
        state: result.state,
        currency: result.currency,
        totalAmountMinor: result.totalAmountMinor,
        depositAmountMinor: result.depositAmountMinor,
        balanceAmountMinor: result.balanceAmountMinor,
        depositPercent: 50,
        duplicate: result.duplicate,
      });
    } catch (error) {
      if (error instanceof IntegrationError) {
        return res.status(error.status).json({ code: error.code, error: error.message });
      }
      return next(error);
    }
  };
}

module.exports = { createPublicBookingIntentHandler };
