"use strict";

function createPublicBookingCheckoutHandler({ db, createCheckout, CheckoutError }) {
  if (typeof createCheckout !== "function" || typeof CheckoutError !== "function") {
    throw new TypeError("A checkout service and its error type are required.");
  }
  return async function publicBookingCheckoutHandler(req, res, next) {
    try {
      res.setHeader?.("Cache-Control", "no-store");
      res.setHeader?.("Pragma", "no-cache");
      if (!db) return res.status(503).json({ error: "Hotel checkout is unavailable." });
      if (process.env.GUEST_DATA_STORAGE_ENABLED !== "true") {
        return res.status(503).json({ error: "Guest checkout is unavailable until the hotel's privacy and data-retention approval is in place." });
      }
      const slug = typeof req.params?.slug === "string" ? req.params.slug : "";
      if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(slug)) {
        return res.status(404).json({ error: "Hotel checkout is unavailable." });
      }
      const org = await db.query("SELECT id,status FROM organizations WHERE slug=$1", [slug]);
      if (!org.rowCount || org.rows[0].status === "suspended") {
        return res.status(404).json({ error: "Hotel checkout is unavailable." });
      }
      const result = await createCheckout({
        db,
        organizationId: org.rows[0].id,
        bookingIntentId: req.params.bookingIntentId,
        idempotencyKey: req.body?.idempotencyKey,
        guestAccessToken: req.body?.guestAccessToken,
      });
      return res.status(result.duplicate ? 200 : 201).json({
        checkoutId: result.checkoutId,
        checkoutUrl: result.checkoutUrl,
        amountMinor: result.amountMinor,
        currency: result.currency,
        status: result.status,
        duplicate: result.duplicate,
      });
    } catch (error) {
      if (error instanceof CheckoutError) {
        return res.status(error.status).json({ code: error.code, error: error.message });
      }
      return next(error);
    }
  };
}

module.exports = { createPublicBookingCheckoutHandler };
