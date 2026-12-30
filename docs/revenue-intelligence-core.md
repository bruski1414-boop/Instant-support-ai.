# Revenue Intelligence — calculation core

This module is the deterministic calculation layer for Revenue Intelligence. It compares an authorised hotel's actual monthly revenue with its documented achievable-revenue estimate for the same reporting month and currency.

## Calculation

- Progress: actual revenue / achievable estimate × 100.
- Remaining gap: max(0, achievable estimate − actual revenue).
- Above-estimate amount: max(0, actual revenue − achievable estimate).
- Amounts are integer minor currency units. The caller must preserve ISO currency precision and must not combine different currencies.
- Progress is not capped at 100%.

## Recommendation rules

The module returns ranked operational recommendations based on the actual benchmark gap, offer availability freshness, recorded enquiry/conversion counts, active offer count and production PMS connection status. A recovery review is recommended whenever the actual revenue is below the documented achievable estimate; there is no fixed percentage trigger. Unprovided offer metrics remain unknown and do not generate zero-value findings. Enquiry/conversion counts and active/stale offer counts must each be supplied as complete pairs; partial pairs are rejected rather than silently interpreted.

Recommendations are evidence-labelled. They never convert enquiries into sales, infer lost revenue from non-conversion, predict financial uplift, or execute price, inventory, booking, staffing or payment changes. A recommendation's completion must not be represented as recovered revenue without a separately reconciled outcome.

## Data trust requirements

This calculation core does not authenticate users, select tenants, persist financial records or verify a PMS connection. Those controls belong in the API and storage layer. The server must derive tenant identity from the authenticated session, enforce owner/admin access, retain source and reconciliation metadata, and reject stale, partial or cross-currency data. Do not expose this module directly as a public endpoint.

## Important interpretation

The achievable figure is a hotel-entered planning estimate, not a guaranteed maximum, independent forecast or promise of recoverable revenue. If the underlying source or assumptions are not reconciled, label the figures as manually entered estimates and require management review.
