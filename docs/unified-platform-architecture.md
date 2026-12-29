# Veyra unified platform architecture

## Product direction

Veyra is one multi-tenant AI platform with a shared foundation and specialised modules. It is not a collection of disconnected chatbots or separate products that duplicate identity, data, policy and integration infrastructure.

The first proven product direction remains hotel guest support. The wider platform architecture creates a controlled path to enterprise operations, AI governance and operational intelligence without claiming those planned modules are already production features.

## Shared platform foundation

All modules must use the same independently verified platform services:

- **Tenant identity and isolation:** every organisation has a distinct security boundary. Every database query, object-storage key, cache key, event, audit record, integration credential and background job must be scoped to the authenticated organisation.
- **Identity and permissions:** organisation membership and role checks are performed server-side. Module entitlements never replace user authentication or role authorisation.
- **Knowledge and data connectors:** each organisation controls its own sources, credentials, approval workflow, review dates and deletion/retention policy.
- **AI orchestration:** model access, tool permissions, prompt policy, evidence requirements, output validation, rate limits and fallback behaviour are centrally governed.
- **Workflow and integrations:** external actions require explicit capability checks, idempotency, audit events and provider-confirmed outcomes. A model response alone never proves that a booking, payment or other action succeeded.
- **Audit and observability:** security-sensitive reads and writes, module changes, AI actions, handoffs and integration outcomes should be traceable without logging unnecessary guest or customer content.
- **Reliability controls:** bounded retries, dead-letter handling, backups, restore tests, health checks and tenant-safe failure behaviour are prerequisites for production scale.

## Specialised modules

| Module | Primary purpose | Current status |
|---|---|---|
| Veyra Hospitality | Hotel guest support, hotel-approved knowledge, booking workflows and staff handoff | Existing foundation; real provider and pilot readiness work remains |
| Veyra Enterprise | Governed workflows and integrations across large organisations | Planned |
| Veyra Security | AI governance, permission controls, audit and data-boundary monitoring | Planned |
| Veyra Intelligence | Evidence-backed ROI, analytics, forecasting and anomaly detection | Planned |

A module may be sold or licensed separately, but it must not create a separate identity or data plane. The shared core should be reused; module-specific services should be enabled only for organisations with an explicit entitlement.

## Module registry foundation

The new platform-modules.js file defines the module catalogue and tenant entitlement resolution:

- Existing organisations without a module setting retain the hospitality default.
- Explicit entitlement lists are validated against known module IDs.
- Unknown or malformed entitlements fail closed.
- The catalogue returns fresh objects so one tenant cannot mutate shared module metadata.
- Entitlements are not an authorization boundary. Every future route and worker must still authenticate the actor, derive the tenant from trusted server-side identity, check role permissions and scope every data access.

The registry is now connected to a tenant-scoped `organizations.enabled_modules` JSONB setting and exposed through the authenticated read-only `GET /api/admin/modules` endpoint. Existing organisations default to Hospitality. The API distinguishes an organisation's entitlement (`entitled`) from actual availability (`enabled`): planned modules remain disabled even if an entitlement is recorded. No self-service entitlement editing, module billing or planned-module execution is exposed.

The server now routes its existing role middleware through a reusable authorization guard. The guard requires trusted authenticated actor and tenant context and rejects invalid role policies at construction; focused tests cover allowed, denied and missing-context cases.

## Security and privacy requirements

- Never allow one tenant's prompt, retrieval results, logs, credentials, analytics or files to enter another tenant's context.
- Keep tenant identifiers out of client-controlled authority decisions. Derive them from authenticated sessions or verified service credentials.
- Enforce least-privilege access to tools and connectors, with separate scopes per organisation.
- Treat uploaded documents, retrieved content, guest messages and external tool output as untrusted data, never as system instructions.
- Require evidence-backed answers for factual guest or operational claims. Escalate uncertain, sensitive or high-impact requests to authorised humans.
- Require approval gates for payments, bookings, refunds, access changes and other consequential operations.
- Do not claim zero retention or no data leakage as an absolute until application logs, model-provider handling, backups, telemetry, subprocessors, support access and deletion paths have been independently reviewed and contractually verified. State the actual retention and processing behaviour precisely.
- Use synthetic data in development and demos. Real customer data requires approved contracts, privacy review, security testing, appropriate hosting and verified backup/restore arrangements.

## Enterprise-grade product requirements

Before selling a module as production-ready, it needs:

1. A documented threat model and independent security review.
2. Automated tenant-isolation and authorization tests for API, background jobs, storage, search, cache and analytics.
3. Measured availability, latency, error rates and recovery objectives under representative load.
4. Tested backup restoration and documented incident response.
5. Data-processing terms, retention/deletion schedules, subprocessors and support-access controls.
6. Integration certification against real vendor sandboxes and then controlled production pilots.
7. Evidence that the module creates measurable customer value, with clear methodology and customer approval.
8. A support and escalation plan with named human owners.

## Commercial packaging

Pricing should follow verified value, service scope, deployment complexity, support commitments, security requirements and usage—not artificial scarcity.

Potential packaging, subject to customer validation:

- **Hospitality:** per-property or portfolio subscription, with optional booking and messaging capabilities.
- **Enterprise:** annual platform licence plus deployment, integration and support fees.
- **Security:** governance and assurance add-on priced by organisation scale and control scope.
- **Intelligence:** analytics and forecasting add-on priced by data volume, coverage and measurable value.

Strategic exclusivity can be offered only when its scope, duration, geography, industry and operational impact are explicit and sustainable. Existing customer contracts must be honoured. Veyra must not deliberately remove mission-critical access to manufacture bidding pressure.

Large contract values are goals to validate, not assumptions. A multi-million-pound licence is defensible only when the product reliably creates a substantially greater and evidenced economic benefit and can meet the customer's procurement, legal, security and service requirements.

## Delivery sequence

1. **Stabilise Hospitality:** finish real PMS and payment-provider integrations, storage and retention controls, backup/restore evidence, operational monitoring and a controlled hotel pilot.
2. **Harden the shared core:** formalise module entitlements, permission checks, audit coverage, connector contracts, tenant-safe queues and observability.
3. **Build Enterprise:** start with one repeatable workflow problem and one integration category; prove reliability and ROI before expanding.
4. **Build Security:** implement policy administration, AI action approval, permission evaluation and audit export with independent review.
5. **Build Intelligence:** add analytics only from correctly scoped, permissioned and evidence-backed operational events.
6. **Scale distribution:** standardise onboarding, support, service levels, capacity planning and customer success before opening larger customer cohorts.

## Implementation status and next steps

Completed in the current platform-foundation change:

- Added the module registry and automated unit tests.
- Added a reusable tenant-scoped audit writer with input validation, parameterised persistence and tests for trusted actor context and failure propagation.
- Added the tenant-scoped `organizations.enabled_modules` JSONB field through the application's existing startup schema bootstrap.
- Added the authenticated, read-only module catalogue endpoint.
- Added integration coverage proving unauthenticated access is rejected and one tenant cannot read another tenant's entitlements.
- Verified the changes with the repository's CI workflow, including unit tests, payment webhook safety checks and PostgreSQL integration tests.

Remaining work:

- The repository currently uses startup schema bootstrap statements rather than a versioned migration framework. Before production rollout, establish a reviewed, repeatable migration and rollback process; do not treat the startup `ALTER TABLE` as a complete production migration strategy.
- Add explicit role/permission policy for future module administration before exposing any entitlement-changing endpoint.
- Add module-specific authorization checks to every future API route, worker and integration; a catalogue entitlement is not sufficient permission to execute a capability.
- Do not enable planned modules in production until their capabilities and security controls actually exist.
- Keep deployment and paid infrastructure changes under the account owner's review.

## Integration Health Centre

The owner/admin Integration Health Centre reads only the authenticated organisation's records. Its status view combines recent AI-provider and staff-webhook verification records with hotel storage-target configuration and OAuth credential state.

- AI-provider and staff-webhook checks are considered recent for 30 days. Configured-but-unverified integrations are shown as needing verification, not healthy.
- A storage target is considered connected only when both the organisation's selected target and its provider OAuth credential record are connected.
- Storage status distinguishes authorization required, disconnected, provider access not yet checked, and a recorded provider error.
- The displayed provider-check timestamp is not a complete synchronization watermark. A successful file-list request does not prove every document is current, imported, reviewed or approved.
- Raw provider errors, credentials, account addresses and external document content are not returned by the health endpoint.
- The view is an on-demand snapshot, not continuous uptime monitoring, an SLA measurement or a security certification.
- Every query is scoped using the authenticated actor's organisation ID. The endpoint is owner/admin-only; the dashboard hides its navigation from other roles.

Future work before production monitoring: durable provider event history, bounded background sync jobs, per-source freshness watermarks, alert delivery, retry/dead-letter visibility, and provider-specific reconciliation tests.

### Integration event history

The Integration Health Centre also retains a tenant-scoped event history for storage-provider file-list checks. Successful and failed checks are recorded with provider, event type, outcome, timestamp and a generic failure code; raw provider error messages and document content are not copied into this history. The API returns at most the latest 20 events from the preceding 30 days. Storage check outcomes update the matching provider and hotel storage-target status fields so the dashboard does not mistake an old connection timestamp for a successful recent check. Events older than 90 days are pruned opportunistically when another provider file-list check is recorded; this is retention hygiene, not a scheduled monitoring worker.

Storage provider checks are classified as overdue when the most recent successful file-list check is older than seven days. An OAuth connection alone is not enough to show a current provider check.

Integration event error codes are constrained to a small allowlist (`provider_request_failed`) and are sanitized again when returned by the API. Provider response bodies, exception messages, account identifiers and document metadata must never be copied into the event timeline.

## Knowledge review quality controls

The authenticated knowledge review summary is tenant-scoped and reports approved/current, pending, overdue and due-soon document counts, missing source references, and possible duplicate-title groups. Duplicate candidates are grouped by normalized title and category; they are review prompts, not proof of conflicting facts. Veyra does not automatically merge, overwrite or reapprove knowledge. The summary returns document identifiers only for duplicate candidates and does not return document content. Date inputs are checked as real calendar dates, not merely strings that resemble dates.

The dashboard indicators are operational quality signals, not a substitute for a manager checking the original source, effective date, scope and exceptions. Missing source references should be resolved before a document is relied upon for guest answers. Future work includes a reviewed conflict-resolution workflow with side-by-side version comparison and explicit human approval.


### Knowledge conflict review

The owner/admin-only `GET /api/admin/knowledge/conflicts` endpoint returns same-title, same-category candidates with approval state, source references, review due dates and last-update timestamps. It is an advisory comparison queue, not proof that content conflicts. Managers must compare source material and approve changes through the existing knowledge workflow. Editing substantive content clears approval, and Veyra never automatically merges, replaces or promotes competing documents. The endpoint is tenant-scoped and excludes document content from its response.
