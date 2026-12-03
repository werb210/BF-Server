// BF_SERVER_LENDER_DIRECTORY_v1 - proposed changes. Research batches, new workbook versions and lenders' own updates
// are compared with the directory and stored as changes (new lender, new product, or only the fields that differ).
// Nothing is written to the directory until someone accepts the change.
import { cleanLender, cleanProduct, clearDirectoryCache, LENDER_COLS, PRODUCT_COLS } from "./store.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
type Row = Record<string, unknown>;

const same = (a0: unknown, b0: unknown): boolean => {
  const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);
  const a = day(a0), b = day(b0);
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify([...((a as any[]) ?? [])].sort()) === JSON.stringify([...((b as any[]) ?? [])].sort());
  if (a === null || a === undefined || a === "") return b === null || b === undefined || b === "";
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
  return String(a) === String(b);
};

/** Only the fields the incoming row sets and that differ from the current row (a blank incoming value never erases). */
export function changedFields(current: Row | null, incoming: Row, cols: readonly string[]): { before: Row; after: Row } {
  const before: Row = {}; const after: Row = {};
  for (const c of cols) {
    const v = incoming[c];
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) continue;
    if (current && same(current[c], v)) continue;
    after[c] = v; const was = current ? current[c] ?? null : null; before[c] = was instanceof Date ? was.toISOString().slice(0, 10) : was;
  }
  return { before, after };
}

export type ProposalInput = {
  source: "research" | "import" | "lender" | "staff"; title?: string | null; submitted_name?: string | null; submitted_email?: string | null;
  created_by?: string | null; lenders?: Row[]; products?: Row[];
};

/** Compare incoming rows with the directory and store the differences as one change set. */
export async function proposeChanges(db: Q, input: ProposalInput): Promise<{ set_id: string | null; changes: number; unchanged: number; skipped: number }> {
  const L = (input.lenders ?? []).map(cleanLender);
  // BF_SERVER_LENDER_DIRECTORY_REMOVE_PRODUCT_v1 - a product row with "remove": true proposes deleting that product
  // (e.g. a guessed "term loan" on an equipment lessor). Nothing is deleted until the change is accepted.
  const isRemove = (r: Row) => r?.remove === true || ["true", "yes", "1"].includes(String(r?.remove ?? "").toLowerCase());
  const removals = (input.products ?? []).filter(isRemove).map((r) => ({ lender_id: String(r.lender_id ?? "").trim(), product: String(r.product ?? "").trim().toUpperCase(), source_url: r.source_url ?? null }))
    .filter((r) => r.lender_id && r.product);
  const P = (input.products ?? []).filter((r) => !isRemove(r)).map(cleanProduct);
  const skipped = L.filter((x) => !x).length + P.filter((x) => !x).length;
  const lenders = L.filter(Boolean) as Row[];
  const products = P.filter(Boolean) as Row[];
  const ids = [...new Set([...lenders, ...products, ...removals].map((r) => String(r.lender_id)))];
  if (!ids.length) return { set_id: null, changes: 0, unchanged: 0, skipped };
  const curL = new Map<string, Row>((await db.query(`SELECT * FROM lender_directory WHERE lender_id = ANY($1::text[])`, [ids])).rows.map((r) => [r.lender_id, r]));
  const curP = new Map<string, Row>((await db.query(`SELECT * FROM lender_directory_products WHERE lender_id = ANY($1::text[])`, [ids])).rows.map((r) => [`${r.lender_id}|${r.product}`, r]));
  const incomingNames = new Map(lenders.map((l) => [String(l.lender_id), String(l.company)]));
  const changes: Row[] = [];
  let unchanged = 0;
  for (const l of lenders) {
    const cur = curL.get(String(l.lender_id)) ?? null;
    const { before, after } = changedFields(cur, l, ["company", ...LENDER_COLS]);
    if (!Object.keys(after).length) { unchanged++; continue; }
    changes.push({ lender_id: l.lender_id, company: l.company, kind: cur ? "update_lender" : "new_lender", product: null, before, after,
      source_url: String(l.source_urls ?? "").split(/\s+/)[0] || null });
  }
  for (const p of products) {
    const id = String(p.lender_id);
    if (!curL.has(id) && !incomingNames.has(id)) continue; // a product for a lender nobody has proposed
    const cur = curP.get(`${id}|${p.product}`) ?? null;
    const { before, after } = changedFields(cur, p, PRODUCT_COLS);
    if (!Object.keys(after).length && cur) { unchanged++; continue; }
    changes.push({ lender_id: id, company: incomingNames.get(id) ?? curL.get(id)?.company ?? null, kind: cur ? "update_product" : "new_product",
      product: p.product, before, after, source_url: p.source_url ?? null });
  }
  for (const r of removals) {
    const cur = curP.get(`${r.lender_id}|${r.product}`);
    if (!cur) { unchanged++; continue; }
    changes.push({ lender_id: r.lender_id, company: curL.get(r.lender_id)?.company ?? null, kind: "remove_product", product: r.product,
      before: { min_amount: cur.min_amount ?? null, max_amount: cur.max_amount ?? null }, after: { removed: true }, source_url: r.source_url });
  }
  if (!changes.length) return { set_id: null, changes: 0, unchanged, skipped };
  const set = await db.query(
    `INSERT INTO lender_directory_change_sets (source, title, submitted_name, submitted_email, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id`,
    [input.source, input.title ?? null, input.submitted_name ?? null, input.submitted_email ?? null, input.created_by ?? null]);
  const setId = set.rows[0].id as string;
  await db.query(
    `INSERT INTO lender_directory_changes (set_id, lender_id, company, kind, product, before, after, source_url)
     SELECT $1::uuid, x.lender_id, x.company, x.kind, x.product, x.before, x.after, x.source_url
       FROM jsonb_to_recordset($2::jsonb) AS x(lender_id text, company text, kind text, product text, before jsonb, after jsonb, source_url text)`,
    [setId, JSON.stringify(changes)]);
  return { set_id: setId, changes: changes.length, unchanged, skipped };
}

const ident = (c: string) => { if (!/^[a-z0-9_]+$/.test(c)) throw new Error("bad column"); return c; };

/** Accept changes: write them to the directory. New products for a lender still pending are applied after it. */
export async function applyChanges(db: Q, ids: string[], userId: string | null): Promise<{ applied: number; failed: number }> {
  const r = await db.query(
    `SELECT id::text AS id, lender_id, kind, product, after FROM lender_directory_changes WHERE id = ANY($1::uuid[]) AND status = 'pending'
      ORDER BY CASE kind WHEN 'new_lender' THEN 0 WHEN 'update_lender' THEN 1 ELSE 2 END, created_at`, [ids]);
  let applied = 0, failed = 0;
  for (const c of r.rows) {
    const after = (c.after ?? {}) as Row;
    try {
      if (c.kind === "new_lender") {
        const cols = Object.keys(after).filter((k) => ["company", ...LENDER_COLS].includes(k as any)).map(ident);
        await db.query(
          `INSERT INTO lender_directory (lender_id, ${cols.join(", ")})
           SELECT $1, ${cols.map((k) => "x." + k).join(", ")} FROM jsonb_populate_record(NULL::lender_directory, $2::jsonb) x
           ON CONFLICT (lender_id) DO UPDATE SET ${cols.map((k) => `${k} = EXCLUDED.${k}`).join(", ")}, updated_at = now()`,
          [c.lender_id, JSON.stringify(after)]);
      } else if (c.kind === "update_lender") {
        const cols = Object.keys(after).filter((k) => ["company", ...LENDER_COLS].includes(k as any)).map(ident);
        if (cols.length) await db.query(
          `UPDATE lender_directory d SET ${cols.map((k) => `${k} = x.${k}`).join(", ")}, updated_at = now()
             FROM jsonb_populate_record(NULL::lender_directory, $2::jsonb) x WHERE d.lender_id = $1`, [c.lender_id, JSON.stringify(after)]);
      } else if (c.kind === "remove_product") {
        await db.query(`DELETE FROM lender_directory_products WHERE lender_id = $1 AND product = $2`, [c.lender_id, c.product]);
      } else {
        const cols = Object.keys(after).filter((k) => (PRODUCT_COLS as readonly string[]).includes(k)).map(ident);
        await db.query(
          `INSERT INTO lender_directory_products (lender_id, product${cols.map((k) => ", " + k).join("")})
           SELECT $1, $2${cols.map((k) => ", x." + k).join("")} FROM jsonb_populate_record(NULL::lender_directory_products, $3::jsonb) x
           ON CONFLICT (lender_id, product) DO ${cols.length ? "UPDATE SET " + cols.map((k) => `${k} = EXCLUDED.${k}`).join(", ") : "NOTHING"}`,
          [c.lender_id, c.product, JSON.stringify(after)]);
      }
      await db.query(`UPDATE lender_directory_changes SET status = 'applied', reviewed_by = $2, reviewed_at = now() WHERE id = $1::uuid`, [c.id, userId]);
      applied++;
    } catch (err) {
      failed++;
      console.warn("[lender-directory] change failed", { id: c.id, message: (err as Error)?.message });
    }
  }
  clearDirectoryCache();
  return { applied, failed };
}

export async function rejectChanges(db: Q, ids: string[], userId: string | null): Promise<number> {
  const r = await db.query(`UPDATE lender_directory_changes SET status = 'rejected', reviewed_by = $2, reviewed_at = now() WHERE id = ANY($1::uuid[]) AND status = 'pending'`, [ids, userId]);
  return r.rowCount ?? 0;
}
