// BF_SERVER_CONTACT_MERGE_v1
// A real contact merge. The pre-existing /contacts/dedupe-merge only archives duplicates
// with NO activity, and only finds them by exact email or exact phone - which misses every
// real duplicate in this database (Mike Cotic, Juergen Zischler, Wayne Beamish all differ
// on BOTH email and phone, and all have activity on both records).
import { Router } from "express";
import { pool } from "../../db.js";
import { requireAuth } from "../../middleware/auth.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { resolveSiloFromRequest } from "../../middleware/silo.js";
import { logWarnSwallowed } from "../../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678
import { CONTACT_MERGE_FIELDS, pickFieldChoices } from "../../modules/crmUnify/duplicates.js"; // BF_SERVER_v856_CRM_UNIFY
import { resolveContactSurvivor } from "../../modules/crmUnify/mergeChain.js"; // BF_SERVER_v856_CRM_UNIFY
import { crmActorId, setCrmActor } from "../../lib/crmActor.js"; // BF_SERVER_CRM_HISTORY_RECYCLE_v1

const router = Router({ mergeParams: true });
router.use(requireAuth);

const quoteIdent = (id: string) => `"${id.replace(/"/g, '""')}"`;

// Every table with a contact_id column, discovered at runtime rather than hardcoded - a
// hardcoded list silently rots the moment someone adds a table, and a merge that misses a
// table orphans that history.
async function contactRefTables(): Promise<string[]> {
  const r = await pool.query<{ table_name: string }>(
    `SELECT table_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND column_name = 'contact_id'
        AND table_name <> 'contacts'
        AND data_type = 'uuid'
      ORDER BY table_name`,
  );
  return r.rows.map((x) => x.table_name);
}

// BF_SERVER_CONTACT_MERGE_UNIQUE_v1
// A blind `UPDATE t SET contact_id = survivor WHERE contact_id = loser` explodes the moment
// BOTH contacts have a row in a table with a UNIQUE constraint that includes contact_id.
// Live failure: merging the two Amir Ghanem records returned
//   duplicate key value violates unique constraint "marketing_sequence_enrollments_..."
// because both were enrolled in the SAME marketing sequence, and that table is
// UNIQUE (sequence_id, contact_id). ad_attribution is UNIQUE (contact_id, gclid) and is the
// same landmine. Discovered at runtime from pg_index rather than hardcoded, so a new table
// with a new unique constraint cannot silently reintroduce this.
// BF_SERVER_CONTACT_MERGE_COLS_FIX_v1
// pg_attribute.attname is Postgres type `name`, so array_agg(attname) yields name[]
// (OID 1003). node-pg registers NO array parser for that OID, so it returns the raw
// literal "{contact_id,sequence_id}" as a STRING, not a JS array -- and .filter() on it
// threw `cols.filter is not a function`, 500ing every merge. Cast to text[] (OID 1009),
// which node-pg does parse, and defensively parse the literal if a driver ever regresses.
function toColumnArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    return v.replace(/^\{|\}$/g, "").split(",").map((c) => c.replace(/^"|"$/g, "").trim()).filter(Boolean);
  }
  return [];
}

// BF_SERVER_MERGE_PARTIAL_UNIQUE_v409
// The catalogue query threw away every PARTIAL unique index (it required
// indpred IS NULL), so the collision pre-delete never ran for one and the whole
// merge 500'd on the first it met:
//   duplicate key value violates unique constraint "crm_email_log_graph_msg_contact_idx"
// which is UNIQUE (graph_message_id, contact_id) WHERE graph_message_id IS NOT NULL.
// Both Vit Kanesh records had the same Graph message filed against them, so
// re-pointing the loser's row at the survivor hit that index and the whole
// transaction rolled back.
// Partial indexes are included now and the predicate travels with the column
// set, so only rows the index actually covers are compared: a row with a NULL
// graph_message_id cannot collide and must never be dropped.
export type UniqueIndexSet = { cols: string[]; pred: string };

// Exported for test. The predicate is applied inside each CTE, where exactly one
// table is in scope, so its unqualified column names resolve unambiguously.
export function buildUniqueCollisionSql(table: string, cols: string[], pred: string): string {
  const t = quoteIdent(table);
  const others = cols.filter((c) => c !== "contact_id");
  const sameOthers = others
    .map((c) => ` AND s.${quoteIdent(c)} IS NOT DISTINCT FROM lr.${quoteIdent(c)}`)
    .join("");
  const only = pred && pred.trim() && pred.trim() !== "true" ? ` AND (${pred})` : "";
  return `WITH survivor_rows AS (
      SELECT * FROM ${t} WHERE contact_id = $1::uuid${only}
    ), loser_rows AS (
      SELECT ctid AS bf_merge_ctid, * FROM ${t} WHERE contact_id = $2::uuid${only}
    )
    DELETE FROM ${t} l
     USING loser_rows lr
     WHERE l.ctid = lr.bf_merge_ctid
       AND EXISTS (SELECT 1 FROM survivor_rows s WHERE true${sameOthers})
    RETURNING l.*`;
}

async function uniqueColumnSets(table: string): Promise<UniqueIndexSet[]> {
  const r = await pool.query<{ cols: unknown; pred: string | null }>(
    `SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols,
            COALESCE(pg_get_expr(i.indpred, i.indrelid, true), 'true') AS pred
       FROM pg_index i
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      WHERE i.indisunique
        AND i.indexprs IS NULL
        AND n.nspname = 'public'
        AND t.relname = $1
      GROUP BY i.indexrelid, i.indpred, i.indrelid
     HAVING 'contact_id' = ANY(array_agg(a.attname::text))`,
    [table],
  );
  return r.rows
    .map((x) => ({ cols: toColumnArray(x.cols), pred: String(x.pred ?? "true") }))
    .filter((x) => x.cols.length > 0);
}

// Candidates for ONE contact. Exact email / exact last-10 phone, plus a pure-SQL name match,
// which is the only thing that finds a person who used a different address and a different
// number on two occasions.
router.get(
  "/:id/duplicate-candidates",
  safeHandler(async (req: any, res: any) => {
    const silo = resolveSiloFromRequest(req);
    const id = String(req.params.id ?? "").trim();
    if (!id) return res.json({ ok: true, data: [] });

    const { rows } = await pool.query(
      `WITH me AS (
         SELECT id, name, email, phone, company_id
           FROM contacts WHERE id = $1::uuid AND silo = $2
            -- BF_SERVER_v856_CRM_UNIFY - an archived or merged record is not offered merges (its page sends staff
            -- to the surviving record instead).
            AND merged_into_id IS NULL AND coalesce(status, 'active') <> 'archived'
       )
       SELECT c.id, c.name, c.email, c.phone, c.created_at,
              co.name AS company_name,
              -- why we think it is the same person, so staff are never asked to trust a
              -- black box
              (CASE WHEN c.email IS NOT NULL AND me.email IS NOT NULL
                     AND lower(trim(c.email)) = lower(trim(me.email)) THEN 'email' END) AS match_email,
              (CASE WHEN c.phone IS NOT NULL AND me.phone IS NOT NULL
                     AND right(regexp_replace(c.phone,'[^0-9]','','g'),10)
                       = right(regexp_replace(me.phone,'[^0-9]','','g'),10) THEN 'phone' END) AS match_phone,
              -- Trigram similarity is NOT available: Azure Postgres does not allow-list
              -- that extension. bf_same_person_name() is pure SQL (see the migration).
              (bf_same_person_name(c.name, me.name)
                AND COALESCE(c.name,'')  NOT ILIKE '%(application started)%'
                AND COALESCE(me.name,'') NOT ILIKE '%(application started)%'
                AND lower(btrim(COALESCE(c.name,'')))  <> 'unknown'
                AND lower(btrim(COALESCE(me.name,''))) <> 'unknown') AS match_name,
              (SELECT count(*)::int FROM applications a WHERE a.contact_id = c.id) AS applications,
              (SELECT count(*)::int FROM call_logs cl WHERE cl.crm_contact_id = c.id) AS calls,
              (SELECT count(*)::int FROM communications_messages m WHERE m.contact_id = c.id) AS messages
         FROM contacts c
         CROSS JOIN me
         LEFT JOIN companies co ON co.id = c.company_id
        WHERE c.silo = $2
          AND c.id <> me.id
          AND c.merged_into_id IS NULL
          AND coalesce(c.status,'active') <> 'archived'
          AND (
            (c.email IS NOT NULL AND me.email IS NOT NULL
              AND lower(trim(c.email)) = lower(trim(me.email)))
            OR (c.phone IS NOT NULL AND me.phone IS NOT NULL
              AND length(regexp_replace(me.phone,'[^0-9]','','g')) >= 10
              AND right(regexp_replace(c.phone,'[^0-9]','','g'),10)
                = right(regexp_replace(me.phone,'[^0-9]','','g'),10))
            -- the case the old preview is blind to: same human, different everything.
            -- Anchored on an exact surname match, so "Mike Cotic" finds "MICHAEL COTIC"
            -- but not "Mike Jones".
            -- BF_SERVER_DUP_PLACEHOLDER_GUARD_v1
            -- Placeholder names never participate in name matching; email and phone
            -- matching remain unaffected.
            OR (bf_same_person_name(c.name, me.name)
                AND COALESCE(c.name,'')  NOT ILIKE '%(application started)%'
                AND COALESCE(me.name,'') NOT ILIKE '%(application started)%'
                AND lower(btrim(COALESCE(c.name,'')))  <> 'unknown'
                AND lower(btrim(COALESCE(me.name,''))) <> 'unknown')
          )
        ORDER BY (c.email IS NOT NULL) DESC, c.created_at ASC
        LIMIT 25`,
      [id, silo],
    );

    return res.json({ ok: true, data: rows });
  }),
);

// The merge. Survivor keeps its own non-empty fields and inherits anything it is MISSING
// from the losers - a merge must never destroy data that only the loser had.
// BF_SERVER_v856_CRM_UNIFY - exported so the unified CRM merge (/api/crm/unified/merge/contact) runs the same merge.
export async function mergeContactsHandler(req: any, res: any): Promise<any> {
    const silo = resolveSiloFromRequest(req);
    let survivorId = String(req.body?.survivorId ?? "").trim();
    let loserIds: string[] = Array.isArray(req.body?.loserIds)
      ? req.body.loserIds.map((x: unknown) => String(x).trim()).filter(Boolean)
      : [];
    const dryRun = req.body?.dryRun === true;

    if (!survivorId || loserIds.length === 0) {
      return res.status(400).json({ ok: false, error: "survivorId and loserIds are required" });
    }
    if (loserIds.includes(survivorId)) {
      return res.status(400).json({ ok: false, error: "a contact cannot be merged into itself" });
    }
    // BF_SERVER_v856_CRM_UNIFY - follow merged_into chains: a survivor that was itself merged means its live
    // survivor; a loser that was already merged into this survivor is skipped. An archived (not merged) survivor
    // is refused with a message staff can act on.
    const sInfo = await resolveContactSurvivor(pool, survivorId, silo);
    if (!sInfo.missing && sInfo.archived) {
      return res.status(409).json({ ok: false, code: "survivor_archived", error: "This contact is archived. Restore it before merging other records into it." });
    }
    if (!sInfo.missing) survivorId = sInfo.id;
    const liveLosers: string[] = [];
    for (const lid of loserIds) {
      const lInfo = await resolveContactSurvivor(pool, lid, silo);
      if (lInfo.missing) { if (!liveLosers.includes(lid)) liveLosers.push(lid); continue; } // the merge reports it
      if (lInfo.id === survivorId || lid === survivorId) continue;
      const target = lInfo.merged ? lInfo.id : lid;
      if (!liveLosers.includes(target)) liveLosers.push(target);
    }
    loserIds = liveLosers;
    if (loserIds.length === 0) {
      return res.json({ ok: true, data: { survivorId, loserIds: [], moved: {}, note: "Those records were already merged into this contact." } });
    }

    const tables = await contactRefTables();
    const client = await pool.connect();
    const summary: Record<string, number> = {};
    const dropped: Record<string, any[]> = {};
    const loserRows: any[] = []; // BF_SERVER_v856_CRM_UNIFY

    try {
      await client.query("BEGIN");
      await setCrmActor(client, crmActorId(req), "merge"); // BF_SERVER_CRM_HISTORY_RECYCLE_v1

      const sv = await client.query(
        `SELECT * FROM contacts WHERE id = $1::uuid AND silo = $2 FOR UPDATE`,
        [survivorId, silo],
      );
      if (sv.rowCount === 0) throw new Error("survivor not found in this silo");
      const survivor: any = sv.rows[0];
      // BF_SERVER_MERGE_GUARD_v1 - never merge INTO an archived / already-merged contact. Allowing
      // it is what produced circular merges (A merged into B AND B merged into A, both archived,
      // leaving no live survivor and stranding the conversation out of the SMS tab).
      if (String(survivor.status ?? "") === "archived" || survivor.merged_into_id) {
        throw new Error("cannot merge into an archived or already-merged contact - restore it first");
      }

      for (const loserId of loserIds) {
        const lo = await client.query(
          `SELECT * FROM contacts WHERE id = $1::uuid AND silo = $2 FOR UPDATE`,
          [loserId, silo],
        );
        if (lo.rowCount === 0) throw new Error(`contact ${loserId} not found in this silo`);
        const loser = lo.rows[0];
        loserRows.push(loser); // BF_SERVER_v856_CRM_UNIFY
        // BF_SERVER_v856_CRM_UNIFY - an advisor link between the two records would become a self-link; drop it.
        await client.query(
          `DELETE FROM crm_contact_links
            WHERE (contact_id = $1::uuid AND related_contact_id = $2::uuid) OR (contact_id = $2::uuid AND related_contact_id = $1::uuid)`,
          [survivorId, loserId],
        );

        // Repoint every table that references the loser. Before each repoint, drop the loser
        // rows that would collide with a survivor row on a UNIQUE constraint containing
        // contact_id -- otherwise the whole merge 500s (see uniqueColumnSets above). Dropped
        // rows are snapshotted into contact_merges so the merge stays reversible.
        for (const t of tables) {
          for (const idx of await uniqueColumnSets(t)) {
            const d = await client.query(
              buildUniqueCollisionSql(t, idx.cols, idx.pred),
              [survivorId, loserId],
            );
            if ((d.rowCount ?? 0) > 0) {
              dropped[t] = (dropped[t] ?? []).concat(d.rows);
              summary[`${t}:deduped`] = (summary[`${t}:deduped`] ?? 0) + (d.rowCount ?? 0);
            }
          }
          const r = await client.query(
            `UPDATE ${quoteIdent(t)} SET contact_id = $1::uuid WHERE contact_id = $2::uuid`,
            [survivorId, loserId],
          );
          if ((r.rowCount ?? 0) > 0) summary[t] = (summary[t] ?? 0) + (r.rowCount ?? 0);
        }

        // call_logs uses crm_contact_id, not contact_id, so the generic sweep above misses
        // it - and calls are exactly the history a merge must not lose.
        const cl = await client.query(
          `UPDATE call_logs SET crm_contact_id = $1::uuid WHERE crm_contact_id = $2::uuid`,
          [survivorId, loserId],
        );
        if ((cl.rowCount ?? 0) > 0) summary["call_logs"] = (summary["call_logs"] ?? 0) + (cl.rowCount ?? 0);
        // BF_SERVER_v856_CRM_UNIFY - people linked TO the loser (advisors) move to the survivor too.
        await client.query(
          `DELETE FROM crm_contact_links l
            WHERE l.related_contact_id = $2::uuid
              AND EXISTS (SELECT 1 FROM crm_contact_links k
                           WHERE k.contact_id = l.contact_id AND k.related_contact_id = $1::uuid AND k.relation = l.relation)`,
          [survivorId, loserId],
        );
        await client.query(`UPDATE crm_contact_links SET related_contact_id = $1::uuid WHERE related_contact_id = $2::uuid`, [survivorId, loserId]);

        // Fill in anything the survivor is missing. coalesce keeps the survivor's value
        // wherever it has one.
        await client.query(
          `UPDATE contacts s SET
             email          = coalesce(nullif(trim(s.email),''), nullif(trim($2),'')),
             phone          = coalesce(nullif(trim(s.phone),''), nullif(trim($3),'')),
             first_name     = coalesce(nullif(trim(s.first_name),''), nullif(trim($4),'')),
             last_name      = coalesce(nullif(trim(s.last_name),''), nullif(trim($5),'')),
             company_id     = coalesce(s.company_id, $6::uuid),
             address_street = coalesce(nullif(trim(s.address_street),''), nullif(trim($7),'')),
             address_city   = coalesce(nullif(trim(s.address_city),''), nullif(trim($8),'')),
             address_state  = coalesce(nullif(trim(s.address_state),''), nullif(trim($9),'')),
             address_zip    = coalesce(nullif(trim(s.address_zip),''), nullif(trim($10),'')),
             dob            = coalesce(s.dob, $11::date),
             tags           = (SELECT array_agg(DISTINCT x)
                                 FROM unnest(coalesce(s.tags,'{}') || coalesce($12::text[],'{}')) AS x),
             updated_at     = now()
           WHERE s.id = $1::uuid`,
          [
            survivorId, loser.email, loser.phone, loser.first_name, loser.last_name,
            loser.company_id, loser.address_street, loser.address_city, loser.address_state,
            loser.address_zip, loser.dob, loser.tags ?? null,
          ],
        );

        // BF_SERVER_MERGE_SECONDARY_v1 - keep the loser's distinct email/phone as secondary
        // contact info (runs AFTER the coalesce fill, so it compares against the now-current
        // primary). Fills an empty secondary slot; if both slots are full it notes the overflow.
        await client.query(
          `UPDATE contacts s SET
             secondary_email = CASE
               WHEN nullif(trim($2),'') IS NOT NULL
                AND lower(trim($2)) <> lower(coalesce(s.email,''))
                AND coalesce(nullif(trim(s.secondary_email),''),'') = ''
               THEN trim($2) ELSE s.secondary_email END,
             secondary_phone = CASE
               WHEN nullif(trim($3),'') IS NOT NULL
                AND regexp_replace(trim($3),'\D','','g') <> regexp_replace(coalesce(s.phone,''),'\D','','g')
                AND coalesce(nullif(trim(s.secondary_phone),''),'') = ''
               THEN trim($3) ELSE s.secondary_phone END,
             updated_at = now()
           WHERE s.id = $1::uuid`,
          [survivorId, loser.email, loser.phone],
        );
        // BF_SERVER_MERGE_NOTES_COLUMN_FIX_v1 - removed overflow-note UPDATE; contacts has no notes column (aborted merge tx -> 500).

        // BF_SERVER_MERGE_MSGS_REPOINT_v1 - explicitly re-point SMS/messages to the survivor so
        // the SMS tab (which threads by a live contact_id) shows the merged conversation. Belt-and-
        // suspenders in case the generic contact_id sweep skips this table.
        await client.query(
          `UPDATE communications_messages SET contact_id = $1::uuid WHERE contact_id = $2::uuid`,
          [survivorId, loserId],
        );

        // Archive the loser with a pointer, and snapshot it so a bad merge is recoverable.
        await client.query(
          `UPDATE contacts
              SET merged_into_id = $1::uuid, merged_at = now(),
                  status = 'archived', updated_at = now()
            WHERE id = $2::uuid`,
          [survivorId, loserId],
        );

        await client.query(
          `INSERT INTO contact_merges (silo, survivor_id, loser_id, moved, loser_snapshot, merged_by)
           VALUES ($1, $2::uuid, $3::uuid, $4::jsonb, $5::jsonb, $6::uuid)`,
          [silo, survivorId, loserId, JSON.stringify(summary),
           JSON.stringify({ contact: loser, dropped }),
           req.user?.id ?? req.user?.userId ?? null],
        );
      }

      // BF_SERVER_v856_CRM_UNIFY - the values staff picked on the side-by-side screen (each must be on one of the records),
      // then, for the unified merge, the losers are deleted (contact_merges keeps their snapshot). A loser
      // something still points at stays archived instead.
      const choices = pickFieldChoices(CONTACT_MERGE_FIELDS, [survivor, ...loserRows], req.body?.fields);
      if (choices.length) {
        await client.query(
          `UPDATE contacts SET ${choices.map(([k], i) => `"${k}" = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1::uuid`,
          [survivorId, ...choices.map(([, v]) => v)],
        );
        // A chosen email / phone from a loser was also kept as the secondary one above: keep the survivor's own instead.
        await client.query(
          `UPDATE contacts SET
             secondary_email = CASE WHEN lower(btrim(coalesce(secondary_email, ''))) = lower(btrim(coalesce(email, '')))
                                    THEN CASE WHEN lower(btrim(coalesce($2, ''))) <> lower(btrim(coalesce(email, ''))) THEN nullif(btrim($2), '') END
                                    ELSE secondary_email END,
             secondary_phone = CASE WHEN regexp_replace(coalesce(secondary_phone, ''), '[^0-9]', '', 'g') = regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')
                                    THEN CASE WHEN regexp_replace(coalesce($3, ''), '[^0-9]', '', 'g') <> regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') THEN nullif(btrim($3), '') END
                                    ELSE secondary_phone END
           WHERE id = $1::uuid`,
          [survivorId, survivor.email ?? null, survivor.phone ?? null],
        );
      }
      if (req.body?.deleteLosers === true) {
        for (const loserId of loserIds) {
          await client.query("SAVEPOINT bf_merge_delete");
          try {
            await client.query(`DELETE FROM contacts WHERE id = $1::uuid AND merged_into_id = $2::uuid`, [loserId, survivorId]);
            await client.query("RELEASE SAVEPOINT bf_merge_delete");
          } catch (delErr: any) {
            await client.query("ROLLBACK TO SAVEPOINT bf_merge_delete");
            console.warn("[contact-merge] loser kept archived (still referenced)", { loserId, message: delErr?.message });
          }
        }
      }

      if (dryRun) {
        await client.query("ROLLBACK");
        return res.json({ ok: true, data: { dryRun: true, survivorId, loserIds, wouldMove: summary } });
      }

      await client.query("COMMIT");
      console.log("[contact-merge] merged", { survivorId, loserIds, moved: summary });
      return res.json({ ok: true, data: { survivorId, loserIds, moved: summary } });
    } catch (err: any) {
      await client.query("ROLLBACK").catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/crm/contactMerge.ts:341", undefined));
      console.error("[contact-merge] failed", { survivorId, loserIds, message: err?.message });
      // BF_SERVER_v856_CRM_UNIFY - guard failures are the caller's to fix (409), not a server fault.
      const guard = /archived|already-merged|not found in this silo/.test(String(err?.message ?? ""));
      return res.status(guard ? 409 : 500).json({ ok: false, error: err?.message ?? "merge_failed" });
    } finally {
      client.release();
    }
}

router.post("/merge", safeHandler(mergeContactsHandler)); // BF_SERVER_v856_CRM_UNIFY

export default router;
