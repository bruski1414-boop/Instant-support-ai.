# Veyra Operations — task workflow specification

**Status: internal task queue implemented; verification is automated in CI.** The repository contains migration `006_operations_tasks.sql`, authenticated tenant-scoped `/api/tasks` endpoints, a staff dashboard queue, and a PostgreSQL-backed lifecycle check in `scripts/auth-integration-check.js`. This is an internal staff workflow only; it does not dispatch physical hotel services.

## Product goal

Convert guest requests into accountable, trackable hotel work. Veyra must distinguish a request being received from a task being accepted, completed, or verified. A chatbot response alone is never proof that an employee or external system performed the work.

## First release scope

Start with internal tasks that appear in the authenticated staff dashboard. Do not call external systems, message guests, charge money, change reservations, or dispatch safety-critical services in this first release.

Initial task categories: housekeeping_request, buggy_transport_request, maintenance_request, restaurant_enquiry, concierge_request, other_staff_request. Each category must be configurable per hotel.

## Data model proposal

### tasks
- id: UUID primary key
- tenant_id: UUID, required
- conversation_id: UUID, nullable, composite foreign key to conversations(tenant_id, id)
- category: allowlisted category string
- title: short staff-facing summary
- description: bounded text; avoid unnecessary guest personal data
- status: pending, assigned, in_progress, completed, cancelled, needs_attention
- priority: normal or high; do not let a guest or model independently create emergency dispatch priority
- assigned_to_user_id: nullable UUID, membership-scoped
- created_by: guest, staff, or system
- created_at, updated_at, completed_at: timestamps
- idempotency_key: opaque client/request key, unique within a tenant
- version: integer for optimistic concurrency

### task_events
Append-only event history: id, tenant_id, task_id, actor_user_id, event_type, previous_status, new_status, safe metadata JSON, created_at.

Never store payment credentials, full card details, passwords, or unnecessary sensitive guest information in task descriptions or metadata.

## State machine
- pending → assigned, cancelled, needs_attention
- assigned → in_progress, pending, cancelled, needs_attention
- in_progress → completed, assigned, needs_attention
- needs_attention → assigned, cancelled
- completed and cancelled are terminal in the initial release

A transition must be validated server-side inside a transaction. Invalid transitions return a conflict response and do not create an event. Reopening a terminal task requires a separately designed, audited administrative action.

## Proposed API contract
All staff endpoints require an authenticated session, CSRF protection for mutations, selected tenant membership, and server-side role checks. Tenant IDs must be derived from authenticated workspace membership, not trusted from arbitrary request bodies.
- GET /api/tasks?status=&category= — list up to 100 tasks for the active tenant, prioritising pending and needs-attention work.
- POST /api/tasks — create an internal task; validate category, title, description, conversation ownership, and idempotency key.
- GET /api/tasks/:id — fetch one tenant-scoped task and its event history.
- PATCH /api/tasks/:id — assign or transition a task using optimistic version checking.
Task detail returns the bounded event history. A separate staff-note endpoint is not implemented in this release; do not imply that task comments can be added.

The public guest chat must not gain direct access to staff task mutation endpoints. A future guest-intent classifier may propose a task, but staff-facing creation must be separately validated and marked as awaiting staff acceptance until the hotel approves an automation policy.

## Permission model
- owner/admin: view and manage all tasks in the tenant; configure category-to-department routing.
- staff: view tasks permitted by hotel policy; update assigned tasks and add permitted notes.
- viewer: read-only task visibility only if explicitly enabled.
- guest: no staff task API access.

All permissions must be checked server-side for every request. Hiding a dashboard button is not access control.

## Reliability requirements
- Create the task and its first event in one database transaction.
- Enforce tenant-scoped uniqueness for idempotency keys.
- Use optimistic concurrency to prevent overwriting changes.
- Keep external integrations out of the first release; future connectors require an outbox, provider-specific idempotency, bounded retries, timeout states, and reconciliation.
- A timeout or uncertain result must be represented as needs_attention, not completed.
- Task status completed means an authorised staff member marked the internal task complete. It does not independently verify physical service delivery.

## Security and privacy requirements
- Enable and FORCE PostgreSQL row-level security on both tables.
- Use composite tenant foreign keys for conversation and task relationships.
- Add indexes beginning with tenant_id for common task queue queries.
- Add database constraints for status, category, bounded strings, and version.
- Make task_events append-only for the application runtime role.
- Record status transitions and assignment changes in the event log.
- Add negative tests for cross-tenant reads, writes, guessed task IDs, mismatched conversation IDs, and invalid assignee memberships.
- Ensure task descriptions and logs do not leak into third-party notifications by default.
- Apply the hotel's retention and deletion policy to task data, with an explicit policy for tasks linked to conversations.

## Required automated tests
1. A tenant cannot list, read, update, or create tasks under another tenant.
2. A task cannot reference another tenant's conversation or staff user.
3. Repeating the same idempotency key returns the original task rather than creating a duplicate.
4. Invalid state transitions fail without changing the task or appending an event.
5. Concurrent updates with an old version return a conflict.
6. Staff cannot perform owner/admin-only configuration actions.
7. Viewer permissions remain read-only.
8. Event history is append-only for the runtime role.
9. Oversized and malformed input is rejected.
10. Guest chat cannot claim a task was assigned, accepted, or completed without a persisted task record and authorised workflow event.

## Delivery checklist
- [x] Review this design against current auth, tenant transaction, RLS, audit, and dashboard patterns.
- [x] Add migration and restricted-runtime grants/policies.
- [x] Extend readiness checks to require the new tables and RLS policies.
- [x] Implement task service functions and authenticated endpoints.
- [x] Add dashboard task queue, filters, assignment, and status history.
- [x] Add PostgreSQL lifecycle, RLS, append-only history, and cross-tenant regression tests. Browser-specific task interactions remain a follow-up.
- [x] Update README with the actual migration sequence and current feature boundary. Pilot runbook alignment remains a follow-up.
- [ ] Run full CI and inspect actual results (pending the current commit's workflow run).
- [ ] Keep all external actions disabled until a hotel approves a specific integration and sandbox.

## Explicit non-goals for the first release
This specification does not authorise autonomous room-service dispatch, buggy dispatch, maintenance dispatch, reservation creation, payment collection, emergency response, staff scheduling, or outbound guest messaging. These require hotel-defined operating procedures, provider integrations, human confirmation, and separate safety/security review.