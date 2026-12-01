-- BF_SERVER_ACTIVITY_PREVIEWS_v1 - one-line timeline previews, kept per item ("kind:id") and remade when the text changes.
CREATE TABLE IF NOT EXISTS crm_activity_previews (
  key text PRIMARY KEY,
  summary text NOT NULL,
  source_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
