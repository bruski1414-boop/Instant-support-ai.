# Provider-confirmed booking attribution report

## Scope

The report is built on the conversation-to-booking link ledger introduced in the guest booking request flow. It reports only records that are currently stored as `confirmed` and have a non-empty PMS provider, PMS reservation reference, and database-stamped `confirmed_at` timestamp.

The report uses a rolling 720-hour UTC window. The start is inclusive and the end is exclusive. The window is calculated by the server; callers cannot choose another tenant or supply their own time boundaries.

## Attribution rules

A reservation is counted as a **conversation-linked confirmed reservation** only when all of the following are true:

1. The current `hotel_bookings.conversation_id` is non-null.
2. A matching append-only `booking_attribution_events` row exists for the same organization, booking and conversation.
3. That event is `conversation_linked` with source `guest_booking_request`.
4. There is no matching `conversation_unlinked` event.

A retained reservation whose conversation was deleted is counted separately when the current conversation link is null and a matching `conversation_unlinked` / `conversation_deleted` event exists. It is not counted as currently linked.

All SQL lookups are constrained by the organization ID taken from the authenticated owner/admin session. The response contains aggregate counts and currency-grouped integer minor-unit totals only. It never returns guest names, contact details, booking IDs or conversation IDs.

## What the monetary totals mean

`acceptedQuoteTotalMinor` is the amount on the PMS quote accepted when the booking request was created. It is shown separately for all provider-confirmed reservations and for the conversation-linked subset.

It is **not** payment revenue, settled revenue, hotel profit, incremental revenue or proof that Veyra caused a booking. Currency totals are never combined. Amounts remain integer minor-unit strings to avoid JavaScript precision loss.

`paymentRevenue.status` is currently `not_available` because the payment-provider registry is intentionally empty and refunds/chargebacks are not reconciled. Influenced conversations remain `not_measured`; staff time saved remains `not_calculated`.

## Data and lifecycle limitations

- The count is based on the booking's current stored `state='confirmed'` and the first `confirmed_at` stamp. A production PMS cancellation/no-show synchronization and full reservation lifecycle ledger are still required before this can be treated as a complete current-status report.
- The provider-confirmation timestamp is database-stamped only when the booking reaches `confirmed` with both a PMS provider and reservation reference. It does not independently verify the provider; the application must call this transition only with a normalized, authoritative provider result.
- The conversation link establishes origin from a guest booking request in the same Veyra widget session. It does not prove causation or incremental lift.
- The payment adapter and settlement/refund reconciliation are not implemented. Do not describe accepted quote totals as revenue.
- No real hotel, guest, payment or PMS data is included in tests. PostgreSQL integration fixtures are synthetic and run only against the dedicated CI database.

## Safe next steps

1. Select an authorised PMS and implement its documented read-only status and cancellation/no-show synchronization.
2. Select a payment provider and implement its signature verifier, event mapping, idempotency and settlement reconciliation.
3. Add original-payment-to-booking allocation for refunds and chargebacks before reporting net payment revenue.
4. Validate booking-link completeness and report coverage in a supervised hotel pilot.
5. Keep causal lift and staff-time estimates separate until a pre-registered measurement method and real operational evidence exist.
