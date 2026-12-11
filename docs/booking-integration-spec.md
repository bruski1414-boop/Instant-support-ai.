# Veyra AI — hotel booking integration specification

**Status: booking-operation intake/read API implemented; no live PMS or payment connector.**

This document defines the requirements for adding real reservation capabilities. It is not evidence that Veyra can search inventory, hold rooms, create bookings, change reservations, cancel stays, or take payments.

## Current implementation status

The development branch contains a tenant-scoped booking-operation ledger, database state-transition guard, tenant-scoped payment-session ledger, deposit-policy schema/calculator, and authenticated booking-operation API. The API supports staff-attested availability intake, hotel-policy deposit calculation, idempotent creation, tenant-scoped listing/detail, and an append-only creation event. It deliberately exposes no API for changing booking state, taking payment, or claiming confirmation. There is still no PMS adapter, inventory call, real hold, payment processor, verified payment webhook, or guest-facing booking confirmation. The database stores guest name and phone on the operation record; a live release still requires a reviewed retention/deletion policy and operational purge workflow. Do not treat a local Veyra record as a PMS inventory hold.

## 1. Why a hotel system must be selected first

Hotels manage inventory and reservations through different property-management systems (PMS), central reservation systems (CRS), channel managers, and booking engines. Their APIs, authentication, permissions, sandbox access, and supported operations differ.

Before implementation, the hotel/operator must identify the exact system of record and approve its official integration route. Do not scrape a booking website, automate a staff login, invent an endpoint, or write directly to a hotel's database.

Required discovery:
- [ ] Name and version of the PMS/CRS/booking engine.
- [ ] Official API documentation and supported integration method.
- [ ] Vendor-approved sandbox/test property and credentials.
- [ ] Hotel-approved permissions and allowed operations.
- [ ] Whether availability, rates, room types, guest profiles, holds, create/update/cancel, and confirmation lookup are supported.
- [ ] Rate limits, webhook/event support, idempotency behavior, error semantics, and support contact.
- [ ] Adult/operator approval for vendor account, contract, credentials, costs, and data-processing terms.

Do not choose a vendor based only on popularity. Confirm the actual hotel uses it and that the vendor permits this integration.

## 2. Proposed adapter boundary

Keep provider-specific code behind a small internal interface. The AI model must never call a PMS directly and must never construct provider HTTP requests.

The current provider capability gate requires these methods before an adapter can be treated as reservation-ready:
- `searchAvailability(criteria)` — read-only search with dates, occupancy, and approved room/rate constraints.
- `getOffer(offerReference)` — retrieve a current, provider-issued offer and its expiry.
- `createHold(offer, guestDetails, idempotencyKey)` — obtain an authoritative inventory hold before payment.
- `getHold(providerHoldReference)` — verify hold ownership/status/expiry.
- `releaseHold(providerHoldReference, idempotencyKey)` — release an unsuccessful or expired hold.
- `confirmReservation(providerHoldReference, verifiedPaymentEvidence, guestDetails, idempotencyKey)` — confirm only after verified deposit payment.
- `getReservation(providerReference)` — verify the authoritative reservation status and persisted guest details.
- `getReservationByIdempotencyKey(idempotencyKey)` — reconcile an ambiguous create/confirm outcome without blindly repeating a write.

The separate `booking-provider-result.js` contract validator checks provider response shapes, exact integer-minor-unit money, currency, references, and future offer/hold expiry. It accepts a reservation as confirmed only when the provider status is explicitly `confirmed`, a provider reservation reference exists, and guest details are confirmed persisted. Provider errors and ambiguous writes are mapped to `unknown` without automatic retry; callers must reconcile using the provider's idempotency lookup. Malformed responses fail closed to staff review. This is a provider-neutral contract and test harness, not a live PMS adapter.

The adapter may also return `available`, `unavailable`, `held`, `released`, `confirmed`, `not_found`, `pending`, `rejected`, `needs_staff`, or `unknown`. A `not_found` result is accepted only from `getReservationByIdempotencyKey` and only when the provider explicitly marks both `authoritative: true` and `absenceFinal: true`. This flag means the provider contract guarantees the lookup is complete for the exact key and cannot be a transient indexing delay. All other absence responses fail closed. A timeout or ambiguous response is `unknown`, never `confirmed` or final absence.

Provider responses are passed through a strict allowlist before being returned to application code. Unknown fields (including vendor credentials or diagnostic payloads accidentally attached to a response) are discarded. Expiry timestamps must contain a real calendar date and be in the future. Keep provider-specific raw responses out of guest messages and ordinary application logs; if diagnostics are required, redact them and restrict access.

## 3. Guest confirmation and truthful responses

Before creating or changing a reservation, show the guest a final summary of:
- hotel and property;
- arrival and departure dates;
- room type and occupancy;
- exact total price, currency, taxes/fees, and payment terms returned by the provider;
- cancellation/refund terms returned by the provider;
- guest details that will be sent;
- any provider-side expiry for the offer.

Require an explicit affirmative confirmation after the summary. Do not infer consent from earlier conversation, silence, or a vague statement.

After submission:
- Say "confirmed" only after a successful authoritative provider response and a verified reservation reference/status.
- If the request times out, returns an ambiguous result, or the confirmation lookup fails, say the status is not yet verified and route it to staff. Do not retry a non-idempotent create request blindly.
- Give the guest only the confirmation details returned by the provider.
- Never invent inventory, prices, discounts, policies, booking references, or completed actions.

## 4. Reliability and security requirements

- Use a server-side provider client; never expose vendor credentials to the browser or model.
- Store credentials in a dedicated encrypted secret store, with tenant-scoped access and rotation/revocation procedures.
- Use tenant isolation and least-privilege provider credentials wherever the vendor supports them.
- Use provider-supported idempotency keys for create/change/cancel operations; persist operation state before retrying.
- Add request timeouts, bounded retries only for safe/idempotent operations, rate limits, structured redacted logs, and alerting.
- Verify webhook signatures, timestamps, replay protection, and tenant ownership before processing provider events.
- Reconcile ambiguous outcomes by looking up the provider's authoritative reservation record.
- Do not log payment-card data, passwords, API keys, identity documents, or unnecessary guest personal data.
- Treat payment as a separate, mandatory booking-workflow integration stage: use only a hotel-approved hosted checkout provider and merchant account, after the PMS hold workflow is proven in a sandbox and the hotel/operator approves the payment scope.
- Verify payment webhooks and server-to-server status; never rely on browser redirects or guest-provided proof. Bind every payment session to one tenant, hold, guest, amount, currency and expiry.
- Define expiry, failed-payment, duplicate-payment, chargeback, refund and payment-captured-but-booking-unconfirmed recovery procedures before enabling live payment.

## 5. Deposit payment and inventory-safe confirmation workflow

The target guest journey is: check live availability, collect guest identity/contact details, hold inventory, collect the configured deposit through the hotel's payment provider, confirm the reservation in the PMS, then send the guest a verified confirmation.

#### 5.1 Required guest and stay details

Before creating a hold or payment request, collect and validate:
- Guest's full name (as it should appear on the reservation).
- Guest's phone number in international format, with country code.
- Arrival and departure dates, property, room type, occupancy, and any required child/guest counts.
- A current provider-issued rate/offer, total amount, currency, taxes/fees, cancellation terms, and deposit terms.

Only collect additional personal information if the hotel and PMS require it. Never ask for card numbers, security codes, or bank credentials in chat.

#### 5.2 Preventing double bookings: hold inventory first

A payment link alone does not reserve a room. The future live system must obtain an inventory hold or equivalent provisional reservation from the hotel's authoritative PMS/CRS before presenting the deposit link. The current intake API only records a staff-attested availability check and is not an inventory hold.

- Use the PMS's official hold / provisional booking operation, scoped to the selected property, dates, room type, occupancy, rate and guest.
- The hold must block competing reservations for that inventory and have a provider-confirmed expiry.
- Store the provider hold reference, guest name and phone, offer/rate reference, amount/currency, expiry and idempotency key in a tenant-scoped booking-operation record.
- Recheck the provider's hold status immediately before creating the payment session.
- If the PMS has no safe hold/provisional-booking capability, do not claim the room is secured while payment is pending. Route to staff or use a provider-supported atomic reservation workflow instead.
- Never emulate a hold with only a local Veyra database row; that cannot prevent another channel or PMS user from selling the same inventory.

A hold is temporary, not a confirmed booking. If payment fails or the hold expires, release/cancel the hold using the official provider operation and report that the booking was not confirmed.

#### 5.3 Hotel-configured deposit and payment link

Each hotel must explicitly configure its deposit rule. The deposit percentage is not hard-coded: it may be a percentage (for example, 50%) or a fixed amount if the hotel's policy and payment provider support it. Migration 008 stores one current policy per tenant, disabled by default, with owner/admin-only database write policies, a version number, currency, and optional minimum/maximum deposit limits. The pure calculator uses integer minor units, applies percentage rounding, caps a fixed deposit at the booking total, and rejects disabled policies or currency mismatches. No dashboard configuration screen or payment integration is implemented yet.

- Calculate the deposit from the authoritative PMS quote and hotel-approved policy, with explicit currency and rounding rules.
- Show the guest the total price, deposit amount, percentage, remaining balance, payment deadline, refund/cancellation terms, and hold expiry before asking them to pay.
- Create a hosted checkout/payment link through the hotel's approved payment provider and merchant account. The hotel remains the merchant of record.
- Bind the payment session to the tenant, booking operation, guest, amount, currency, expiry and provider hold reference.
- Use provider idempotency and metadata so retries cannot create duplicate charges or payment sessions.
- Do not store card data or expose payment secrets to the browser, AI model, logs or another hotel tenant.
- A redirect, screenshot, email receipt, guest statement, or client-side success page is not proof of payment.

#### 5.4 Verify payment, then confirm the PMS reservation

- Accept payment status only from a verified payment-provider webhook or a server-to-server status lookup. Verify signature, timestamp, replay protection, expected merchant account, tenant, payment session, amount, currency and final paid status.
- Recheck that the PMS hold is still valid and belongs to the expected guest/offer.
- Convert the hold/provisional booking into a confirmed reservation using the PMS's official API and an idempotency key.
- Ensure the final reservation stores the guest's full name and phone number, stay dates, room type, occupancy, rate/price details, deposit/payment reference and provider booking reference where supported.
- Retrieve the reservation from the PMS and verify its authoritative status and details before telling the guest it is confirmed.
- Only then send the guest a confirmation containing the PMS booking reference, guest name, phone (masked where appropriate), stay dates, room type, total, deposit paid, remaining balance, and hotel contact/policy details.
- If payment succeeds but PMS confirmation fails or is ambiguous, do not claim success. Keep the operation in a reconciliation state, alert staff immediately, and retry only through safe idempotent/provider-supported recovery. The guest must receive a truthful pending-status message and a human follow-up.
- Define an approved compensation/refund workflow for cases where payment is captured but the PMS cannot confirm the room. Refunds must use the hotel's payment provider and approved policy; never silently discard a paid booking.

#### 5.5 Preventing staff from overwriting or duplicating reservations

Veyra can create the reservation and ensure the PMS inventory reflects it, but it cannot guarantee that a privileged hotel employee will never override it unless the PMS itself enforces that restriction.

Required controls:
- The PMS must treat the confirmed reservation as consuming inventory for the dates and room type, across all connected sales channels.
- Hotel administrators must configure PMS roles/permissions so ordinary staff cannot delete, overwrite, or reassign protected reservations without appropriate approval.
- Use PMS audit history and reservation-change webhooks where available. Alert managers when a reservation is cancelled, changed, or its inventory is overridden after Veyra confirmation.
- Never create a second reservation just because a create request timed out. Reconcile by idempotency key and provider reference first.
- Detect conflicts and out-of-sync inventory; stop automated confirmation and route to a human when the provider reports a conflict.
- A hotel may choose to restrict staff edits, but this is a hotel/PMS permission decision and must be tested with the hotel. Veyra must not promise that its own database can prevent a PMS administrator from overriding a booking.

#### 5.6 Booking operation state machine

Use a persisted, tenant-scoped state machine with auditable transitions:

`availability_checked → hold_pending → held → payment_pending → payment_verified → reservation_confirm_pending → confirmed`

Exception states include `unavailable`, `hold_expired`, `payment_failed`, `payment_expired`, `confirmation_unknown`, `reconciliation_required`, `staff_review`, and `cancelled`.

Each transition must record the actor/source, provider references, idempotency key, timestamps, amount/currency where relevant, and a redacted reason. Terminal or ambiguous states must not be presented as confirmed. State transitions must be concurrency-safe and tenant-scoped.

## 6. Required automated tests

Use only the vendor sandbox or deterministic fake adapter in CI. Never run tests against live hotel inventory.

- Availability results are tenant-scoped and reflect provider data, not AI guesses.
- Expired offers cannot be booked.
- A booking is not submitted until the guest explicitly confirms the exact summary.
- Duplicate requests with the same idempotency key do not create duplicate reservations.
- Timeouts and ambiguous provider responses never produce a success message.
- A confirmed message requires a verified provider reference and confirmed status.
- Cross-tenant references and credentials are rejected.
- Change/cancel requests require explicit confirmation and use provider-returned terms.
- Invalid, replayed, or cross-tenant webhooks are rejected.
- Provider outage, rate limiting, and authentication failure route safely to staff without claiming success.

## 7. Delivery sequence

1. Select and obtain written approval for one hotel's actual PMS/CRS/booking engine and its official sandbox.
2. Document the vendor API's exact supported capabilities and limitations.
3. Implement one provider adapter behind the interface above, with no model-generated direct API calls.
4. Add deterministic fake-provider tests and vendor-sandbox integration tests.
5. Run security/privacy review and a supervised test using synthetic guest data.
6. Only then consider a controlled pilot with explicit hotel approval and human oversight.

## 8. Out of scope for the initial booking release

Do not bundle loyalty, broad guest-profile synchronization, or automated physical room assignment into the initial release. The core release must cover live availability, a provider-backed inventory hold, guest details, hotel-configured deposit checkout, verified payment, PMS reservation confirmation, and guest confirmation. Refunds and chargebacks require a separately approved workflow before live payments are enabled. If the selected PMS or payment provider cannot safely support a required step, keep that step staff-assisted rather than simulating it.


## 9. Hotel deposit policy configuration API (development)

The development branch exposes authenticated workspace endpoints for the current hotel policy:

- `GET /api/deposit-policy`: owner, admin, or staff membership may read the current policy.
- `PUT /api/deposit-policy`: owner or admin membership is required to create or update it.
- Both endpoints require the normal authenticated session and selected-workspace header. The server verifies membership; a client-supplied workspace ID is never sufficient authorization.
- Policies are one-per-tenant, disabled by default, and versioned on update. Successful updates create an audit event.
- Percentage policies accept a percentage from greater than 0 through 100. Fixed policies accept a positive amount. Currency is a three-letter uppercase code. Minimum/maximum limits must be positive and ordered.
- The API rejects contradictory fields (for example, percentage and fixed amount together), malformed decimal strings, and unsupported precision.
- Staff can read but cannot change deposit policy. Database row-level security independently enforces tenant membership and owner/admin write access.

This API only configures policy. It does not calculate a live quote, create a payment session, charge a guest, reserve inventory, or confirm a PMS booking. Before guest checkout is enabled, the booking flow must snapshot the policy version and calculated amount against the booking operation, then use the hotel's approved payment provider and verified server-side payment status.


## 10. Provider event deduplication (database foundation)

Migration 009 adds a canonical `provider_system` namespace to booking events and a unique index on `(tenant_id, provider_system, provider_event_ref)`. New provider-originated event records must persist the normalized provider namespace and the provider's stable event ID in the same database transaction as the state change. A duplicate insert must be treated as an already-seen event and must not apply the booking transition again. Provider namespaces are tenant-scoped so two hotels can safely receive the same provider event ID without colliding, while different providers within one hotel remain distinct.

Rows that predate this migration retain their original provider event reference and are explicitly marked as legacy with deduplication disabled; they are not silently reclassified as verified or deduplicated. A database trigger prevents new rows from opting out of deduplication, and a CHECK constraint rejects the reserved legacy provider namespace, so application code cannot use the migration's compatibility path to bypass the unique index. The schema change alone does not verify webhook signatures, enforce timestamp freshness, bind events to payment sessions, or implement an event handler. Those controls must be added in the server-side provider adapter before any live payment flow is enabled. The provider event insert, payment-session/booking ownership checks, and booking state transition must be committed atomically; a duplicate event must never trigger a second PMS reservation request.

## 11. Hosted payment-session ledger (database foundation)

Migration 010 adds a tenant-scoped payment-session record linked by a composite foreign key to one booking operation. It stores the provider namespace, hosted-checkout session reference, optional payment reference, idempotency key, expected amount in provider currency minor units, currency, expiry, and payment status. Provider session references and payment references are unique within a tenant/provider namespace, so a session identifier cannot be rebound to another booking in the same hotel and one hotel cannot read another hotel's session.

The database rejects deletion and changes to the booking/session binding, expected amount, currency, idempotency key, expiry, and creation timestamp after creation. Once a provider payment reference or paid timestamp is assigned, it cannot be replaced. A settled payment cannot move back to a pending or failed state. It also constrains status progression (created → pending → succeeded/failed/expired, with succeeded → refunded) and requires a provider payment reference plus paid timestamp for succeeded/refunded states. Payment-session rows use forced tenant row-level security.

This is a ledger foundation only. It does not create a checkout link, verify a provider signature, prove that funds settled, or trigger a PMS reservation. The selected payment provider's official API and currency minor-unit rules must be implemented and tested before these records can be used for real payments. Do not store card details or treat a browser redirect as payment evidence.


## 7. Current booking API boundary

The authenticated API currently provides:
- `POST /api/bookings` — requires an authenticated workspace owner/admin/staff member, a valid idempotency key, validated guest/stay details, an explicit `availabilityConfirmed: true` staff attestation, and an enabled hotel deposit policy whose currency matches the quote. The server calculates the deposit from that policy and records the operation at `availability_checked` with an append-only event and audit record.
- `GET /api/bookings` — lists only the selected tenant's booking operations, optionally filtered by a valid state. Supports stable keyset pagination using `limit` (1–100, default 50) and an opaque `cursor`; responses include `page.hasMore` and `page.nextCursor`. Ordering uses `(created_at DESC, id DESC)` so equal timestamps remain deterministic. Invalid limits and malformed cursors are rejected.
- `GET /api/bookings/:id` — returns one tenant-scoped operation and its event history.

Concurrent duplicate create requests are serialized per tenant/idempotency key. Reusing a key with changed details returns a conflict. The create response explicitly states that no payment was taken and no hotel reservation was created. State changes remain blocked at the API boundary until an approved provider adapter, verified payment integration, webhook verification, and reconciliation workflow are implemented. The staff availability attestation is an operational assertion, not evidence from a PMS; the UI must label it accordingly.


## 12. Reservation confirmation recovery (fail-closed decision layer)

The development branch now includes `reservation-recovery.js`, a pure decision function for recovering an interrupted PMS create request. It does not call a PMS or change a booking record by itself; its inputs must come from persisted server-side attempt data and an authenticated, tenant-scoped provider lookup.

- A create attempt recorded as never submitted may be submitted once.
- A submitted or uncertain attempt must be looked up before any retry.
- A matching authoritative confirmed reservation can be recorded without another create request.
- A matching reservation still processing is waited on and reconciled, not recreated.
- A retry is allowed only when the recovery attempt is assembled from persisted server-side booking and payment-session rows and includes a successful payment-session proof bound to the same tenant, booking operation, payment-session UUID, provider system, provider checkout-session reference, provider payment reference, exact deposit amount in minor units, currency, and paid timestamp. The provider must also give a final authoritative absence result (`status: not_found`, `authoritative: true`, `absenceFinal: true`), and the adapter must guarantee both idempotency-key support and lookup by that same key. The exact same key must be reused. A bare `paymentStatus: paid` string is not evidence and must never authorize either an initial reservation submission or a retry. The server-side `reservation-payment-evidence.js` loader reads the booking and successful payment session together in a tenant-scoped transaction, binds the exact payment-session/provider references, checks the exact deposit amount and currency, and rejects missing, ambiguous, mismatched, or out-of-window payment timestamps (before session creation or after expiry). Its result is shaped for the recovery helper's payment-evidence gate. Missing, pending, refunded, mismatched, or malformed payment evidence routes to staff review.
- A mismatched provider record, non-final absence, provider outage, unsupported lookup, or rejected/unknown status routes to staff review. No automatic create is allowed.
- Provider adapters must implement `getReservationByIdempotencyKey` as an officially supported operation before they can pass the booking-provider readiness check.

The helper is a decision boundary, not a durable queue, lock, PMS integration, or proof that a provider supports the claimed semantics. Every persisted attempt must include its tenant ID, and every provider lookup result—including a not-found result—must carry the same tenant ID. A found provider record must additionally match the booking operation, idempotency key, and request fingerprint. Missing or mismatched tenant identity routes to staff review; matching booking identifiers alone are never enough to accept a provider record or authorize a retry. Before a live integration, persist the attempt and request fingerprint before sending the create call; use the same idempotency key for all provider requests; ensure the lookup is scoped to the correct hotel and operation; and test the provider's exact idempotency and lookup consistency guarantees in its approved sandbox. If the vendor cannot provide a final absence result, Veyra must leave the operation in reconciliation/staff review rather than retrying.


## 13. Database-backed recovery service adapter

`reservation-recovery-service.js` now accepts only the authenticated `tenantId` and `bookingOperationId`; it does not accept a caller-supplied recovery attempt. The `reservation-recovery-attempt.js` loader reads the booking operation under transaction-local tenant scope and a row share lock, then derives the recovery state and idempotency key from persisted booking data. It derives a stable SHA-256 request fingerprint from a canonical ordered set of persisted booking fields, rather than trusting a supplied fingerprint. Guest data is used only as hash input and is not returned in the fingerprint. State mapping is conservative: `payment_verified` means never submitted; `reservation_confirm_pending` means submitted; `confirmation_unknown`, `reconciliation_required`, and `staff_review` mean uncertain; and `confirmed` is terminal. Unsupported states, missing rows, invalid identifiers, and malformed persisted fields fail closed.

The service loads the successful payment-session evidence from the tenant-scoped ledger using the same checked-out PostgreSQL client and transaction as the booking attempt. It locks the booking row and matching payment-session row with `FOR SHARE`, so a concurrent booking-state change or payment-session refund/update cannot slip between two separate snapshots. Missing, duplicate, refunded, mismatched, or out-of-window evidence fails closed. A caller cannot downgrade an uncertain persisted state by passing a fabricated attempt, idempotency key, request fingerprint, or paid flag.

Migration 014 adds one tenant-scoped recovery lease per booking operation. The lease claim is an atomic insert/upsert that succeeds only when the booking is in an eligible paid/reconciliation state and an exact successful payment session exists. A random owner token is returned once while only its SHA-256 hash is stored. Concurrent workers cannot both claim an active lease; expired leases may be reclaimed, incrementing `claim_count`. Renewal requires the current owner token and an unexpired lease. Release also requires the current token and cannot release a replacement worker's lease. `reservation-recovery-worker.js` gates preparation of the persisted decision behind a successful claim and lease renewal, and returns a fail-closed wait result if it cannot retain ownership.

The worker now treats `submit_once` as a decision only: preparation explicitly returns `mayCreateReservation: false` and requires a separate atomic submission-intent gate. `beginReservationRecoverySubmission` locks and verifies the active lease owner, locks the booking row, rechecks the exact successful payment-session evidence in the same transaction, and performs a version-checked transition from `payment_verified` to `reservation_confirm_pending`. It appends a `reservation_confirmation_requested` event in that same transaction and returns the persisted idempotency key plus the monotonic lease epoch for audit and future provider fencing. A stale owner cannot start the intent, and a booking already in `reservation_confirm_pending` cannot start a second initial intent. This durable transition occurs before any external provider call; after a crash, the next worker must reconcile by authoritative lookup rather than assume the create request was never sent.

This remains a recovery foundation, not a production PMS worker. The submission-intent gate does not call a PMS and does not by itself fence an already-started external network request after lease expiry. A future adapter must use the same persisted idempotency key, support authoritative lookup by that key, treat an ambiguous outcome as submitted/unknown, and prove the provider's idempotency semantics in its approved sandbox. Live create remains disabled until the full provider-specific lifecycle, stale-worker behavior, and reconciliation semantics are tested. The booking row's existing idempotency key and persisted booking fields remain the source of truth for the derived attempt; provider adapters must use the same canonical request representation when checking a found reservation's fingerprint.


## 14. Recovery lookup trust boundary

The database-backed recovery service and worker do not accept a caller-supplied provider lookup result or caller-asserted provider capabilities. A lookup-shaped object supplied by an API caller, job payload, or model must never be treated as evidence that a reservation exists or is absent. Until a server-configured, tenant-authorized provider adapter performs the lookup and its response is validated against the persisted booking identity, uncertain submitted attempts remain in staff review. The pure recovery decision helper can test the required matching and final-absence rules, but that does not make arbitrary lookup input trustworthy. This deliberate fail-closed boundary prevents a fabricated "confirmed" record or "final not found" response from changing booking recovery decisions.


Every `getReservationByIdempotencyKey` response, including `not_found`, must echo the exact lookup identity: `tenantId`, `bookingOperationId`, `idempotencyKey`, and `requestFingerprint`. The adapter validates that these fields are present before returning an actionable result. A provider response without the complete identity scope is rejected; a valid status alone is not sufficient evidence.
