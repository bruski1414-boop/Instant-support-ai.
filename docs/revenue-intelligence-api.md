# Revenue Intelligence API

The Revenue Intelligence opportunity API is an authenticated workspace feature. Every request must use the authenticated session and the selected workspace header:

`X-Veyra-Workspace: <workspace UUID>`

The server derives the acting user and role from the authenticated session and workspace membership. It does not accept tenant identity, actor identity, manager privileges, or verification timestamps from request bodies.

## Endpoints

### List opportunities

`GET /api/revenue/opportunities?status=identified&ownerUserId=<member UUID>&limit=50`

- Available to workspace owners, admins, and staff.
- Optional status filter: `identified`, `approved`, `in_progress`, `awaiting_verification`, `verified`, `rejected`.
- Optional owner filter must be a UUID. Results are scoped to the selected tenant.
- Limit is 1–100; default is 50.

### Create an opportunity

`POST /api/revenue/opportunities`

Example body:

```json
{
  "title": "Recover missed enquiries",
  "evidence": "Three eligible enquiries have no recorded follow-up.",
  "ownerUserId": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  "dueDate": "2027-02-01",
  "estimatedImpactMinor": 125000,
  "currency": "THB"
}
```

The assigned owner must be a member of the selected workspace. Estimated impact is an integer in minor currency units; it is not verified revenue or a guaranteed uplift. Creation writes an immutable history event and an audit event in the same database transaction.

### Read an opportunity and its history

`GET /api/revenue/opportunities/:id`

Returns the tenant-scoped opportunity and up to 200 chronological history events.

### Transition an opportunity

`PATCH /api/revenue/opportunities/:id`

Every update must include the current integer `version`. The database row is locked before validation and update. A stale version returns HTTP 409.

Example approval:

```json
{
  "version": 1,
  "status": "approved",
  "note": "Evidence reviewed by the revenue manager."
}
```

Example verification:

```json
{
  "version": 4,
  "status": "verified",
  "verifiedRevenueMinor": 120000,
  "currency": "THB",
  "verificationSource": "PMS monthly revenue report",
  "note": "Matched to the hotel's monthly finance report."
}
```

The server supplies the verification timestamp. A verified transition requires a non-negative amount, the same currency as the opportunity, and a named finance/PMS source. The original estimate remains in `estimated_impact_minor`; actual verified revenue is stored separately.

## Permission and workflow rules

- Owners and admins may manage any opportunity in their workspace.
- Staff may transition opportunities assigned to their authenticated user.
- Staff cannot set a manager flag or act as another user.
- Allowed transitions are enforced by both the domain service and PostgreSQL trigger.
- Every successful transition writes an immutable event and an audit event atomically.
- Tenant isolation is enforced by the selected-workspace transaction and forced PostgreSQL row-level security.

## Not yet included

This API does not connect to a hotel's PMS or accounting platform, automatically discover missed revenue, or prove a claimed recovery. A named source is recorded when an authorised staff member submits a verification; independent connector authentication and reconciliation remain separate integration work. The dashboard now displays the monthly achievement percentage, remaining gap, and prioritised recommendations. The feature is still a prototype and is not production certification.

## Monthly report API

- `GET /api/revenue/report?period=YYYY-MM` returns a saved month for the selected authenticated workspace.
- `PUT /api/revenue/report` is owner/admin only. It records actual revenue in minor units, currency, a named finance/PMS source reference, and a documented achievable-revenue estimate with its basis.
- The API records the authenticated manager, figures, source reference and timestamp in the tenant audit log. PostgreSQL also enforces owner/admin-only inserts and updates, tenant isolation, and blocks deletion. The named source is a manager-entered reference; this prototype does not independently validate the report or connect to a live PMS/accounting provider.
- The percentage is actual revenue divided by the hotel's documented achievable estimate. It is not a guaranteed maximum or a prediction. The dashboard must label the source as manager-entered until an approved integration independently reconciles it.
