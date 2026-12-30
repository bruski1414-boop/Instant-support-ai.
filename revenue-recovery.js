"use strict";

/**
 * Revenue recovery opportunity lifecycle.
 * This is a domain-validation layer only; persistence, authentication and
 * tenant scoping must be enforced by the calling service and database.
 */
const STATUSES = Object.freeze(["identified", "approved", "in_progress", "awaiting_verification", "verified", "rejected"]);
const TRANSITIONS = Object.freeze({
  identified: ["approved", "rejected"],
  approved: ["in_progress", "rejected"],
  in_progress: ["awaiting_verification", "rejected"],
  awaiting_verification: ["verified", "in_progress", "rejected"],
  verified: [],
  rejected: [],
});

function requiredString(value, field, max) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new TypeError(field + " must be a non-empty string of at most " + max + " characters.");
  }
  return value.trim();
}
function validIsoDate(value, field) {
  const s = requiredString(value, field, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || new Date(s + "T00:00:00.000Z").toISOString().slice(0,10) !== s) {
    throw new TypeError(field + " must be a real YYYY-MM-DD date.");
  }
  return s;
}
function createRecoveryOpportunity(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Opportunity input is required.");
  const id = requiredString(input.id, "id", 80);
  const tenantId = requiredString(input.tenantId, "tenantId", 80);
  const title = requiredString(input.title, "title", 160);
  const evidence = requiredString(input.evidence, "evidence", 1000);
  const ownerUserId = requiredString(input.ownerUserId, "ownerUserId", 80);
  const dueDate = validIsoDate(input.dueDate, "dueDate");
  const createdAt = requiredString(input.createdAt, "createdAt", 40);
  if (!Number.isFinite(Date.parse(createdAt))) throw new TypeError("createdAt must be a valid timestamp.");
  if (!Number.isSafeInteger(input.estimatedImpactMinor) || input.estimatedImpactMinor < 0) {
    throw new TypeError("estimatedImpactMinor must be a non-negative safe integer.");
  }
  if (!/^[A-Z]{3}$/.test(input.currency || "")) throw new TypeError("currency must be a three-letter ISO code.");
  return Object.freeze({
    id, tenantId, title, evidence, ownerUserId, dueDate, createdAt,
    estimatedImpactMinor: input.estimatedImpactMinor,
    currency: input.currency,
    status: "identified",
    verifiedRevenueMinor: null,
    verifiedAt: null,
  });
}
function transitionRecoveryOpportunity(opportunity, input) {
  if (!opportunity || typeof opportunity !== "object" || Array.isArray(opportunity)) throw new TypeError("Opportunity is required.");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Transition input is required.");
  const nextStatus = input.status;
  if (!STATUSES.includes(nextStatus)) throw new TypeError("Unsupported opportunity status.");
  if (!TRANSITIONS[opportunity.status]?.includes(nextStatus)) throw new RangeError("Invalid opportunity status transition.");
  const actorUserId = requiredString(input.actorUserId, "actorUserId", 80);
  if (actorUserId !== opportunity.ownerUserId && input.actorCanManage !== true) {
    throw new Error("Only the assigned owner or an authorised manager may change this opportunity.");
  }
  const note = input.note === undefined ? "" : requiredString(input.note, "note", 1000);
  const updated = { ...opportunity, status: nextStatus, lastUpdatedBy: actorUserId, lastNote: note };
  if (nextStatus === "verified") {
    if (!Number.isSafeInteger(input.verifiedRevenueMinor) || input.verifiedRevenueMinor < 0) {
      throw new TypeError("Verified revenue must be a non-negative safe integer.");
    }
    if (input.currency !== opportunity.currency) throw new RangeError("Verified revenue currency must match the opportunity currency.");
    if (!input.verificationSource || typeof input.verificationSource !== "string" || input.verificationSource.trim().length < 5 || input.verificationSource.trim().length > 300) {
      throw new TypeError("A named finance or PMS verification source is required.");
    }
    if (!input.verifiedAt || !Number.isFinite(Date.parse(input.verifiedAt))) throw new TypeError("A valid verifiedAt timestamp is required.");
    updated.verifiedRevenueMinor = input.verifiedRevenueMinor;
    updated.verifiedAt = input.verifiedAt;
    updated.verificationSource = input.verificationSource.trim();
  } else if (input.verifiedRevenueMinor !== undefined || input.verificationSource !== undefined || input.verifiedAt !== undefined) {
    throw new TypeError("Verification fields are allowed only when marking an opportunity verified.");
  }
  return Object.freeze(updated);
}
module.exports = { createRecoveryOpportunity, transitionRecoveryOpportunity, STATUSES };
