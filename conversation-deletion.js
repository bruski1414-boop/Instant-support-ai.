"use strict";

const { executeJournaledDeletion } = require("./deletion-journal");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function deleteConversationWithJournal({
  db,
  journal,
  organizationId,
  userId,
  conversationId,
  eventId,
  requestedAt,
}) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(organizationId || "") ||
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
    applyDeletion: async () => {
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const found = await client.query(
          "SELECT id FROM conversations WHERE id=$1 AND organization_id=$2 FOR UPDATE",
          [conversationId, organizationId],
        );
        if (!found.rowCount) {
          await client.query("COMMIT");
          return { deleted: false };
        }
        await client.query(
          "DELETE FROM conversations WHERE id=$1 AND organization_id=$2",
          [conversationId, organizationId],
        );
        await client.query(
          "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'conversation.deleted','conversation',$3)",
          [organizationId, userId, conversationId],
        );
        await client.query("COMMIT");
        return { deleted: true };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  });
}

module.exports = { deleteConversationWithJournal };
