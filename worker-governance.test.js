"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { defineWorker, createWorkerRegistry, evaluateWorkerAction } = require("./worker-governance");

const worker = defineWorker({
  id: "guest-support",
  purpose: "Draft and route guest support responses within approved hotel workflows.",
  allowedRoles: ["owner", "admin", "staff"],
  allowedActions: ["reply.draft", "handoff.create", "booking.confirm"],
  approvalRequiredActions: ["booking.confirm"],
});
const actor = { user_id: "user-a", organization_id: "hotel-a", role: "staff" };

test("worker definitions are immutable and validate their allowlists", () => {
  assert.equal(worker.id, "guest-support");
  assert.equal(Object.isFrozen(worker.allowedActions), true);
  assert.throws(() => defineWorker({ ...worker, allowedActions: ["bad action"] }), /invalid or duplicate/);
  assert.throws(() => defineWorker({ ...worker, approvalRequiredActions: ["unknown.action"] }), /unique allowed actions/);
  assert.throws(() => defineWorker({ ...worker, allowedRoles: ["superuser"] }), /unknown role/);
});

test("allows an explicitly permitted action inside the authenticated tenant", () => {
  const result = evaluateWorkerAction(worker, { actor, organizationId: "hotel-a", action: "reply.draft" });
  assert.equal(result.allowed, true);
  assert.equal(result.organizationId, "hotel-a");
});

test("denies missing actors, role mismatches and tenant mismatches", () => {
  assert.equal(evaluateWorkerAction(worker, { organizationId: "hotel-a", action: "reply.draft" }).reason, "authenticated_actor_required");
  assert.equal(evaluateWorkerAction(worker, {
    actor: { ...actor, role: "viewer" }, organizationId: "hotel-a", action: "reply.draft",
  }).reason, "role_not_permitted");
  assert.equal(evaluateWorkerAction(worker, {
    actor, organizationId: "hotel-b", action: "reply.draft",
  }).reason, "tenant_scope_mismatch");
});

test("denies actions outside the worker allowlist", () => {
  assert.equal(evaluateWorkerAction(worker, {
    actor, organizationId: "hotel-a", action: "payments.refund",
  }).reason, "action_not_allowlisted");
});

test("requires a separate, tenant-matched approval for sensitive actions", () => {
  const request = { actor, organizationId: "hotel-a", action: "booking.confirm" };
  const denied = evaluateWorkerAction(worker, request);
  assert.equal(denied.allowed, false);
  assert.equal(denied.requiresApproval, true);
  assert.equal(denied.reason, "independent_approval_required");
  const allowed = evaluateWorkerAction(worker, {
    ...request,
    approval: {
      approved: true, organizationId: "hotel-a", approverUserId: "manager-b",
      approverRole: "admin", approvedAt: Date.now() - 1000,
    },
  });
  assert.equal(allowed.allowed, true);
});

test("rejects invalid, cross-tenant, future and self approvals", () => {
  const base = {
    actor, organizationId: "hotel-a", action: "booking.confirm",
    approval: { approved: true, organizationId: "hotel-a", approverUserId: "user-b", approverRole: "admin", approvedAt: Date.now() - 1000 },
  };
  const invalidApprovals = [
    { ...base.approval, approved: false },
    { ...base.approval, organizationId: "hotel-b" },
    { ...base.approval, approverUserId: actor.user_id },
    { ...base.approval, approvedAt: Date.now() + 60000 },
    { ...base.approval, approvedAt: 0 },
    { ...base.approval, approvedAt: Date.now() - 16 * 60 * 1000 },
    { ...base.approval, approverRole: "staff" },
  ];
  for (const approval of invalidApprovals) {
    assert.equal(evaluateWorkerAction(worker, { ...base, approval }).allowed, false);
  }
});


test("trusted registry validates, freezes and uniquely indexes worker definitions", () => {
  const registry = createWorkerRegistry([{
    id: "guest-support",
    purpose: "Draft and route guest support responses within approved hotel workflows.",
    allowedRoles: ["owner", "admin", "staff"],
    allowedActions: ["reply.draft"],
  }]);
  assert.equal(registry.get("guest-support").id, "guest-support");
  assert.equal(registry.get("unknown-worker"), null);
  assert.equal(registry.list().length, 1);
  assert.equal(Object.isFrozen(registry.list()), true);
  assert.throws(() => createWorkerRegistry([{
    id: "guest-support", purpose: "First definition for this worker.",
    allowedRoles: ["admin"], allowedActions: ["reply.draft"],
  }, {
    id: "guest-support", purpose: "Second definition for this worker.",
    allowedRoles: ["admin"], allowedActions: ["reply.draft"],
  }]), /Duplicate worker id/);
  assert.throws(() => createWorkerRegistry({}), /must be an array/);
});


test("policy evaluation rejects caller-constructed worker objects", () => {
  assert.throws(() => evaluateWorkerAction({
    id: "guest-support",
    allowedRoles: ["owner", "admin", "staff"],
    allowedActions: ["reply.draft"],
    approvalRequiredActions: [],
    approvalMaxAgeMs: 900000,
  }, { actor, organizationId: "hotel-a", action: "reply.draft" }), /trusted worker definition/);
});
