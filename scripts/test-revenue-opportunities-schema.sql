\set ON_ERROR_STOP on
DO $$
DECLARE
  table_name text;
  rls_enabled boolean;
  rls_forced boolean;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['revenue_opportunities','revenue_opportunity_events'] LOOP
    SELECT c.relrowsecurity, c.relforcerowsecurity
      INTO rls_enabled, rls_forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = table_name;
    IF NOT COALESCE(rls_enabled,false) OR NOT COALESCE(rls_forced,false) THEN
      RAISE EXCEPTION 'RLS is not enabled and forced for %', table_name;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = table_name
        AND policyname = CASE WHEN table_name = 'revenue_opportunities'
          THEN 'revenue_opportunities_tenant_isolation'
          ELSE 'revenue_opportunity_events_tenant_isolation' END
    ) THEN
      RAISE EXCEPTION 'Tenant isolation policy missing for %', table_name;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'revenue_opportunity_transition_guard'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Revenue opportunity state transition guard is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'revenue_opportunity_events'
      AND policyname = 'revenue_opportunity_events_no_update'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'revenue_opportunity_events'
      AND policyname = 'revenue_opportunity_events_no_delete'
  ) THEN
    RAISE EXCEPTION 'Append-only event policies are missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.revenue_opportunities'::regclass
      AND conname = 'revenue_opportunities_estimated_impact_safe_integer'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.revenue_opportunities'::regclass
      AND conname = 'revenue_opportunities_verified_revenue_safe_integer'
  ) THEN
    RAISE EXCEPTION 'Revenue amounts must be bounded to exact integer minor units';
  END IF;

  RAISE NOTICE 'Revenue opportunity schema verified: forced tenant RLS, tenant policies, transition guard and append-only event policies.';
END $$;
