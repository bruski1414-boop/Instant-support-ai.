"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PAYMENT_PROVIDER_ADAPTERS,
  listPaymentProviderCapabilities,
  hasPaymentProviderAdapter
} = require("../payment-provider-registry");

test("no payment provider is advertised until its real adapter is registered", () => {
  assert.deepEqual(PAYMENT_PROVIDER_ADAPTERS, {});
  assert.deepEqual(listPaymentProviderCapabilities(), []);
  assert.equal(hasPaymentProviderAdapter("stripe"), false);
});

test("only callable adapters with valid provider identifiers are listed", () => {
  const adapters = {
    testpay: () => ({ signatureVerified: true }),
    "Bad Provider": () => true,
    missing: null
  };
  assert.deepEqual(listPaymentProviderCapabilities(adapters), [
    { provider: "testpay", webhookVerification: true }
  ]);
  assert.equal(hasPaymentProviderAdapter("testpay", adapters), true);
  assert.equal(hasPaymentProviderAdapter("missing", adapters), false);
  assert.equal(hasPaymentProviderAdapter("Bad Provider", adapters), false);
});

test("provider capability checks do not accept inherited object properties", () => {
  const adapters = Object.create({ stripe: () => true });
  assert.equal(hasPaymentProviderAdapter("stripe", adapters), false);
});

test("admin payment connection route rejects unregistered providers before secret persistence", () => {
  const server = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "server.js"), "utf8");
  const routeStart = server.indexOf('app.put("/api/admin/payment-connections/:provider"');
  assert.notEqual(routeStart, -1, "payment connection route exists");
  const routeEnd = server.indexOf('app.delete("/api/admin/payment-connections/:provider"', routeStart);
  assert.ok(routeEnd > routeStart, "payment connection route has a clear boundary");
  const route = server.slice(routeStart, routeEnd);
  const unsupportedCheck = route.indexOf('if(!hasPaymentProviderAdapter(provider))');
  const secretSave = route.indexOf("savePaymentWebhookSecret(");
  assert.ok(unsupportedCheck >= 0, "unregistered provider is rejected");
  assert.ok(secretSave > unsupportedCheck, "provider rejection happens before any secret persistence");
  assert.match(route, /PAYMENT_PROVIDER_NOT_SUPPORTED/);
});

test("payment capabilities never advertise live checkout while the provider registry is empty", () => {
  const server = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /liveCheckoutAvailable:false/);
  assert.match(server, /livePaymentWebhookAvailable:listPaymentProviderCapabilities\(\)\.length>0/);
  assert.deepEqual(listPaymentProviderCapabilities(), []);
});
