-- Veyra Operations: tenant-scoped task records and append-only history.
-- This migration creates the persistence boundary only. API routes and UI must
-- enforce the documented transition/permission rules before operational use.
BEGIN;

CREATE TABLE hotel_tasks (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id uuid,
  task_type text NOT NULL CHECK (task_type IN (
    'housekeeping', 'buggy', 'maintenance', 'restaurant', 'concierge', 'other'
  )),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 180),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN (
    'open', 'assigned', 'in_progress', 'blocked', 'completed', 'cancelled'
  )),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  assigned_department text CHECK (
    assigned_department IS NULL OR length(trim(assigned_department)) BETWEEN 1 AND 100
  ),
  assigned_to_user_id uuid,
  created_by_user_id uuid,
  idempotency_key text CHECK (
    idempotency_key IS NULL OR length(idempotency_key) BETWEEN 8 AND 200
  ),
  due_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES conversations(tenant_id, id) ON DELETE SET NULL (conversation_id),
  FOREIGN KEY (tenant_id, assigned_to_user_id)
    REFERENCES memberships(tenant_id, user_id) ON DELETE SET NULL (assigned_to_user_id),
  FOREIGN KEY (tenant_id, created_by_user_id)
    REFERENCES memberships(tenant_id, user_id) ON DELETE SET NULL (created_by_user_id),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);

CREATE UNIQUE INDEX hotel_tasks_idempotency_idx
  ON hotel_tasks(tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX hotel_tasks_queue_idx
  ON hotel_tasks(tenant_id, status, priority, created_at DESC);
CREATE INDEX hotel_tasks_assignee_idx
  ON hotel_tasks(tenant_id, assigned_to_user_id, status, updated_at DESC);
CREATE INDEX hotel_tasks_conversation_idx
  ON hotel_tasks(tenant_id, conversation_id, created_at DESC);

CREATE TABLE hotel_task_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  actor_user_id uuid,
  event_type text NOT NULL CHECK (event_type IN (
    'created', 'assigned', 'unassigned', 'status_changed',
    'priority_changed', 'commented', 'due_date_changed', 'system_escalation'
  )),
  from_status text CHECK (from_status IN (
    'open', 'assigned', 'in_progress', 'blocked', 'completed', 'cancelled'
  )),
  to_status text CHECK (to_status IN (
    'open', 'assigned', 'in_progress', 'blocked', 'completed', 'cancelled'
  )),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_column_size(details) <= 8192),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id)
    REFERENCES hotel_tasks(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, actor_user_id)
    REFERENCES memberships(tenant_id, user_id) ON DELETE SET NULL (actor_user_id),
  CHECK ((event_type = 'status_changed') = (from_status IS NOT NULL AND to_status IS NOT NULL))
);

CREATE INDEX hotel_task_events_history_idx
  ON hotel_task_events(tenant_id, task_id, created_at, id);

ALTER TABLE hotel_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE hotel_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY hotel_tasks_tenant_isolation ON hotel_tasks
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE hotel_task_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE hotel_task_events FORCE ROW LEVEL SECURITY;
CREATE POLICY hotel_task_events_tenant_isolation ON hotel_task_events
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- Event history is append-only for the runtime role. A privileged migration
-- owner can still manage schema; application code must never rewrite history.
CREATE FUNCTION app_prevent_task_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Permit only referential cleanup caused by deleting a parent task/tenant.
  -- Direct application DELETE and every UPDATE remain forbidden.
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'hotel task events are append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER hotel_task_events_no_update
  BEFORE UPDATE OR DELETE ON hotel_task_events
  FOR EACH ROW EXECUTE FUNCTION app_prevent_task_event_mutation();

COMMIT;
