"use strict";

const crypto = require("node:crypto");

/**
 * Resolve a payment webhook endpoint token without trusting tenant/provider
 * identifiers from the incoming payment payload. The endpoint token is a
 * random, opaque 32-byte base64url value; only its SHA-256 hash is stored.
 */
async function loadPaymentConnectionByEndpointToken({ db, endpointToken, vault }) {
  if (!db || typeof db.query !== "function" ||
      typeof endpointToken !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(endpointToken) ||
      !vault || vault.configured !== true ||
      typeof vault.decrypt !== "function") {
    return null;
  }

  const tokenHash = crypto.createHash("sha256").update(endpointToken, "utf8").digest("hex");
  const result = await db.query(
    "SELECT organization_id, provider, encrypted_webhook_secret " +
    "FROM payment_connections " +
    "WHERE webhook_endpoint_token_hash = $1 AND status = 'connected' " +
    "LIMIT 1",
    [tokenHash]
  );
  const row = result?.rows?.[0];
  if (!row ||
      typeof row.organization_id !== "string" || !row.organization_id ||
      typeof row.provider !== "string" || !/^[a-z][a-z0-9_-]{1,39}$/.test(row.provider) ||
      typeof row.encrypted_webhook_secret !== "string" || !row.encrypted_webhook_secret) {
    return null;
  }

  let secret;
  try {
    secret = vault.decrypt(row.encrypted_webhook_secret);
  } catch {
    return null;
  }
  if (typeof secret !== "string" || secret.length < 16 || secret.length > 4096) {
    return null;
  }

  return {
    organizationId: row.organization_id,
    provider: row.provider,
    secret,
  };
}

module.exports = { loadPaymentConnectionByEndpointToken };
