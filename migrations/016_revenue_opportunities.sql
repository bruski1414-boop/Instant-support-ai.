-- Revenue Intelligence: auditable, tenant-scoped recovery opportunities.
-- Estimates remain separate from finance/PMS-verified revenue.
BEGIN;

CREATE TABLE revenue_opportunities (
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 160),
  evidence text NOT NULL CHECK (length(trim(evidence)) BETWEEN 1 AND 1000),
  owner_user_id uuid NOT NULL,
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'identified'
    CHECK (status IN ('identified','approved','in_progress','awaiting_verification','verified','rejected')),
  estimated_impact_minor bigint NOT NULL DEFAULT 0 CONSTRAINT revenue_opportunities_estimated_impact_safe_integer CHECK (estimated_impact_minor BETWEEN 0 AND 9007199254740991),
  verified_revenue_minor bigint CONSTRAINT revenue_opportunities_verified_revenue_safe_integer CHECK (verified_revenue_minor IS NULL OR verified_revenue_minor BETWEEN 0 AND 9007199254740991),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  verification_source text CHECK (verification_source IS NULL OR length(trim(verification_source)) BETWEEN 5 AND 300),
  verified_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,owner_user_id) REFERENCES memberships(tenant_id,user_id),
  FOREIGN KEY (tenant_id,created_by_user_id) REFERENCES memberships(tenant_id,user_id),
  CHECK (
    (status = 'verified'
      AND verified_revenue_minor IS NOT NULL
      AND verification_source IS NOT NULL
      AND verified_at IS NOT NULL)
    OR
    (status <> 'verified'
      AND verified_revenue_minor IS NULL
      AND verification_source IS NULL
      AND verified_at IS NULL)
  )
);

CREATE INDEX revenue_opportunities_queue_idx
  ON revenue_opportunities (tenant_id,status,due_date,updated_at DESC);
CREATE INDEX revenue_opportunities_owner_idx
  ON revenue_opportunities (tenant_id,owner_user_id,status,due_date);

CREATE TABLE revenue_opportunity_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL,
  actor_user_id uuid,
  event_type text NOT NULL CHECK (event_type IN ('created','approved','started','submitted_for_verification','verified','rejected','returned_for_rework','note_added')),
  previous_status text,
  new_status text,
  note text CHECK (note IS NULL OR length(note) <= 1000),
  verified_revenue_minor bigint CHECK (verified_revenue_minor IS NULL OR verified_revenue_minor >= 0),
  verification_source text CHECK (verification_source IS NULL OR length(trim(verification_source)) BETWEEN 5 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,opportunity_id) REFERENCES revenue_opportunities(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,actor_user_id) REFERENCES memberships(tenant_id,user_id)
);
CREATE INDEX revenue_opportunity_events_history_idx
  ON revenue_opportunity_events(tenant_id,opportunity_id,created_at,id);

ALTER TABLE revenue_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE revenue_opportunities FORCE ROW LEVEL SECURITY;
CREATE POLICY revenue_opportunities_tenant_isolation
  ON revenue_opportunities
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE revenue_opportunity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE revenue_opportunity_events FORCE ROW LEVEL SECURITY;
CREATE POLICY revenue_opportunity_events_tenant_isolation
  ON revenue_opportunity_events
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY revenue_opportunity_events_no_update
  ON revenue_opportunity_events AS RESTRICTIVE FOR UPDATE USING (false);
CREATE POLICY revenue_opportunity_events_no_delete
  ON revenue_opportunity_events AS RESTRICTIVE FOR DELETE USING (false);
REVOKE UPDATE, DELETE ON revenue_opportunity_events FROM PUBLIC;

-- Database-level state machine guard: callers cannot skip approval or verification.
CREATE FUNCTION enforce_revenue_opportunity_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  allowed boolean := false;
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'Revenue opportunity identity is immutable';
  END IF;
  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION 'Revenue opportunity updates must use an approved state transition';
  END IF;
  allowed :=
    (OLD.status = 'identified' AND NEW.status IN ('approved','rejected'))
    OR (OLD.status = 'approved' AND NEW.status IN ('in_progress','rejected'))
    OR (OLD.status = 'in_progress' AND NEW.status IN ('awaiting_verification','rejected'))
    OR (OLD.status = 'awaiting_verification' AND NEW.status IN ('verified','in_progress','rejected'));
  IF NOT allowed THEN
    RAISE EXCEPTION 'Invalid revenue opportunity transition: % -> %', OLD.status, NEW.status;
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'Revenue opportunity version must increase by one';
  END IF;
  IF NEW.status = 'verified' AND (
    NEW.verified_revenue_minor IS NULL OR
    NEW.verification_source IS NULL OR
    NEW.verified_at IS NULL OR
    NEW.currency <> OLD.currency
  ) THEN
    RAISE EXCEPTION 'Verified revenue requires amount, matching currency, source and timestamp';
  END IF;
  IF NEW.status <> 'verified' AND (
    NEW.verified_revenue_minor IS NOT NULL OR
    NEW.verification_source IS NOT NULL OR
    NEW.verified_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Verification fields are permitted only for verified opportunities';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER revenue_opportunity_transition_guard
BEFORE UPDATE ON revenue_opportunities
FOR EACH ROW EXECUTE FUNCTION enforce_revenue_opportunity_transition();

COMMIT;
