// BF_SERVER_LENDER_DIRECTORY_FIT_v1 - a US term-loan search must not show Canadian-only products, brokers, or put
// equipment lessors' "term loans" ahead of real term lenders.
import { describe, expect, it } from "vitest";
import { search, type DirectoryLender, type DirectoryProduct } from "../match.js";

const product = (p: Partial<DirectoryProduct> & { product: string }): DirectoryProduct => ({
  min_amount: null, max_amount: null, currency: null, lends_in: [], min_credit_score: null, min_time_in_business_months: null,
  min_annual_revenue: null, industries_excluded: null, industries_focus: null, rate_from: null, rate_to: null, rate_type: null, time_to_fund_days: null,
  ...p,
} as DirectoryProduct);
const lender = (l: Partial<DirectoryLender> & { lender_id: string; company: string }): DirectoryLender => ({
  country: "US", type: "non_bank", hq_state: null, website: null, lends_in: [], accepts_broker_deals: "yes", broker_submission: null,
  broker_submission_contact: null, broker_comp_published: null, main_contact_name: null, main_contact_title: null, main_contact_email: null,
  main_contact_phone: null, application_url: null, sba_7a_count_12m: null, sba_504_count_12m: null, business_lending_musd: null,
  total_assets_musd: null, research_basis: "website", bf_portal_lender_id: null, last_verified: null, notes: null, products: [], ...l,
} as DirectoryLender);

const lenders = [
  // Lends in both countries, but its term loan is Canadian only, in CAD.
  lender({ lender_id: "accord", company: "Accord", country: "CA", type: "leasing_company", lends_in: ["NATIONAL_BOTH"],
    products: [product({ product: "TERM_LOAN", min_amount: 10000, max_amount: 250000, currency: "CAD", lends_in: ["NATIONAL_CA"] }),
               product({ product: "FACTORING", currency: "CAD", lends_in: ["NATIONAL_BOTH"] })] }),
  // Canadian, no product area, CAD.
  lender({ lender_id: "cadonly", company: "Prairie Term", country: "CA", lends_in: ["NATIONAL_BOTH"], products: [product({ product: "TERM_LOAN", currency: "CAD" })] }),
  lender({ lender_id: "broker", company: "Some Broker", type: "broker", lends_in: ["NATIONAL_US"], products: [product({ product: "TERM_LOAN", currency: "USD" })] }),
  lender({ lender_id: "lessor", company: "Equipment Lessor", type: "leasing_company", lends_in: ["NATIONAL_US"], products: [product({ product: "TERM_LOAN", min_amount: 10000, max_amount: 250000, currency: "USD" })] }),
  lender({ lender_id: "term", company: "Real Term Lender", type: "non_bank", lends_in: ["NATIONAL_US"], products: [product({ product: "TERM_LOAN", min_amount: 10000, max_amount: 500000, currency: "USD" })] }),
];

describe("lender directory fit", () => {
  it("a US term-loan search keeps US term lenders only, real term lenders first", () => {
    const ids = search(lenders, { country: "US", products: ["TERM_LOAN"], amount: 100000 }).map((m) => m.lender.lender_id);
    expect(ids).toEqual(["term", "lessor"]);
  });
  it("the Canadian lender still shows for a Canadian term loan, and for US factoring", () => {
    expect(search(lenders, { country: "CA", products: ["TERM_LOAN"] }).map((m) => m.lender.lender_id).sort()).toEqual(["accord", "cadonly"]);
    expect(search(lenders, { country: "US", products: ["FACTORING"] }).map((m) => m.lender.lender_id)).toEqual(["accord"]);
  });
  it("brokers appear only when asked for by type", () => {
    expect(search(lenders, { types: ["broker"] }).map((m) => m.lender.lender_id)).toEqual(["broker"]);
  });
  it("says why an equipment lessor ranks low for a term loan", () => {
    const lessor = search(lenders, { country: "US", products: ["TERM_LOAN"] }).find((m) => m.lender.lender_id === "lessor")!;
    expect(lessor.reasons).toContainEqual({ label: "Mainly an equipment lender", status: "unknown" });
  });
});
