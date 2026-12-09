const { Pool } = require("pg");

async function runRetentionCleanup({
  env = process.env,
  poolFactory = (config) => new Pool(config),
  logger = console,
} = {}) {
  if (!env.RETENTION_DATABASE_URL) {
    throw new Error("RETENTION_DATABASE_URL is required; use a dedicated restricted retention-runner credential.");
  }
  const pool = poolFactory({
    connectionString: env.RETENTION_DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 5000,
    // Bound a stuck maintenance query and make the connection identifiable
    // in PostgreSQL activity views without including tenant or guest data.
    statement_timeout: 120000,
    query_timeout: 130000,
    lock_timeout: 10000,
    application_name: "veyra-retention-cleanup",
    ...(env.DATABASE_SSL === "true" ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  try {
    const result = await pool.query("SELECT processed_tenants, deleted_conversations FROM public.run_conversation_retention_cleanup()");
    const summary = result.rows[0];
    if (!summary || !Number.isInteger(Number(summary.processed_tenants)) || !Number.isInteger(Number(summary.deleted_conversations))) {
      throw new Error("Retention cleanup returned an invalid summary.");
    }
    logger.info("Veyra scheduled retention cleanup completed.", {
      processedTenants: Number(summary.processed_tenants),
      deletedConversations: Number(summary.deleted_conversations),
    });
    return {
      processedTenants: Number(summary.processed_tenants),
      deletedConversations: Number(summary.deleted_conversations),
    };
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runRetentionCleanup().catch((error) => {
    // Never print connection strings or database error details.
    process.stderr.write("Veyra scheduled retention cleanup failed: " + String(error?.message || "unknown error").replace(/RETENTION_DATABASE_URL.*/i, "RETENTION_DATABASE_URL is required.") + "\n");
    process.exitCode = 1;
  });
}

module.exports = { runRetentionCleanup };
