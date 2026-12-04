# Conversation deletion journal cutover

## Current behavior

The authenticated `DELETE /api/admin/conversations/:id` route in `server.js` currently performs a tenant-scoped database transaction and writes an audit row in that same transaction. It does **not** append a durable deletion intent before deleting the conversation. The route must not be described as journal-protected.

The repository already contains `deleteConversationWithJournal` in `conversation-deletion.js`. It appends the intent durably before invoking the tenant-scoped SQL deletion callback. The helper is not yet connected to the HTTP route, and no independent journal provider is configured.

## Required cutover order

Do not replace the current route until all gates below are satisfied:

1. **Independent provider approved.** An authorized adult/operator selects and provisions an independently administered provider. Credentials are supplied through the hosting secret manager, never committed to Git or sent in chat.
2. **Provider contract passes.** Run `VEYRA_DELETION_JOURNAL_TEST_ADAPTER` against a disposable isolated namespace. The full append, idempotency, concurrency, continuity, restore receipt and watermark contract must execute; a skipped test is a failure to establish readiness.
3. **Provider recovery exercise passes.** Demonstrate an append survives process restart and provider-side recovery, then replay it into a disposable database. Record evidence without real guest data.
4. **Restore path is deployable.** Backup watermark, quarantine restore, replay receipts, final restore watermark and explicit promotion controls must be backed by real provider and database implementations, not mocks.
5. **Route cutover is reviewed.** Keep the existing authentication and owner/admin role middleware. Replace only the route's direct deletion body with `deleteConversationWithJournal`, passing the authenticated organization and user IDs, requested conversation ID, a server-generated UUID event ID, and a canonical server timestamp.
6. **No unsafe fallback.** If the provider is unavailable, append is not durably acknowledged, or the provider contract is unhealthy, return a service-unavailable response and do not delete the conversation. Never fall back to direct SQL deletion.
7. **Response and audit semantics.** Return success only after durable intent append, the tenant-scoped database transaction, and a durable `markApplied` receipt for the same event ID and journal position have all succeeded. Preserve the existing audit row in the same transaction as deletion. If the database transaction or receipt write fails after append, leave the intent pending for idempotent replay and return an error; do not erase or rewrite the intent.
8. **Idempotent retry.** A client retry must reuse the same event ID only when it is retrying the exact same request. A new logical deletion gets a new event ID. Do not let a retry change tenant, actor, target, or request timestamp.
9. **Observability and rollout.** Emit metadata-only health signals for append failures, pending intents, replay lag and audit failures. Test cross-tenant IDs, missing conversations, duplicate requests, audit rollback, provider outage and restart recovery in a staging environment before enabling the route.

## Explicitly prohibited during cutover

- No direct-delete fallback when the journal is unavailable.
- No credentials, real guest records, or hotel source documents in tests or Git.
- No production provider testing against a hotel's real journal namespace.
- No claim of compliance, guaranteed recovery, or production readiness based only on mock tests.
- No merging stacked PRs out of order.

## Release status

**Not ready for cutover.** The route remains on its existing direct database transaction. There is no configured independent provider, no real provider contract run, and no production backup/restore exercise. This document is a release checklist, not evidence that the controls are implemented.
