-- Tenant-specific, versioned authorization for guest-data processing.
-- Approval is separate from retention settings and from guest-facing consent.
BEGIN;

CREATE TABLE tenant_privacy_approvals (
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  processing_scope text NOT NULL CHECK (
    processing_scope IN ('guest_conversation_processing', 'booking_data_processing')
  ),
  policy_version text NOT NULL CHECK (length(trim(policy_version)) BETWEEN 1 AND 80),
  policy_sha256 text NOT NULL CHECK (policy_sha256 ~ '^[0-9a-f]{64}$'),
  approved_by uuid NOT NULL REFERENCES users(id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revocation_reason_code text CHECK (
    revocation_reason_code IS NULL OR
    revocation_reason_code IN ('hotel_request', 'policy_changed', 'security_concern', 'administrative')
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (expires_at IS NULL OR expires_at > approved_at),
  CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL AND revocation_reason_code IS NULL)
    OR
    (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revocation_reason_code IS NOT NULL
      AND revoked_at >= approved_at)
  ),
  FOREIGN KEY (tenant_id, approved_by)
    REFERENCES memberships(tenant_id, user_id),
  FOREIGN KEY (tenant_id, revoked_by)
    REFERENCES memberships(tenant_id, user_id)
);

CREATE INDEX tenant_privacy_approvals_current_lookup_idx
  ON tenant_privacy_approvals (tenant_id, processing_scope, approved_at DESC);

ALTER TABLE tenant_privacy_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_privacy_approvals FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_privacy_approvals_member_read
  ON tenant_privacy_approvals
  FOR SELECT
  USING (tenant_id = app_current_tenant_id());

CREATE POLICY tenant_privacy_approvals_owner_admin_insert
  ON tenant_privacy_approvals
  FOR INSERT
  WITH CHECK (
    tenant_id = app_current_tenant_id()
    AND approved_by = app_current_user_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = tenant_privacy_approvals.tenant_id
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner', 'admin')
    )
  );

CREATE POLICY tenant_privacy_approvals_owner_admin_revoke
  ON tenant_privacy_approvals
  FOR UPDATE
  USING (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = tenant_privacy_approvals.tenant_id
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    tenant_id = app_current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.tenant_id = tenant_privacy_approvals.tenant_id
        AND m.user_id = app_current_user_id()
        AND m.role IN ('owner', 'admin')
    )
  );

CREATE FUNCTION prevent_privacy_approval_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy approval history cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.revoked_at IS NOT NULL
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.processing_scope IS DISTINCT FROM OLD.processing_scope
     OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
     OR NEW.policy_sha256 IS DISTINCT FROM OLD.policy_sha256
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR OLD.revoked_at IS NOT NULL
     OR NEW.revoked_at IS NULL
     OR NEW.revoked_by IS DISTINCT FROM app_current_user_id()
     OR NEW.revocation_reason_code IS NULL THEN
    RAISE EXCEPTION 'privacy approval is immutable; only one-way revocation is permitted'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_privacy_approvals_immutable
  BEFORE UPDATE OR DELETE ON tenant_privacy_approvals
  FOR EACH ROW EXECUTE FUNCTION prevent_privacy_approval_mutation();

CREATE FUNCTION audit_tenant_privacy_approval()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO audit_events (tenant_id, actor_user_id, action, resource_type, resource_id, metadata)
    VALUES (
      NEW.tenant_id, NEW.approved_by, 'privacy.approval_granted',
      'tenant_privacy_approval', NEW.id,
      jsonb_build_object('scope', NEW.processing_scope, 'policy_version', NEW.policy_version,
        'policy_sha256', NEW.policy_sha256)
    );
    RETURN NEW;
  END IF;

  INSERT INTO audit_events (tenant_id, actor_user_id, action, resource_type, resource_id, metadata)
  VALUES (
    NEW.tenant_id, NEW.revoked_by, 'privacy.approval_revoked',
    'tenant_privacy_approval', NEW.id,
    jsonb_build_object('scope', NEW.processing_scope, 'reason_code', NEW.revocation_reason_code)
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_privacy_approvals_audit
  AFTER INSERT OR UPDATE ON tenant_privacy_approvals
  FOR EACH ROW EXECUTE FUNCTION audit_tenant_privacy_approval();

COMMENT ON TABLE tenant_privacy_approvals IS
  'Tenant-scoped, versioned hotel authorization. Does not replace guest notice/consent or legal review.';

COMMIT;
