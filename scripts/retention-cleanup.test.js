const test = require("node:test");
const assert = require("node:assert/strict");
const { runRetentionCleanup } = require("./retention-cleanup");

test("retention cleanup requires a dedicated database credential", async () => {
  await assert.rejects(() => runRetentionCleanup({ env: {}, poolFactory() { throw new Error("must not connect"); } }), /RETENTION_DATABASE_URL is required/);
});

test("retention cleanup uses one restricted connection, calls only the maintenance function, and closes the pool", async () => {
  const calls = [];
  let ended = false;
  const result = await runRetentionCleanup({
    env: { RETENTION_DATABASE_URL: "postgres://synthetic.invalid/retention", DATABASE_SSL: "true" },
    logger: { info(message, details) { calls.push({ message, details }); } },
    poolFactory(config) {
      assert.equal(config.max, 1);
      assert.equal(config.connectionTimeoutMillis, 10000);
      assert.equal(config.statement_timeout, 120000);
      assert.equal(config.query_timeout, 130000);
      assert.equal(config.lock_timeout, 10000);
      assert.equal(config.application_name, "veyra-retention-cleanup");
      assert.deepEqual(config.ssl, { rejectUnauthorized: true });
      return {
        async query(sql) {
          calls.push(sql);
          assert.equal(sql, "SELECT processed_tenants, deleted_conversations FROM public.run_conversation_retention_cleanup()");
          return { rows: [{ processed_tenants: 3, deleted_conversations: 7 }] };
        },
        async end() { ended = true; },
      };
    },
  });
  assert.deepEqual(result, { processedTenants: 3, deletedConversations: 7 });
  assert.equal(ended, true);
  assert.equal(calls.length, 2);
});

test("retention cleanup rejects malformed summaries and still closes the pool", async () => {
  let ended = false;
  await assert.rejects(() => runRetentionCleanup({
    env: { RETENTION_DATABASE_URL: "postgres://synthetic.invalid/retention" },
    logger: { info() {} },
    poolFactory: () => ({
      async query() { return { rows: [{ processed_tenants: "many", deleted_conversations: 1 }] }; },
      async end() { ended = true; },
    }),
  }), /invalid summary/i);
  assert.equal(ended, true);
});
