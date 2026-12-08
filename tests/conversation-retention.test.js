"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanupExpiredConversations } = require("../conversation-retention");

const ids = {
  organizationId: "123e4567-e89b-42d3-a456-426614174000",
  userId: "223e4567-e89b-42d3-a456-426614174000",
  conversationId: "323e4567-e89b-42d3-a456-426614174000",
};
const cutoff = "2026-12-01T00:00:00.000Z";

function setup({ days = 30, candidates = [ids.conversationId], found = true, escalations = [], failAppend = false } = {}) {
  const order = [];
  const journalEvents = [];
  const db = {
    async query(sql, params) {
      if (sql.includes("SELECT conversation_retention_days")) {
        order.push("policy");
        return { rowCount: 1, rows: [{ conversation_retention_days: days, retention_cutoff: cutoff }] };
      }
      if (sql.startsWith("SELECT c.id FROM conversations")) {
        order.push("candidates");
        assert.deepEqual(params, [ids.organizationId, cutoff]);
        return { rowCount: candidates.length, rows: candidates.map(id => ({ id })) };
      }
      if (sql.startsWith("INSERT INTO audit_logs")) {
        order.push("batch-audit");
        return { rowCount: 1, rows: [] };
      }
      throw new Error("Unexpected pool SQL: " + sql);
    },
    async connect() {
      order.push("db-connect");
      return {
        async query(sql, params) {
          if (sql === "BEGIN") { order.push("begin"); return { rowCount: null, rows: [] }; }
          if (sql.startsWith("SELECT id FROM conversations")) {
            order.push("eligibility-lock");
            assert.deepEqual(params, [ids.conversationId, ids.organizationId, cutoff]);
            return { rowCount: found ? 1 : 0, rows: found ? [{ id: ids.conversationId }] : [] };
          }
          if (sql.startsWith("SELECT id,status FROM escalations")) {
            order.push("escalation-lock");
            assert.deepEqual(params, [ids.organizationId, ids.conversationId]);
            return { rowCount: escalations.length, rows: escalations };
          }
          if (sql.startsWith("DELETE FROM conversations")) {
            order.push("deleted");
            assert.deepEqual(params, [ids.conversationId, ids.organizationId]);
            return { rowCount: 1, rows: [{ id: ids.conversationId }] };
          }
          if (sql.startsWith("INSERT INTO audit_logs")) {
            order.push("conversation-audit");
            return { rowCount: 1, rows: [] };
          }
          if (sql === "COMMIT") { order.push("commit"); return { rowCount: null, rows: [] }; }
          if (sql === "ROLLBACK") { order.push("rollback"); return { rowCount: null, rows: [] }; }
          throw new Error("Unexpected client SQL: " + sql);
        },
        release() { order.push("release"); },
      };
    },
  };
  const journal = {
    async append(event, key) {
      order.push("journal-append");
      journalEvents.push(event);
      assert.equal(key, event.eventId);
      if (failAppend) return { durable: false, position: 0 };
      return { durable: true, position: journalEvents.length };
    },
    async markApplied(eventId, receipt) {
      order.push("journal-receipt");
      assert.equal(eventId, journalEvents.at(-1).eventId);
      assert.equal(receipt.position, journalEvents.length);
      return { durable: true };
    },
  };
  return { db, journal, order, journalEvents };
}

test("retention cleanup durably journals each candidate before tenant-scoped deletion", async () => {
  const ctx = setup();
  const result = await cleanupExpiredConversations({ ...ctx, ...ids });
  assert.equal(result.deleted, 1);
  assert.equal(result.candidates, 1);
  assert.equal(result.retentionDays, 30);
  assert.equal(ctx.journalEvents[0].type, "conversation.retention.delete");
  assert.equal(ctx.journalEvents[0].organizationId, ids.organizationId);
  assert.equal(ctx.journalEvents[0].actorId, ids.userId);
  assert.equal(ctx.journalEvents[0].targetId, ids.conversationId);
  assert.equal(ctx.journalEvents[0].retentionDays, 30);
  assert.equal(ctx.journalEvents[0].retentionCutoff, cutoff);
  assert.ok(ctx.order.indexOf("journal-append") < ctx.order.indexOf("db-connect"));
  assert.ok(ctx.order.indexOf("journal-receipt") > ctx.order.indexOf("commit"));
  assert.equal(ctx.order.includes("conversation-audit"), true);
});

test("disabled retention policy performs no journal or deletion work", async () => {
  const ctx = setup({ days: 0 });
  const result = await cleanupExpiredConversations({ ...ctx, ...ids });
  assert.deepEqual(result, { deleted: 0, retentionDays: 0, candidates: 0 });
  assert.deepEqual(ctx.order, ["policy"]);
  assert.equal(ctx.journalEvents.length, 0);
});

test("journal durability failure prevents any conversation database mutation", async () => {
  const ctx = setup({ failAppend: true });
  await assert.rejects(cleanupExpiredConversations({ ...ctx, ...ids }), /durable storage and a valid position/);
  assert.deepEqual(ctx.order, ["policy", "candidates", "journal-append"]);
});

test("a conversation reopened after candidate discovery is not deleted", async () => {
  const ctx = setup({ found: false });
  const result = await cleanupExpiredConversations({ ...ctx, ...ids });
  assert.equal(result.deleted, 0);
  assert.equal(ctx.order.includes("deleted"), false);
  assert.equal(ctx.order.includes("journal-receipt"), true);
  assert.equal(ctx.order.includes("commit"), true);
});

test("a conversation with an unresolved escalation is not deleted", async () => {
  const ctx = setup({ escalations: [{ id: "escalation-1", status: "open" }] });
  const result = await cleanupExpiredConversations({ ...ctx, ...ids });
  assert.equal(result.deleted, 0);
  assert.equal(ctx.order.includes("deleted"), false);
  assert.equal(ctx.order.includes("journal-receipt"), true);
});

test("invalid tenant and actor identifiers are rejected before database access", async () => {
  const ctx = setup();
  await assert.rejects(cleanupExpiredConversations({ ...ctx, organizationId: "not-a-uuid", userId: ids.userId }), /valid tenant actor/);
  assert.deepEqual(ctx.order, []);
});
