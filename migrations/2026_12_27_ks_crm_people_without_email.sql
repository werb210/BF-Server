-- BF_SERVER_KS_CRM_NO_EMAIL_v1 (Todd 2026-11-29: "there are more brokers in the BI than there is in the KS CRM").
-- Imports put brokers with only a phone into Boreal Risk Management but left them out of the Keystone CRM. This adds
-- them (from the shared directory, matched by name at the same firm so nobody is added twice) and takes the list-name
-- tags off Keystone records. Records only - nobody is emailed. Idempotent.

-- 1. List-name tags off Keystone contacts and companies ("combined list 2026-11-29" and other dated list names).
UPDATE contacts
   SET tags = coalesce((SELECT array_agg(t) FROM unnest(tags) t
                         WHERE NOT (lower(t) IN (SELECT lower(list_name) FROM directory_imports WHERE kind <> 'sync')
                                    OR t ~ '20[0-9]{2}[ _-][01][0-9][ _-][0-3][0-9]')), '{}'),
       updated_at = now()
 WHERE silo = 'KS'
   AND EXISTS (SELECT 1 FROM unnest(coalesce(tags, '{}')) t
                WHERE lower(t) IN (SELECT lower(list_name) FROM directory_imports WHERE kind <> 'sync')
                   OR t ~ '20[0-9]{2}[ _-][01][0-9][ _-][0-3][0-9]');

UPDATE companies
   SET tags = coalesce((SELECT array_agg(t) FROM unnest(tags) t
                         WHERE NOT (lower(t) IN (SELECT lower(list_name) FROM directory_imports WHERE kind <> 'sync')
                                    OR t ~ '20[0-9]{2}[ _-][01][0-9][ _-][0-3][0-9]')), '{}'),
       updated_at = now()
 WHERE silo = 'KS'
   AND EXISTS (SELECT 1 FROM unnest(coalesce(tags, '{}')) t
                WHERE lower(t) IN (SELECT lower(list_name) FROM directory_imports WHERE kind <> 'sync')
                   OR t ~ '20[0-9]{2}[ _-][01][0-9][ _-][0-3][0-9]');

-- 2. Brokers in Canada and the US with a name but no email, into the Keystone CRM.
INSERT INTO contacts (id, name, first_name, last_name, email, phone, company_name, company_id, job_title,
                      address_state, address_country, tags, silo, role, status)
SELECT gen_random_uuid(), btrim(p.name), split_part(btrim(p.name), ' ', 1),
       nullif(btrim(substr(btrim(p.name), length(split_part(btrim(p.name), ' ', 1)) + 1)), ''),
       NULL, p.phone, o.name, co.id, p.title, p.region, p.country, ARRAY['broker']::text[], 'KS', 'other', 'prospect'
  FROM (SELECT DISTINCT ON (lower(btrim(dp.name)), dp.org_id) dp.* FROM directory_people dp
         WHERE dp.email IS NULL AND dp.kind = 'broker' AND dp.country IN ('CA', 'US')
           AND nullif(btrim(dp.name), '') IS NOT NULL
           AND dp.name !~* '^\s*(0|pgi|keystone|ks|bf|bi|boreal( financial| risk management)?)(\s*[+&,/]\s*(pgi|keystone|ks|bf|bi|boreal))*\s*$'
         ORDER BY lower(btrim(dp.name)), dp.org_id, dp.created_at) p
  JOIN directory_orgs o ON o.id = p.org_id
  LEFT JOIN LATERAL (SELECT c.id FROM companies c WHERE c.silo = 'KS' AND lower(c.name) = lower(o.name) LIMIT 1) co ON true
 WHERE lower(btrim(p.name)) <> lower(btrim(o.name))
   AND NOT EXISTS (SELECT 1 FROM contacts x
                    WHERE x.silo = 'KS' AND x.merged_into_id IS NULL
                      AND lower(btrim(x.name)) = lower(btrim(p.name))
                      AND lower(btrim(coalesce(x.company_name, ''))) = lower(btrim(o.name)));

-- 3. BF_SERVER_BRAND_NOT_A_NAME_v1 - "PGI" / "PGI + Keystone" / "0" are not people's names (a list put its "Market for"
--    column in the name column on 2026-11-29). They come off the shared directory and Keystone contacts.
UPDATE directory_people SET name = NULL, name_key = NULL, updated_at = now()
 WHERE name ~* '^\s*(0|pgi|keystone|ks|bf|bi|boreal( financial| risk management)?)(\s*[+&,/]\s*(pgi|keystone|ks|bf|bi|boreal))*\s*$';
UPDATE contacts SET name = NULL, first_name = NULL, last_name = NULL, updated_at = now()
 WHERE silo = 'KS' AND name ~* '^\s*(0|pgi|keystone|ks|bf|bi|boreal( financial| risk management)?)(\s*[+&,/]\s*(pgi|keystone|ks|bf|bi|boreal))*\s*$';
