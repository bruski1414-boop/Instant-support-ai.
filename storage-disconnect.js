"use strict";

const PROVIDERS = new Set(["google", "microsoft"]);

async function disconnectStorage({ db, organizationId, userId, provider }) {
  if (!db || typeof db.connect !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      typeof userId !== "string" || !userId ||
      !PROVIDERS.has(provider)) {
    throw new TypeError("Storage disconnection context is incomplete.");
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [organizationId, "storage:" + provider],
    );
    const connection = await client.query(
      "DELETE FROM storage_connections WHERE organization_id=$1 AND provider=$2 RETURNING provider",
      [organizationId, provider],
    );
    const organizationProvider = provider === "google" ? "google_drive" : "microsoft_sharepoint";
    await client.query(
      "DELETE FROM organization_storage_connections WHERE organization_id=$1 AND provider=$2",
      [organizationId, organizationProvider],
    );
    await client.query(
      "DELETE FROM storage_oauth_states WHERE organization_id=$1 AND provider=$2",
      [organizationId, provider],
    );
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type) VALUES($1,$2,$3,'storage_connection')",
      [organizationId, userId, "storage." + provider + ".disconnected"],
    );
    await client.query("COMMIT");
    return { disconnected: Boolean(connection.rowCount) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { disconnectStorage };
