"use strict";

const { executeJournaledDeletion } = require("./deletion-journal");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function applyConversationDeletion(db, event) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(event?.organizationId || "") ||
      !UUID.test(event?.actorId || "") ||
      !UUID.test(event?.targetId || "") ||
      !["conversation.delete", "conversation.retention.delete"].includes(event?.type)) {
    throw new TypeError("Journal replay conversation deletion context is incomplete.");
  }

  const isRetention = event.type === "conversation.retention.delete";
  if (isRetention && (
    !Number.isInteger(event.retentionDays) || event.retentionDays < 1 ||
    event.retentionDays > 3650 ||
    typeof event.retentionCutoff !== "string" ||
    !Number.isFinite(Date.parse(event.retentionCutoff)) ||
    new Date(event.retentionCutoff).toISOString() !== event.retentionCutoff
  )) {
    throw new TypeError("Journal replay retention deletion policy is incomplete.");
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      isRetention
        ? "SELECT id FROM conversations WHERE id=$1 AND organization_id=$2 AND status='resolved' AND last_message_at<$3::timestamptz FOR UPDATE"
        : "SELECT id FROM conversations WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      isRetention
        ? [event.targetId, event.organizationId, event.retentionCutoff]
        : [event.targetId, event.organizationId],
    );
    if (!found.rowCount) {
      await client.query("COMMIT");
      return { deleted: false };
    }

    if (isRetention) {
      const escalations = await client.query(
        "SELECT id,status FROM escalations WHERE organization_id=$1 AND conversation_id=$2 FOR UPDATE",
        [event.organizationId, event.targetId],
      );
      if (escalations.rows.some(row => row.status !== "resolved")) {
        await client.query("COMMIT");
        return { deleted: false };
      }
    }

    const deleted = await client.query(
      "DELETE FROM conversations WHERE id=$1 AND organization_id=$2 RETURNING id",
      [event.targetId, event.organizationId],
    );
    if (deleted.rowCount) {
      await client.query(
        "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) SELECT $1,CASE WHEN EXISTS(SELECT 1 FROM users WHERE id=$2 AND organization_id=$1) THEN $2 ELSE NULL END,$3,'conversation',$4",
        [
          event.organizationId,
          event.actorId,
          isRetention ? "retention.conversation_deleted" : "conversation.deleted",
          event.targetId,
        ],
      );
    }
    await client.query("COMMIT");
    return { deleted: deleted.rowCount > 0 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function deleteConversationWithJournal({
  db,
  journal,
  organizationId,
  userId,
  conversationId,
  eventId,
  requestedAt,
}) {
  if (!UUID.test(organizationId || "") ||
      !UUID.test(userId || "") ||
      !UUID.test(conversationId || "") ||
      !UUID.test(eventId || "")) {
    throw new TypeError("Tenant-scoped conversation deletion context is incomplete.");
  }

  return executeJournaledDeletion({
    journal,
    intent: {
      eventId,
      organizationId,
      actorId: userId,
      type: "conversation.delete",
      targetId: conversationId,
      ...(requestedAt === undefined ? {} : { requestedAt }),
    },
    applyDeletion: event => applyConversationDeletion(db, event),
  });
}

async function deleteExpiredConversationWithJournal({
  db,
  journal,
  organizationId,
  userId,
  conversationId,
  eventId,
  retentionDays,
  retentionCutoff,
  requestedAt,
}) {
  if (!UUID.test(organizationId || "") ||
      !UUID.test(userId || "") ||
      !UUID.test(conversationId || "") ||
      !UUID.test(eventId || "") ||
      !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650 ||
      typeof retentionCutoff !== "string" ||
      !Number.isFinite(Date.parse(retentionCutoff)) ||
      new Date(retentionCutoff).toISOString() !== retentionCutoff) {
    throw new TypeError("Tenant-scoped retention deletion context is incomplete.");
  }

  return executeJournaledDeletion({
    journal,
    intent: {
      eventId,
      organizationId,
      actorId: userId,
      type: "conversation.retention.delete",
      targetId: conversationId,
      retentionDays,
      retentionCutoff,
      ...(requestedAt === undefined ? {} : { requestedAt }),
    },
    applyDeletion: event => applyConversationDeletion(db, event),
  });
}

module.exports = {
  applyConversationDeletion,
  deleteConversationWithJournal,
  deleteExpiredConversationWithJournal,
};
