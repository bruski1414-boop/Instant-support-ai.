"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DEFAULT_ENABLED_MODULES,
  PLATFORM_MODULES,
  getPlatformModule,
  resolveEnabledModules,
  isModuleEnabledForOrganization,
  listOrganizationModules,
} = require("./platform-modules");

test("the unified platform defines one shared core with four specialised modules", () => {
  assert.deepEqual(PLATFORM_MODULES.map((module) => module.id), ["hospitality", "enterprise", "security", "intelligence"]);
  assert.equal(PLATFORM_MODULES[0].availability, "foundation");
  assert.ok(PLATFORM_MODULES.slice(1).every((module) => module.availability === "planned"));
});

test("legacy organisations retain the hospitality module by default", () => {
  assert.deepEqual(resolveEnabledModules({ id: "hotel-a" }), ["hospitality"]);
  assert.deepEqual(DEFAULT_ENABLED_MODULES, ["hospitality"]);
});

test("explicit tenant entitlements are resolved without granting other modules", () => {
  const tenantA = { id: "tenant-a", enabledModules: ["hospitality", "intelligence"] };
  const tenantB = { id: "tenant-b", enabledModules: ["enterprise"] };
  assert.deepEqual(resolveEnabledModules(tenantA), ["hospitality", "intelligence"]);
  assert.deepEqual(resolveEnabledModules(tenantB), ["enterprise"]);
  assert.equal(isModuleEnabledForOrganization(tenantA, "security"), false);
  assert.equal(isModuleEnabledForOrganization(tenantB, "enterprise"), true);
});

test("unknown module IDs fail closed", () => {
  assert.throws(() => resolveEnabledModules({ enabledModules: ["hospitality", "super-admin"] }), /Unknown Veyra module entitlement/);
  assert.equal(isModuleEnabledForOrganization({ enabledModules: [] }, "not-a-module"), false);
});

test("malformed tenant entitlement settings are rejected", () => {
  assert.throws(() => resolveEnabledModules(null), /organization object is required/);
  assert.throws(() => resolveEnabledModules({ enabledModules: "enterprise" }), /must be an array/);
  assert.throws(() => resolveEnabledModules({ enabledModules: [7] }), /Unknown Veyra module entitlement/);
});

test("duplicate entitlements are removed while preserving requested order", () => {
  assert.deepEqual(resolveEnabledModules({ enabledModules: ["security", "security", "hospitality"] }), ["security", "hospitality"]);
});

test("module catalogue returns fresh tenant-scoped data", () => {
  const catalogue = listOrganizationModules({ enabledModules: ["hospitality"] });
  assert.equal(catalogue.find((module) => module.id === "hospitality").enabled, true);
  assert.equal(catalogue.find((module) => module.id === "enterprise").enabled, false);
  catalogue[0].capabilities.push("mutated");
  assert.equal(getPlatformModule("hospitality").capabilities.includes("mutated"), false);
  assert.equal(getPlatformModule("unknown"), null);
});
