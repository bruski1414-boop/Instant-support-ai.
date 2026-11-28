"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_ATTEMPTS,
  enqueueBookingNotification,
  processBookingNotificationOutbox,
  getBookingNotificationHealth,
  retryDeadLetterBookingNotification
} = require("../booking-notification-outbox");

test("enqueue is idempotent per hotel and booking", async () => {
  const calls = [];
  const db = { async query(sql, params) {
    calls.push({ sql, params });
    return { rowCount: 0, rows: [] };
  } };
  const result = await enqueueBookingNotification(db, "hotel-a", "booking-a");
  assert.deepEqual(result, { enqueued: false, notification: null });
  assert.match(calls[0].sql, /ON CONFLICT\(organization_id,booking_id,event_type\) DO NOTHING/);
  assert.deepEqual(calls[0].params, ["hotel-a", "booking-a"]);
});

test("worker claims a tenant-scoped job and marks successful delivery", async () => {
  const calls = [];
  let claimed = false;
  const db = { async query(sql, params) {
    calls.push({ sql, params });
    if (sql.startsWith("WITH candidate")) {
      if (claimed) return { rows: [] };
      claimed = true;
      return { rows: [{ id: "outbox-1", organization_id: "hotel-a", booking_id: "booking-a", attempts: 1 }] };
    }
    return { rowCount: 1, rows: [] };
  } };
  const result = await processBookingNotificationOutbox({
    db, organizationId: "hotel-a",
    deliver: async job => {
      assert.equal(job.booking_id, "booking-a");
      return { configured: true, delivered: true, status: "delivered" };
    }
  });
  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, "delivered");
  assert.match(calls[0].sql, /FOR UPDATE SKIP LOCKED/);
  assert.equal(calls[0].params[2], "hotel-a");
  assert.match(calls[1].sql, /status='delivered'/);
  assert.match(calls[1].sql, /lease_token=\$2/);
});

test("failed delivery is rescheduled with backoff instead of discarded", async () => {
  const calls = [];
  let claimed = false;
  const db = { async query(sql, params) {
    calls.push({ sql, params });
    if (sql.startsWith("WITH candidate")) {
      if (claimed) return { rows: [] };
      claimed = true;
      return { rows: [{ id: "outbox-2", organization_id: "hotel-a", booking_id: "booking-b", attempts: 2 }] };
    }
    return { rowCount: 1, rows: [] };
  } };
  const result = await processBookingNotificationOutbox({
    db, organizationId: "hotel-a", deliver: async () => ({ delivered: false, status: "failed" })
  });
  assert.equal(result.results[0].status, "pending");
  assert.equal(result.results[0].retryInSeconds, 120);
  assert.match(calls[1].sql, /next_attempt_at=now\(\)/);
  assert.equal(calls[1].params[1], "pending");
  assert.equal(calls[1].params[3], "webhook_delivery_failed");
});

test("exhausted jobs move to dead letter for staff investigation", async () => {
  let claimed = false;
  const calls = [];
  const db = { async query(sql, params) {
    calls.push({ sql, params });
    if (sql.startsWith("WITH candidate")) {
      if (claimed) return { rows: [] };
      claimed = true;
      return { rows: [{ id: "outbox-3", organization_id: "hotel-a", booking_id: "booking-c", attempts: MAX_ATTEMPTS }] };
    }
    return { rowCount: 1, rows: [] };
  } };
  const result = await processBookingNotificationOutbox({
    db, deliver: async () => ({ delivered: false, status: "failed" })
  });
  assert.equal(result.results[0].status, "dead_letter");
  assert.equal(calls[1].params[1], "dead_letter");
});

test("health query is scoped to one hotel and returns only safe retry diagnostics", async () => {
  let captured;
  const safeIssue = {
    id: "notification-1",
    booking_id: "booking-1",
    status: "dead_letter",
    attempts: 8,
    last_error_code: "webhook_delivery_failed"
  };
  const db = { async query(sql, params) {
    captured = { sql, params };
    return { rows: [{
      pending: 1, processing: 0, delivered: 3, failed: 1,
      recent_issues: [safeIssue]
    }] };
  } };
  const result = await getBookingNotificationHealth(db, "hotel-a");
  assert.equal(result.pending, 1);
  assert.equal(result.recent_issues[0].last_error_code, "webhook_delivery_failed");
  assert.deepEqual(captured.params, ["hotel-a"]);
  assert.match(captured.sql, /WHERE organization_id=\$1/);
  assert.match(captured.sql, /status='dead_letter'/);
  assert.match(captured.sql, /lease_expires_at<now\(\)/, "expired processing leases should be visible for staff investigation");
  assert.match(captured.sql, /LIMIT 10/);
  assert.doesNotMatch(captured.sql, /guest_name|guest_phone|payment_provider_payment_id/);
});

test("worker rejects oversized batches", async () => {
  await assert.rejects(
    () => processBookingNotificationOutbox({ db: { query: async () => ({ rows: [] }) }, deliver: async () => ({}), batchSize: 21 }),
    RangeError
  );
});


test("worker can reclaim an expired processing lease after a crashed worker", async () => {
  const calls = [];
  let reclaimed = false;
  const db = { async query(sql, params) {
    calls.push({ sql, params });
    if (sql.startsWith("WITH candidate")) {
      assert.match(sql, /status='processing' AND lease_expires_at<now\(\)/,
        "expired processing leases must be eligible for recovery");
      assert.match(sql, /status='processing',attempts=o\.attempts\+1/,
        "reclaiming a lease must atomically increment the attempt count");
      assert.match(sql, /lease_token=gen_random_uuid\(\)/, "each claim receives a new fencing token");
      assert.match(sql, /lease_expires_at=now\(\)/,
        "the recovered job must receive a fresh lease");
      if (reclaimed) return { rows: [] };
      reclaimed = true;
      return { rows: [{
        id: "outbox-expired-lease",
        organization_id: "hotel-a",
        booking_id: "booking-after-worker-crash",
        attempts: 2
      }] };
    }
    return { rowCount: 1, rows: [] };
  } };

  const delivered = [];
  const result = await processBookingNotificationOutbox({
    db,
    organizationId: "hotel-a",
    deliver: async job => {
      delivered.push(job);
      return { delivered: true, status: "delivered" };
    }
  });

  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, "delivered");
  assert.equal(delivered[0].id, "outbox-expired-lease");
  assert.equal(delivered[0].attempts, 2);
  assert.match(calls[1].sql, /status='delivered'/);
});

test("worker reports lease_lost when another worker has reclaimed the job", async () => {
  let claimed = false;
  const db = { async query(sql) {
    if (sql.startsWith("WITH candidate")) {
      if (claimed) return { rows: [] };
      claimed = true;
      return { rows: [{
        id: "outbox-stale",
        organization_id: "hotel-a",
        booking_id: "booking-stale",
        attempts: 1,
        lease_token: "old-lease-token"
      }] };
    }
    return { rowCount: 0, rows: [] };
  } };
  const result = await processBookingNotificationOutbox({
    db,
    deliver: async () => ({ delivered: true, status: "delivered" })
  });
  assert.equal(result.results[0].status, "lease_lost");
});


test("manual dead-letter retry is tenant-scoped, audited and preserves the notification identity", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("UPDATE staff_booking_notification_outbox")) {
        return {
          rowCount: 1,
          rows: [{ id: "notification-9", booking_id: "booking-9", status: "pending", attempts: 0 }]
        };
      }
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const db = { async connect() { return client; } };
  const result = await retryDeadLetterBookingNotification(db, {
    organizationId: "hotel-a",
    notificationId: "notification-9",
    actorUserId: "owner-a"
  });
  assert.deepEqual(result, {
    id: "notification-9", booking_id: "booking-9", status: "pending", attempts: 0
  });
  assert.equal(calls[0].sql, "BEGIN");
  assert.match(calls[1].sql, /WHERE id=\$1 AND organization_id=\$2 AND status='dead_letter'/);
  assert.match(calls[1].sql, /attempts=0/);
  assert.match(calls[1].sql, /lease_expires_at=NULL,lease_token=NULL/);
  assert.equal(calls[1].params[0], "notification-9");
  assert.equal(calls[1].params[1], "hotel-a");
  assert.match(calls[2].sql, /booking\.notification_retry_requested/);
  assert.deepEqual(calls[2].params, ["hotel-a", "owner-a", "notification-9"]);
  assert.equal(calls[3].sql, "COMMIT");
  assert.equal(calls[4].sql, "RELEASE");
});

test("manual retry does not reveal or modify a notification outside the hotel or outside dead letter", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("UPDATE staff_booking_notification_outbox")) return { rowCount: 0, rows: [] };
      return { rowCount: 0, rows: [] };
    },
    release() {}
  };
  const result = await retryDeadLetterBookingNotification(
    { connect: async () => client },
    { organizationId: "hotel-b", notificationId: "hotel-a-notification", actorUserId: "owner-b" }
  );
  assert.equal(result, null);
  assert.equal(calls[0].sql, "BEGIN");
  assert.match(calls[1].sql, /organization_id=\$2 AND status='dead_letter'/);
  assert.equal(calls[2].sql, "ROLLBACK");
  assert.equal(calls.length, 3, "no audit row is written when no tenant-owned dead-letter row is changed");
});

test("manual retry rolls back the queue update if its audit record cannot be written", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.startsWith("UPDATE staff_booking_notification_outbox")) {
        return { rowCount: 1, rows: [{ id: "notification-10" }] };
      }
      if (sql.startsWith("INSERT INTO audit_logs")) throw new Error("audit unavailable");
      return { rowCount: 1, rows: [] };
    },
    release() {}
  };
  await assert.rejects(
    () => retryDeadLetterBookingNotification(
      { connect: async () => client },
      { organizationId: "hotel-a", notificationId: "notification-10", actorUserId: "owner-a" }
    ),
    /audit unavailable/
  );
  assert.equal(calls.at(-1), "ROLLBACK");
});
