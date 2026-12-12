"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { validateProviderOutcome } = require("./booking-provider-result");

const NOW = new Date("2026-12-11T12:00:00.000Z");
const FUTURE = "2026-12-11T13:00:00.000Z";
const OFFER = { offerReference: "offer-1", roomTypeReference: "room-1", totalAmountMinor: 250000, currency: "EUR", expiresAt: FUTURE };
const HOLD = { status: "held", providerHoldRef: "hold-1", providerHoldStatus: "held", holdExpiresAt: FUTURE };
const IDENTITY = {
  tenantId: "tenant-0001",
  bookingOperationId: "booking-0001",
  idempotencyKey: "veyra-create-00000001",
  requestFingerprint: "fingerprint-0001",
};
const RESERVATION = { status: "confirmed", providerReservationRef: "res-1", providerStatus: "confirmed", guestDetailsPersisted: true, ...IDENTITY };

test("availability is actionable only with at least one complete, unexpired provider offer", () => {
  assert.deepEqual(validateProviderOutcome("searchAvailability", { status: "available", offers: [OFFER] }, { now: NOW }), { ok: true, status: "available", actionable: true });
  assert.equal(validateProviderOutcome("searchAvailability", { status: "available", offers: [] }, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("searchAvailability", { status: "unavailable" }, { now: NOW }).status, "unavailable");
  assert.equal(validateProviderOutcome("searchAvailability", { status: "available", offers: [{ ...OFFER, expiresAt: "2026-12-11T11:00:00.000Z" }] }, { now: NOW }).ok, false);
});

test("offer lookup requires provider references, exact money and future expiry", () => {
  assert.equal(validateProviderOutcome("getOffer", { status: "available", ...OFFER }, { now: NOW }).actionable, true);
  assert.equal(validateProviderOutcome("getOffer", { status: "available", ...OFFER, totalAmountMinor: 0 }, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("getOffer", { status: "available", ...OFFER, currency: "eur" }, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("getOffer", { status: "available", ...OFFER, expiresAt: "2026-02-30T13:00:00.000Z" }, { now: NOW }).ok, false);
});

test("a hold is accepted only with authoritative provider reference and future expiry", () => {
  assert.equal(validateProviderOutcome("createHold", HOLD, { now: NOW }).status, "held");
  for (const bad of [
    { ...HOLD, providerHoldStatus: "pending" },
    { ...HOLD, providerHoldRef: "" },
    { ...HOLD, holdExpiresAt: "invalid" },
    { ...HOLD, holdExpiresAt: "2026-12-11T11:59:00.000Z" },
  ]) assert.equal(validateProviderOutcome("createHold", bad, { now: NOW }).ok, false);
});

test("reservation confirmation requires authoritative status, reference and persisted guest details", () => {
  assert.equal(validateProviderOutcome("confirmReservation", RESERVATION, { now: NOW }).status, "confirmed");
  assert.equal(validateProviderOutcome("getReservation", { ...RESERVATION, guestDetailsPersisted: false }, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("getReservationByIdempotencyKey", { ...RESERVATION, providerStatus: "pending" }, { now: NOW }).ok, false);
});

test("pending, unknown, rejected and staff-required results are never promoted", () => {
  for (const status of ["pending", "unknown", "rejected", "needs_staff"]) {
    const result = validateProviderOutcome("confirmReservation", { status }, { now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.actionable, false);
    assert.equal(result.status, status);
  }
});

test("invalid shapes, unsupported methods and invalid clocks fail closed", () => {
  assert.equal(validateProviderOutcome("createHold", null, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("madeUpMethod", { status: "confirmed" }, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("createHold", HOLD, { now: "not-a-date" }).ok, false);
});

test("release is acknowledged only by an explicit terminal provider outcome", () => {
  assert.equal(validateProviderOutcome("releaseHold", { status: "released", providerHoldRef: "hold-1" }, { now: NOW }).status, "released");
  assert.equal(validateProviderOutcome("releaseHold", { status: "unknown" }, { now: NOW }).actionable, false);
  assert.equal(validateProviderOutcome("releaseHold", { status: "held" }, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("releaseHold", { status: "released", providerHoldRef: "" }, { now: NOW }).ok, false);
});


test("idempotency lookup accepts only an explicitly authoritative final absence", () => {
  const absent = { status: "not_found", authoritative: true, absenceFinal: true, ...IDENTITY };
  assert.deepEqual(validateProviderOutcome("getReservationByIdempotencyKey", absent, { now: NOW }),
    { ok: true, status: "not_found", actionable: true });
  assert.equal(validateProviderOutcome("getReservation", absent, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("getReservationByIdempotencyKey", {
    ...absent, absenceFinal: false,
  }, { now: NOW }).ok, false);
  assert.equal(validateProviderOutcome("getReservationByIdempotencyKey", {
    status: "not_found", authoritative: true, ...IDENTITY,
  }, { now: NOW }).ok, false);
});


test("idempotency lookup requires a complete identity scope for both found and absent results", () => {
  const identity = {
    tenantId: "tenant-0001",
    bookingOperationId: "booking-0001",
    idempotencyKey: "veyra-create-00000001",
    requestFingerprint: "fingerprint-0001",
  };
  assert.equal(validateProviderOutcome("getReservationByIdempotencyKey", {
    ...RESERVATION, ...identity,
  }, { now: NOW }).actionable, true);
  assert.equal(validateProviderOutcome("getReservationByIdempotencyKey", {
    status: "not_found", authoritative: true, absenceFinal: true, ...identity,
  }, { now: NOW }).actionable, true);
  for (const key of Object.keys(identity)) {
    const incomplete = { ...identity };
    delete incomplete[key];
    assert.equal(validateProviderOutcome("getReservationByIdempotencyKey", {
      ...RESERVATION, ...incomplete,
    }, { now: NOW }).ok, false);
    assert.equal(validateProviderOutcome("getReservationByIdempotencyKey", {
      status: "not_found", authoritative: true, absenceFinal: true, ...incomplete,
    }, { now: NOW }).ok, false);
  }
});
