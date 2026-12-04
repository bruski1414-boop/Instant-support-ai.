"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanupExpiredConversations } = require("../conversation-retention");

function fakeDb({ days = 30, deleted = ["conversation-a", "conversation-b"], failOnAudit = false } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT conversation_retention_days")) {
        return { rowCount: days === null ? 0 : 1, rows: days === null ? [] : [{ conversation_retention_days: days }] };
      }
      if (sql.startsWith("DELETE FROM conversations")) {
        return { rowCount: deleted.length, rows: deleted.map(id => ({ id })) };
      }
      if (failOnAudit && sql.startsWith("INSERT INTO audit_logs(")) throw new Error("simulated audit failure");
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return { calls, get released() { return released; }, db: { async connect() { return client; } } };
}

test("cleanup uses the locked tenant retention policy and audits the deletion count atomically", async () => {
  const fake = fakeDb();
  const result = await cleanupExpiredConversations({
    db: fake.db, organizationId: "hotel-a", userId: "owner-a",
  });
  assert.deepEqual(result, { deleted: 2, retentionDays: 30 });
  assert.equal(fake.calls[0].sql, "BEGIN");
  assert.deepEqual(fake.calls[1].params, ["hotel-a"]);
  assert.match(fake.calls[1].sql, /FOR UPDATE/);
  assert.deepEqual(fake.calls[2].params, ["hotel-a", 30]);
  assert.match(fake.calls[2].sql, /e\.organization_id=\$1 AND e\.conversation_id=c\.id/);
  assert.deepEqual(fake.calls[3].params, ["hotel-a", "owner-a", "2"]);
  assert.equal(fake.calls.at(-1).sql, "COMMIT");
  assert.equal(fake.released, true);
});

test("disabled or missing tenant retention policy never deletes conversations", async () => {
  for (const days of [0, null]) {
    const fake = fakeDb({ days });
    const result = await cleanupExpiredConversations({
      db: fake.db, organizationId: "hotel-a", userId: "owner-a",
    });
    assert.deepEqual(result, { deleted: 0, retentionDays: 0 });
    assert.equal(fake.calls.some(call => call.sql.startsWith("DELETE FROM conversations")), false);
    assert.equal(fake.calls.at(-1).sql, "COMMIT");
    assert.equal(fake.released, true);
  }
});

test("audit failure rolls back conversation deletion", async () => {
  const fake = fakeDb({ failOnAudit: true });
  await assert.rejects(
    cleanupExpiredConversations({ db: fake.db, organizationId: "hotel-a", userId: "owner-a" }),
    /simulated audit failure/,
  );
  const sql = fake.calls.map(call => call.sql);
  assert.ok(sql.some(statement => statement.startsWith("DELETE FROM conversations")));
  assert.equal(sql.includes("COMMIT"), false);
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.equal(fake.released, true);
});

test("incomplete tenant context is rejected before database access", async () => {
  const fake = fakeDb();
  await assert.rejects(
    cleanupExpiredConversations({ db: fake.db, organizationId: "", userId: "owner-a" }),
    /context is incomplete/,
  );
  assert.equal(fake.calls.length, 0);
});
