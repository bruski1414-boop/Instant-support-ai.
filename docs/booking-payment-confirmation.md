# Verified booking payment persistence

## Purpose

`booking-payment-confirmation.js` is the internal persistence boundary between a trusted payment-provider adapter and the booking-operation ledger. It does not create a checkout session, verify a provider signature, call a PMS, or confirm a hotel reservation.

## Required call sequence

1. A provider-specific adapter receives the original webhook body and verifies its signature using the hotel's stored provider credentials.
2. The adapter maps the provider payload into a normalized event with `signatureVerified: true`, provider/session/payment/event references, exact amount in minor units, currency, status, and a timezone-qualified payment timestamp.
3. The server resolves the tenant and booking operation from its own stored checkout-session mapping. Tenant IDs and booking IDs must not be trusted from the webhook payload.
4. The server calls `applyVerifiedBookingPayment` with the normalized event and original raw body.
5. Only an exact, timely match to the tenant-owned pending checkout can move the booking from `payment_pending` to `payment_verified`.

The `signatureVerified` property is an internal adapter contract, not a client-controlled flag. Never expose this module as an endpoint that accepts arbitrary normalized payment events from a browser or guest.

## Persistence safeguards

- Uses a transaction-local `app.tenant_id` RLS context derived by the server.
- Locks the booking and payment session before evaluating the event.
- Requires the provider session to belong to the same tenant and booking.
- Rechecks the saved deposit amount, provider-session amount, and currency against the verified event.
- Deduplicates provider event references and binds the event reference to a SHA-256 digest of the original raw body.
- Records only a digest and bounded reason code in the append-only booking event ledger; it does not store the webhook body.
- Advances only to `payment_verified`; it never marks a reservation confirmed.
- Sends late, mismatched, already-conflicted, or out-of-state payment evidence to `staff_review` or leaves the booking in its existing state with a review event. It never creates a reservation from uncertain payment evidence.

## Release boundary

This is a provider-neutral persistence core with synthetic unit tests. No live payment provider adapter, merchant account, webhook endpoint, live hotel PMS connection, real guest data, or production payment flow is configured by this change. A separate provider adapter and a separately verified PMS reservation handoff are still required before any live booking workflow can be enabled.
