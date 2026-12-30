# Revenue Recovery persistence design

Migration `016_revenue_opportunities.sql` adds a tenant-isolated persistence layer for the deterministic lifecycle in `revenue-recovery.js`.

## Controls

- Every opportunity is scoped by tenant and its owner/creator must be a member of that tenant.
- Estimates and verified revenue are stored separately as integer minor currency units.
- A verified opportunity requires a non-negative verified amount, matching ISO currency, named finance/PMS source and timestamp.
- Database constraints and a trigger prevent skipping approval/work/verification stages, changing tenant identity, or changing the version by anything other than one.
- Opportunity event history is append-only for ordinary application roles and tenant-scoped with forced row-level security.
- The schema performs no external action and does not establish that a finance/PMS source is truthful; the future service must validate source access and reconcile records.

## Required service transaction

When the API is implemented, every create/update must run in a tenant transaction:
1. Derive tenant and actor from authenticated workspace session.
2. Enforce role and owner permissions server-side.
3. Lock or compare the opportunity version.
4. Validate transition and verification evidence.
5. Update the opportunity and insert its event in the same transaction.
6. Write an audit event and return a conflict on stale versions.
7. Never accept tenant IDs, role claims, or verification status from untrusted client fields.

## Deployment boundary

This migration is schema groundwork only. It does not make Revenue Recovery visible in the dashboard or create API endpoints. Apply it only after reviewing the existing migration runner and backup/rollback process. Do not enable against real hotel data until the integration and tenant-isolation test suite passes.
