"use strict";

const crypto = require("node:crypto");
const { verifyProviderWebhook } = require("./payment-provider-adapter");
const { processVerifiedPaymentWebhook } = require("./payment-success-coordinator");

const ENDPOINT_TOKEN = /^[A-Za-z0-9_-]{40,64}$/;
const PROVIDER_KEY = /^[a-z][a-z0-9_-]{1,39}$/;
const SAFE_ACCOUNT = /^[A-Za-z0-9._:-]{1,180}$/;

function createWebhookEndpointToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function hashWebhookEndpointToken(token) {
  if (typeof token !== "string" || !ENDPOINT_TOKEN.test(token)) return null;
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

async function provisionPaymentWebhookConnection({
  db, organizationId, provider, merchantAccountId, webhookSecret, paymentAdapters, credentialVault,
}) {
  if (!db || typeof db.query !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      !PROVIDER_KEY.test(provider || "") || !SAFE_ACCOUNT.test(merchantAccountId || "") ||
      typeof webhookSecret !== "string" || webhookSecret.length < 16 || webhookSecret.length > 4096 ||
      paymentAdapters?.get?.(provider)?.providerKey !== provider ||
      typeof credentialVault?.encrypt !== "function") {
    throw new Error("An approved provider adapter and complete tenant payment configuration are required.");
  }
  const endpointToken = createWebhookEndpointToken();
  const encryptedWebhookSecret = credentialVault.encrypt({ webhookSecret });
  await db.query(
    "INSERT INTO organization_payment_connections(organization_id,provider,merchant_account_id,endpoint_token_sha256,encrypted_webhook_secret,status,updated_at) VALUES($1,$2,$3,$4,$5,'active',now()) ON CONFLICT(organization_id) DO UPDATE SET provider=EXCLUDED.provider,merchant_account_id=EXCLUDED.merchant_account_id,endpoint_token_sha256=EXCLUDED.endpoint_token_sha256,encrypted_webhook_secret=EXCLUDED.encrypted_webhook_secret,status='active',updated_at=now()",
    [organizationId, provider, merchantAccountId, hashWebhookEndpointToken(endpointToken), encryptedWebhookSecret],
  );
  return { endpointToken };
}

async function resolvePaymentWebhookConnection({ db, endpointToken, credentialVault }) {
  if (!db || typeof db.query !== "function" || !credentialVault ||
      typeof credentialVault.decrypt !== "function") {
    throw new Error("Payment webhook connection resolver is not configured.");
  }
  const tokenHash = hashWebhookEndpointToken(endpointToken);
  if (!tokenHash) return null;
  const result = await db.query(
    "SELECT organization_id,provider,merchant_account_id,encrypted_webhook_secret FROM organization_payment_connections WHERE endpoint_token_sha256=$1 AND status='active' LIMIT 1",
    [tokenHash],
  );
  if (!result.rowCount) return null;
  const row = result.rows[0];
  if (!PROVIDER_KEY.test(row.provider || "") || !SAFE_ACCOUNT.test(row.merchant_account_id || "")) {
    throw new Error("Stored payment connection is invalid.");
  }
  const credentials = credentialVault.decrypt(row.encrypted_webhook_secret);
  if (!credentials || typeof credentials.webhookSecret !== "string" ||
      credentials.webhookSecret.length < 16 || credentials.webhookSecret.length > 4096) {
    throw new Error("Stored payment webhook credentials are invalid.");
  }
  return Object.freeze({
    organizationId: row.organization_id,
    provider: row.provider,
    merchantAccountId: row.merchant_account_id,
    webhookSecret: credentials.webhookSecret,
  });
}

function createPaymentWebhookHandler({
  db, paymentAdapters, credentialVault, pmsRegistry, pmsCredentialVault,
  verifyWebhook = verifyProviderWebhook,
  processPayment = processVerifiedPaymentWebhook,
}) {
  return async function paymentWebhookHandler(req, res, next) {
    try {
      const connection = await resolvePaymentWebhookConnection({
        db, endpointToken: req.params?.endpointToken, credentialVault,
      });
      // Do not reveal whether an endpoint token was ever provisioned.
      if (!connection) return res.status(404).json({ error: "Webhook endpoint unavailable." });
      // Signature verification must use the exact raw bytes received from the provider.
      // Never fall back to parsed JSON or an absent/empty body.
      if (!Buffer.isBuffer(req.rawBody) || req.rawBody.length === 0 || req.rawBody.length > 256 * 1024) {
        return res.status(400).json({ error: "Webhook body is invalid." });
      }
      const adapter = paymentAdapters?.get?.(connection.provider);
      if (!adapter || adapter.providerKey !== connection.provider) return res.status(503).json({ error: "Payment provider is not enabled." });
      const event = await verifyWebhook({
        adapter, headers: req.headers, rawBody: req.rawBody,
        secret: connection.webhookSecret,
      });
      if (event.merchantAccountId !== connection.merchantAccountId) {
        return res.status(400).json({ error: "Webhook verification failed." });
      }
      const result = await processPayment({
        db, organizationId: connection.organizationId, provider: connection.provider,
        event, rawBody: req.rawBody, pmsRegistry, pmsCredentialVault,
      });
      if (!result.accepted) return res.status(200).json({ received: true });
      if (result.reservation?.requiresStaffReview) {
        return res.status(202).json({ received: true, requiresStaffReview: true });
      }
      return res.status(200).json({ received: true });
    } catch (error) {
      if (typeof next === "function") return next(error);
      return res.status(400).json({ error: "Webhook could not be processed." });
    }
  };
}

module.exports = {
  createWebhookEndpointToken,
  hashWebhookEndpointToken,
  provisionPaymentWebhookConnection,
  resolvePaymentWebhookConnection,
  createPaymentWebhookHandler,
};
