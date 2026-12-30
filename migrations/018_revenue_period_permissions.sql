-- Enforce manager-only writes to monthly revenue benchmarks at the database boundary.
BEGIN;
CREATE POLICY revenue_periods_manager_insert
  ON revenue_periods AS RESTRICTIVE FOR INSERT
  WITH CHECK (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = app_current_tenant_id()
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner','admin')
    )
  );
CREATE POLICY revenue_periods_manager_update
  ON revenue_periods AS RESTRICTIVE FOR UPDATE
  USING (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = app_current_tenant_id()
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner','admin')
    )
  )
  WITH CHECK (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = app_current_tenant_id()
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner','admin')
    )
  );
CREATE POLICY revenue_periods_no_delete
  ON revenue_periods AS RESTRICTIVE FOR DELETE USING (false);
REVOKE DELETE ON revenue_periods FROM PUBLIC;
COMMIT;
