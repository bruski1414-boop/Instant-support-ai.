"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { appendDeletionIntent, replayDeletionIntents } = require("../deletion-journal");

function event(eventId, position, overrides = {}) {
  return {
    schemaVersion: 1,
    eventId,
    position,
    organizationId: "hotel-a",
    actorId: "owner-a",
    type: "conversation.delete",
    targetId: "conversation-a",
    requestedAt: "2026-12-04T00:00:00.000Z",
    ...overrides,
  };
}

test("append requires an independent journal and a durable position receipt", async () => {
  const calls = [];
  const journal = {
    async append(payload, key) {
      calls.push({ payload, key });
      return { position: 7 };
    },
  };
  const result = await appendDeletionIntent({
    journal,
    intent: {
      eventId: "delete-1",
      organizationId: "hotel-a",
      actorId: "owner-a",
      type: "conversation.delete",
      targetId: "conversation-a",
    },
  });
  assert.deepEqual(result, { eventId: "delete-1", position: 7 });
  assert.equal(calls[0].key, "delete-1");
  assert.equal(calls[0].payload.schemaVersion, 1);
  await assert.rejects(
    appendDeletionIntent({ journal: null, intent: {} }),
    /independent durable deletion journal is required/,
  );
});

test("append rejects unsupported event types before writing", async () => {
  let writes = 0;
  await assert.rejects(
    appendDeletionIntent({
      journal: { async append() { writes += 1; return { position: 1 }; } },
      intent: {
        eventId: "bad-1", organizationId: "hotel-a", actorId: "owner-a",
        type: "delete-everything", targetId: "x",
      },
    }),
    /incomplete or unsupported/,
  );
  assert.equal(writes, 0);
});

test("replay applies ordered events and records a receipt for each", async () => {
  const entries = [event("delete-1", 1), event("delete-2", 2, { targetId: "conversation-b" })];
  const receipts = [];
  const applied = [];
  const journal = {
    async readAfter(position) {
      return { events: entries.filter(item => item.position > position), hasMore: false };
    },
    async markApplied(id, receipt) { receipts.push({ id, receipt }); },
  };
  const result = await replayDeletionIntents({
    journal,
    applyDeletion: async intent => applied.push(intent.targetId),
  });
  assert.deepEqual(result, { applied: 2, lastPosition: 2 });
  assert.deepEqual(applied, ["conversation-a", "conversation-b"]);
  assert.deepEqual(receipts.map(item => item.id), ["delete-1", "delete-2"]);
});

test("replay stops on a sequence gap without applying later events", async () => {
  let calls = 0;
  const journal = {
    async readAfter() { return { events: [event("delete-2", 2)], hasMore: false }; },
    async markApplied() { throw new Error("must not mark a gap as applied"); },
  };
  await assert.rejects(
    replayDeletionIntents({ journal, applyDeletion: async () => { calls += 1; } }),
    /sequence gap/,
  );
  assert.equal(calls, 0);
});

test("replay remains incomplete if deletion application or receipt persistence fails", async () => {
  const journal = {
    async readAfter() { return { events: [event("delete-1", 1)], hasMore: false }; },
    async markApplied() { throw new Error("receipt store unavailable"); },
  };
  await assert.rejects(
    replayDeletionIntents({ journal, applyDeletion: async () => {} }),
    /receipt store unavailable/,
  );
});

test("replay validates batch limits and tenant-bearing event schema", async () => {
  const journal = {
    async readAfter() { return { events: [event("delete-1", 1, { organizationId: "" })], hasMore: false }; },
    async markApplied() {},
  };
  await assert.rejects(
    replayDeletionIntents({ journal, batchSize: 251, applyDeletion: async () => {} }),
    /context is incomplete/,
  );
  await assert.rejects(
    replayDeletionIntents({ journal, applyDeletion: async () => {} }),
    /incomplete or unsupported/,
  );
});
