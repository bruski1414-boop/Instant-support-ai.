-- Least-privilege scheduled conversation retention for the organization_id schema.
-- Apply once with the database owner after the Veyra application schema exists.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='veyra_retention_owner') THEN
    CREATE ROLE veyra_retention_owner;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='veyra_retention_runner') THEN
    CREATE ROLE veyra_retention_runner;
  END IF;
END $$;

ALTER ROLE veyra_retention_owner
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
ALTER ROLE veyra_retention_runner
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

GRANT USAGE ON SCHEMA public TO veyra_retention_owner, veyra_retention_runner;

REVOKE ALL ON public.organization_settings, public.conversations,
  public.escalations, public.audit_logs FROM veyra_retention_owner, veyra_retention_runner;

-- The definer may read only retention settings and the conversation/escalation
-- metadata required to enforce the same conditions as the manual cleanup API.
GRANT SELECT (organization_id, conversation_retention_days)
  ON public.organization_settings TO veyra_retention_owner;
GRANT SELECT (id, organization_id, status, last_message_at)
  ON public.conversations TO veyra_retention_owner;
GRANT DELETE ON public.conversations TO veyra_retention_owner;
GRANT SELECT (organization_id, conversation_id, status)
  ON public.escalations TO veyra_retention_owner;
GRANT INSERT (organization_id, action, target_type, target_id)
  ON public.audit_logs TO veyra_retention_owner;

CREATE OR REPLACE FUNCTION public.run_conversation_retention_cleanup()
RETURNS TABLE (processed_tenants integer, deleted_conversations bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  tenant_record record;
  tenant_deleted bigint;
  total_tenants integer := 0;
  total_deleted bigint := 0;
BEGIN
  -- Prevent overlapping cron invocations and manual retries.
  IF NOT pg_try_advisory_xact_lock(724193821, 1) THEN
    RAISE EXCEPTION 'conversation retention cleanup is already running'
      USING ERRCODE = '55P03';
  END IF;

  FOR tenant_record IN
    SELECT organization_id, conversation_retention_days
      FROM public.organization_settings
     WHERE conversation_retention_days > 0
     ORDER BY organization_id
  LOOP
    DELETE FROM public.conversations c
     WHERE c.organization_id = tenant_record.organization_id
       AND c.status = 'resolved'
       AND c.last_message_at < now() - make_interval(days => tenant_record.conversation_retention_days)
       AND NOT EXISTS (
         SELECT 1
           FROM public.escalations e
          WHERE e.organization_id = c.organization_id
            AND e.conversation_id = c.id
            AND e.status <> 'resolved'
       );

    GET DIAGNOSTICS tenant_deleted = ROW_COUNT;
    total_tenants := total_tenants + 1;
    total_deleted := total_deleted + tenant_deleted;

    IF tenant_deleted > 0 THEN
      INSERT INTO public.audit_logs
        (organization_id, action, target_type, target_id)
      VALUES
        (tenant_record.organization_id, 'retention.cleanup_executed',
         'conversation_batch', tenant_deleted::text);
    END IF;
  END LOOP;

  RETURN QUERY SELECT total_tenants, total_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.run_conversation_retention_cleanup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_conversation_retention_cleanup() TO veyra_retention_runner;
GRANT CREATE ON SCHEMA public TO veyra_retention_owner;
ALTER FUNCTION public.run_conversation_retention_cleanup() OWNER TO veyra_retention_owner;
REVOKE CREATE ON SCHEMA public FROM veyra_retention_owner;

COMMIT;
