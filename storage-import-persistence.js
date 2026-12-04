"use strict";

async function persistImportedDocument({
  db, organizationId, userId, provider, siteId = "", fileId, source,
  name, content, sourceVersion = "",
}) {
  if (!db || typeof db.connect !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      typeof userId !== "string" || !userId ||
      !["google", "microsoft"].includes(provider) ||
      typeof fileId !== "string" || !fileId ||
      typeof source !== "string" || !source ||
      typeof name !== "string" || !name ||
      typeof content !== "string" || !content.trim()) {
    throw new TypeError("Hotel storage import persistence context is incomplete.");
  }

  const client = await db.connect();
  let document;
  try {
    await client.query("BEGIN");
    // Share the provider lock with disconnect and purge so neither can race a new import.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [organizationId, "storage:" + provider],
    );
    // Also serialize concurrent refreshes of the same provider file.
    const lockKey = provider + ":" + siteId + ":" + fileId;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [organizationId, lockKey],
    );
    const existing = await client.query(
      "SELECT * FROM knowledge_documents WHERE organization_id=$1 AND (source_reference=$2 OR ($3='microsoft' AND $4='' AND source_reference=$5)) FOR UPDATE",
      [organizationId, source, provider, siteId, provider + ":" + fileId],
    );
    if (existing.rowCount) {
      const previous = existing.rows[0];
      await client.query(
        "INSERT INTO knowledge_document_versions(organization_id,document_id,title,category,content,approved,source_reference,review_due_at,reviewed_at,source_version,changed_by,change_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'storage_refresh')",
        [organizationId, previous.id, previous.title, previous.category, previous.content, previous.approved, previous.source_reference, previous.review_due_at, previous.reviewed_at, previous.source_version || "", userId],
      );
      const updated = await client.query(
        "UPDATE knowledge_documents SET title=$1,content=$2,approved=false,reviewed_at=NULL,source_version=$3,updated_by=$4,updated_at=now() WHERE id=$5 AND organization_id=$6 RETURNING id,title,approved,source_reference,source_version,updated_at",
        [name, content.trim(), sourceVersion, userId, previous.id, organizationId],
      );
      if (!updated.rowCount) throw new Error("The hotel knowledge document changed during import. Please retry.");
      document = updated.rows[0];
    } else {
      const inserted = await client.query(
        "INSERT INTO knowledge_documents(organization_id,title,category,content,approved,source_reference,source_version,updated_by) VALUES($1,$2,'imported_document',$3,false,$4,$5,$6) RETURNING id,title,approved,source_reference,source_version,updated_at",
        [organizationId, name, content.trim(), source, sourceVersion, userId],
      );
      document = inserted.rows[0];
    }
    await client.query(
      "INSERT INTO knowledge_document_versions(organization_id,document_id,title,category,content,approved,source_reference,source_version,changed_by,change_type) VALUES($1,$2,$3,'imported_document',$4,false,$5,$6,$7,'storage_imported')",
      [organizationId, document.id, document.title, content.trim(), source, sourceVersion, userId],
    );
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,$3,'knowledge_document',$4)",
      [organizationId, userId, "storage." + provider + ".file_imported", document.id],
    );
    await client.query("COMMIT");
    return document;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { persistImportedDocument };
