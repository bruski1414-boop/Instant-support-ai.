"use strict";

function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + stableJson(value[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value);
}

function safePosition(value, allowZero = false) {
  const position = Number(value);
  if (!Number.isSafeInteger(position) || position < (allowZero ? 0 : 1)) {
    throw new Error("Deletion journal position is outside the safe integer range.");
  }
  return position;
}

function createPostgresDeletionJournal({ pool, schema = "veyra_deletion_journal" }) {
  if (!pool || typeof pool.connect !== "function" ||
      typeof schema !== "string" || !/^[a-z][a-z0-9_]{0,48}$/.test(schema)) {
    throw new TypeError("A PostgreSQL pool and a safe journal schema name are required.");
  }
  const table = name => '"' + schema + '"."' + name + '"';

  async function initialize() {
    await pool.query('CREATE SCHEMA IF NOT EXISTS "' + schema + '"');
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table("events")} (
      event_id TEXT PRIMARY KEY,
      position BIGINT NOT NULL UNIQUE CHECK (position > 0),
      event JSONB NOT NULL,
      applied_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table("counter")} (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      next_position BIGINT NOT NULL CHECK (next_position > 0)
    )`);
    await pool.query(`INSERT INTO ${table("counter")}(singleton,next_position)
      VALUES(TRUE,1) ON CONFLICT(singleton) DO NOTHING`);
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table("restore_receipts")} (
      restore_id TEXT NOT NULL,
      event_id TEXT NOT NULL REFERENCES ${table("events")}(event_id) ON DELETE RESTRICT,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(restore_id,event_id)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table("restore_watermarks")} (
      restore_id TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  }

  async function append(event, idempotencyKey) {
    if (!event || typeof event !== "object" || typeof event.eventId !== "string" ||
        !event.eventId || event.eventId !== idempotencyKey) {
      throw new TypeError("Deletion journal event and idempotency key must match.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL synchronous_commit = on");
      const counter = await client.query(
        `SELECT next_position FROM ${table("counter")} WHERE singleton=TRUE FOR UPDATE`,
      );
      if (counter.rowCount !== 1) throw new Error("Deletion journal counter is not initialized.");
      const existing = await client.query(
        `SELECT position,event FROM ${table("events")} WHERE event_id=$1`,
        [idempotencyKey],
      );
      if (existing.rowCount) {
        if (stableJson(existing.rows[0].event) !== stableJson(event)) {
          throw new Error("Deletion journal idempotency key was reused with different event content.");
        }
        const receipt = { position: safePosition(existing.rows[0].position), durable: true };
        await client.query("COMMIT");
        return receipt;
      }
      const position = safePosition(counter.rows[0].next_position);
      if (position >= Number.MAX_SAFE_INTEGER) throw new Error("Deletion journal position capacity reached.");
      await client.query(
        `INSERT INTO ${table("events")}(event_id,position,event) VALUES($1,$2,$3::jsonb)`,
        [event.eventId, position, JSON.stringify(event)],
      );
      await client.query(
        `UPDATE ${table("counter")} SET next_position=$1 WHERE singleton=TRUE`,
        [position + 1],
      );
      await client.query("COMMIT");
      return { position, durable: true };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function readAfter(afterPosition, limit, throughPosition) {
    if (!Number.isSafeInteger(afterPosition) || afterPosition < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 250 ||
        (throughPosition !== undefined &&
          (!Number.isSafeInteger(throughPosition) || throughPosition < afterPosition))) {
      throw new TypeError("Deletion journal read cursor or page size is invalid.");
    }
    const bounded = throughPosition !== undefined;
    const result = await pool.query(
      bounded
        ? `SELECT position,event FROM ${table("events")}
            WHERE position>$1 AND position<=$2 ORDER BY position ASC LIMIT $3`
        : `SELECT position,event FROM ${table("events")}
            WHERE position>$1 ORDER BY position ASC LIMIT $2`,
      bounded ? [afterPosition, throughPosition, limit + 1] : [afterPosition, limit + 1],
    );
    const hasMore = result.rows.length > limit;
    const events = result.rows.slice(0, limit).map(row => ({
      ...row.event,
      position: safePosition(row.position),
    }));
    return { events, hasMore };
  }

  async function markApplied(eventId, receipt) {
    if (typeof eventId !== "string" || !eventId ||
        !receipt || !Number.isSafeInteger(receipt.position) || receipt.position < 1 ||
        typeof receipt.appliedAt !== "string" || !Number.isFinite(Date.parse(receipt.appliedAt))) {
      throw new TypeError("Deletion journal application receipt is invalid.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL synchronous_commit = on");
      const found = await client.query(
        `SELECT position,applied_at FROM ${table("events")} WHERE event_id=$1 FOR UPDATE`,
        [eventId],
      );
      if (found.rowCount !== 1 || safePosition(found.rows[0].position) !== receipt.position) {
        throw new Error("Deletion journal application receipt does not match a stored intent.");
      }
      const result = await client.query(
        `UPDATE ${table("events")} SET applied_at=COALESCE(applied_at,$2::timestamptz)
          WHERE event_id=$1 RETURNING position,applied_at`,
        [eventId, receipt.appliedAt],
      );
      await client.query("COMMIT");
      return {
        durable: true,
        position: safePosition(result.rows[0].position),
        appliedAt: new Date(result.rows[0].applied_at).toISOString(),
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function getHead() {
    const result = await pool.query(
      `SELECT next_position FROM ${table("counter")} WHERE singleton=TRUE`,
    );
    if (result.rowCount !== 1) throw new Error("Deletion journal counter is not initialized.");
    return { position: safePosition(Number(result.rows[0].next_position) - 1, true) };
  }

  async function verifyContinuity(fromPosition, throughPosition) {
    if (!Number.isSafeInteger(fromPosition) || fromPosition < 0 ||
        !Number.isSafeInteger(throughPosition) || throughPosition < fromPosition) {
      throw new TypeError("Deletion journal continuity range is invalid.");
    }
    const [head, count] = await Promise.all([
      getHead(),
      pool.query(
        `SELECT count(*)::bigint AS count FROM ${table("events")}
          WHERE position>$1 AND position<=$2`,
        [fromPosition, throughPosition],
      ),
    ]);
    const expected = throughPosition - fromPosition;
    return {
      valid: head.position >= throughPosition && Number(count.rows[0].count) === expected,
      fromPosition,
      throughPosition,
      headPosition: head.position,
    };
  }

  async function recordRestoreReceipt(restoreId, eventId, payload) {
    if (typeof restoreId !== "string" || !restoreId.trim() || restoreId.length > 200 ||
        typeof eventId !== "string" || !eventId ||
        !payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new TypeError("Restore receipt context is invalid.");
    }
    const position = payload.position ?? payload.journalPosition;
    if (!Number.isSafeInteger(position) || position < 1 ||
        (payload.restoreId !== undefined && payload.restoreId !== restoreId) ||
        (payload.eventId !== undefined && payload.eventId !== eventId)) {
      throw new TypeError("Restore receipt payload does not match its identifiers.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL synchronous_commit = on");
      const event = await client.query(
        `SELECT position FROM ${table("events")} WHERE event_id=$1 FOR UPDATE`,
        [eventId],
      );
      if (event.rowCount !== 1 || safePosition(event.rows[0].position) !== position) {
        throw new Error("Restore receipt does not match a stored journal event.");
      }
      await client.query(
        `INSERT INTO ${table("restore_receipts")}(restore_id,event_id,payload)
          VALUES($1,$2,$3::jsonb) ON CONFLICT(restore_id,event_id) DO NOTHING`,
        [restoreId, eventId, JSON.stringify(payload)],
      );
      const stored = await client.query(
        `SELECT payload FROM ${table("restore_receipts")} WHERE restore_id=$1 AND event_id=$2`,
        [restoreId, eventId],
      );
      if (stableJson(stored.rows[0].payload) !== stableJson(payload)) {
        throw new Error("Restore receipt cannot be rebound to different content.");
      }
      await client.query("COMMIT");
      return { durable: true, restoreId, eventId, position };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function recordRestoreWatermark(restoreId, watermark) {
    if (typeof restoreId !== "string" || !restoreId.trim() || restoreId.length > 200 ||
        !watermark || typeof watermark !== "object" || Array.isArray(watermark) ||
        !Number.isSafeInteger(watermark.journalPosition) || watermark.journalPosition < 0) {
      throw new TypeError("Restore watermark is invalid.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL synchronous_commit = on");
      await client.query(
        `INSERT INTO ${table("restore_watermarks")}(restore_id,payload)
          VALUES($1,$2::jsonb) ON CONFLICT(restore_id) DO NOTHING`,
        [restoreId, JSON.stringify(watermark)],
      );
      const stored = await client.query(
        `SELECT payload FROM ${table("restore_watermarks")} WHERE restore_id=$1 FOR UPDATE`,
        [restoreId],
      );
      if (stableJson(stored.rows[0].payload) !== stableJson(watermark)) {
        throw new Error("Restore watermark cannot be rebound to different content.");
      }
      await client.query("COMMIT");
      return { durable: true, restoreId, watermark: stored.rows[0].payload };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function writeBarrier({ backupId, createdAt }) {
    if (typeof backupId !== "string" || !backupId.trim() ||
        backupId.length > 184 || backupId.trim() !== backupId ||
        typeof createdAt !== "string" || createdAt.length !== 24 ||
        !createdAt.endsWith("Z") || !Number.isFinite(Date.parse(createdAt)) ||
        new Date(createdAt).toISOString() !== createdAt) {
      throw new TypeError("Backup journal barrier is invalid.");
    }
    const eventId = "backup-barrier:" + backupId;
    const event = {
      schemaVersion: 1,
      eventId,
      organizationId: "system",
      actorId: "system",
      type: "backup.barrier",
      targetId: backupId,
      requestedAt: createdAt,
    };
    const appended = await append(event, eventId);
    const receipt = await markApplied(eventId, {
      position: appended.position,
      appliedAt: createdAt,
    });
    if (!receipt || receipt.durable !== true) {
      throw new Error("Backup barrier application receipt was not durable.");
    }
    return appended;
  }

  return {
    initialize,
    append,
    readAfter,
    markApplied,
    getHead,
    verifyContinuity,
    recordRestoreReceipt,
    recordRestoreWatermark,
    writeBarrier,
  };
}

module.exports = { createPostgresDeletionJournal };
