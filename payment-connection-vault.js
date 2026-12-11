"use strict";

const crypto = require("node:crypto");
const { createTokenCipher } = require("./storage-security");

function createPaymentWebhookSecretVault(keyText = process.env.PAYMENT_WEBHOOK_ENCRYPTION_KEY) {
  const cipher = createTokenCipher(keyText);
  function validate(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 1 ||
        typeof value.webhookSecret !== "string" ||
        value.webhookSecret.length < 16 || value.webhookSecret.length > 4096 ||
        /[\\u0000-\\u001f]/.test(value.webhookSecret)) {
      throw new Error("Payment webhook secret payload is invalid.");
    }
    return { webhookSecret: value.webhookSecret };
  }
  return Object.freeze({
    configured: cipher.configured,
    encrypt(value) {
      if (!cipher.configured) throw new Error("PAYMENT_WEBHOOK_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
      return cipher.encrypt(validate(value));
    },
    decrypt(value) {
      if (!cipher.configured) throw new Error("Payment webhook encryption key is unavailable.");
      return validate(cipher.decrypt(value));
    },
  });
}

const PROVIDER = /^[a-z][a-z0-9_-]{1,39}$/;
const ENDPOINT_TOKEN = /^[A-Za-z0-9_-]{43}$/;

function validateContext(db, vault) {
  if (!db || typeof db.query !== "function") throw new TypeError("A PostgreSQL query client is required.");
  if (!vault || vault.configured !== true || typeof vault.encrypt !== "function" || typeof vault.decrypt !== "function") {
    throw new Error("Payment webhook secret encryption is not configured.");
  }
}

function validateConnectionInput({ organizationId, provider, secret }) {
  if (typeof organizationId !== "string" || !organizationId.trim() ||
      !PROVIDER.test(provider || "") ||
      typeof secret !== "string" || secret.length < 16 || secret.length > 4096 ||
      /[\u0000-\u001f]/.test(secret)) {
    throw new Error("A valid hotel, provider and webhook signing secret are required.");
  }
}

function hashEndpointToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Creates or rotates one provider endpoint per hotel. The random bearer token
 * is returned once; only its SHA-256 hash and an encrypted signing secret persist.
 */
async function createPaymentWebhookConnection(db, vault, { organizationId, provider, secret }) {
  validateContext(db, vault);
  validateConnectionInput({ organizationId, provider, secret });
  const endpointToken = crypto.randomBytes(32).toString("base64url");
  const endpointTokenSha256 = hashEndpointToken(endpointToken);
  const encryptedSecret = vault.encrypt({ webhookSecret: secret });
  await db.query(
    `INSERT INTO payment_webhook_connections
      (organization_id, provider, endpoint_token_sha256, encrypted_secret, status, created_at, rotated_at, revoked_at)
     VALUES ($1,$2,$3,$4,'active',now(),now(),NULL)
     ON CONFLICT (organization_id, provider) DO UPDATE SET
       endpoint_token_sha256=EXCLUDED.endpoint_token_sha256,
       encrypted_secret=EXCLUDED.encrypted_secret,
       status='active',
       created_at=now(),
       rotated_at=now(),
       revoked_at=NULL`,
    [organizationId, provider, endpointTokenSha256, encryptedSecret],
  );
  return Object.freeze({ endpointToken, provider });
}

/** Resolve a bearer token to trusted tenant/provider identity and decrypt only its signing secret. */
async function resolvePaymentWebhookConnection(db, vault, endpointToken) {
  validateContext(db, vault);
  if (typeof endpointToken !== "string" || !ENDPOINT_TOKEN.test(endpointToken)) return null;
  const result = await db.query(
    `SELECT organization_id, provider, encrypted_secret
       FROM payment_webhook_connections
      WHERE endpoint_token_sha256=$1 AND status='active'`,
    [hashEndpointToken(endpointToken)],
  );
  if (!result.rowCount) return null;
  const credentials = vault.decrypt(result.rows[0].encrypted_secret);
  if (!credentials || typeof credentials.webhookSecret !== "string" ||
      credentials.webhookSecret.length < 16) {
    throw new Error("Stored payment webhook secret is invalid.");
  }
  return {
    organizationId: result.rows[0].organization_id,
    provider: result.rows[0].provider,
    secret: credentials.webhookSecret,
  };
}

/** Revoke only the named provider connection belonging to the supplied hotel. */
async function revokePaymentWebhookConnection(db, organizationId, provider) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !PROVIDER.test(provider || "")) {
    throw new Error("A valid hotel and provider are required.");
  }
  const result = await db.query(
    `UPDATE payment_webhook_connections
        SET status='revoked', encrypted_secret='', revoked_at=now()
      WHERE organization_id=$1 AND provider=$2 AND status='active'
      RETURNING id`,
    [organizationId, provider],
  );
  return result.rowCount === 1;
}

module.exports = {
  createPaymentWebhookSecretVault,
  createPaymentWebhookConnection,
  resolvePaymentWebhookConnection,
  revokePaymentWebhookConnection,
  hashEndpointToken,
};
