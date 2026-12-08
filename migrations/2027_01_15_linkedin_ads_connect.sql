-- BF_SERVER_LINKEDIN_ADS_CONNECT_v1 (Todd 2026-12-08) - LinkedIn approved Lead Sync, Matched Audiences and the
-- Conversions API. Connect LinkedIn Ads from the portal, LinkedIn lead-form leads into the CRM, audiences sent straight
-- to LinkedIn. Idempotent.
CREATE TABLE IF NOT EXISTS linkedin_ads_connection (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  connected_by uuid,
  connected_at timestamptz,
  scopes text,
  refresh_expires_at timestamptz,
  accounts jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_lead_sync_at timestamptz,
  last_lead_sync_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS linkedin_lead_forms (
  form_id text PRIMARY KEY,
  name text,
  silo text NOT NULL DEFAULT 'BF',
  questions jsonb NOT NULL DEFAULT '[]'::jsonb,
  version text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS linkedin_leads (
  id text PRIMARY KEY,
  form_id text,
  form_name text,
  submitted_at timestamptz NOT NULL,
  silo text NOT NULL DEFAULT 'BF',
  name text,
  email text,
  phone text,
  company text,
  job_title text,
  answers jsonb NOT NULL DEFAULT '[]'::jsonb,
  contact_id uuid,
  task_id uuid,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS linkedin_leads_submitted_idx ON linkedin_leads (submitted_at DESC);

CREATE TABLE IF NOT EXISTS linkedin_audiences (
  silo text NOT NULL,
  kind text NOT NULL,
  segment_id text NOT NULL,
  name text NOT NULL,
  last_pushed_at timestamptz,
  last_count integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (silo, kind)
);

CREATE TABLE IF NOT EXISTS linkedin_audience_members (
  silo text NOT NULL,
  kind text NOT NULL,
  email_sha256 text NOT NULL,
  PRIMARY KEY (silo, kind, email_sha256)
);
