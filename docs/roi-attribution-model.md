# Booking enquiry attribution model

**Status: pure attribution model with synthetic opaque references only. Not connected to a PMS, booking engine, database, dashboard, or live hotel data.**

## Attribution rules

A confirmed booking is linked to a Veyra enquiry only when the booking carries an exact, opaque `enquiryReference` that matches exactly one enquiry in the same organization.

Two evidence paths are supported:

- `provider_correlated`: the booking has `provider_verified` evidence and the trusted provider event contains the exact enquiry correlation reference.
- `hotel_attested`: the booking has `hotel_attested` evidence and an authorised hotel operator is recorded in `attestedBy` with a valid `attestedAt` timestamp.

A status other than `confirmed`, an unsupported evidence/method pairing, duplicate booking references, ambiguous enquiry references, or a cross-organization reference cannot create an attribution.

## Timestamp and reporting rules

All reporting-window and confirmation/attestation timestamps must be ISO 8601 date-times with an explicit timezone (`Z` or a numeric UTC offset within ±14:00). Date-only values, timezone-naive date-times, numeric epoch values, years before 1000, impossible calendar dates (for example, 30 February), out-of-range clock fields, and invalid offset minutes are rejected. Invalid organization-scoped booking confirmation timestamps fail closed rather than silently disappearing from the report.

The reporting interval is UTC and half-open: `[windowStart, windowEnd)`, based on `confirmedAt`. Enquiry records may predate the reporting interval because the enquiry can precede the booking.

## Explicit non-rules

The model never matches by guest name, email, phone number, message text, approximate time, or similarity. Use randomly generated opaque correlation tokens, not personal information, as enquiry references.

A provider-correlated or hotel-attested association does not prove that Veyra caused the booking or generated incremental revenue. This model counts attributed confirmed bookings only; it does not calculate revenue or conversion rates. Financial amounts must come from the separate evidence-backed ROI ledger.

Influenced conversations and staff time saved remain unmeasured until independently defined and measured. Null/not reported must not be rendered as zero.

## Privacy and tenancy

Only the selected organization's enquiries and bookings are considered. Output contains opaque booking/enquiry references, attribution type, and confirmation timestamp; guest names, contact details, and message text are never copied into the report.

## Fixtures and integration blockers

The automated tests use fictional organization IDs and opaque references. No provider is connected. A future integration must persist a Veyra-generated correlation token in provider-supported reservation metadata or collect explicit owner/admin attestation. It must authenticate provider events, validate tenant mapping, deduplicate provider event IDs, and write attribution/audit evidence transactionally before any dashboard can use these results.
