# Provider booking lifecycle evidence contract

## Purpose

The booking-attribution report currently counts a booking while its stored workflow state is `confirmed`. That is not a complete current-status feed: a later PMS cancellation or no-show must not remain counted as an active confirmed reservation merely because Veyra has not received a lifecycle update.

This change adds a provider-neutral evidence contract for lifecycle snapshots. It is a data-model and synthetic-test foundation only. It does not connect to a live PMS, register a provider, add an HTTP route, or change the booking report's current query.

## Accepted provider statuses

| Provider status | Reporting classification | Counts as a provider-confirmed reservation | Counts as a current stay |
|---|---|---:|---:|
| `confirmed` | confirmed | yes | yes |
| `modified` | confirmed | yes | yes |
| `checked_in` | in house | yes | yes |
| `checked_out` | completed | yes | no |
| `cancelled` | cancelled | no | no |
| `no_show` | no-show | no | no |

A cancellation or no-show is a reservation lifecycle outcome, not evidence of a refund, chargeback or zero net payment. Payment adjustments remain a separate ledger.

## Evidence requirements

- Tenant ID, internal booking ID, provider ID and opaque PMS reservation reference must match.
- Status must be one of the supported normalized values above.
- Provider update time and Veyra observation time must be real ISO-8601 timestamps with explicit timezones.
- Provider timestamps more than five minutes ahead of observation time are rejected.
- A read-only lookup uses the source-specific internal adapter verifier and must not invent a provider event ID.
- A verified webhook requires its provider event ID and the webhook-specific internal adapter verifier.
- Caller-supplied `verified: true` is not accepted as evidence.
- Only opaque IDs and status metadata are retained by this contract; it accepts no guest name, email, phone or transcript.

## Ordering, deduplication and ambiguity

- Newer provider timestamps supersede older snapshots regardless of arrival order.
- Exact same-time/same-payload replays are duplicates.
- Same-time conflicting provider statuses are marked ambiguous; the existing current status is not overwritten.
- Cross-tenant, cross-booking, cross-provider or cross-reservation merges are rejected.
- A summary excludes ambiguous reservations and reports duplicate/stale counts separately.

The summary window is start-inclusive and end-exclusive. Current status is derived from the newest verified provider timestamp across the supplied snapshot set; the window is used for counting provider status events. An empty evidence set returns `not_available` and null counts, not fabricated zeros.

## Current limitations

- No provider adapter is registered for lifecycle status synchronization in this change.
- No database lifecycle ledger or authenticated sync route is added yet.
- The booking-attribution report is not yet wired to this contract; it continues to report stored booking state and must retain its existing lifecycle caveat.
- No cancellation/no-show event is inferred from a missing booking, timeout, webhook outage or failed lookup.
- No payment refund or chargeback is inferred from a cancellation or no-show.

## Safe next step

After an authorised PMS is selected, implement its documented read-only reservation lookup or signed lifecycle webhook adapter, persist verified snapshots in a tenant-scoped append-only ledger, and then update the booking report to expose lifecycle coverage and current status. Test event replay, timestamp conflicts, stale delivery, cancellation, no-show, conversation unlinking and payment separation in the dedicated synthetic PostgreSQL integration suite before any pilot connection.
