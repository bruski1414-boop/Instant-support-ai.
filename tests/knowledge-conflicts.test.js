"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildKnowledgeConflictReport } = require("../knowledge-conflicts");

test("compares same-category duplicate candidates with provenance and review dates", () => {
  const report = buildKnowledgeConflictReport([
    { id: "a", title: "Pool hours", category: "Facilities", approved: true, source_reference: "Operations handbook v2", review_due_at: "2027-01-15", updated_at: "2026-12-01" },
    { id: "b", title: " pool   hours ", category: "facilities", approved: false, source_reference: "Manager email", review_due_at: null, updated_at: "2026-12-20" },
    { id: "c", title: "Pool hours", category: "Dining", approved: true, source_reference: "Dining guide" }
  ]);
  assert.equal(report.length, 1);
  assert.deepEqual(report[0].documents.map(x => x.id), ["b", "a"]);
  assert.equal(report[0].documents[0].sourceReference, "Manager email");
  assert.equal(report[0].documents[1].reviewDueAt, "2027-01-15");
});

test("returns no conflict candidates for unique documents and rejects malformed input", () => {
  assert.deepEqual(buildKnowledgeConflictReport([{ id: "a", title: "Check-in", category: "rooms" }]), []);
  assert.throws(() => buildKnowledgeConflictReport(null), /array/);
  assert.throws(() => buildKnowledgeConflictReport([{ title: "Missing ID" }]), /ID/);
});
