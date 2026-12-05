"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPaymentConnectionStatusHandler } = require("../payment-connection-status-endpoint");

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function setup(row, { adapters = new Map(), encryptionConfigured = true } = {}) {
  const calls = [];
  const db = { async query(sql, values) { calls.push({ sql, values }); return { rowCount: row ? 1 : 0, rows: row ? [row] : [] }; } };
  const handler = createPaymentConnectionStatusHandler({
    db, paymentAdapters: adapters, credentialVault: { configured: encryptionConfigured },
  });
  return { handler, calls };
}

test("reports an unconfigured payment connection without exposing secrets", async () => {
  const { handler, calls } = setup(null);
  const res = response();
  await handler({ actor: { organization_id: "hotel-a" } }, res, error => { throw error; });
  assert.equal(calls[0].values[0], "hotel-a");
  assert.deepEqual(res.body.paymentConnection, {
    configured: false, provider: null, status: "not_configured",
    adapterRegistered: false, encryptionConfigured: true,
    liveProcessingEnabled: false, updatedAt: null,
  });
});

test("reports an active connection as provider unavailable when no adapter is registered", async () => {
  const { handler } = setup({ provider: "paydemo", status: "active", updated_at: "2026-12-05T00:00:00.000Z" });
  const res = response();
  await handler({ actor: { organization_id: "hotel-a" } }, res, error => { throw error; });
  assert.equal(res.body.paymentConnection.status, "provider_unavailable");
  assert.equal(res.body.paymentConnection.liveProcessingEnabled, false);
  assert.equal("merchantAccountId" in res.body.paymentConnection, false);
  assert.equal("webhookSecret" in res.body.paymentConnection, false);
});

test("never calls a configured connection live merely because an adapter exists", async () => {
  const adapter = { providerKey: "paydemo" };
  const { handler } = setup({ provider: "paydemo", status: "active", updated_at: null }, {
    adapters: new Map([["paydemo", adapter]]), encryptionConfigured: true,
  });
  const res = response();
  await handler({ actor: { organization_id: "hotel-a" } }, res, error => { throw error; });
  assert.equal(res.body.paymentConnection.status, "configured_not_live");
  assert.equal(res.body.paymentConnection.adapterRegistered, true);
  assert.equal(res.body.paymentConnection.liveProcessingEnabled, false);
});

test("reports disabled and unavailable encryption states explicitly", async () => {
  const disabled = setup({ provider: "paydemo", status: "disabled" });
  const disabledRes = response();
  await disabled.handler({ actor: { organization_id: "hotel-a" } }, disabledRes, error => { throw error; });
  assert.equal(disabledRes.body.paymentConnection.status, "disabled");

  const noKey = setup({ provider: "paydemo", status: "active" }, {
    adapters: new Map([["paydemo", { providerKey: "paydemo" }]]), encryptionConfigured: false,
  });
  const noKeyRes = response();
  await noKey.handler({ actor: { organization_id: "hotel-a" } }, noKeyRes, error => { throw error; });
  assert.equal(noKeyRes.body.paymentConnection.status, "encryption_unavailable");
});

test("passes database errors to the server error handler", async () => {
  const handler = createPaymentConnectionStatusHandler({
    db: { async query() { throw new Error("database unavailable"); } },
    paymentAdapters: new Map(), credentialVault: { configured: false },
  });
  const res = response();
  let forwarded;
  await handler({ actor: { organization_id: "hotel-a" } }, res, error => { forwarded = error; });
  assert.equal(forwarded.message, "database unavailable");
});
