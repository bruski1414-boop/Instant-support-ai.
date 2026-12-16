"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

if (process.env.CI !== "true" || process.env.VEYRA_TENANT_TEST_DATABASE !== "true") {
  throw new Error("Refusing to apply retention roles or test data outside the dedicated CI database.");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false" ? false : undefined,
  max: 1,
  connectionTimeoutMillis: 10000,
});

async function run() {
  const migration = fs.readFileSync(path.join(__dirname, "..", "migrations", "001_scheduled_conversation_retention.sql"), "utf8");
  const verification = fs.readFileSync(path.join(__dirname, "test-retention-runner.sql"), "utf8");
  // Applying twice verifies that the operator migration is safe to re-run.
  await pool.query(migration);
  await pool.query(migration);
  await pool.query(verification);
  process.stdout.write("Restricted scheduled retention PostgreSQL tests passed.\n");
}

run()
  .catch((error) => {
    process.stderr.write("Retention runner PostgreSQL test failed: " + String(error?.message || "unknown error") + "\n");
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
