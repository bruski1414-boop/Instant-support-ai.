# Booking request conversation correlation

## Purpose

A guest booking request may originate from an existing Veyra chat conversation. When the guest widget submits the request, it can include the conversation UUID and the original guest conversation token. The server uses the token only to verify ownership; it stores neither the raw token nor the token hash in the booking record.

## Verification and tenant isolation

`createBookingRecordFromQuote` locks the conversation inside the same database transaction used to create the booking. It requires an exact match on:

- Conversation UUID
- Hotel organization resolved by the public workspace route
- SHA-256 hash of the guest's original conversation token

A client-supplied conversation UUID without the matching token is rejected. A token without a conversation UUID is rejected. A conversation from another hotel is rejected. The booking idempotency key is also bound to the same conversation, so a retry cannot reassign an existing booking request to a different conversation.

The raw guest token is never written to SQL, logs, audit records or booking rows.

## Retention and audit

The booking stores a nullable `conversation_id` protected by a composite organization/conversation foreign key. Deleting a conversation sets only that link to null; it does not delete the booking.

A separate append-only `booking_attribution_events` ledger records the original link and a later unlink event. A database trigger writes the unlink event and an audit entry before a conversation is deleted. This retains a minimal opaque UUID reference for audit without retaining the conversation transcript or guest token.

## Confirmation timestamp

`hotel_bookings.confirmed_at` is stamped only when the booking state is `confirmed` and both a PMS provider and PMS reservation reference are present. The timestamp is preserved if the booking later changes state. This is a provider-confirmation timestamp, not a payment-settlement timestamp.

## Reporting semantics and limitations

A future owner/admin report may count provider-confirmed bookings whose conversation link is still present, and separately count retained booking records whose conversation link was removed. The booking's quoted total is reservation value, not settled revenue, profit, or incremental revenue caused by Veyra.

This change does not claim causation. It establishes a verifiable origin link between a guest's authenticated chat session and a booking request created from that session. A later PMS confirmation is stored separately. Bookings created outside the linked chat session remain unlinked.

No live PMS or payment-provider connection is enabled by this change. The tests use synthetic fixtures and PostgreSQL integration data only.
