"use strict";

const VALID_ROLES = new Set(["owner", "admin", "staff", "viewer"]);
const ID_PATTERN = /^[a-z][a-z0-9-]{2,63}$/;
const ACTION_PATTERN = /^[a-z][a-z0-9_.:-]{2,99}$/;
const TRUSTED_WORKERS = new WeakSet();

function stringList(value, label, pattern) {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(label + " must be a non-empty array.");
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string" || !pattern.test(item) || seen.has(item)) {
      throw new TypeError(label + " contains an invalid or duplicate entry.");
    }
    seen.add(item);
  }
  return [...seen];
}

function defineWorker(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("A worker definition is required.");
  if (typeof input.id !== "string" || !ID_PATTERN.test(input.id)) throw new TypeError("Worker id must be a lowercase slug between 3 and 64 characters.");
  if (typeof input.purpose !== "string" || input.purpose.trim().length < 12 || input.purpose.length > 500) {
    throw new TypeError("Worker purpose must contain 12 to 500 characters.");
  }
  const allowedRoles = stringList(input.allowedRoles, "allowedRoles", /^[a-z]+$/);
  if (allowedRoles.some(role => !VALID_ROLES.has(role))) throw new TypeError("allowedRoles contains an unknown role.");
  const allowedActions = stringList(input.allowedActions, "allowedActions", ACTION_PATTERN);
  const approvalRequiredActions = input.approvalRequiredActions === undefined ? [] : input.approvalRequiredActions;
  if (!Array.isArray(approvalRequiredActions) ||
      approvalRequiredActions.some(action => !allowedActions.includes(action)) ||
      new Set(approvalRequiredActions).size !== approvalRequiredActions.length) {
    throw new TypeError("approvalRequiredActions must be unique allowed actions.");
  }
  const approvalMaxAgeMs = input.approvalMaxAgeMs === undefined ? 15 * 60 * 1000 : input.approvalMaxAgeMs;
  if (!Number.isSafeInteger(approvalMaxAgeMs) || approvalMaxAgeMs < 1000 || approvalMaxAgeMs > 24 * 60 * 60 * 1000) {
    throw new TypeError("approvalMaxAgeMs must be between 1000 and 86400000.");
  }
  const worker = Object.freeze({
    id: input.id,
    purpose: input.purpose.trim(),
    allowedRoles: Object.freeze(allowedRoles),
    allowedActions: Object.freeze(allowedActions),
    approvalRequiredActions: Object.freeze([...approvalRequiredActions]),
    approvalMaxAgeMs,
  });
  TRUSTED_WORKERS.add(worker);
  return worker;
}

function evaluateWorkerAction(worker, request) {
  if (!worker || typeof worker !== "object" || !TRUSTED_WORKERS.has(worker) ||
      !request || typeof request !== "object") {
    throw new TypeError("A trusted worker definition and action request are required.");
  }
  const actor = request.actor;
  if (!actor || typeof actor !== "object" ||
      typeof actor.user_id !== "string" || !actor.user_id ||
      typeof actor.organization_id !== "string" || !actor.organization_id ||
      !VALID_ROLES.has(actor.role)) return { allowed: false, reason: "authenticated_actor_required" };
  if (typeof request.organizationId !== "string" || !request.organizationId ||
      request.organizationId !== actor.organization_id) return { allowed: false, reason: "tenant_scope_mismatch" };
  if (!worker.allowedRoles.includes(actor.role)) return { allowed: false, reason: "role_not_permitted" };
  if (typeof request.action !== "string" || !worker.allowedActions.includes(request.action)) {
    return { allowed: false, reason: "action_not_allowlisted" };
  }
  if (worker.approvalRequiredActions.includes(request.action)) {
    const approval = request.approval;
    if (!approval || approval.approved !== true ||
        approval.organizationId !== actor.organization_id ||
        typeof approval.approverUserId !== "string" || !approval.approverUserId ||
        approval.approverUserId === actor.user_id ||
        !["owner", "admin"].includes(approval.approverRole) ||
        !Number.isFinite(approval.approvedAt) ||
        approval.approvedAt < Date.now() - worker.approvalMaxAgeMs ||
        approval.approvedAt > Date.now()) {
      return { allowed: false, reason: "independent_approval_required", requiresApproval: true };
    }
  }
  return {
    allowed: true,
    reason: "policy_permitted",
    workerId: worker.id,
    action: request.action,
    organizationId: actor.organization_id,
  };
}

function createWorkerRegistry(definitions) {
  if (!Array.isArray(definitions)) throw new TypeError("Worker definitions must be an array.");
  const workers = new Map();
  for (const definition of definitions) {
    const worker = defineWorker(definition);
    if (workers.has(worker.id)) throw new TypeError("Duplicate worker id: " + worker.id);
    workers.set(worker.id, worker);
  }
  return Object.freeze({
    get(workerId) {
      if (typeof workerId !== "string") return null;
      return workers.get(workerId) || null;
    },
    list() {
      return Object.freeze([...workers.values()]);
    },
  });
}

module.exports = { defineWorker, createWorkerRegistry, evaluateWorkerAction, VALID_ROLES };
