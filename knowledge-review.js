"use strict";

function isoDate(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError("A valid reference date is required.");
    return value.toISOString().slice(0, 10);
  }
  if (typeof value !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(value)) {
    throw new TypeError("Dates must use YYYY-MM-DD format.");
  }
  const parsed = new Date(value + "T00:00:00.000Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new TypeError("A valid calendar date is required.");
  }
  return value;
}

function summarizeKnowledgeDocuments(documents, asOf = new Date()) {
  if (!Array.isArray(documents)) throw new TypeError("Knowledge documents must be an array.");
  const today = isoDate(asOf);
  const todayMs = Date.parse(today + "T00:00:00.000Z");
  let approvedCurrent = 0;
  let pendingReview = 0;
  let overdue = 0;
  let dueSoon = 0;
  let missingSource = 0;
  const titleGroups = new Map();

  for (const doc of documents) {
    if (!doc || typeof doc !== "object") throw new TypeError("Each knowledge document must be an object.");
    const isOverdue = Boolean(doc.review_due_at && isoDate(doc.review_due_at) < today);
    const dueMs = doc.review_due_at ? Date.parse(isoDate(doc.review_due_at) + "T00:00:00.000Z") : null;
    const isDueSoon = dueMs !== null && dueMs >= todayMs && dueMs <= todayMs + 14 * 86400000;
    if (doc.approved && !isOverdue) approvedCurrent += 1;
    else if (isOverdue) overdue += 1;
    else pendingReview += 1;
    if (isDueSoon) dueSoon += 1;
    if (!String(doc.source_reference || "").trim()) missingSource += 1;

    const title = String(doc.title || "").trim().toLocaleLowerCase().replace(/\\s+/g, " ");
    const category = String(doc.category || "general").trim().toLocaleLowerCase();
    if (title) {
      const key = category + "\\u0000" + title;
      const group = titleGroups.get(key) || { title: String(doc.title).trim(), category, count: 0, documentIds: [] };
      group.count += 1;
      if (typeof doc.id === "string") group.documentIds.push(doc.id);
      titleGroups.set(key, group);
    }
  }

  const possibleDuplicates = [...titleGroups.values()].filter(x => x.count > 1);
  return {
    total: documents.length,
    approvedCurrent,
    pendingReview,
    overdue,
    dueSoon,
    missingSource,
    possibleDuplicateGroups: possibleDuplicates.length,
    possibleDuplicates,
    asOf: today,
    notice: "Duplicate titles are review candidates only. Similar titles do not prove conflicting content; never merge or replace documents automatically."
  };
}

module.exports = { summarizeKnowledgeDocuments };
