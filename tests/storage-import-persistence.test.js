"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { persistImportedDocument } = require("../storage-import-persistence");

const context = {
  organizationId: "hotel-a",
  userId: "manager-a",
  provider: "microsoft",
  siteId: "site-123",
  fileId: "file-456",
  source: "microsoft:v1.synthetic",
  name: "Guest information",
  content: "Check-in begins at 3 PM.",
  sourceVersion: "etag-2",
};

function fakeDb({ existing = null, failOnAudit = false } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql === "SELECT * FROM knowledge_documents WHERE organization_id=$1 AND (source_reference=$2 OR ($3='microsoft' AND $4='' AND source_reference=$5)) FOR UPDATE") {
        return existing ? { rowCount: 1, rows: [existing] } : { rowCount: 0, rows: [] };
      }
      if (sql.startsWith("INSERT INTO knowledge_documents(")) {
        return { rowCount: 1, rows: [{
          id: "doc-new", title: context.name, approved: false,
          source_reference: context.source, source_version: context.sourceVersion,
        }] };
      }
      if (sql.startsWith("UPDATE knowledge_documents SET")) {
        return { rowCount: 1, rows: [{
          id: existing.id, title: context.name, approved: false,
          source_reference: existing.source_reference, source_version: context.sourceVersion,
        }] };
      }
      if (failOnAudit && sql.startsWith("INSERT INTO audit_logs(")) throw new Error("simulated audit insert failure");
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return {
    calls,
    get released() { return released; },
    db: { async connect() { return client; } },
  };
}

test("first storage import inserts an unapproved document and history in one transaction", async () => {
  const fake = fakeDb();
  const document = await persistImportedDocument({ ...context, db: fake.db });
  assert.equal(document.id, "doc-new");
  assert.equal(document.approved, false);
  const sql = fake.calls.map(call => call.sql);
  assert.equal(sql[0], "BEGIN");
  assert.equal(fake.calls.filter(call => call.sql.includes("pg_advisory_xact_lock")).length, 2);
  assert.deepEqual(fake.calls[1].params, [context.organizationId, "storage:microsoft"]);
  assert.deepEqual(fake.calls[2].params, [context.organizationId, "microsoft:" + context.siteId + ":" + context.fileId]);
  assert.ok(sql.some(statement => statement.startsWith("INSERT INTO knowledge_documents(")));
  assert.ok(sql.some(statement => statement.startsWith("INSERT INTO knowledge_document_versions(")));
  assert.ok(sql.some(statement => statement.startsWith("INSERT INTO audit_logs(")));
  assert.equal(sql.at(-1), "COMMIT");
  assert.equal(fake.released, true);
});

test("refresh snapshots the previous approved version before replacing it as unapproved", async () => {
  const previous = {
    id: "doc-existing", title: "Old title", category: "rooms",
    content: "Old approved content", approved: true, source_reference: context.source,
    review_due_at: null, reviewed_at: null, source_version: "etag-1",
  };
  const fake = fakeDb({ existing: previous });
  const document = await persistImportedDocument({ ...context, db: fake.db });
  assert.equal(document.id, "doc-existing");
  const snapshot = fake.calls.find(call => call.sql.includes("'storage_refresh'"));
  assert.ok(snapshot);
  assert.equal(snapshot.params[4], "Old approved content");
  assert.equal(snapshot.params[5], true);
  const update = fake.calls.find(call => call.sql.startsWith("UPDATE knowledge_documents SET"));
  assert.equal(update.params[1], context.content);
  assert.equal(fake.calls.at(-1).sql, "COMMIT");
});

test("failed audit write rolls back document and version writes", async () => {
  const fake = fakeDb({ failOnAudit: true });
  await assert.rejects(
    persistImportedDocument({ ...context, db: fake.db }),
    /simulated audit insert failure/,
  );
  const sql = fake.calls.map(call => call.sql);
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.ok(!sql.includes("COMMIT"));
  assert.equal(fake.released, true);
});
