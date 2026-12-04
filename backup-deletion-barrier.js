"use strict";

function validId(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    value.trim() === value &&
    !Array.from(value).some(character => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    });
}

async function createBackupWithDeletionBarrier({
  backupId,
  journal,
  acquireMaintenanceGate,
  waitForPendingDeletions,
  createDatabaseSnapshot,
  persistBackupMetadata,
  now = () => new Date().toISOString(),
}) {
  if (!validId(backupId) ||
      !journal || typeof journal.writeBarrier !== "function" ||
      typeof acquireMaintenanceGate !== "function" ||
      typeof waitForPendingDeletions !== "function" ||
      typeof createDatabaseSnapshot !== "function" ||
      typeof persistBackupMetadata !== "function" ||
      typeof now !== "function") {
    throw new TypeError("Backup barrier context is incomplete.");
  }

  const releaseGate = await acquireMaintenanceGate();
  if (typeof releaseGate !== "function") {
    throw new Error("Maintenance gate did not provide a release function.");
  }

  try {
    const drained = await waitForPendingDeletions();
    if (!drained || drained.complete !== true || drained.pending !== 0) {
      throw new Error("Pending deletions were not fully reconciled; backup aborted.");
    }

    const createdAt = now();
    if (typeof createdAt !== "string" ||
        createdAt.length !== 24 ||
        !createdAt.endsWith("Z") ||
        !Number.isFinite(Date.parse(createdAt)) ||
        new Date(createdAt).toISOString() !== createdAt) {
      throw new TypeError("Backup barrier timestamp must be canonical UTC.");
    }

    const barrier = await journal.writeBarrier({ backupId, createdAt });
    if (!barrier || barrier.durable !== true ||
        !Number.isSafeInteger(barrier.position) || barrier.position < 1) {
      throw new Error("Journal did not durably acknowledge the backup barrier.");
    }

    const snapshot = await createDatabaseSnapshot({
      backupId,
      journalPosition: barrier.position,
      createdAt,
    });
    if (!snapshot || !validId(snapshot.snapshotId)) {
      throw new Error("Database snapshot did not return a valid snapshot ID.");
    }

    const metadata = Object.freeze({
      schemaVersion: 1,
      backupId,
      snapshotId: snapshot.snapshotId,
      journalPosition: barrier.position,
      createdAt,
    });
    const stored = await persistBackupMetadata(metadata);
    if (!stored || stored.durable !== true) {
      throw new Error("Backup metadata was not durably stored; snapshot must not be used for restore.");
    }

    return metadata;
  } finally {
    await releaseGate();
  }
}

module.exports = { createBackupWithDeletionBarrier };
