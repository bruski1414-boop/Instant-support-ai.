"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { runRetentionCleanup } = require("./retention-cleanup");

test("retention runner uses a restricted single-connection database client", async () => {
  let config;
  let ended = false;
  let logged;
  const result = await runRetentionCleanup({
    env: { RETENTION_DATABASE_URL: "postgres://restricted.invalid/db", DATABASE_SSL: "true" },
    poolFactory(value) {
      config = value;
      return {
        async query(sql) {
          assert.match(sql, /run_conversation_retention_cleanup/);
          return { rows: [{ processed_tenants: 3, deleted_conversations: "7" }] };
        },
        async end() { ended = true; },
      };
    },
    logger: { info(message, summary) { logged = { message, summary }; } },
  });
  assert.deepEqual(result, { processedTenants: 3, deletedConversations: 7 });
  assert.equal(config.max, 1);
  assert.equal(config.connectionTimeoutMillis, 10000);
  assert.equal(config.statement_timeout, 120000);
  assert.equal(config.query_timeout, 130000);
  assert.equal(config.lock_timeout, 10000);
  assert.equal(config.application_name, "veyra-retention-cleanup");
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
  assert.equal(ended, true);
  assert.deepEqual(logged.summary, result);
  assert.equal(JSON.stringify(logged).includes("restricted.invalid"), false);
});

test("retention runner requires a dedicated database URL before creating a pool", async () => {
  let created = false;
  await assert.rejects(
    () => runRetentionCleanup({
      env: {},
      poolFactory() { created = true; throw new Error("should not be called"); },
    }),
    /RETENTION_DATABASE_URL is required/,
  );
  assert.equal(created, false);
  await assert.rejects(
    () => runRetentionCleanup({
      env: {
        RETENTION_DATABASE_URL: "postgres://same.invalid/db",
        DATABASE_URL: "postgres://same.invalid/db",
      },
      poolFactory() { created = true; throw new Error("should not be called"); },
    }),
    /separate restricted database login/,
  );
  assert.equal(created, false);
});

test("retention runner closes its pool when the summary is invalid", async () => {
  let ended = false;
  await assert.rejects(
    () => runRetentionCleanup({
      env: { RETENTION_DATABASE_URL: "postgres://restricted.invalid/db" },
      poolFactory() {
        return {
          async query() { return { rows: [{ processed_tenants: -1, deleted_conversations: "NaN" }] }; },
          async end() { ended = true; },
        };
      },
      logger: { info() {} },
    }),
    /invalid summary/,
  );
  assert.equal(ended, true);
});

test("retention runner closes its pool when the database query fails", async () => {
  let ended = false;
  await assert.rejects(
    () => runRetentionCleanup({
      env: { RETENTION_DATABASE_URL: "postgres://restricted.invalid/db" },
      poolFactory() {
        return {
          async query() { throw new Error("synthetic database failure"); },
          async end() { ended = true; },
        };
      },
    }),
    /synthetic database failure/,
  );
  assert.equal(ended, true);
});
