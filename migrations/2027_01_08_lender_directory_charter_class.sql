-- BF_SERVER_LENDER_DIRECTORY_CHARTER_v1 (Todd 2026-12-02) - the bank's charter class (FDIC BKCLASS / regulator, e.g.
-- N = national bank, SM/NM = state bank, SB/SA = savings institution), kept from the lender research.
ALTER TABLE lender_directory ADD COLUMN IF NOT EXISTS charter_class text;
-- BF_SERVER_LENDER_DIRECTORY_REMOVE_PRODUCT_v1 - research can propose removing a product.
ALTER TABLE lender_directory_changes DROP CONSTRAINT IF EXISTS lender_directory_changes_kind_check;
ALTER TABLE lender_directory_changes ADD CONSTRAINT lender_directory_changes_kind_check
  CHECK (kind IN ('new_lender', 'update_lender', 'new_product', 'update_product', 'remove_product'));
