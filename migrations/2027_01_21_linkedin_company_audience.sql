-- BF_SERVER_LINKEDIN_COMPANY_AUDIENCE_v1 (Todd 2026-12-09) - the banks and lenders sent to a LinkedIn company audience,
-- so later sends only add new ones and remove ones no longer on the list. Idempotent.
CREATE TABLE IF NOT EXISTS linkedin_audience_companies (
  kind text NOT NULL,
  company_key text NOT NULL,
  name text,
  domain text,
  PRIMARY KEY (kind, company_key)
);
