"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { appendDeletionIntent, executeJournaledDeletion, replayDeletionIntents } = require("../deletion-journal");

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
      return { position: 7, durable: true };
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

test("append fails closed when the provider cannot confirm durability", async () => {
  for (const response of [{ position: 1 }, { position: 1, durable: false }, { position: 0, durable: true }]) {
    await assert.rejects(
      appendDeletionIntent({
        journal: { async append() { return response; } },
        intent: {
          eventId: "delete-1", organizationId: "hotel-a", actorId: "owner-a",
          type: "conversation.delete", targetId: "conversation-a",
        },
      }),
      /durable storage and a valid position/,
    );
  }
});

test("append rejects unsupported types, malformed timestamps and unsafe identifiers before writing", async () => {
  let writes = 0;
  const journal = { async append() { writes += 1; return { position: 1, durable: true }; } };
  const invalid = [
    { eventId: "bad-1", organizationId: "hotel-a", actorId: "owner-a", type: "delete-everything", targetId: "x" },
    { eventId: "bad-2", organizationId: "hotel-a", actorId: "owner-a", type: "conversation.delete", targetId: "x", requestedAt: "yesterday" },
    { eventId: "bad-3\n", organizationId: "hotel-a", actorId: "owner-a", type: "conversation.delete", targetId: "x" },
  ];
  for (const intent of invalid) {
    await assert.rejects(appendDeletionIntent({ journal, intent }), /incomplete or unsupported/);
  }
  assert.equal(writes, 0);
});

test("journaled deletion durably appends before invoking the database mutation", async () => {
  const order = [];
  let received;
  const journal = {
    async append(payload, key) {
      order.push("append");
      assert.equal(key, payload.eventId);
      return { position: 9, durable: true };
    },
    async markApplied(eventId, receipt) {
      order.push("mark-applied");
      assert.equal(eventId, "delete-before-mutate");
      assert.equal(receipt.position, 9);
      assert.match(receipt.appliedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      return { durable: true };
    },
  };
  const result = await executeJournaledDeletion({
    journal,
    intent: {
      eventId: "delete-before-mutate",
      organizationId: "hotel-a",
      actorId: "owner-a",
      type: "conversation.delete",
      targetId: "conversation-a",
    },
    async applyDeletion(event) {
      order.push("database-delete");
      received = event;
      return { deleted: true };
    },
  });
  assert.deepEqual(order, ["append", "database-delete", "mark-applied"]);
  assert.equal(received.journalPosition, 9);
  assert.match(received.requestedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(result, {
    eventId: "delete-before-mutate",
    position: 9,
    result: { deleted: true },
    applied: true,
  });
});

test("journaled deletion leaves a pending intent when the database succeeds but the durable application receipt fails", async () => {
  const order = [];
  await assert.rejects(
    executeJournaledDeletion({
      journal: {
        async append() { order.push("append"); return { position: 10, durable: true }; },
        async markApplied() { order.push("mark-applied"); return { durable: false }; },
      },
      intent: {
        eventId: "delete-receipt-failure",
        organizationId: "hotel-a",
        actorId: "owner-a",
        type: "conversation.delete",
        targetId: "conversation-a",
      },
      async applyDeletion() { order.push("database-delete"); return { deleted: true }; },
    }),
    /durable application receipt/,
  );
  assert.deepEqual(order, ["append", "database-delete", "mark-applied"]);
});

test("journaled deletion never mutates the database when durable append fails", async () => {
  let mutations = 0;
  await assert.rejects(
    executeJournaledDeletion({
      journal: { async append() { return { position: 1, durable: false }; }, async markApplied() { return { durable: true }; } },
      intent: {
        eventId: "delete-no-write",
        organizationId: "hotel-a",
        actorId: "owner-a",
        type: "conversation.delete",
        targetId: "conversation-a",
      },
      async applyDeletion() { mutations += 1; },
    }),
    /durable storage and a valid position/,
  );
  assert.equal(mutations, 0);
});

test("journaled deletion leaves the durable intent pending when database mutation fails", async () => {
  let appended = false;
  const journal = {
    async append() { appended = true; return { position: 3, durable: true }; },
    async markApplied() { return { durable: true }; },
  };
  await assert.rejects(
    executeJournaledDeletion({
      journal,
      intent: {
        eventId: "delete-retry",
        organizationId: "hotel-a",
        actorId: "owner-a",
        type: "conversation.delete",
        targetId: "conversation-a",
      },
      async applyDeletion() { throw new Error("database unavailable"); },
    }),
    /database unavailable/,
  );
  assert.equal(appended, true);
});

test("replay applies ordered events and records durable receipts", async () => {
  const entries = [event("delete-1", 1), event("delete-2", 2, { targetId: "conversation-b" })];
  const receipts = [];
  const applied = [];
  const journal = {
    async readAfter(position) {
      return { events: entries.filter(item => item.position > position), hasMore: false };
    },
    async markApplied(id, receipt) { receipts.push({ id, receipt }); return { durable: true }; },
  };
  const result = await replayDeletionIntents({
    journal,
    applyDeletion: async intent => applied.push(intent),
  });
  assert.deepEqual(result, { applied: 2, lastPosition: 2 });
  assert.deepEqual(applied.map(item => item.targetId), ["conversation-a", "conversation-b"]);
  assert.equal(applied[0].journalPosition, 1);
  assert.deepEqual(receipts.map(item => item.id), ["delete-1", "delete-2"]);
});

test("replay retries an unreceipted event before advancing to later positions", async () => {
  const entries = [event("retry-first", 1), event("retry-second", 2)];
  const receiptAttempts = [];
  const applied = [];
  let failFirstReceipt = true;
  const journal = {
    async readAfter(position, limit) {
      return {
        events: entries.filter(item => item.position > position).slice(0, limit),
        hasMore: position + entries.filter(item => item.position > position).length > limit,
      };
    },
    async markApplied(id, receipt) {
      receiptAttempts.push({ id, position: receipt.position });
      if (id === "retry-first" && failFirstReceipt) {
        failFirstReceipt = false;
        return { durable: false };
      }
      return { durable: true };
    },
  };
  const applyDeletion = async intent => {
    applied.push(intent.eventId);
  };

  await assert.rejects(
    replayDeletionIntents({ journal, applyDeletion, batchSize: 2 }),
    /durable application receipt/,
  );
  assert.deepEqual(applied, ["retry-first"]);
  assert.deepEqual(receiptAttempts, [{ id: "retry-first", position: 1 }]);

  const result = await replayDeletionIntents({ journal, applyDeletion, batchSize: 2 });
  assert.deepEqual(result, { applied: 2, lastPosition: 2 });
  assert.deepEqual(applied, ["retry-first", "retry-first", "retry-second"]);
  assert.deepEqual(receiptAttempts, [
    { id: "retry-first", position: 1 },
    { id: "retry-first", position: 1 },
    { id: "retry-second", position: 2 },
  ]);
});

test("replay stops on a sequence gap without applying later events", async () => {
  let calls = 0;
  const journal = {
    async readAfter() { return { events: [event("delete-2", 2)], hasMore: false }; },
    async markApplied() { return { durable: true }; },
  };
  await assert.rejects(
    replayDeletionIntents({ journal, applyDeletion: async () => { calls += 1; } }),
    /sequence gap/,
  );
  assert.equal(calls, 0);
});

test("replay rejects oversized pages, invalid pagination flags and duplicate event IDs", async () => {
  const base = {
    async markApplied() { return { durable: true }; },
  };
  await assert.rejects(
    replayDeletionIntents({
      journal: { ...base, async readAfter() { return { events: [event("a", 1), event("b", 2)], hasMore: false }; } },
      batchSize: 1,
      applyDeletion: async () => {},
    }),
    /invalid page/,
  );
  await assert.rejects(
    replayDeletionIntents({
      journal: { ...base, async readAfter() { return { events: [], hasMore: "no" }; } },
      applyDeletion: async () => {},
    }),
    /invalid page/,
  );
  let reads = 0;
  await assert.rejects(
    replayDeletionIntents({
      journal: {
        ...base,
        async readAfter(position) {
          reads += 1;
          return position === 0
            ? { events: [event("same-id", 1)], hasMore: true }
            : { events: [event("same-id", 2)], hasMore: false };
        },
      },
      applyDeletion: async () => {},
    }),
    /duplicate event ID/,
  );
});

test("replay rejects journal events that omit or corrupt their original request timestamp", async () => {
  for (const requestedAt of [undefined, "last Tuesday", "2026-02-30T00:00:00.000Z"]) {
    const journal = {
      async readAfter() {
        const item = event("timestamp-check", 1);
        if (requestedAt === undefined) delete item.requestedAt;
        else item.requestedAt = requestedAt;
        return { events: [item], hasMore: false };
      },
      async markApplied() { return { durable: true }; },
    };
    let applied = false;
    await assert.rejects(
      replayDeletionIntents({
        journal,
        applyDeletion: async () => { applied = true; },
      }),
      /canonical request timestamp/,
    );
    assert.equal(applied, false);
  }
});

test("replay follows multiple bounded pages without skipping positions", async () => {
  const entries = [event("page-1", 1), event("page-2", 2), event("page-3", 3)];
  const reads = [];
  const applied = [];
  const journal = {
    async readAfter(position, limit) {
      reads.push({ position, limit });
      const events = entries.filter(item => item.position > position).slice(0, limit);
      return { events, hasMore: position + events.length < entries.length };
    },
    async markApplied() { return { durable: true }; },
  };
  const result = await replayDeletionIntents({
    journal,
    batchSize: 2,
    applyDeletion: async item => applied.push(item.journalPosition),
  });
  assert.deepEqual(result, { applied: 3, lastPosition: 3 });
  assert.deepEqual(applied, [1, 2, 3]);
  assert.deepEqual(reads, [{ position: 0, limit: 2 }, { position: 2, limit: 2 }]);
});

test("replay remains incomplete if deletion application or durable receipt persistence fails", async () => {
  const journal = {
    async readAfter() { return { events: [event("delete-1", 1)], hasMore: false }; },
    async markApplied() { return { durable: false }; },
  };
  await assert.rejects(
    replayDeletionIntents({ journal, applyDeletion: async () => {} }),
    /durable application receipt/,
  );
  await assert.rejects(
    replayDeletionIntents({
      journal: { ...journal, async markApplied() { return { durable: true }; } },
      applyDeletion: async () => { throw new Error("database unavailable"); },
    }),
    /database unavailable/,
  );
});

test("replay validates batch limits and tenant-bearing event schema", async () => {
  const journal = {
    async readAfter() { return { events: [event("delete-1", 1, { organizationId: "" })], hasMore: false }; },
    async markApplied() { return { durable: true }; },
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
