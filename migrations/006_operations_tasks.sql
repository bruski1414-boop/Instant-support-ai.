-- Veyra Operations task queue. Apply after migration 005.
-- Internal work records only; this schema triggers no external actions.
BEGIN;
CREATE TABLE tasks (
 tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 conversation_id uuid,
 category text NOT NULL CHECK (category IN ('housekeeping_request','buggy_transport_request','maintenance_request','restaurant_enquiry','concierge_request','other_staff_request')),
 title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 160),
 description text NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','assigned','in_progress','completed','cancelled','needs_attention')),
 priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','high')),
 assigned_to_user_id uuid,
 created_by text NOT NULL CHECK (created_by IN ('staff','system')),
 idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 16 AND 128),
 version integer NOT NULL DEFAULT 1 CHECK (version > 0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 completed_at timestamptz,
 PRIMARY KEY (tenant_id,id),
 UNIQUE (tenant_id,idempotency_key),
 FOREIGN KEY (tenant_id,conversation_id) REFERENCES conversations(tenant_id,id) ON DELETE SET NULL (conversation_id),
 FOREIGN KEY (tenant_id,assigned_to_user_id) REFERENCES memberships(tenant_id,user_id)
);
CREATE INDEX tasks_queue_idx ON tasks(tenant_id,status,updated_at DESC);
CREATE INDEX tasks_assignee_idx ON tasks(tenant_id,assigned_to_user_id,status,updated_at DESC);
CREATE TABLE task_events (
 tenant_id uuid NOT NULL,
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 task_id uuid NOT NULL,
 actor_user_id uuid REFERENCES users(id),
 event_type text NOT NULL CHECK (event_type IN ('created','assigned','status_changed','note_added')),
 previous_status text,
 new_status text,
 note text CHECK (note IS NULL OR length(note) <= 2000),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id,id),
 FOREIGN KEY (tenant_id,task_id) REFERENCES tasks(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX task_events_history_idx ON task_events(tenant_id,task_id,created_at);
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tasks_tenant_isolation ON tasks USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
ALTER TABLE task_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_events FORCE ROW LEVEL SECURITY;
CREATE POLICY task_events_tenant_isolation ON task_events USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
-- RLS blocks mutation even when a runtime role receives broad table grants.
CREATE POLICY task_events_no_update ON task_events AS RESTRICTIVE FOR UPDATE USING (false);
CREATE POLICY task_events_no_delete ON task_events AS RESTRICTIVE FOR DELETE USING (false);
REVOKE UPDATE, DELETE ON task_events FROM PUBLIC;
COMMIT;