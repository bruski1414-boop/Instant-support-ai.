"use strict";

const { randomUUID } = require("node:crypto");
const { deleteExpiredConversationWithJournal } = require("./conversation-deletion");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function cleanupExpiredConversations({ db, journal, organizationId, userId }) {
  if (!db || typeof db.query !== "function" ||
      !journal || typeof journal.append !== "function" ||
      typeof journal.markApplied !== "function" ||
      !UUID.test(organizationId || "") ||
      !UUID.test(userId || "")) {
    throw new TypeError("Conversation retention cleanup requires a database, durable journal and valid tenant actor.");
  }

  const policy = await db.query(
    "SELECT conversation_retention_days, (now() - (conversation_retention_days::int * interval '1 day')) AS retention_cutoff FROM organization_settings WHERE organization_id=$1",
    [organizationId],
  );
  const retentionDays = policy.rows[0]?.conversation_retention_days || 0;
  if (!retentionDays) return { deleted: 0, retentionDays: 0, candidates: 0 };
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new Error("Stored conversation retention policy is outside the supported range.");
  }

  const retentionCutoff = new Date(policy.rows[0].retention_cutoff).toISOString();
  const candidates = await db.query(
    "SELECT c.id FROM conversations c WHERE c.organization_id=$1 AND c.status='resolved' AND c.last_message_at<$2::timestamptz AND NOT EXISTS(SELECT 1 FROM escalations e WHERE e.organization_id=$1 AND e.conversation_id=c.id AND e.status<>'resolved') ORDER BY c.last_message_at ASC,c.id ASC",
    [organizationId, retentionCutoff],
  );

  let deleted = 0;
  for (const candidate of candidates.rows) {
    const result = await deleteExpiredConversationWithJournal({
      db,
      journal,
      organizationId,
      userId,
      conversationId: candidate.id,
      eventId: randomUUID(),
      retentionDays,
      retentionCutoff,
    });
    if (result.result.deleted) deleted += 1;
  }

  await db.query(
    "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'retention.cleanup_executed','conversation_batch',$3)",
    [organizationId, userId, String(deleted)],
  );
  return { deleted, retentionDays, candidates: candidates.rowCount };
}

module.exports = { cleanupExpiredConversations };
