-- BF_SERVER_TASK_OPEN_v1 (Todd 2026-12-09) - call tasks from email flows that lost their contact link get it back
-- from the flow member they were made for, when that contact still exists. Idempotent.
UPDATE tasks t
   SET contact_id = m.contact_id, updated_at = now()
  FROM crm_flow_members m
  JOIN contacts c ON c.id = m.contact_id
 WHERE t.contact_id IS NULL
   AND t.source = 'SEQUENCE'
   AND t.source_ref_id = m.id
   AND t.deleted_at IS NULL;
