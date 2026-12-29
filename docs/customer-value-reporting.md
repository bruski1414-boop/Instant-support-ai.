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

The calculation module remains a deterministic validation primitive. The owner/admin dashboard is now connected to the tenant-scoped reporting and evidence endpoints. Its live figures come from recorded escalation timestamps; it does not ingest external PMS or messaging-platform events, calculate invoices, or provide a complete customer value ledger. Evidence identifiers are internal database references and should be reconciled against the hotel's own source systems before being used in formal commercial reporting.

## Tenant-scoped API

The owner/admin-only `GET /api/admin/value-report?days=30` endpoint now reads the authenticated organisation's own escalation records. The period can be 7–90 days and compares the current period with the immediately preceding period of equal length.

The endpoint reports:
- Average time from handoff creation to the first recorded staff reply.
- Average time from handoff creation to a recorded resolution.
- Counts of handoffs, replies measured and resolved handoffs for both periods.
- The generation timestamp and tenant-scoped source description.

The owner/admin-only `GET /api/admin/value-report/evidence?days=30&period=current` endpoint provides a permission-checked drill-down for `current` or `baseline` periods. It returns tenant-scoped evidence IDs, timestamps and calculated response/resolution durations, with bounded pagination (`limit` 1–100; `offset` 0–10,000), `totalCount` and `hasMore` metadata. Timing values are counted only when the recorded event timestamp is at or after handoff creation; missing or chronologically invalid timestamps remain unmeasured instead of producing negative durations. Evidence access is recorded in the tenant audit log (`value_report.evidence_viewed`) with the requested period. It intentionally excludes guest names, message bodies and handoff reasons. The organisation is always taken from the authenticated session; callers cannot select another tenant. Evidence IDs are internal source-record identifiers, not public guest identifiers.

The schema bootstrap creates a tenant-and-created-time index for the evidence queries, and the PostgreSQL integration suite checks that it exists after startup. This supports the date-window filter without relying on the status column in the existing operational index.

Both endpoints return an insufficient-data report rather than treating missing measurements as zero. The aggregate report's period references are still summary identifiers; row-level reconciliation uses the evidence endpoint. This remains operational evidence, not proof that Veyra caused an improvement or a full financial ROI ledger.

This endpoint is a first operational baseline, not a full customer ROI ledger. It does not estimate money, staff hours saved, booking revenue or Veyra-attributable impact.


## Dashboard experience

The hotel workspace includes an owner/admin-only **Customer value** panel. Managers can choose a 7, 14, 30, 60 or 90-day comparison, review average first staff response and resolution times against the preceding equal-length period, and inspect paginated timestamp evidence for either period. The panel displays separate response and resolution sample counts and shows an explicit insufficient-data state instead of manufacturing averages. Missing timestamps display as unmeasured.

The evidence table deliberately shows only shortened internal handoff references and timestamps/durations. It does not expose guest names, message bodies or handoff reasons. Access to the evidence endpoint is audit-logged. The panel offers a page-level CSV export for the currently displayed evidence rows. The export includes shortened internal evidence references, event timestamps and measured durations only; it excludes guest names, message bodies and handoff reasons. Spreadsheet-formula-leading values are neutralized before export. Exporting does not create a complete signed or audited financial statement, and the report still makes no claim of measured financial savings.


## CSV evidence export

The dashboard's **Export this page · CSV** action exports only the currently loaded page (up to 20 rows), with the selected comparison period and page number in the filename. It is intentionally page-scoped so a user can inspect exactly which rows were exported; use the pagination controls to export another page. CSV cells are quoted and embedded quotes are doubled. Text beginning with spreadsheet formula trigger characters (including after leading whitespace) is prefixed with a tab to reduce formula-injection risk when opened in spreadsheet software. This mitigation is defense-in-depth, not a guarantee across every spreadsheet application. The export is a convenience copy of operational evidence, not a signed report or a substitute for reconciliation with source systems.


## Print view

The owner/admin dashboard includes a **Print report** action. It opens the browser's native print dialog and applies a print stylesheet that isolates the customer-value panel from the rest of the dashboard. The printed page includes the measured comparison, limitations and only the evidence rows currently loaded in the selected page; it is not a complete export of all evidence when pagination has more pages. Navigate through pages and print separately if a paper copy of another page is needed. Browser print-to-PDF may be used by the administrator, but the output is not digitally signed, independently audited or a financial statement. The print view deliberately hides interactive controls.
