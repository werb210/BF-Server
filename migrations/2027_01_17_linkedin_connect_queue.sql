-- BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1 (Todd 2026-12-09) - a LinkedIn profile link on each contact, and where each
-- contact stands with a LinkedIn connection invite (sent by a person in LinkedIn, never automatically). Idempotent.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin_url text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin_status text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin_status_at timestamptz;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS linkedin_status_by uuid;
CREATE INDEX IF NOT EXISTS contacts_linkedin_todo_idx ON contacts (silo) WHERE linkedin_status IS NULL AND merged_into_id IS NULL;
CREATE INDEX IF NOT EXISTS contacts_linkedin_invited_idx ON contacts (linkedin_status_at) WHERE linkedin_status = 'invited';
