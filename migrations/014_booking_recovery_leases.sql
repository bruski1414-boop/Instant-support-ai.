-- Atomic, tenant-scoped reservation recovery work leases.
-- A lease coordinates workers only; it does not call a PMS or mutate booking state.
BEGIN;

CREATE TABLE booking_recovery_leases (
  tenant_id uuid NOT NULL,
  booking_operation_id uuid NOT NULL,
  owner_token_hash bytea NOT NULL CHECK (octet_length(owner_token_hash) = 32),
  lease_expires_at timestamptz NOT NULL,
  claim_count integer NOT NULL DEFAULT 1 CHECK (claim_count > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, booking_operation_id),
  FOREIGN KEY (tenant_id, booking_operation_id)
    REFERENCES booking_operations(tenant_id, id) ON DELETE CASCADE,
  CHECK (lease_expires_at > created_at)
);

CREATE INDEX booking_recovery_leases_expiry_idx
  ON booking_recovery_leases(lease_expires_at);

ALTER TABLE booking_recovery_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_recovery_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_recovery_leases_tenant_isolation
  ON booking_recovery_leases
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

COMMENT ON TABLE booking_recovery_leases IS
  'One atomic worker lease per tenant booking operation; stores only a SHA-256 owner-token hash.';

COMMIT;
