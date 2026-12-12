# Tenant-specific privacy approval gate

## Status

The tenant-scoped approval ledger and its database-level role/RLS, immutability, audit, revocation, and cross-tenant isolation checks are implemented. They passed CI run #2825 on commit `5d3d0f51ff262d25675533b98c3ad9e951c9cc27`.

**Runtime status (partial):** a shared fail-closed approval checker is implemented and wired into the public guest-chat transaction before retention cleanup, knowledge reads, or message writes. It checks the latest tenant approval for exact scope, policy version/digest, expiry, and revocation, plus a platform enable switch. A second check is made before the assistant response is persisted. Unit tests cover missing, expired, revoked, mismatched, future-dated, and disabled cases.

Public guest chat is deliberately still blocked: the guest notice/consent workflow does not exist, so the production app has no trusted verifier configured and `hasGuestNoticeEvidence` returns false. Policy version/digest and platform enablement must also be configured. Owner/admin approval and one-way revocation endpoints are now implemented, with policy version/digest binding, bounded expiry validation, tenant scoping, and database-triggered audit events. The API integration test exercises grant, separate booking scope, revocation, repeated-revocation rejection, and audit history. The booking intake endpoint now checks the separate booking-data scope before idempotency lookups or storing guest details. Both guest chat and booking intake remain deliberately blocked by default: `createApp` denies notice verification unless a trusted server-side verifier is explicitly supplied. A test-only verifier is used solely with synthetic CI data to exercise the downstream flows; a production verifier and guest notice/consent evidence workflow do not yet exist. Payment-session processing has no public runtime endpoint yet, and background-job rechecks remain unimplemented. This document does not establish legal compliance.

Do not enable guest-data processing or automated booking until all required runtime gates, guest notice/consent, API controls, and job rechecks are implemented, tested, and explicitly approved by an authorized hotel representative.

## Separate concepts

Do not treat these as interchangeable:

- **Hotel authorization:** an owner/admin explicitly authorizes Veyra to process the hotel's guest data for defined purposes under a specific policy version.
- **Guest notice/consent:** the hotel's own legal and operational requirements for informing guests or obtaining consent. Hotel authorization does not replace this.
- **Retention configuration:** the hotel's selected retention period. A retention-days value is not proof of authorization.
- **Platform emergency switch:** a global operator control. It is an additional kill switch, not a substitute for tenant-level authorization.

## Required approval record

The database implementation should store a tenant-scoped, versioned approval record containing:

- tenant ID;
- approval scope/purpose (initially guest conversation processing; booking data processing must be a separately explicit scope);
- immutable policy version and SHA-256 digest of the exact policy presented;
- approving owner/admin user ID;
- approval timestamp;
- optional expiry timestamp;
- revocation timestamp, revoking user ID, and a bounded reason code;
- created/updated timestamps and a monotonically increasing version.

The database must enforce tenant isolation with forced row-level security. Only an authenticated tenant owner/admin may create, renew, or revoke approval. Staff/viewers may not grant approval. Approval and revocation must generate content-free audit events. Historical approvals must not be overwritten or deleted.

## Runtime gate

A server-side authorization service must fail closed unless all of the following are true:

1. the request is authenticated and the tenant is resolved from the verified session/membership, never from a client-supplied tenant ID;
2. the tenant has a current, unexpired, non-revoked approval for the exact processing scope;
3. the approved policy version/digest matches the policy currently presented to the hotel;
4. the platform-wide emergency switch is enabled;
5. any separate guest-facing notice/consent requirement applicable to the operation has been satisfied and recorded by the relevant workflow.

The gate must be checked at every relevant entry point, not only at onboarding: guest conversation creation/message processing, knowledge ingestion that may contain guest data, booking creation, payment-session creation, and background jobs that process guest data. Background jobs must re-check current approval when they execute; a queued job must not rely on approval that may since have been revoked.

On revocation or expiry, stop new processing for the affected scope, prevent new guest-data jobs from starting, and route pending booking/payment cases to a safe staff-review path. Do not automatically delete records that must be retained for accounting, dispute handling, or legal reasons; apply the hotel's documented retention and deletion policy through a separately reviewed process.

## Required tests before enabling

- No approval, expired approval, revoked approval, wrong scope, and stale policy digest all deny processing.
- A tenant A approval cannot authorize tenant B.
- Staff and viewer roles cannot approve or revoke.
- Owner/admin approval and revocation are audited without copying guest content or policy secrets into audit metadata.
- Revocation between job enqueue and job execution prevents the job from processing guest data.
- A global emergency disable still blocks a tenant with valid approval.
- A tenant approval never substitutes for guest notice/consent checks.
- Database RLS is tested using a non-owner, non-superuser runtime role.

## Delivery sequence

1. Review the exact policy wording and data-flow inventory with a qualified privacy professional and the hotel; obtain parent/guardian and appropriate adult/operator involvement for any real agreement or customer data.
2. Implement the append-only tenant approval schema and database-level role/RLS tests.
3. Implement authenticated owner/admin approval and revocation endpoints with audit events.
4. Implement a shared fail-closed authorization service and wire it into every guest-data entry point and background worker.
5. Add UI that displays the exact policy version/digest being approved and the current scope/status.
6. Run migration, API, RLS, revocation-race, and background-job tests using synthetic data.
7. Only after those checks and the hotel's written authorization should a supervised pilot be considered.

Until steps 2–6 are complete and verified, this is a documented requirement—not a working product control.
