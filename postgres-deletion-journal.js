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

function safePosition(value) {
  const position = Number(value);
  if (!Number.isSafeInteger(position) || position < 1) {
    throw new Error("Deletion journal position is outside the safe integer range.");
  }
  return position;
}

function createPostgresDeletionJournal({ pool, schema = "veyra_deletion_journal" }) {
  if (!pool || typeof pool.connect !== "function" ||
      typeof schema !== "string" || !/^[a-z][a-z0-9_]{0,48}$/.test(schema)) {
    throw new TypeError("A PostgreSQL pool and a safe journal schema name are required.");
  }
  const table = (name) => '"' + schema + '"."' + name + '"';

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
      const existing = await client.query(
        `SELECT position,event FROM ${table("events")} WHERE event_id=$1 FOR UPDATE`,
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
      const counter = await client.query(
        `SELECT next_position FROM ${table("counter")} WHERE singleton=TRUE FOR UPDATE`,
      );
      if (counter.rowCount !== 1) throw new Error("Deletion journal counter is not initialized.");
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

  async function readAfter(afterPosition, limit) {
    if (!Number.isSafeInteger(afterPosition) || afterPosition < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 250) {
      throw new TypeError("Deletion journal read cursor or page size is invalid.");
    }
    const result = await pool.query(
      `SELECT position,event FROM ${table("events")} WHERE position>$1 ORDER BY position ASC LIMIT $2`,
      [afterPosition, limit + 1],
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

  return { initialize, append, readAfter, markApplied };
}

module.exports = { createPostgresDeletionJournal };
