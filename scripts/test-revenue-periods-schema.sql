\set ON_ERROR_STOP on
DO $$
DECLARE
  enabled boolean;
  forced boolean;
BEGIN
  SELECT relrowsecurity,relforcerowsecurity INTO enabled,forced
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname='revenue_periods';
  IF NOT COALESCE(enabled,false) OR NOT COALESCE(forced,false) THEN
    RAISE EXCEPTION 'Monthly revenue table must have forced row-level security';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public'
      AND tablename='revenue_periods' AND policyname='revenue_periods_tenant_isolation'
  ) THEN
    RAISE EXCEPTION 'Monthly revenue tenant isolation policy is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='public.revenue_periods'::regclass
      AND conname='revenue_periods_pkey'
  ) THEN
    RAISE EXCEPTION 'Monthly revenue period must be unique per tenant';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='revenue_periods' AND policyname='revenue_periods_manager_insert') OR
     NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='revenue_periods' AND policyname='revenue_periods_manager_update') OR
     NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='revenue_periods' AND policyname='revenue_periods_no_delete') THEN
    RAISE EXCEPTION 'Monthly revenue manager-write or no-delete policies are missing';
  END IF;
  RAISE NOTICE 'Monthly Revenue Intelligence schema verified: forced tenant RLS, tenant policy, manager-only writes and no-delete policy.';
END $$;
