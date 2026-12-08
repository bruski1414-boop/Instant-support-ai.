"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveLiveApprovedKnowledge } = require("../hotel-live-knowledge");

function makeDb({ rowCount = 0, failOnAudit = false } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("UPDATE knowledge_documents SET approved=false")) {
        return { rowCount, rows: rowCount ? [{ id: params[0] }] : [] };
      }
      if (failOnAudit && sql.startsWith("INSERT INTO audit_logs(")) {
        throw new Error("simulated audit insert failure");
      }
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return {
    calls,
    get released() { return released; },
    async query() { throw new Error("Invalidation must use its transaction client."); },
    async connect() { return client; },
  };
}

const sourceDocument = (overrides = {}) => ({
  id: "doc-2",
  title: "Pool hours",
  category: "facilities",
  content: "Old pool hours.",
  source_reference: "microsoft:item-2",
  source_version: "etag-old",
  ...overrides,
});

test("source-backed approved knowledge uses current provider content when its reviewed version matches", async () => {
  const db = makeDb();
  const readerCalls = [];
  const documents = [{
    id: "doc-1",
    title: "Breakfast hours",
    category: "dining",
    content: "Old imported copy.",
    source_reference: "google:file-1",
    source_version: "2026-11-28T09:00:00.000Z",
  }];
  const result = await resolveLiveApprovedKnowledge({
    db,
    organizationId: "hotel-alpha",
    documents,
    reader: {
      async read(args) {
        readerCalls.push(args);
        return { content: "Current breakfast hours.", version: "2026-11-28T09:00:00.000Z" };
      },
    },
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].content, "Current breakfast hours.");
  assert.equal(result[0].title, "Breakfast hours");
  assert.deepEqual(readerCalls, [{ organizationId: "hotel-alpha", sourceReference: "google:file-1" }]);
  assert.equal(db.calls.length, 0);
});

test("changed provider version invalidates approval and audits it in one transaction", async () => {
  const db = makeDb({ rowCount: 1 });
  const result = await resolveLiveApprovedKnowledge({
    db,
    organizationId: "hotel-alpha",
    documents: [sourceDocument()],
    reader: { async read() { return { content: "New pool hours.", version: "etag-new" }; } },
  });
  assert.deepEqual(result, []);
  assert.deepEqual(db.calls.map(call => call.sql), [
    "BEGIN",
    "UPDATE knowledge_documents SET approved=false,reviewed_at=NULL,updated_at=now() WHERE id=$1 AND organization_id=$2 AND source_reference=$3 AND source_version=$4 AND approved=true RETURNING id",
    "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,NULL,'knowledge.source_changed_requires_review','knowledge_document',$2)",
    "COMMIT",
  ]);
  assert.deepEqual(db.calls[1].params, ["doc-2", "hotel-alpha", "microsoft:item-2", "etag-old"]);
  assert.deepEqual(db.calls[2].params, ["hotel-alpha", "doc-2"]);
  assert.equal(db.released, true);
});

test("failed audit write rolls back the approval change", async () => {
  const db = makeDb({ rowCount: 1, failOnAudit: true });
  await assert.rejects(
    resolveLiveApprovedKnowledge({
      db,
      organizationId: "hotel-alpha",
      documents: [sourceDocument()],
      reader: { async read() { return { content: "New pool hours.", version: "etag-new" }; } },
    }),
    /simulated audit insert failure/,
  );
  const sql = db.calls.map(call => call.sql);
  assert.equal(sql[0], "BEGIN");
  assert.ok(sql.some(statement => statement.startsWith("UPDATE knowledge_documents SET approved=false")));
  assert.ok(sql.some(statement => statement.startsWith("INSERT INTO audit_logs(")));
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.equal(sql.includes("COMMIT"), false);
  assert.equal(db.released, true);
});

test("concurrent document change does not create a false invalidation audit event", async () => {
  const db = makeDb({ rowCount: 0 });
  const result = await resolveLiveApprovedKnowledge({
    db,
    organizationId: "hotel-alpha",
    documents: [sourceDocument()],
    reader: { async read() { return { content: "New pool hours.", version: "etag-new" }; } },
  });
  assert.deepEqual(result, []);
  assert.equal(db.calls.length, 3);
  assert.equal(db.calls[0].sql, "BEGIN");
  assert.match(db.calls[1].sql, /source_version=\$4 AND approved=true RETURNING id/);
  assert.equal(db.calls[2].sql, "COMMIT");
  assert.equal(db.released, true);
});

test("legacy source-backed copies without a recorded source version fail closed", async () => {
  const db = makeDb({ rowCount: 1 });
  let reads = 0;
  const result = await resolveLiveApprovedKnowledge({
    db,
    organizationId: "hotel-beta",
    documents: [sourceDocument({ id: "doc-3", title: "Wi-Fi details", source_reference: "google:file-3", source_version: "" })],
    reader: { async read() { reads += 1; return { content: "Provider says Wi-Fi is available.", version: "v3" }; } },
  });
  assert.equal(reads, 0);
  assert.deepEqual(result, []);
  assert.equal(db.calls[1].params[3], "");
  assert.equal(db.calls[2].sql.startsWith("INSERT INTO audit_logs("), true);
});

test("unavailable provider source is excluded and never falls back to cached content", async () => {
  const db = makeDb();
  const result = await resolveLiveApprovedKnowledge({
    db,
    organizationId: "hotel-gamma",
    documents: [sourceDocument({ id: "doc-4", title: "Restaurant menu", category: "dining", content: "Cached menu.", source_reference: "google:file-4", source_version: "v4" })],
    reader: { async read() { throw new Error("provider unavailable"); } },
  });
  assert.deepEqual(result, []);
  assert.equal(db.calls.length, 0);
});

test("live source checks use bounded concurrency", async () => {
  const db = makeDb();
  let active = 0;
  let maximum = 0;
  const documents = Array.from({ length: 12 }, (_, index) => ({
    id: "doc-" + index,
    title: "Policy " + index,
    category: "general",
    content: "Approved copy " + index,
    source_reference: "google:file-" + index,
    source_version: "v" + index,
  }));
  const result = await resolveLiveApprovedKnowledge({
    db,
    organizationId: "hotel-epsilon",
    documents,
    reader: {
      async read({ sourceReference }) {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active -= 1;
        const index = Number(sourceReference.split("-").pop());
        return { content: "Current policy " + index, version: "v" + index };
      },
    },
  });
  assert.equal(result.length, 12);
  assert.equal(maximum, 4);
});

test("manually maintained approved knowledge does not require an external source reader", async () => {
  const db = makeDb();
  const document = {
    id: "doc-5",
    title: "Front desk contact",
    category: "general",
    content: "Call reception from the room phone.",
    source_reference: "",
    source_version: "",
  };
  const result = await resolveLiveApprovedKnowledge({
    db,
    organizationId: "hotel-delta",
    documents: [document],
    reader: null,
  });
  assert.deepEqual(result, [document]);
  assert.equal(db.calls.length, 0);
});

test("the same provider file reference resolves separately for each hotel's connected account", async () => {
  const reads = [];
  const reader = {
    async read({ organizationId, sourceReference }) {
      reads.push({ organizationId, sourceReference });
      return {
        content: organizationId === "hotel-alpha"
          ? "Alpha's private breakfast policy."
          : "Beta's private breakfast policy.",
        version: "shared-file-version",
      };
    },
  };
  const document = sourceDocument({
    id: "shared-document-id",
    source_reference: "google:same-file-id",
    source_version: "shared-file-version",
  });
  const [alpha, beta] = await Promise.all([
    resolveLiveApprovedKnowledge({
      db: makeDb(),
      organizationId: "hotel-alpha",
      documents: [document],
      reader,
    }),
    resolveLiveApprovedKnowledge({
      db: makeDb(),
      organizationId: "hotel-beta",
      documents: [document],
      reader,
    }),
  ]);

  assert.equal(alpha.length, 1);
  assert.equal(beta.length, 1);
  assert.equal(alpha[0].content, "Alpha's private breakfast policy.");
  assert.equal(beta[0].content, "Beta's private breakfast policy.");
  assert.deepEqual(reads, [
    { organizationId: "hotel-alpha", sourceReference: "google:same-file-id" },
    { organizationId: "hotel-beta", sourceReference: "google:same-file-id" },
  ]);
});

test("matching source version with empty or oversized live content is excluded", async () => {
  for (const content of ["", "   ", "x".repeat(12001)]) {
    const db = makeDb();
    const result = await resolveLiveApprovedKnowledge({
      db,
      organizationId: "hotel-zeta",
      documents: [sourceDocument({ id: "doc-invalid-live-content" })],
      reader: { async read() { return { content, version: "etag-old" }; } },
    });
    assert.deepEqual(result, []);
    assert.equal(db.calls.length, 0);
  }
});
