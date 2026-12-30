# Veyra Revenue Intelligence

Revenue Intelligence compares a hotel's entered actual revenue with its documented, hotel-entered achievable-revenue estimate for the same month and currency.

## What it shows

- Revenue progress as actual revenue / achievable-revenue estimate × 100.
- Remaining gap when actual revenue is below the estimate, or the amount above estimate when it is exceeded.
- A monthly history by currency.
- A focused recovery-plan recommendation when progress is at or below 65%, covering sellable inventory, rate and occupancy review, enquiry/booking friction, margin-aware add-ons and daily measurement.
- Ranked operational recommendations based on recorded offer availability, offer enquiry/conversion counts and production PMS connection status.

## Data and evidence rules

- Actual revenue is entered by an authorised hotel owner or administrator and must include a source description (for example, a reconciled finance report).
- The achievable figure is an estimate entered by the hotel and must include its basis. It is not an absolute maximum, independent forecast or guarantee.
- Values are stored in integer minor currency units and cannot be combined across currencies.
- Recommendations do not include invented uplift amounts. Enquiries are not counted as sales; only staff-confirmed offer conversions appear in offer tracking.
- The feature does not automatically change prices, offers, availability or staffing. A hotel manager remains responsible for decisions.
- The dashboard and API are tenant-scoped. Only owner/admin roles can read or update the financial benchmark.

## API

- GET /api/admin/revenue-intelligence — latest 12 monthly records for the authenticated hotel.
- PUT /api/admin/revenue-intelligence — upsert one monthly record for the authenticated hotel.

The API derives the tenant from the authenticated session; clients cannot submit an organisation ID.

## Finance/PMS reconciliation gate

Revenue Intelligence is not a live PMS revenue integration. Until an approved provider adapter is implemented and verified, actual revenue and the achievable-revenue estimate remain owner/admin-entered values. A connected PMS status alone must never be treated as proof that finance totals are synchronised.

Before enabling automated revenue ingestion for a hotel, the provider adapter must pass all of these checks:

1. **Hotel-authorised scope:** obtain only the minimum read scopes needed for aggregate revenue, currency and business dates. Do not request guest names, contact details, payment credentials or reservation notes for this reporting feature.
2. **Canonical period:** map provider business dates and hotel timezone into one agreed reporting month. Document how late-night postings, refunds, reversals and month-end adjustments are assigned.
3. **Revenue definition:** agree whether the metric is gross room revenue, net room revenue, total property revenue or another explicitly named measure. Never combine unlike definitions.
4. **Currency integrity:** retain each currency separately; never sum across currencies or silently convert using an assumed exchange rate. Revenue entry and display also use the ISO currency's minor-unit precision, so zero-, two- and three-decimal currencies are not all treated as two-decimal values.
5. **Reconciliation:** compare imported totals with the provider's authoritative finance/PMS report for the same property, period, revenue definition and currency. Store source, retrieval time and reconciliation outcome.
6. **Freshness and failure:** show last successful sync, source status and any discrepancy. Stale, partial, failed or unverified data must be labelled and must not silently replace the last reconciled value.
7. **Idempotency and corrections:** repeated provider events or sync jobs must not double-count revenue. Reversals and corrections must be traceable, with an audit trail and safe replay.
8. **Tenant isolation:** every read, write, event and reconciliation query must be scoped by the authenticated organisation and provider connection. Reject mismatched tenant/provider identifiers.
9. **Cutover:** test in the provider sandbox with synthetic data, then obtain hotel-owner approval and a controlled production cutover with rollback and monitoring.

### Required source metadata

Each imported monthly aggregate should carry: provider ID, hotel connection ID, reporting period, hotel timezone, revenue definition, currency, amount in integer minor units, source report/reference, source retrieval timestamp, sync run ID, reconciliation status, and last verified timestamp. Credentials and guest-level personal data must never appear in this record or its logs.

### Release rule

Do not label a figure “live”, “verified” or “reconciled” unless the source adapter has returned a complete result and the corresponding reconciliation checks have passed. If any check fails, preserve the previous verified record, expose the issue to authorised hotel staff, and require manual review. No automated price, inventory or booking changes are permitted as a side effect of revenue reporting.

## Revenue Recovery Control Centre

The recovery layer turns a recommendation into a tenant-scoped staff action with a period, currency, priority, assigned active hotel-team member, due date, status and evidence snapshot. Each recommendation also carries a plain-language evidence-strength label (for example, a hotel-entered benchmark signal or recorded enquiry counts); this describes the source type, not a statistical probability or guarantee. An action can be pending, in progress, completed or dismissed. Marking it completed requires an outcome note. Completion means the follow-up was recorded; it does not mean revenue was recovered.

### Enquiry outcome definitions

- `enquiry`: recorded guest enquiry awaiting staff outcome. Enquiries still open after 24 hours are separately flagged for follow-up; age alone does not mean a booking was lost.
- `not_converted`: staff-confirmed no-sale outcome. It is not a lost-revenue amount and must not be monetised without separate evidence.
- `converted`: staff-confirmed completed sale with recorded actual amount and currency.

The dashboard shows these separately and keeps confirmed sale amounts grouped by currency. It does not convert enquiries or closed no-sale outcomes into revenue. It also breaks recorded add-on offer outcomes down by hotel offer category and currency. Room bookings and booking-channel revenue are deliberately left to an authorised PMS/finance source; they are not inferred from ancillary offers.

### Response-time evidence

The recovery view reports median and 95th-percentile time from staff-handoff creation to the first recorded staff response, using only escalations with a recorded first response in the last 30 days. This is a staff-handoff metric, not a measure of every guest enquiry response. A small or empty sample is shown as such rather than extrapolated.

### Recovery APIs

- GET `/api/admin/revenue-recovery` — tenant-scoped tracked actions, enquiry outcomes and staff-handoff response evidence.
- POST `/api/admin/revenue-recovery/actions` — create a tracked action from a recommendation.
- PATCH `/api/admin/revenue-recovery/actions/:id` — update status, assigned team member, due date and outcome note. Completion requires a note.

The authenticated organisation is always taken from the session. The action endpoints are owner/admin only, and every read/update filters by the authenticated organisation. There is no automatic price, inventory, booking or payment action.
