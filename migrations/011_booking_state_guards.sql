-- Enforce the booking state machine at the database boundary.
-- A reservation can only be marked confirmed after a successful payment session.
BEGIN;

CREATE FUNCTION enforce_booking_operation_transitions() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  has_successful_payment boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'availability_checked' THEN
      RAISE EXCEPTION 'booking operations must start at availability_checked'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.provider_reservation_ref IS NOT NULL
     AND NEW.provider_reservation_ref IS DISTINCT FROM OLD.provider_reservation_ref THEN
    RAISE EXCEPTION 'provider reservation references are immutable once recorded'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.provider_reservation_ref IS NOT NULL AND NEW.state <> 'confirmed' THEN
    RAISE EXCEPTION 'provider reservation reference can only be recorded when confirmation succeeds'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.provider_reservation_ref IS NOT NULL AND NEW.provider_reservation_ref IS DISTINCT FROM OLD.provider_reservation_ref THEN
    RAISE EXCEPTION 'provider reservation references are immutable once recorded' USING ERRCODE = '23514';
  END IF;
  IF NEW.provider_reservation_ref IS NOT NULL AND NEW.state <> 'confirmed' THEN
    RAISE EXCEPTION 'provider reservation reference can only be recorded when confirmation succeeds' USING ERRCODE = '23514';
  END IF;

  IF NEW.state = OLD.state THEN
    IF NEW.state = 'confirmed' AND
       (NEW.provider_reservation_ref IS NULL OR length(trim(NEW.provider_reservation_ref)) = 0) THEN
      RAISE EXCEPTION 'confirmed bookings require a provider reservation reference'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT (
    (OLD.state = 'availability_checked' AND NEW.state IN ('hold_pending','unavailable','staff_review','cancelled'))
    OR (OLD.state = 'hold_pending' AND NEW.state IN ('held','hold_expired','unavailable','staff_review','cancelled'))
    OR (OLD.state = 'held' AND NEW.state IN ('payment_pending','hold_expired','staff_review','cancelled'))
    OR (OLD.state = 'payment_pending' AND NEW.state IN ('payment_verified','payment_failed','payment_expired','hold_expired','staff_review','cancelled'))
    OR (OLD.state = 'payment_verified' AND NEW.state IN ('reservation_confirm_pending','reconciliation_required','staff_review'))
    OR (OLD.state = 'reservation_confirm_pending' AND NEW.state IN ('confirmed','confirmation_unknown','reconciliation_required','staff_review'))
    OR (OLD.state = 'confirmation_unknown' AND NEW.state IN ('confirmed','reconciliation_required','staff_review'))
    OR (OLD.state = 'reconciliation_required' AND NEW.state IN ('confirmed','staff_review','cancelled'))
    OR (OLD.state = 'staff_review' AND NEW.state IN ('hold_expired','payment_failed','payment_expired','reconciliation_required','cancelled'))
  ) THEN
    RAISE EXCEPTION 'invalid booking operation state transition: % -> %', OLD.state, NEW.state
      USING ERRCODE = '23514';
  END IF;

  IF NEW.state IN ('payment_verified','reservation_confirm_pending','confirmed','confirmation_unknown') THEN
    SELECT EXISTS (
      SELECT 1
      FROM booking_payment_sessions s
      WHERE s.tenant_id = NEW.tenant_id
        AND s.booking_operation_id = NEW.id
        AND s.status = 'succeeded'
        AND s.provider_payment_ref IS NOT NULL
        AND s.paid_at IS NOT NULL
    ) INTO has_successful_payment;

    IF NOT has_successful_payment THEN
      RAISE EXCEPTION 'a successful payment session is required before reservation confirmation'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.state = 'confirmed' AND
     (NEW.provider_reservation_ref IS NULL OR length(trim(NEW.provider_reservation_ref)) = 0) THEN
    RAISE EXCEPTION 'confirmed bookings require a provider reservation reference'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER booking_operations_state_guard
  BEFORE INSERT OR UPDATE OF state, provider_reservation_ref
  ON booking_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_booking_operation_transitions();

COMMENT ON FUNCTION enforce_booking_operation_transitions() IS
  'Enforces legal booking state transitions and requires verified payment plus a provider reservation reference before confirmation.';

COMMIT;
