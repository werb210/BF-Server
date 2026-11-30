-- BF_SERVER_MARKETING_ONLY_UNSUBSCRIBES_v1 (Todd 2026-11-30) - every contact is a marketing contact unless they actually
-- unsubscribed from the business (silo) they are in. A bounce or spam report no longer turns a contact into a
-- non-marketing contact; those addresses are still never sent to (marketingSendRunner skips them).
-- Safe to run again.

-- Only an unsubscribe that applies to the contact's business opts a new or changed contact out.
CREATE OR REPLACE FUNCTION bf_contact_suppressed() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM email_suppressions s
     WHERE s.email IN (lower(trim(coalesce(NEW.email, ''))), lower(trim(coalesce(NEW.secondary_email, '')))) AND s.email <> ''
       AND s.reason IN ('unsubscribe', 'group_unsubscribe', 'sendgrid_unsubscribe')
       AND (s.brands IS NULL OR coalesce(NEW.silo, 'BF') = ANY (s.brands))
  ) THEN
    NEW.marketing_opt_out := true;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Lift opt-outs that came only from a bounce, a spam report or another business's unsubscribe. Opt-outs with no
-- address record (asked on a call, a privacy request, a Keystone unsubscribe, a deleted account) stay.
UPDATE contacts c SET marketing_opt_out = false, updated_at = now()
 WHERE c.marketing_opt_out = true
   AND EXISTS (SELECT 1 FROM email_suppressions s
                WHERE s.email IN (lower(trim(coalesce(c.email, ''))), lower(trim(coalesce(c.secondary_email, '')))) AND s.email <> '')
   AND NOT EXISTS (SELECT 1 FROM email_suppressions s
                    WHERE s.email IN (lower(trim(coalesce(c.email, ''))), lower(trim(coalesce(c.secondary_email, '')))) AND s.email <> ''
                      AND s.reason IN ('unsubscribe', 'group_unsubscribe', 'sendgrid_unsubscribe')
                      AND (s.brands IS NULL OR coalesce(c.silo, 'BF') = ANY (s.brands)))
   AND NOT (coalesce(c.tags, '{}') && ARRAY['account_deleted']);

-- Everyone who has not unsubscribed is a marketing contact.
UPDATE contacts SET marketing_contact = true, updated_at = now()
 WHERE marketing_contact = false AND coalesce(marketing_opt_out, false) = false;
