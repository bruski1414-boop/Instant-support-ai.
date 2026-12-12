# Mews Connector client implementation boundary

Last reviewed: 12 December 2026

## Implemented in this increment

- A server-side HTTP client for the Mews Connector API.
- HTTPS-only base URL validation; the platform URL is deployment configuration and cannot be overridden by hotel credentials.
- POST JSON requests to the documented `/api/connector/v1/{resource}/{operation}` route shape.
- Application-level ClientToken and client identity plus the hotel's AccessToken are sent in the request body.
- Redirects are rejected, requests have a bounded timeout, response bodies have a size limit, and provider/network error messages are sanitized.
- Tests use an injected fake transport; no real credentials or external calls are made.

## Not implemented / not production enabled

This is a transport layer, not a complete Mews PMS adapter. It is deliberately not registered in the live PMS registry.

A production adapter still needs a pilot hotel's approved configuration and sandbox verification for:
- service ID and time-unit model;
- resource-category-to-Veyra-room mapping;
- property timezone and UTC conversion for each service time unit;
- rate ID and age-category mappings for price quotations;
- customer creation/update and reservation ownership;
- reservation creation, confirmation semantics, idempotency/reconciliation and webhook/event handling.

Mews documents Connector API operations for service availability, reservation pricing and adding reservations. Availability is returned per resource category and time unit; pricing requires a service, dates, requested category, rate and person counts. Reservation creation requires a customer and other property-specific values. Veyra must not infer these mappings or claim a live room price/booking until the hotel's authorised PMS administrator supplies and verifies them.

## Security boundary

- Keep the application ClientToken in the deployment secret store, not in source control or a hotel-facing form.
- Store each hotel's AccessToken and property mapping only in the tenant-scoped encrypted PMS credential record.
- Never log request bodies, tokens, guest details, or raw provider error responses.
- Use an authorised adult/operator and hotel administrator for partner onboarding, credentials, scopes, privacy approvals and production cutover.
