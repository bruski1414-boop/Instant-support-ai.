"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { purgeImportedCopies } = require("../storage-import-purge");

function fakeDb({ failOnAudit = false, ids = ["doc-a", "doc-b"] } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id FROM knowledge_documents")) {
        return { rowCount: ids.length, rows: ids.map(id => ({ id })) };
      }
      if (failOnAudit && sql.startsWith("INSERT INTO audit_logs(")) {
        throw new Error("simulated audit insert failure");
      }
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return { calls, get released() { return released; }, db: { async connect() { return client; } } };
}

test("purge removes only the selected provider's imported documents and versions in one transaction", async () => {
  const fake = fakeDb();
  const result = await purgeImportedCopies({
    db: fake.db, organizationId: "hotel-a", userId: "owner-a", provider: "google",
  });
  assert.deepEqual(result, { deletedDocuments: 2, provider: "google", purged: true });
  assert.equal(fake.calls[0].sql, "BEGIN");
  assert.deepEqual(fake.calls[1].params, ["hotel-a", "storage:google"]);
  assert.deepEqual(fake.calls[2].params, ["hotel-a", "google:"]);
  assert.deepEqual(fake.calls[3].params, ["hotel-a", ["doc-a", "doc-b"]]);
  assert.deepEqual(fake.calls[4].params, ["hotel-a", ["doc-a", "doc-b"]]);
  assert.deepEqual(fake.calls[5].params, ["hotel-a", "owner-a", "storage.google.imported_copies_purged"]);
  assert.equal(fake.calls.at(-1).sql, "COMMIT");
  assert.equal(fake.released, true);
});

test("audit failure rolls back all imported-copy and version deletions", async () => {
  const fake = fakeDb({ failOnAudit: true });
  await assert.rejects(
    purgeImportedCopies({ db: fake.db, organizationId: "hotel-a", userId: "owner-a", provider: "microsoft" }),
    /simulated audit insert failure/,
  );
  const sql = fake.calls.map(call => call.sql);
  assert.ok(sql.some(statement => statement.startsWith("DELETE FROM knowledge_document_versions")));
  assert.ok(sql.some(statement => statement.startsWith("DELETE FROM knowledge_documents")));
  assert.equal(sql.includes("COMMIT"), false);
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.equal(fake.released, true);
});

test("empty provider import set is still audited without issuing broad deletes", async () => {
  const fake = fakeDb({ ids: [] });
  const result = await purgeImportedCopies({
    db: fake.db, organizationId: "hotel-b", userId: "owner-b", provider: "microsoft",
  });
  assert.deepEqual(result, { deletedDocuments: 0, provider: "microsoft", purged: true });
  assert.equal(fake.calls.some(call => call.sql.startsWith("DELETE FROM knowledge_document_versions")), false);
  assert.equal(fake.calls.some(call => call.sql.startsWith("DELETE FROM knowledge_documents")), false);
  assert.equal(fake.calls.at(-1).sql, "COMMIT");
});

test("invalid provider or missing tenant identity is rejected before database access", async () => {
  const fake = fakeDb();
  await assert.rejects(
    purgeImportedCopies({ db: fake.db, organizationId: "hotel-a", userId: "owner-a", provider: "dropbox" }),
    /context is incomplete/,
  );
  assert.equal(fake.calls.length, 0);
});
