-- Restricted cross-tenant conversation retention maintenance.
-- The function owner is NOLOGIN, has no BYPASSRLS attribute, and receives
-- explicit RLS policies plus table privileges only for this fixed operation.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'veyra_retention_owner') THEN
    CREATE ROLE veyra_retention_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'veyra_retention_runner') THEN
    CREATE ROLE veyra_retention_runner NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO veyra_retention_owner;
GRANT SELECT (id, conversation_retention_days) ON organizations TO veyra_retention_owner;
-- The organizations member-read RLS policy consults memberships; expose only
-- tenant/user identifiers to the definer role for that policy evaluation.
GRANT SELECT (tenant_id, user_id) ON memberships TO veyra_retention_owner;
GRANT DELETE ON conversations TO veyra_retention_owner;
GRANT SELECT (tenant_id, started_at) ON conversations TO veyra_retention_owner;
GRANT INSERT (tenant_id, action, resource_type, metadata) ON audit_events TO veyra_retention_owner;

-- FORCE ROW LEVEL SECURITY remains enabled. These narrowly scoped policies
-- allow only the definer role to read tenant IDs/policies, delete conversations,
-- and write content-free audit summaries. The role cannot SELECT guest content.
CREATE POLICY organizations_retention_owner_read ON organizations
  FOR SELECT TO veyra_retention_owner
  USING (current_user = 'veyra_retention_owner');

CREATE POLICY memberships_retention_owner_read ON memberships
  FOR SELECT TO veyra_retention_owner
  USING (current_user = 'veyra_retention_owner');

-- DELETE also needs a matching SELECT policy to identify candidate rows;
-- column-level grants restrict this read to tenant_id and started_at only.
CREATE POLICY conversations_retention_owner_read ON conversations
  FOR SELECT TO veyra_retention_owner
  USING (current_user = 'veyra_retention_owner');

CREATE POLICY conversations_retention_owner_delete ON conversations
  FOR DELETE TO veyra_retention_owner
  USING (current_user = 'veyra_retention_owner');

CREATE POLICY audit_events_retention_owner_insert ON audit_events
  FOR INSERT TO veyra_retention_owner
  WITH CHECK (current_user = 'veyra_retention_owner');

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
  -- Serialize all invocations, including manual retries from another service.
  IF NOT pg_try_advisory_xact_lock(724193821, 1) THEN
    RAISE EXCEPTION 'conversation retention cleanup is already running'
      USING ERRCODE = '55P03';
  END IF;

  FOR tenant_record IN
    SELECT id, conversation_retention_days
    FROM public.organizations
    ORDER BY id
  LOOP
    DELETE FROM public.conversations
    WHERE tenant_id = tenant_record.id
      AND started_at < now() - make_interval(days => tenant_record.conversation_retention_days);

    GET DIAGNOSTICS tenant_deleted = ROW_COUNT;
    total_tenants := total_tenants + 1;
    total_deleted := total_deleted + tenant_deleted;

    IF tenant_deleted > 0 THEN
      INSERT INTO public.audit_events (tenant_id, action, resource_type, metadata)
      VALUES (
        tenant_record.id,
        'conversations.retention_purged',
        'conversation',
        jsonb_build_object('deleted_count', tenant_deleted, 'source', 'scheduled_retention')
      );
    END IF;
  END LOOP;

  RETURN QUERY SELECT total_tenants, total_deleted;
END;
$$;

ALTER FUNCTION public.run_conversation_retention_cleanup() OWNER TO veyra_retention_owner;
REVOKE ALL ON FUNCTION public.run_conversation_retention_cleanup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_conversation_retention_cleanup() TO veyra_retention_runner;

COMMIT;
