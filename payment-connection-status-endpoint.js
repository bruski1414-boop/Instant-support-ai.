"use strict";

function createPaymentConnectionStatusHandler({ db, paymentAdapters, credentialVault }) {
  return async function paymentConnectionStatusHandler(req, res, next) {
    try {
      const result = await db.query(
        "SELECT provider,status,updated_at FROM organization_payment_connections WHERE organization_id=$1 LIMIT 1",
        [req.actor.organization_id],
      );
      if (!result.rowCount) {
        return res.json({
          paymentConnection: {
            configured: false,
            provider: null,
            status: "not_configured",
            adapterRegistered: false,
            encryptionConfigured: Boolean(credentialVault?.configured),
            liveProcessingEnabled: false,
            updatedAt: null,
          },
        });
      }
      const row = result.rows[0];
      const provider = typeof row.provider === "string" ? row.provider : "";
      const adapter = provider ? paymentAdapters?.get?.(provider) : null;
      const adapterRegistered = Boolean(adapter && adapter.providerKey === provider);
      const encryptionConfigured = Boolean(credentialVault?.configured);
      const active = row.status === "active";
      const status = !active
        ? "disabled"
        : !adapterRegistered
          ? "provider_unavailable"
          : !encryptionConfigured
            ? "encryption_unavailable"
            : "configured_not_live";
      return res.json({
        paymentConnection: {
          configured: true,
          provider: /^[a-z][a-z0-9_-]{1,39}$/.test(provider) ? provider : null,
          status,
          adapterRegistered,
          encryptionConfigured,
          liveProcessingEnabled: false,
          updatedAt: row.updated_at || null,
        },
      });
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { createPaymentConnectionStatusHandler };
