# Veyra AI branch reconciliation plan

**Status: booking reconciliation and scheduled retention have been adapted to the main architecture on the isolated integration branch. CI and human review are required; no production deployment or live-provider testing.**

## Why a separate integration branch exists

- `build/veyra-reconcile-main` was created directly from `main` at commit `eb8895bee860856b40cb85c17f41831cec488e37`. It was verified identical to `main` at creation. Subsequent commits on this branch are additive changes based on that main architecture.
- The existing PR branch, `build/veyra-real-demo`, was at `6473d8f83b7b7877dc2789752899959567b1401d` when this plan was written.
- GitHub's comparison reported the two histories as diverged: the PR branch was 597 commits ahead and 491 behind. PR #1 remains draft and not mergeable.
- The existing Render web service is configured to deploy `main`. This makes `main` the practical integration baseline; it does not make the deployed service production-ready.

## The two booking architectures are not schema-compatible

| Concern | `main` | `build/veyra-real-demo` |
|---|---|---|
| Tenant identifier | `organization_id` | `tenant_id` |
| Booking record | `booking_intents` | `booking_operations` |
| Payment record | `payment_events` and payment webhook persistence | `booking_payment_sessions` |
| PMS fulfilment | `booking_fulfilment` | reservation recovery state/attempt records |
| Main workflow modules | `booking-workflow.js`, `booking-fulfilment.js`, `payment-persistence.js`, `pms-integration.js` | `booking-state.js`, `booking-provider.js`, `reservation-recovery-*.js` |
| Database evolution | payment schema setup in the main application modules and the main test workflow | ordered migrations `001`–`015` and tenant-scoped RLS helpers |

These are different persistence contracts, not two sets of migrations that can safely be concatenated. Do not copy migrations 001–015 directly into `main`, rename `tenant_id` mechanically, or merge either server implementation wholesale.

## Implemented first: abandoned PMS fulfilment recovery

The main-architecture implementation now exports `markStaleBookingFulfilmentForReconciliation(db, organizationId, staleAfterSeconds)` from `payment-persistence.js`.

- It updates only rows belonging to the supplied `organization_id` that remain `in_progress` and whose `last_attempt_at` is older than the configured interval.
- The interval is bounded to 300–86,400 seconds; the default is 900 seconds.
- The status becomes `reconciliation_required` with the fixed internal reason `PMS_WORKER_INTERRUPTED`.
- It returns the affected booking IDs for an authenticated staff workflow to display.
- The staff reconciliation queue invokes this sweep with the 15-minute default before listing cases, so abandoned attempts become visible when staff refresh the queue. A partial index on `(organization_id, last_attempt_at)` for `in_progress` rows keeps this tenant-scoped scan targeted.
- It never invokes the PMS, marks the booking failed, or retries a reservation. A late authoritative PMS confirmation can still be recorded through the existing reconciliation outcome path.
- Unit coverage checks tenant scoping, status/age filters and interval validation. PostgreSQL integration coverage checks stale-vs-fresh records, blocked retry and late confirmation.

The staff API workflow is now implemented on the main architecture:

- `GET /api/admin/booking-reconciliation` is available only to authenticated owner, admin and staff roles. It is scoped to the actor's organization, bounds results to 1–100, and deliberately omits guest names and phone numbers.
- `POST /api/admin/booking-reconciliation/:id/resolve` requires an authenticated owner/admin/staff session and the existing CSRF protection. The actor is revalidated as active in the same organization inside the transaction, with a `FOR SHARE` row lock so concurrent account deactivation is serialized: if deactivation commits first, the decision is rejected; if the decision locks first, deactivation waits until that transaction finishes.
- Reconciliation events use `ON DELETE CASCADE` from the booking record. Deleting a booking therefore deletes its detailed reconciliation history as well; deleting a staff user alone preserves the event with the actor reference set to null. This is a deliberate privacy/data-deletion trade-off, not immutable audit retention. Any future requirement to retain booking-deletion evidence must define a separate minimised, time-limited audit record and be reviewed against hotel retention policy before changing the foreign key.
- `GET /api/admin/booking-reconciliation/history` returns recent staff decisions, PMS references, verification notes and staff attribution, scoped to the same organization. Deleted staff accounts remain labelled as former staff without deleting the audit history.
- Staff must submit either `confirmed` with a PMS booking reference, or `not_found` without one, plus a 5–500 character verification note. The API rejects notes containing obvious email, phone-number or payment-card patterns; staff must still avoid entering guest names or other personal details because automated text checks cannot identify every form of personal information.
- The booking, fulfilment status, staff verification event and audit log are committed atomically. Repeated or conflicting resolutions during the same pending attempt return a conflict instead of overwriting an outcome.
- A later retry after a staff-verified `not_found` result may itself become uncertain. Each subsequent staff check is appended as a separate reconciliation event; the startup schema setup removes the former one-event-per-booking uniqueness constraint so the audit history can retain multiple recovery cycles.
- A retry for the same booking retains the same PMS idempotency key. This is intentional: a delayed response from an earlier attempt must not allow a second provider-side reservation to be created.
- The workflow does not call a PMS or retry a reservation. Staff must independently verify the reservation in the hotel's PMS before resolving it.

The dashboard now has a staff-only Reservation checks panel for the authenticated roles above. It shows booking reference, stay dates, room type, guest count, failure reason and attempt metadata, but omits guest names, phone numbers and payment amounts. Staff must choose an explicit PMS result, provide a PMS reference for confirmed reservations, and enter a short verification note. The UI requires confirmation before submission and warns staff not to put guest contact or payment details in the note. The same panel displays the latest 20 audited decisions, including the staff attribution and note, without exposing guest contact details. No live PMS or hotel staff workflow has been tested. CI and review are required before any merge.

## Implemented: scheduled conversation retention

The scheduled-retention design from the diverged branch has been adapted to the main `organization_id` schema rather than copying its `tenant_id` SQL.

- `migrations/001_scheduled_conversation_retention.sql` creates a NOLOGIN SECURITY DEFINER owner and a NOLOGIN execution role, neither SUPERUSER nor BYPASSRLS.
- The definer reads only `organization_settings.conversation_retention_days`, conversation metadata and escalation metadata. It can delete eligible conversations and insert count-only audit records; it has no permission to read message bodies or guest session tokens.
- The runner role has EXECUTE on one fixed function and no direct tenant-table privileges.
- The function applies each hotel's retention period independently, skips disabled policies, deletes only resolved conversations older than `last_message_at` retention threshold, and preserves conversations with any unresolved escalation.
- The existing foreign-key cascade removes messages. The function logs only per-hotel deletion counts and uses an advisory lock to prevent overlapping runs.
- `scripts/retention-cleanup.js` uses a separate `RETENTION_DATABASE_URL`, one connection, bounded timeouts and TLS certificate verification. It does not print connection strings or database error details.
- `render.yaml` describes a daily Cron Job, but the paid Starter service is not deployed. A database administrator must apply the one-time migration and provision the restricted login; the account owner must approve recurring hosting costs first.
- `docs/scheduled-conversation-retention.md` records the operational setup and limitations. CI applies the migration to disposable PostgreSQL and tests the permission boundary and retention rules.

The main schema currently relies on application-level `organization_id` scoping rather than RLS on these tables. This function is therefore a narrowly privileged cross-tenant maintenance operation, not a claim that the main schema has gained RLS. If RLS is introduced later, the function and policies must be reviewed before enabling the job.

## Candidate capabilities to evaluate and port selectively

1. **Reservation recovery leases.** The PR branch has an atomic lease table, hashed owner tokens, expiry/reclaim handling, renewal, stale-owner protection, and PostgreSQL concurrency tests. Main already has a persisted fulfilment claim and idempotency handling. First determine whether its existing claim is sufficient; if not, adapt lease semantics to `organization_id` and the main `booking_fulfilment` lifecycle, with concurrency tests against the main schema.
2. **Booking state guards.** Main already has a booking state machine and evidence checks. Compare the two state graphs and port only missing invariants, not a second parallel booking state model.
3. **Scheduled retention.** Adapted on the integration branch using `organization_id`, `organization_settings`, `last_message_at`, `escalations`, and `audit_logs`. The one-time database-owner migration and Cron Job remain unprovisioned; do not deploy the paid service before adult account-owner approval.
4. **Tenant privacy approval ledger.** The PR branch has versioned approval/revocation records. Map its tenant/user foreign keys and RLS rules to main's organization/membership model. Do not treat hotel-operator approval as a replacement for guest notice, consent, or legal review.

## Required workflow for any port

- Keep changes on `build/veyra-reconcile-main`; do not force-push, merge PR #1, or change `main`.
- Before each feature, document the main-branch schema/API contract and the intended additive migration.
- Add tests for positive paths, invalid transitions, duplicate/replayed requests, concurrent workers, and cross-tenant access using the main schema.
- Run the full main CI workflow through a pull request targeting `main`. The current workflow only runs on pushes to `main` and pull requests targeting `main`; a direct push to this integration branch does not trigger it.
- Review the migration rollback/forward-recovery plan and verify all database privileges with a restricted runtime role.
- Keep all test data synthetic. Do not connect a real PMS, payment processor, hotel, or guest data as part of this reconciliation.

## Explicitly out of scope

No merge, force-update, production deployment, database reactivation, paid service creation, secret rotation, or live-provider test is authorised by this plan. Hosting/API billing, contracts, hotel data agreements, and any real pilot require the adult account owner/operator's approval.
