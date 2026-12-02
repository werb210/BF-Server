// BF_SERVER_LENDER_DIRECTORY_v1 - matching applications against the directory, and learning from what lenders did.
import { extractMatchInputs } from "../../services/lenderMatchCache.js";
import { toBucketId } from "../applications/productCategoryChange.js";
import { normalizeRegion } from "./regions.js";
import { productsForBucket, search, type DirectoryQuery, type Match } from "./match.js";
import { loadDirectory } from "./store.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

const KEEP = 150; // matches kept per application

/** The search an application stands for: country, state/province, amount, product, revenue, time in business, industry. */
export function queryForApplication(app: { metadata: any; requested_amount: any; product_category?: string | null }): DirectoryQuery {
  const meta = (app.metadata && typeof app.metadata === "object") ? app.metadata : {};
  const i = extractMatchInputs(app);
  const region = normalizeRegion(
    meta.business?.province ?? meta.business?.state ?? meta.company?.state ?? meta.company?.address_state ?? meta.company?.province
    ?? meta.province ?? meta.state ?? meta.kyc?.province ?? meta.kyc?.state ?? i.province ?? null,
  );
  const buckets = (i.productCategories?.length ? i.productCategories : i.productCategory ? [i.productCategory] : [])
    .map((b: string) => toBucketId(b)).filter(Boolean) as string[];
  const products = [...new Set(buckets.flatMap((b) => productsForBucket(b)))];
  const credit = Number(meta.creditScore ?? meta.credit_score ?? meta.kyc?.creditScore ?? NaN);
  return {
    country: (region?.country ?? i.country ?? null) as DirectoryQuery["country"],
    region: region?.code ?? null,
    products,
    amount: i.requestedAmount ?? null,
    annualRevenue: i.revenue ?? null,
    timeInBusinessMonths: i.timeInBusiness ?? null,
    creditScore: Number.isFinite(credit) && credit > 250 ? credit : null,
    industry: i.industry ?? (typeof meta.business?.industry === "string" ? meta.business.industry : null),
  };
}

export function matchRow(m: Match) {
  const l = m.lender;
  return {
    lender_id: l.lender_id, company: l.company, type: l.type, country: l.country, hq_state: l.hq_state, website: l.website,
    accepts_broker_deals: l.accepts_broker_deals, broker_submission: l.broker_submission, broker_submission_contact: l.broker_submission_contact,
    contact: { name: l.main_contact_name, title: l.main_contact_title, email: l.main_contact_email, phone: l.main_contact_phone },
    application_url: l.application_url, bf_portal_lender_id: l.bf_portal_lender_id, lends_in: l.lends_in, occ_1194_eligible: l.occ_1194_eligible ?? null,
    products: m.products.map((p) => ({ product: p.product, min_amount: p.min_amount, max_amount: p.max_amount, currency: p.currency,
      min_credit_score: p.min_credit_score, min_time_in_business_months: p.min_time_in_business_months, min_annual_revenue: p.min_annual_revenue,
      rate_from: p.rate_from, rate_to: p.rate_to, rate_type: p.rate_type, time_to_fund_days: p.time_to_fund_days })),
    score: m.score, reasons: m.reasons,
  };
}

/** Match one application, store the result, and note which lenders are new since the last match. */
export async function matchApplication(db: Q, applicationId: string): Promise<{ inputs: DirectoryQuery; total: number; matches: ReturnType<typeof matchRow>[]; new_lender_ids: string[]; computed_at: string } | null> {
  const a = await db.query(`SELECT id, metadata, requested_amount, product_category FROM applications WHERE id::text = $1::text`, [applicationId]);
  if (!a.rows[0]) return null;
  const inputs = queryForApplication(a.rows[0]);
  const { lenders, outcomes } = await loadDirectory(db);
  const all = search(lenders, inputs, outcomes);
  const matches = all.slice(0, KEEP).map(matchRow);
  const prev = await db.query(`SELECT matches FROM lender_directory_matches WHERE application_id = $1`, [applicationId]);
  const before = new Set<string>(((prev.rows[0]?.matches as any[]) ?? []).map((m) => m.lender_id));
  const fresh = prev.rows[0] ? matches.filter((m) => !before.has(m.lender_id)).map((m) => m.lender_id) : [];
  const r = await db.query(
    `INSERT INTO lender_directory_matches (application_id, inputs, matches, total, new_lender_ids, computed_at)
     VALUES ($1, $2::jsonb, $3::jsonb, $4, $5::text[], now())
     ON CONFLICT (application_id) DO UPDATE SET inputs = EXCLUDED.inputs, matches = EXCLUDED.matches, total = EXCLUDED.total,
       new_lender_ids = CASE WHEN cardinality(EXCLUDED.new_lender_ids) > 0 THEN EXCLUDED.new_lender_ids ELSE lender_directory_matches.new_lender_ids END,
       computed_at = now()
     RETURNING computed_at::text AS computed_at, new_lender_ids`,
    [applicationId, JSON.stringify(inputs), JSON.stringify(matches), all.length, fresh],
  );
  return { inputs, total: all.length, matches, new_lender_ids: r.rows[0]?.new_lender_ids ?? fresh, computed_at: r.rows[0]?.computed_at };
}

/** Open applications whose match is missing, older than a day, or older than their last change. */
export async function matchStaleApplications(db: Q, limit = 40): Promise<number> {
  const r = await db.query(
    `SELECT a.id::text AS id FROM applications a
       LEFT JOIN lender_directory_matches m ON m.application_id = a.id::text
      WHERE COALESCE(a.silo, 'BF') = 'BF'
        AND upper(COALESCE(a.pipeline_state, '')) NOT IN ('FUNDED', 'DECLINED', 'CLOSED', 'LOST', 'ARCHIVED', 'WITHDRAWN', 'DRAFT')
        AND (a.requested_amount IS NOT NULL OR a.product_category IS NOT NULL)
        AND (m.application_id IS NULL OR m.computed_at < now() - interval '1 day' OR m.computed_at < a.updated_at)
      ORDER BY m.computed_at NULLS FIRST LIMIT $1`, [limit]);
  let n = 0;
  for (const row of r.rows) {
    try { await matchApplication(db, row.id); n++; }
    catch (err) { console.warn("[lender-directory] match failed", { applicationId: row.id, message: (err as Error)?.message }); }
  }
  return n;
}

const OUTCOME_OF: Record<string, string> = {
  submitted: "submitted", sent: "submitted", delivered: "submitted", pending: "submitted",
  declined: "declined", rejected: "declined", denied: "declined",
  approved: "approved", accepted: "approved", offer: "approved",
  funded: "funded",
};

/** Copy what Boreal's lenders did with each file onto the matching directory lender (linked by bf_portal_lender_id). */
export async function syncOutcomesFromSubmissions(db: Q): Promise<number> {
  const r = await db.query(
    `SELECT s.id, s.application_id, lower(s.status) AS status, s.failure_reason, d.lender_id,
            a.product_category, a.requested_amount::float8 AS amount, a.metadata
       FROM lender_submissions s
       JOIN lender_directory d ON d.bf_portal_lender_id = s.lender_id
       LEFT JOIN applications a ON a.id::text = s.application_id::text
       LEFT JOIN lender_directory_outcomes o ON o.submission_id = s.id::text
      WHERE s.updated_at > now() - interval '120 days'
        AND (o.id IS NULL OR s.updated_at > o.created_at)
      ORDER BY s.updated_at LIMIT 500`);
  let n = 0;
  for (const s of r.rows) {
    const outcome = OUTCOME_OF[String(s.status)] ?? null;
    if (!outcome) continue;
    const region = queryForApplication({ metadata: s.metadata, requested_amount: s.amount, product_category: s.product_category }).region;
    const product = productsForBucket(toBucketId(s.product_category))[0] ?? null;
    const w = await db.query(
      `INSERT INTO lender_directory_outcomes (lender_id, application_id, submission_id, product, amount, region, outcome, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (submission_id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, created_at = now()`,
      [s.lender_id, String(s.application_id), String(s.id), product, s.amount, region, outcome, s.failure_reason ?? null]);
    n += w.rowCount ?? 0;
  }
  return n;
}
