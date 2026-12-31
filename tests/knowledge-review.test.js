"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { summarizeKnowledgeDocuments } = require("../knowledge-review");

test("summarizes approved, pending, overdue and due-soon knowledge separately", () => {
  const result = summarizeKnowledgeDocuments([
    { id: "a", title: "Breakfast", category: "dining", approved: true, source_reference: "Menu v3", review_due_at: "2027-01-10" },
    { id: "b", title: "Pool hours", category: "facilities", approved: false, source_reference: "", review_due_at: "2027-01-05" },
    { id: "c", title: "Spa hours", category: "spa", approved: true, source_reference: "Spa guide", review_due_at: "2026-12-28" },
    { id: "d", title: "Airport transfer", category: "transport", approved: false, source_reference: "Transport sheet", review_due_at: null }
  ], "2026-12-29");

  assert.equal(result.total, 4);
  assert.equal(result.approvedCurrent, 1);
  assert.equal(result.pendingReview, 2);
  assert.equal(result.overdue, 1);
  assert.equal(result.dueSoon, 2);
  assert.equal(result.missingSource, 1);
});

test("flags duplicate titles only within the same category and normalizes whitespace and case", () => {
  const result = summarizeKnowledgeDocuments([
    { id: "a", title: "Breakfast   Hours", category: "Dining" },
    { id: "b", title: " breakfast hours ", category: "dining" },
    { id: "c", title: "Breakfast Hours", category: "rooms" }
  ], "2026-12-29");

  assert.equal(result.possibleDuplicateGroups, 1);
  assert.deepEqual(result.possibleDuplicates[0].documentIds, ["a", "b"]);
  assert.equal(result.possibleDuplicates[0].count, 2);
  assert.match(result.notice, /never merge or replace/);
});

test("validates calendar dates rather than accepting normalized invalid dates", () => {
  assert.throws(() => summarizeKnowledgeDocuments([{ review_due_at: "2026-02-31" }], "2026-12-29"), /valid calendar date/);
  assert.throws(() => summarizeKnowledgeDocuments([], "2026-2-01"), /YYYY-MM-DD/);
});

test("rejects malformed document collections and invalid reference dates", () => {
  assert.throws(() => summarizeKnowledgeDocuments(null), /array/);
  assert.throws(() => summarizeKnowledgeDocuments([null]), /object/);
  assert.throws(() => summarizeKnowledgeDocuments([], new Date("invalid")), /valid reference date/);
});
