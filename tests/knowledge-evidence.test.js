"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { attributeKnowledgeEvidence } = require("../knowledge-evidence");

test("attributes exact evidence quotations to matching hotel documents only", () => {
  const documents = [
    { id: "doc-a", title: "Breakfast", category: "dining", content: "Breakfast is served from 7:00 to 10:00.", source_reference: "Hotel handbook", source_verified_at: "2026-12-29T10:00:00.000Z", effective_from: "2026-12-01", effective_until: "2027-12-31" },
    { id: "doc-b", title: "Pool", category: "facilities", content: "The pool closes at 8:00 PM.", source_reference: "Facilities guide", source_verified_at: null },
  ];
  const result = attributeKnowledgeEvidence(["Breakfast is served from 7:00 to 10:00.", "The pool closes at 8:00 PM."], documents);
  assert.equal(result.length, 2);
  assert.equal(result[0].documentId, "doc-a");
  assert.equal(result[0].sourceReference, "Hotel handbook");
  assert.equal(result[0].sourceVerifiedAt, "2026-12-29T10:00:00.000Z");
  assert.equal(result[0].effectiveFrom, "2026-12-01");
  assert.equal(result[0].effectiveUntil, "2027-12-31");
  assert.equal(result[1].documentId, "doc-b");
});

test("does not attribute invented, partial, short or malformed evidence", () => {
  const documents = [{ id: "doc-a", title: "Breakfast", category: "dining", content: "Breakfast is served from 7:00 to 10:00." }];
  assert.deepEqual(attributeKnowledgeEvidence(["Breakfast is served all day.", "Breakfast begins", null, 42], documents), []);
});

test("maps an identical quotation to every matching document without duplicate rows", () => {
  const documents = [
    { id: "doc-a", content: "Check-in begins at 3:00 PM." },
    { id: "doc-b", content: "Check-in begins at 3:00 PM." },
  ];
  const result = attributeKnowledgeEvidence(["Check-in begins at 3:00 PM.", "Check-in begins at 3:00 PM."], documents);
  assert.deepEqual(result.map(item => item.documentId), ["doc-a", "doc-b"]);
});
