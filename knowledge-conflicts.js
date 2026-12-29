"use strict";

function validDate(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(value)) {
    throw new TypeError("Effective dates must use YYYY-MM-DD.");
  }
  const parsed = new Date(value + "T00:00:00.000Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new TypeError("Effective dates must be valid calendar dates.");
  }
  return value;
}

function buildKnowledgeConflictReport(documents, asOf = new Date()) {
  if (!Array.isArray(documents)) throw new TypeError("Knowledge documents must be an array.");
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) throw new TypeError("asOf must be a valid date.");
  const today = asOf.toISOString().slice(0, 10);
  const groups = new Map();
  for (const doc of documents) {
    if (!doc || typeof doc !== "object" || typeof doc.id !== "string" || !doc.id) {
      throw new TypeError("Each document must include an ID.");
    }
    const title = String(doc.title || "").trim();
    const category = String(doc.category || "general").trim() || "general";
    if (!title) continue;
    const effectiveFrom = validDate(doc.effective_from);
    const effectiveUntil = validDate(doc.effective_until);
    if (effectiveFrom && effectiveUntil && effectiveUntil < effectiveFrom) {
      throw new TypeError("Effective-until date cannot be before effective-from date.");
    }
    const key = category.toLocaleLowerCase() + "\\u0000" + title.toLocaleLowerCase().replace(/\\s+/g, " ");
    const group = groups.get(key) || { title, category, documents: [] };
    const effectiveStatus = effectiveFrom && today < effectiveFrom
      ? "not_yet_effective"
      : effectiveUntil && today > effectiveUntil
        ? "expired"
        : "in_effect_or_unscheduled";
    group.documents.push({
      id: doc.id,
      title,
      category,
      approved: Boolean(doc.approved),
      sourceReference: String(doc.source_reference || "").trim(),
      reviewDueAt: doc.review_due_at || null,
      effectiveFrom,
      effectiveUntil,
      effectiveStatus,
      updatedAt: doc.updated_at || null
    });
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter(group => group.documents.length > 1)
    .map(group => {
      const documents = group.documents.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
      const approved = documents.filter(doc => doc.approved);
      const hasDifferentApprovedVersions = approved.length > 1 && new Set(approved.map(doc => doc.id)).size > 1;
      const effectiveOverlap = documents.some((left, i) => documents.slice(i + 1).some(right => {
        const start = [left.effectiveFrom, right.effectiveFrom].filter(Boolean).sort().at(-1) || null;
        const ends = [left.effectiveUntil, right.effectiveUntil].filter(Boolean).sort();
        const end = ends[0] || null;
        return !start || !end || start <= end;
      }));
      return {
        ...group,
        documents,
        reviewSignals: {
          multipleApprovedDocuments: hasDifferentApprovedVersions,
          effectivePeriodsOverlap: effectiveOverlap,
          expiredDocuments: documents.filter(doc => doc.effectiveStatus === "expired").length,
          futureEffectiveDocuments: documents.filter(doc => doc.effectiveStatus === "not_yet_effective").length,
          requiresHumanReview: true
        }
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

module.exports = { buildKnowledgeConflictReport };
