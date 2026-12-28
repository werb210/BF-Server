-- BF_SERVER_CONVERSATION_CHECKS_v1 - after a call or Teams meeting with a client, Maya compares what was said with
-- what is on file (application, bank statements, credit summary) and lists anything that does not match, with the
-- quote and the record it conflicts with. Staff only: never shown to clients or lenders, never in the fraud score
-- or the lender package. One row per call or meeting (an empty list means it was checked and nothing conflicted).
CREATE TABLE IF NOT EXISTS conversation_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id text NOT NULL,
  contact_id uuid,
  silo text NOT NULL DEFAULT 'BF',
  source text NOT NULL,
  source_id text NOT NULL,
  source_at timestamptz,
  flags jsonb NOT NULL DEFAULT '[]'::jsonb,
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_checks_source_uq ON conversation_checks (source, source_id);
CREATE INDEX IF NOT EXISTS conversation_checks_app_idx ON conversation_checks (application_id, created_at DESC);
