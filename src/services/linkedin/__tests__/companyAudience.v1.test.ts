// BF_SERVER_LINKEDIN_COMPANY_AUDIENCE_v1
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { companyKey, pushCompanyAudience } from "../companyAudience.js";
import { resetLinkedInTokenCacheForTests } from "../adsAuth.js";
import { resetVendorKeysForTests } from "../../../integrations/vendorKeys.js";

const ENV = ["PGI_ADS_ENABLED","PGI_AD_ACCOUNT_ID","LINKEDIN_ADS_CLIENT_ID", "LINKEDIN_ADS_CLIENT_SECRET", "LINKEDIN_ADS_REFRESH_TOKEN", "LINKEDIN_ADS_ACCOUNT_ID"];
beforeEach(() => { resetVendorKeysForTests(); resetLinkedInTokenCacheForTests(); Object.assign(process.env, { LINKEDIN_ADS_CLIENT_ID: "c", LINKEDIN_ADS_CLIENT_SECRET: "s", LINKEDIN_ADS_REFRESH_TOKEN: "r", LINKEDIN_ADS_ACCOUNT_ID: "507134640" }); });
afterEach(() => { for (const k of ENV) delete process.env[k]; });

describe("PGI banks and lenders company audience", () => {
  it("creates the company audience, adds new banks and removes ones no longer listed", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const http = async (url: string, init?: RequestInit) => {
      if (url.includes("accessToken")) return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }));
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/dmpSegments")) return new Response("{}", { status: 201, headers: { "x-restli-id": "urn:li:dmpSegment:900" } });
      return new Response("{}", { status: 200 });
    };
    process.env.PGI_ADS_ENABLED="true";
    process.env.PGI_AD_ACCOUNT_ID="507134640";
    const q: string[] = [];
    const db = { query: async (sql: string) => {
      q.push(sql);
      if (sql.includes("FROM linkedin_ads_connection")) return {rows:[{scopes:"r_ads rw_dmp_segments",accounts:[{id:"507134640"}]}]};
      if (sql.includes("SELECT segment_id FROM linkedin_audiences")) return { rows: [] };
      if (sql.includes("FROM linkedin_audience_companies")) return { rows: [{ company_key: "n:old bank", name: "Old Bank", domain: null }] };
      return { rows: [] };
    } };
    const r = await pushCompanyAudience(db, { http: http as any, sleep: async () => {}, list: async () => [{ name: "First Bank", domain: "firstbank.com" }, { name: "Prairie Credit Union", domain: null }] });
    expect(r).toMatchObject({ configured: true, segmentId: "900", created: true, total: 2, with_domain: 1, added: 2, removed: 1 });
    expect(calls[0]!.body).toMatchObject({ type: "COMPANY", account: "urn:li:sponsoredAccount:507134640" });
    const add = calls.find((c) => c.url.includes("/companies") && c.body.elements[0].action === "ADD")!;
    expect(add.body.elements[0]).toEqual({ action: "ADD", companyName: "First Bank", companyWebsiteDomain: "firstbank.com" });
    expect(calls.some((c) => c.url.includes("/companies") && c.body.elements[0].action === "REMOVE" && c.body.elements[0].companyName === "Old Bank")).toBe(true);
    expect(companyKey({ name: "First  Bank!", domain: null })).toBe("n:first bank");
  });
  it("does nothing until LinkedIn Ads is connected", async () => {
    delete process.env.LINKEDIN_ADS_REFRESH_TOKEN;
    const r = await pushCompanyAudience({ query: async () => ({ rows: [] }) }, { list: async () => [] });
    expect(r.configured).toBe(false);
  });
});
