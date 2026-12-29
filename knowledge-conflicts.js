"use strict";

function buildKnowledgeConflictReport(documents) {
  if (!Array.isArray(documents)) throw new TypeError("Knowledge documents must be an array.");
  const groups = new Map();
  for (const doc of documents) {
    if (!doc || typeof doc !== "object" || typeof doc.id !== "string" || !doc.id) {
      throw new TypeError("Each document must include an ID.");
    }
    const title = String(doc.title || "").trim();
    const category = String(doc.category || "general").trim() || "general";
    if (!title) continue;
    const key = category.toLocaleLowerCase() + "\u0000" + title.toLocaleLowerCase().replace(/\s+/g, " ");
    const group = groups.get(key) || { title, category, documents: [] };
    group.documents.push({
      id: doc.id,
      title,
      category,
      approved: Boolean(doc.approved),
      sourceReference: String(doc.source_reference || "").trim(),
      reviewDueAt: doc.review_due_at || null,
      updatedAt: doc.updated_at || null
    });
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter(group => group.documents.length > 1)
    .map(group => ({ ...group, documents: group.documents.sort((a,b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))) }))
    .sort((a,b) => a.title.localeCompare(b.title));
}

module.exports = { buildKnowledgeConflictReport };
