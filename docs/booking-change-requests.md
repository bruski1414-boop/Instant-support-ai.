# Booking cancellation and modification requests

## Current workflow

1. A hotel staff member records a guest's cancellation or modification request against a confirmed booking.
2. Veyra stores the request in the hotel's tenant-scoped queue with the reason and any proposed stay or room changes.
3. An owner or administrator can mark the request reviewed or rejected. A rejection must include an explanatory staff note; an accepted review may include an optional note.
4. The queue displays the decision timestamp, reviewer identifier and staff note so the hotel can see what was recorded.

## Important: a request is not a reservation change

Recording, reviewing or rejecting a request does **not** cancel or modify the underlying reservation. The confirmed booking remains unchanged. These actions do not call the PMS, trigger a payment, issue a refund, or send a guest confirmation that a reservation has changed.

A hotel must separately verify its policy and guest's request, then use a supported, hotel-authorized PMS workflow to apply an actual reservation change. Any refund must be handled through an approved payment provider workflow. Veyra must not claim that either action succeeded until the provider or PMS confirms the outcome and that outcome is durably recorded.

## Tenant and audit safeguards

- Booking lookup and request listing are scoped by `organization_id`.
- A request can only be created for a confirmed booking belonging to the staff member's hotel.
- A partial unique index prevents duplicate open requests of the same type for one booking.
- Review decisions lock the request row, accept only `pending_review`, and check that the tenant-scoped update persisted before committing.
- The dashboard exposes review details without exposing another hotel's requests.

## Production readiness

This workflow is an internal request register, not a live cancellation/refund integration. Before production use, each hotel must approve its staff roles, retention policy, guest communication process and applicable privacy/data-processing terms. Real PMS amendments/cancellations and refunds require separately implemented and tested provider adapters, hotel authorization, idempotency and recovery tests.
