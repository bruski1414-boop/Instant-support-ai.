# Veyra Hotel Pilot Readiness Checklist

This checklist defines the evidence required before a hotel pilot can be described as ready. It is a planning and verification document, not a certification or guarantee.

## 1. Environment and ownership

- [ ] A named hotel operator owns the pilot decision and approves the test scope.
- [ ] An adult/guardian and the appropriate hotel, legal, security, and finance decision-makers review any accounts, contracts, billing, and data-processing arrangements.
- [ ] A dedicated test environment is used; production guest systems are not connected during initial validation.
- [ ] Secrets are stored in the hosting provider's secret manager, never in source code, logs, screenshots, or issue comments.
- [ ] The hotel can disconnect each storage/PMS integration and revoke its provider permissions.

## 2. Tenant isolation

- [ ] Create two synthetic hotel tenants, Hotel A and Hotel B.
- [ ] Seed each tenant with distinct, clearly labelled test policies and source references.
- [ ] Verify Hotel A cannot list, read, approve, refresh, delete, or query Hotel B's documents.
- [ ] Verify guest sessions, staff actions, booking records, and audit events remain tenant-scoped.
- [ ] Run the PostgreSQL tenant-isolation integration suite against the exact candidate commit.
- [ ] Record the workflow URL, commit SHA, test totals, skipped tests, and failures.

## 3. Knowledge source lifecycle

- [ ] Connect only dedicated test Google and/or Microsoft accounts.
- [ ] Import synthetic plain-text content; confirm imports begin unapproved.
- [ ] Confirm only an authorised hotel owner/admin can approve content.
- [ ] Change the source document and verify Veyra detects the changed source version.
- [ ] Revoke access or make the source temporarily unavailable and verify Veyra fails closed rather than answering from stale content.
- [ ] Verify disconnecting a provider prevents further reads and that deletion behaviour matches the documented retention policy.
- [ ] Do not claim PDF/DOCX support until bounded extraction, malformed-file handling, resource limits, and tests are implemented.

## 4. Guest-answer behaviour

- [ ] Test common questions using a synthetic hotel FAQ.
- [ ] Test questions whose answers are absent from the approved knowledge.
- [ ] Confirm unknown, ambiguous, or time-sensitive questions are routed to staff rather than guessed.
- [ ] Confirm the assistant does not invent prices, availability, policies, facilities, or booking confirmations.
- [ ] Review answers for clarity, tone, and accurate source grounding.
- [ ] Measure response latency under a documented test load; do not promise a one-second response without evidence.

## 5. Booking and staff handoff

- [ ] Use a PMS sandbox or a fully mocked provider; do not create real reservations during initial tests.
- [ ] Confirm availability is checked before a booking is offered as available.
- [ ] Require explicit guest confirmation before creating a reservation.
- [ ] Verify retries and duplicate requests cannot create duplicate reservations.
- [ ] Verify payment flows use the provider's approved hosted/tokenised process; never store raw card details in Veyra.
- [ ] Confirm staff handoff delivers the relevant conversation context without exposing another tenant's data.
- [ ] Verify a failed PMS/payment operation is clearly reported and never described as successful.

## 6. Security, privacy, and operations

- [ ] Review OAuth scopes and request the minimum practical permissions.
- [ ] Verify OAuth tokens are encrypted at rest and key rotation/recovery is documented.
- [ ] Confirm logs exclude access tokens, document bodies, payment data, and unnecessary guest personal information.
- [ ] Document data categories, purpose, retention, deletion, subprocessors, incident contacts, and provider revocation.
- [ ] Test rate limits, timeouts, provider errors, and safe failure responses.
- [ ] Define a human support contact and an incident rollback/disconnect procedure.

## 7. Pilot exit criteria

A pilot may proceed only when all critical security, tenant-isolation, privacy, and booking safeguards are verified by the responsible adults and hotel operator. Any unresolved critical issue blocks launch.

The pilot report must distinguish:
- Verified by automated tests
- Verified manually in a sandbox
- Not yet tested
- Known limitations
- Open risks and owners

Do not publish an accuracy percentage, uptime guarantee, compliance claim, or production-readiness percentage without a defined measurement method and supporting evidence.
