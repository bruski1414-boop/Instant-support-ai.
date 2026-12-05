"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPublicBookingIntentHandler } = require("../public-booking-endpoint");

class IntegrationError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
function response() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}
const deps = {
  db: { async query(sql, params) {
    assert.match(sql, /WHERE slug=\$1/);
    assert.deepEqual(params, ["hotel-one"]);
    return { rowCount: 1, rows: [{ id: "tenant-uuid", status: "active" }] };
  } },
  pmsRegistry: {}, pmsCredentialVault: {},
  IntegrationError,
};

test("public booking resolves tenant from slug and returns only safe booking summary", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  let received;
  const handler = createPublicBookingIntentHandler({
    ...deps,
    createIntent: async args => {
      received = args;
      return { id: "intent-1", state: "awaiting_payment", currency: "THB",
        totalAmountMinor: 10001, depositAmountMinor: 5001, guestAccessToken: "A".repeat(43),
        balanceAmountMinor: 5000, duplicate: false,
        guest: { name: "Private Guest", phone: "+447700900123" } };
    },
  });
  const res = response();
  await handler({ params: { slug: "hotel-one", provider: "pmsdemo" },
    body: { guestConfirmed: true, privacyAccepted: true, guest: { name: "Private Guest" }, totalAmountMinor: 1 } }, res, error => { throw error; });
  assert.equal(received.organizationId, "tenant-uuid");
  assert.equal(received.provider, "pmsdemo");
  assert.equal(received.input.totalAmountMinor, 1);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, { bookingIntentId: "intent-1", state: "awaiting_payment",
    currency: "THB", totalAmountMinor: 10001, depositAmountMinor: 5001,
    balanceAmountMinor: 5000, depositPercent: 50, duplicate: false, guestAccessToken: "A".repeat(43) });
  assert.equal(JSON.stringify(res.body).includes("Private Guest"), false);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public booking is disabled until guest-data approval is enabled", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  delete process.env.GUEST_DATA_STORAGE_ENABLED;
  let called = false;
  const handler = createPublicBookingIntentHandler({ ...deps, createIntent: async () => { called = true; } });
  const res = response();
  await handler({ params: { slug: "hotel-one", provider: "pmsdemo" }, body: { privacyAccepted: true } }, res, error => { throw error; });
  assert.equal(res.statusCode, 503);
  assert.equal(called, false);
  if (previous !== undefined) process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public booking hides missing and suspended hotel workspaces", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const handler = createPublicBookingIntentHandler({
    ...deps,
    db: { async query() { return { rowCount: 1, rows: [{ id: "tenant-uuid", status: "suspended" }] }; } },
    createIntent: async () => { throw new Error("must not run"); },
  });
  const res = response();
  await handler({ params: { slug: "hotel-one", provider: "pmsdemo" }, body: { privacyAccepted: true } }, res, error => { throw error; });
  assert.equal(res.statusCode, 404);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public booking returns safe integration errors and forwards unexpected errors", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const known = createPublicBookingIntentHandler({
    ...deps, createIntent: async () => { throw new IntegrationError("ROOM_NOT_AVAILABLE", "Room unavailable.", 409); },
  });
  const res = response();
  await known({ params: { slug: "hotel-one", provider: "pmsdemo" }, body: { privacyAccepted: true } }, res, error => { throw error; });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, { code: "ROOM_NOT_AVAILABLE", error: "Room unavailable." });

  const unexpected = new Error("database details");
  const unknown = createPublicBookingIntentHandler({ ...deps, createIntent: async () => { throw unexpected; } });
  let forwarded;
  await unknown({ params: { slug: "hotel-one", provider: "pmsdemo" }, body: { privacyAccepted: true } }, response(), error => { forwarded = error; });
  assert.equal(forwarded, unexpected);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public booking rejects malformed slugs without querying tenant data", async () => {
  let queried = false;
  const handler = createPublicBookingIntentHandler({
    ...deps, db: { async query() { queried = true; return { rowCount: 0, rows: [] }; } },
    createIntent: async () => { throw new Error("must not run"); },
  });
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const res = response();
  await handler({ params: { slug: "../other", provider: "pmsdemo" }, body: { privacyAccepted: true } }, res, error => { throw error; });
  assert.equal(res.statusCode, 404);
  assert.equal(queried, false);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public booking requires explicit guest acknowledgement of the data notice", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  let called = false;
  const handler = createPublicBookingIntentHandler({ ...deps, createIntent: async () => { called = true; } });
  const res = response();
  await handler({ params: { slug: "hotel-one", provider: "pmsdemo" },
    body: { guestConfirmed: true } }, res, error => { throw error; });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "GUEST_PRIVACY_CONFIRMATION_REQUIRED");
  assert.equal(called, false);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});
