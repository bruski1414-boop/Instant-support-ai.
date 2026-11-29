"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MewsConnectorError,
  normalizeCredentials,
  createMewsDemoAdapter,
} = require("../mews-connector-adapter");
const { createPmsRegistry } = require("../pms-integration");

const credentials = {
  clientToken: "demo-client-token",
  accessToken: "demo-access-token",
  client: "Veyra AI Demo",
};

function okResponse(enterprise = { Id: "demo-property-1", Name: "Mews Demo Hotel" }) {
  return {
    status: 200,
    async json() { return { Enterprise: enterprise }; },
  };
}

test("Mews demo credentials are normalized and validated", () => {
  assert.deepEqual(normalizeCredentials(credentials), credentials);
  assert.throws(() => normalizeCredentials({ ...credentials, client: "" }), error => error.code === "INVALID_CREDENTIALS");
  assert.throws(() => normalizeCredentials({ ...credentials, client: "Bad\nClient" }), MewsConnectorError);
});

test("Mews demo adapter calls only the documented demo configuration endpoint", async () => {
  let call;
  const adapter = createMewsDemoAdapter({
    fetch: async (url, init) => {
      call = { url, init };
      return okResponse();
    },
  });
  const registry = createPmsRegistry([adapter]);
  const validated = await registry.validateCredentials("mews-demo", credentials);
  assert.deepEqual(validated.scopes, ["configuration:read"]);
  const result = await registry.testConnection("mews-demo", { credentials: validated.credentials });

  assert.equal(call.url, "https://api.mews-demo.com/api/connector/v1/configuration/get");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(call.init.body), {
    ClientToken: credentials.clientToken,
    AccessToken: credentials.accessToken,
    Client: credentials.client,
  });
  assert.deepEqual(result, {
    provider: "mews-demo",
    providerName: "Mews Connector API (demo)",
    mode: "sandbox",
    ok: true,
    productionReady: false,
  });
  assert.deepEqual(registry.list()[0].capabilities, {
    availability: false,
    booking: false,
    bookingLookup: false,
    bookingLookupByIdempotencyKey: false,
    webhooks: false,
  });
});

test("Mews demo adapter fails closed for invalid credentials and provider errors", async () => {
  const invalid = createMewsDemoAdapter({ fetch: async () => okResponse({ Id: "", Name: "" }) });
  await assert.rejects(() => invalid.validateCredentials(credentials), error => error.code === "MEWS_INVALID_RESPONSE");

  const rateLimited = createMewsDemoAdapter({ fetch: async () => ({ status: 429 }) });
  await assert.rejects(() => rateLimited.validateCredentials(credentials), error => error.code === "MEWS_RATE_LIMITED");

  const unreachable = createMewsDemoAdapter({ fetch: async () => { throw new Error("secret details must not leak"); } });
  await assert.rejects(() => unreachable.validateCredentials(credentials), error => {
    assert.equal(error.code, "MEWS_UNREACHABLE");
    assert.equal(error.message.includes("secret details"), false);
    return true;
  });
});

test("Mews demo adapter cannot be configured to call an arbitrary host", () => {
  assert.throws(() => createMewsDemoAdapter({
    fetch: async () => okResponse(),
    baseUrl: "https://attacker.example",
  }), error => error.code === "INVALID_ADAPTER_CONFIG");
});
