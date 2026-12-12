"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPublicBookingAvailabilityHandler } = require("../public-booking-availability-endpoint");

class IntegrationError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function response() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

function dependencies(overrides = {}) {
  const calls = [];
  const db = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM organizations/.test(sql)) {
        return { rowCount: 1, rows: [{ id: "tenant-1", status: "active" }] };
      }
      if (/FROM pms_connections/.test(sql)) {
        return { rowCount: 1, rows: [{
          mode: "production", status: "connected", encrypted_credentials: "encrypted",
        }] };
      }
      throw new Error("Unexpected query");
    },
  };
  return {
    calls,
    db,
    pmsCredentialVault: { decrypt(value) {
      assert.equal(value, "encrypted");
      return { accessToken: "synthetic-only" };
    } },
    pmsRegistry: { async getAvailability(provider, dates, context) {
      assert.equal(provider, "mews");
      assert.deepEqual(dates, { checkIn: "2030-04-10", checkOut: "2030-04-12" });
      assert.equal(context.organizationId, "tenant-1");
      assert.deepEqual(context.credentials, { accessToken: "synthetic-only" });
      return [
        { roomTypeId: "deluxe", roomTypeName: "Deluxe Room", currency: "EUR",
          totalAmountMinor: 42000, availableUnits: 3 },
        { roomTypeId: "standard", roomTypeName: "Standard Room", currency: "EUR",
          totalAmountMinor: 30000, availableUnits: 1 },
      ];
    } },
    IntegrationError,
    ...overrides,
  };
}

function request(query = {}) {
  return {
    params: { slug: "hotel-one", provider: "mews" },
    query: { checkIn: "2030-04-10", checkOut: "2030-04-12", ...query },
  };
}

test("public availability returns only live, normalized room options for the resolved hotel", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const deps = dependencies();
  const handler = createPublicBookingAvailabilityHandler(deps);
  const res = response();

  await handler(request({ roomCount: "2" }), res, error => { throw error; });

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.headers.Pragma, "no-cache");
  assert.deepEqual(res.body, {
    checkIn: "2030-04-10",
    checkOut: "2030-04-12",
    roomCount: 2,
    rooms: [{
      roomTypeId: "deluxe",
      roomTypeName: "Deluxe Room",
      currency: "EUR",
      totalAmountMinor: 42000,
      availableUnits: 3,
    }],
  });
  assert.deepEqual(deps.calls.map(call => call.params), [["hotel-one"], ["tenant-1", "mews"]]);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public availability stays disabled until hotel guest-data approval is enabled", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  delete process.env.GUEST_DATA_STORAGE_ENABLED;
  let queried = false;
  const deps = dependencies({ db: { async query() { queried = true; throw new Error("must not query"); } } });
  const handler = createPublicBookingAvailabilityHandler(deps);
  const res = response();

  await handler(request(), res, error => { throw error; });

  assert.equal(res.statusCode, 503);
  assert.equal(queried, false);
  if (previous !== undefined) process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public availability hides missing or inactive hotels", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const deps = dependencies({ db: { async query() {
    return { rowCount: 1, rows: [{ id: "tenant-1", status: "suspended" }] };
  } } });
  const handler = createPublicBookingAvailabilityHandler(deps);
  const res = response();

  await handler(request(), res, error => { throw error; });

  assert.equal(res.statusCode, 404);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public availability fails closed when the hotel has no connected production PMS", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const deps = dependencies({ db: { async query(sql) {
    if (/FROM organizations/.test(sql)) return { rowCount: 1, rows: [{ id: "tenant-1", status: "active" }] };
    return { rowCount: 0, rows: [] };
  } } });
  const handler = createPublicBookingAvailabilityHandler(deps);
  const res = response();

  await handler(request(), res, error => { throw error; });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "PMS_CONNECTION_NOT_READY");
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public availability rejects invalid dates and room counts before querying the hotel", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  let queried = false;
  const deps = dependencies({ db: { async query() { queried = true; return { rowCount: 0, rows: [] }; } } });
  const handler = createPublicBookingAvailabilityHandler(deps);
  const invalidDates = response();
  await handler(request({ checkIn: "2030-02-30" }), invalidDates, error => { throw error; });
  assert.equal(invalidDates.statusCode, 400);

  const invalidCount = response();
  await handler(request({ roomCount: "21" }), invalidCount, error => { throw error; });
  assert.equal(invalidCount.statusCode, 400);
  assert.equal(queried, false);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});

test("public availability forwards unexpected errors to the server error handler", async () => {
  const previous = process.env.GUEST_DATA_STORAGE_ENABLED;
  process.env.GUEST_DATA_STORAGE_ENABLED = "true";
  const expected = new Error("database failure");
  const deps = dependencies({ db: { async query() { throw expected; } } });
  const handler = createPublicBookingAvailabilityHandler(deps);
  let forwarded;
  await handler(request(), response(), error => { forwarded = error; });
  assert.equal(forwarded, expected);
  if (previous === undefined) delete process.env.GUEST_DATA_STORAGE_ENABLED;
  else process.env.GUEST_DATA_STORAGE_ENABLED = previous;
});
