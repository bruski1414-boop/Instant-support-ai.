"use strict";

const { PmsIntegrationError } = require("./pms-integration");
const { validProviderTimestamp } = require("./payment-persistence");

const PROVIDER_KEY = /^[a-z][a-z0-9_-]{1,39}$/;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

function validateVerifiedEvidence(evidence) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
      evidence.signatureVerified !== true ||
      typeof evidence.eventId !== "string" || !evidence.eventId.trim() || evidence.eventId.length > 200 ||
      typeof evidence.bookingId !== "string" || !evidence.bookingId.trim() || evidence.bookingId.length > 160 ||
      typeof evidence.paymentId !== "string" || !evidence.paymentId.trim() || evidence.paymentId.length > 200 ||
      !Number.isSafeInteger(evidence.amountMinor) || evidence.amountMinor <= 0 ||
      typeof evidence.currency !== "string" || !/^[A-Z]{3}$/.test(evidence.currency) ||
      evidence.status !== "succeeded" ||
      !validProviderTimestamp(evidence.occurredAt)) {
    throw new PmsIntegrationError(
      "INVALID_VERIFIED_PAYMENT_EVENT",
      "The verified payment event is incomplete or is not a successful payment.",
      400,
    );
  }
  return evidence;
}

/**
 * Verifies a provider event and hands normalized evidence to an explicitly
 * supplied persistence adapter. No default persistence implementation exists:
 * payment confirmation must remain unavailable until a tenant-scoped adapter
 * has been implemented and tested.
 */
async function processPaymentWebhook({
  verify,
  organizationId,
  provider,
  headers,
  rawBody,
  secret,
  receivedAt,
  recordDeposit,
}) {
  if (typeof verify !== "function" || typeof recordDeposit !== "function" ||
      typeof organizationId !== "string" || !organizationId.trim() ||
      !PROVIDER_KEY.test(provider || "") || !Buffer.isBuffer(rawBody) ||
      typeof secret !== "string" || secret.length < 16) {
    throw new PmsIntegrationError(
      "PAYMENT_WEBHOOK_NOT_CONFIGURED",
      "Payment webhook processing is not configured.",
      503,
    );
  }

  const verified = await verify({ headers, rawBody, secret, receivedAt });
  const evidence = validateVerifiedEvidence(verified);

  const result = await recordDeposit(organizationId, provider, evidence);
  if (!result || typeof result !== "object" ||
      typeof result.accepted !== "boolean" || typeof result.duplicate !== "boolean" ||
      result.state !== "payment_verified") {
    throw new PmsIntegrationError(
      "PAYMENT_PERSISTENCE_UNAVAILABLE",
      "Payment evidence could not be durably recorded.",
      503,
    );
  }

  return {
    accepted: result.accepted,
    duplicate: result.duplicate,
    state: result.state,
    bookingId: evidence.bookingId,
  };
}

/**
 * Tenant and provider identity must come only from an application-owned
 * endpoint-token resolver. The request body cannot select either value.
 */
function createPaymentWebhookRequestHandler({
  resolveConnection,
  providerVerifiers = {},
  recordDeposit,
}) {
  return async function handlePaymentWebhookRequest({
    endpointToken,
    headers,
    rawBody,
    receivedAt,
  } = {}) {
    if (typeof resolveConnection !== "function" ||
        typeof recordDeposit !== "function") {
      return {
        status: 503,
        body: { error: "Payment webhook processing is not enabled." },
      };
    }
    if (typeof endpointToken !== "string" || !TOKEN.test(endpointToken)) {
      return { status: 404, body: { error: "Webhook endpoint not found." } };
    }

    try {
      const connection = await resolveConnection(endpointToken);
      if (!connection) {
        return { status: 404, body: { error: "Webhook endpoint not found." } };
      }
      const provider = connection.provider;
      if (typeof provider !== "string" || !PROVIDER_KEY.test(provider) ||
          typeof connection.organizationId !== "string" || !connection.organizationId.trim() ||
          typeof connection.secret !== "string" || connection.secret.length < 16) {
        return { status: 503, body: { error: "Payment webhook connection is unavailable." } };
      }
      if (!Object.hasOwn(providerVerifiers, provider) ||
          typeof providerVerifiers[provider] !== "function") {
        return { status: 503, body: { error: "This payment provider is not enabled yet." } };
      }

      const result = await processPaymentWebhook({
        verify: providerVerifiers[provider],
        organizationId: connection.organizationId,
        provider,
        headers,
        rawBody,
        secret: connection.secret,
        receivedAt,
        recordDeposit,
      });
      return { status: 200, body: { received: true, ...result } };
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 499
        ? error.status
        : 503;
      const safeCodes = new Set([
        "INVALID_PAYMENT_WEBHOOK_CONTEXT",
        "INVALID_PAYMENT_WEBHOOK_TIMESTAMP",
        "STALE_PAYMENT_WEBHOOK",
        "INVALID_PAYMENT_WEBHOOK_SIGNATURE",
        "INVALID_PAYMENT_WEBHOOK_BODY",
        "INVALID_PAYMENT_WEBHOOK_EVENT",
        "INVALID_VERIFIED_PAYMENT_EVENT",
        "PAYMENT_AMOUNT_MISMATCH",
        "BOOKING_NOT_FOUND",
        "BOOKING_ALREADY_PAID",
        "INVALID_BOOKING_PAYMENT_STATE",
      ]);
      const code = typeof error?.code === "string" && safeCodes.has(error.code)
        ? error.code
        : "PAYMENT_WEBHOOK_REJECTED";
      return {
        status,
        body: { error: "Payment webhook was rejected.", code },
      };
    }
  };
}

module.exports = {
  processPaymentWebhook,
  createPaymentWebhookRequestHandler,
  validateVerifiedEvidence,
};
