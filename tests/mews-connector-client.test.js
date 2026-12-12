"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { MewsConnectorError, createMewsConnectorClient, validateCredentials } = require("../mews-connector-client");

const validCredentials = { accessToken: "hotel-access-token-123456" };

function jsonResponse(data, status = 200, headers = {}) {
  const body = JSON.stringify(data);
  return new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
}

test("Mews Connector client posts documented authentication fields and hotel payload", async () => {
  let call;
  const client = createMewsConnectorClient({
    baseUrl: "https://api.mews-demo.example",
    clientToken: "application-token-123456",
    clientName: "Veyra AI/0.1",
    fetchImpl: async (url, options) => {
      call = { url, options, body: JSON.parse(options.body) };
      return jsonResponse({ Services: [] });
    },
  });
  const result = await client.request("services", "getAll", validCredentials, { Limitation: { Count: 10 } });
  assert.deepEqual(result, { Services: [] });
  assert.equal(call.url, "https://api.mews-demo.example/api/connector/v1/services/getAll");
  assert.equal(call.options.method, "POST");
  assert.equal(call.options.redirect, "error");
  assert.equal(call.options.headers["content-type"], "application/json");
  assert.deepEqual(call.body, {
    Limitation: { Count: 10 },
    ClientToken: "application-token-123456",
    AccessToken: validCredentials.accessToken,
    Client: "Veyra AI/0.1",
  });
  assert.equal(JSON.stringify(call.body).includes(validCredentials.accessToken), true);
});

test("hotel credentials are validated without returning arbitrary fields", () => {
  assert.deepEqual(validateCredentials({
    ...validCredentials,
    enterpriseId: "enterprise-1",
    clientToken: "must-not-be-used-from-hotel-record",
  }), { accessToken: validCredentials.accessToken });
  for (const value of [null, [], {}, { ...validCredentials, accessToken: "short" }]) {
    assert.throws(() => validateCredentials(value), error =>
      error instanceof MewsConnectorError && error.code === "INVALID_CREDENTIALS");
  }
});

test("client rejects insecure or malformed base URLs and invalid configuration", () => {
  for (const baseUrl of [
    "http://api.mews.example",
    "https://user:password@api.mews.example",
    "https://api.mews.example/path",
    "https://api.mews.example/?token=secret",
  ]) {
    assert.throws(() => createMewsConnectorClient({
      baseUrl, clientToken: "application-token-123456", clientName: "Veyra",
    }), error => error.code === "INVALID_CONFIGURATION");
  }
});

test("operation names and payload cannot override authentication fields", async () => {
  const client = createMewsConnectorClient({
    baseUrl: "https://api.mews-demo.example",
    clientToken: "application-token-123456",
    clientName: "Veyra",
    fetchImpl: async () => { throw new Error("must not be called"); },
  });
  await assert.rejects(() => client.request("../services", "getAll", validCredentials),
    error => error.code === "INVALID_REQUEST");
  await assert.rejects(() => client.request("services", "getAll", validCredentials, {
    AccessToken: "attacker-controlled",
  }), error => error.code === "INVALID_REQUEST");
});

test("provider error bodies and credentials are never copied into thrown errors", async () => {
  const secretText = "private-provider-detail-and-secret";
  const client = createMewsConnectorClient({
    baseUrl: "https://api.mews-demo.example",
    clientToken: "application-token-123456",
    clientName: "Veyra",
    fetchImpl: async () => jsonResponse({ Message: secretText }, 401),
  });
  await assert.rejects(() => client.request("services", "getAll", validCredentials), error => {
    assert.equal(error.code, "PROVIDER_REQUEST_FAILED");
    assert.equal(error.message.includes(secretText), false);
    assert.equal(error.message.includes(validCredentials.accessToken), false);
    return true;
  });
});

test("rate limits are returned as a retryable provider status without leaking response content", async () => {
  const client = createMewsConnectorClient({
    baseUrl: "https://api.mews-demo.example",
    clientToken: "application-token-123456",
    clientName: "Veyra",
    fetchImpl: async () => jsonResponse({ Message: "slow down" }, 429),
  });
  await assert.rejects(() => client.request("services", "getAll", validCredentials), error =>
    error.code === "PROVIDER_RATE_LIMITED" && error.status === 429);
});

test("oversized provider responses are rejected", async () => {
  const client = createMewsConnectorClient({
    baseUrl: "https://api.mews-demo.example",
    clientToken: "application-token-123456",
    clientName: "Veyra",
    maxResponseBytes: 1024,
    fetchImpl: async () => jsonResponse({ payload: "x".repeat(2000) }),
  });
  await assert.rejects(() => client.request("services", "getAll", validCredentials), error =>
    error.code === "RESPONSE_TOO_LARGE");
});

test("network failures are sanitized and provider redirects are not followed", async () => {
  const client = createMewsConnectorClient({
    baseUrl: "https://api.mews-demo.example",
    clientToken: "application-token-123456",
    clientName: "Veyra",
    fetchImpl: async (_url, options) => {
      assert.equal(options.redirect, "error");
      throw new Error("sensitive network details");
    },
  });
  await assert.rejects(() => client.request("services", "getAll", validCredentials), error =>
    error.code === "PROVIDER_UNAVAILABLE" && !error.message.includes("sensitive"));
});

test("Mews Connector request timeout aborts the request and returns a sanitized timeout error", async () => {
  const client = createMewsConnectorClient({
    baseUrl: "https://api.mews-demo.example",
    clientToken: "application-token-123456",
    clientName: "Veyra",
    timeoutMs: 1000,
    fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        const error = new Error("internal timeout detail");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }),
  });
  await assert.rejects(() => client.request("services", "getAll", validCredentials), error =>
    error.code === "PROVIDER_TIMEOUT" && error.status === 504 &&
    !error.message.includes("internal timeout detail"));
});
