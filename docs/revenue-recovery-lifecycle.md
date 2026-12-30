# Revenue Recovery opportunity lifecycle

## Scope

`revenue-recovery.js` defines a deterministic domain lifecycle for tracking a revenue opportunity from identification through approval, work, and independent verification. It is not yet wired to the staff dashboard, task API, or database. Do not describe it as a live hotel feature until those integrations and tenant-isolation tests are complete.

## Lifecycle

1. **identified** — evidence and an estimated impact are recorded. The estimate is explicitly not recovered revenue.
2. **approved** — an assigned owner or authorised manager approves the proposed work.
3. **in_progress** — the approved work is underway.
4. **awaiting_verification** — work is reported complete and awaits reconciliation.
5. **verified** — a named finance/PMS source, timestamp, currency and non-negative amount are recorded.
6. **rejected** — the opportunity is closed without being counted as recovered revenue.

Terminal states are verified and rejected. The only route to verified is from awaiting_verification. Rework can move awaiting_verification back to in_progress.

## Trust boundaries

- The module validates lifecycle fields and permissions supplied by its caller; it does not authenticate actors or establish manager privileges.
- The caller must derive tenant identity from the authenticated session, enforce membership and role checks, and scope every database query by tenant.
- Persist each state change and its audit event atomically with optimistic concurrency.
- Verification evidence must be reconciled against the hotel's authoritative finance/PMS system. A staff assertion or chatbot response alone is insufficient.
- Estimated impact and verified revenue are separate fields and must never be added together.
- Amounts use integer minor currency units; currency must remain consistent through verification.
- Do not automatically change prices, inventory, bookings, payments, or staffing based on an opportunity.

## Next integration work

1. Add a tenant-scoped database table and append-only event table.
2. Connect opportunity creation to a staff-approved workflow.
3. Add authenticated API routes with CSRF protection, role checks, optimistic versioning and idempotency.
4. Link opportunities to internal staff tasks without implying task completion proves revenue.
5. Build dashboard views for owner, deadline, status, estimate, verification evidence and actual verified revenue.
6. Add PostgreSQL RLS, cross-tenant negative tests, concurrent update tests and browser interaction tests.
7. Only then enable a hotel pilot, with manager sign-off and a reconciled source integration.
