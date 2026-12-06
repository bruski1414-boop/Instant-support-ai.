-- Tenant-scoped hosted checkout session ledger.
-- This stores provider references and immutable payment expectations, never card data.
-- No live payment provider or webhook handler is enabled by this migration.
BEGIN;

CREATE TABLE booking_payment_sessions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  booking_operation_id uuid NOT NULL,
  provider_system text NOT NULL
    CHECK (
      provider_system = lower(trim(provider_system))
      AND length(provider_system) BETWEEN 1 AND 80
      AND provider_system <> 'legacy_unscoped'
    ),
  provider_session_ref text NOT NULL
    CHECK (provider_session_ref = trim(provider_session_ref)
      AND length(provider_session_ref) BETWEEN 1 AND 200),
  provider_payment_ref text
    CHECK (provider_payment_ref IS NULL OR
      (provider_payment_ref = trim(provider_payment_ref)
       AND length(provider_payment_ref) BETWEEN 1 AND 200)),
  idempotency_key text NOT NULL
    CHECK (idempotency_key = trim(idempotency_key)
      AND length(idempotency_key) BETWEEN 16 AND 128),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','pending','succeeded','failed','expired','refunded')),
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, booking_operation_id)
    REFERENCES booking_operations(tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, provider_system, provider_session_ref),
  CHECK (expires_at > created_at),
  CHECK (paid_at IS NULL OR paid_at >= created_at),
  CHECK (
    (status IN ('succeeded','refunded') AND provider_payment_ref IS NOT NULL AND paid_at IS NOT NULL)
    OR
    (status NOT IN ('succeeded','refunded') AND paid_at IS NULL)
  )
);

CREATE FUNCTION protect_booking_payment_session_updates() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment session records cannot be deleted'
      USING ERRCODE = '23514';
  END IF;

  IF ROW(
    NEW.id,
    NEW.tenant_id, NEW.booking_operation_id, NEW.provider_system,
    NEW.provider_session_ref, NEW.idempotency_key, NEW.amount_minor,
    NEW.currency, NEW.expires_at, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.id,
    OLD.tenant_id, OLD.booking_operation_id, OLD.provider_system,
    OLD.provider_session_ref, OLD.idempotency_key, OLD.amount_minor,
    OLD.currency, OLD.expires_at, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'payment session binding and expected amount are immutable'
      USING ERRCODE = '23514';
  END IF;

  IF (OLD.provider_payment_ref IS NOT NULL AND
      NEW.provider_payment_ref IS DISTINCT FROM OLD.provider_payment_ref)
     OR (OLD.paid_at IS NOT NULL AND NEW.paid_at IS DISTINCT FROM OLD.paid_at) THEN
    RAISE EXCEPTION 'provider payment reference and paid timestamp cannot be replaced'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'created' AND NEW.status IN ('pending','failed','expired'))
    OR (OLD.status = 'pending' AND NEW.status IN ('succeeded','failed','expired'))
    OR (OLD.status = 'succeeded' AND NEW.status = 'refunded')
  ) THEN
    RAISE EXCEPTION 'invalid payment session status transition'
      USING ERRCODE = '23514';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER booking_payment_sessions_protect_updates
  BEFORE UPDATE OR DELETE ON booking_payment_sessions
  FOR EACH ROW
  EXECUTE FUNCTION protect_booking_payment_session_updates();

CREATE UNIQUE INDEX booking_payment_sessions_provider_payment_idx
  ON booking_payment_sessions(tenant_id, provider_system, provider_payment_ref)
  WHERE provider_payment_ref IS NOT NULL;

CREATE INDEX booking_payment_sessions_operation_idx
  ON booking_payment_sessions(tenant_id, booking_operation_id, created_at DESC);

CREATE INDEX booking_payment_sessions_expiry_idx
  ON booking_payment_sessions(tenant_id, expires_at)
  WHERE status IN ('created','pending');

ALTER TABLE booking_payment_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_payment_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_payment_sessions_tenant_isolation
  ON booking_payment_sessions
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

REVOKE DELETE ON booking_payment_sessions FROM PUBLIC;

COMMENT ON TABLE booking_payment_sessions IS
  'Tenant-scoped hosted checkout references and expected amount/currency; no card data or checkout secrets.';
COMMENT ON COLUMN booking_payment_sessions.amount_minor IS
  'Expected amount in the payment provider currency minor unit; currency exponent must come from the selected provider adapter.';

COMMIT;
