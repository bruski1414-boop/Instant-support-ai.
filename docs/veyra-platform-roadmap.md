# Veyra Hospitality Platform Roadmap

## Product direction

Veyra is intended to become a private hospitality intelligence and operations platform. The product must earn hotel adoption through measurable service quality, safe execution, strong tenant isolation, and dependable integrations—not through feature count or lock-in.

This roadmap is a product and engineering plan. Items marked as future are not implemented merely because they appear here.

## Product pillars

### 1. Veyra Intelligence — private hotel knowledge

Goal: provide each property with a dependable, source-grounded assistant.

Capabilities to build:
- Connect approved hotel knowledge sources through least-privilege, read-only integrations.
- Track source, owner, last-sync time, version, and approval status for every knowledge item.
- Detect conflicting or stale information and route it to an authorised hotel approver.
- Answer from approved tenant-scoped sources; abstain and hand off when evidence is missing.
- Provide evaluation sets for each hotel using synthetic and hotel-approved test questions.

Acceptance criteria:
- Automated tests prove that one tenant cannot retrieve another tenant's documents or answers.
- Every factual answer can be traced to approved source material.
- Unverified prices, availability, policies, and booking status are never invented.
- Revocation of a source connection stops future syncs and access.

### 2. Veyra Operations — controlled task execution

Goal: turn guest requests into trackable, authorised work.

Capabilities to build:
- A tenant-scoped task model with status, priority, assignee/department, timestamps, and audit history.
- A typed action catalogue (for example housekeeping request, buggy request, maintenance request, restaurant enquiry).
- Explicit confirmation before consequential actions; permissions and policy checks on every execution.
- Idempotency keys, retry handling, timeout states, and clear failure reporting.
- Staff inbox views for assignment, progress, completion, and guest follow-up.

Acceptance criteria:
- Every task is linked to its tenant and originating conversation.
- Duplicate delivery cannot create duplicate real-world actions.
- Failed or ambiguous actions remain visible and escalate to staff.
- No reservation is described as confirmed without an authoritative PMS/CRS confirmation.

### 3. Veyra Revenue — measurable, transparent commercial outcomes

Goal: help hotels offer relevant services and understand attributable outcomes.

Capabilities to build:
- Hotel-configured offers with eligibility, availability source, price source, and approval rules.
- Guest consent and clear opt-out controls for promotional messages.
- An event ledger for offer shown, guest accepted/declined, and provider-confirmed purchase.
- Dashboards that distinguish attributed revenue from estimated or influenced revenue.
- No fabricated ROI: report only events supported by a connected system or documented staff confirmation.

Acceptance criteria:
- Revenue totals are reproducible from auditable source events.
- Estimates are labelled separately from confirmed revenue.
- Offers respect hotel rules, guest preferences, and applicable consent requirements.

### 4. Veyra Staff — employee copilot

Goal: reduce staff search and coordination overhead without replacing human accountability.

Capabilities to build:
- Role-aware staff assistant for reception, concierge, housekeeping, maintenance, and management.
- Permission-filtered answers and task views.
- Shift handover summaries based only on authorised operational records.
- Staff review and approval for sensitive, financial, safety, and guest-impacting decisions.
- Feedback controls to flag incorrect answers and improve evaluation coverage.

Acceptance criteria:
- Role and property permissions are enforced server-side, not only in the UI.
- Staff can inspect the source and timestamp behind operational answers.
- High-impact actions always have a named human owner and audit trail.

### 5. Veyra Network — multi-property intelligence

Goal: support hotel groups while preserving property-level data boundaries.

Capabilities to build:
- Explicit group, property, and user membership hierarchy.
- Group-level roles and property-scoped permissions.
- Aggregated reporting with documented metrics and minimum-data safeguards.
- No cross-property guest conversation or document access by default.
- Group configuration templates with property-level overrides and audit history.

Acceptance criteria:
- Automated tests prove property users cannot access other properties without an explicit authorised group permission.
- Group reports expose only approved aggregate metrics.
- Every cross-property permission is reviewable and revocable.

## Platform foundations required across all pillars

1. **Tenant isolation:** database row-level security, tenant context validation, negative cross-tenant tests, and separate credentials for privileged administration.
2. **Security:** least privilege, secret rotation, verified TLS, dependency updates, rate limits, CSRF protection, audit logs, and independent security review before production.
3. **Privacy:** data minimisation, documented retention, deletion and export workflows, source revocation, and clear customer data-processing terms reviewed by qualified adults and counsel.
4. **Reliability:** health/readiness checks, structured logs, alerting, backups with restore tests, bounded retries, idempotency, and incident procedures.
5. **Evaluation:** synthetic test suites, per-hotel acceptance tests, grounded-answer checks, escalation tests, and regression gates in CI.
6. **Human operations:** clear ownership, staff fallback, support procedures, and no autonomous consequential decisions without hotel-authorised controls.

## Delivery sequence

### Phase 0 — verify the current MVP
- Re-run the existing unit, browser, and PostgreSQL integration tests.
- Inspect current migrations, tenant policies, auth/session handling, staff inbox, and integration-secret lifecycle.
- Record known gaps and establish a reproducible baseline.
- Do not enable real guest traffic.

### Phase 1 — reliable operational task foundation
- Design and implement tenant-scoped tasks and an append-only task event history.
- Add role/permission checks, idempotent task creation, status transitions, and staff inbox integration.
- Add tests for cross-tenant denial, duplicate requests, invalid transitions, and escalation.
- Start with internal/demo tasks only; no external side effects until an approved connector exists.

### Phase 2 — source-grounded intelligence
- Add source provenance and freshness metadata to knowledge ingestion.
- Add conflict detection, approval workflow, and answer-to-source evaluation.
- Test unknown questions, stale facts, prompt injection, and tenant isolation.

### Phase 3 — first official hotel-system connector
- Select one PMS/CRS with an authorised hotel partner.
- Obtain official sandbox credentials and API documentation through the hotel/operator.
- Implement read-only availability and booking lookup first.
- Add reservation creation or modification only after payment, consent, permissions, idempotency, and authoritative confirmation flows are reviewed and tested.

### Phase 4 — revenue and staff workflows
- Add approved offers and confirmed-outcome attribution.
- Add role-aware employee copilot and shift handover summaries.
- Validate value with a supervised pilot and hotel-approved metrics.

### Phase 5 — multi-property network
- Add explicit group hierarchy and aggregate analytics only after property isolation and audit controls are independently reviewed.

## Release gates

No feature is production-ready solely because code exists or CI passes. Before a supervised hotel pilot, require:
- Hosted staging with a restricted database role and verified TLS.
- Successful production preflight and live health/readiness checks.
- Backup restoration, retention, deletion, and export verification.
- Independent security/privacy review.
- Synthetic live-model evaluation with approved budget.
- Hotel-approved connector access and end-to-end sandbox tests.
- Human escalation and incident-response rehearsal.
- Written approval from the hotel and an authorised adult/operator.

## Current status

The repository README describes an early tenant-aware MVP with authentication, approved knowledge, public guest chat, conversation storage, staff handoff, and Slack incoming-webhook foundations. It explicitly identifies live hosted database provisioning, production review, PMS/booking/payment connectors, outbound staff-to-guest messaging, and production monitoring as outstanding. Verify this status against the current branch and CI before relying on it.

Do not market future roadmap items as existing capabilities. Do not promise 99.99% accuracy, zero data retention, guaranteed revenue, or production-grade security without evidence and independent validation.
