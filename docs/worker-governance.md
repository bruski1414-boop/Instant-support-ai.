# Governed AI worker policy foundation

This module is a deterministic policy-evaluation primitive. It does not execute tools,
make network requests, or grant a worker independent access to customer systems.

## Worker definition

A worker definition contains:
- a stable lowercase ID and human-readable purpose;
- explicit allowed human roles;
- an explicit action allowlist; and
- an optional subset of actions that require independent approval.

Definitions and their lists are frozen after validation. Unknown roles, malformed action
names, duplicates and approval actions outside the allowlist are rejected.

## Evaluation order

`evaluateWorkerAction` denies by default and checks:
1. an authenticated actor with user, organisation and recognised role;
2. an exact match between the requested organisation and the actor's organisation;
3. the actor's role against the worker's role allowlist;
4. the requested action against the worker's action allowlist; and
5. an independent, tenant-matched approval for actions marked sensitive, issued by an owner/admin and no older than the worker's configured approval window (15 minutes by default).

The approval check is a shape and consistency check, not proof of identity or a durable
approval record. A production caller must load the worker definition from trusted server
configuration and verify the approval against an authenticated, persisted approval record.
Never accept a worker definition, actor, tenant ID or approval object directly from an
untrusted client as authority.

## Integration requirements before execution

Before connecting this primitive to real AI workers:
- call it only after the normal authentication and resource-level authorization layers;
- load actor context from the verified server session, never request body fields;
- bind each worker to tenant-scoped tools and credentials;
- persist approval requests and decisions with approver identity, scope, expiry and audit event;
- use idempotency keys and explicit timeouts for side-effecting tools;
- validate tool inputs and outputs, and make retries safe;
- audit both denied and permitted decisions without recording secrets or guest message contents;
- keep a human handoff path and enforce a deny-by-default policy when dependencies fail.

This foundation is not a job queue, agent runtime, approval service, or production security
certification. No external action is performed by this module.
