-- BF_SERVER_MAYA_PRODUCTIVITY_v1 (Todd 2026-12-27) - logs for the document chaser, the repeat-funding spotter and the
-- Monday briefing, so each sends once. Safe to run again.
CREATE TABLE IF NOT EXISTS document_chaser_log (
  application_id text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  content_hash text NOT NULL,
  channel text,
  message text
);
CREATE INDEX IF NOT EXISTS document_chaser_log_app_idx ON document_chaser_log (application_id, sent_at DESC);

CREATE TABLE IF NOT EXISTS repeat_funding_signals (
  application_id text PRIMARY KEY,
  reason text NOT NULL,
  task_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS weekly_briefing_log (
  week_start date NOT NULL,
  user_id uuid NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (week_start, user_id)
);

-- BF_SERVER_LENDER_REPLY_READER_v1 - each lender email read once.
CREATE TABLE IF NOT EXISTS lender_reply_reads (
  message_id text PRIMARY KEY,
  application_id text,
  lender_id text,
  kind text NOT NULL,
  summary text,
  offer_id uuid,
  received_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lender_reply_reads_app_idx ON lender_reply_reads (application_id, created_at DESC);
-- An offer Maya read from an email waits, hidden (archived), until staff add it to the file's offers.
ALTER TABLE offers ADD COLUMN IF NOT EXISTS maya_draft boolean NOT NULL DEFAULT false;
ALTER TABLE lender_reply_reads ADD COLUMN IF NOT EXISTS decided text;
