"use strict";

const EVENT_TYPES = new Set([
  "conversation.delete",
  "conversation.retention.delete",
  "storage.google.imports.purge",
  "storage.microsoft.imports.purge",
  "backup.barrier",
]);
const MAX_BATCH_SIZE = 250;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_EVENT_ID_LENGTH = 200;

function validIdentifier(value, maxLength = MAX_IDENTIFIER_LENGTH) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function validTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function validateDeletionIntent(intent) {
  if (!intent || typeof intent !== "object" || Array.isArray(intent) ||
      !validIdentifier(intent.eventId, MAX_EVENT_ID_LENGTH) ||
      !validIdentifier(intent.organizationId) ||
      !validIdentifier(intent.actorId) ||
      !EVENT_TYPES.has(intent.type) ||
      !validIdentifier(intent.targetId) ||
      (intent.requestedAt !== undefined && !validTimestamp(intent.requestedAt)) ||
      (intent.type === "conversation.retention.delete" &&
        (!Number.isInteger(intent.retentionDays) || intent.retentionDays < 1 ||
          intent.retentionDays > 3650 || !validTimestamp(intent.retentionCutoff)))) {
    throw new TypeError("Deletion journal intent is incomplete or unsupported.");
  }
  return Object.freeze({
    schemaVersion: 1,
    eventId: intent.eventId,
    organizationId: intent.organizationId,
    actorId: intent.actorId,
    type: intent.type,
    targetId: intent.targetId,
    requestedAt: intent.requestedAt || new Date().toISOString(),
    ...(intent.type === "conversation.retention.delete" ? {
      retentionDays: intent.retentionDays,
      retentionCutoff: intent.retentionCutoff,
    } : {}),
  });
}

async function appendDeletionIntent({ journal, intent }) {
  if (!journal || typeof journal.append !== "function") {
    throw new TypeError("An independent durable deletion journal is required.");
  }
  const event = validateDeletionIntent(intent);
  const result = await journal.append(event, event.eventId);
  if (!result || result.durable !== true ||
      !Number.isSafeInteger(result.position) || result.position < 1) {
    throw new Error("Deletion journal did not confirm durable storage and a valid position.");
  }
  return { eventId: event.eventId, position: result.position };
}

async function executeJournaledDeletion({ journal, intent, applyDeletion }) {
  if (!journal || typeof journal.append !== "function" ||
      typeof journal.markApplied !== "function" ||
      typeof applyDeletion !== "function") {
    throw new TypeError("A durable journal with application receipts and a tenant-scoped deletion callback is required.");
  }
  // Normalize once so a generated request timestamp is stable for this attempt.
  const event = validateDeletionIntent(intent);
  const receipt = await appendDeletionIntent({ journal, intent: event });
  const result = await applyDeletion({ ...event, journalPosition: receipt.position });
  const applicationReceipt = await journal.markApplied(event.eventId, {
    position: receipt.position,
    appliedAt: new Date().toISOString(),
  });
  if (!applicationReceipt || applicationReceipt.durable !== true) {
    throw new Error("Deletion journal did not confirm durable application receipt.");
  }
  return { ...receipt, result, applied: true };
}

async function replayDeletionIntents({ journal, afterPosition = 0, applyDeletion, batchSize = 100 }) {
  if (!journal || typeof journal.readAfter !== "function" ||
      typeof journal.markApplied !== "function" ||
      typeof applyDeletion !== "function" ||
      !Number.isSafeInteger(afterPosition) || afterPosition < 0 ||
      !Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new TypeError("Deletion journal replay context is incomplete.");
  }

  let cursor = afterPosition;
  let applied = 0;
  const seenEventIds = new Set();
  for (;;) {
    const page = await journal.readAfter(cursor, batchSize);
    if (!page || !Array.isArray(page.events) ||
        typeof page.hasMore !== "boolean" ||
        page.events.length > batchSize) {
      throw new Error("Deletion journal returned an invalid page.");
    }
    if (page.events.length === 0) {
      if (page.hasMore) throw new Error("Deletion journal pagination made no progress.");
      return { applied, lastPosition: cursor };
    }

    for (const event of page.events) {
      if (!event || !Number.isSafeInteger(event.position) ||
          event.position !== cursor + 1 || event.schemaVersion !== 1) {
        throw new Error("Deletion journal sequence gap or unsupported event schema.");
      }
      if (!validTimestamp(event.requestedAt)) {
        throw new Error("Deletion journal event is missing a canonical request timestamp.");
      }
      const normalized = validateDeletionIntent(event);
      if (seenEventIds.has(normalized.eventId)) {
        throw new Error("Deletion journal contains a duplicate event ID.");
      }
      seenEventIds.add(normalized.eventId);
      if (normalized.type !== "backup.barrier") {
        await applyDeletion({ ...normalized, journalPosition: event.position });
      }
      const receipt = await journal.markApplied(event.eventId, {
        position: event.position,
        appliedAt: new Date().toISOString(),
      });
      if (!receipt || receipt.durable !== true) {
        throw new Error("Deletion journal did not confirm durable application receipt.");
      }
      cursor = event.position;
      applied += 1;
    }
    if (!page.hasMore) return { applied, lastPosition: cursor };
  }
}

module.exports = { appendDeletionIntent, executeJournaledDeletion, replayDeletionIntents, validateDeletionIntent };
