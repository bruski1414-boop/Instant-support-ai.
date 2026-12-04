# Independent deletion ledger design

**Status: prototype adapter core only — no independent provider or production endpoint is implemented.** The current application stores its operational data and ordinary audit log in PostgreSQL. Restoring an older database backup can therefore reintroduce records deleted after that backup was taken. A table in the same database does not solve this.

## Security objective

A deletion acknowledged to a hotel must remain discoverable after restoring an older database backup. Its authoritative intent must be held outside the PostgreSQL backup/restore boundary.

The journal is metadata-only. Never copy guest message text, document contents, OAuth tokens, passwords, or other secrets into it.

## Supported event types in the current code

The prototype allowlist is deliberately limited to:

- `conversation.delete`
- `storage.google.imports.purge`
- `storage.microsoft.imports.purge`

The current code does **not** support retention-run replay, arbitrary knowledge deletion, or arbitrary SQL/table names. Add a new event type only with a reviewed tenant-scoped handler and dedicated regression tests. Event payloads carry an opaque target ID and tenant/actor identifiers, not deleted content.

## Required architecture

1. **Independent durable journal.** Store events in a separately administered append-only service or object store. A second table/schema in the same database is not independent.
2. **Write-ahead acknowledgement.** Before reporting a deletion as successful, append an idempotent event to the independent journal. If append is unavailable or cannot explicitly confirm durable storage, fail closed and do not begin destructive database work.
3. **Apply to the active database.** Apply tenant-scoped deletion and its normal audit event in one PostgreSQL transaction. If that transaction fails after append, leave the journal event pending for retry.
4. **Record application completion.** After the database transaction commits, append a durable `markApplied` receipt for the same event ID and journal position. If receipt persistence fails, report the operation as incomplete and leave the original intent available for idempotent reconciliation; never remove or rewrite it.
5. **Reconciliation.** Retry pending events until the scoped deletion and durable application receipt are confirmed. Handlers must be idempotent and must verify tenant ownership on every attempt.

For idempotent retries, a repeated receipt for the same event ID and journal position must return the original receipt and its first `appliedAt` timestamp even if the retry supplies a later timestamp. A different journal position is a conflict.

6. **Restore quarantine.** A restored database must remain unavailable to guest traffic until an authorized operator has replayed all events newer than a verified backup watermark and recorded a new restore watermark.
7. **Evidence.** Record event IDs, tenant IDs, resource type and opaque resource IDs, request timestamp, actor reference, journal sequence, application result, replay result, and operator verification. Do not record deleted content.

## Adapter contract

The application-facing adapter must provide:

- `append(event, idempotencyKey)`: append an immutable schema-versioned event and return `{ position, durable: true }` only after the provider confirms durable storage. The provider must guarantee that retrying the same key cannot create a different logical event.
- `readAfter(position, limit, throughPosition?)`: return ordered events after a position, no more than `limit`, with an explicit boolean `hasMore`. When `throughPosition` is supplied, the provider must exclude all later events and calculate `hasMore` only within that fixed inclusive upper bound; once the consumer reaches that bound, `hasMore` must be false. Restore must use its captured journal head as this bound so concurrent later appends cannot move the recovery target. Missing positions, malformed pages, duplicate event IDs, or unsupported schemas stop replay.
- `markApplied(eventId, receipt)`: append a separate immutable application receipt and return `{ durable: true }` only after that receipt is durable. Never mutate or erase the original intent.
- `recordRestoreReceipt(restoreId, eventId, receipt)`: append an immutable, idempotent receipt scoped to a particular restore attempt; it must not alter the primary database's application receipt.
- `recordRestoreWatermark(restoreId, metadata)`: durably record the fully reconciled journal position and verification evidence for a quarantined restore before promotion.
- `getHead()`: return a stable captured journal head position for one restore reconciliation pass.
- `writeBarrier(metadata)`: append a backup barrier marker with a unique backup ID.
- `verifyContinuity(from, to)`: verify sequence continuity and integrity for the restore interval.

The adapter must authenticate with a dedicated server-side identity, enforce least privilege, encrypt transport and stored data, reject event mutation, and expose health/lag metrics. Provider durability, consistency, retention/immutability and recovery guarantees must be independently reviewed before selection.

## Replay safety rules

- The current helper validates schema version, allowlisted type, bounded identifiers, canonical UTC timestamps, contiguous positions, page size, pagination flags, and duplicate event IDs within a replay. Replay requires the original request timestamp to be present and canonical; it must never invent a replacement timestamp for a malformed stored event.
- The deletion callback receives the journal position and must enforce tenant scope and idempotency. The helper cannot prove that an injected callback is safe.
- A missing/failed durable application receipt leaves replay incomplete. If the database deletion succeeded immediately before a crash, the callback must safely recognize the already-deleted target and permit the receipt to be written on retry.
- A journal sequence gap, malformed page, unsupported event, provider outage, or failed receipt must stop replay. Restore remains quarantined.

## Race-free backup barrier

A watermark must identify a point guaranteed to be represented by the database snapshot. Merely reading the latest journal sequence before starting a dump is unsafe: an event may be journaled but not yet committed in PostgreSQL.

The production backup process must coordinate a maintenance gate:

1. Block new destructive operations.
2. Wait for already acknowledged deletion events to be applied, or explicitly record outstanding events for replay.
3. Write a durable journal barrier and record its position in backup metadata.
4. Take the database snapshot while the gate prevents destructive operations crossing the boundary.
5. Store backup metadata durably before releasing the gate.
6. On restore, quarantine guest traffic, replay all post-barrier and explicitly pending events, verify the result, and only then permit traffic.

Validate this protocol against the selected provider and PostgreSQL backup semantics. If the boundary cannot be proven, use a conservative replay interval with tested idempotent handlers; never guess a watermark.

## Required failure and recovery tests

- Journal unavailable or non-durable acknowledgement: no deletion success and no destructive database work.
- Journal append succeeds, database transaction fails: event remains pending and retry applies it.
- Duplicate delivery: replay is idempotent and cannot affect another tenant.
- Cross-tenant identifier: handler refuses to delete another tenant's resource.
- Old backup restore: guest traffic stays blocked until post-watermark events are replayed and verified.
- Replay interrupted midway: restart resumes without skipping positions.
- Provider purge: only the named provider's imported copies are removed; source originals remain untouched.
- Journal tampering, sequence gaps, invalid signatures, or unavailable journal: restore verification fails closed.

## Release gates

Do not describe deletion as durable across backup restores until all of the following are evidenced:

- Independent provider, ownership, access policy, retention policy and recovery procedure are approved.
- Provider adapter durability, append/replay, idempotency, tenant isolation, outage and integrity tests pass.
- Destructive endpoints append before mutation and use reviewed tenant-scoped handlers.
- Backup barriers and restore quarantine are implemented.
- A real restore drill from a backup predating a test deletion proves replay occurs before guest traffic resumes.
- Journal monitoring and its own backup/recovery process are tested.
- An authorized adult/operator reviews privacy, legal and operational implications before real hotel or guest data is used.

**Current limitation:** this repository contains a tested adapter core and a separately tested tenant-scoped conversation-deletion helper (`conversation-deletion.js`), not a working independent deletion ledger. No provider is configured, the live HTTP deletion endpoint is not yet wired to the helper, and no restore command/quarantine gate invokes replay. The helper tests use a mock journal and prove ordering and tenant-scoped SQL behavior only; they do not prove provider durability. Do not claim automatic deletion recovery or production-grade deletion protection.

## Data minimization

Journal events must contain only the minimum metadata needed to repeat the deletion. Do not put guest message bodies, uploaded documents, access tokens, provider file contents, or other source content in journal events.


## Independent provider selection checklist

Do not select a provider based only on a low headline price or a marketing claim of "durability." Before an adult account owner approves a provider, record evidence for each item below:

| Area | Required evidence |
|---|---|
| Independence | Separate account/administrative boundary from the application database and its backups; document who controls each account. |
| Durability | Published durability model plus a tested acknowledgement that means the event is durably committed, not merely accepted into a process queue. |
| Ordering | Stable monotonic positions or an equivalent verifiable ordering mechanism, including behavior under concurrent writers. |
| Idempotency | Atomic uniqueness for event IDs/idempotency keys; retries return the original logical event rather than a second event. |
| Immutability | Original intents cannot be overwritten or silently deleted by the application's normal service identity. |
| Read consistency | Document when a newly acknowledged event becomes visible to replay and how pagination behaves during concurrent appends. |
| Access control | Dedicated service identity, least privilege, credential rotation, and a documented emergency access path. |
| Encryption | Transport encryption and encryption at rest, with key ownership and rotation documented. |
| Recovery | Provider outage, account lockout, accidental deletion, and provider-side recovery procedures tested. |
| Monitoring | Alerts for append failures, replay lag, sequence gaps, receipt failures, and approaching retention limits. |
| Cost and limits | Written estimate for event volume, reads, storage, retention, egress, and restore drills; confirm quotas and rate limits. |
| Privacy | Metadata-only schema reviewed for data minimization, retention, jurisdiction, and access logging. |

A provider passes only when the exact adapter semantics used by this repository are demonstrated by automated contract tests and a recovery exercise. A separate vendor name or separate bucket alone is not sufficient proof of independence or durability.

## Executable provider contract

`tests/deletion-journal-provider.contract.js` exports a reusable contract suite for a real adapter. An approved adapter can opt into it by setting `VEYRA_DELETION_JOURNAL_TEST_ADAPTER` to a module that exports `createIsolatedJournal({ namespace })`, returning `{ journal, cleanup }`. The isolated journal must implement `append`, `readAfter`, and `markApplied` with the semantics above. Restore-capable adapters must additionally implement `getHead`, `verifyContinuity`, `recordRestoreReceipt`, and `recordRestoreWatermark`. The suite checks durable acknowledgement, immediate read visibility, idempotent retries, rejection of conflicting idempotency keys, contiguous positions under concurrent appends, bounded multi-page reads, durable and idempotent application receipts, rejection of conflicting receipts, stable-head interval verification, rejection of missing journal positions, restore-specific receipt isolation, rejection of conflicting restore receipts, immutable final restore watermarks, and that receipts do not mutate original intents.

The suite is intentionally skipped when no adapter is configured. A skipped contract is not evidence of provider durability. The adapter's isolated test namespace must be disposable and must never point at production data. Contract execution requires an authorized adult/operator to approve the provider and its credentials; no provider or credentials are configured by this change.


## Backup barrier coordinator prototype

`backup-deletion-barrier.js` contains a dependency-injected coordinator for the required backup boundary. It acquires a maintenance gate, requires a confirmed zero-pending deletion reconciliation, writes a durable journal barrier, creates a database snapshot associated with that barrier position, and requires durable backup metadata before returning success. The gate is released in a `finally` block on success and failure.

The coordinator is intentionally not wired to Render, PostgreSQL backup commands, the live deletion endpoints, or a restore path. Its callbacks are contracts supplied by a future reviewed implementation; this helper cannot prove that every destructive route obeys the maintenance gate, that the journal is independent, or that the snapshot provider captures the claimed database state. A snapshot created before metadata persistence fails must be treated as unusable for restore. The tests exercise ordering and fail-closed behavior with mocks only; they are not a backup or restore drill.


## Restore quarantine coordinator prototype

`restore-quarantine.js` is a dependency-injected orchestration prototype. It captures a stable journal head, verifies continuity from the backup watermark, restores the snapshot into an explicitly guest-isolated quarantine, replays allowlisted deletion intents in contiguous sequence, records restore-specific durable receipts, verifies the quarantined database, durably records the final restore watermark, and requires an explicit authorized operator before promotion. The maintenance gate remains held through promotion and is released in a `finally` block.

The restore receipts are deliberately separate from ordinary live-database application receipts: replaying a deletion into a restored quarantine must not falsely mark the primary database's deletion as reconciled. The final restore watermark must also be durably recorded before promotion; per-event receipts alone do not prove that the entire interval has been reconciled. The coordinator requires a provider adapter with `getHead`, `verifyContinuity`, `readAfter`, and durable restore-receipt support. It is not connected to a real provider, Render snapshots, the application restore path, or guest-traffic routing. Its tests use mocks and prove only the coordinator's ordering and fail-closed behavior; they do not establish provider durability, full-system quarantine, or production recovery safety.
