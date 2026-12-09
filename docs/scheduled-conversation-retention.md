# Scheduled conversation retention

Veyra's retention runner is a Render Cron Job configured in `render.yaml`.
It runs daily at 18:17 UTC (01:17 Thailand time), exits after one database
function call, and reports only tenant and deletion totals. Render cron
schedules are UTC. The cron service uses a Starter plan; confirm current
pricing and obtain the account owner's approval before enabling paid hosting.

## Database setup

1. Apply migrations 001–012 using the database migration/owner account.
2. Migration 012 creates:
   - `veyra_retention_owner`: NOLOGIN function owner, without SUPERUSER or
     BYPASSRLS. It has narrowly scoped grants and dedicated RLS policies for
     organization retention settings, the membership identifiers required
     by the existing organization RLS policy, conversation metadata
     (`tenant_id`, `started_at`) for retention filtering/deletion, and
     content-free audit inserts. Conversation access is limited to those two
     metadata columns; membership access is limited to tenant/user
     identifiers; the runner login itself has no direct membership access.
   - `veyra_retention_runner`: NOLOGIN role granted EXECUTE on the one
     maintenance function. It has no direct table privileges.
3. Create a separate login for the cron service using your database
   administrator's secure role-provisioning process. Grant it membership in
   `veyra_retention_runner` and CONNECT on the Veyra database. Do not reuse
   the web application's runtime credentials.
4. Set Render's `RETENTION_DATABASE_URL` to a connection string for that
   dedicated login and set `DATABASE_SSL=true`. Store credentials only in
   Render's secret environment settings; never commit them to Git or paste
   them into chat.

Example SQL for the database administrator (choose a unique login name and
set its password through a secure secret-management workflow):

```sql
CREATE ROLE veyra_retention_cron LOGIN;
GRANT veyra_retention_runner TO veyra_retention_cron;
GRANT CONNECT ON DATABASE your_veyra_database TO veyra_retention_cron;
```

The login inherits only the runner role's function EXECUTE permission. Do not
grant it table access, membership in the function-owner role, or elevated
database attributes.

## Behaviour and safeguards

- The function uses a transaction-scoped advisory lock; overlapping invocations
  fail rather than run concurrently.
- The cron connection has a 10-second connection timeout, 10-second lock
  timeout, 120-second PostgreSQL statement timeout, and 130-second client query
  timeout so a stuck maintenance run cannot occupy the scheduled worker
  indefinitely. Its PostgreSQL application name is `veyra-retention-cleanup`.
- Each hotel's own `conversation_retention_days` value is applied separately.
- Expired conversation rows are deleted; message rows are removed by the
  existing foreign-key cascade.
- A content-free audit event records the deletion count for each hotel with
  deletions. Guest message text is never selected or copied into the audit log.
- Any SQL failure rolls back the invocation rather than reporting partial
  success.
- The runner does not touch bookings, payment sessions, knowledge documents,
  or tenant integration secrets.

## Verification and deployment status

CI applies migration 012 and runs `scripts/test-retention-runner.sql` against
disposable PostgreSQL. It checks per-tenant retention periods, cascade deletion,
audit summaries, and that the runner cannot directly read conversations or
booking records. It also checks that the function owner has no BYPASSRLS.

The Blueprint only describes the scheduled service. It does not mean the
service has been created or deployed. A database administrator must provision
the restricted login and set the secret before the cron can run successfully.
