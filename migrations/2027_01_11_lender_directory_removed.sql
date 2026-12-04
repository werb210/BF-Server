-- BF_SERVER_LENDER_DIRECTORY_MERGE_REMOVE_v1 - a copy of every directory row taken out by a merge or a removal,
-- so a mistaken merge or removal can be put back by hand.
CREATE TABLE IF NOT EXISTS lender_directory_removed (
  id bigserial PRIMARY KEY,
  lender_id text NOT NULL,
  company text,
  action text NOT NULL,
  merged_into text,
  reason text,
  row_data jsonb NOT NULL,
  products jsonb NOT NULL DEFAULT '[]'::jsonb,
  removed_by text,
  removed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lender_directory_removed_lender ON lender_directory_removed (lender_id);
