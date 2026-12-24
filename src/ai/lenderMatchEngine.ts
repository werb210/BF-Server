// BF_LENDER_MATCH_v42 — Block 42-A — geography fix + portal-compatible LenderMatch shape.
//
// The previous version of this file always excluded any applicant who had a
// province set whenever the product was US-only, which was the inverse of the
// intended rule. The real rule is: if the product's country gate is "BOTH",
// always pass; otherwise the applicant's country must equal the product's
// country. (Province is informational, not a gate.)
//
// We also enrich the return shape so the staff portal LendersTab can render
// without further joins: id (= lender_product_id), lenderId, lenderName,
// productName, productCategory, matchPercent, reasoning, plus the upstream
// submission status if there is one.
import { runQuery } from "../db.js";
import { normalizeToPercent, scoreAmountFit, type PrequalInput } from "./scoringEngine.js";
import { productCategoryLabel, toBucketId } from "../modules/applications/productCategoryChange.js"; // BF_SERVER_v887_PRODUCT_LABELS
import { fundsUpTo, knockouts, type FileFigures, type MatchRules } from "../lenderRules/rules.js"; // BF_SERVER_v940_LENDER_PRODUCT_RULES

// BF_SERVER_v887_LENDER_MATCH_FIX - bumped when the match row shape or scoring changes, so lists cached in an older
// shape are recalculated when the Lenders tab opens instead of showing old numbers.
export const MATCH_VERSION = 940; // v940: lender product knock-out rules

type ProductRow = {
  product_id: string;
  lender_id: string;
  lender_name: string;
  product_name: string;
  product_category: string | null;
  country: string | null;
  active: boolean;
  min_amount: number | null;
  max_amount: number | null;
  submission_method: string | null;
  match_rules: MatchRules | null; // BF_SERVER_v940_LENDER_PRODUCT_RULES
};

export type LenderMatch = {
  id: string;
  lenderId: string;
  lenderName: string;
  productName: string;
  productCategory: string | null;
  productCategoryLabel: string; // BF_SERVER_v887_PRODUCT_LABELS - plain words for productCategory
  matchPercent: number;
  reasoning: string;
  submissionMethod: string | null;
  // BF_LENDERS_TAB_FIX_v55_SERVER — surface funding range so the portal
  // can render dedicated columns. Sourced from lender_product_requirements
  // (already aggregated via min/max in the SQL query above).
  amountMin: number | null;
  amountMax: number | null;
  matchVersion: number; // BF_SERVER_v887_LENDER_MATCH_FIX
  fundsUpTo: number | null; // BF_SERVER_v940_LENDER_PRODUCT_RULES - lender funds up to N x monthly revenue
  /** BF_SERVER_LENDER_TRACK_RECORD_v1 - files of this kind sent to the lender in the last 2 years, and how many got an offer. */
  trackRecord?: { sent: number; offered: number } | null;
};

/** BF_SERVER_LENDER_TRACK_RECORD_v1 - per lender: files of this product category sent in the last 2 years, and offers made on them. */
export async function lenderTrackRecord(category: string | null): Promise<Map<string, { sent: number; offered: number }>> {
  const out = new Map<string, { sent: number; offered: number }>();
  if (!category) return out;
  try {
    const { rows } = await runQuery<{ lender_id: string; sent: number; offered: number }>(
      `WITH sent AS (
         SELECT DISTINCT s.lender_id, s.application_id FROM lender_submissions s JOIN applications a ON a.id = s.application_id
          WHERE a.product_category = $1 AND s.lender_id IS NOT NULL AND s.created_at > now() - interval '2 years')
       SELECT sent.lender_id, count(*)::int AS sent,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM offers o WHERE o.lender_id::text = sent.lender_id AND o.application_id = sent.application_id))::int AS offered
         FROM sent GROUP BY sent.lender_id`, [category]);
    for (const r of rows) out.set(String(r.lender_id), { sent: Number(r.sent) || 0, offered: Number(r.offered) || 0 });
  } catch (err: any) {
    console.warn("[lender-match] track record failed", { category, message: err?.message });
  }
  return out;
}
/** At least this many similar files before the track record moves the score. */
export const TRACK_RECORD_MIN = 3;

/** A product the file was hidden from, and why (BF_SERVER_v940_LENDER_PRODUCT_RULES). */
export type ExcludedProduct = { id: string; lenderName: string; productName: string; reasons: string[] };

function geographyAllows(productCountry: string | null, applicantCountry: PrequalInput["country"]): boolean {
  if (!productCountry || productCountry === "BOTH") return true;
  if (!applicantCountry) return true; // applicant country unknown — be permissive
  return productCountry === applicantCountry;
}

export async function matchLenders(input: PrequalInput, figures?: FileFigures | null): Promise<LenderMatch[]> {
  return (await matchLendersDetailed(input, figures)).matches;
}

export async function matchLendersDetailed(input: PrequalInput, figures?: FileFigures | null): Promise<{ matches: LenderMatch[]; excluded: ExcludedProduct[] }> {
  const requestedAmount = input.requestedAmount ?? null;
  const { rows: productRows } = await runQuery<ProductRow>(
    `select lp.id                       as product_id,
            lp.lender_id                as lender_id,
            l.name                      as lender_name,
            lp.name                     as product_name,
            lp.category::text           as product_category,
            lp.country                  as country,
            lp.active                   as active,
            -- BF_SERVER_v887_LENDER_MATCH_FIX - amount_min/amount_max are what the Lender product editor saves;
            -- min_amount/max_amount are the older columns and only fill a gap.
            coalesce(lp.amount_min, lp.min_amount)  as min_amount,
            coalesce(lp.amount_max, lp.max_amount)  as max_amount,
            l.submission_method         as submission_method,
            lp.match_rules              as match_rules
       from lender_products lp
       join lenders          l   on l.id = lp.lender_id
  left join lender_product_requirements lpr on lpr.lender_product_id = lp.id
      where lp.active = true
        and coalesce(l.active, true) = true
   group by lp.id, lp.lender_id, l.name, lp.name, lp.category, lp.country, lp.active, l.submission_method, lp.match_rules
   order by lp.updated_at desc`
  );

  // BF_SERVER_BLOCK_v210_LENDER_CATEGORY_ALIAS_AND_OCR_AUDIT_v1 - toBucketId (product category aliases) now
  // lives with the category labels in productCategoryChange.ts (v887) so the labels can use it too.
  // BF_SERVER_LENDER_MATCH_DUAL_v1 — match against the full set of wanted
  // categories (closing-cost companions carry TERM+LOC); fall back to the single
  // productCategory when no multi-category set is present.
  const wantedSource = (input.productCategories && input.productCategories.length)
    ? input.productCategories
    : (input.productCategory ? [input.productCategory] : []);
  const wantedBuckets = new Set(wantedSource.map((c) => toBucketId(c)).filter(Boolean));

  const rows = productRows as ProductRow[];

  const filtered = rows.filter((row: ProductRow) => {
    if (!geographyAllows(row.country, input.country ?? null)) return false;
    if (requestedAmount && row.min_amount && requestedAmount < Number(row.min_amount)) return false;
    if (requestedAmount && row.max_amount && requestedAmount > Number(row.max_amount)) return false;
    if (wantedBuckets.size) {
      const rowBucket = toBucketId(row.product_category);
      if (!wantedBuckets.has(rowBucket)) return false;
    }
    return true;
  });

  // BF_SERVER_v940_LENDER_PRODUCT_RULES - a product whose rules the file breaks is not shown to that lender.
  const excluded: ExcludedProduct[] = [];
  const allowed = figures ? filtered.filter((row) => {
    const reasons = knockouts(row.match_rules, figures);
    if (!reasons.length) return true;
    excluded.push({ id: row.product_id, lenderName: row.lender_name, productName: row.product_name, reasons });
    return false;
  }) : filtered;

  const record = await lenderTrackRecord(input.productCategory ?? null);
  const matches = allowed
    .map((row): LenderMatch => {
      const minN = row.min_amount === null || row.min_amount === undefined ? null : Number(row.min_amount);
      // A maximum of 0 is how an empty box was sometimes saved: treat it as "no maximum on file".
      const maxN = row.max_amount === null || row.max_amount === undefined || Number(row.max_amount) <= 0 ? null : Number(row.max_amount);
      const amountScore   = scoreAmountFit(requestedAmount, minN, maxN);
      const maturityScore = input.timeInBusiness && input.timeInBusiness >= 24 ? 0.9 : 0.65;
      const revenueScore  = input.revenue && input.revenue >= 120000 ? 0.9 : 0.6;
      // A request above what the lender funds on this revenue is a weaker fit (the lender may fund less).
      const capFit        = figures && requestedAmount ? (() => { const u = fundsUpTo(row.match_rules, figures); return u !== null && requestedAmount > u ? 0.5 : 1; })() : 1;
      const fit           = (amountScore * 0.5 + maturityScore * 0.25 + revenueScore * 0.25) * capFit;
      // BF_SERVER_LENDER_TRACK_RECORD_v1 - how often this lender made an offer on files like this one (smoothed); a fifth of the score once 3+ were sent.
      const tr            = record.get(String(row.lender_id)) ?? null;
      const aggregate     = tr && tr.sent >= TRACK_RECORD_MIN ? fit * 0.8 + ((tr.offered + 1) / (tr.sent + 2)) * 0.2 : fit;
      const minText       = minN ? `$${minN.toLocaleString("en-CA")}` : "no minimum";
      const maxText       = maxN ? `$${maxN.toLocaleString("en-CA")}` : "no maximum";
      // BF_SERVER_v887_LENDER_MATCH_FIX - say what the score is built from, in plain words.
      const upTo = figures ? fundsUpTo(row.match_rules, figures) : null;
      const reasoning = [
        minN === null && maxN === null ? "No amount range on file for this product" : `Amount range ${minText} to ${maxText}`,
        ...(upTo !== null ? [`funds up to $${upTo.toLocaleString("en-CA")} on this file's revenue`] : []),
        input.timeInBusiness == null ? "time in business not given" : `${Math.round(input.timeInBusiness)} months in business`,
        input.revenue == null ? "annual revenue not given" : `annual revenue about $${Math.round(input.revenue).toLocaleString("en-CA")}`,
        ...(tr && tr.sent ? [`offered on ${tr.offered} of ${tr.sent} similar file${tr.sent === 1 ? "" : "s"} we sent`] : []),
      ].join("; ") + ".";
      return {
        id:               row.product_id,
        lenderId:         row.lender_id,
        lenderName:       row.lender_name,
        productName:      row.product_name,
        productCategory:  row.product_category,
        productCategoryLabel: productCategoryLabel(row.product_category),
        matchPercent:     normalizeToPercent(aggregate),
        reasoning,
        submissionMethod: row.submission_method,
        // BF_LENDERS_TAB_FIX_v55_SERVER
        amountMin:        minN,
        amountMax:        maxN,
        matchVersion:     MATCH_VERSION,
        fundsUpTo:        upTo,
        trackRecord:      tr,
      };
    })
    .sort((a: LenderMatch, b: LenderMatch) => b.matchPercent - a.matchPercent);
  return { matches, excluded };
}
