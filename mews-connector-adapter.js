"use strict";

const DEFAULT_BASE_URL = "https://api.mews-demo.com";
const CONFIGURATION_PATH = "/api/connector/v1/configuration/get";

class MewsConnectorError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = "MewsConnectorError";
    this.code = code;
    this.status = status;
  }
}

function normalizeCredentials(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MewsConnectorError("INVALID_CREDENTIALS", "Mews demo credentials are required.", 400);
  }
  const clientToken = typeof value.clientToken === "string" ? value.clientToken.trim() : "";
  const accessToken = typeof value.accessToken === "string" ? value.accessToken.trim() : "";
  const client = typeof value.client === "string" ? value.client.trim() : "";
  if (!clientToken || clientToken.length > 160 || !accessToken || accessToken.length > 160 ||
      !client || client.length > 100 || /[\x00-\x1f\x7f]/.test(client)) {
    throw new MewsConnectorError("INVALID_CREDENTIALS", "Mews demo credentials are incomplete or invalid.", 400);
  }
  return { clientToken, accessToken, client };
}

function createMewsDemoAdapter(options = {}) {
  const request = options.fetch || globalThis.fetch;
  const baseUrl = options.baseUrl || DEFAULT_BASE_URL;
  const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : 10000;

  if (typeof request !== "function" || baseUrl !== DEFAULT_BASE_URL ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
    throw new MewsConnectorError("INVALID_ADAPTER_CONFIG", "Mews demo adapter configuration is invalid.", 400);
  }

  async function postConnector(path, credentials, extra = {}) {
    const normalized = normalizeCredentials(credentials);
    let response;
    try {
      response = await request(baseUrl + path, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          ClientToken: normalized.clientToken,
          AccessToken: normalized.accessToken,
          Client: normalized.client,
          ...extra,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new MewsConnectorError("MEWS_UNREACHABLE", "Could not reach the Mews demo service. Try again later.", 502);
    }

    if (!response || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
      const status = response && Number.isInteger(response.status) ? response.status : 502;
      const code = status === 429 ? "MEWS_RATE_LIMITED" : "MEWS_REQUEST_FAILED";
      throw new MewsConnectorError(code, status === 429
        ? "Mews demo rate limit reached. Wait before retrying."
        : "Mews demo rejected the request.", status === 429 ? 429 : 502);
    }
    try {
      return await response.json();
    } catch {
      throw new MewsConnectorError("MEWS_INVALID_RESPONSE", "Mews demo returned an unreadable response.", 502);
    }
  }

  async function getConfiguration(credentials) {
    const payload = await postConnector(CONFIGURATION_PATH, credentials);
    const enterprise = payload && payload.Enterprise;
    if (!enterprise || typeof enterprise.Id !== "string" || !enterprise.Id ||
        typeof enterprise.Name !== "string" || !enterprise.Name) {
      throw new MewsConnectorError("MEWS_INVALID_RESPONSE", "Mews demo returned incomplete property configuration.", 502);
    }
    return { enterpriseId: enterprise.Id, enterpriseName: enterprise.Name };
  }

  async function getServiceCatalog(context = {}) {
    const credentials = context && typeof context === "object" && !Array.isArray(context)
      ? context.credentials
      : null;
    if (!credentials) {
      throw new MewsConnectorError("INVALID_CREDENTIALS", "Mews demo credentials are required.", 400);
    }
    const property = await getConfiguration(credentials);
    const payload = await postConnector("/api/connector/v1/services/getAll", credentials, {
      EnterpriseIds: [property.enterpriseId],
      Limitation: { Count: 100 },
    });
    if (!payload || !Array.isArray(payload.Services) || payload.Services.length > 100) {
      throw new MewsConnectorError("MEWS_INVALID_RESPONSE", "Mews demo returned an invalid service catalogue.", 502);
    }
    const services = payload.Services.map(service => {
      if (!service || typeof service.Id !== "string" || !service.Id ||
          service.EnterpriseId !== property.enterpriseId || typeof service.IsActive !== "boolean" ||
          !service.Data || !["Bookable", "Additional"].includes(service.Data.Discriminator)) {
        throw new MewsConnectorError("MEWS_INVALID_RESPONSE", "Mews demo returned incomplete service details.", 502);
      }
      return {
        id: service.Id,
        enterpriseId: service.EnterpriseId,
        active: service.IsActive,
        type: service.Data.Discriminator,
        names: Array.isArray(service.Names) ? service.Names : [],
      };
    });
    return {
      property,
      services,
      nextCursor: typeof payload.Cursor === "string" && payload.Cursor ? payload.Cursor : null,
    };
  }

  return Object.freeze({
    id: "mews-demo",
    name: "Mews Connector API (demo)",
    mode: "sandbox",
    capabilities: { availability: false, booking: false, bookingLookup: false, webhooks: false },
    async validateCredentials(credentials) {
      const normalized = normalizeCredentials(credentials);
      await getConfiguration(normalized);
      return {
        credentials: normalized,
        scopes: ["configuration:read"],
      };
    },
    getServiceCatalog,
    async testConnection(context = {}) {
      const property = await getConfiguration(context.credentials);
      return { ok: true, mode: "sandbox", property };
    },
  });
}

module.exports = { MewsConnectorError, normalizeCredentials, createMewsDemoAdapter };
