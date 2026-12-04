"use strict";

const EVENT_TYPES = new Set([
  "conversation.delete",
  "storage.google.imports.purge",
  "storage.microsoft.imports.purge",
]);
const MAX_BATCH_SIZE = 250;

function validateDeletionIntent(intent) {
  if (!intent || typeof intent !== "object" || Array.isArray(intent) ||
      typeof intent.eventId !== "string" || !intent.eventId.trim() ||
      typeof intent.organizationId !== "string" || !intent.organizationId.trim() ||
      typeof intent.actorId !== "string" || !intent.actorId.trim() ||
      !EVENT_TYPES.has(intent.type) ||
      typeof intent.targetId !== "string" || !intent.targetId.trim()) {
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
  });
}

async function appendDeletionIntent({ journal, intent }) {
  if (!journal || typeof journal.append !== "function") {
    throw new TypeError("An independent durable deletion journal is required.");
  }
  const event = validateDeletionIntent(intent);
  const result = await journal.append(event, event.eventId);
  if (!result || !Number.isSafeInteger(result.position) || result.position < 1) {
    throw new Error("Deletion journal did not return a valid durable position.");
  }
  return { eventId: event.eventId, position: result.position };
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
  for (;;) {
    const page = await journal.readAfter(cursor, batchSize);
    if (!page || !Array.isArray(page.events)) {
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
      const normalized = validateDeletionIntent(event);
      await applyDeletion(normalized);
      await journal.markApplied(event.eventId, {
        position: event.position,
        appliedAt: new Date().toISOString(),
      });
      cursor = event.position;
      applied += 1;
    }
    if (!page.hasMore) return { applied, lastPosition: cursor };
  }
}

module.exports = { appendDeletionIntent, replayDeletionIntents, validateDeletionIntent };
