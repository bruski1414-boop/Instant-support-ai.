"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { MewsCatalogError, createMewsCatalogDiscovery } = require("../mews-catalog-discovery");

const credentials = { accessToken: "hotel-access-token-123456" };
const service = {
  Id: "service-1",
  IsActive: true,
  Names: { "en-GB": "Accommodation" },
  Data: { Discriminator: "Bookable", Value: { TimeUnitPeriod: "Day" } },
};

function clientFor(handler) {
  const calls = [];
  return {
    calls,
    client: {
      async request(resource, operation, auth, payload) {
        calls.push({ resource, operation, auth, payload });
        return handler(resource, operation, auth, payload);
      },
    },
  };
}

test("discovers active bookable services without exposing provider credentials", async () => {
  const fixture = clientFor((resource) => {
    assert.equal(resource, "services");
    return { Services: [service, { ...service, Id: "inactive", IsActive: false }] };
  });
  const discovery = createMewsCatalogDiscovery({ client: fixture.client });
  const result = await discovery.discover(credentials);
  assert.deepEqual(result.services, [{
    id: "service-1", isActive: true, names: { "en-GB": "Accommodation" }, timeUnitPeriod: "Day",
  }]);
  assert.equal(JSON.stringify(result).includes(credentials.accessToken), false);
  assert.equal(fixture.calls[0].payload.ServiceType, "Bookable");
  assert.deepEqual(fixture.calls[0].payload.Limitation, { Count: 100 });
});

test("discovers only active room categories, enabled rates and active age categories for selected service", async () => {
  const fixture = clientFor((resource) => {
    if (resource === "services") return { Services: [service] };
    if (resource === "resourceCategories") return { ResourceCategories: [
      { Id: "room-1", ServiceId: "service-1", IsActive: true, Type: "Villa", Names: { "en-US": "Ocean Villa" }, Capacity: 4, ExtraCapacity: 1 },
      { Id: "other-service", ServiceId: "service-2", IsActive: true, Type: "Room", Names: { "en-US": "Wrong" }, Capacity: 2 },
    ] };
    if (resource === "rates") return { Rates: [
      { Id: "rate-1", ServiceId: "service-1", IsActive: true, IsEnabled: true, IsPublic: true, IsDefault: true, Type: "Public", Names: { "en-US": "Flexible" } },
      { Id: "disabled-rate", ServiceId: "service-1", IsActive: true, IsEnabled: false },
    ] };
    if (resource === "ageCategories") return { AgeCategories: [
      { Id: "adult-1", ServiceId: "service-1", IsActive: true, Classification: "Adult", Names: { "en-GB": "Adults" } },
      { Id: "deleted-age", ServiceId: "service-1", IsActive: false, Classification: "Adult" },
    ] };
    throw new Error("Unexpected operation");
  });
  const result = await createMewsCatalogDiscovery({ client: fixture.client }).discover(credentials, { serviceId: "service-1" });
  assert.equal(result.resourceCategories.length, 1);
  assert.deepEqual(result.resourceCategories[0], {
    id: "room-1", type: "Villa", names: { "en-US": "Ocean Villa" }, capacity: 4, extraCapacity: 1,
  });
  assert.deepEqual(result.rates, [{
    id: "rate-1", names: { "en-US": "Flexible" }, isPublic: true, isDefault: true, type: "Public",
  }]);
  assert.equal(result.ageCategories[0].classification, "Adult");
  assert.equal(fixture.calls.length, 4);
  assert.ok(fixture.calls.slice(1).every(call => call.payload.ServiceIds[0] === "service-1"));
});

test("catalog discovery follows cursors and rejects repeated cursors", async () => {
  let page = 0;
  const fixture = clientFor(() => {
    page += 1;
    return page === 1
      ? { Services: [service], Cursor: "cursor-1" }
      : { Services: [{ ...service, Id: "service-2" }] };
  });
  const result = await createMewsCatalogDiscovery({ client: fixture.client }).discover(credentials);
  assert.equal(result.services.length, 2);
  assert.equal(fixture.calls[1].payload.Limitation.Cursor, "cursor-1");

  const repeated = clientFor(() => ({ Services: [], Cursor: "same-cursor" }));
  await assert.rejects(
    () => createMewsCatalogDiscovery({ client: repeated.client, maxPages: 3 }).discover(credentials),
    error => error instanceof MewsCatalogError && error.code === "INVALID_CATALOG_CURSOR",
  );
});

test("catalog discovery fails closed when pagination exceeds its configured page bound", async () => {
  const fixture = clientFor((_resource, _operation, _auth, payload) => ({
    Services: [], Cursor: payload.Limitation.Cursor ? "cursor-" + payload.Limitation.Cursor : "cursor-1",
  }));
  await assert.rejects(
    () => createMewsCatalogDiscovery({ client: fixture.client, maxPages: 2 }).discover(credentials),
    error => error.code === "CATALOG_PAGINATION_LIMIT" && error.status === 413,
  );
});

test("selected service must be an active bookable service discovered from the hotel account", async () => {
  const fixture = clientFor(() => ({ Services: [service] }));
  await assert.rejects(
    () => createMewsCatalogDiscovery({ client: fixture.client }).discover(credentials, { serviceId: "not-owned-service" }),
    error => error.code === "MEWS_BOOKABLE_SERVICE_NOT_FOUND" && error.status === 404,
  );
  assert.equal(fixture.calls.length, 1);
});

test("invalid service identifiers and malformed provider pages are rejected", async () => {
  const fixture = clientFor(() => ({ Services: "not-an-array" }));
  const discovery = createMewsCatalogDiscovery({ client: fixture.client });
  await assert.rejects(() => discovery.discover(credentials, { serviceId: "../bad" }),
    error => error.code === "INVALID_CATALOG_CONFIGURATION");
  assert.equal(fixture.calls.length, 0, "invalid service IDs must be rejected before contacting Mews");
  await assert.rejects(() => discovery.discover(credentials),
    error => error.code === "INVALID_CATALOG_RESPONSE");
  assert.equal(fixture.calls.length, 1);
});
