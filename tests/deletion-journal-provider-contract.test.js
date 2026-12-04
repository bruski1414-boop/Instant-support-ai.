"use strict";

const path = require("node:path");
const test = require("node:test");
const { registerDeletionJournalProviderContract } = require("./deletion-journal-provider.contract");

const adapterPath = process.env.VEYRA_DELETION_JOURNAL_TEST_ADAPTER;

if (!adapterPath) {
  test("independent journal provider contract (not configured)", {
    skip: "Set VEYRA_DELETION_JOURNAL_TEST_ADAPTER to an approved isolated test-adapter module.",
  }, () => {});
} else {
  const adapter = require(path.resolve(adapterPath));
  registerDeletionJournalProviderContract({
    test,
    createIsolatedJournal: adapter.createIsolatedJournal,
  });
}
