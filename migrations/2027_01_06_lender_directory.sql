-- BF_SERVER_LENDER_DIRECTORY_v1 (Todd 2026-12-02) - the US and Canadian lender directory (from the lender research
-- workbook, sheets Lenders and Products), searchable on its own and matched against every application.
CREATE TABLE IF NOT EXISTS lender_directory (
  lender_id text PRIMARY KEY,
  company text NOT NULL,
  country text,
  type text,
  hq_state text,
  website text,
  fdic_cert text,
  ncua_charter text,
  regulator_id text,
  total_assets_musd numeric,
  business_lending_musd numeric,
  sba_7a_count_12m integer,
  sba_504_count_12m integer,
  lends_in text[] NOT NULL DEFAULT '{}',
  accepts_broker_deals text,
  broker_acceptance_source text,
  broker_submission text,
  broker_submission_contact text,
  broker_comp_published text,
  main_contact_name text,
  main_contact_title text,
  main_contact_email text,
  main_contact_phone text,
  application_url text,
  last_verified date,
  source_urls text,
  notes text,
  crm_silos text,
  bf_portal_lender_id text,
  research_basis text,
  imported_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lender_directory_country ON lender_directory (country);
CREATE INDEX IF NOT EXISTS idx_lender_directory_bf ON lender_directory (bf_portal_lender_id);

CREATE TABLE IF NOT EXISTS lender_directory_products (
  id bigserial PRIMARY KEY,
  lender_id text NOT NULL REFERENCES lender_directory(lender_id) ON DELETE CASCADE,
  product text NOT NULL,
  min_amount numeric,
  max_amount numeric,
  currency text,
  lends_in text[] NOT NULL DEFAULT '{}',
  min_credit_score integer,
  min_time_in_business_months integer,
  min_annual_revenue numeric,
  industries_excluded text,
  industries_focus text,
  collateral_required text,
  personal_guarantee_required text,
  term_months_min integer,
  term_months_max integer,
  rate_from numeric,
  rate_to numeric,
  rate_type text,
  time_to_fund_days integer,
  last_verified date,
  source_url text,
  UNIQUE (lender_id, product)
);
CREATE INDEX IF NOT EXISTS idx_lender_directory_products_product ON lender_directory_products (product);

-- What happened when a file went to a lender: the directory's own track record, which outranks researched values.
CREATE TABLE IF NOT EXISTS lender_directory_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lender_id text NOT NULL REFERENCES lender_directory(lender_id) ON DELETE CASCADE,
  application_id text,
  submission_id text UNIQUE,
  product text,
  amount numeric,
  region text,
  outcome text NOT NULL CHECK (outcome IN ('submitted', 'declined', 'approved', 'funded', 'no_response')),
  reason text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lender_directory_outcomes_lender ON lender_directory_outcomes (lender_id);

-- The directory match for each application, kept so the card opens at once and "new lenders" can be counted.
CREATE TABLE IF NOT EXISTS lender_directory_matches (
  application_id text PRIMARY KEY,
  inputs jsonb NOT NULL DEFAULT '{}'::jsonb,
  matches jsonb NOT NULL DEFAULT '[]'::jsonb,
  total integer NOT NULL DEFAULT 0,
  new_lender_ids text[] NOT NULL DEFAULT '{}',
  computed_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz
);

CREATE TABLE IF NOT EXISTS lender_directory_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name text,
  lenders integer NOT NULL DEFAULT 0,
  products integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Proposed changes waiting for review. Research batches (from the lender research chat), new workbook versions and
-- lenders' own updates all arrive as a change set; each change is accepted or rejected before it touches the directory.
CREATE TABLE IF NOT EXISTS lender_directory_change_sets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('research', 'import', 'lender', 'staff')),
  title text,
  submitted_name text,
  submitted_email text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lender_directory_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  set_id uuid NOT NULL REFERENCES lender_directory_change_sets(id) ON DELETE CASCADE,
  lender_id text NOT NULL,
  company text,
  kind text NOT NULL CHECK (kind IN ('new_lender', 'update_lender', 'new_product', 'update_product')),
  product text,
  before jsonb NOT NULL DEFAULT '{}'::jsonb,
  after jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_url text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lender_directory_changes_status ON lender_directory_changes (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lender_directory_changes_set ON lender_directory_changes (set_id);
