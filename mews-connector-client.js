"use strict";

class MewsConnectorError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = "MewsConnectorError";
    this.code = code;
    this.status = status;
  }
}

const SAFE_SEGMENT = /^[a-z][a-zA-Z0-9]{0,39}$/;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function validateBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch {
    throw new MewsConnectorError("INVALID_CONFIGURATION", "Mews Connector API base URL is invalid.", 500);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "")) {
    throw new MewsConnectorError("INVALID_CONFIGURATION", "Mews Connector API must use a clean HTTPS base URL.", 500);
  }
  return url.origin;
}

function validateCredentials(credentials) {
  if (!credentials || typeof credentials !== "object" || Array.isArray(credentials) ||
      typeof credentials.clientToken !== "string" || credentials.clientToken.length < 16 ||
      credentials.clientToken.length > 256 ||
      typeof credentials.accessToken !== "string" || credentials.accessToken.length < 16 ||
      credentials.accessToken.length > 256) {
    throw new MewsConnectorError("INVALID_CREDENTIALS", "Mews Connector credentials are incomplete.", 401);
  }
  return {
    clientToken: credentials.clientToken,
    accessToken: credentials.accessToken,
  };
}

async function readBoundedBody(response, maxBytes) {
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try { await response.body?.cancel?.(); } catch {}
    throw new MewsConnectorError("RESPONSE_TOO_LARGE", "Mews returned a response that exceeded the configured size limit.", 502);
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new MewsConnectorError("RESPONSE_TOO_LARGE", "Mews returned a response that exceeded the configured size limit.", 502);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new MewsConnectorError("RESPONSE_TOO_LARGE", "Mews returned a response that exceeded the configured size limit.", 502);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function createMewsConnectorClient({
  baseUrl,
  clientToken,
  clientName,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10000,
  maxResponseBytes = MAX_RESPONSE_BYTES,
} = {}) {
  const origin = validateBaseUrl(baseUrl);
  if (typeof clientToken !== "string" || clientToken.length < 16 || clientToken.length > 256 ||
      typeof clientName !== "string" || !clientName.trim() || clientName.length > 120 ||
      typeof fetchImpl !== "function" ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000 ||
      !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1024 || maxResponseBytes > 4 * MAX_RESPONSE_BYTES) {
    throw new MewsConnectorError("INVALID_CONFIGURATION", "Mews Connector client configuration is invalid.", 500);
  }

  async function request(resource, operation, credentials, payload = {}) {
    if (!SAFE_SEGMENT.test(resource || "") || !SAFE_SEGMENT.test(operation || "") ||
        !payload || typeof payload !== "object" || Array.isArray(payload) ||
        Object.keys(payload).some(key => ["ClientToken", "AccessToken", "Client"].includes(key))) {
      throw new MewsConnectorError("INVALID_REQUEST", "Mews Connector operation or payload is invalid.", 400);
    }
    const auth = validateCredentials(credentials);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(origin + "/api/connector/v1/" + resource + "/" + operation, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          ...payload,
          ClientToken: clientToken,
          AccessToken: auth.accessToken,
          Client: clientName.trim(),
        }),
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new MewsConnectorError("PROVIDER_TIMEOUT", "Mews Connector request timed out.", 504);
      }
      throw new MewsConnectorError("PROVIDER_UNAVAILABLE", "Mews Connector could not be reached.", 502);
    } finally {
      clearTimeout(timeout);
    }

    let text;
    try {
      text = await readBoundedBody(response, maxResponseBytes);
    } catch (error) {
      if (error instanceof MewsConnectorError) throw error;
      throw new MewsConnectorError("INVALID_PROVIDER_RESPONSE", "Mews Connector response could not be read.", 502);
    }

    let data;
    try { data = JSON.parse(text); } catch {
      throw new MewsConnectorError("INVALID_PROVIDER_RESPONSE", "Mews Connector returned invalid JSON.", 502);
    }
    if (!response.ok) {
      if (response.status === 429) {
        throw new MewsConnectorError("PROVIDER_RATE_LIMITED", "Mews Connector rate limit was reached.", 429);
      }
      throw new MewsConnectorError("PROVIDER_REQUEST_FAILED", "Mews Connector rejected the operation.", 502);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new MewsConnectorError("INVALID_PROVIDER_RESPONSE", "Mews Connector returned an unexpected response shape.", 502);
    }
    return data;
  }

  return Object.freeze({ request });
}

module.exports = { MewsConnectorError, createMewsConnectorClient, validateCredentials };
