-- Match the staff task keyset cursor's tenant-scoped urgency/timestamp order.
-- This expression index supports the exact CASE expression and stable UUID tie-break
-- used by GET /api/tasks. Existing tenant RLS remains the access-control boundary.
BEGIN;

CREATE INDEX tasks_queue_cursor_idx
  ON tasks (
    tenant_id,
    (CASE WHEN status IN ('pending', 'needs_attention') THEN 0 ELSE 1 END),
    updated_at DESC,
    id DESC
  );

COMMIT;
