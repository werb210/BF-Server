// BF_SERVER_LENDER_DIRECTORY_v1 - loading, importing and caching the lender directory.
// The whole directory (about 12,000 lenders) is held in memory for ten minutes, so a search is a filter over an array.
import { parseLendsIn } from "./regions.js";
import type { DirectoryLender, DirectoryProduct, Outcomes } from "./match.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

const TTL_MS = 10 * 60 * 1000;
let cache: { at: number; lenders: DirectoryLender[]; outcomes: Map<string, Outcomes> } | null = null;
export function clearDirectoryCache() { cache = null; }

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};
const int = (v: unknown): number | null => { const n = num(v); return n === null ? null : Math.round(n); };
const text = (v: unknown, max = 2000): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s || /^(np|n\/a|na|none|null|verify|see site|unknown)$/i.test(s)) return null;
  return s.slice(0, max);
};
const date = (v: unknown): string | null => {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  const s = String(v ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};
const BROKER = new Set(["yes", "no", "referral_only", "unknown"]);

export async function loadDirectory(db: Q, force = false): Promise<{ lenders: DirectoryLender[]; outcomes: Map<string, Outcomes> }> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache;
  const [l, p, o] = await Promise.all([
    db.query(`SELECT lender_id, company, country, type, hq_state, website, lends_in, accepts_broker_deals, broker_submission,
                     broker_submission_contact, broker_comp_published, main_contact_name, main_contact_title, main_contact_email,
                     main_contact_phone, application_url, sba_7a_count_12m, sba_504_count_12m, business_lending_musd::float8 AS business_lending_musd,
                     total_assets_musd::float8 AS total_assets_musd, research_basis, bf_portal_lender_id, last_verified::text AS last_verified, notes, occ_1194_eligible, charter_class
                FROM lender_directory`),
    db.query(`SELECT lender_id, product, min_amount::float8 AS min_amount, max_amount::float8 AS max_amount, currency, lends_in,
                     min_credit_score, min_time_in_business_months, min_annual_revenue::float8 AS min_annual_revenue, industries_excluded,
                     industries_focus, term_months_min, term_months_max, rate_from::float8 AS rate_from, rate_to::float8 AS rate_to,
                     rate_type, time_to_fund_days
                FROM lender_directory_products`),
    db.query(`SELECT lender_id, outcome, product, amount::float8 AS amount FROM lender_directory_outcomes`),
  ]);
  const byLender = new Map<string, DirectoryProduct[]>();
  for (const r of p.rows) {
    const list = byLender.get(r.lender_id) ?? [];
    list.push({ ...r, lends_in: r.lends_in ?? [] });
    byLender.set(r.lender_id, list);
  }
  const lenders: DirectoryLender[] = l.rows.map((r) => ({ ...r, lends_in: r.lends_in ?? [], products: byLender.get(r.lender_id) ?? [] }));
  const outcomes = new Map<string, Outcomes>();
  for (const r of o.rows) {
    const x = outcomes.get(r.lender_id) ?? { funded: 0, declined: 0, submitted: 0, declinedProducts: [], fundedMax: null };
    if (r.outcome === "funded" || r.outcome === "approved") { x.funded += r.outcome === "funded" ? 1 : 0; if (r.amount) x.fundedMax = Math.max(x.fundedMax ?? 0, r.amount); }
    if (r.outcome === "declined") { x.declined += 1; if (r.product) x.declinedProducts.push(r.product); }
    if (r.outcome === "submitted") x.submitted += 1;
    outcomes.set(r.lender_id, x);
  }
  cache = { at: Date.now(), lenders, outcomes };
  return cache;
}

export const LENDER_COLS = ["company", "country", "type", "hq_state", "website", "fdic_cert", "ncua_charter", "regulator_id", "total_assets_musd",
  "business_lending_musd", "sba_7a_count_12m", "sba_504_count_12m", "lends_in", "accepts_broker_deals", "broker_acceptance_source",
  "broker_submission", "broker_submission_contact", "broker_comp_published", "main_contact_name", "main_contact_title", "main_contact_email",
  "main_contact_phone", "application_url", "last_verified", "source_urls", "notes", "crm_silos", "bf_portal_lender_id", "research_basis", "occ_1194_eligible", "charter_class"] as const;

// BF_SERVER_LENDER_DIRECTORY_PGI_v1 - OCC Interpretive Letter 1194 eligibility to sell PGI.
const OCC = new Set(["yes", "maybe", "state_licence"]);

export function cleanLender(r: Record<string, unknown>): Record<string, unknown> | null {
  const id = text(r.lender_id, 120);
  const company = text(r.company, 300);
  if (!id || !company) return null;
  const broker = String(r.accepts_broker_deals ?? "").trim().toLowerCase();
  const country = String(r.country ?? "").trim().toUpperCase();
  return {
    lender_id: id, company,
    country: country === "US" || country === "CA" ? country : null,
    type: text(r.type, 60), hq_state: text(r.hq_state, 10)?.toUpperCase() ?? null, website: text(r.website, 500),
    fdic_cert: text(r.fdic_cert, 40), ncua_charter: text(r.ncua_charter, 40), regulator_id: text(r.regulator_id, 80),
    total_assets_musd: num(r.total_assets_musd), business_lending_musd: num(r.business_lending_musd),
    sba_7a_count_12m: int(r.sba_7a_count_12m), sba_504_count_12m: int(r.sba_504_count_12m),
    lends_in: parseLendsIn(r.lends_in),
    accepts_broker_deals: BROKER.has(broker) ? broker : broker ? "unknown" : null,
    broker_acceptance_source: text(r.broker_acceptance_source, 120), broker_submission: text(r.broker_submission, 300),
    broker_submission_contact: text(r.broker_submission_contact, 500), broker_comp_published: text(r.broker_comp_published, 300),
    main_contact_name: text(r.main_contact_name, 200), main_contact_title: text(r.main_contact_title, 200),
    main_contact_email: text(r.main_contact_email, 300), main_contact_phone: text(r.main_contact_phone, 60),
    application_url: text(r.application_url, 500), last_verified: date(r.last_verified), source_urls: text(r.source_urls, 4000),
    notes: text(r.notes, 4000), crm_silos: text(r.crm_silos, 60), bf_portal_lender_id: text(r.bf_portal_lender_id, 120),
    research_basis: text(r.research_basis, 60),
    charter_class: text(r.charter_class, 40),
    occ_1194_eligible: OCC.has(String(r.occ_1194_eligible ?? "").trim().toLowerCase()) ? String(r.occ_1194_eligible).trim().toLowerCase() : null,
  };
}

export const PRODUCT_COLS = ["min_amount", "max_amount", "currency", "lends_in", "min_credit_score", "min_time_in_business_months", "min_annual_revenue",
  "industries_excluded", "industries_focus", "collateral_required", "personal_guarantee_required", "term_months_min", "term_months_max",
  "rate_from", "rate_to", "rate_type", "time_to_fund_days", "last_verified", "source_url"] as const;

export function cleanProduct(r: Record<string, unknown>): Record<string, unknown> | null {
  const id = text(r.lender_id, 120);
  const product = text(r.product, 60)?.toUpperCase().replace(/[\s-]+/g, "_");
  if (!id || !product) return null;
  const cur = String(r.currency ?? "").trim().toUpperCase();
  return {
    lender_id: id, product,
    min_amount: num(r.min_amount), max_amount: num(r.max_amount), currency: cur === "USD" || cur === "CAD" ? cur : null,
    lends_in: parseLendsIn(r.lends_in), min_credit_score: int(r.min_credit_score),
    min_time_in_business_months: int(r.min_time_in_business_months), min_annual_revenue: num(r.min_annual_revenue),
    industries_excluded: text(r.industries_excluded, 2000), industries_focus: text(r.industries_focus, 2000),
    collateral_required: text(r.collateral_required, 40), personal_guarantee_required: text(r.personal_guarantee_required, 40),
    term_months_min: int(r.term_months_min), term_months_max: int(r.term_months_max), rate_from: num(r.rate_from), rate_to: num(r.rate_to),
    rate_type: text(r.rate_type, 40), time_to_fund_days: int(r.time_to_fund_days), last_verified: date(r.last_verified), source_url: text(r.source_url, 1000),
  };
}

/** Upsert a batch of lender rows (by lender_id) and product rows (by lender_id + product). Returns counts written. */
export async function importBatch(db: Q, lenders: Record<string, unknown>[], products: Record<string, unknown>[]): Promise<{ lenders: number; products: number; skipped: number }> {
  let skipped = 0;
  const L = lenders.map(cleanLender).filter((x): x is Record<string, unknown> => { if (!x) skipped++; return !!x; });
  const P = products.map(cleanProduct).filter((x): x is Record<string, unknown> => { if (!x) skipped++; return !!x; });
  if (L.length) {
    const cols = ["lender_id", ...LENDER_COLS];
    await db.query(
      `INSERT INTO lender_directory (${cols.join(", ")}, imported_at, updated_at)
       SELECT ${cols.join(", ")}, now(), now() FROM jsonb_populate_recordset(NULL::lender_directory, $1::jsonb)
       ON CONFLICT (lender_id) DO UPDATE SET ${LENDER_COLS.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}, updated_at = now()`,
      [JSON.stringify(L)],
    );
  }
  let written = 0;
  if (P.length) {
    const cols = ["lender_id", "product", ...PRODUCT_COLS];
    // De-duplicate within the batch (one row per lender + product, the last wins), and skip rows for unknown lenders.
    const uniq = [...new Map(P.map((p) => [`${p.lender_id}|${p.product}`, p])).values()];
    const r = await db.query(
      `INSERT INTO lender_directory_products (${cols.join(", ")})
       SELECT ${cols.map((c) => "x." + c).join(", ")} FROM jsonb_populate_recordset(NULL::lender_directory_products, $1::jsonb) x
         JOIN lender_directory l ON l.lender_id = x.lender_id
       ON CONFLICT (lender_id, product) DO UPDATE SET ${PRODUCT_COLS.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}`,
      [JSON.stringify(uniq)],
    );
    written = r.rowCount ?? uniq.length;
    skipped += uniq.length - written + (P.length - uniq.length);
  }
  clearDirectoryCache();
  return { lenders: L.length, products: written, skipped };
}
