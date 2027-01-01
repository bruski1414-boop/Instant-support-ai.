# Operational evidence metrics

**Status: pure aggregation model with synthetic fixtures only. Not connected to a database, dashboard, PMS, timekeeping system, or live hotel data.**

## Why these measures are separate

Revenue attribution, conversation influence, and staff-effort measurement answer different questions. They must not be combined into one ROI figure.

- **Attributed confirmed bookings/revenue** come from the separate evidence-backed booking and financial models.
- **Hotel-attested influenced conversations** count unique opaque conversation references explicitly classified by an authorised hotel operator. This is an attestation of influence, not proof that Veyra caused a booking or incremental revenue.
- **Measured staff-effort difference** compares paired hotel-attested baseline and observed minutes for the same workflow reference. A positive difference means the observed effort was lower than the recorded baseline; a negative difference means it was higher.

## Staff-effort rules

Each observation requires an organization ID, unique opaque observation ID, opaque workflow reference, timezone-qualified timestamp, non-negative integer baseline and observed minutes, hotel operator identity, source reference, and `hotel_attested` evidence level.

The model sums only observations in the requested half-open reporting window `[windowStart, windowEnd)`. Duplicate observation IDs with identical content are counted once. Reuse with conflicting contents is rejected. Other organizations' records are ignored.

The output field `measuredStaffEffortDifferenceMinutes` is descriptive only. It is deliberately not named or exposed as staff time saved. The field `staffTimeSavedMinutes` remains null because a paired before/after difference does not establish that Veyra caused the difference. The model does not extrapolate from samples or infer unobserved time.

## Conversation influence rules

Each conversation record requires an opaque conversation reference, event timestamp, explicit `influenced` or `not_influenced` status, attesting hotel operator, attestation timestamp, source reference, and `hotel_attested` evidence level. Duplicate identical conversation records are counted once; conflicting reuse is rejected.

These counts are not booking counts, conversion rates, revenue, or causal lift. They remain separate from the financial ledger.

## Privacy, tenancy, and reporting

All aggregation is scoped to the supplied organization. Output contains aggregate counts and minutes only, not guest names, contact details, message text, or conversation references. Timestamps require an explicit timezone and the reporting interval is half-open. Missing evidence is returned as null, not zero. A zero is shown only when records were supplied and the measured total or influenced count is genuinely zero.

## Integration blockers

Before production use, the model needs reviewed PostgreSQL persistence with organization-scoped constraints, transactional audit writes, authenticated operator identity, a documented measurement protocol, and tenant-isolation/concurrency integration tests. A hotel must define how baseline and observed staff effort are collected consistently. No live integration or real hotel data is included in this change.

## Automated coverage

The focused Node test file checks paired effort arithmetic, null semantics for absent evidence, tenant scoping, half-open reporting windows, duplicate handling, conflicting evidence rejection, and required attestation/source metadata. CI must pass on the exact PR head before these additions are treated as verified.
