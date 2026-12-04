"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { restoreIntoQuarantine } = require("../restore-quarantine");

const backupMetadata = Object.freeze({
  schemaVersion: 1,
  backupId: "backup-001",
  snapshotId: "snapshot-001",
  journalPosition: 10,
  createdAt: "2026-12-04T07:00:00.000Z",
});
const event = Object.freeze({
  schemaVersion: 1,
  eventId: "event-011",
  organizationId: "hotel-001",
  actorId: "operator-001",
  type: "conversation.delete",
  targetId: "conversation-001",
  requestedAt: "2026-12-04T07:01:00.000Z",
  position: 11,
});

function setup(overrides = {}) {
  const calls = [];
  const deps = {
    backupMetadata,
    journal: {
      async getHead() { calls.push("head"); return { position: 11 }; },
      async verifyContinuity(from, to) {
        calls.push(["continuity", from, to]);
        return { valid: true };
      },
      async readAfter(position, limit, throughPosition) {
        calls.push(["read", position, limit, throughPosition]);
        return { events: position < 11 ? [event] : [], hasMore: false };
      },
    },
    restoreId: "restore-001",
    async acquireMaintenanceGate() {
      calls.push("acquire");
      return async () => calls.push("release");
    },
    async restoreSnapshotToQuarantine(input) {
      calls.push(["quarantine", input.guestTrafficEnabled]);
      return { quarantineId: "quarantine-001", guestTrafficEnabled: false };
    },
    async applyDeletion(input) {
      calls.push(["apply", input.eventId, input.journalPosition]);
    },
    async recordRestoreReceipt(input) {
      calls.push(["receipt", input.eventId]);
      return { durable: true };
    },
    async verifyRestoredDatabase(input) {
      calls.push(["verify", input.journalPosition, input.guestTrafficEnabled]);
      return { valid: true };
    },
    async recordRestoreWatermark(input) {
      calls.push(["watermark", input.journalPosition]);
      return { durable: true };
    },
    async authorizePromotion() {
      calls.push("authorize");
      return { authorized: true, operatorId: "adult-operator-001" };
    },
    async promoteQuarantinedDatabase(input) {
      calls.push(["promote", input.guestTrafficEnabled]);
      return { promoted: true };
    },
    ...overrides,
  };
  return { deps, calls };
}

test("restore replays through a stable journal head and promotes only after verification and authorization", async () => {
  const { deps, calls } = setup();
  const result = await restoreIntoQuarantine(deps);
  assert.deepEqual(calls.map(item => Array.isArray(item) ? item[0] : item), [
    "acquire", "head", "continuity", "quarantine", "read", "apply",
    "receipt", "verify", "watermark", "authorize", "promote", "release",
  ]);
  assert.equal(result.replayed, 1);
  assert.equal(result.journalPosition, 11);
  assert.equal(result.promoted, true);
});

test("a bounded page cannot claim more events after reaching the captured head", async () => {
  const { deps, calls } = setup({
    journal: {
      async getHead() { return { position: 11 }; },
      async verifyContinuity() { return { valid: true }; },
      async readAfter() { return { events: [event], hasMore: true }; },
    },
  });
  await assert.rejects(
    restoreIntoQuarantine(deps),
    /claims more events beyond the captured restore head/,
  );
  assert.equal(calls.includes("promote"), false);
  assert.equal(calls.at(-1), "release");
});

test("continuity failure prevents snapshot restoration", async () => {
  const { deps, calls } = setup({
    journal: {
      async getHead() { calls.push("head"); return { position: 11 }; },
      async verifyContinuity() { return { valid: false }; },
      async readAfter() { throw new Error("must not read"); },
    },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /continuity could not be verified/);
  assert.deepEqual(calls, ["acquire", "head", "release"]);
});

test("a sequence gap leaves the restored database quarantined", async () => {
  const { deps, calls } = setup({
    journal: {
      async getHead() { return { position: 12 }; },
      async verifyContinuity() { return { valid: true }; },
      async readAfter() { return { events: [{ ...event, position: 12 }], hasMore: false }; },
    },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /sequence gap/);
  assert.equal(calls.includes("promote"), false);
  assert.equal(calls.at(-1), "release");
});

test("a non-durable restore receipt prevents promotion", async () => {
  const { deps, calls } = setup({
    async recordRestoreReceipt() { return { durable: false }; },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /not durably recorded/);
  assert.equal(calls.includes("promote"), false);
  assert.equal(calls.at(-1), "release");
});

test("verification failure keeps guest traffic quarantined", async () => {
  const { deps, calls } = setup({
    async verifyRestoredDatabase() { return { valid: false }; },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /verification failed/);
  assert.equal(calls.includes("promote"), false);
});

test("promotion requires an explicitly authorized operator", async () => {
  const { deps, calls } = setup({
    async authorizePromotion() { return { authorized: false }; },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /Explicit operator authorization/);
  assert.equal(calls.includes("promote"), false);
});

test("malformed event timestamps are rejected before applying deletion", async () => {
  const { deps, calls } = setup({
    journal: {
      async getHead() { return { position: 11 }; },
      async verifyContinuity() { return { valid: true }; },
      async readAfter() {
        return { events: [{ ...event, requestedAt: "not-a-date" }], hasMore: false };
      },
    },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /malformed event/);
  assert.equal(calls.some(item => Array.isArray(item) && item[0] === "apply"), false);
});

test("invalid backup metadata is rejected before acquiring the maintenance gate", async () => {
  const { deps, calls } = setup({ backupMetadata: { ...backupMetadata, journalPosition: -1 } });
  await assert.rejects(restoreIntoQuarantine(deps), /context is incomplete/);
  assert.deepEqual(calls, []);
});

test("a journal that ends before its captured head cannot be promoted", async () => {
  const { deps, calls } = setup({
    journal: {
      async getHead() { return { position: 12 }; },
      async verifyContinuity() { return { valid: true }; },
      async readAfter() { return { events: [event], hasMore: false }; },
    },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /ended before the captured restore head/);
  assert.equal(calls.includes("promote"), false);
});


test("an event beyond the captured journal head fails closed instead of looping", async () => {
  const { deps, calls } = setup({
    journal: {
      async getHead() { return { position: 12 }; },
      async verifyContinuity() { return { valid: true }; },
      async readAfter() {
        return { events: [{ ...event, position: 13 }], hasMore: true };
      },
    },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /out-of-range position/);
  assert.equal(calls.includes("promote"), false);
  assert.equal(calls.at(-1), "release");
});

test("a page cannot contain a non-integer journal position", async () => {
  const { deps, calls } = setup({
    journal: {
      async getHead() { return { position: 11 }; },
      async verifyContinuity() { return { valid: true }; },
      async readAfter() {
        return { events: [{ ...event, position: "11" }], hasMore: false };
      },
    },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /out-of-range position/);
  assert.equal(calls.includes("promote"), false);
});


test("a non-durable final restore watermark prevents promotion", async () => {
  const { deps, calls } = setup({
    async recordRestoreWatermark() {
      calls.push(["watermark", "failed"]);
      return { durable: false };
    },
  });
  await assert.rejects(restoreIntoQuarantine(deps), /watermark was not durably recorded/);
  assert.equal(calls.includes("promote"), false);
  assert.equal(calls.at(-1), "release");
});


test("restore replays multiple pages in exact order through the captured head", async () => {
  const second = {
    ...event,
    eventId: "event-012",
    targetId: "conversation-002",
    requestedAt: "2026-12-04T07:02:00.000Z",
    position: 12,
  };
  const applied = [];
  const { deps, calls } = setup({
    journal: {
      async getHead() { return { position: 12 }; },
      async verifyContinuity(from, to) {
        assert.deepEqual([from, to], [10, 12]);
        return { valid: true };
      },
      async readAfter(position, limit, throughPosition) {
        assert.equal(limit, 1);
        assert.equal(throughPosition, 12, "restore reads must stay within the captured head");
        if (position === 10) return { events: [event], hasMore: true };
        if (position === 11) return { events: [second], hasMore: false };
        return { events: [], hasMore: false };
      },
    },
    async applyDeletion(input) { applied.push(input.journalPosition); },
    async recordRestoreWatermark(input) {
      calls.push(["watermark", input.journalPosition]);
      return { durable: true };
    },
  });
  const result = await restoreIntoQuarantine({ ...deps, batchSize: 1 });
  assert.deepEqual(applied, [11, 12]);
  assert.equal(result.replayed, 2);
  assert.equal(result.journalPosition, 12);
  assert.equal(calls.at(-2)[0], "promote");
});
