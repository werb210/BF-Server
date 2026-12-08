-- BF_SERVER_LINKEDIN_EVENTS_v1 (Todd 2026-12-08) - LinkedIn events created from the portal, and Lead Sync for event
-- registrations and company-page lead forms as well as ads. Idempotent.
ALTER TABLE linkedin_ads_connection ADD COLUMN IF NOT EXISTS organizations jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE linkedin_leads ADD COLUMN IF NOT EXISTS lead_type text NOT NULL DEFAULT 'SPONSORED';
ALTER TABLE linkedin_leads ADD COLUMN IF NOT EXISTS event_id text;
ALTER TABLE linkedin_leads ADD COLUMN IF NOT EXISTS bi_forwarded_at timestamptz;

CREATE TABLE IF NOT EXISTS linkedin_events (
  event_id text PRIMARY KEY,
  organization_id text NOT NULL,
  silo text NOT NULL DEFAULT 'BF',
  bi_event_id uuid,
  name text NOT NULL,
  url text,
  starts_at timestamptz,
  posted boolean NOT NULL DEFAULT false,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
