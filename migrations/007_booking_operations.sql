-- Veyra booking-operation ledger. Design foundation only: no PMS or payment calls are enabled.
-- Apply after migration 006. Guest PII is limited to the active operation record.
BEGIN;

CREATE TABLE booking_operations (
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'availability_checked'
    CHECK (state IN (
      'availability_checked','hold_pending','held','payment_pending','payment_verified',
      'reservation_confirm_pending','confirmed','unavailable','hold_expired',
      'payment_failed','payment_expired','confirmation_unknown',
      'reconciliation_required','staff_review','cancelled'
    )),
  provider text NOT NULL CHECK (length(trim(provider)) BETWEEN 1 AND 80),
  provider_operation_ref text,
  provider_hold_ref text,
  provider_reservation_ref text,
  guest_full_name text NOT NULL CHECK (length(trim(guest_full_name)) BETWEEN 2 AND 160),
  guest_phone text NOT NULL CHECK (guest_phone ~ '^\+[1-9][0-9]{7,14}$'),
  arrival_date date NOT NULL,
  departure_date date NOT NULL CHECK (departure_date > arrival_date),
  room_type text NOT NULL CHECK (length(trim(room_type)) BETWEEN 1 AND 120),
  occupancy integer NOT NULL CHECK (occupancy BETWEEN 1 AND 20),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  total_amount numeric(12,2) NOT NULL CHECK (total_amount >= 0),
  deposit_amount numeric(12,2) CHECK (deposit_amount IS NULL OR (deposit_amount >= 0 AND deposit_amount <= total_amount)),
  hold_expires_at timestamptz,
  payment_expires_at timestamptz,
  payment_reference text,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 16 AND 128),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,idempotency_key),
  UNIQUE (tenant_id,provider,provider_operation_ref)
);
CREATE INDEX booking_operations_queue_idx
  ON booking_operations(tenant_id,state,updated_at DESC);
CREATE INDEX booking_operations_hold_expiry_idx
  ON booking_operations(tenant_id,hold_expires_at)
  WHERE state IN ('held','payment_pending','payment_verified','reservation_confirm_pending');

CREATE TABLE booking_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  booking_operation_id uuid NOT NULL,
  actor_source text NOT NULL CHECK (actor_source IN ('staff','system','provider')),
  event_type text NOT NULL CHECK (event_type IN (
    'created','availability_checked','hold_requested','hold_confirmed','hold_expired',
    'payment_session_created','payment_verified','payment_failed',
    'reservation_confirmation_requested','reservation_confirmed',
    'reconciliation_required','staff_review','cancelled'
  )),
  from_state text,
  to_state text NOT NULL CHECK (to_state IN (
    'availability_checked','hold_pending','held','payment_pending','payment_verified',
    'reservation_confirm_pending','confirmed','unavailable','hold_expired',
    'payment_failed','payment_expired','confirmation_unknown',
    'reconciliation_required','staff_review','cancelled'
  )),
  provider_event_ref text,
  reason_code text CHECK (reason_code IS NULL OR length(reason_code) <= 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,booking_operation_id)
    REFERENCES booking_operations(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX booking_events_history_idx
  ON booking_events(tenant_id,booking_operation_id,created_at);

ALTER TABLE booking_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_operations_tenant_isolation ON booking_operations
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE booking_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_events FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_events_tenant_isolation ON booking_events
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY booking_events_no_update ON booking_events AS RESTRICTIVE FOR UPDATE USING (false);
CREATE POLICY booking_events_no_delete ON booking_events AS RESTRICTIVE FOR DELETE USING (false);
REVOKE UPDATE, DELETE ON booking_events FROM PUBLIC;

COMMIT;
