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

test("flags overlapping approved documents and expired or future effective periods without declaring a semantic contradiction", () => {
  const report = buildKnowledgeConflictReport([
    { id: "current-a", title: "Pool hours", category: "facilities", approved: true, effective_from: "2026-01-01", effective_until: "2027-12-31", updated_at: "2026-12-01" },
    { id: "current-b", title: "Pool hours", category: "facilities", approved: true, effective_from: "2026-06-01", effective_until: "2027-06-30", updated_at: "2026-12-02" },
    { id: "expired", title: "Pool hours", category: "facilities", approved: false, effective_until: "2025-12-31" },
    { id: "future", title: "Pool hours", category: "facilities", approved: false, effective_from: "2027-02-01" }
  ], new Date("2026-12-29T12:00:00.000Z"));
  assert.equal(report.length, 1);
  assert.equal(report[0].reviewSignals.multipleApprovedDocuments, true);
  assert.equal(report[0].reviewSignals.effectivePeriodsOverlap, true);
  assert.equal(report[0].reviewSignals.expiredDocuments, 1);
  assert.equal(report[0].reviewSignals.futureEffectiveDocuments, 1);
  assert.equal(report[0].reviewSignals.requiresHumanReview, true);
  assert.equal(report[0].documents.find(x => x.id === "expired").effectiveStatus, "expired");
  assert.equal(report[0].documents.find(x => x.id === "future").effectiveStatus, "not_yet_effective");
});

test("rejects invalid effective dates and reversed effective periods", () => {
  assert.throws(() => buildKnowledgeConflictReport([
    { id: "a", title: "Policy", category: "policy", effective_from: "2026-02-30" }
  ]), /valid calendar dates/);
  assert.throws(() => buildKnowledgeConflictReport([
    { id: "a", title: "Policy", category: "policy", effective_from: "2026-12-01", effective_until: "2026-11-30" }
  ]), /cannot be before/);
});
