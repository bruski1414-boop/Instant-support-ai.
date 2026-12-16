# Scheduled conversation retention

Veyra's main-architecture retention runner is described as a Render Cron Job in `render.yaml`. It is scheduled daily at 18:17 UTC (01:17 Thailand time). Render cron schedules use UTC.

**Deployment status:** the Blueprint entry is configuration only. No Cron Job has been created, no restricted login has been provisioned, and no `RETENTION_DATABASE_URL` secret has been configured. The Render Cron Job uses the paid Starter plan; the account owner must approve the recurring cost before the Blueprint is deployed or synced.

## What gets deleted

The scheduled function applies each hotel's `organization_settings.conversation_retention_days` value independently.

- A value of `0` disables scheduled deletion for that hotel.
- Only conversations with status `resolved` are eligible.
- The age test uses `last_message_at`, matching the existing manual cleanup endpoint.
- A conversation is retained while any escalation for it has a status other than `resolved`.
- Deleting a conversation relies on the existing foreign-key cascade to delete its messages.
- Knowledge documents, booking records, payment events, hotel integration settings, and other tenant data are not touched.

The function writes a content-free `audit_logs` entry for each hotel where rows were deleted. The target records only the deleted row count; guest messages and contact details are never copied into the audit record or runner logs.

## Database migration and roles

The application schema must exist before applying the migration. The normal Veyra server startup creates the base tables, including `organization_settings`, `conversations`, `escalations`, and `audit_logs`.

1. Have a database administrator with `CREATEROLE` apply `migrations/001_scheduled_conversation_retention.sql`. A PostgreSQL superuser can perform the ownership transfer directly. A non-superuser migration role must also be able to `SET ROLE veyra_retention_owner` for the `ALTER FUNCTION ... OWNER TO` step. Because the migration creates the role if it is absent but does not grant membership to the operator, pre-create the owner role and grant it to the migration role before applying the migration; revoke that temporary membership after the migration succeeds. The migration itself normalizes the role's security attributes.
2. The migration creates or normalizes:
   - `veyra_retention_owner`: NOLOGIN, NOSUPERUSER, NOBYPASSRLS, and NOINHERIT. It receives only column-level reads of retention settings, conversation metadata and escalation metadata; DELETE on conversations; and INSERT on the content-free audit columns.
   - `veyra_retention_runner`: NOLOGIN, NOSUPERUSER, NOBYPASSRLS, and NOINHERIT. It receives EXECUTE on the single fixed maintenance function and no direct table privileges.
3. The database administrator creates a separate login for the Cron Job and grants it membership in `veyra_retention_runner` plus CONNECT on the Veyra database.
4. Set Render's `RETENTION_DATABASE_URL` to that dedicated login and `DATABASE_SSL=true`. Store the connection string only in Render's secret environment settings.

Example commands for a non-superuser migration operator (substitute the actual database-admin role; revoke the temporary owner-role membership after the migration succeeds):

```sql
CREATE ROLE veyra_retention_owner NOLOGIN;
GRANT veyra_retention_owner TO your_migration_admin_role;
-- Apply migrations/001_scheduled_conversation_retention.sql.
REVOKE veyra_retention_owner FROM your_migration_admin_role;
```

Example commands for the dedicated Cron Job login (set the password through a secure secret-management workflow; never commit it):

```sql
CREATE ROLE veyra_retention_cron LOGIN;
GRANT veyra_retention_runner TO veyra_retention_cron;
GRANT CONNECT ON DATABASE your_veyra_database TO veyra_retention_cron;
```

Do not reuse the web application's `DATABASE_URL`, grant the Cron Job login direct table privileges, or make it a member of `veyra_retention_owner`.

The main `organization_id` schema currently enforces tenant scoping in application queries; this migration does not claim to add row-level security. Cross-tenant maintenance is confined to the fixed SECURITY DEFINER function. The runner login cannot query or mutate tenant tables directly. The function owner has no BYPASSRLS attribute; if row-level security is added to these tables later, the migration and function policies must be reviewed before enabling the scheduled job.

## Runner safeguards

- A transaction-scoped advisory lock prevents overlapping cleanup runs.
- The runner uses one database connection, a 10-second connection timeout, 10-second lock timeout, 120-second statement timeout, 130-second query timeout, and PostgreSQL application name `veyra-retention-cleanup`.
- The runner logs only the number of tenants processed and conversations deleted. It never prints the connection string, guest content, or SQL error details.
- Any database failure causes the function call to fail; it does not report partial success.
- The migration is a one-time database-owner operation. Record that it has been applied; do not rerun it as a routine deploy step. If a later change to the maintenance function is needed, ship a new reviewed migration.

## Verification

CI runs `npm run test:retention-integration` against disposable PostgreSQL after the main application schema is bootstrapped. It applies the migration once, then verifies:

- different retention periods for different hotels;
- retention disabled when the configured value is zero;
- only resolved conversations older than the configured period are deleted;
- conversations with unresolved escalations and open conversations are retained;
- message rows cascade-delete with eligible conversations;
- content-free audit counts are recorded;
- the runner cannot directly read or delete tenant tables;
- the function owner cannot read guest message bodies, guest session tokens, or guest booking names/phone numbers and cannot create schema objects;
- the owner and runner roles have no SUPERUSER or BYPASSRLS attributes.

The unit tests also verify the runner's restricted connection settings, timeouts, SSL behavior, safe logging, and connection cleanup.

CI verification does not provision a Render Cron Job, create a live database login, or run against real hotel data.
