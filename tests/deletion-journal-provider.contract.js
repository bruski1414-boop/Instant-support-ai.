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
      assert.equal(receiptRetry?.durable, true, "receipt retries must be idempotent");
      const after = await journal.readAfter(appended.position - 1, 1);
      assert.deepEqual(after.events[0], before.events[0], "markApplied must not mutate the original intent");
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
}

module.exports = { registerDeletionJournalProviderContract };
