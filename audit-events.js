"use strict";

const ACTION_PATTERN = /^[a-z][a-z0-9_.:-]{2,99}$/;
const TARGET_TYPE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

function optionalIdentifier(value, maxLength, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength || /[\r\n\0]/.test(value)) {
    throw new TypeError(field + " must be a short, single-line string.");
  }
  return value;
}

function createAuditWriter(db) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("A database query client is required.");
  }

  return async function audit(actor, action, targetType, targetId) {
    if (!actor || typeof actor !== "object" ||
        typeof actor.organization_id !== "string" ||
        typeof actor.user_id !== "string") {
      throw new TypeError("A trusted authenticated actor is required.");
    }
    if (typeof action !== "string" || !ACTION_PATTERN.test(action)) {
      throw new TypeError("Invalid audit action.");
    }

    const safeTargetType = optionalIdentifier(targetType, 64, "targetType");
    if (safeTargetType !== null && !TARGET_TYPE_PATTERN.test(safeTargetType)) {
      throw new TypeError("Invalid audit target type.");
    }
    const safeTargetId = optionalIdentifier(targetId, 128, "targetId");

    // Tenant and actor identifiers come only from the trusted server-side
    // authentication context. Callers must never pass request-body tenant IDs.
    await db.query(
      "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,$3,$4,$5)",
      [actor.organization_id, actor.user_id, action, safeTargetType, safeTargetId]
    );
  };
}

module.exports = { createAuditWriter };
