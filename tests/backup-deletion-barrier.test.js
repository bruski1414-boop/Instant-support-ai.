"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBackupWithDeletionBarrier } = require("../backup-deletion-barrier");

function setup(overrides = {}) {
  const calls = [];
  const deps = {
    backupId: "backup-2026-12-04-001",
    journal: {
      async writeBarrier(value) {
        calls.push(["barrier", value]);
        return { durable: true, position: 41 };
      },
    },
    async acquireMaintenanceGate() {
      calls.push(["acquire"]);
      return async () => calls.push(["release"]);
    },
    async waitForPendingDeletions() {
      calls.push(["drain"]);
      return { complete: true, pending: 0 };
    },
    async createDatabaseSnapshot(value) {
      calls.push(["snapshot", value]);
      return { snapshotId: "snapshot-001" };
    },
    async persistBackupMetadata(value) {
      calls.push(["metadata", value]);
      return { durable: true };
    },
    now: () => "2026-12-04T07:00:00.000Z",
    ...overrides,
  };
  return { deps, calls };
}

test("backup barrier drains, journals, snapshots and persists metadata while gate is held", async () => {
  const { deps, calls } = setup();
  const result = await createBackupWithDeletionBarrier(deps);
  assert.deepEqual(calls.map(call => call[0]), [
    "acquire", "drain", "barrier", "snapshot", "metadata", "release",
  ]);
  assert.equal(result.journalPosition, 41);
  assert.equal(result.snapshotId, "snapshot-001");
  assert.equal(calls[3][1].journalPosition, 41);
});

test("backup aborts before journaling when pending deletions are not drained", async () => {
  const { deps, calls } = setup({
    async waitForPendingDeletions() {
      calls.push(["drain"]);
      return { complete: false, pending: 1 };
    },
  });
  await assert.rejects(createBackupWithDeletionBarrier(deps), /not fully reconciled/);
  assert.deepEqual(calls.map(call => call[0]), ["acquire", "drain", "release"]);
});

test("non-durable journal barrier prevents snapshot creation", async () => {
  const { deps, calls } = setup({
    journal: { async writeBarrier() { calls.push(["barrier"]); return { durable: false }; } },
  });
  await assert.rejects(createBackupWithDeletionBarrier(deps), /did not durably acknowledge/);
  assert.deepEqual(calls.map(call => call[0]), ["acquire", "drain", "barrier", "release"]);
});

test("snapshot failure releases the maintenance gate and does not persist metadata", async () => {
  const { deps, calls } = setup({
    async createDatabaseSnapshot() {
      calls.push(["snapshot"]);
      throw new Error("snapshot failed");
    },
  });
  await assert.rejects(createBackupWithDeletionBarrier(deps), /snapshot failed/);
  assert.deepEqual(calls.map(call => call[0]), ["acquire", "drain", "barrier", "snapshot", "release"]);
});

test("metadata durability failure rejects the backup even if snapshot exists", async () => {
  const { deps, calls } = setup({
    async persistBackupMetadata() {
      calls.push(["metadata"]);
      return { durable: false };
    },
  });
  await assert.rejects(createBackupWithDeletionBarrier(deps), /must not be used for restore/);
  assert.deepEqual(calls.map(call => call[0]), [
    "acquire", "drain", "barrier", "snapshot", "metadata", "release",
  ]);
});

test("invalid context is rejected before acquiring the maintenance gate", async () => {
  const { deps, calls } = setup({ backupId: " " });
  await assert.rejects(createBackupWithDeletionBarrier(deps), /context is incomplete/);
  assert.deepEqual(calls, []);
});

test("invalid journal position is rejected and gate is released", async () => {
  const { deps, calls } = setup({
    journal: { async writeBarrier() { calls.push(["barrier"]); return { durable: true, position: 0 }; } },
  });
  await assert.rejects(createBackupWithDeletionBarrier(deps), /did not durably acknowledge/);
  assert.deepEqual(calls.map(call => call[0]), ["acquire", "drain", "barrier", "release"]);
});
