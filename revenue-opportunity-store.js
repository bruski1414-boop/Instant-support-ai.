"use strict";

const { createRecoveryOpportunity, transitionRecoveryOpportunity } = require("./revenue-recovery");

const MANAGER_ROLES = new Set(["owner", "admin"]);
const WORKSPACE_ROLES = new Set(["owner", "admin", "staff"]);
const EVENT_FOR_STATUS = Object.freeze({
  approved: "approved",
  in_progress: "started",
  awaiting_verification: "submitted_for_verification",
  verified: "verified",
  rejected: "rejected",
});

function safeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateCreateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Opportunity details are required.");
  if (!safeInteger(input.estimatedImpactMinor)) throw new TypeError("Estimated impact must be a non-negative integer in minor currency units.");
  return input;
}

async function listOpportunities(client, tenantId, { status = "", ownerUserId = "", limit = 50 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("Limit must be between 1 and 100.");
  const result = await client.query(
    "SELECT id,title,evidence,owner_user_id,due_date,status,estimated_impact_minor,verified_revenue_minor,currency,verification_source,verified_at,version,created_at,updated_at FROM revenue_opportunities WHERE tenant_id=$1 AND ($2='' OR status=$2) AND ($3::uuid IS NULL OR owner_user_id=$3::uuid) ORDER BY CASE WHEN status IN ('identified','approved','in_progress','awaiting_verification') THEN 0 ELSE 1 END,due_date ASC,updated_at DESC,id DESC LIMIT $4",
    [tenantId, status, ownerUserId || null, limit],
  );
  return result.rows;
}

async function createOpportunity(client, { tenantId, actorUserId, role, input }) {
  if (!WORKSPACE_ROLES.has(role)) return { forbiddenRole: true };
  validateCreateInput(input);
  const opportunity = createRecoveryOpportunity({
    id: "pending",
    tenantId,
    title: input.title,
    evidence: input.evidence,
    ownerUserId: input.ownerUserId,
    dueDate: input.dueDate,
    createdAt: new Date().toISOString(),
    estimatedImpactMinor: input.estimatedImpactMinor,
    currency: input.currency,
  });
  const member = await client.query(
    "SELECT user_id FROM memberships WHERE tenant_id=$1 AND user_id=$2",
    [tenantId, opportunity.ownerUserId],
  );
  if (!member.rows[0]) return { invalidOwner: true };
  const inserted = await client.query(
    "INSERT INTO revenue_opportunities (tenant_id,title,evidence,owner_user_id,due_date,estimated_impact_minor,currency,created_by_user_id) VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8) RETURNING id,title,evidence,owner_user_id,due_date,status,estimated_impact_minor,verified_revenue_minor,currency,verification_source,verified_at,version,created_at,updated_at",
    [tenantId, opportunity.title, opportunity.evidence, opportunity.ownerUserId, opportunity.dueDate, opportunity.estimatedImpactMinor, opportunity.currency, actorUserId],
  );
  const row = inserted.rows[0];
  await client.query(
    "INSERT INTO revenue_opportunity_events (tenant_id,opportunity_id,actor_user_id,event_type,new_status,note) VALUES ($1,$2,$3,'created','identified',$4)",
    [tenantId, row.id, actorUserId, "Opportunity created."],
  );
  await client.query(
    "INSERT INTO audit_events (tenant_id,actor_user_id,action,resource_type,resource_id,metadata) VALUES ($1,$2,'revenue_opportunity.created','revenue_opportunity',$3,$4::jsonb)",
    [tenantId, actorUserId, row.id, JSON.stringify({ owner_user_id: row.owner_user_id, currency: row.currency })],
  );
  return { opportunity: row };
}

async function transitionOpportunity(client, {
  tenantId, actorUserId, role, opportunityId, version, status,
  note, verifiedRevenueMinor, currency, verificationSource, verifiedAt,
}) {
  if (!WORKSPACE_ROLES.has(role)) return { forbiddenRole: true };
  if (!Number.isInteger(version) || version < 1) throw new TypeError("A valid opportunity version is required.");
  const currentResult = await client.query(
    "SELECT id,title,evidence,owner_user_id,due_date,status,estimated_impact_minor,verified_revenue_minor,currency,verification_source,verified_at,version,created_at,updated_at FROM revenue_opportunities WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
    [tenantId, opportunityId],
  );
  const current = currentResult.rows[0];
  if (!current) return { notFound: true };
  if (Number(current.version) !== version) return { conflict: true };
  const next = transitionRecoveryOpportunity({
    id: current.id,
    tenantId,
    title: current.title,
    evidence: current.evidence,
    ownerUserId: current.owner_user_id,
    dueDate: String(current.due_date).slice(0, 10),
    createdAt: new Date(current.created_at).toISOString(),
    estimatedImpactMinor: Number(current.estimated_impact_minor),
    currency: current.currency.trim(),
    status: current.status,
    verifiedRevenueMinor: current.verified_revenue_minor === null ? null : Number(current.verified_revenue_minor),
    verifiedAt: current.verified_at,
    verificationSource: current.verification_source,
  }, {
    status,
    actorUserId,
    actorCanManage: MANAGER_ROLES.has(role),
    note,
    ...(status === "verified" ? { verifiedRevenueMinor, currency, verificationSource, verifiedAt } : {}),
  });
  const updated = await client.query(
    "UPDATE revenue_opportunities SET status=$1,version=version+1,verified_revenue_minor=$2,verification_source=$3,verified_at=$4,updated_at=now() WHERE tenant_id=$5 AND id=$6 AND version=$7 RETURNING id,title,evidence,owner_user_id,due_date,status,estimated_impact_minor,verified_revenue_minor,currency,verification_source,verified_at,version,created_at,updated_at",
    [next.status, next.verifiedRevenueMinor, next.verificationSource || null, next.verifiedAt || null, tenantId, opportunityId, version],
  );
  if (!updated.rows[0]) return { conflict: true };
  const eventType = next.status === "in_progress" && current.status === "awaiting_verification"
    ? "returned_for_rework"
    : EVENT_FOR_STATUS[next.status];
  await client.query(
    "INSERT INTO revenue_opportunity_events (tenant_id,opportunity_id,actor_user_id,event_type,previous_status,new_status,note,verified_revenue_minor,verification_source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [tenantId, opportunityId, actorUserId, eventType, current.status, next.status, note || null, next.verifiedRevenueMinor, next.verificationSource || null],
  );
  await client.query(
    "INSERT INTO audit_events (tenant_id,actor_user_id,action,resource_type,resource_id,metadata) VALUES ($1,$2,'revenue_opportunity.transitioned','revenue_opportunity',$3,$4::jsonb)",
    [tenantId, actorUserId, opportunityId, JSON.stringify({ from: current.status, to: next.status, version: updated.rows[0].version })],
  );
  return { opportunity: updated.rows[0] };
}

async function getOpportunity(client, tenantId, opportunityId) {
  const result = await client.query(
    "SELECT id,title,evidence,owner_user_id,due_date,status,estimated_impact_minor,verified_revenue_minor,currency,verification_source,verified_at,version,created_at,updated_at FROM revenue_opportunities WHERE tenant_id=$1 AND id=$2",
    [tenantId, opportunityId],
  );
  if (!result.rows[0]) return null;
  const events = await client.query(
    "SELECT id,actor_user_id,event_type,previous_status,new_status,note,verified_revenue_minor,verification_source,created_at FROM revenue_opportunity_events WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY created_at ASC,id ASC LIMIT 200",
    [tenantId, opportunityId],
  );
  return { opportunity: result.rows[0], events: events.rows };
}

module.exports = { listOpportunities, createOpportunity, transitionOpportunity, getOpportunity };
