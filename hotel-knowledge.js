"use strict";

async function loadApprovedKnowledge(db, organizationId, today = new Date()) {
  const date = today instanceof Date ? today.toISOString().slice(0, 10) : String(today);
  return db.query(
    "SELECT id,title,category,content,source_reference,source_verified_at,source_verified_by,effective_from,effective_until FROM knowledge_documents WHERE organization_id=$1 AND approved=true AND (review_due_at IS NULL OR review_due_at >= $2::date) AND (effective_from IS NULL OR effective_from <= $2::date) AND (effective_until IS NULL OR effective_until >= $2::date) ORDER BY updated_at DESC LIMIT 40",
    [organizationId, date],
  );
}

module.exports = { loadApprovedKnowledge };
