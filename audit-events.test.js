"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAuditWriter } = require("./audit-events");

test("audit writer stores only trusted actor tenant scope and parameterized event fields", async () => {
  const calls = [];
  const audit = createAuditWriter({ query: async (...args) => calls.push(args) });
  await audit(
    { organization_id: "tenant-a", user_id: "user-a" },
    "workspace.settings_updated",
    "organization_settings",
    "tenant-a"
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /INSERT INTO audit_logs/);
  assert.deepEqual(calls[0][1], [
    "tenant-a", "user-a", "workspace.settings_updated",
    "organization_settings", "tenant-a"
  ]);
});

test("audit writer rejects missing or malformed trusted actor context", async () => {
  const audit = createAuditWriter({ query: async () => {} });
  await assert.rejects(audit(null, "workspace.updated"), /trusted authenticated actor/);
  await assert.rejects(audit({ organization_id: "tenant-a" }, "workspace.updated"), /trusted authenticated actor/);
});

test("audit writer rejects malformed action and target values", async () => {
  const audit = createAuditWriter({ query: async () => {} });
  const actor = { organization_id: "tenant-a", user_id: "user-a" };
  await assert.rejects(audit(actor, "Bad Action"), /Invalid audit action/);
  await assert.rejects(audit(actor, "workspace.updated", "bad target"), /Invalid audit target type/);
  await assert.rejects(audit(actor, "workspace.updated", "settings", "bad\nvalue"), /short, single-line string/);
  await assert.rejects(audit(actor, "workspace.updated", "settings", "x".repeat(129)), /short, single-line string/);
});

test("audit writer propagates database failures rather than silently losing audit events", async () => {
  const audit = createAuditWriter({ query: async () => { throw new Error("database unavailable"); } });
  await assert.rejects(
    audit({ organization_id: "tenant-a", user_id: "user-a" }, "workspace.updated"),
    /database unavailable/
  );
});

test("audit writer requires a query-capable database client", () => {
  assert.throws(() => createAuditWriter(null), /database query client/);
});
