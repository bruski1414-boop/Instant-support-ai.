"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { checkTenantPrivacyApproval, validatePrivacyApprovalRequest, validatePrivacyRevocationRequest } = require("./tenant-privacy-approval");

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const POLICY_VERSION = "2026-12";
const POLICY_SHA256 = "a".repeat(64);
const NOW = new Date("2026-12-12T12:00:00.000Z");

function approval(overrides = {}) {
  return {
    policy_version: POLICY_VERSION,
    policy_sha256: POLICY_SHA256,
    approved_at: new Date("2026-12-01T12:00:00.000Z"),
    expires_at: null,
    revoked_at: null,
    ...overrides,
  };
}

function clientWith(row) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: row ? [row] : [] };
    },
  };
}

function options(overrides = {}) {
  return {
    tenantId: TENANT,
    scope: "guest_conversation_processing",
    policyVersion: POLICY_VERSION,
    policySha256: POLICY_SHA256,
    processingEnabled: true,
    guestNoticeSatisfied: true,
    now: NOW,
    ...overrides,
  };
}

test("allows only the latest active approval for the exact tenant scope and policy", async () => {
  const client = clientWith(approval());
  assert.deepEqual(await checkTenantPrivacyApproval(client, options()), { allowed: true, reason: "approved" });
  assert.deepEqual(client.calls[0].params, [TENANT, "guest_conversation_processing"]);
  assert.match(client.calls[0].sql, /ORDER BY approved_at DESC, created_at DESC/);
});

test("fails closed when no approval exists", async () => {
  assert.equal((await checkTenantPrivacyApproval(clientWith(null), options())).reason, "approval_missing");
});

test("fails closed for revoked or expired approval", async () => {
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval({ revoked_at: NOW })), options())).reason, "approval_revoked");
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval({ expires_at: NOW })), options())).reason, "approval_expired");
});

test("fails closed for wrong policy version or digest", async () => {
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval({ policy_version: "old" })), options())).reason, "policy_mismatch");
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval({ policy_sha256: "b".repeat(64) })), options())).reason, "policy_mismatch");
});

test("fails closed when platform processing switch is disabled", async () => {
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval()), options({ processingEnabled: false }))).reason, "platform_processing_disabled");
});

test("fails closed until guest notice/consent is verified by the calling workflow", async () => {
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval()), options({ guestNoticeSatisfied: false }))).reason, "guest_notice_not_satisfied");
});

test("fails closed for invalid tenant, scope, or policy configuration", async () => {
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval()), options({ tenantId: "not-a-uuid" }))).reason, "invalid_scope_or_tenant");
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval()), options({ scope: "all_processing" }))).reason, "invalid_scope_or_tenant");
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval()), options({ policySha256: "not-a-digest" }))).reason, "policy_configuration_missing");
});

test("fails closed when approval timestamp is in the future", async () => {
  assert.equal((await checkTenantPrivacyApproval(clientWith(approval({ approved_at: new Date("2026-12-13T00:00:00.000Z") })), options())).reason, "approval_timestamp_invalid");
});

test("propagates approval-store errors so callers can abort the transaction", async () => {
  const client = { async query() { throw new Error("database unavailable"); } };
  await assert.rejects(checkTenantPrivacyApproval(client, options()), /database unavailable/);
});

test("approval request validation accepts only supported scopes and bounded future expiry", () => {
  assert.deepEqual(validatePrivacyApprovalRequest({ scope: "booking_data_processing" }, NOW), {
    scope: "booking_data_processing", expiresAt: null,
  });
  assert.deepEqual(validatePrivacyApprovalRequest({ scope: "guest_conversation_processing", expiresAt: "2027-01-01T00:00:00.000Z" }, NOW), {
    scope: "guest_conversation_processing", expiresAt: "2027-01-01T00:00:00.000Z",
  });
  assert.equal(validatePrivacyApprovalRequest({ scope: "all_data" }, NOW), null);
  assert.equal(validatePrivacyApprovalRequest({ scope: "booking_data_processing", expiresAt: "2026-12-01T00:00:00.000Z" }, NOW), null);
  assert.equal(validatePrivacyApprovalRequest({ scope: "booking_data_processing", expiresAt: "not-a-date" }, NOW), null);
  assert.equal(validatePrivacyApprovalRequest({ scope: "booking_data_processing", expiresAt: "2035-01-01T00:00:00.000Z" }, NOW), null);
});

test("revocation request validation accepts only the database reason codes", () => {
  assert.deepEqual(validatePrivacyRevocationRequest({ reasonCode: "hotel_request" }), { reasonCode: "hotel_request" });
  assert.equal(validatePrivacyRevocationRequest({ reasonCode: "guest_changed_mind" }), null);
  assert.equal(validatePrivacyRevocationRequest([]), null);
});
