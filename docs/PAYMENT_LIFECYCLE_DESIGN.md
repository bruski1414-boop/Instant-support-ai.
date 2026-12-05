# Payment lifecycle design

Status: implementation foundation only. The documented routes and services remain non-production and do not enable live payment processing.

## Current repository findings

- Booking intents are introduced by the dependent booking-intent branch and begin in `awaiting_payment`.
- The existing root `payment-webhook.js` on the default branch imports `booking-repository.js` and `payment-credential-vault.js`, but those modules are not present in the default-branch repository tree. It is therefore not a usable integration for the new booking-intent table as-is.
- The booking-intent table currently has payment summary columns, but no durable checkout-attempt table or payment-webhook-event table.
- The HTTP server already captures the original JSON request bytes as `req.rawBody`; any future provider verifier must receive those exact bytes, not a re-serialized object.
- No real payment provider is configured or approved. The sandbox PMS adapter is not a payment provider.

## Required architecture

### 1. Tenant-owned payment connection

Store each hotel's provider account identity and encrypted webhook secret under its own organization. Resolve an inbound webhook endpoint using a high-entropy opaque endpoint token whose hash is stored in the database. Never accept an organization ID, provider account ID, booking ID, or payment status as authoritative merely because it appears in the request body.

### 2. Checkout creation

A server-side checkout service must:
1. Load the booking intent using both its ID and the authenticated organization's ID.
2. Lock the intent and require `awaiting_payment`.
3. Calculate the expected deposit from persisted integer minor units; never accept an amount or currency from the browser.
4. Ask a registered provider adapter to create a hosted checkout session for exactly that amount and currency.
5. Persist a tenant-scoped checkout attempt with provider session reference, expected amount/currency, status, and timestamps.
6. Transition to `payment_pending` in the same database transaction where possible; use a recoverable attempt state if the external provider call succeeds but persistence fails.
7. Return only the hosted checkout URL and a non-sensitive attempt identifier.

Never collect or store card numbers, security codes, or bank credentials in Veyra.

### 3. Webhook verification and persistence

A provider adapter must expose a narrow contract:
- `createCheckout({ amountMinor, currency, bookingReference, idempotencyKey, accountContext })`
- `verifyWebhook({ headers, rawBody, secret, receivedAt })`

The verifier must validate the provider's documented signature scheme, timestamp/replay window, event type, event ID, merchant/account identity, amount, currency, and provider checkout reference. It must return a normalized evidence object only after cryptographic verification. A boolean supplied by the client is never evidence.

Persist each event under a unique tenant/provider/event key together with a digest of the raw body. Same-event/same-digest retries are idempotent. Same-event/different-digest retries are rejected and audited. Do not store the full raw payload unless a documented legal and security review establishes a need.

### 4. Atomic booking-intent transition

In one PostgreSQL transaction:
1. Lock the matching booking intent with `FOR UPDATE` and the exact `organization_id`.
2. Lock or insert the tenant-scoped webhook event.
3. Match the event's provider checkout reference to a checkout attempt belonging to that same organization and booking intent.
4. Match verified amount and currency to the persisted expected deposit and match merchant/account identity to the hotel's configured provider connection.
5. Permit only `payment_pending -> payment_verified` or `payment_pending -> payment_failed`. A repeated identical verified event returns the existing result; conflicting or out-of-order events do not mutate state.
6. Record a minimal audit event and commit.

Never transition to `confirmed` here. Payment verification is not a PMS reservation confirmation.

### 5. PMS handoff

Only after the verified payment transaction commits may a separate orchestration step request PMS booking creation. It must use the exact tenant's PMS credentials, be idempotent, and persist the provider booking reference and outcome. A timeout or ambiguous provider response must enter a staff-review state rather than retrying blindly or telling the guest the reservation is confirmed.

## Required database constraints

- Checkout attempts: foreign key to booking intent, organization ID, provider, unique (organization_id, provider, provider_checkout_id), expected amount/currency, state, timestamps.
- Payment events: organization ID, provider, provider event ID, raw-body SHA-256, event type, received/processed timestamps, processing result, unique (organization_id, provider, provider_event_id).
- Add composite tenant-safe foreign keys or equivalent constraints so a checkout attempt cannot reference another organization's booking intent.
- Add indexes for tenant + booking intent and tenant + event time.
- Keep amounts as safe integer minor units; validate currency against the provider's supported currency list.

## Test gates before any provider can be enabled

- Invalid signature and stale timestamp cause zero writes.
- Wrong merchant/account, booking reference, amount, or currency cause no payment-state transition.
- Same event and same digest is idempotent; same event ID with a different digest is rejected.
- Duplicate webhook delivery under concurrent transactions produces one transition.
- Cross-tenant booking/checkout/event references are rejected.
- A database failure rolls back event and booking-state writes together.
- Client-supplied `payment_verified`, amount, currency, provider event ID, and payment reference are ignored/rejected.
- Provider adapter contract tests use synthetic fixtures or an official sandbox only.
- No card data, live money, or real guest data in CI.

## Release boundary

This design is not a payment integration and must not be presented as one. No live provider credentials, checkout creation, payment processing, or PMS booking automation should be enabled until a hotel operator and a responsible adult approve the provider, privacy/legal terms, fees, operational ownership, and support process. Payment verification alone must never be described as a confirmed booking.

## Provider adapter contract foundation

The repository now contains `payment-provider-adapter.js`, a vendor-neutral boundary for a future provider implementation. It validates that hosted checkout responses preserve the server-requested integer amount and currency, restricts checkout URLs to HTTPS hosts explicitly allowlisted by that adapter, and passes the original webhook request bytes to the provider-specific verifier. It accepts only a normalized event with the required checkout, booking, merchant, amount, currency, status, and event-time fields.

Synthetic contract tests cover amount/currency mismatches, untrusted checkout URLs, missing raw bytes, and incomplete normalized evidence. These tests do **not** prove a provider's cryptographic signature implementation, provider account configuration, checkout availability, or payment settlement.

No concrete provider adapter is registered, no checkout or webhook route calls this contract, and no real provider credentials or live payment flow are configured. The payment lifecycle remains non-production and must stay disabled until a hotel operator and responsible adult approve a provider and its terms.

## PMS reservation orchestration foundation

The repository now includes `pms-reservation-orchestrator.js`. It reads the booking intent and the hotel's PMS connection using the same `organization_id`, and will proceed only when the persisted booking state is `payment_verified` and the hotel connection is a verified production connection. It claims the intent as `booking_pending` in a committed transaction before making the external PMS call, then uses a stable intent-derived idempotency key.

The orchestrator persists `confirmed` and the PMS booking reference only when the adapter returns a validated `confirmed` result. If the PMS call times out or returns a non-confirmed status, the intent stays `booking_pending` and an audit entry records that staff reconciliation is required. A later invocation does not blindly repeat an uncertain PMS create request. A definitive local validation failure is marked `booking_failed`.

Guest details are now carried through the PMS adapter's booking request normalizer after basic validation.

This is a service foundation with synthetic tests. It is **not yet wired to a live payment webhook or guest booking route**, and the repository currently registers only the sandbox PMS adapter, which does not support booking creation. Therefore no live reservation can be created from this code yet. A real PMS adapter, a real payment provider, webhook integration, staff reconciliation workflow, and end-to-end tests remain release blockers.

An authenticated staff action is also exposed at `POST /api/admin/bookings/:bookingIntentId/create-reservation` for owner, admin, or staff roles. It is tenant-scoped to the signed-in workspace and still enforces the persisted `payment_verified` gate. It returns HTTP 202 when the PMS result needs reconciliation and does not expose guest details in the response. This staff action is a controlled fallback, not automatic payment-webhook orchestration.


## Post-payment handoff coordinator foundation

The repository now includes `payment-success-coordinator.js`. It composes the existing verified-event persistence service with the PMS reservation orchestrator: it waits for the payment transaction to commit, and only hands a successful, accepted payment to the PMS orchestration layer. Rejected/mismatched events and failed payments do not trigger PMS creation. A replay of the same processed successful event may re-enter the handoff, relying on the orchestrator's existing confirmed/pending state guards to avoid blind duplicate reservation attempts.

Synthetic tests cover successful handoff ordering, rejected events, failed payments, and replay behavior. This is a service-level foundation only: there is still no tenant-resolved public payment webhook route, provider signature implementation, registered payment provider, or live PMS booking adapter. Do not describe the guest booking flow as automatic or production-ready until those pieces and end-to-end tests exist.


## Tenant-scoped webhook endpoint boundary

The repository now includes `payment-webhook-endpoint.js` and an encrypted `payment-credential-vault.js`. Each hotel's webhook endpoint is addressed by a high-entropy opaque token; only its SHA-256 hash is stored and used to resolve the owning organization. The provider webhook secret is encrypted at rest using the dedicated `PAYMENT_CREDENTIAL_ENCRYPTION_KEY`. The endpoint verifies the provider event using the original captured request bytes, checks the verified merchant account against that hotel's stored connection, and only then calls the payment persistence/coordinator service. Responses do not expose booking or guest details.

The schema now includes `organization_payment_connections`. A guarded provisioning helper refuses to create a connection unless that provider adapter is explicitly registered. The server currently registers **no payment provider adapters**, so the public webhook route is intentionally dormant and returns a generic unavailable/provider-disabled response. There is no admin UI or route for configuring a provider yet, and no provider secret should be entered into this application until a specific provider has been selected, reviewed, and implemented.

Synthetic tests cover opaque token hashing, tenant resolution, unknown endpoint behavior, merchant-account mismatch, disabled-provider protection, and encrypted secret storage. These tests do not validate any real provider's signature scheme or prove a live payment can be accepted.


## Tenant-scoped hosted checkout creation

The repository now includes `booking-checkout-service.js` and an authenticated staff endpoint at `POST /api/admin/bookings/:bookingIntentId/checkout`. The service loads the booking intent under the signed-in organization's scope, requires the `awaiting_payment` state, and derives the requested amount from the persisted deposit. It checks that the stored deposit is exactly 50% of the saved total, then uses the hotel's active payment connection and a registered adapter. It validates the returned checkout amount, currency, merchant account, pending status, and allowlisted HTTPS host before persisting the attempt and moving the booking to `payment_pending`.

Checkout attempts now have a tenant/booking-scoped idempotency key. Retries return the existing checkout instead of asking the provider to create another session. The booking's PMS provider and payment provider are treated as separate integration identities.

The endpoint remains dormant by default: the server registers no payment adapter, and no active hotel payment connection is configured through a setup UI. The provider call is a service-level integration boundary, not evidence of a live payment integration. Provider-specific credentials, signature verification, guest-facing checkout, and end-to-end tests remain release blockers.


## Public guest booking-intent endpoint

The server now exposes `POST /api/public/:slug/bookings/:provider/intents` through a small handler module. It resolves the tenant from the hotel's public slug rather than accepting an organization ID from the guest, requires the hotel workspace to be explicitly active (rejecting pending, suspended, or unknown hotels), and stays disabled unless the platform's guest-data storage approval flag is enabled. It uses the same live-PMS availability and server-quoted booking-intent service as the staff workflow, so client-supplied price/currency fields are not authoritative and the guest must explicitly confirm the booking details.

The route is rate-limited separately, and its CORS policy only permits the exact HTTPS website origin configured by that hotel. Its response contains a booking reference and a 50% deposit summary, but no guest name, phone, email, PMS credentials, or other guest details. Synthetic endpoint tests cover tenant resolution, privacy gating, suspended tenants, safe response fields, and error handling.

This endpoint creates a booking intent only. It does not create a checkout link or confirm a reservation. In the current server configuration, only the sandbox PMS adapter is registered, so the live-PMS requirement intentionally prevents real guest bookings until an approved production adapter and hotel connection are available.


## Public guest hosted-checkout endpoint

The public guest path now also exposes `POST /api/public/:slug/bookings/:bookingIntentId/checkout`. The endpoint derives the organization from the hotel slug and delegates to the same tenant-scoped checkout service used by staff. The guest cannot choose the organization, payment amount, currency, merchant account, or provider checkout URL. The response contains only the checkout session reference, hosted URL, expected amount/currency and pending status. It is subject to the same guest-data approval gate, hotel website-origin CORS rule, and public booking rate limit.

The route is ready to call the checkout service when an approved provider connection and provider adapter exist. Since no provider adapter is registered in the current server configuration, it currently fails closed with a generic provider-unavailable response rather than producing a payment link. No guest checkout has been tested against a real provider.


## Guest authorization for checkout

Public booking creation issues a cryptographically random guest access token and stores only its SHA-256 hash on the tenant-scoped booking intent. The raw token is returned to the guest at booking-intent creation and is required in the public checkout request body. Checkout compares the supplied token to the stored hash using a constant-time comparison before returning an existing checkout or creating a new one. Staff checkout remains available only through the authenticated staff route. Repeating the same public booking request rotates the guest token, so the latest successful response is the valid credential; clients should keep it securely and must not place it in a URL or analytics.


## PMS reservation boundary validation

Before any production PMS create call, Veyra revalidates persisted check-in/check-out dates as real ISO calendar dates with a positive stay of at most 366 nights. External PMS reservation references are restricted to a bounded safe identifier character set before being persisted or returned. Invalid persisted data is failed closed and escalated for staff review rather than sent to the provider.


## Provider-side checkout idempotency requirement

Every registered payment adapter must explicitly declare `supportsIdempotency: true`. Its `createCheckout` implementation must forward the supplied idempotency key to the provider and rely on the provider's documented idempotency behavior so a retry after a network timeout or uncertain database commit returns the same checkout rather than creating a second chargeable session. The adapter contract rejects providers that do not make this guarantee. This declaration is a contract assertion, not proof that a future provider implementation is correct; each real adapter still needs provider-specific tests and review of the provider's idempotency semantics before it can be enabled. No real provider adapter is currently registered.
