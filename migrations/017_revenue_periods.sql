-- Monthly Revenue Intelligence benchmark snapshots.
-- Actuals must be reconciled to a named finance/PMS source; targets remain hotel estimates.
BEGIN;
CREATE TABLE revenue_periods (
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  period char(7) NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  actual_revenue_minor bigint NOT NULL CHECK (actual_revenue_minor BETWEEN 0 AND 9007199254740991),
  achievable_revenue_minor bigint NOT NULL CHECK (achievable_revenue_minor BETWEEN 1 AND 9007199254740991),
  actual_source text NOT NULL CHECK (length(trim(actual_source)) BETWEEN 5 AND 300),
  estimate_basis text NOT NULL CHECK (length(trim(estimate_basis)) BETWEEN 5 AND 500),
  updated_by_user_id uuid NOT NULL,
  source_checked_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,period),
  FOREIGN KEY (tenant_id,updated_by_user_id) REFERENCES memberships(tenant_id,user_id)
);
CREATE INDEX revenue_periods_latest_idx ON revenue_periods(tenant_id,period DESC);
ALTER TABLE revenue_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE revenue_periods FORCE ROW LEVEL SECURITY;
CREATE POLICY revenue_periods_tenant_isolation ON revenue_periods
  USING (tenant_id=app_current_tenant_id())
  WITH CHECK (tenant_id=app_current_tenant_id());
COMMIT;
