# Customer value reporting

Veyra should earn premium pricing by making operational outcomes visible and auditable, not by asserting generic ROI.

The `customer-value-report.js` module creates a deterministic comparison report from customer-supplied baseline/current metrics and source identifiers. It reports the separate sample counts for measured staff replies and resolved handoffs, plus changes in average first-response and resolution times. Every report must carry evidence references so a customer can reconcile the figures to its own source systems.

Financial estimates are deliberately opt-in. The module calculates a labour-value scenario only when the customer explicitly supplies both measured staff hours saved and an hourly cost with a currency code. Faster response times are not silently converted into saved labour, revenue, or ROI.

## Customer-facing principles

- Show the comparison period, separate response and resolution sample sizes, metric definitions and source references.
- Label operational changes as observed comparisons, not proof Veyra caused them.
- Keep estimated labour value separate from measured operational metrics.
- Show assumptions and limitations beside any monetary estimate.
- Never describe a scenario estimate as audited savings, guaranteed ROI or a contractual outcome.
- Let the customer export the report and challenge its source figures.

## Current boundary

This module is a pure calculation and validation primitive. It is not yet wired to production event ingestion, a dashboard, invoices or a customer-facing value ledger. Evidence identifiers are supplied by the caller and are not independently verified here. Production integration must resolve them against tenant-scoped source records, enforce permissions, record freshness, and prevent cross-tenant references before displaying a report.

## Tenant-scoped API

The owner/admin-only `GET /api/admin/value-report?days=30` endpoint now reads the authenticated organisation's own escalation records. The period can be 7–90 days and compares the current period with the immediately preceding period of equal length.

The endpoint reports:
- Average time from handoff creation to the first recorded staff reply.
- Average time from handoff creation to a recorded resolution.
- Counts of handoffs, replies measured and resolved handoffs for both periods.
- The generation timestamp and tenant-scoped source description.

It returns an insufficient-data response rather than treating missing measurements as zero. It does not read message bodies or guest names. The report's evidence references are tenant-bound period identifiers, not independently verifiable row-level links; a future customer export should add auditable drill-down references with access checks.

This endpoint is a first operational baseline, not a full customer ROI ledger. It does not estimate money, staff hours saved, booking revenue or Veyra-attributable impact.
