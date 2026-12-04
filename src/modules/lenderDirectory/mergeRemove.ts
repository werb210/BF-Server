// BF_SERVER_LENDER_DIRECTORY_MERGE_REMOVE_v1 (Todd 2026-12-04) - fold a duplicate directory row into the row we keep,
// or take out rows that are not a source of capital for BF/KS and cannot sell PGI. Every row taken out is copied to
// lender_directory_removed first (row, products, reason, who) so it can be put back.
import { pool } from "../../db.js";
import { LENDER_COLS, clearDirectoryCache } from "./store.js";

type Result = { id: string; ok: boolean; error?: string };
const FILL = LENDER_COLS.filter((c) => c !== "company" && c !== "notes");
const ident = (c: string) => `"${c.replace(/"/g, "")}"`;

async function archive(c: any, row: any, action: string, mergedInto: string | null, reason: string | null, by: string | null) {
  const p = await c.query(`SELECT * FROM lender_directory_products WHERE lender_id = $1`, [row.lender_id]);
  await c.query(
    `INSERT INTO lender_directory_removed (lender_id, company, action, merged_into, reason, row_data, products, removed_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
    [row.lender_id, row.company, action, mergedInto, reason, JSON.stringify(row), JSON.stringify(p.rows), by]);
}

/** Merge `remove` into `keep`: keep's blank fields take remove's values, products and outcomes move over, notes record it. */
export async function mergeLenders(pairs: { keep: string; remove: string }[], by: string | null): Promise<Result[]> {
  const out: Result[] = [];
  for (const { keep, remove } of pairs) {
    if (!keep || !remove || keep === remove) { out.push({ id: remove, ok: false, error: "bad_pair" }); continue; }
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const r = await c.query(`SELECT * FROM lender_directory WHERE lender_id = ANY($1::text[]) FOR UPDATE`, [[keep, remove]]);
      const k = r.rows.find((x: any) => x.lender_id === keep), d = r.rows.find((x: any) => x.lender_id === remove);
      if (!k || !d) { await c.query("ROLLBACK"); out.push({ id: remove, ok: false, error: "not_found" }); continue; }
      await archive(c, d, "merged", keep, null, by);
      const sets = FILL.map((col) => `${ident(col)} = COALESCE(k.${ident(col)}, d.${ident(col)})`).join(", ");
      const note = `Merged duplicate ${d.company} (${d.lender_id}) on ${new Date().toISOString().slice(0, 10)}.`;
      await c.query(
        `UPDATE lender_directory k SET ${sets},
           notes = left(concat_ws(' ', NULLIF(k.notes, ''), $3::text, CASE WHEN d.notes IS NOT NULL AND d.notes <> '' AND d.notes <> COALESCE(k.notes, '') THEN 'Its notes: ' || d.notes END), 4000),
           updated_at = now()
          FROM lender_directory d WHERE k.lender_id = $1 AND d.lender_id = $2`, [keep, remove, note]);
      await c.query(
        `UPDATE lender_directory_products p SET lender_id = $1 WHERE p.lender_id = $2
           AND NOT EXISTS (SELECT 1 FROM lender_directory_products q WHERE q.lender_id = $1 AND q.product = p.product)`, [keep, remove]);
      await c.query(`UPDATE lender_directory_outcomes SET lender_id = $1 WHERE lender_id = $2`, [keep, remove]);
      await c.query(`UPDATE lender_directory_changes SET lender_id = $1 WHERE lender_id = $2 AND status = 'pending'`, [keep, remove]);
      await c.query(`DELETE FROM lender_directory WHERE lender_id = $1`, [remove]);
      await c.query("COMMIT");
      out.push({ id: remove, ok: true });
    } catch (e: any) {
      await c.query("ROLLBACK").catch(() => undefined); // swallow-ok: rollback after a failure already reported in results
      out.push({ id: remove, ok: false, error: String(e?.message ?? e) });
    } finally { c.release(); }
  }
  clearDirectoryCache();
  return out;
}

/** Take rows out of the directory, keeping a copy (with the reason) in lender_directory_removed. */
export async function removeLenders(ids: string[], reason: string | null, by: string | null): Promise<Result[]> {
  const out: Result[] = [];
  for (const id of ids) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const r = await c.query(`SELECT * FROM lender_directory WHERE lender_id = $1 FOR UPDATE`, [id]);
      if (!r.rows[0]) { await c.query("ROLLBACK"); out.push({ id, ok: false, error: "not_found" }); continue; }
      await archive(c, r.rows[0], "removed", null, reason, by);
      await c.query(`UPDATE lender_directory_changes SET status = 'rejected', reviewed_by = $2::uuid, reviewed_at = now() WHERE lender_id = $1 AND status = 'pending'`, [id, by]);
      await c.query(`DELETE FROM lender_directory WHERE lender_id = $1`, [id]);
      await c.query("COMMIT");
      out.push({ id, ok: true });
    } catch (e: any) {
      await c.query("ROLLBACK").catch(() => undefined); // swallow-ok: rollback after a failure already reported in results
      out.push({ id, ok: false, error: String(e?.message ?? e) });
    } finally { c.release(); }
  }
  clearDirectoryCache();
  return out;
}
