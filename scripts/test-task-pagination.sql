-- Verify the staff task queue cursor ordering against real PostgreSQL rows.
-- Run after migrations/001_multi_tenant_foundation.sql and
-- migrations/006_operations_tasks.sql and migrations/013_task_queue_cursor_index.sql.
-- All fixtures are rolled back.
\set ON_ERROR_STOP on

CREATE ROLE veyra_task_pagination_test NOLOGIN;
GRANT USAGE ON SCHEMA public TO veyra_task_pagination_test;
GRANT SELECT ON tasks TO veyra_task_pagination_test;

BEGIN;

INSERT INTO organizations (id, name) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Task pagination Hotel A'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Task pagination Hotel B');

-- Hotel A has 160 rows: urgency buckets are interleaved in insertion order,
-- and many rows deliberately share timestamps to exercise the UUID tie-break.
INSERT INTO tasks (
  tenant_id, id, category, title, status, priority, created_by,
  idempotency_key, created_at, updated_at
)
SELECT
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid,
  gen_random_uuid(),
  'other_staff_request',
  'Hotel A task ' || i,
  CASE
    WHEN i % 5 = 0 THEN 'needs_attention'
    WHEN i % 2 = 0 THEN 'pending'
    WHEN i % 3 = 0 THEN 'assigned'
    ELSE 'in_progress'
  END,
  CASE WHEN i % 7 = 0 THEN 'high' ELSE 'normal' END,
  'system',
  'ci-task-page-a-' || lpad(i::text, 3, '0'),
  timestamptz '2026-12-01 00:00:00+00' + (i % 11) * interval '1 second',
  timestamptz '2026-12-01 00:00:00+00' + (i % 7) * interval '1 microsecond'
FROM generate_series(1, 160) AS i;

-- Hotel B rows must never appear in Hotel A's result set.
INSERT INTO tasks (
  tenant_id, id, category, title, status, created_by,
  idempotency_key, updated_at
)
SELECT
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid,
  gen_random_uuid(),
  'maintenance_request',
  'Hotel B task ' || i,
  'pending',
  'system',
  'ci-task-page-b-' || lpad(i::text, 3, '0'),
  timestamptz '2026-12-02 00:00:00+00' + (i % 3) * interval '1 microsecond'
FROM generate_series(1, 31) AS i;

-- Refresh estimates after the deliberately skewed fixture insert so the
-- planner compares the cursor index against realistic tenant row counts.
ANALYZE tasks;

SET LOCAL ROLE veyra_task_pagination_test;
SELECT set_config('app.tenant_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
-- Make the planner consider the cursor index even with this deliberately small fixture.
SET LOCAL enable_seqscan = off;

DO $$
DECLARE
  page_size integer := 13;
  expected_ids uuid[];
  seen_ids uuid[] := ARRAY[]::uuid[];
  page_row record;
  cursor_priority_bucket integer := NULL;
  cursor_updated_at timestamptz := NULL;
  cursor_id uuid := NULL;
  page_count integer;
  page_number integer := 0;
  total_count integer;
  cursor_index_ready boolean;
  cursor_plan json;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.tasks_queue_cursor_idx')
      AND i.indisvalid
      AND i.indisready
  ) INTO cursor_index_ready;
  IF NOT cursor_index_ready THEN
    RAISE EXCEPTION 'tenant-scoped task cursor index is missing or not ready';
  END IF;

  EXECUTE $explain$
    EXPLAIN (FORMAT JSON)
    SELECT id
    FROM public.tasks
    WHERE tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid
    ORDER BY
      CASE WHEN status IN ('pending', 'needs_attention') THEN 0 ELSE 1 END,
      updated_at DESC,
      id DESC
    LIMIT 13
  $explain$ INTO cursor_plan;
  IF cursor_plan::text NOT LIKE '%tasks_queue_cursor_idx%' THEN
    RAISE EXCEPTION 'task queue cursor query plan does not use tasks_queue_cursor_idx: %', cursor_plan;
  END IF;

  SELECT count(*) INTO total_count FROM tasks;
  IF total_count <> 160 THEN
    RAISE EXCEPTION 'tenant RLS expected 160 Hotel A tasks, got %', total_count;
  END IF;

  SELECT array_agg(id ORDER BY
    CASE WHEN status IN ('pending','needs_attention') THEN 0 ELSE 1 END,
    updated_at DESC,
    id DESC
  )
  INTO expected_ids
  FROM tasks;

  LOOP
    page_count := 0;
    page_number := page_number + 1;

    FOR page_row IN
      SELECT
        id,
        CASE WHEN status IN ('pending','needs_attention') THEN 0 ELSE 1 END AS priority_bucket,
        updated_at
      FROM tasks
      WHERE
        cursor_priority_bucket IS NULL
        OR CASE WHEN status IN ('pending','needs_attention') THEN 0 ELSE 1 END > cursor_priority_bucket
        OR (
          CASE WHEN status IN ('pending','needs_attention') THEN 0 ELSE 1 END = cursor_priority_bucket
          AND (updated_at, id) < (cursor_updated_at, cursor_id)
        )
      ORDER BY
        CASE WHEN status IN ('pending','needs_attention') THEN 0 ELSE 1 END,
        updated_at DESC,
        id DESC
      LIMIT page_size
    LOOP
      IF page_row.id = ANY(seen_ids) THEN
        RAISE EXCEPTION 'task % appeared on more than one page', page_row.id;
      END IF;
      seen_ids := array_append(seen_ids, page_row.id);
      page_count := page_count + 1;
      cursor_priority_bucket := page_row.priority_bucket;
      cursor_updated_at := page_row.updated_at;
      cursor_id := page_row.id;
    END LOOP;

    EXIT WHEN page_count = 0;
    IF page_number > 20 THEN
      RAISE EXCEPTION 'pagination did not terminate after 20 pages';
    END IF;
  END LOOP;

  IF seen_ids IS DISTINCT FROM expected_ids THEN
    RAISE EXCEPTION
      'cursor pages did not exactly match stable full ordering (seen %, expected %)',
      cardinality(seen_ids), cardinality(expected_ids);
  END IF;

  IF cardinality(seen_ids) <> 160 THEN
    RAISE EXCEPTION 'expected all 160 Hotel A tasks, got %', cardinality(seen_ids);
  END IF;

  RAISE NOTICE
    'Task pagination verified: % tasks across % pages, no duplicates or omissions, urgency and timestamp/UUID ordering preserved, tenant isolation intact.',
    cardinality(seen_ids), page_number - 1;
END $$;

RESET ROLE;
ROLLBACK;

DROP OWNED BY veyra_task_pagination_test;
DROP ROLE veyra_task_pagination_test;
