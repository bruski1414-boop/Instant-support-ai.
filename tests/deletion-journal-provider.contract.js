"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

function makeEvent(namespace, suffix) {
  return {
    schemaVersion: 1,
    eventId: namespace + ":" + suffix,
    organizationId: "contract-hotel-" + namespace,
    actorId: "contract-operator",
    type: "conversation.delete",
    targetId: "contract-conversation-" + suffix,
    requestedAt: "2026-12-04T00:00:00.000Z",
  };
}

function registerDeletionJournalProviderContract({ test, createIsolatedJournal }) {
  if (typeof test !== "function" || typeof createIsolatedJournal !== "function") {
    throw new TypeError("Provider contract requires a test function and isolated journal factory.");
  }

  test("provider contract: append is durable, immediately readable and idempotent", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      assert.equal(typeof journal?.append, "function");
      assert.equal(typeof journal?.readAfter, "function");
      assert.equal(typeof journal?.markApplied, "function");
      const event = makeEvent(namespace, "retry");
      const first = await journal.append(event, event.eventId);
      assert.equal(first?.durable, true, "append must confirm durable persistence");
      assert.ok(Number.isSafeInteger(first.position) && first.position > 0);
      const retry = await journal.append({ ...event }, event.eventId);
      assert.deepEqual(retry, first, "retry must return the original logical position");
      const conflicting = { ...event, targetId: "mutated-after-append" };
      await assert.rejects(
        journal.append(conflicting, event.eventId),
        error => error instanceof Error,
        "provider must reject attempts to alter an acknowledged event",
      );
      const page = await journal.readAfter(first.position - 1, 10);
      assert.equal(page.hasMore, false);
      assert.equal(page.events.length, 1);
      assert.equal(page.events[0].eventId, event.eventId);
      assert.equal(page.events[0].position, first.position);
      assert.equal(page.events[0].requestedAt, event.requestedAt);
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: concurrent retries with the same idempotency key return one durable position", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      const event = makeEvent(namespace, "concurrent-retry");
      const [first, retry] = await Promise.all([
        journal.append(event, event.eventId),
        journal.append({ ...event }, event.eventId),
      ]);
      assert.deepEqual(retry, first,
        "concurrent retries must resolve to the same durable position");
      const page = await journal.readAfter(first.position - 1, 10);
      assert.equal(page.events.length, 1, "one logical event must be stored for one idempotency key");
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: an idempotency-key collision with different content is rejected", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      const event = makeEvent(namespace, "collision");
      const first = await journal.append(event, event.eventId);
      assert.equal(first?.durable, true);
      await assert.rejects(
        journal.append({ ...event, targetId: "different-target" }, event.eventId),
        error => error instanceof Error,
        "provider must reject reuse of an idempotency key for different event content",
      );
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: concurrent appends receive unique ordered positions and replay pages are bounded", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      const events = ["one", "two", "three"].map(suffix => makeEvent(namespace, suffix));
      const receipts = await Promise.all(events.map(event => journal.append(event, event.eventId)));
      for (const receipt of receipts) {
        assert.equal(receipt?.durable, true);
        assert.ok(Number.isSafeInteger(receipt.position) && receipt.position > 0);
      }
      const positions = receipts.map(receipt => receipt.position);
      assert.equal(new Set(positions).size, positions.length, "concurrent appends must not share a position");
      const sorted = [...positions].sort((a, b) => a - b);
      assert.deepEqual(sorted, [sorted[0], sorted[0] + 1, sorted[0] + 2],
        "positions in an isolated stream must be contiguous");
      const page = await journal.readAfter(sorted[0] - 1, 2);
      assert.ok(page.events.length <= 2);
      assert.equal(page.events.length, 2);
      assert.equal(page.hasMore, true, "provider must signal that another page exists");
      assert.deepEqual(page.events.map(item => item.position), sorted.slice(0, 2));
      const nextPage = await journal.readAfter(page.events.at(-1).position, 2);
      assert.deepEqual(nextPage.events.map(item => item.position), sorted.slice(2));
      assert.equal(nextPage.hasMore, false);
      const all = await journal.readAfter(sorted[0] - 1, 10);
      assert.deepEqual(all.events.map(item => item.position), sorted);
      assert.equal(all.hasMore, false);
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: application receipts are durably acknowledged without changing the intent", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      const event = makeEvent(namespace, "receipt");
      const appended = await journal.append(event, event.eventId);
      assert.equal(appended?.durable, true);
      const before = await journal.readAfter(appended.position - 1, 1);
      assert.equal(before.events.length, 1);
      const receiptPayload = {
        position: appended.position,
        appliedAt: "2026-12-04T00:01:00.000Z",
      };
      const receipt = await journal.markApplied(event.eventId, receiptPayload);
      assert.equal(receipt?.durable, true, "application receipt must be durable before replay advances");
      const receiptRetry = await journal.markApplied(event.eventId, receiptPayload);
      assert.deepEqual(receiptRetry, receipt, "receipt retries must return the original durable receipt");
      const retryWithNewAttemptTime = await journal.markApplied(event.eventId, {
        ...receiptPayload,
        appliedAt: "2026-12-04T00:09:00.000Z",
      });
      assert.deepEqual(retryWithNewAttemptTime, receipt,
        "same event and position must retain the first application timestamp across retries");
      const after = await journal.readAfter(appended.position - 1, 1);
      assert.deepEqual(after.events[0], before.events[0], "markApplied must not mutate the original intent");
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: backup barriers are durable ordered journal positions", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      assert.equal(typeof journal.writeBarrier, "function");
      const input = {
        backupId: "backup-" + namespace,
        createdAt: "2026-12-04T00:02:00.000Z",
      };
      const first = await journal.writeBarrier(input);
      assert.equal(first?.durable, true);
      assert.ok(Number.isSafeInteger(first.position) && first.position > 0);
      const retry = await journal.writeBarrier(input);
      assert.deepEqual(retry, first, "backup barrier retries must retain their original position");
      await assert.rejects(
        journal.writeBarrier({ ...input, createdAt: "2026-12-04T00:03:00.000Z" }),
        error => error instanceof Error,
        "a backup ID must not be rebound to a different barrier timestamp",
      );
      const page = await journal.readAfter(first.position - 1, 10);
      assert.equal(page.events.length, 1);
      assert.equal(page.events[0].type, "backup.barrier");
      assert.equal(page.events[0].targetId, input.backupId);
      const receipt = await journal.markApplied(page.events[0].eventId, {
        position: first.position,
        appliedAt: input.createdAt,
      });
      assert.equal(receipt?.durable, true);
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: restore reads expose a stable head and verifiable contiguous interval", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      assert.equal(typeof journal.getHead, "function");
      assert.equal(typeof journal.verifyContinuity, "function");
      const firstEvent = makeEvent(namespace, "restore-one");
      const secondEvent = makeEvent(namespace, "restore-two");
      const first = await journal.append(firstEvent, firstEvent.eventId);
      const second = await journal.append(secondEvent, secondEvent.eventId);
      assert.equal(first?.durable, true);
      assert.equal(second?.durable, true);
      const head = await journal.getHead();
      assert.ok(Number.isSafeInteger(head?.position));
      assert.ok(head.position >= second.position);
      const continuity = await journal.verifyContinuity(first.position - 1, second.position);
      assert.equal(continuity?.valid, true);
      const page = await journal.readAfter(first.position - 1, 10);
      assert.deepEqual(page.events.map(event => event.position), [
        first.position, second.position,
      ]);
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: restore reads remain bounded by a captured head during concurrent appends", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      const firstEvent = makeEvent(namespace, "bounded-one");
      const secondEvent = makeEvent(namespace, "bounded-two");
      const first = await journal.append(firstEvent, firstEvent.eventId);
      const second = await journal.append(secondEvent, secondEvent.eventId);
      assert.equal(first?.durable, true);
      assert.equal(second?.durable, true);
      const capturedHead = await journal.getHead();
      assert.equal(capturedHead.position, second.position);

      const laterEvent = makeEvent(namespace, "after-captured-head");
      const later = await journal.append(laterEvent, laterEvent.eventId);
      assert.equal(later?.durable, true);
      assert.ok(later.position > capturedHead.position);

      const firstPage = await journal.readAfter(
        first.position - 1, 1, capturedHead.position,
      );
      assert.deepEqual(firstPage.events.map(event => event.position), [first.position]);
      assert.equal(firstPage.hasMore, true,
        "hasMore must describe remaining events inside the captured bound");

      const finalPage = await journal.readAfter(
        firstPage.events[0].position, 1, capturedHead.position,
      );
      assert.deepEqual(finalPage.events.map(event => event.position), [second.position]);
      assert.equal(finalPage.hasMore, false,
        "hasMore must be false once the captured head is reached");
      assert.ok(finalPage.events.every(event => event.position <= capturedHead.position),
        "restore pagination must exclude events appended after its captured head");
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: restore receipts are durable, idempotent and isolated from primary application receipts", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      assert.equal(typeof journal.recordRestoreReceipt, "function");
      const event = makeEvent(namespace, "restore-receipt");
      const appended = await journal.append(event, event.eventId);
      assert.equal(appended?.durable, true);
      const payload = {
        restoreId: "restore-" + namespace,
        position: appended.position,
        appliedAt: "2026-12-04T00:03:00.000Z",
      };
      const first = await journal.recordRestoreReceipt(
        payload.restoreId, event.eventId, payload,
      );
      assert.equal(first?.durable, true);
      const retry = await journal.recordRestoreReceipt(
        payload.restoreId, event.eventId, payload,
      );
      assert.deepEqual(retry, first);
      const primary = await journal.readAfter(appended.position - 1, 1);
      assert.deepEqual(primary.events[0], { ...event, position: appended.position },
        "restore receipt must not mutate the original event payload");
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: final restore watermark is durable and cannot be rebound", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      assert.equal(typeof journal.recordRestoreWatermark, "function");
      const restoreId = "restore-" + namespace;
      const watermark = {
        backupId: "backup-" + namespace,
        journalPosition: 25,
        verificationDigest: "sha256:contract-verification",
      };
      const first = await journal.recordRestoreWatermark(restoreId, watermark);
      assert.equal(first?.durable, true);
      const retry = await journal.recordRestoreWatermark(restoreId, watermark);
      assert.deepEqual(retry, first);
      await assert.rejects(
        journal.recordRestoreWatermark(restoreId, {
          ...watermark,
          journalPosition: watermark.journalPosition + 1,
        }),
        error => error instanceof Error,
        "restore watermark must be immutable for a restore ID",
      );
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: a restore receipt cannot be rebound to different content", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      const event = makeEvent(namespace, "restore-receipt-conflict");
      const appended = await journal.append(event, event.eventId);
      assert.equal(appended?.durable, true);
      const restoreId = "restore-" + namespace;
      const original = {
        position: appended.position,
        appliedAt: "2026-12-04T00:04:00.000Z",
      };
      const first = await journal.recordRestoreReceipt(restoreId, event.eventId, original);
      assert.equal(first?.durable, true);
      await assert.rejects(
        journal.recordRestoreReceipt(restoreId, event.eventId, {
          ...original,
          position: original.position + 1,
        }),
        error => error instanceof Error,
        "provider must reject conflicting content for an existing restore receipt",
      );
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: continuity verification rejects a missing journal position", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      assert.equal(typeof journal.verifyContinuity, "function");
      const firstEvent = makeEvent(namespace, "gap-one");
      const secondEvent = makeEvent(namespace, "gap-two");
      const first = await journal.append(firstEvent, firstEvent.eventId);
      const second = await journal.append(secondEvent, secondEvent.eventId);
      assert.equal(first?.durable, true);
      assert.equal(second?.durable, true);
      const complete = await journal.verifyContinuity(first.position - 1, second.position);
      assert.equal(complete?.valid, true,
        "the interval immediately before the first event through the second event must be complete");
      const gap = await journal.verifyContinuity(first.position, second.position + 1);
      assert.equal(gap?.valid, false,
        "an interval extending beyond the journal head must not claim the missing position was covered");
    } finally {
      await cleanup?.();
    }
  });

  test("provider contract: an application receipt cannot be rebound to another position", async () => {
    const namespace = randomUUID();
    const { journal, cleanup } = await createIsolatedJournal({ namespace });
    try {
      const event = makeEvent(namespace, "receipt-collision");
      const appended = await journal.append(event, event.eventId);
      assert.equal(appended?.durable, true);
      const first = await journal.markApplied(event.eventId, {
        position: appended.position,
        appliedAt: "2026-12-04T00:01:00.000Z",
      });
      assert.equal(first?.durable, true);
      await assert.rejects(
        journal.markApplied(event.eventId, {
          position: appended.position + 1,
          appliedAt: "2026-12-04T00:02:00.000Z",
        }),
        error => error instanceof Error,
        "provider must reject a conflicting receipt for an already-applied event",
      );
    } finally {
      await cleanup?.();
    }
  });
  test("provider contract: acknowledged intents and application receipts survive adapter reinitialization", async () => {
    const namespace = randomUUID();
    let firstCleanup;
    let reopenedCleanup;
    try {
      const firstConnection = await createIsolatedJournal({ namespace });
      firstCleanup = firstConnection.cleanup;
      const event = makeEvent(namespace, "reinitialize");
      const appended = await firstConnection.journal.append(event, event.eventId);
      assert.equal(appended?.durable, true);
      const receiptPayload = {
        position: appended.position,
        appliedAt: "2026-12-04T00:05:00.000Z",
      };
      const originalReceipt = await firstConnection.journal.markApplied(event.eventId, receiptPayload);
      assert.equal(originalReceipt?.durable, true);

      // Recreate the adapter against the same isolated namespace, as after a process restart.
      const reopenedConnection = await createIsolatedJournal({ namespace });
      reopenedCleanup = reopenedConnection.cleanup;
      const page = await reopenedConnection.journal.readAfter(appended.position - 1, 1);
      assert.equal(page.events.length, 1);
      assert.equal(page.events[0].eventId, event.eventId);
      assert.equal(page.events[0].position, appended.position);

      const retriedAppend = await reopenedConnection.journal.append({ ...event }, event.eventId);
      assert.deepEqual(retriedAppend, appended,
        "reopened adapter must return the original durable append receipt");
      const retriedApplication = await reopenedConnection.journal.markApplied(
        event.eventId, receiptPayload,
      );
      assert.deepEqual(retriedApplication, originalReceipt,
        "reopened adapter must retain the original durable application receipt");
    } finally {
      await (firstCleanup || reopenedCleanup)?.();
    }
  });
}

module.exports = { registerDeletionJournalProviderContract };
