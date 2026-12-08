"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { applyConversationDeletion, deleteConversationWithJournal } = require("../conversation-deletion");

const ids = {
  organizationId: "123e4567-e89b-42d3-a456-426614174000",
  userId: "223e4567-e89b-42d3-a456-426614174000",
  conversationId: "323e4567-e89b-42d3-a456-426614174000",
  eventId: "423e4567-e89b-42d3-a456-426614174000",
};

function setup({ found = true, failAudit = false, failAppend = false, failReceipt = false } = {}) {
  const order = [];
  const queries = [];
  let released = false;
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql === "BEGIN") { order.push("begin"); return { rowCount: null, rows: [] }; }
      if (sql.startsWith("SELECT id FROM conversations")) {
        order.push("tenant-lock");
        return { rowCount: found ? 1 : 0, rows: found ? [{ id: ids.conversationId }] : [] };
      }
      if (sql.startsWith("DELETE FROM conversations")) { order.push("delete"); return { rowCount: 1, rows: [] }; }
      if (sql.startsWith("INSERT INTO audit_logs")) {
        order.push("audit");
        if (failAudit) throw new Error("audit unavailable");
        return { rowCount: 1, rows: [] };
      }
      if (sql === "COMMIT") { order.push("commit"); return { rowCount: null, rows: [] }; }
      if (sql === "ROLLBACK") { order.push("rollback"); return { rowCount: null, rows: [] }; }
      throw new Error("Unexpected SQL: " + sql);
    },
    release() { released = true; },
  };
  const db = {
    async connect() { order.push("connect"); return client; },
  };
  const journal = {
    async append(event, key) {
      order.push("journal-append");
      assert.equal(key, ids.eventId);
      assert.equal(event.organizationId, ids.organizationId);
      assert.equal(event.targetId, ids.conversationId);
      if (failAppend) return { position: 4, durable: false };
      return { position: 4, durable: true };
    },
    async markApplied(eventId, receipt) {
      order.push("journal-applied");
      assert.equal(eventId, ids.eventId);
      assert.equal(receipt.position, 4);
      return { durable: !failReceipt };
    },
  };
  return { db, journal, order, queries, released: () => released };
}

test("conversation deletion durably journals before opening the database transaction", async () => {
  const ctx = setup();
  const result = await deleteConversationWithJournal({ ...ids, ...ctx });
  assert.deepEqual(ctx.order, ["journal-append", "connect", "begin", "tenant-lock", "delete", "audit", "commit", "journal-applied"]);
  assert.deepEqual(result, {
    eventId: ids.eventId,
    position: 4,
    result: { deleted: true },
    applied: true,
  });
  assert.equal(ctx.released(), true);
  const lock = ctx.queries.find(q => q.sql.startsWith("SELECT id FROM conversations"));
  assert.deepEqual(lock.params, [ids.conversationId, ids.organizationId]);
  const deletion = ctx.queries.find(q => q.sql.startsWith("DELETE FROM conversations"));
  assert.deepEqual(deletion.params, [ids.conversationId, ids.organizationId]);
});

test("conversation deletion does not touch the database if journal durability is not confirmed", async () => {
  const ctx = setup({ failAppend: true });
  await assert.rejects(
    deleteConversationWithJournal({ ...ids, ...ctx }),
    /durable storage and a valid position/,
  );
  assert.deepEqual(ctx.order, ["journal-append"]);
  assert.equal(ctx.released(), false);
});

test("conversation deletion is tenant scoped and treats an absent target as a safe no-op", async () => {
  const ctx = setup({ found: false });
  const result = await deleteConversationWithJournal({ ...ids, ...ctx });
  assert.deepEqual(ctx.order, ["journal-append", "connect", "begin", "tenant-lock", "commit", "journal-applied"]);
  assert.deepEqual(result.result, { deleted: false });
  assert.equal(ctx.queries.some(q => q.sql.startsWith("DELETE FROM conversations")), false);
  assert.equal(ctx.queries.some(q => q.sql.startsWith("INSERT INTO audit_logs")), false);
});

test("conversation deletion rolls back if the audit record cannot be written", async () => {
  const ctx = setup({ failAudit: true });
  await assert.rejects(
    deleteConversationWithJournal({ ...ids, ...ctx }),
    /audit unavailable/,
  );
  assert.deepEqual(ctx.order, ["journal-append", "connect", "begin", "tenant-lock", "delete", "audit", "rollback"]);
  assert.equal(ctx.released(), true);
});

test("conversation deletion never reports full success when the durable application receipt fails", async () => {
  const ctx = setup({ failReceipt: true });
  await assert.rejects(
    deleteConversationWithJournal({ ...ids, ...ctx }),
    /did not confirm durable application receipt/,
  );
  assert.deepEqual(ctx.order, [
    "journal-append",
    "connect",
    "begin",
    "tenant-lock",
    "delete",
    "audit",
    "commit",
    "journal-applied",
  ]);
  assert.equal(ctx.released(), true);
});

test("conversation deletion rejects malformed tenant, actor, target and event identifiers before journaling", async () => {
  for (const key of ["organizationId", "userId", "conversationId", "eventId"]) {
    const ctx = setup();
    await assert.rejects(
      deleteConversationWithJournal({ ...ids, [key]: "not-a-uuid", ...ctx }),
      /context is incomplete/,
    );
    assert.deepEqual(ctx.order, []);
  }
});

test("replay applies an existing journal event without appending another intent", async () => {
  const ctx = setup();
  const result = await applyConversationDeletion(ctx.db, {
    eventId: ids.eventId,
    organizationId: ids.organizationId,
    actorId: ids.userId,
    type: "conversation.delete",
    targetId: ids.conversationId,
    requestedAt: "2026-12-04T06:00:00.000Z",
  });
  assert.deepEqual(ctx.order, ["connect", "begin", "tenant-lock", "delete", "audit", "commit"]);
  assert.deepEqual(result, { deleted: true });
});

test("replay rejects events for another deletion type before database access", async () => {
  const ctx = setup();
  await assert.rejects(
    applyConversationDeletion(ctx.db, {
      organizationId: ids.organizationId,
      actorId: ids.userId,
      type: "storage.google.imports.purge",
      targetId: ids.conversationId,
    }),
    /replay conversation deletion context is incomplete/,
  );
  assert.deepEqual(ctx.order, []);
});
