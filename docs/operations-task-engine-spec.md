# Veyra Operations — Task Engine Contract

## Scope

Migration `006_hotel_task_engine.sql` adds tenant-scoped task records and append-only task history. It is a persistence foundation, not a complete task API or a live hotel integration. Do not expose it to guest traffic until the application routes, UI, permissions, and PostgreSQL integration tests are implemented.

## Task record

Each task belongs to exactly one tenant and may be linked to one conversation in that same tenant. Supported task types are housekeeping, buggy, maintenance, restaurant, concierge, and other. Tasks carry a title, description, priority, department, optional staff assignee, optional due date, status, timestamps, and an optional idempotency key.

The database enforces:
- Tenant-scoped composite keys and foreign keys for conversations and staff membership.
- Row-level security on both task tables using the transaction-local tenant context.
- A unique idempotency key per tenant when a key is supplied.
- Bounded title, description, department, and event metadata sizes.
- A completion timestamp if and only if status is `completed`.

## Status model

Allowed statuses: `open`, `assigned`, `in_progress`, `blocked`, `completed`, `cancelled`.

The API must enforce these transitions in a transaction:
- `open -> assigned | cancelled`
- `assigned -> open | in_progress | cancelled`
- `in_progress -> blocked | completed | assigned | cancelled`
- `blocked -> assigned | in_progress | cancelled`
- `completed` and `cancelled` are terminal in the first release.

A transition must update the task and append its `status_changed` event atomically. Reopening terminal tasks is deliberately excluded until a reviewed workflow exists.

## Event history

Every create, assignment, unassignment, status, priority, due-date, comment, and system-escalation action must append a `hotel_task_events` row in the same transaction as its task mutation. Events include the actor (nullable for system-originated events), event type, relevant status pair, structured details, and server timestamp.

The database trigger rejects updates and deletes to event rows. Corrections must be represented by a new event, never by rewriting history.

## Required API safeguards before use

1. Resolve the tenant and user from the authenticated session and active membership; never trust a tenant ID supplied by a browser.
2. Set tenant/user context transaction-locally and run all reads/writes through the restricted runtime database role.
3. Validate role permissions server-side for create, assign, reassign, update, comment, and complete actions.
4. Require an idempotency key for guest-originated task creation. A repeated key in the same tenant must return the original task and must not enqueue another real-world action.
5. Append event history in the same database transaction as each mutation.
6. Return explicit conflict responses for invalid status transitions; do not silently coerce states.
7. Keep external dispatch disabled until an approved connector exists. A database task is not proof that housekeeping, transport, maintenance, or a reservation has been executed.
8. Escalate failed, ambiguous, overdue urgent, and permission-denied actions to the staff inbox.

## Verification still required

- Apply migrations 001–006 to disposable PostgreSQL 16 in CI.
- Test cross-tenant read and write denial for both tables with the restricted runtime role.
- Test same-tenant idempotency and cross-tenant reuse of the same key.
- Test all allowed and rejected transitions, completion timestamp constraints, and atomic event creation.
- Test that task events cannot be updated or deleted by the runtime role.
- Test assignment to a member of another tenant is rejected.
- Add authenticated API and staff inbox tests before describing this as an operational feature.

No live hotel actions, PMS/CRS booking, payment collection, or outbound guest messaging are implemented by this migration.
