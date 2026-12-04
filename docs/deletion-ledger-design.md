# Independent deletion ledger design

**Status: design only — not implemented or verified.** The current prototype stores its application data and audit log in the same PostgreSQL database. A backup restored from before a deletion can therefore restore both the deleted data and an older audit-log state. A table added to that same database would not solve this problem.

## Security objective

A deletion that has been acknowledged to a hotel must remain discoverable and replayable after restoring any older database backup. The authoritative deletion record must live outside the PostgreSQL backup/restore boundary.

The ledger must contain metadata only. Never copy guest message text, document contents, OAuth tokens, passwords, or other secrets into it.

## Required architecture

1. **Independent durable journal.** Store deletion events in a separately administered, append-only service or object store whose retention and access controls are independent of the Veyra PostgreSQL database. A second table or schema in the same database is not independent.
2. **Write-ahead acknowledgement.** Before an application deletion is reported as successful, durably append an idempotent deletion event to the independent journal. If the journal is unavailable, fail closed: do not claim deletion success.
3. **Apply to the active database.** Apply the tenant-scoped deletion and write the normal in-database audit event in one PostgreSQL transaction. If this transaction fails after the journal append, leave the journal event pending for retry; do not discard it.
4. **Reconciliation.** A worker retries pending journal events until the corresponding scoped deletion is confirmed. Replays must be idempotent and safe to run more than once.
5. **Restore quarantine.** A restored database must remain unavailable to guest traffic until an authorized operator has replayed every journal event newer than the restored database's recorded journal watermark, verified the replay, and recorded a new restore watermark.
6. **Evidence.** Record event IDs, tenant IDs, resource type and opaque resource IDs, deletion scope, request timestamp, actor reference, journal sequence, application result, replay result, and operator verification. Do not record deleted content.

## Event scope

The implementation must define explicit event types rather than accepting arbitrary SQL or table names:

- `conversation.deleted`: tenant ID and conversation ID; child messages and related rows follow the application's documented cascade rules.
- `conversation.retention_applied`: tenant ID, retention run ID, cutoff timestamp, and the exact set or a durable, replayable selection boundary for eligible conversations. The replay rule must not delete conversations created after the original run.
- `storage.google.imported_copies_purged` and `storage.microsoft.imported_copies_purged`: tenant ID and provider; replay removes only that provider's Veyra-imported copies and version history, never source files in the hotel's provider account.
- `knowledge.deleted`: tenant ID and opaque knowledge-document ID.

Each event must have a globally unique idempotency key and schema version. The journal must reject malformed or unsupported event types.

## Required failure and recovery tests

- Journal unavailable: deletion endpoint does not report success and does not begin destructive database work.
- Journal append succeeds, database transaction fails: event remains pending and a retry eventually applies the deletion.
- Duplicate delivery: replay is idempotent and does not affect unrelated tenant records.
- Cross-tenant identifier: replay cannot delete another tenant's resource.
- Old backup restore: guest traffic remains blocked until all post-watermark events are replayed and verified.
- Replay interrupted midway: restart resumes safely without skipping events.
- Retention replay: conversations created after the original retention cutoff are preserved.
- Provider purge replay: only the named provider's imported copies are removed; hotel source originals are untouched.
- Journal tampering, sequence gaps, invalid signatures, or unavailable journal: restore verification fails closed.

## Release gates

Do not describe deletion as durable across backup restores until all of the following are true:

- The independent journal provider, ownership, access policy, retention policy, and recovery procedure are approved.
- Append, replay, idempotency, tenant isolation, outage, and restore-quarantine tests pass.
- A real restore drill from a backup predating a test deletion proves that the deletion is replayed before guest traffic resumes.
- The journal is monitored and its own backup/recovery process is tested.
- An authorized adult/operator reviews the privacy, legal, and operational implications before any real hotel or guest data is used.

## Current limitation

This document is an engineering design, not a working ledger. The current prototype still requires an operator to review deletion records and reapply deletions after restoring an older backup. Never tell a hotel that the independent-ledger protection exists until the release gates above have been met.
