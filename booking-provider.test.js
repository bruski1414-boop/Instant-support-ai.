"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  REQUIRED_PROVIDER_METHODS,
  inspectBookingProvider,
  requireBookingProvider,
  invokeBookingProvider,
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

test("provider invocation returns data only after validating a successful authoritative result", async () => {
  const provider = fakeProvider({
    createHold: async () => ({
      status: "held",
      providerHoldRef: "hold-123",
      providerHoldStatus: "held",
      holdExpiresAt: "2026-12-12T12:00:00.000Z",
      apiKey: "must-not-escape",
    }),
  });
  const result = await invokeBookingProvider(provider, "createHold", [], { now: new Date("2026-12-11T12:00:00.000Z") });
  assert.equal(result.ok, true);
  assert.equal(result.status, "held");
  assert.equal(result.result.providerHoldRef, "hold-123");
  assert.equal(JSON.stringify(result).includes("must-not-escape"), false);
});

test("ambiguous provider write errors are returned as unknown without retrying", async () => {
  let calls = 0;
  const provider = fakeProvider({
    confirmReservation: async () => {
      calls += 1;
      throw new Error("sensitive vendor response");
    },
  });
  const result = await invokeBookingProvider(provider, "confirmReservation", []);
  assert.deepEqual(result, { ok: true, status: "unknown", actionable: false, reasonCode: "provider_call_outcome_unknown" });
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(result).includes("sensitive vendor response"), false);
});

test("malformed provider success is downgraded to staff review and raw data is not exposed", async () => {
  const provider = fakeProvider({
    confirmReservation: async () => ({ status: "confirmed", providerReservationRef: "res-1", providerStatus: "pending", guestDetailsPersisted: true, secret: "do-not-return" }),
  });
  const result = await invokeBookingProvider(provider, "confirmReservation", [], { now: new Date("2026-12-11T12:00:00.000Z") });
  assert.equal(result.ok, false);
  assert.equal(result.status, "needs_staff");
  assert.equal(JSON.stringify(result).includes("do-not-return"), false);
});

test("unsupported provider methods are never invoked", async () => {
  let calls = 0;
  const provider = fakeProvider({ inventedMethod: async () => { calls += 1; } });
  const result = await invokeBookingProvider(provider, "inventedMethod");
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
});


test("authoritative final absence is exposed only through idempotency lookup", async () => {
  const provider = fakeProvider({
    getReservationByIdempotencyKey: async () => ({
      status: "not_found",
      authoritative: true,
      absenceFinal: true,
      tenantId: "tenant-0001",
      bookingOperationId: "booking-0001",
      idempotencyKey: "veyra-create-00000001",
      requestFingerprint: "fingerprint-0001",
      vendorTrace: "must-not-escape",
    }),
  });
  const result = await invokeBookingProvider(provider, "getReservationByIdempotencyKey", [], {
    now: new Date("2026-12-11T12:00:00.000Z"),
  });
  assert.equal(result.status, "not_found");
  assert.equal(result.actionable, true);
  assert.equal(result.result.authoritative, true);
  assert.equal(result.result.absenceFinal, true);
  assert.equal(JSON.stringify(result).includes("must-not-escape"), false);
});

test("non-final provider absence cannot be used as a safe retry signal", async () => {
  const provider = fakeProvider({
    getReservationByIdempotencyKey: async () => ({
      status: "not_found", authoritative: true, absenceFinal: false,
      tenantId: "tenant-0001",
      bookingOperationId: "booking-0001",
      idempotencyKey: "veyra-create-00000001",
      requestFingerprint: "fingerprint-0001",
    }),
  });
  const result = await invokeBookingProvider(provider, "getReservationByIdempotencyKey", [], {
    now: new Date("2026-12-11T12:00:00.000Z"),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "needs_staff");
  assert.equal(result.code, "provider_absence_not_authoritative");
});
