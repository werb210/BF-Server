-- BF_SERVER_REMOVE_UNUSED_TAGS_v1 (Todd 2026-12-09: "keep the contacts but remove the useless tags").
-- Takes the contact-list import tags off contacts and companies: every "Csi division ..." tag, building, electrical,
-- mechanical, plumbing, engineering, small business, not small business and C3 staffing agencies.
-- Kept, as Todd asked: every tag any marketing uses (flows, sequences, email and text sends, SMS campaigns, saved
-- segments), lender / lawyer / accountant / referrer / insurance, Construction SLF and Construction SLF large gc, and
-- the automatic tags. No contact or company is deleted. Runs once (schema_migrations); safe to re-run.
DO $$
DECLARE
  used text[];
  n_contacts integer;
  n_companies integer;
BEGIN
  SELECT coalesce(array_agg(DISTINCT bf_norm_tag(lower(btrim(t)))), '{}') INTO used
    FROM (
      SELECT unnest(coalesce(audience_tags, '{}') || coalesce(exclude_tags, '{}')) AS t FROM crm_flows
      UNION ALL SELECT audience_tag FROM marketing_sequences
      UNION ALL SELECT unnest(coalesce(audience_include_tags, '{}') || coalesce(audience_exclude_tags, '{}')) FROM marketing_sequences
      UNION ALL SELECT tag FROM marketing_send_jobs
      UNION ALL SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(payload->'tags') = 'array' THEN payload->'tags' ELSE '[]'::jsonb END) FROM marketing_send_jobs
      UNION ALL SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(payload->'excludeTags') = 'array' THEN payload->'excludeTags' ELSE '[]'::jsonb END) FROM marketing_send_jobs
      UNION ALL SELECT tag FROM sms_campaigns
      UNION ALL SELECT v #>> '{}' FROM crm_segments, jsonb_path_query(filters, 'strict $.** ? (@.type() == "string")') AS v
    ) s
   WHERE t IS NOT NULL AND btrim(t) <> '';

  CREATE TEMP TABLE _drop_tags ON COMMIT DROP AS
    SELECT DISTINCT tg
      FROM (SELECT unnest(tags) AS tg FROM contacts UNION SELECT unnest(tags) FROM companies) x
     WHERE (bf_norm_tag(tg) LIKE 'csi\_division%'
            OR bf_norm_tag(tg) IN ('building', 'electrical', 'mechanical', 'plumbing', 'engineering',
                                   'small_business', 'not_small_business', 'c3_staffing_agencies'))
       AND NOT (bf_norm_tag(tg) = ANY(used));

  UPDATE contacts SET tags = ARRAY(SELECT t FROM unnest(tags) t WHERE t NOT IN (SELECT tg FROM _drop_tags)), updated_at = now()
   WHERE tags && ARRAY(SELECT tg FROM _drop_tags);
  GET DIAGNOSTICS n_contacts = ROW_COUNT;
  UPDATE companies SET tags = ARRAY(SELECT t FROM unnest(tags) t WHERE t NOT IN (SELECT tg FROM _drop_tags)), updated_at = now()
   WHERE tags && ARRAY(SELECT tg FROM _drop_tags);
  GET DIAGNOSTICS n_companies = ROW_COUNT;
  DELETE FROM crm_tag_definitions WHERE slug IN (SELECT bf_norm_tag(tg) FROM _drop_tags);

  RAISE NOTICE 'remove_unused_import_tags: % tags removed from % contacts and % companies; kept for marketing: %',
    (SELECT count(*) FROM _drop_tags), n_contacts, n_companies, used;
END $$;
