"use strict";

async function cleanupExpiredConversations({ db, organizationId, userId }) {
  if (!db || typeof db.connect !== "function" ||
      typeof organizationId !== "string" || !organizationId ||
      typeof userId !== "string" || !userId) {
    throw new TypeError("Conversation retention cleanup context is incomplete.");
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Lock the policy row so a concurrent policy change cannot race this cleanup.
    const policy = await client.query(
      "SELECT conversation_retention_days FROM organization_settings WHERE organization_id=$1 FOR UPDATE",
      [organizationId],
    );
    const retentionDays = policy.rows[0]?.conversation_retention_days || 0;
    if (!retentionDays) {
      await client.query("COMMIT");
      return { deleted: 0, retentionDays: 0 };
    }

    const deleted = await client.query(
      "DELETE FROM conversations c WHERE c.organization_id=$1 AND c.status='resolved' AND c.last_message_at<now()-($2::int*interval '1 day') AND NOT EXISTS(SELECT 1 FROM escalations e WHERE e.organization_id=$1 AND e.conversation_id=c.id AND e.status<>'resolved') RETURNING c.id",
      [organizationId, retentionDays],
    );
    await client.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'retention.cleanup_executed','conversation_batch',$3)",
      [organizationId, userId, String(deleted.rowCount)],
    );
    await client.query("COMMIT");
    return { deleted: deleted.rowCount, retentionDays };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { cleanupExpiredConversations };
