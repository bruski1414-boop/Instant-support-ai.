"use strict";

const VALID_ROLES = new Set(["owner", "admin", "staff", "viewer"]);

function createRoleGuard(...allowedRoles) {
  if (allowedRoles.length === 0 ||
      allowedRoles.some((role) => typeof role !== "string" || !VALID_ROLES.has(role))) {
    throw new TypeError("At least one valid Veyra role is required.");
  }
  const allowed = new Set(allowedRoles);
  return function requireRole(req, res, next) {
    // Authentication middleware must run first and populate req.actor from
    // the server-side session. Never accept role or tenant scope from a body.
    if (!req.actor || typeof req.actor.user_id !== "string" ||
        typeof req.actor.organization_id !== "string") {
      return res.status(401).json({ error: "Sign in required." });
    }
    if (!allowed.has(req.actor.role)) {
      return res.status(403).json({ error: "Insufficient permissions." });
    }
    return next();
  };
}

module.exports = { VALID_ROLES, createRoleGuard };
