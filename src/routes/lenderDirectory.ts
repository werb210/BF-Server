// BF_SERVER_LENDER_DIRECTORY_v1 (Todd 2026-12-02) - the US and Canadian lender directory.
//   Staff (Admin, Staff):
//     GET  /api/lender-directory/search            any mix of filters; ?format=csv downloads the whole list
//     GET  /api/lender-directory/facets            counts for the filter menus, last import
//     GET  /api/lender-directory/lenders/:id       one lender, its products, Boreal's track record with it, its update link
//     GET  /api/lender-directory/applications/:id/matches   (?refresh=1) the directory match for one application
//     POST /api/lender-directory/applications/:id/matches/seen
//     POST /api/lender-directory/outcomes          { lender_id, application_id?, product?, amount?, outcome, reason? }
//     POST /api/lender-directory/lenders/:id/add-to-bf   copy the lender into Boreal's own lender list
//     POST /api/lender-directory/proposals         { title?, source?, lenders[], products[] } -> a change set to review
//     GET  /api/lender-directory/changes           ?status=pending  proposed changes, grouped by set
//     POST /api/lender-directory/changes/apply     { ids[] } (Admin)    POST /changes/reject { ids[] } (Admin)
//   Admin:
//     POST /api/lender-directory/import            { lenders[], products[], file_name?, final? } straight in (first load)
//   Public (a lender, from the link we send):
//     GET  /api/lender-directory/public/:token     the lender's current criteria
//     POST /api/lender-directory/public/:token     { name, email, lender{}, products[] } -> a change set to review
import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { auth, requireAuthorization } from "../middleware/auth.js";
import { ROLES } from "../auth/roles.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { pool } from "../db.js";
import { search, productsForBucket, type DirectoryQuery } from "../modules/lenderDirectory/match.js";
import { importBatch, loadDirectory } from "../modules/lenderDirectory/store.js";
import { queryForApplication, matchApplication, matchRow } from "../modules/lenderDirectory/applications.js";
import { applyChanges, proposeChanges, rejectChanges } from "../modules/lenderDirectory/proposals.js";
import { mergeLenders, removeLenders } from "../modules/lenderDirectory/mergeRemove.js";
import { normalizeRegion } from "../modules/lenderDirectory/regions.js";
import { toBucketId } from "../modules/applications/productCategoryChange.js";

const router = Router();
const staff = [auth, requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF] })];
const adminOnly = [auth, requireAuthorization({ roles: [ROLES.ADMIN] })];
const userId = (req: any): string | null => String(req.user?.userId ?? req.user?.id ?? "") || null;
const list = (v: unknown): string[] => String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const numOrNull = (v: unknown): number | null => { const n = Number(String(v ?? "").replace(/[$,\s]/g, "")); return String(v ?? "").trim() && Number.isFinite(n) ? n : null; };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Query string -> search. Product accepts Boreal buckets (EQUIPMENT_FINANCE) or directory codes (SBA_7A). */
export function queryFromParams(p: Record<string, unknown>): DirectoryQuery {
  const region = normalizeRegion(p.region);
  const country = String(p.country ?? "").toUpperCase();
  const products = [...new Set(list(p.product).flatMap((x) => productsForBucket(toBucketId(x) ?? x)))];
  return {
    q: String(p.q ?? "").trim() || null,
    country: country === "US" || country === "CA" ? country : region?.country ?? null,
    region: region?.code ?? null,
    products,
    types: list(p.type),
    broker: list(p.broker),
    amount: numOrNull(p.amount), creditScore: numOrNull(p.credit), timeInBusinessMonths: numOrNull(p.tib), annualRevenue: numOrNull(p.revenue),
    industry: String(p.industry ?? "").trim() || null,
    inBf: String(p.in_bf ?? "") === "1",
    occ: list(p.occ),
  };
}

const csvCell = (v: unknown) => { const s = v === null || v === undefined ? "" : Array.isArray(v) ? v.join(" ") : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

router.get("/search", ...staff, safeHandler(async (req: any, res: any) => {
  const query = queryFromParams(req.query ?? {});
  const { lenders, outcomes } = await loadDirectory(pool);
  const all = search(lenders, query, outcomes);
  if (String(req.query?.format ?? "") === "csv") {
    const head = ["company", "type", "country", "hq_state", "lends_in", "accepts_broker_deals", "products", "min_amount", "max_amount",
      "website", "contact_name", "contact_title", "contact_email", "contact_phone", "broker_submission", "broker_submission_contact", "occ_1194_eligible", "charter_class", "score", "lender_id"];
    const lines = [head.join(",")];
    for (const m of all) {
      const l = m.lender;
      const mins = m.products.map((p) => p.min_amount).filter((x): x is number => x != null);
      const maxs = m.products.map((p) => p.max_amount).filter((x): x is number => x != null);
      lines.push([l.company, l.type, l.country, l.hq_state, l.lends_in, l.accepts_broker_deals, m.products.map((p) => p.product).join(" "),
        mins.length ? Math.min(...mins) : "", maxs.length ? Math.max(...maxs) : "", l.website, l.main_contact_name, l.main_contact_title,
        l.main_contact_email, l.main_contact_phone, l.broker_submission, l.broker_submission_contact, l.occ_1194_eligible, l.charter_class ?? null, m.score, l.lender_id].map(csvCell).join(","));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="lenders-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(lines.join("\n"));
  }
  const limit = Math.min(200, Math.max(1, Number(req.query?.limit) || 50));
  const offset = Math.max(0, Number(req.query?.offset) || 0);
  const byType: Record<string, number> = {}; const byBroker: Record<string, number> = {};
  for (const m of all) {
    byType[m.lender.type ?? "unknown"] = (byType[m.lender.type ?? "unknown"] ?? 0) + 1;
    byBroker[m.lender.accepts_broker_deals ?? "unknown"] = (byBroker[m.lender.accepts_broker_deals ?? "unknown"] ?? 0) + 1;
  }
  res.json({ total: all.length, query, by_type: byType, by_broker: byBroker, rows: all.slice(offset, offset + limit).map(matchRow) });
}));

router.get("/facets", ...staff, safeHandler(async (_req: any, res: any) => {
  const { lenders } = await loadDirectory(pool);
  const types: Record<string, number> = {}; const products: Record<string, number> = {}; const countries: Record<string, number> = {}; const broker: Record<string, number> = {}; const occ: Record<string, number> = {};
  for (const l of lenders) {
    types[l.type ?? "unknown"] = (types[l.type ?? "unknown"] ?? 0) + 1;
    countries[l.country ?? "unknown"] = (countries[l.country ?? "unknown"] ?? 0) + 1;
    broker[l.accepts_broker_deals ?? "unknown"] = (broker[l.accepts_broker_deals ?? "unknown"] ?? 0) + 1;
    if (l.occ_1194_eligible) occ[l.occ_1194_eligible] = (occ[l.occ_1194_eligible] ?? 0) + 1;
    for (const p of new Set(l.products.map((x) => x.product))) products[p] = (products[p] ?? 0) + 1;
  }
  const last = await pool.query(`SELECT file_name, lenders, products, created_at FROM lender_directory_imports ORDER BY created_at DESC LIMIT 1`);
  const pending = await pool.query(`SELECT count(*)::int AS n FROM lender_directory_changes WHERE status = 'pending'`);
  res.json({ total: lenders.length, types, products, countries, broker, occ, last_import: last.rows[0] ?? null, pending_changes: pending.rows[0]?.n ?? 0 });
}));

function secret(): string { return String(process.env.LENDER_DIRECTORY_LINK_SECRET || process.env.JWT_SECRET || ""); }
export function updateToken(lenderId: string): string {
  const id = Buffer.from(lenderId, "utf8").toString("base64url");
  const sig = createHmac("sha256", secret()).update("lender-directory:" + lenderId).digest("base64url").slice(0, 32);
  return `${id}.${sig}`;
}
export function lenderFromToken(token: string): string | null {
  const [id, sig] = String(token ?? "").split(".");
  if (!id || !sig || !secret()) return null;
  let lenderId = "";
  try { lenderId = Buffer.from(id, "base64url").toString("utf8"); } catch { return null; }
  const want = updateToken(lenderId).split(".")[1]!;
  const a = Buffer.from(sig); const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b) ? lenderId : null;
}
const updateUrl = (lenderId: string) => `${String(process.env.LENDER_UPDATE_PAGE_URL || "https://www.boreal.financial/lender-criteria")}?t=${encodeURIComponent(updateToken(lenderId))}`;

router.get("/lenders/:id", ...staff, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  const l = await pool.query(`SELECT * FROM lender_directory WHERE lender_id = $1`, [id]);
  if (!l.rows[0]) return res.status(404).json({ error: "not_found" });
  const [p, o, c] = await Promise.all([
    pool.query(`SELECT * FROM lender_directory_products WHERE lender_id = $1 ORDER BY product`, [id]),
    pool.query(`SELECT o.*, a.name AS application_name FROM lender_directory_outcomes o LEFT JOIN applications a ON a.id::text = o.application_id
                 WHERE o.lender_id = $1 ORDER BY o.created_at DESC LIMIT 100`, [id]),
    pool.query(`SELECT id::text AS id, kind, product, before, after, source_url, created_at FROM lender_directory_changes WHERE lender_id = $1 AND status = 'pending' ORDER BY created_at`, [id]),
  ]);
  res.json({ lender: l.rows[0], products: p.rows, outcomes: o.rows, pending_changes: c.rows, update_url: updateUrl(id) });
}));

// Key order differs once stored as jsonb, so compare with sorted keys.
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

router.get("/applications/:id/matches", ...staff, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  const refresh = String(req.query?.refresh ?? "") === "1";
  if (!refresh) {
    const c = await pool.query(`SELECT inputs, matches, total, new_lender_ids, computed_at::text AS computed_at, seen_at FROM lender_directory_matches WHERE application_id = $1 AND computed_at > now() - interval '1 day'`, [id]);
    // BF_SERVER_LENDER_DIRECTORY_REMATCH_v1 (Todd 2026-12-03: product changed to Equipment Finance, directory still
    // showed term-loan lenders) - the stored match is used only while the file still asks for the same thing.
    if (c.rows[0]) {
      const app = await pool.query(`SELECT metadata, requested_amount, product_category FROM applications WHERE id::text = $1::text`, [id]);
      const same = app.rows[0] && canon(queryForApplication(app.rows[0])) === canon(c.rows[0].inputs);
      if (same) return res.json({ cached: true, ...c.rows[0] });
    }
  }
  const r = await matchApplication(pool, id);
  if (!r) return res.status(404).json({ error: "application_not_found" });
  res.json({ cached: false, ...r });
}));

router.post("/applications/:id/matches/seen", ...staff, safeHandler(async (req: any, res: any) => {
  await pool.query(`UPDATE lender_directory_matches SET seen_at = now(), new_lender_ids = '{}' WHERE application_id = $1`, [String(req.params.id)]);
  res.json({ ok: true });
}));

const OUTCOMES = new Set(["submitted", "declined", "approved", "funded", "no_response"]);
router.post("/outcomes", ...staff, safeHandler(async (req: any, res: any) => {
  const b = req.body ?? {};
  const lenderId = String(b.lender_id ?? ""); const outcome = String(b.outcome ?? "");
  if (!lenderId || !OUTCOMES.has(outcome)) return res.status(400).json({ error: "lender_id_and_outcome_required" });
  const r = await pool.query(
    `INSERT INTO lender_directory_outcomes (lender_id, application_id, product, amount, region, outcome, reason, created_by)
     SELECT lender_id, $2, $3, $4, $5, $6, $7, $8 FROM lender_directory WHERE lender_id = $1 RETURNING id::text AS id`,
    [lenderId, b.application_id ? String(b.application_id) : null, b.product ? String(b.product).toUpperCase() : null, numOrNull(b.amount),
      normalizeRegion(b.region)?.code ?? null, outcome, b.reason ? String(b.reason).slice(0, 1000) : null, userId(req)]);
  if (!r.rows[0]) return res.status(404).json({ error: "lender_not_found" });
  (await import("../modules/lenderDirectory/store.js")).clearDirectoryCache();
  res.json({ ok: true, id: r.rows[0].id });
}));

router.post("/lenders/:id/add-to-bf", ...staff, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  const d = (await pool.query(`SELECT * FROM lender_directory WHERE lender_id = $1`, [id])).rows[0];
  if (!d) return res.status(404).json({ error: "not_found" });
  if (d.bf_portal_lender_id && UUID.test(d.bf_portal_lender_id)) {
    const ex = await pool.query(`SELECT id::text AS id FROM lenders WHERE id = $1::uuid`, [d.bf_portal_lender_id]);
    if (ex.rows[0]) return res.json({ ok: true, lender_id: ex.rows[0].id, existed: true });
  }
  const email = d.broker_submission_contact && /@/.test(d.broker_submission_contact) ? d.broker_submission_contact : d.main_contact_email;
  const r = await pool.query(
    `INSERT INTO lenders (id, name, website, country, region, contact_name, contact_email, contact_phone, submission_method, submission_email,
                          application_url, internal_notes, silo, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'email', $8, $9, $10, 'BF', now(), now()) RETURNING id::text AS id`,
    [d.company, d.website, d.country === "US" || d.country === "CA" ? d.country : "BOTH", d.hq_state, d.main_contact_name, d.main_contact_email,
      d.main_contact_phone, email ?? null, d.application_url, "Added from the lender directory (" + id + ")."]);
  await pool.query(`UPDATE lender_directory SET bf_portal_lender_id = $2, updated_at = now() WHERE lender_id = $1`, [id, r.rows[0].id]);
  (await import("../modules/lenderDirectory/store.js")).clearDirectoryCache();
  res.json({ ok: true, lender_id: r.rows[0].id, existed: false });
}));

router.post("/proposals", ...staff, safeHandler(async (req: any, res: any) => {
  const b = req.body ?? {};
  const source = ["research", "import", "staff"].includes(String(b.source)) ? String(b.source) : "research";
  if (!Array.isArray(b.lenders) && !Array.isArray(b.products)) return res.status(400).json({ error: "lenders_or_products_required" });
  if ((b.lenders?.length ?? 0) + (b.products?.length ?? 0) > 5000) return res.status(413).json({ error: "batch_too_large", message: "Send at most 5,000 rows per call." });
  const r = await proposeChanges(pool, { source: source as any, title: b.title ? String(b.title).slice(0, 200) : null, created_by: userId(req),
    lenders: b.lenders ?? [], products: b.products ?? [] });
  res.json({ ok: true, ...r });
}));

// BF_SERVER_LENDER_DIRECTORY_BATCHES_v1 - the review screen lists every waiting batch with its size (a research run
// can send thousands of changes), loads one batch's changes when opened, and "Accept all" works on the whole batch.
router.get("/change-sets", ...staff, safeHandler(async (_req: any, res: any) => {
  const r = await pool.query(
    `SELECT s.id::text AS set_id, s.source, s.title, s.submitted_name, s.submitted_email, s.created_at, count(*)::int AS pending,
            count(*) FILTER (WHERE c.kind = 'new_lender')::int AS new_lenders, count(*) FILTER (WHERE c.kind = 'update_lender')::int AS lender_updates,
            count(*) FILTER (WHERE c.kind IN ('new_product','update_product','remove_product'))::int AS product_changes
       FROM lender_directory_change_sets s JOIN lender_directory_changes c ON c.set_id = s.id
      WHERE c.status = 'pending' GROUP BY s.id ORDER BY s.created_at`);
  res.json({ rows: r.rows, total: r.rows.reduce((n: number, x: any) => n + x.pending, 0) });
}));

router.get("/changes", ...staff, safeHandler(async (req: any, res: any) => {
  const status = ["pending", "applied", "rejected"].includes(String(req.query?.status)) ? String(req.query.status) : "pending";
  const setId = UUID.test(String(req.query?.set_id ?? "")) ? String(req.query.set_id) : null;
  const limit = Math.min(2000, Math.max(1, Number(req.query?.limit) || 2000));
  const r = await pool.query(
    `SELECT c.id::text AS id, c.set_id::text AS set_id, c.lender_id, c.company, c.kind, c.product, c.before, c.after, c.source_url, c.status,
            c.created_at, s.source, s.title, s.submitted_name, s.submitted_email
       FROM lender_directory_changes c JOIN lender_directory_change_sets s ON s.id = c.set_id
      WHERE c.status = $1 AND ($2::uuid IS NULL OR c.set_id = $2::uuid) ORDER BY c.created_at DESC, c.company LIMIT $3`, [status, setId, limit]);
  res.json({ rows: r.rows });
}));

const idList = (v: unknown): string[] => (Array.isArray(v) ? v : []).map(String).filter((x) => UUID.test(x)).slice(0, 5000);

/** ids, or every pending change in the given batches. */
async function changeIds(body: any): Promise<string[]> {
  const sets = (Array.isArray(body?.set_ids) ? body.set_ids : []).map(String).filter((x: string) => UUID.test(x));
  if (!sets.length) return idList(body?.ids);
  const r = await pool.query(`SELECT id::text AS id FROM lender_directory_changes WHERE status = 'pending' AND set_id = ANY($1::uuid[])`, [sets]);
  return r.rows.map((x: any) => x.id);
}

router.post("/changes/apply", ...adminOnly, safeHandler(async (req: any, res: any) => {
  const ids = await changeIds(req.body);
  if (!ids.length) return res.status(400).json({ error: "ids_required" });
  res.json({ ok: true, ...(await applyChanges(pool, ids, userId(req))) });
}));
router.post("/changes/reject", ...adminOnly, safeHandler(async (req: any, res: any) => {
  const ids = await changeIds(req.body);
  if (!ids.length) return res.status(400).json({ error: "ids_required" });
  res.json({ ok: true, rejected: await rejectChanges(pool, ids, userId(req)) });
}));

// BF_SERVER_LENDER_DIRECTORY_MERGE_REMOVE_v1 - fold duplicates into one row; take out rows that are not lenders we use.
//   POST /api/lender-directory/lenders/merge   { pairs: [{ keep, remove }] }
//   POST /api/lender-directory/lenders/remove  { ids: [], reason }
router.post("/lenders/merge", ...adminOnly, safeHandler(async (req: any, res: any) => {
  const pairs = (Array.isArray(req.body?.pairs) ? req.body.pairs : []).slice(0, 500)
    .map((p: any) => ({ keep: String(p?.keep ?? "").trim(), remove: String(p?.remove ?? "").trim() }));
  if (!pairs.length) return res.status(400).json({ error: "pairs_required" });
  const results = await mergeLenders(pairs, userId(req));
  res.json({ ok: true, merged: results.filter((r) => r.ok).length, results });
}));
router.post("/lenders/remove", ...adminOnly, safeHandler(async (req: any, res: any) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map((x: any) => String(x ?? "").trim()).filter(Boolean))].slice(0, 500) as string[];
  if (!ids.length) return res.status(400).json({ error: "ids_required" });
  const reason = String(req.body?.reason ?? "").trim().slice(0, 1000) || null;
  const results = await removeLenders(ids, reason, userId(req));
  res.json({ ok: true, removed: results.filter((r) => r.ok).length, results });
}));

router.post("/import", ...adminOnly, safeHandler(async (req: any, res: any) => {
  const b = req.body ?? {};
  const lenders = Array.isArray(b.lenders) ? b.lenders : []; const products = Array.isArray(b.products) ? b.products : [];
  if (lenders.length + products.length > 5000) return res.status(413).json({ error: "batch_too_large", message: "Send at most 5,000 rows per call." });
  const r = await importBatch(pool, lenders, products);
  if (b.final) {
    const counts = await pool.query(`SELECT (SELECT count(*) FROM lender_directory)::int AS l, (SELECT count(*) FROM lender_directory_products)::int AS p`);
    await pool.query(`INSERT INTO lender_directory_imports (file_name, lenders, products, created_by) VALUES ($1, $2, $3, $4)`,
      [b.file_name ? String(b.file_name).slice(0, 200) : null, counts.rows[0].l, counts.rows[0].p, userId(req)]);
  }
  res.json({ ok: true, ...r });
}));

// ---------- public: a lender keeps its own criteria up to date ----------
router.get("/public/:token", safeHandler(async (req: any, res: any) => {
  const id = lenderFromToken(req.params.token);
  if (!id) return res.status(404).json({ error: "link_not_valid" });
  const l = await pool.query(`SELECT lender_id, company, country, hq_state, website, lends_in, accepts_broker_deals, broker_submission, broker_submission_contact,
                                     main_contact_name, main_contact_title, main_contact_email, main_contact_phone, application_url FROM lender_directory WHERE lender_id = $1`, [id]);
  if (!l.rows[0]) return res.status(404).json({ error: "link_not_valid" });
  const p = await pool.query(`SELECT product, min_amount, max_amount, currency, lends_in, min_credit_score, min_time_in_business_months, min_annual_revenue,
                                     industries_excluded, term_months_min, term_months_max, time_to_fund_days FROM lender_directory_products WHERE lender_id = $1 ORDER BY product`, [id]);
  res.json({ lender: l.rows[0], products: p.rows });
}));

const PUBLIC_LENDER_FIELDS = ["website", "lends_in", "accepts_broker_deals", "broker_submission", "broker_submission_contact", "main_contact_name",
  "main_contact_title", "main_contact_email", "main_contact_phone", "application_url"];
const PUBLIC_PRODUCT_FIELDS = ["product", "min_amount", "max_amount", "currency", "lends_in", "min_credit_score", "min_time_in_business_months",
  "min_annual_revenue", "industries_excluded", "term_months_min", "term_months_max", "time_to_fund_days"];
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));

router.post("/public/:token", safeHandler(async (req: any, res: any) => {
  const id = lenderFromToken(req.params.token);
  if (!id) return res.status(404).json({ error: "link_not_valid" });
  const cur = (await pool.query(`SELECT company FROM lender_directory WHERE lender_id = $1`, [id])).rows[0];
  if (!cur) return res.status(404).json({ error: "link_not_valid" });
  const b = req.body ?? {};
  const name = String(b.name ?? "").trim().slice(0, 200); const email = String(b.email ?? "").trim().slice(0, 300);
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "name_and_email_required" });
  const products = (Array.isArray(b.products) ? b.products : []).slice(0, 40).map((p: any) => ({ ...pick(p, PUBLIC_PRODUCT_FIELDS), lender_id: id }));
  const r = await proposeChanges(pool, { source: "lender", title: `${cur.company}: update from ${name}`, submitted_name: name, submitted_email: email,
    lenders: [{ ...pick(b.lender, PUBLIC_LENDER_FIELDS), lender_id: id, company: cur.company }], products });
  res.json({ ok: true, changes: r.changes });
}));

export default router;
