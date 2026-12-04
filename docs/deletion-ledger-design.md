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


## Backup watermark and race-free restore protocol

A restore watermark must identify a point that is guaranteed to be represented by the database snapshot. Simply reading the latest journal sequence and then starting `pg_dump` is unsafe: an event may already be in the journal but its PostgreSQL transaction may not yet be present in the dump.

The production backup process must therefore use a coordinated barrier:

1. Put destructive application operations into a short maintenance gate, while leaving ordinary reads available only where safe.
2. Wait for all deletion events already acknowledged to reach a terminal applied state in PostgreSQL, or record every outstanding event for replay.
3. Establish a durable journal barrier marker and record its sequence in backup metadata.
4. Take the database snapshot while the maintenance gate prevents new destructive operations from crossing the snapshot boundary.
5. Release the gate only after the snapshot has been established and the backup metadata is durably stored.
6. On restore, quarantine guest traffic and replay every journal event after the recorded barrier, plus any event explicitly marked pending at the barrier. Verify the resulting database state before opening traffic.

The exact implementation must be validated against PostgreSQL's backup/snapshot semantics and the selected journal provider. If the backup system cannot guarantee this coordination, use a conservative replay strategy that starts earlier and is proven safe by tests; never guess a watermark.

## Minimal journal adapter contract

Keep the application independent of a particular storage vendor. The adapter should expose a small, testable contract:

- `append(event, idempotencyKey)`: durably append an immutable, schema-versioned event and return its monotonic journal position only after the provider confirms durable storage.
- `readAfter(position, limit)`: return ordered events after a position, with explicit pagination and gap detection.
- `markApplied(eventId, applicationReceipt)`: append a separate immutable application receipt; do not mutate or erase the original deletion event.
- `writeBarrier(metadata)`: append a backup barrier marker with a unique backup ID.
- `verifyContinuity(from, to)`: verify sequence continuity and integrity for the restore interval.

The adapter must authenticate using a dedicated server-side identity, enforce least privilege, encrypt transport and stored data, reject event mutation, and expose health/lag metrics. Provider-specific durability, consistency, object-lock/retention behavior, and recovery guarantees must be documented before choosing an implementation.

## Additional race and integrity tests

- Deletion append racing with backup barrier: the event is either represented in the snapshot or guaranteed to be replayed after restore.
- Deletion acknowledged during backup: the maintenance gate or barrier protocol prevents an ambiguous snapshot boundary.
- Event sequence gap or missing page: restore remains quarantined.
- Application receipt missing after a successful database transaction: replay safely checks the target state and records an idempotent receipt.
- Journal provider reports success before data is durable: provider selection fails its durability review; the application must not rely on an unverified acknowledgement.


## Prototype code status (2026-12-04)

The branch now contains `deletion-journal.js` and unit tests in `tests/deletion-journal.test.js`. The module provides:

- schema-versioned, allowlisted deletion intents;
- append-before-mutation through an injected journal adapter, with no PostgreSQL fallback;
- ordered replay with strict sequence-gap rejection;
- application receipts written only after the deletion callback succeeds.

This is an adapter core, **not a production deletion ledger**. No independent storage provider is configured, no destructive endpoint is wired to append intents, and no restore command or quarantine gate invokes replay. The caller-provided `applyDeletion` function must enforce tenant scope and be idempotent, because a crash after the database deletion but before the journal receipt can cause the same event to be replayed. Production enablement remains blocked until a real provider, authenticated deployment configuration, backup-barrier integration, tenant-scoped deletion handlers, and restore drills are implemented and reviewed.

The journal must contain only the minimum metadata needed to repeat the deletion. Do not put guest message bodies, uploaded documents, access tokens, or other source content in journal events.
