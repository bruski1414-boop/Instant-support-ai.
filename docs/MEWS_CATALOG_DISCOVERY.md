# Mews catalog discovery

This module adds read-only, server-side discovery for a hotel's Mews Connector catalog.

## Operations used

- `services/getAll` filtered to bookable services.
- `resourceCategories/getAll` filtered to the selected service and active records.
- `rates/getAll` filtered to the selected service and active records.
- `ageCategories/getAll` filtered to the selected service and active records.

All operations use bounded cursor pagination (100 records per page, at most 10 pages by default). Only safe mapping fields are returned; credentials and raw provider records are not returned.

## Why this is not live availability yet

The discovered identifiers are inputs to a hotel-approved mapping step, not proof that a room is bookable or priced. A complete adapter still needs to combine the selected service's time-unit and timezone rules, availability semantics, room-category mapping, rate selection, and age-category occupancy with the hotel's booking policy. Pricing must be quoted through Mews and compared with the exact currency and amount returned by the provider. Do not infer room prices or availability from the catalog.

The module is read-only and is not exposed as a public endpoint or registered as a production PMS adapter. It uses injected transport in tests; no live Mews credentials are present.

## Security and operational limits

- Call only from server-side onboarding/integration workflows after decrypting the hotel's tenant-scoped credential record.
- Never log access tokens or raw provider responses.
- The service identifier must be present in the hotel's own active bookable service catalog before dependent catalog calls are made.
- If pagination is malformed or exceeds the configured limit, fail closed rather than returning a partial catalog.
