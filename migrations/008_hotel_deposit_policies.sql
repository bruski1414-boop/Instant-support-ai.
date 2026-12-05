-- Hotel-specific deposit policy. Disabled by default until an authorized hotel configures it.
-- One current policy per tenant; updates are versioned and audited by the application.
BEGIN;

CREATE TABLE hotel_deposit_policies (
  tenant_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  deposit_type text NOT NULL CHECK (deposit_type IN ('percentage','fixed')),
  percentage numeric(5,2),
  fixed_amount numeric(12,2),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  min_deposit_amount numeric(12,2) NOT NULL DEFAULT 0.01 CHECK (min_deposit_amount > 0),
  max_deposit_amount numeric(12,2) CHECK (max_deposit_amount IS NULL OR max_deposit_amount > 0),
  enabled boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  effective_from timestamptz NOT NULL DEFAULT now(),
  created_by_user_id uuid REFERENCES users(id),
  updated_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (deposit_type = 'percentage' AND percentage IS NOT NULL AND percentage > 0 AND percentage <= 100 AND fixed_amount IS NULL)
    OR
    (deposit_type = 'fixed' AND fixed_amount IS NOT NULL AND fixed_amount > 0 AND percentage IS NULL)
  ),
  CHECK (max_deposit_amount IS NULL OR max_deposit_amount >= min_deposit_amount)
);

ALTER TABLE hotel_deposit_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE hotel_deposit_policies FORCE ROW LEVEL SECURITY;

CREATE POLICY hotel_deposit_policy_tenant_read ON hotel_deposit_policies
  FOR SELECT USING (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = hotel_deposit_policies.tenant_id
        AND m.user_id = app_current_user_id()
    )
  );

CREATE POLICY hotel_deposit_policy_owner_insert ON hotel_deposit_policies
  FOR INSERT WITH CHECK (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = hotel_deposit_policies.tenant_id
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner','admin')
    )
  );

CREATE POLICY hotel_deposit_policy_owner_update ON hotel_deposit_policies
  FOR UPDATE USING (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = hotel_deposit_policies.tenant_id
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner','admin')
    )
  ) WITH CHECK (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = hotel_deposit_policies.tenant_id
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner','admin')
    )
  );

-- Policies are disabled/versioned rather than deleted, preserving operational history.
REVOKE DELETE ON hotel_deposit_policies FROM PUBLIC;

COMMIT;
