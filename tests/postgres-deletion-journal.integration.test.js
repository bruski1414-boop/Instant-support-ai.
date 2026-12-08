"use strict";

const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const { createPostgresDeletionJournal } = require("../postgres-deletion-journal");
const { registerDeletionJournalProviderContract } = require("./deletion-journal-provider.contract");

const connectionString = process.env.VEYRA_DELETION_JOURNAL_TEST_DATABASE_URL;

if (!connectionString) {
  test("PostgreSQL deletion journal provider contract (not configured)", {
    skip: "Set VEYRA_DELETION_JOURNAL_TEST_DATABASE_URL to a dedicated disposable PostgreSQL test database.",
  }, () => {});
} else {
  const pool = new Pool({
    connectionString,
    ssl: process.env.VEYRA_DELETION_JOURNAL_TEST_DATABASE_SSL === "false"
      ? false
      : { rejectUnauthorized: false },
    max: 5,
    connectionTimeoutMillis: 5000,
  });

  registerDeletionJournalProviderContract({
    test,
    async createIsolatedJournal({ namespace }) {
      const schema = "veyra_journal_test_" + randomUUID().replace(/-/g, "").slice(0, 24);
      const journal = createPostgresDeletionJournal({ pool, schema });
      await journal.initialize();
      return {
        journal,
        async cleanup() {
          await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
        },
      };
    },
  });

  test.after(async () => {
    await pool.end();
  });
}
