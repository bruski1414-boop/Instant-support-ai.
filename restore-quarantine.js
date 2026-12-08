"use strict";

const { validateDeletionIntent } = require("./deletion-journal");

function validId(value) {
  return typeof value === "string" && value.length > 0 &&
    value.length <= 200 && value.trim() === value &&
    !Array.from(value).some(character => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    });
}

function validTimestamp(value) {
  return typeof value === "string" && value.length === 24 &&
    value.endsWith("Z") && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

async function restoreIntoQuarantine({
  backupMetadata,
  journal,
  restoreId,
  acquireMaintenanceGate,
  restoreSnapshotToQuarantine,
  applyDeletion,
  recordRestoreReceipt,
  recordRestoreWatermark,
  verifyRestoredDatabase,
  authorizePromotion,
  promoteQuarantinedDatabase,
  batchSize = 100,
}) {
  if (!backupMetadata || backupMetadata.schemaVersion !== 1 ||
      !validId(backupMetadata.backupId) ||
      !validId(backupMetadata.snapshotId) ||
      !Number.isSafeInteger(backupMetadata.journalPosition) ||
      backupMetadata.journalPosition < 0 ||
      !validTimestamp(backupMetadata.createdAt) ||
      !validId(restoreId) ||
      !journal || typeof journal.getHead !== "function" ||
      typeof journal.readAfter !== "function" ||
      typeof journal.verifyContinuity !== "function" ||
      typeof acquireMaintenanceGate !== "function" ||
      typeof restoreSnapshotToQuarantine !== "function" ||
      typeof applyDeletion !== "function" ||
      typeof recordRestoreReceipt !== "function" ||
      typeof recordRestoreWatermark !== "function" ||
      typeof verifyRestoredDatabase !== "function" ||
      typeof authorizePromotion !== "function" ||
      typeof promoteQuarantinedDatabase !== "function" ||
      !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 250) {
    throw new TypeError("Restore quarantine context is incomplete.");
  }

  const releaseGate = await acquireMaintenanceGate();
  if (typeof releaseGate !== "function") {
    throw new Error("Restore maintenance gate did not provide a release function.");
  }

  let promoted = false;
  try {
    const head = await journal.getHead();
    if (!head || !Number.isSafeInteger(head.position) ||
        head.position < backupMetadata.journalPosition) {
      throw new Error("Journal head is invalid or behind the backup watermark.");
    }

    const continuity = await journal.verifyContinuity(
      backupMetadata.journalPosition,
      head.position,
    );
    if (!continuity || continuity.valid !== true) {
      throw new Error("Journal continuity could not be verified; restore remains quarantined.");
    }

    const quarantine = await restoreSnapshotToQuarantine({
      backupId: backupMetadata.backupId,
      snapshotId: backupMetadata.snapshotId,
      restoreId,
      guestTrafficEnabled: false,
    });
    if (!quarantine || !validId(quarantine.quarantineId) ||
        quarantine.guestTrafficEnabled !== false) {
      throw new Error("Snapshot was not restored into a verified guest-isolated quarantine.");
    }

    let cursor = backupMetadata.journalPosition;
    let replayed = 0;
    const seen = new Set();
    while (cursor < head.position) {
      const page = await journal.readAfter(cursor, batchSize, head.position);
      if (!page || !Array.isArray(page.events) ||
          typeof page.hasMore !== "boolean" ||
          page.events.length === 0 || page.events.length > batchSize) {
        throw new Error("Journal returned an invalid or incomplete restore page.");
      }

      for (const event of page.events) {
        if (!event || !Number.isSafeInteger(event.position) ||
            event.position > head.position ||
            event.position !== cursor + 1 || event.schemaVersion !== 1 ||
            !validTimestamp(event.requestedAt)) {
          throw new Error("Journal sequence gap, out-of-range position, or malformed event; restore remains quarantined.");
        }
        const normalized = validateDeletionIntent(event);
        if (seen.has(normalized.eventId)) {
          throw new Error("Journal contains a duplicate event ID; restore remains quarantined.");
        }
        seen.add(normalized.eventId);

        if (normalized.type !== "backup.barrier") {
          await applyDeletion({
            quarantineId: quarantine.quarantineId,
            restoreId,
            ...normalized,
            journalPosition: event.position,
          });
        }
        const receipt = await recordRestoreReceipt({
          restoreId,
          quarantineId: quarantine.quarantineId,
          eventId: normalized.eventId,
          journalPosition: event.position,
        });
        if (!receipt || receipt.durable !== true) {
          throw new Error("Restore replay receipt was not durably recorded.");
        }
        cursor = event.position;
        replayed += 1;
      }
      if (cursor < head.position && !page.hasMore) {
        throw new Error("Journal ended before the captured restore head.");
      }
      if (cursor === head.position && page.hasMore) {
        throw new Error("Journal page claims more events beyond the captured restore head.");
      }
    }

    const verification = await verifyRestoredDatabase({
      quarantineId: quarantine.quarantineId,
      restoreId,
      backupId: backupMetadata.backupId,
      journalPosition: head.position,
      guestTrafficEnabled: false,
    });
    if (!verification || verification.valid !== true) {
      throw new Error("Restored database verification failed; restore remains quarantined.");
    }

    const watermark = await recordRestoreWatermark({
      restoreId,
      quarantineId: quarantine.quarantineId,
      backupId: backupMetadata.backupId,
      journalPosition: head.position,
      verification,
    });
    if (!watermark || watermark.durable !== true) {
      throw new Error("Restore watermark was not durably recorded; restore remains quarantined.");
    }

    const authorization = await authorizePromotion({
      restoreId,
      quarantineId: quarantine.quarantineId,
      journalPosition: head.position,
      verification,
    });
    if (!authorization || authorization.authorized !== true ||
        !validId(authorization.operatorId)) {
      throw new Error("Explicit operator authorization is required; restore remains quarantined.");
    }

    const result = await promoteQuarantinedDatabase({
      restoreId,
      quarantineId: quarantine.quarantineId,
      operatorId: authorization.operatorId,
      journalPosition: head.position,
      guestTrafficEnabled: true,
    });
    if (!result || result.promoted !== true) {
      throw new Error("Quarantined database was not confirmed promoted.");
    }
    promoted = true;
    return {
      restoreId,
      backupId: backupMetadata.backupId,
      quarantineId: quarantine.quarantineId,
      replayed,
      journalPosition: head.position,
      promoted,
    };
  } finally {
    await releaseGate();
  }
}

module.exports = { restoreIntoQuarantine };
