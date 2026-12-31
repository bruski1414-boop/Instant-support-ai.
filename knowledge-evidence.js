"use strict";

function attributeKnowledgeEvidence(evidence, documents) {
  if (!Array.isArray(evidence) || !Array.isArray(documents)) return [];
  const attributed = [];
  const seen = new Set();
  for (const rawQuote of evidence) {
    if (typeof rawQuote !== "string") continue;
    const quote = rawQuote.trim();
    if (quote.length < 8 || quote.length > 1000) continue;
    for (const document of documents) {
      if (!document || typeof document.id !== "string" || typeof document.content !== "string") continue;
      if (!document.content.includes(quote)) continue;
      const key = document.id + "\u0000" + quote;
      if (seen.has(key)) continue;
      seen.add(key);
      attributed.push({
        documentId: document.id,
        title: String(document.title || "").slice(0, 160),
        category: String(document.category || "").slice(0, 60),
        effectiveFrom: document.effective_from || null,
        effectiveUntil: document.effective_until || null,
        sourceReference: String(document.source_reference || "").slice(0, 500),
        sourceVerifiedAt: document.source_verified_at || null,
        quote,
      });
    }
  }
  return attributed;
}

module.exports = { attributeKnowledgeEvidence };
