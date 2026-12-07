-- BF_SERVER_DIALER_MEETINGS_v1 (Todd 2026-12-07) - meetings booked or logged from the dialler after a call.
-- logged: the meeting already happened (recorded, no calendar event). call_log_id: the call it came from. Idempotent.
ALTER TABLE crm_meetings ADD COLUMN IF NOT EXISTS logged boolean NOT NULL DEFAULT false;
ALTER TABLE crm_meetings ADD COLUMN IF NOT EXISTS call_log_id uuid;
CREATE INDEX IF NOT EXISTS crm_meetings_call_log_idx ON crm_meetings (call_log_id) WHERE call_log_id IS NOT NULL;
