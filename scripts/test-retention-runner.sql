-- Run after migrations 001-012 as the database owner.
\set ON_ERROR_STOP on

BEGIN;
INSERT INTO organizations (id, name, conversation_retention_days) VALUES
 ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Retention A', 30),
 ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Retention B', 90);
INSERT INTO conversations (tenant_id, id, started_at) VALUES
 ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', now() - interval '31 days'),
 ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '22222222-2222-4222-8222-222222222222', now() - interval '29 days'),
 ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '33333333-3333-4333-8333-333333333333', now() - interval '31 days'),
 ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '44444444-4444-4444-8444-444444444444', now() - interval '91 days');
INSERT INTO messages (tenant_id, conversation_id, sender_type, body) VALUES
 ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'guest', 'synthetic expired message');

SET LOCAL ROLE veyra_retention_runner;
DO $$
BEGIN
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'veyra_retention_owner') THEN
    RAISE EXCEPTION 'retention function owner must not be superuser or BYPASSRLS';
  END IF;
  BEGIN
    PERFORM tenant_id FROM public.conversations LIMIT 1;
    RAISE EXCEPTION 'retention runner unexpectedly read conversation metadata directly';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    PERFORM body FROM public.messages LIMIT 1;
    RAISE EXCEPTION 'retention runner unexpectedly read guest message bodies directly';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    PERFORM tenant_id FROM public.memberships LIMIT 1;
    RAISE EXCEPTION 'retention runner unexpectedly read membership metadata directly';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    PERFORM count(*) FROM public.booking_operations;
    RAISE EXCEPTION 'retention runner unexpectedly read booking operations';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $$;
SELECT * FROM public.run_conversation_retention_cleanup();
RESET ROLE;

-- The SECURITY DEFINER owner may read only the two conversation metadata
-- columns needed by retention; it must never read guest message contents.
SET LOCAL ROLE veyra_retention_owner;
DO $$
BEGIN
  BEGIN
    PERFORM body FROM public.messages LIMIT 1;
    RAISE EXCEPTION 'retention function owner unexpectedly read guest message bodies';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM conversations WHERE id IN (
    '11111111-1111-4111-8111-111111111111','44444444-4444-4444-8444-444444444444'
  )) THEN RAISE EXCEPTION 'expired conversations were not removed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM conversations WHERE id = '22222222-2222-4222-8222-222222222222') THEN
    RAISE EXCEPTION 'conversation inside tenant A retention window was removed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM conversations WHERE id = '33333333-3333-4333-8333-333333333333') THEN
    RAISE EXCEPTION 'tenant B retention policy was not independently applied';
  END IF;
  IF EXISTS (SELECT 1 FROM messages WHERE body = 'synthetic expired message') THEN
    RAISE EXCEPTION 'expired conversation messages were not cascade-deleted';
  END IF;
  IF (SELECT count(*) FROM audit_events WHERE action = 'conversations.retention_purged') <> 2 THEN
    RAISE EXCEPTION 'expected one content-free audit event for each tenant with deletions';
  END IF;
END $$;
ROLLBACK;
