"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { disconnectStorage } = require("../storage-disconnect");

function fakeDb({ failOnAudit = false, connectionRows = 1 } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("DELETE FROM storage_connections")) return { rowCount: connectionRows, rows: [] };
      if (failOnAudit && sql.startsWith("INSERT INTO audit_logs(")) {
        throw new Error("simulated audit insert failure");
      }
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return {
    calls,
    get released() { return released; },
    db: { async connect() { return client; } },
  };
}

test("disconnect removes provider connection records and pending OAuth states atomically", async () => {
  const fake = fakeDb();
  const result = await disconnectStorage({
    db: fake.db, organizationId: "hotel-a", userId: "manager-a", provider: "microsoft",
  });
  assert.deepEqual(result, { disconnected: true });
  assert.deepEqual(fake.calls.map(call => call.sql), [
    "BEGIN",
    "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
    "DELETE FROM storage_connections WHERE organization_id=$1 AND provider=$2 RETURNING provider",
    "DELETE FROM organization_storage_connections WHERE organization_id=$1 AND provider=$2",
    "DELETE FROM storage_oauth_states WHERE organization_id=$1 AND provider=$2",
    "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type) VALUES($1,$2,$3,'storage_connection')",
    "COMMIT",
  ]);
  assert.deepEqual(fake.calls[1].params, ["hotel-a", "storage:microsoft"]);
  assert.deepEqual(fake.calls[3].params, ["hotel-a", "microsoft_sharepoint"]);
  assert.deepEqual(fake.calls[5].params, ["hotel-a", "manager-a", "storage.microsoft.disconnected"]);
  assert.equal(fake.released, true);
});

test("audit failure rolls back the disconnect instead of leaving a partial state", async () => {
  const fake = fakeDb({ failOnAudit: true });
  await assert.rejects(
    disconnectStorage({ db: fake.db, organizationId: "hotel-a", userId: "manager-a", provider: "google" }),
    /simulated audit insert failure/,
  );
  const sql = fake.calls.map(call => call.sql);
  assert.equal(sql[0], "BEGIN");
  assert.ok(sql.some(statement => statement.startsWith("DELETE FROM storage_connections")));
  assert.ok(sql.some(statement => statement.startsWith("DELETE FROM organization_storage_connections")));
  assert.ok(sql.some(statement => statement.startsWith("DELETE FROM storage_oauth_states")));
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.equal(sql.includes("COMMIT"), false);
  assert.equal(fake.released, true);
});

test("disconnect reports false when no token row exists but still cleans orphan records and audits", async () => {
  const fake = fakeDb({ connectionRows: 0 });
  const result = await disconnectStorage({
    db: fake.db, organizationId: "hotel-b", userId: "manager-b", provider: "google",
  });
  assert.deepEqual(result, { disconnected: false });
  assert.ok(fake.calls.some(call => call.sql.startsWith("DELETE FROM organization_storage_connections")));
  assert.ok(fake.calls.some(call => call.sql.startsWith("DELETE FROM storage_oauth_states")));
  assert.equal(fake.calls.at(-1).sql, "COMMIT");
});

test("invalid provider or incomplete tenant context is rejected before database access", async () => {
  const fake = fakeDb();
  await assert.rejects(
    disconnectStorage({ db: fake.db, organizationId: "hotel-a", userId: "manager-a", provider: "dropbox" }),
    /context is incomplete/,
  );
  assert.equal(fake.calls.length, 0);
});
