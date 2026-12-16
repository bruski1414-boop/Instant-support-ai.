-- Executed by scripts/test-retention-runner.js against disposable PostgreSQL.
BEGIN;

INSERT INTO organizations(id,name,slug) VALUES
 ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','Retention Test A','retention-test-a'),
 ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','Retention Test B','retention-test-b'),
 ('cccccccc-cccc-4ccc-8ccc-cccccccccccc','Retention Test Disabled','retention-test-disabled');

INSERT INTO organization_settings(organization_id,conversation_retention_days) VALUES
 ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',30),
 ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',90),
 ('cccccccc-cccc-4ccc-8ccc-cccccccccccc',0);

INSERT INTO conversations(id,organization_id,channel,status,started_at,last_message_at) VALUES
 ('11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','website','resolved',now()-interval '31 days',now()-interval '31 days'),
 ('22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','website','resolved',now()-interval '29 days',now()-interval '29 days'),
 ('33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','website','open',now()-interval '60 days',now()-interval '60 days'),
 ('44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','website','resolved',now()-interval '60 days',now()-interval '60 days'),
 ('55555555-5555-4555-8555-555555555555','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','website','resolved',now()-interval '31 days',now()-interval '31 days'),
 ('66666666-6666-4666-8666-666666666666','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','website','resolved',now()-interval '91 days',now()-interval '91 days'),
 ('77777777-7777-4777-8777-777777777777','cccccccc-cccc-4ccc-8ccc-cccccccccccc','website','resolved',now()-interval '400 days',now()-interval '400 days');

INSERT INTO messages(conversation_id,role,content) VALUES
 ('11111111-1111-4111-8111-111111111111','guest','SYNTHETIC EXPIRED GUEST MESSAGE'),
 ('66666666-6666-4666-8666-666666666666','guest','SYNTHETIC SECOND EXPIRED MESSAGE');

INSERT INTO escalations(organization_id,conversation_id,reason,status) VALUES
 ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','44444444-4444-4444-8444-444444444444','Synthetic open escalation','open');

-- The runner can execute only the fixed function, not read or mutate source tables.
SET LOCAL ROLE veyra_retention_runner;
DO $$
DECLARE
  summary record;
BEGIN
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname='veyra_retention_owner') THEN
    RAISE EXCEPTION 'retention function owner must not be superuser or BYPASSRLS';
  END IF;

  BEGIN
    PERFORM id FROM public.conversations LIMIT 1;
    RAISE EXCEPTION 'runner unexpectedly read conversations directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM content FROM public.messages LIMIT 1;
    RAISE EXCEPTION 'runner unexpectedly read guest message bodies';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM guest_name FROM public.booking_intents LIMIT 1;
    RAISE EXCEPTION 'runner unexpectedly read guest booking names';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM organization_id FROM public.organization_settings LIMIT 1;
    RAISE EXCEPTION 'runner unexpectedly read retention settings directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.conversations WHERE id='33333333-3333-4333-8333-333333333333';
    RAISE EXCEPTION 'runner unexpectedly deleted conversations directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  SELECT * INTO summary FROM public.run_conversation_retention_cleanup();
  IF summary.processed_tenants <> 2 OR summary.deleted_conversations <> 2 THEN
    RAISE EXCEPTION 'unexpected cleanup summary: processed %, deleted %',
      summary.processed_tenants, summary.deleted_conversations;
  END IF;
END $$;
RESET ROLE;

-- The SECURITY DEFINER owner may read only the metadata columns needed by the
-- cleanup and cannot inspect guest message bodies or guest session tokens.
SET LOCAL ROLE veyra_retention_owner;
DO $$
BEGIN
  BEGIN
    PERFORM content FROM public.messages LIMIT 1;
    RAISE EXCEPTION 'retention owner unexpectedly read guest message bodies';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM guest_phone FROM public.booking_intents LIMIT 1;
    RAISE EXCEPTION 'retention owner unexpectedly read guest booking phone numbers';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM guest_token_hash FROM public.conversations LIMIT 1;
    RAISE EXCEPTION 'retention owner unexpectedly read guest session tokens';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    CREATE TABLE public.retention_owner_forbidden_table(id integer);
    RAISE EXCEPTION 'retention owner unexpectedly has schema CREATE privilege';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM conversations WHERE id IN (
    '11111111-1111-4111-8111-111111111111',
    '66666666-6666-4666-8666-666666666666'
  )) THEN RAISE EXCEPTION 'expired resolved conversations were not removed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM conversations WHERE id='22222222-2222-4222-8222-222222222222') THEN
    RAISE EXCEPTION 'conversation inside tenant A retention window was removed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM conversations WHERE id='33333333-3333-4333-8333-333333333333') THEN
    RAISE EXCEPTION 'open conversation was removed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM conversations WHERE id='44444444-4444-4444-8444-444444444444') THEN
    RAISE EXCEPTION 'conversation with an unresolved escalation was removed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM conversations WHERE id='55555555-5555-4555-8555-555555555555') THEN
    RAISE EXCEPTION 'tenant B retention policy was not applied independently';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM conversations WHERE id='77777777-7777-4777-8777-777777777777') THEN
    RAISE EXCEPTION 'conversation was removed while retention was disabled';
  END IF;
  IF EXISTS (SELECT 1 FROM messages WHERE content LIKE 'SYNTHETIC%') THEN
    RAISE EXCEPTION 'expired conversation messages were not cascade-deleted';
  END IF;
  IF (SELECT count(*) FROM audit_logs WHERE action='retention.cleanup_executed') <> 2 THEN
    RAISE EXCEPTION 'expected one content-free audit record per tenant with deletions';
  END IF;
  IF EXISTS (SELECT 1 FROM audit_logs WHERE target_id LIKE 'SYNTHETIC%') THEN
    RAISE EXCEPTION 'audit log unexpectedly contains guest message content';
  END IF;
END $$;

ROLLBACK;
