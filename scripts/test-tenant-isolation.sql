-- Run after migrations/001_multi_tenant_foundation.sql as the database owner.
-- Verifies actual PostgreSQL RLS with a non-owner, non-superuser runtime role.
\set ON_ERROR_STOP on

CREATE ROLE veyra_runtime_test LOGIN PASSWORD 'ci-only-test-password';
GRANT CONNECT ON DATABASE postgres TO veyra_runtime_test;
GRANT USAGE ON SCHEMA public TO veyra_runtime_test;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO veyra_runtime_test;

BEGIN;
INSERT INTO organizations (id, name) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Hotel A'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Hotel B');

INSERT INTO users (id, email, password_hash) VALUES
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'owner@example.test', repeat('x', 60)),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'staff@example.test', repeat('s', 60));

INSERT INTO auth_credentials (user_id, email, password_hash) VALUES
  ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'owner@example.test', repeat('x', 60));

INSERT INTO memberships (tenant_id, user_id, role) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'owner'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'staff');

INSERT INTO conversations (tenant_id, id) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '22222222-2222-4222-8222-222222222222');

INSERT INTO tasks (tenant_id, id, category, title, created_by, idempotency_key)
VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '33333333-3333-4333-8333-333333333333', 'other_staff_request', 'Synthetic task', 'system', 'tenant-a-task-test-key');
INSERT INTO task_events (tenant_id, task_id, actor_user_id, event_type, new_status)
VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '33333333-3333-4333-8333-333333333333', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'created', 'pending');
INSERT INTO booking_operations (
  tenant_id,id,state,provider,guest_full_name,guest_phone,arrival_date,departure_date,
  room_type,occupancy,currency,total_amount,deposit_amount,idempotency_key
) VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  '44444444-4444-4444-8444-444444444444',
  'availability_checked','synthetic-pms','Synthetic Guest','+66812345678',
  DATE '2027-01-10',DATE '2027-01-12','Deluxe Room',2,'THB',10000.00,2000.00,
  'ci-booking-operation-key-01'
);
UPDATE booking_operations SET state = 'hold_pending' WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id = '44444444-4444-4444-8444-444444444444';
UPDATE booking_operations SET state = 'held' WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id = '44444444-4444-4444-8444-444444444444';
INSERT INTO booking_events (
  tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,
  provider_system,provider_event_ref
) VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  '44444444-4444-4444-8444-444444444444',
  'provider','hold_confirmed','hold_pending','held',
  'synthetic-pms','evt-shared-id-001'
);

-- The same provider event ID is valid for a different tenant.
INSERT INTO booking_operations (
  tenant_id,id,state,provider,guest_full_name,guest_phone,arrival_date,departure_date,
  room_type,occupancy,currency,total_amount,deposit_amount,idempotency_key
) VALUES (
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  '55555555-5555-4555-8555-555555555555',
  'availability_checked','synthetic-pms','Synthetic Guest B','+66812345679',
  DATE '2027-01-10',DATE '2027-01-12','Deluxe Room',2,'THB',10000.00,2000.00,
  'ci-booking-operation-key-02'
);
UPDATE booking_operations SET state = 'hold_pending' WHERE tenant_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' AND id = '55555555-5555-4555-8555-555555555555';
UPDATE booking_operations SET state = 'held' WHERE tenant_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' AND id = '55555555-5555-4555-8555-555555555555';
INSERT INTO booking_events (
  tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,
  provider_system,provider_event_ref
) VALUES (
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  '55555555-5555-4555-8555-555555555555',
  'provider','hold_confirmed','hold_pending','held',
  'synthetic-pms','evt-shared-id-001'
);

-- Payment session identifiers are tenant-scoped; the same provider reference
-- may exist in separate hotels without exposing either hotel's payment record.
INSERT INTO booking_payment_sessions (
  tenant_id,booking_operation_id,provider_system,provider_session_ref,
  idempotency_key,amount_minor,currency,status,expires_at
) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','44444444-4444-4444-8444-444444444444',
   'synthetic-payments','checkout-shared-001','ci-payment-session-key-a',200000,'THB','pending',now()+interval '15 minutes'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','55555555-5555-4555-8555-555555555555',
   'synthetic-payments','checkout-shared-001','ci-payment-session-key-b',200000,'THB','pending',now()+interval '15 minutes');

INSERT INTO booking_recovery_leases (
  tenant_id, booking_operation_id, owner_token_hash, lease_expires_at
) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   '44444444-4444-4444-8444-444444444444', decode(repeat('aa', 32), 'hex'), now() + interval '1 minute'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   '55555555-5555-4555-8555-555555555555', decode(repeat('bb', 32), 'hex'), now() + interval '1 minute');

-- A duplicate in the same tenant/provider namespace must fail, while another
-- provider namespace may legitimately reuse the same opaque event ID.
DO $veyra$
BEGIN
  BEGIN
    INSERT INTO booking_events (
      tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,
      provider_system,provider_event_ref
    ) VALUES (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      '44444444-4444-4444-8444-444444444444',
      'provider','hold_confirmed','hold_pending','held',
      'synthetic-pms','evt-shared-id-001'
    );
    RAISE EXCEPTION 'duplicate provider event unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  INSERT INTO booking_events (
    tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,
    provider_system,provider_event_ref
  ) VALUES (
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '44444444-4444-4444-8444-444444444444',
    'provider','payment_session_created','held','payment_pending',
    'synthetic-payments','evt-shared-id-001'
  );

  BEGIN
    INSERT INTO booking_events (
      tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,
      provider_system,provider_event_ref
    ) VALUES (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      '44444444-4444-4444-8444-444444444444',
      'provider','hold_confirmed','hold_pending','held',
      'legacy_unscoped','evt-bypass-attempt'
    );
    RAISE EXCEPTION 'legacy provider namespace bypass unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO booking_events (
      tenant_id,booking_operation_id,actor_source,event_type,from_state,to_state,
      provider_event_ref,provider_event_dedup_enabled
    ) VALUES (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      '44444444-4444-4444-8444-444444444444',
      'provider','hold_confirmed','hold_pending','held',
      'evt-legacy-flag-bypass',false
    );
    RAISE EXCEPTION 'new event unexpectedly opted out of deduplication';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $veyra$;

INSERT INTO tenant_integrations (tenant_id, provider, secret_ciphertext, secret_iv, secret_auth_tag) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'slack', 'ciphertext', '1234567890123456', '123456789012345678901234');

INSERT INTO tenant_widget_settings (tenant_id, allowed_origins) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ARRAY['https://hotel-a.example']),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ARRAY['https://hotel-b.example']);

SET ROLE veyra_runtime_test;

DO $veyra$
DECLARE visible_count integer;
BEGIN
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'runtime role must not be superuser or BYPASSRLS';
  END IF;
  SELECT count(*) INTO visible_count FROM conversations;
  IF visible_count <> 0 THEN
    RAISE EXCEPTION 'tenant context missing but % conversations visible', visible_count;
  END IF;
END $veyra$;

SELECT set_config('app.login_email', 'owner@example.test', true);
DO $veyra$
BEGIN
  IF (SELECT count(*) FROM auth_credentials) <> 1 THEN
    RAISE EXCEPTION 'email-scoped credential lookup should return exactly one row';
  END IF;
END $veyra$;
SELECT set_config('app.login_email', '', true);
SELECT set_config('app.user_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', true);
SELECT set_config('app.tenant_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);

-- Tenant-specific privacy approvals are visible only inside their tenant.
INSERT INTO tenant_privacy_approvals
  (tenant_id, processing_scope, policy_version, policy_sha256, approved_by)
VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'guest_conversation_processing',
   'v1', repeat('a', 64), 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');

DO $veyra$
DECLARE approval_id uuid;
BEGIN
  SELECT id INTO approval_id FROM tenant_privacy_approvals
    WHERE processing_scope = 'guest_conversation_processing';
  IF approval_id IS NULL THEN RAISE EXCEPTION 'tenant owner cannot read its privacy approval'; END IF;
  IF (SELECT count(*) FROM audit_events WHERE action = 'privacy.approval_granted') <> 1 THEN
    RAISE EXCEPTION 'privacy approval grant was not audited';
  END IF;
  BEGIN
    UPDATE tenant_privacy_approvals SET policy_version = 'tampered' WHERE id = approval_id;
    RAISE EXCEPTION 'privacy approval policy fields unexpectedly changed';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  PERFORM set_config('app.user_id', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', true);
  BEGIN
    INSERT INTO tenant_privacy_approvals
      (tenant_id, processing_scope, policy_version, policy_sha256, approved_by)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'booking_data_processing',
      'v1', repeat('b', 64), 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
    RAISE EXCEPTION 'ordinary staff unexpectedly granted privacy approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.user_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', true);
  UPDATE tenant_privacy_approvals
    SET revoked_at = now(), revoked_by = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        revocation_reason_code = 'hotel_request'
    WHERE id = approval_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'hotel owner could not revoke privacy approval'; END IF;
  IF (SELECT count(*) FROM audit_events WHERE action = 'privacy.approval_revoked') <> 1 THEN
    RAISE EXCEPTION 'privacy approval revocation was not audited';
  END IF;
  BEGIN
    UPDATE tenant_privacy_approvals
      SET revoked_at = NULL, revoked_by = NULL, revocation_reason_code = NULL
      WHERE id = approval_id;
    RAISE EXCEPTION 'privacy approval revocation unexpectedly reversed';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  PERFORM set_config('app.user_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', true);
  PERFORM set_config('app.tenant_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', true);
  IF (SELECT count(*) FROM tenant_privacy_approvals) <> 0 THEN
    RAISE EXCEPTION 'tenant B unexpectedly read tenant A privacy approval';
  END IF;
  PERFORM set_config('app.tenant_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
END $veyra$;

-- Revenue Intelligence: exercise real runtime-role tenant isolation, lifecycle
-- guards, optimistic versions, verification requirements and append-only history.
INSERT INTO revenue_opportunities (
  tenant_id,id,title,evidence,owner_user_id,due_date,estimated_impact_minor,currency,created_by_user_id
) VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  '66666666-6666-4666-8666-666666666666',
  'Recover abandoned enquiries',
  'Synthetic CI evidence: eligible enquiries have no recorded follow-up.',
  'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  DATE '2027-02-01', 125000, 'THB',
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
);
INSERT INTO revenue_opportunity_events (
  tenant_id,opportunity_id,actor_user_id,event_type,new_status,note
) VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  '66666666-6666-4666-8666-666666666666',
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  'created','identified','Synthetic CI fixture.'
);

DO $veyra$
DECLARE v_opportunity_id uuid := '66666666-6666-4666-8666-666666666666';
BEGIN
  IF (SELECT count(*) FROM revenue_opportunities) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see exactly one revenue opportunity';
  END IF;
  IF (SELECT count(*) FROM revenue_opportunity_events) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see exactly one revenue opportunity event';
  END IF;

  -- The database must reject skipped transitions, same-state edits and bad versions.
  BEGIN
    UPDATE revenue_opportunities SET status='in_progress', version=2
      WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id;
    RAISE EXCEPTION 'skipped revenue opportunity transition unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'skipped revenue opportunity transition unexpectedly succeeded' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE revenue_opportunities SET title='Untracked edit', version=2
      WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id;
    RAISE EXCEPTION 'same-state revenue opportunity edit unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'same-state revenue opportunity edit unexpectedly succeeded' THEN RAISE; END IF;
  END;

  UPDATE revenue_opportunities SET status='approved', version=2, updated_at=now()
    WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id AND version=1;
  IF NOT FOUND THEN RAISE EXCEPTION 'valid identified-to-approved transition failed'; END IF;
  BEGIN
    UPDATE revenue_opportunities SET status='in_progress', version=4
      WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id;
    RAISE EXCEPTION 'incorrect revenue opportunity version unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'incorrect revenue opportunity version unexpectedly succeeded' THEN RAISE; END IF;
  END;
  UPDATE revenue_opportunities SET status='in_progress', version=3, updated_at=now()
    WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id AND version=2;
  UPDATE revenue_opportunities SET status='awaiting_verification', version=4, updated_at=now()
    WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id AND version=3;

  BEGIN
    UPDATE revenue_opportunities
      SET status='verified', version=5, currency='USD', verified_revenue_minor=120000,
          verification_source='Synthetic PMS export', verified_at=now(), updated_at=now()
      WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id;
    RAISE EXCEPTION 'verification without a matching currency unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'verification without a matching currency unexpectedly succeeded' THEN RAISE; END IF;
  END;

  UPDATE revenue_opportunities
    SET status='verified', version=5, verified_revenue_minor=120000,
        verification_source='Synthetic PMS export', verified_at=now(), updated_at=now()
    WHERE tenant_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND id=v_opportunity_id
      AND currency='THB';
  IF NOT FOUND THEN RAISE EXCEPTION 'valid verified revenue transition failed'; END IF;

  INSERT INTO revenue_opportunity_events (
    tenant_id,opportunity_id,actor_user_id,event_type,previous_status,new_status,
    verified_revenue_minor,verification_source
  ) VALUES (
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',v_opportunity_id,
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc','verified',
    'awaiting_verification','verified',120000,'Synthetic PMS export'
  );

  UPDATE revenue_opportunity_events SET note='tampered'
    WHERE revenue_opportunity_events.opportunity_id=v_opportunity_id;
  IF FOUND THEN RAISE EXCEPTION 'revenue opportunity event unexpectedly updated'; END IF;
  DELETE FROM revenue_opportunity_events
    WHERE revenue_opportunity_events.opportunity_id=v_opportunity_id;
  IF FOUND THEN RAISE EXCEPTION 'revenue opportunity event unexpectedly deleted'; END IF;

  PERFORM set_config('app.tenant_id','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',true);
  IF (SELECT count(*) FROM revenue_opportunities) <> 0 OR
     (SELECT count(*) FROM revenue_opportunity_events) <> 0 THEN
    RAISE EXCEPTION 'tenant B unexpectedly read tenant A revenue records';
  END IF;
  PERFORM set_config('app.tenant_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true);
END $veyra$;


-- Monthly Revenue Intelligence benchmarks are visible only inside their tenant.
INSERT INTO revenue_periods (
  tenant_id,period,currency,actual_revenue_minor,achievable_revenue_minor,
  actual_source,estimate_basis,updated_by_user_id,source_checked_at
) VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','2026-12','THB',6500000,10000000,
  'Synthetic CI finance report','Synthetic approved seasonal budget',
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc',now()
);
DO $veyra$
BEGIN
  IF (SELECT count(*) FROM revenue_periods) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see exactly one monthly revenue report';
  END IF;
  IF (SELECT actual_revenue_minor FROM revenue_periods WHERE period='2026-12') <> 6500000 THEN
    RAISE EXCEPTION 'tenant A monthly actual revenue does not match its own record';
  END IF;
  PERFORM set_config('app.user_id','dddddddd-dddd-4ddd-8ddd-dddddddddddd',true);
  BEGIN
    INSERT INTO revenue_periods (
      tenant_id,period,currency,actual_revenue_minor,achievable_revenue_minor,
      actual_source,estimate_basis,updated_by_user_id,source_checked_at
    ) VALUES (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','2027-01','THB',1,2,
      'Synthetic staff source','Synthetic staff estimate',
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',now()
    );
    RAISE EXCEPTION 'ordinary staff unexpectedly wrote a monthly revenue benchmark';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.user_id','cccccccc-cccc-4ccc-8ccc-cccccccccccc',true);
  PERFORM set_config('app.tenant_id','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',true);
  IF (SELECT count(*) FROM revenue_periods) <> 0 THEN
    RAISE EXCEPTION 'tenant B unexpectedly read tenant A monthly revenue';
  END IF;
  PERFORM set_config('app.tenant_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true);
END $veyra$;

DO $veyra$
DECLARE visible_count integer;
BEGIN
  SELECT count(*) INTO visible_count FROM conversations;
  IF visible_count <> 1 THEN
    RAISE EXCEPTION 'tenant A should see exactly one conversation, saw %', visible_count;
  END IF;
  IF (SELECT count(*) FROM organizations) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see only its organization';
  END IF;
  IF (SELECT count(*) FROM memberships) <> 1 THEN
    RAISE EXCEPTION 'user should see their own membership';
  END IF;
  IF (SELECT count(*) FROM users) <> 1 THEN
    RAISE EXCEPTION 'user should see their own account';
  END IF;
  IF (SELECT count(*) FROM tenant_integrations) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see only its own integration credentials';
  END IF;
  IF (SELECT count(*) FROM tenant_widget_settings) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see only its own website origin settings';
  END IF;
  IF (SELECT count(*) FROM tasks) <> 1 OR (SELECT count(*) FROM task_events) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see only its own task and task history';
  END IF;
  IF (SELECT count(*) FROM booking_operations) <> 1 OR (SELECT count(*) FROM booking_events) <> 2 THEN
    RAISE EXCEPTION 'tenant A should see only its own booking operation and two provider events';
  END IF;
  IF (SELECT count(*) FROM booking_recovery_leases) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see only its own reservation recovery lease';
  END IF;
  IF (SELECT count(*) FROM booking_recovery_leases WHERE tenant_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') <> 0 THEN
    RAISE EXCEPTION 'tenant A unexpectedly read tenant B reservation recovery lease';
  END IF;
  IF (SELECT count(*) FROM booking_payment_sessions) <> 1 THEN
    RAISE EXCEPTION 'tenant A should see only its own payment session';
  END IF;
  IF (SELECT count(*) FROM booking_payment_sessions WHERE tenant_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') <> 0 THEN
    RAISE EXCEPTION 'tenant A unexpectedly read tenant B payment session';
  END IF;
  UPDATE booking_payment_sessions
    SET status = 'succeeded', provider_payment_ref = 'payment-a-001', paid_at = now()
    WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      AND provider_session_ref = 'checkout-shared-001';
  IF NOT FOUND THEN RAISE EXCEPTION 'valid pending-to-succeeded payment transition failed'; END IF;
  BEGIN
    UPDATE booking_payment_sessions SET status = 'pending'
      WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND provider_session_ref = 'checkout-shared-001';
    RAISE EXCEPTION 'settled payment unexpectedly moved back to pending';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  BEGIN
    UPDATE booking_payment_sessions SET amount_minor = amount_minor + 1
      WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND provider_session_ref = 'checkout-shared-001';
    RAISE EXCEPTION 'payment amount unexpectedly changed after session creation';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  BEGIN
    UPDATE booking_payment_sessions
      SET provider_payment_ref = 'replacement-payment-reference'
      WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND provider_session_ref = 'checkout-shared-001';
    RAISE EXCEPTION 'verified payment reference unexpectedly changed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE booking_payment_sessions SET created_at = created_at - interval '1 day'
      WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND provider_session_ref = 'checkout-shared-001';
    RAISE EXCEPTION 'payment session creation time unexpectedly changed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  BEGIN
    DELETE FROM booking_payment_sessions
      WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        AND provider_session_ref = 'checkout-shared-001';
    RAISE EXCEPTION 'payment session unexpectedly deleted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  UPDATE booking_events SET reason_code = 'tampered' WHERE booking_operation_id = '44444444-4444-4444-8444-444444444444';
  IF FOUND THEN RAISE EXCEPTION 'runtime role unexpectedly modified append-only booking history'; END IF;
  DELETE FROM booking_events WHERE booking_operation_id = '44444444-4444-4444-8444-444444444444';
  IF FOUND THEN RAISE EXCEPTION 'runtime role unexpectedly deleted append-only booking history'; END IF;
  UPDATE task_events SET note = 'tampered' WHERE task_id = '33333333-3333-4333-8333-333333333333';
  IF FOUND THEN RAISE EXCEPTION 'runtime role unexpectedly modified append-only task history'; END IF;
  DELETE FROM task_events WHERE task_id = '33333333-3333-4333-8333-333333333333';
  IF FOUND THEN RAISE EXCEPTION 'runtime role unexpectedly deleted append-only task history'; END IF;
  BEGIN
    INSERT INTO booking_recovery_leases (
      tenant_id, booking_operation_id, owner_token_hash, lease_expires_at
    ) VALUES (
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      '55555555-5555-4555-8555-555555555555',
      decode(repeat('cc', 32), 'hex'), now() + interval '1 minute'
    );
    RAISE EXCEPTION 'cross-tenant recovery lease insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    INSERT INTO tenant_widget_settings (tenant_id, allowed_origins)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ARRAY['https://attacker.example']);
    RAISE EXCEPTION 'cross-tenant website origin insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    INSERT INTO tenant_integrations (tenant_id, provider, secret_ciphertext, secret_iv, secret_auth_tag)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'slack', 'blocked', '1234567890123456', '123456789012345678901234');
    RAISE EXCEPTION 'cross-tenant integration insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  PERFORM set_config('app.user_id', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', true);
  UPDATE hotel_deposit_policies SET percentage = 75.00
    WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  IF FOUND THEN
    RAISE EXCEPTION 'ordinary staff unexpectedly changed hotel deposit policy';
  END IF;
  PERFORM set_config('app.user_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', true);

  BEGIN
    INSERT INTO booking_operations (
      tenant_id,provider,guest_full_name,guest_phone,arrival_date,departure_date,
      room_type,occupancy,currency,total_amount,idempotency_key
    ) VALUES (
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','synthetic-pms','Blocked Guest','+66812345678',
      DATE '2027-02-10',DATE '2027-02-12','Deluxe Room',2,'THB',10000.00,
      'ci-cross-tenant-booking-key'
    );
    RAISE EXCEPTION 'cross-tenant booking operation insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  INSERT INTO user_sessions (user_id, token_hash, csrf_hash, expires_at)
  VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', decode(repeat('ab', 32), 'hex'), decode(repeat('cd', 32), 'hex'), now() + interval '8 hours');
  PERFORM set_config('app.user_id', '', true);
  PERFORM set_config('app.session_token_hash', repeat('ab', 32), true);
  IF (SELECT count(*) FROM user_sessions) <> 1 THEN
    RAISE EXCEPTION 'session lookup by presented token hash should return one row';
  END IF;
  PERFORM set_config('app.session_token_hash', repeat('ef', 32), true);
  IF (SELECT count(*) FROM user_sessions) <> 0 THEN
    RAISE EXCEPTION 'session lookup must not reveal another token hash';
  END IF;
  PERFORM set_config('app.user_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', true);
  PERFORM set_config('app.session_token_hash', repeat('ab', 32), true);
  UPDATE user_sessions SET revoked_at = now() WHERE token_hash = decode(repeat('ab', 32), 'hex');
  PERFORM set_config('app.user_id', '', true);
  IF (SELECT count(*) FROM user_sessions) <> 0 THEN
    RAISE EXCEPTION 'revoked session must no longer be visible';
  END IF;

  INSERT INTO messages (tenant_id, conversation_id, sender_type, body)
  VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          '11111111-1111-4111-8111-111111111111', 'guest', 'synthetic test');

  BEGIN
    INSERT INTO messages (tenant_id, conversation_id, sender_type, body)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            '22222222-2222-4222-8222-222222222222', 'guest', 'must be blocked');
    RAISE EXCEPTION 'cross-tenant insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- Expected: RLS WITH CHECK rejected tenant B.
  END;
END $veyra$;
ROLLBACK;

RESET ROLE;
DROP OWNED BY veyra_runtime_test;
DROP ROLE veyra_runtime_test;
