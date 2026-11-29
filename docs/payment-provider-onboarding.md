# Payment provider onboarding decision

Last reviewed: 29 November 2026

## Decision

Do not register or advertise a payment provider until the first pilot hotel and its authorised finance/operator contact choose one. The provider must support the hotel's legal entity, settlement country and currency, hosted checkout, deposit/capture semantics, refunds, signed webhooks, idempotency and a documented sandbox.

A parent or guardian must manage Veyra's business/provider accounts, contracts, billing and any paid service. The hotel must approve its payment terms, refund policy, guest-facing wording and handling of payment disputes.

## Required booking flow

1. Veyra creates a server-side quote from the hotel's approved room/rate and availability data.
2. The server calculates the deposit as 50% of the approved total using integer minor units and the quote's currency. The browser must never choose the amount or currency.
3. The guest reviews the booking details, deposit, cancellation/refund terms and hotel identity before being sent to the provider's hosted checkout page.
4. The provider processes payment. Veyra does not collect or store card numbers, security codes or bank credentials.
5. The provider sends a webhook to the hotel's unique Veyra endpoint. Veyra verifies the signature against the original raw request bytes using that provider's documented algorithm.
6. Veyra checks the event ID, payment ID, booking ID, tenant, amount, currency and final captured/succeeded status. Duplicate events must be idempotent; event-ID reuse with altered details must be rejected.
7. Only verified deposit evidence may move the booking to `payment_verified`. Only then may the PMS orchestration attempt a reservation.
8. The guest receives a reservation confirmation only after the PMS confirms the reservation and Veyra successfully persists that outcome. Otherwise, the guest receives a pending/staff-review message.

A browser redirect or a screenshot/receipt uploaded by a guest is never proof of payment.

## Provider selection checklist

- The provider supports the hotel's registered country, legal entity, settlement bank and intended booking currencies.
- Hosted checkout or provider-hosted payment fields keep card data outside Veyra.
- The provider documents test accounts, webhook signature verification, event IDs, retries and idempotency.
- The hotel has an approved 50% deposit, cancellation, refund and chargeback policy.
- Finance staff can reconcile provider transactions against hotel bookings.
- The provider's fees, settlement timing, reserves and dispute process are understood by the hotel.
- The hotel's authorised administrator approves the connection and least-privilege access.

## Minimum implementation and test gates

- Create checkout sessions server-side from a tenant-scoped, unexpired quote; bind amount, currency and booking ID to persisted server state.
- Store provider API credentials and webhook secrets encrypted with separately managed keys. Never expose them in dashboard responses or logs.
- Verify each provider's actual signature scheme; the reusable generic HMAC helper is not evidence of compatibility with any named provider.
- Reject stale signatures, invalid signatures, oversized bodies, malformed events, wrong tenants, wrong booking/payment IDs, amount/currency mismatches and non-success statuses.
- Persist provider event IDs and payment evidence transactionally; safely handle duplicate delivery and concurrent delivery.
- Test success, decline, pending, cancellation, timeout, duplicate delivery, altered replay, refund, partial refund, chargeback, webhook outage and database outage.
- Prove the PMS is not called before a verified deposit and that no guest confirmation is sent before a persisted PMS confirmation.
- Complete a controlled sandbox test with the pilot hotel before any production credentials or real guest deposits are enabled.

## Current Veyra status

The repository contains provider-neutral webhook verification primitives, a tenant-specific encrypted webhook-secret vault, a verified-event processing boundary, durable deposit recording and a callback into the PMS orchestration layer.

There is **no real payment provider adapter registered**. The provider registry is intentionally empty. There is no verified provider-specific checkout-session implementation or live payment API credential connection. The generic HMAC verifier must not be presented as compatible with Stripe, Adyen or another provider without implementing and testing that provider's documented signature format.

The payment webhook secret vault stores webhook secrets only; do not assume it also stores provider API keys. A separate reviewed credential design is required if the selected provider needs API credentials. No real guest payment should be accepted in the current environment.

## Operational safeguards

- The current Render free database has no managed backups or point-in-time recovery and is scheduled to expire on 11 December 2026. Do not store real hotel or guest payment data there.
- Before any pilot, an authorised adult/operator must arrange durable backups and a tested restore, paid/appropriate hosting, secret management and database access controls.
- Never commit provider secrets, encryption keys, test credentials or guest payment data to GitHub or chat.
- Keep a manual hotel-staff fallback for uncertain payment or PMS outcomes. Never automatically retry an ambiguous PMS booking write.
