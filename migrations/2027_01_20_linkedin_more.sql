-- BF_SERVER_LINKEDIN_MORE_v1 (Todd 2026-12-09: "do 1 to 8 now"). Idempotent.
-- 1. Connection note and first-message wording, per silo; a task can carry a link to open (the person on LinkedIn).
CREATE TABLE IF NOT EXISTS linkedin_connect_settings (
  silo text PRIMARY KEY,
  note text,
  message text,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS action_url text;
-- 4. Whose LinkedIn sign-in the Ads connection is, so another staff member connecting their own profile never
--    replaces it; a post can re-share another LinkedIn post.
ALTER TABLE linkedin_ads_connection ADD COLUMN IF NOT EXISTS member_urn text;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS reshare_of text;
-- 6. Instant follow-up per lead form.
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS auto_email_on boolean NOT NULL DEFAULT false;
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS auto_email_subject text;
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS auto_email_body text;
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS sms_on boolean NOT NULL DEFAULT false;
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS sms_consent_on_form boolean NOT NULL DEFAULT false;
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS sms_body text;
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS flow_id uuid;
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS owner_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];
ALTER TABLE linkedin_lead_forms ADD COLUMN IF NOT EXISTS rr_index integer NOT NULL DEFAULT 0;
ALTER TABLE linkedin_leads ADD COLUMN IF NOT EXISTS auto_email_sent_at timestamptz;
ALTER TABLE linkedin_leads ADD COLUMN IF NOT EXISTS auto_sms_sent_at timestamptz;
ALTER TABLE linkedin_leads ADD COLUMN IF NOT EXISTS flow_added_at timestamptz;
-- 7. Event reminders and follow-up.
ALTER TABLE linkedin_events ADD COLUMN IF NOT EXISTS ends_at timestamptz;
ALTER TABLE linkedin_events ADD COLUMN IF NOT EXISTS reminders_on boolean NOT NULL DEFAULT true;
ALTER TABLE linkedin_events ADD COLUMN IF NOT EXISTS join_url text;
ALTER TABLE linkedin_events ADD COLUMN IF NOT EXISTS followup_text text;
CREATE TABLE IF NOT EXISTS linkedin_event_mail (
  event_id text NOT NULL,
  lead_id text NOT NULL,
  kind text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  ok boolean NOT NULL DEFAULT true,
  PRIMARY KEY (event_id, lead_id, kind)
);
