"use strict";

const { Pool } = require("pg");

async function runRetentionCleanup({
  env = process.env,
  poolFactory = (config) => new Pool(config),
  logger = console,
} = {}) {
  if (!env.RETENTION_DATABASE_URL) {
    throw new Error("RETENTION_DATABASE_URL is required; use a dedicated restricted retention-runner credential.");
  }
  if (env.DATABASE_URL && env.RETENTION_DATABASE_URL === env.DATABASE_URL) {
    throw new Error("Retention cleanup must use a separate restricted database login, not the web application's DATABASE_URL.");
  }

  const pool = poolFactory({
    connectionString: env.RETENTION_DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 5000,
    statement_timeout: 120000,
    query_timeout: 130000,
    lock_timeout: 10000,
    application_name: "veyra-retention-cleanup",
    ...(env.DATABASE_SSL === "true" ? { ssl: { rejectUnauthorized: true } } : {}),
  });

  try {
    const result = await pool.query(
      "SELECT processed_tenants, deleted_conversations FROM public.run_conversation_retention_cleanup()",
    );
    const summary = result.rows[0];
    const processedTenants = Number(summary?.processed_tenants);
    const deletedConversations = Number(summary?.deleted_conversations);
    if (!Number.isSafeInteger(processedTenants) || processedTenants < 0 ||
        !Number.isSafeInteger(deletedConversations) || deletedConversations < 0) {
      throw new Error("Retention cleanup returned an invalid summary.");
    }
    logger.info("Veyra scheduled retention cleanup completed.", {
      processedTenants,
      deletedConversations,
    });
    return { processedTenants, deletedConversations };
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runRetentionCleanup().catch(() => {
    // Never print connection strings, SQL errors, guest data or provider details.
    process.stderr.write("Veyra scheduled retention cleanup failed. Check the runner configuration and database logs.\n");
    process.exitCode = 1;
  });
}

module.exports = { runRetentionCleanup };
