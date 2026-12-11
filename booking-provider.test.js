"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  REQUIRED_PROVIDER_METHODS,
  inspectBookingProvider,
  requireBookingProvider,
} = require("./booking-provider");

function fakeProvider(overrides = {}) {
  const provider = { provider: "synthetic-pms" };
  for (const method of REQUIRED_PROVIDER_METHODS) provider[method] = async () => ({ ok: true });
  return { ...provider, ...overrides };
}

test("a provider is ready only when every inventory-safe operation is implemented", () => {
  const result = inspectBookingProvider(fakeProvider());
  assert.deepEqual(result, { ready: true, provider: "synthetic-pms", missingMethods: [] });
});

test("a missing hold method blocks booking rather than falling back to a local-only hold", () => {
  const provider = fakeProvider({ createHold: undefined });
  const result = inspectBookingProvider(provider);
  assert.equal(result.ready, false);
  assert.ok(result.missingMethods.includes("createHold"));
  assert.throws(() => requireBookingProvider(provider), (error) => {
    assert.equal(error.code, "BOOKING_PROVIDER_CAPABILITIES_MISSING");
    assert.ok(error.missingMethods.includes("createHold"));
    return true;
  });
});

test("missing provider identity and invalid adapter shapes fail closed", () => {
  assert.equal(inspectBookingProvider(null).ready, false);
  const provider = fakeProvider({ provider: "  " });
  assert.ok(inspectBookingProvider(provider).missingMethods.includes("provider"));
});

test("a valid provider adapter is returned unchanged", () => {
  const provider = fakeProvider();
  assert.equal(requireBookingProvider(provider), provider);
});

test("a provider without authoritative lookup by idempotency key is not reservation-ready", () => {
  const provider = fakeProvider({ getReservationByIdempotencyKey: undefined });
  const result = inspectBookingProvider(provider);
  assert.equal(result.ready, false);
  assert.ok(result.missingMethods.includes("getReservationByIdempotencyKey"));
});
