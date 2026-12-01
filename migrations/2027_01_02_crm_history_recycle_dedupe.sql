-- BF_SERVER_CRM_HISTORY_RECYCLE_v1 (Todd 2026-12-01, HubSpot parity):
--   1. crm_field_history  - every change to a contact or company field: old value, new value, who, when, how.
--   2. crm_deleted_records - a deleted contact or company (and the rows that hung off it) is kept for 30 days and
--                            can be restored with bf_crm_restore().
--   3. bf_norm_person / bf_norm_company - name matching that ignores apostrophes, accents, punctuation and company
--                            suffixes, so "Hugh O’Donnell" and "Hugh O'Donnell" (or "Acme Inc." and "ACME") are one.
-- Who made a change comes from the transaction setting bf.actor_id (src/lib/crmActor.ts sets it); how it was made
-- from bf.change_source (staff, import, merge, email, system ...).

-- ---------- 3. normalised names (first: the other parts use them) ----------
CREATE OR REPLACE FUNCTION bf_fold_text(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = public, pg_catalog AS
$FN$ SELECT lower(translate(coalesce(p, ''),
  'àáâãäåāăąçćĉċčďèéêëēĕėęěĝğġģĥìíîïĩīĭįıĵķĺļľłñńņňòóôõöøōŏőŕŗřśŝşšţťùúûüũūŭůűųŵýÿŷźżžÀÁÂÃÄÅĀĂĄÇĆĈĊČĎÈÉÊËĒĔĖĘĚĜĞĠĢĤÌÍÎÏĨĪĬĮIĴĶĹĻĽŁÑŃŅŇÒÓÔÕÖØŌŎŐŔŖŘŚŜŞŠŢŤÙÚÛÜŨŪŬŮŰŲŴÝŸŶŹŻŽß',
  'aaaaaaaaacccccdeeeeeeeeegggghiiiiiiiiijkllllnnnnooooooooorrrssssttuuuuuuuuuuwyyyzzzaaaaaaaaacccccdeeeeeeeeegggghiiiiiiiiijkllllnnnnooooooooorrrssssttuuuuuuuuuuwyyyzzzs')); $FN$;

CREATE OR REPLACE FUNCTION bf_norm_person(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = public, pg_catalog AS
$FN$ SELECT btrim(regexp_replace(regexp_replace(regexp_replace(bf_fold_text(p),
  '[''’‘`´ʼ]', '', 'g'),          -- O'Donnell / O’Donnell -> odonnell
  '[^a-z ]', ' ', 'g'),            -- hyphens, dots, commas -> space
  ' +', ' ', 'g')); $FN$;

CREATE OR REPLACE FUNCTION bf_norm_company(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = public, pg_catalog AS
$FN$ SELECT btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(bf_fold_text(p),
  '&', ' and ', 'g'),
  '[''’‘`´ʼ]', '', 'g'),
  '[^a-z0-9 ]', ' ', 'g'),
  '\m(the|inc|incorporated|ltd|limited|llc|l l c|llp|lp|plc|ulc|pllc|pc|corp|corporation|co|company|ltee|ltée|na|n a)\M', ' ', 'g'),
  ' +', ' ', 'g')); $FN$;

-- bf_norm_name (used by the duplicate finder) now drops apostrophes and folds accents too.
CREATE OR REPLACE FUNCTION bf_norm_name(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public, pg_catalog AS
$FN$ SELECT bf_norm_person(p); $FN$;

-- Same person by name, on the normalised name (contacts_surname_idx still uses the old bf_surname, untouched).
CREATE OR REPLACE FUNCTION bf_same_person_name(a text, b text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_catalog AS
$FN$
DECLARE na text; nb text; pa text[]; pb text[]; sa text; sb text; fa text; fb text;
BEGIN
  na := bf_norm_person(a); nb := bf_norm_person(b);
  IF na = '' OR nb = '' THEN RETURN false; END IF;
  IF na = nb OR replace(na, ' ', '') = replace(nb, ' ', '') THEN RETURN true; END IF;
  pa := string_to_array(na, ' '); pb := string_to_array(nb, ' ');
  IF array_length(pa, 1) < 2 OR array_length(pb, 1) < 2 THEN RETURN false; END IF;
  sa := pa[array_length(pa, 1)]; sb := pb[array_length(pb, 1)];
  IF sa IS DISTINCT FROM sb OR length(sa) < 2 THEN RETURN false; END IF;
  fa := pa[1]; fb := pb[1];
  RETURN fa = fb
      OR (length(fa) >= 3 AND fb LIKE fa || '%')
      OR (length(fb) >= 3 AND fa LIKE fb || '%')
      OR (length(fa) >= 3 AND length(fb) >= 3 AND left(fa, 2) = left(fb, 2))
      OR ((length(fa) = 1 OR length(fb) = 1) AND left(fa, 1) = left(fb, 1));
END;
$FN$;

CREATE INDEX IF NOT EXISTS contacts_norm_person_idx ON contacts (silo, bf_norm_person(name)) WHERE merged_into_id IS NULL;
CREATE INDEX IF NOT EXISTS companies_norm_company_idx ON companies (silo, bf_norm_company(name));

-- ---------- the actor of the current statement ----------
CREATE OR REPLACE FUNCTION bf_current_actor() RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = public, pg_catalog AS
$FN$
DECLARE v text := nullif(current_setting('bf.actor_id', true), '');
BEGIN
  IF v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN v::uuid; END IF;
  RETURN NULL;
END;
$FN$;

CREATE OR REPLACE FUNCTION bf_current_change_source() RETURNS text
LANGUAGE sql STABLE SET search_path = public, pg_catalog AS
$FN$ SELECT coalesce(nullif(current_setting('bf.change_source', true), ''),
                     CASE WHEN bf_current_actor() IS NULL THEN 'system' ELSE 'staff' END); $FN$;

-- ---------- 1. field history ----------
CREATE TABLE IF NOT EXISTS crm_field_history (
  id bigserial PRIMARY KEY,
  entity text NOT NULL,                 -- contact | company
  record_id uuid NOT NULL,
  silo text,
  field text NOT NULL,
  old_value text,
  new_value text,
  changed_by uuid,
  source text NOT NULL DEFAULT 'system',
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crm_field_history_record_idx ON crm_field_history (entity, record_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS crm_field_history_changed_at_idx ON crm_field_history (changed_at);

CREATE OR REPLACE FUNCTION bf_crm_field_history_trg() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_catalog AS
$FN$
DECLARE
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
  k text;
  ov text; nv text;
  ent text := CASE TG_TABLE_NAME WHEN 'contacts' THEN 'contact' ELSE 'company' END;
  actor uuid := bf_current_actor();
  src text := bf_current_change_source();
  -- Bookkeeping columns, links to other systems and anything ending in _at are not field changes.
  skip text[] := ARRAY['id','updated_at','created_at','search_vector','outlook_contact_id','onedrive_folder_id',
                       'onedrive_drive_id','onedrive_folder_url','line_type','engagement_score','lead_score',
                       'last_activity_at','last_contacted_at','ks_stage_changed_at'];
  -- Sensitive values: the change is recorded, the value is not.
  masked text[] := ARRAY['ssn_encrypted','dob','sin','sin_encrypted','tax_id'];
BEGIN
  FOR k IN SELECT jsonb_object_keys(n) LOOP
    CONTINUE WHEN k = ANY(skip) OR k LIKE '%\_at' OR k LIKE '%\_checked\_at';
    CONTINUE WHEN (o -> k) IS NOT DISTINCT FROM (n -> k);
    IF k = ANY(masked) THEN
      ov := CASE WHEN o -> k IS NULL OR o -> k = 'null'::jsonb THEN NULL ELSE '•••' END;
      nv := CASE WHEN n -> k IS NULL OR n -> k = 'null'::jsonb THEN NULL ELSE '•••' END;
    ELSE
      ov := CASE WHEN jsonb_typeof(o -> k) IN ('object','array') THEN (o -> k)::text ELSE o ->> k END;
      nv := CASE WHEN jsonb_typeof(n -> k) IN ('object','array') THEN (n -> k)::text ELSE n ->> k END;
    END IF;
    INSERT INTO crm_field_history (entity, record_id, silo, field, old_value, new_value, changed_by, source)
    VALUES (ent, NEW.id, n ->> 'silo', k, left(ov, 2000), left(nv, 2000), actor, src);
  END LOOP;
  RETURN NULL;
END;
$FN$;

DROP TRIGGER IF EXISTS contacts_field_history ON contacts;
CREATE TRIGGER contacts_field_history AFTER UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION bf_crm_field_history_trg();
DROP TRIGGER IF EXISTS companies_field_history ON companies;
CREATE TRIGGER companies_field_history AFTER UPDATE ON companies FOR EACH ROW EXECUTE FUNCTION bf_crm_field_history_trg();

-- ---------- 2. recycle bin ----------
CREATE TABLE IF NOT EXISTS crm_deleted_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity text NOT NULL,                 -- contact | company
  record_id uuid NOT NULL,
  silo text,
  label text,
  data jsonb NOT NULL,
  children jsonb NOT NULL DEFAULT '[]'::jsonb,
  deleted_by uuid,
  source text,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  restored_at timestamptz,
  restored_by uuid
);
CREATE INDEX IF NOT EXISTS crm_deleted_records_list_idx ON crm_deleted_records (silo, deleted_at DESC) WHERE restored_at IS NULL;
CREATE INDEX IF NOT EXISTS crm_deleted_records_record_idx ON crm_deleted_records (record_id);

-- Keep the deleted row and, one level down, every row that pointed at it: rows the delete will cascade away are
-- copied whole; rows whose link will be set to NULL are remembered by id so restore can link them back.
CREATE OR REPLACE FUNCTION bf_crm_recycle_trg() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_catalog AS
$FN$
DECLARE
  fk record;
  kids jsonb := '[]'::jsonb;
  got jsonb;
  ent text := CASE TG_TABLE_NAME WHEN 'contacts' THEN 'contact' ELSE 'company' END;
  o jsonb := to_jsonb(OLD);
  has_id boolean;
BEGIN
  FOR fk IN
    SELECT c.conrelid::regclass AS tbl, c.conrelid AS relid, a.attname AS col, c.confdeltype AS mode
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = TG_RELID AND array_length(c.conkey, 1) = 1
       AND c.confdeltype IN ('c', 'n') AND c.conrelid <> TG_RELID
  LOOP
    IF fk.mode = 'c' THEN
      EXECUTE format('SELECT jsonb_agg(to_jsonb(t)) FROM %s t WHERE %I = $1', fk.tbl, fk.col) INTO got USING OLD.id;
      IF got IS NOT NULL THEN
        kids := kids || jsonb_build_array(jsonb_build_object('table', fk.tbl::text, 'column', fk.col, 'mode', 'cascade', 'rows', got));
      END IF;
    ELSE
      SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = fk.relid AND attname = 'id' AND NOT attisdropped) INTO has_id;
      CONTINUE WHEN NOT has_id;
      EXECUTE format('SELECT jsonb_agg(t.id::text) FROM %s t WHERE %I = $1', fk.tbl, fk.col) INTO got USING OLD.id;
      IF got IS NOT NULL THEN
        kids := kids || jsonb_build_array(jsonb_build_object('table', fk.tbl::text, 'column', fk.col, 'mode', 'relink', 'ids', got));
      END IF;
    END IF;
  END LOOP;

  INSERT INTO crm_deleted_records (entity, record_id, silo, label, data, children, deleted_by, source)
  VALUES (ent, OLD.id, o ->> 'silo',
          coalesce(nullif(btrim(coalesce(o ->> 'name', '')), ''),
                   nullif(btrim(coalesce(o ->> 'first_name', '') || ' ' || coalesce(o ->> 'last_name', '')), ''),
                   o ->> 'email', o ->> 'domain', '(no name)'),
          o, kids, bf_current_actor(), bf_current_change_source());
  -- 30 days in the bin, then gone.
  DELETE FROM crm_deleted_records WHERE deleted_at < now() - interval '30 days';
  RETURN OLD;
END;
$FN$;

DROP TRIGGER IF EXISTS contacts_recycle ON contacts;
CREATE TRIGGER contacts_recycle BEFORE DELETE ON contacts FOR EACH ROW EXECUTE FUNCTION bf_crm_recycle_trg();
DROP TRIGGER IF EXISTS companies_recycle ON companies;
CREATE TRIGGER companies_recycle BEFORE DELETE ON companies FOR EACH ROW EXECUTE FUNCTION bf_crm_recycle_trg();

-- The insertable columns of a table (not dropped, not generated), as a quoted list.
CREATE OR REPLACE FUNCTION bf_insertable_columns(p_rel regclass) RETURNS text
LANGUAGE sql STABLE SET search_path = public, pg_catalog AS
$FN$ SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum)
       FROM pg_attribute
      WHERE attrelid = p_rel AND attnum > 0 AND NOT attisdropped AND attgenerated = ''
        AND attidentity <> 'a'; $FN$;

-- Put a deleted record back: the record, the rows that were deleted with it, and the links that were cleared.
-- Returns 'restored', 'not_found', 'already_restored' or 'exists' (a record with that id is back already).
CREATE OR REPLACE FUNCTION bf_crm_restore(p_id uuid, p_actor uuid) RETURNS text
LANGUAGE plpgsql SET search_path = public, pg_catalog AS
$FN$
DECLARE
  r crm_deleted_records%ROWTYPE;
  tbl regclass;
  cols text;
  kid jsonb;
  ktbl regclass;
  present boolean;
BEGIN
  SELECT * INTO r FROM crm_deleted_records WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF r.restored_at IS NOT NULL THEN RETURN 'already_restored'; END IF;
  tbl := CASE r.entity WHEN 'contact' THEN 'contacts'::regclass WHEN 'company' THEN 'companies'::regclass END;
  IF tbl IS NULL THEN RETURN 'not_found'; END IF;
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE id = $1)', tbl) INTO present USING r.record_id;
  IF present THEN RETURN 'exists'; END IF;

  cols := bf_insertable_columns(tbl);
  EXECUTE format('INSERT INTO %s (%s) SELECT %s FROM jsonb_populate_record(NULL::%s, $1)', tbl, cols, cols, tbl)
    USING r.data;

  FOR kid IN SELECT * FROM jsonb_array_elements(r.children) LOOP
    ktbl := to_regclass(kid ->> 'table');
    CONTINUE WHEN ktbl IS NULL;
    IF kid ->> 'mode' = 'cascade' THEN
      cols := bf_insertable_columns(ktbl);
      EXECUTE format('INSERT INTO %s (%s) SELECT %s FROM jsonb_populate_recordset(NULL::%s, $1) ON CONFLICT DO NOTHING',
                     ktbl, cols, cols, ktbl) USING kid -> 'rows';
    ELSIF kid ->> 'mode' = 'relink' THEN
      EXECUTE format('UPDATE %s SET %I = $1 WHERE id::text IN (SELECT jsonb_array_elements_text($2)) AND %I IS NULL',
                     ktbl, kid ->> 'column', kid ->> 'column') USING r.record_id, kid -> 'ids';
    END IF;
  END LOOP;

  -- This record may itself have been unlinked by another deletion that was restored first (a company deleted, then
  -- one of its contacts): link it back to that parent if the parent is here again.
  FOR kid IN
    SELECT jsonb_build_object('parent', d.record_id, 'ptable', CASE d.entity WHEN 'contact' THEN 'contacts' ELSE 'companies' END,
                              'column', c ->> 'column')
      FROM crm_deleted_records d, jsonb_array_elements(d.children) c
     WHERE d.id <> p_id AND c ->> 'mode' = 'relink' AND to_regclass(c ->> 'table') = tbl
       AND (c -> 'ids') ? r.record_id::text
  LOOP
    EXECUTE format('UPDATE %s SET %I = $1 WHERE id = $2 AND %I IS NULL AND EXISTS (SELECT 1 FROM %I WHERE id = $1)',
                   tbl, kid ->> 'column', kid ->> 'column', kid ->> 'ptable')
      USING (kid ->> 'parent')::uuid, r.record_id;
  END LOOP;

  UPDATE crm_deleted_records SET restored_at = now(), restored_by = p_actor WHERE id = p_id;
  RETURN 'restored';
END;
$FN$;
