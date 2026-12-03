// BF_SERVER_LENDER_DIRECTORY_v1 - which directory lenders fit a search or an application, and why.
// Pure functions: no database. A filter only removes a lender when the lender's own data says it doesn't fit;
// where the data is missing the lender stays in, marked "unknown", and ranks below lenders whose data is known.
import { regionCountry } from "./regions.js";

export type DirectoryProduct = {
  product: string; min_amount: number | null; max_amount: number | null; currency: string | null; lends_in: string[];
  min_credit_score: number | null; min_time_in_business_months: number | null; min_annual_revenue: number | null;
  industries_excluded: string | null; industries_focus: string | null; term_months_min: number | null; term_months_max: number | null;
  rate_from: number | null; rate_to: number | null; rate_type: string | null; time_to_fund_days: number | null;
};
export type DirectoryLender = {
  lender_id: string; company: string; country: string | null; type: string | null; hq_state: string | null; website: string | null;
  lends_in: string[]; accepts_broker_deals: string | null; broker_submission: string | null; broker_submission_contact: string | null;
  broker_comp_published: string | null; main_contact_name: string | null; main_contact_title: string | null;
  main_contact_email: string | null; main_contact_phone: string | null; application_url: string | null;
  sba_7a_count_12m: number | null; sba_504_count_12m: number | null; business_lending_musd: number | null;
  total_assets_musd: number | null; research_basis: string | null; bf_portal_lender_id: string | null; last_verified: string | null;
  notes: string | null; occ_1194_eligible?: string | null; charter_class?: string | null; products: DirectoryProduct[];
};
export type Outcomes = { funded: number; declined: number; submitted: number; declinedProducts: string[]; fundedMax: number | null };

export type DirectoryQuery = {
  q?: string | null;               // name contains
  country?: "US" | "CA" | null;
  region?: string | null;          // two-letter state / province code
  products?: string[];             // directory product codes (any of)
  types?: string[];                // lender types (any of)
  broker?: string[];               // accepts_broker_deals values to keep; empty = all except "no"
  amount?: number | null;
  creditScore?: number | null;
  timeInBusinessMonths?: number | null;
  annualRevenue?: number | null;
  industry?: string | null;
  inBf?: boolean;                  // only lenders already in Boreal's own lender list
  occ?: string[];                  // OCC IL 1194 PGI eligibility values to keep (yes / maybe / state_licence)
};

export type Reason = { label: string; status: "pass" | "unknown" | "fail" };
export type Match = { lender: DirectoryLender; products: DirectoryProduct[]; score: number; reasons: Reason[] };

// Boreal Financial's product buckets -> the directory's product codes.
export const BUCKET_TO_PRODUCTS: Record<string, string[]> = {
  TERM_LOAN: ["TERM_LOAN"],
  LINE_OF_CREDIT: ["LINE_OF_CREDIT"],
  EQUIPMENT_FINANCE: ["EQUIPMENT_FINANCE", "EQUIPMENT_LEASE", "FLEET_VEHICLE", "EQUIPMENT"],
  FACTORING: ["FACTORING"],
  PURCHASE_ORDER_FINANCE: ["PURCHASE_ORDER_FINANCE"],
  ASSET_BASED_LENDING: ["ASSET_BASED_LENDING", "ABL"],
  MERCHANT_CASH_ADVANCE: ["MERCHANT_CASH_ADVANCE", "REVENUE_BASED"],
  SBA_GOVERNMENT: ["SBA_7A", "SBA_504", "SBA_EXPRESS", "SBA_MICRO", "USDA_BI"],
  STARTUP_CAPITAL: ["STARTUP_CAPITAL"],
  MEDIA: ["MEDIA"],
  COMMERCIAL_REAL_ESTATE: ["CRE_PURCHASE", "CRE_REFINANCE", "CONSTRUCTION"],
};
export function productsForBucket(bucket: string | null | undefined): string[] {
  if (!bucket) return [];
  const up = String(bucket).toUpperCase();
  return BUCKET_TO_PRODUCTS[up] ?? [up];
}

const words = (s: string | null | undefined) => String(s ?? "").toLowerCase();
const money = (n: number) => "$" + Math.round(n).toLocaleString("en-US");

function coversRegion(lendsIn: string[], region: string, country: string | null): "yes" | "national" | "no" | "unknown" {
  if (!lendsIn.length) return "unknown";
  if (lendsIn.includes(region)) return "yes";
  if (lendsIn.includes("NATIONAL_BOTH")) return "national";
  if (country === "US" && lendsIn.includes("NATIONAL_US")) return "national";
  if (country === "CA" && lendsIn.includes("NATIONAL_CA")) return "national";
  return "no";
}

// BF_SERVER_LENDER_DIRECTORY_FIT_v1 (Todd 2026-12-02: "why am I looking at Canadian lenders who don't lend in the US and
// equipment finance companies?") - a product only counts for a country it lends in (its own lends_in first, then the
// lender's; with neither, its currency), brokers are not lenders, and an equipment lessor's "term loan" ranks last.
function coversCountry(lendsIn: string[], country: "US" | "CA"): boolean | null {
  if (!lendsIn.length) return null;
  if (lendsIn.includes("NATIONAL_BOTH") || lendsIn.includes("NATIONAL_" + country)) return true;
  return lendsIn.some((r) => regionCountry(r) === country);
}
function productInCountry(p: DirectoryProduct, lender: DirectoryLender, country: "US" | "CA"): boolean {
  const own = coversCountry(p.lends_in, country);
  if (own !== null) return own;
  const currency = String(p.currency ?? "").toUpperCase();
  if (currency === "CAD" && country === "US") return false;
  if (currency === "USD" && country === "CA") return false;
  return coversCountry(lender.lends_in, country) ?? (lender.country ? lender.country === country : true);
}
const NOT_LENDERS = new Set(["broker", "other", "non_lender"]);
const EQUIPMENT_TYPES = new Set(["leasing_company", "equipment_finance", "captive_finance", "factor"]);
const CASH_FLOW_PRODUCTS = new Set(["TERM_LOAN", "LINE_OF_CREDIT"]);

/** One lender against one query: the products that fit and the reasons, or null when the lender is ruled out. */
export function evaluate(lender: DirectoryLender, query: DirectoryQuery, outcomes?: Outcomes | null): Match | null {
  const reasons: Reason[] = [];
  let score = 0;
  if (query.q && !words(lender.company).includes(words(query.q).trim())) return null;
  if (query.inBf && !lender.bf_portal_lender_id) return null;
  if (query.occ?.length && !query.occ.includes(String(lender.occ_1194_eligible ?? ""))) return null;
  if (query.types?.length && !query.types.includes(String(lender.type ?? ""))) return null;
  if (!query.types?.length && NOT_LENDERS.has(String(lender.type ?? ""))) return null;

  // Broker deals.
  const broker = String(lender.accepts_broker_deals ?? "unknown") || "unknown";
  const allowed = query.broker?.length ? query.broker : ["yes", "referral_only", "unknown"];
  if (!allowed.includes(broker)) return null;
  if (broker === "yes") { score += 30; reasons.push({ label: "Takes broker deals", status: "pass" }); }
  else if (broker === "referral_only") { score += 14; reasons.push({ label: "Referrals only (no broker agreement)", status: "unknown" }); }
  else if (broker === "no") reasons.push({ label: "Does not take broker deals", status: "fail" });
  else { score += 6; reasons.push({ label: "Broker deals: unknown", status: "unknown" }); }

  // Country.
  const region = query.region ? String(query.region).toUpperCase() : null;
  const country = query.country ?? (region ? regionCountry(region) : null);
  const lendsNationalBoth = lender.lends_in.includes("NATIONAL_BOTH");
  if (country && lender.country && lender.country !== country && !lendsNationalBoth) return null;
  if (country && !lender.products.length && coversCountry(lender.lends_in, country) === false) return null;

  // Products: the lender's rows that are wanted (all of them when no product was asked for).
  let products = lender.products;
  if (query.products?.length) {
    products = products.filter((p) => query.products!.includes(p.product));
    if (!products.length) return null;
  }
  if (country && lender.products.length) {
    products = products.filter((p) => productInCountry(p, lender, country));
    if (!products.length) return null;
  }
  if (query.products?.length) {
    reasons.push({ label: "Offers " + [...new Set(products.map((p) => p.product.replace(/_/g, " ").toLowerCase()))].join(", "), status: "pass" });
    score += 10;
    if (EQUIPMENT_TYPES.has(String(lender.type ?? "")) && query.products.every((p) => CASH_FLOW_PRODUCTS.has(p))) {
      score -= 25; reasons.push({ label: lender.type === "factor" ? "Mainly a factoring company" : "Mainly an equipment lender", status: "unknown" });
    }
  }

  // Region: a product row's own lends_in wins over the lender's.
  if (region) {
    let best: "yes" | "national" | "no" | "unknown" = "no";
    const keep: DirectoryProduct[] = [];
    const rank = { yes: 3, national: 2, unknown: 1, no: 0 } as const;
    const lenderCover = coversRegion(lender.lends_in, region, country);
    for (const p of products.length ? products : [null]) {
      const c = p && p.lends_in.length ? coversRegion(p.lends_in, region, country) : lenderCover;
      if (c !== "no" && p) keep.push(p);
      if (rank[c] > rank[best]) best = c;
    }
    if (best === "unknown" && lender.hq_state && lender.hq_state.toUpperCase() === region) best = "yes";
    if (best === "no") return null;
    if (products.length) products = keep;
    if (best === "unknown") { reasons.push({ label: "Lending area not known", status: "unknown" }); }
    else {
      score += best === "yes" ? 15 : 11;
      reasons.push({ label: best === "yes" ? "Lends in " + region : "Lends nationally", status: "pass" });
    }
  }

  // The deal box, product by product: a known limit that fails removes that product.
  const checks: Array<{ key: keyof DirectoryProduct; have: number | null | undefined; label: (p: DirectoryProduct) => string; fails: (p: DirectoryProduct, v: number) => boolean }> = [
    { key: "max_amount", have: query.amount, label: (p) => "Amount " + (p.min_amount && p.max_amount ? money(p.min_amount) + "–" + money(p.max_amount) : p.max_amount ? "up to " + money(p.max_amount) : money(Number(p.min_amount)) + "+"),
      fails: (p, v) => (p.min_amount != null && v < p.min_amount) || (p.max_amount != null && v > p.max_amount) },
    { key: "min_credit_score", have: query.creditScore, label: (p) => "Credit score " + p.min_credit_score + "+", fails: (p, v) => p.min_credit_score != null && v < p.min_credit_score },
    { key: "min_time_in_business_months", have: query.timeInBusinessMonths, label: (p) => p.min_time_in_business_months + "+ months in business", fails: (p, v) => p.min_time_in_business_months != null && v < p.min_time_in_business_months },
    { key: "min_annual_revenue", have: query.annualRevenue, label: (p) => "Revenue " + money(Number(p.min_annual_revenue)) + "+", fails: (p, v) => p.min_annual_revenue != null && v < p.min_annual_revenue },
  ];
  for (const c of checks) {
    if (c.have == null || !products.length) continue;
    const known = products.filter((p) => c.key === "max_amount" ? (p.min_amount != null || p.max_amount != null) : p[c.key] != null);
    const fitting = products.filter((p) => !c.fails(p, Number(c.have)));
    if (!fitting.length) return null;
    products = fitting;
    const knownFit = known.find((p) => !c.fails(p, Number(c.have)));
    if (knownFit) { score += c.key === "max_amount" ? 15 : 5; reasons.push({ label: c.label(knownFit), status: "pass" }); }
    else reasons.push({ label: c.key === "max_amount" ? "Amount limits not known" : c.key === "min_credit_score" ? "Credit limit not known" : c.key === "min_time_in_business_months" ? "Time-in-business limit not known" : "Revenue limit not known", status: "unknown" });
  }
  if (query.amount != null && !products.length && query.products?.length) return null;

  // Industry.
  if (query.industry && products.length) {
    const ind = words(query.industry);
    const ok = products.filter((p) => !words(p.industries_excluded).split(/[,;]+/).some((x) => x.trim() && (ind.includes(x.trim()) || x.trim().includes(ind))));
    if (!ok.length) return null;
    products = ok;
    if (products.some((p) => words(p.industries_focus) && words(p.industries_focus).includes(ind))) { score += 5; reasons.push({ label: "Focuses on " + query.industry, status: "pass" }); }
  }

  // Track record from Boreal's own files.
  if (outcomes) {
    if (outcomes.funded) { score += Math.min(15, 8 + outcomes.funded * 2); reasons.push({ label: "Funded " + outcomes.funded + " Boreal file" + (outcomes.funded === 1 ? "" : "s"), status: "pass" }); }
    const wanted = query.products ?? [];
    if (outcomes.declined && wanted.some((p) => outcomes.declinedProducts.includes(p))) { score -= 10; reasons.push({ label: "Declined a Boreal file for this product", status: "unknown" }); }
  }
  if (lender.bf_portal_lender_id) { score += 5; reasons.push({ label: "In Boreal's lender list", status: "pass" }); }
  const basis = String(lender.research_basis ?? "");
  score += basis === "bf_portal" || basis === "website" ? 8 : basis === "general_knowledge" ? 4 : 0;
  if (query.products?.some((p) => p.startsWith("SBA_")) && (lender.sba_7a_count_12m || lender.sba_504_count_12m)) {
    score += 6; reasons.push({ label: "SBA loans in the last 12 months: " + ((lender.sba_7a_count_12m ?? 0) + (lender.sba_504_count_12m ?? 0)), status: "pass" });
  }
  return { lender, products, score: Math.max(0, Math.min(100, score)), reasons };
}

/** Every lender against a query, best first. */
export function search(lenders: DirectoryLender[], query: DirectoryQuery, outcomes?: Map<string, Outcomes>): Match[] {
  const out: Match[] = [];
  for (const l of lenders) {
    const m = evaluate(l, query, outcomes?.get(l.lender_id) ?? null);
    if (m) out.push(m);
  }
  return out.sort((a, b) => b.score - a.score || a.lender.company.localeCompare(b.lender.company));
}
