"use strict";

const PROVIDERS = new Set(["google", "microsoft"]);

async function purgeImportedCopies({ db, organizationId, userId, provider }) {
  if (!db || typeof db.connect !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      typeof userId !== "string" || !userId ||
      !PROVIDERS.has(provider)) {
    throw new TypeError("Hotel imported-copy purge context is incomplete.");
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [organizationId, "storage:" + provider],
    );
    const documents = await client.query(
      "SELECT id FROM knowledge_documents WHERE organization_id=$1 AND left(source_reference,length($2))=$2 FOR UPDATE",
      [organizationId, provider + ":"],
    );
    const ids = documents.rows.map(row => row.id);
    if (ids.length) {
      await client.query(
        "DELETE FROM knowledge_document_versions WHERE organization_id=$1 AND document_id=ANY($2::uuid[])",
        [organizationId, ids],
      );
      await client.query(
        "DELETE FROM knowledge_documents WHERE organization_id=$1 AND id=ANY($2::uuid[])",
        [organizationId, ids],
      );
    }
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type) VALUES($1,$2,$3,'storage_imports')",
      [organizationId, userId, "storage." + provider + ".imported_copies_purged"],
    );
    await client.query("COMMIT");
    return { deletedDocuments: ids.length, provider, purged: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { purgeImportedCopies };
