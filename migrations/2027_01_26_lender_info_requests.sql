-- BF_SERVER_LENDER_FILE_STATUS_v1 - what a lender asked for on a file Boreal sent them (from the lender portal).
CREATE TABLE IF NOT EXISTS lender_info_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id text NOT NULL,
  lender_id text NOT NULL,
  documents text[] NOT NULL DEFAULT '{}',
  note text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz
);
CREATE INDEX IF NOT EXISTS lender_info_requests_app_idx ON lender_info_requests (application_id, lender_id);
