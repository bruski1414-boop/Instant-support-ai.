"use strict";

const PROVIDER_KEY = /^[a-z][a-z0-9_-]{1,39}$/;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,180}$/;
const CURRENCY = /^[A-Z]{3}$/;

class PaymentProviderAdapterError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "PaymentProviderAdapterError";
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status = 400) {
  throw new PaymentProviderAdapterError(code, message, status);
}

function assertAdapter(adapter) {
  if (!adapter || typeof adapter !== "object" ||
      !PROVIDER_KEY.test(adapter.providerKey || "") ||
      typeof adapter.createCheckout !== "function" ||
      typeof adapter.verifyWebhook !== "function" ||
      adapter.supportsIdempotency !== true ||
      !Array.isArray(adapter.allowedCheckoutHosts) ||
      adapter.allowedCheckoutHosts.length === 0 ||
      adapter.allowedCheckoutHosts.some(host => typeof host !== "string" ||
        !/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.endsWith("."))) {
    fail("INVALID_PAYMENT_ADAPTER", "A registered payment adapter with webhook verification and provider-backed checkout idempotency is required.", 500);
  }
}

function normalizeCheckoutRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      !Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0 ||
      !CURRENCY.test(request.currency || "") ||
      !SAFE_ID.test(request.bookingReference || "") ||
      typeof request.idempotencyKey !== "string" ||
      !/^[A-Za-z0-9_-]{12,100}$/.test(request.idempotencyKey)) {
    fail("INVALID_CHECKOUT_REQUEST", "Checkout requires a positive integer amount, ISO currency, booking reference and idempotency key.");
  }
  return {
    amountMinor: request.amountMinor,
    currency: request.currency,
    bookingReference: request.bookingReference,
    idempotencyKey: request.idempotencyKey,
    accountContext: request.accountContext ?? null,
  };
}

async function createHostedCheckout({ adapter, request }) {
  assertAdapter(adapter);
  const normalized = normalizeCheckoutRequest(request);
  let result;
  try {
    result = await adapter.createCheckout(normalized);
  } catch (error) {
    throw error;
  }
  if (!result || typeof result !== "object" || Array.isArray(result) ||
      !SAFE_ID.test(result.checkoutId || "") ||
      !SAFE_ID.test(result.merchantAccountId || "") ||
      result.amountMinor !== normalized.amountMinor ||
      result.currency !== normalized.currency ||
      result.status !== "pending" ||
      typeof result.checkoutUrl !== "string") {
    fail("INVALID_CHECKOUT_RESPONSE", "The payment provider did not return a matching pending checkout session.", 502);
  }
  let url;
  try { url = new URL(result.checkoutUrl); }
  catch { fail("INVALID_CHECKOUT_URL", "The payment provider returned an invalid checkout URL.", 502); }
  if (url.protocol !== "https:" || url.username || url.password ||
      !adapter.allowedCheckoutHosts.includes(url.hostname.toLowerCase())) {
    fail("UNTRUSTED_CHECKOUT_URL", "The checkout URL must use HTTPS and an explicitly approved provider host.", 502);
  }
  return {
    checkoutId: result.checkoutId,
    merchantAccountId: result.merchantAccountId,
    checkoutUrl: url.toString(),
    amountMinor: result.amountMinor,
    currency: result.currency,
    status: "pending",
  };
}

function normalizeVerifiedEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event) ||
      !SAFE_ID.test(event.eventId || "") ||
      !SAFE_ID.test(event.checkoutId || "") ||
      !SAFE_ID.test(event.bookingIntentId || "") ||
      !SAFE_ID.test(event.merchantAccountId || "") ||
      !Number.isSafeInteger(event.amountMinor) || event.amountMinor <= 0 ||
      !CURRENCY.test(event.currency || "") ||
      !["succeeded", "failed"].includes(event.status)) {
    fail("INVALID_VERIFIED_EVENT", "The provider adapter returned incomplete normalized payment evidence.", 400);
  }
  // Require an explicit ISO-8601 timestamp with a timezone. Date() alone accepts
  // ambiguous inputs (including date-only strings and numeric values) that a
  // provider adapter could accidentally normalize into misleading event times.
  const timestamp = typeof event.occurredAt === "string"
    ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(event.occurredAt)
    : null;
  if (!timestamp) {
    fail("INVALID_VERIFIED_EVENT_TIME", "The verified payment event time must be an ISO-8601 timestamp with an explicit timezone.", 400);
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText,
    , , offsetHourText, offsetMinuteText] = timestamp;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const offsetHour = offsetHourText === undefined ? 0 : Number(offsetHourText);
  const offsetMinute = offsetMinuteText === undefined ? 0 : Number(offsetMinuteText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 ||
      day > daysInMonth[month - 1] || hour > 23 || minute > 59 || second > 59 ||
      offsetHour > 14 || offsetMinute > 59 ||
      (offsetHour === 14 && offsetMinute !== 0)) {
    fail("INVALID_VERIFIED_EVENT_TIME", "The verified payment event time contains an invalid calendar or clock value.", 400);
  }
  const occurredAt = new Date(event.occurredAt);
  if (!Number.isFinite(occurredAt.getTime())) {
    fail("INVALID_VERIFIED_EVENT_TIME", "The verified payment event has no valid provider event time.", 400);
  }
  return {
    eventId: event.eventId,
    checkoutId: event.checkoutId,
    bookingIntentId: event.bookingIntentId,
    merchantAccountId: event.merchantAccountId,
    amountMinor: event.amountMinor,
    currency: event.currency,
    status: event.status,
    occurredAt: occurredAt.toISOString(),
  };
}

async function verifyProviderWebhook({ adapter, headers, rawBody, secret, receivedAt = new Date() }) {
  assertAdapter(adapter);
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > 256 * 1024) {
    fail("INVALID_WEBHOOK_BODY", "Webhook verification requires the original bounded request bytes.");
  }
  if (typeof secret !== "string" || secret.length < 16 || secret.length > 4096) {
    fail("INVALID_WEBHOOK_SECRET", "A provider-specific webhook secret is required.", 500);
  }
  const received = receivedAt instanceof Date ? receivedAt : new Date(receivedAt);
  if (!Number.isFinite(received.getTime())) {
    fail("INVALID_RECEIVED_TIME", "The webhook received time is invalid.");
  }
  // The provider-specific adapter must perform cryptographic signature and replay-window
  // verification using these exact raw bytes. No client-supplied verification flag is accepted.
  const event = await adapter.verifyWebhook({
    headers: headers || {},
    rawBody,
    secret,
    receivedAt: received.toISOString(),
  });
  return normalizeVerifiedEvent(event);
}

module.exports = {
  PaymentProviderAdapterError,
  createHostedCheckout,
  verifyProviderWebhook,
};
