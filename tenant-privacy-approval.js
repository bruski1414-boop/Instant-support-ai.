"use strict";

const PROCESSING_SCOPES = new Set([
  "guest_conversation_processing",
  "booking_data_processing",
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Checks the latest tenant decision for one processing scope.
 * This function deliberately fails closed: configuration, hotel approval,
 * policy version/digest, expiry/revocation, platform switch, and guest notice
 * are independent requirements.
 *
 * guestNoticeSatisfied must only be true when the calling workflow has
 * verified and recorded the applicable guest-facing notice/consent.
 */
async function checkTenantPrivacyApproval(client, options = {}) {
  const {
    tenantId,
    scope,
    policyVersion,
    policySha256,
    processingEnabled,
    guestNoticeSatisfied,
    now = new Date(),
  } = options;

  if (!client || typeof client.query !== "function") {
    return { allowed: false, reason: "approval_store_unavailable" };
  }
  if (!UUID_PATTERN.test(String(tenantId || "")) || !PROCESSING_SCOPES.has(scope)) {
    return { allowed: false, reason: "invalid_scope_or_tenant" };
  }
  if (typeof policyVersion !== "string" || !policyVersion.trim() || policyVersion.length > 80 ||
      typeof policySha256 !== "string" || !SHA256_PATTERN.test(policySha256)) {
    return { allowed: false, reason: "policy_configuration_missing" };
  }

  const result = await client.query(
    `SELECT policy_version, policy_sha256, approved_at, expires_at, revoked_at
       FROM tenant_privacy_approvals
      WHERE tenant_id = $1 AND processing_scope = $2
      ORDER BY approved_at DESC, created_at DESC
      LIMIT 1`,
    [tenantId, scope],
  );
  const approval = result.rows?.[0];
  if (!approval) return { allowed: false, reason: "approval_missing" };

  const instant = now instanceof Date ? now : new Date(now);
  const approvedAt = new Date(approval.approved_at);
  if (!Number.isFinite(instant.getTime()) || !Number.isFinite(approvedAt.getTime()) ||
      approvedAt.getTime() > instant.getTime()) {
    return { allowed: false, reason: "approval_timestamp_invalid" };
  }
  if (approval.revoked_at != null) return { allowed: false, reason: "approval_revoked" };
  if (approval.expires_at != null) {
    const expiresAt = new Date(approval.expires_at);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= instant.getTime()) {
      return { allowed: false, reason: "approval_expired" };
    }
  }
  if (approval.policy_version !== policyVersion || String(approval.policy_sha256).toLowerCase() !== policySha256.toLowerCase()) {
    return { allowed: false, reason: "policy_mismatch" };
  }
  if (processingEnabled !== true) return { allowed: false, reason: "platform_processing_disabled" };
  if (guestNoticeSatisfied !== true) return { allowed: false, reason: "guest_notice_not_satisfied" };

  return { allowed: true, reason: "approved" };
}

function validatePrivacyApprovalRequest(input, now = new Date()) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !PROCESSING_SCOPES.has(input.scope)) return null;
  let expiresAt = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
    if (typeof input.expiresAt !== "string") return null;
    const parsed = new Date(input.expiresAt);
    const instant = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(parsed.getTime()) || !Number.isFinite(instant.getTime()) ||
        parsed.getTime() <= instant.getTime() ||
        parsed.getTime() > instant.getTime() + 5 * 366 * 24 * 60 * 60 * 1000) return null;
    expiresAt = parsed.toISOString();
  }
  return { scope: input.scope, expiresAt };
}

const REVOCATION_REASONS = new Set([
  "hotel_request",
  "policy_changed",
  "security_concern",
  "administrative",
]);

function validatePrivacyRevocationRequest(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      !REVOCATION_REASONS.has(input.reasonCode)) return null;
  return { reasonCode: input.reasonCode };
}

module.exports = {
  checkTenantPrivacyApproval,
  validatePrivacyApprovalRequest,
  validatePrivacyRevocationRequest,
};
