"use strict";

const DEFAULT_ENABLED_MODULES = Object.freeze(["hospitality"]);

const PLATFORM_MODULES = Object.freeze([
  Object.freeze({
    id: "hospitality",
    name: "Veyra Hospitality",
    availability: "foundation",
    summary: "Hotel guest support, approved hotel knowledge, booking workflows and staff handoff.",
    capabilities: Object.freeze(["guest-support", "hotel-knowledge", "booking-workflows", "staff-handoff", "hotel-integrations"]),
  }),
  Object.freeze({
    id: "enterprise",
    name: "Veyra Enterprise",
    availability: "planned",
    summary: "Governed business workflows and integrations for large organisations.",
    capabilities: Object.freeze(["workflow-orchestration", "enterprise-integrations", "approval-workflows", "service-level-monitoring"]),
  }),
  Object.freeze({
    id: "security",
    name: "Veyra Security",
    availability: "planned",
    summary: "Central policy, access governance and auditable AI operations.",
    capabilities: Object.freeze(["ai-governance", "permission-controls", "audit-trails", "data-boundary-monitoring"]),
  }),
  Object.freeze({
    id: "intelligence",
    name: "Veyra Intelligence",
    availability: "planned",
    summary: "Evidence-backed analytics, forecasting and operational insights.",
    capabilities: Object.freeze(["operational-analytics", "evidence-backed-roi", "forecasting", "anomaly-detection"]),
  }),
]);

const MODULE_BY_ID = new Map(PLATFORM_MODULES.map((module) => [module.id, module]));

function getPlatformModule(moduleId) {
  return MODULE_BY_ID.get(String(moduleId || "")) || null;
}

/**
 * Resolve module entitlements recorded for one organisation.
 * Legacy organisations without a setting retain the hospitality default.
 * This helper is not an authorization boundary: callers must still
 * authenticate the user, authorize the role and scope the tenant.
 */
function resolveEnabledModules(organization) {
  if (!organization || typeof organization !== "object" || Array.isArray(organization)) {
    throw new TypeError("A tenant organization object is required.");
  }
  if (!Object.prototype.hasOwnProperty.call(organization, "enabledModules")) {
    return [...DEFAULT_ENABLED_MODULES];
  }
  if (!Array.isArray(organization.enabledModules)) {
    throw new TypeError("enabledModules must be an array.");
  }

  const resolved = [];
  const seen = new Set();
  for (const moduleId of organization.enabledModules) {
    if (typeof moduleId !== "string" || !MODULE_BY_ID.has(moduleId)) {
      throw new Error("Unknown Veyra module entitlement.");
    }
    if (!seen.has(moduleId)) {
      seen.add(moduleId);
      resolved.push(moduleId);
    }
  }
  return resolved;
}

function isModuleEnabledForOrganization(organization, moduleId) {
  if (!MODULE_BY_ID.has(String(moduleId || ""))) return false;
  return resolveEnabledModules(organization).includes(moduleId);
}

function listOrganizationModules(organization) {
  const enabled = new Set(resolveEnabledModules(organization));
  return PLATFORM_MODULES.map((module) => ({
    id: module.id,
    name: module.name,
    availability: module.availability,
    summary: module.summary,
    capabilities: [...module.capabilities],
    entitled: enabled.has(module.id),
    enabled: enabled.has(module.id) && module.availability === "foundation",
  }));
}

module.exports = {
  DEFAULT_ENABLED_MODULES,
  PLATFORM_MODULES,
  getPlatformModule,
  resolveEnabledModules,
  isModuleEnabledForOrganization,
  listOrganizationModules,
};
