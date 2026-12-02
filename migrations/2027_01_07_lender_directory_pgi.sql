-- BF_SERVER_LENDER_DIRECTORY_PGI_v1 (Todd 2026-12-02) - which lenders can offer PGI under OCC Interpretive Letter 1194:
-- yes (national banks), maybe (federal savings associations, federal branches), state_licence (everyone else).
ALTER TABLE lender_directory ADD COLUMN IF NOT EXISTS occ_1194_eligible text;
CREATE INDEX IF NOT EXISTS lender_directory_occ_1194_idx ON lender_directory (occ_1194_eligible);
