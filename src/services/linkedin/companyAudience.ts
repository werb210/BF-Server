import { permitted } from "../../pgi/ads.js";
// BF_SERVER_LINKEDIN_COMPANY_AUDIENCE_v1 (Todd 2026-12-09) - "PGI banks and lenders" as a LinkedIn company audience
// (Matched Audiences, company list): every lender and bank organization in the CRMs - Boreal Risk Management's
// (BI-Server, by service call) and the BI contacts and companies tagged lender or bank here - sent to one company
// segment on the ad account. No one's email is used. Ads can then target people at these companies by job title
// (e.g. commercial lending, credit). Building the audience is free; LinkedIn charges only when an ad runs.
// LinkedIn needs at least 300 matched companies before it will serve the audience.
import { accountUrn, adsAccountId, adsConnected, defaultHttp, liRest, type Http, type Q } from "./adsAuth.js";

export const companyAudienceKind = () => `pgi_lenders_${adsAccountId()}`;
export const COMPANY_AUDIENCE_NAME = "Boreal Risk Management - PGI banks and lenders";
const BATCH = 1000;

export type Company = { name: string; domain: string | null };
export const companyKey = (c: Company) => (c.domain ? `d:${c.domain.toLowerCase()}` : `n:${c.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`);

const FREE = /^(gmail|yahoo|hotmail|outlook|live|icloud|aol|msn|me|shaw|telus|rogers|sympatico|bell)\./i;
const cleanDomain = (v: unknown) => {
  const d = String(v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && !FREE.test(d) ? d : null;
};

async function localBiLenderCompanies(db: Q): Promise<Company[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (lower(btrim(co.name))) btrim(co.name) AS name, co.website AS website,
            (SELECT split_part(c2.email, '@', 2) FROM contacts c2 WHERE c2.company_id = co.id AND c2.silo='BI' AND c2.email LIKE '%@%' LIMIT 1) AS email_domain
       FROM companies co
      WHERE co.silo='BI' AND coalesce(btrim(co.name), '') <> ''
        AND (co.tags && ARRAY['lender','bank','credit_union']::text[]
             OR EXISTS (SELECT 1 FROM contacts c WHERE c.company_id = co.id AND c.silo='BI' AND c.merged_into_id IS NULL AND c.tags && ARRAY['lender','bank','credit_union']::text[]))
      ORDER BY lower(btrim(co.name)) LIMIT 5000`);
  return rows.map((r) => ({ name: String(r.name).slice(0, 200), domain: cleanDomain(r.website) ?? cleanDomain(r.email_domain) }));
}

async function biLenderCompanies(): Promise<Company[]> {
  const { signServiceToken } = await import("../../auth/serviceTokens.js");
  const base = new URL(process.env.BI_SERVER_URL ?? "");
  const secret = process.env.BI_SERVICE_JWT_SECRET?.trim();
  if (base.protocol!=="https:" || !secret || secret.length<32 || secret===process.env.JWT_SECRET?.trim()) throw new Error("BI service unavailable");
  const r = await fetch(new URL("/api/v1/bi/linkedin/lender-companies",base),{
    headers:{authorization:`Bearer ${signServiceToken("bi-server",{claims:{silo:"BI",scope:"pgi:companies"}})}`},
    redirect:"error",signal:AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error("BI company lookup failed");
  const j = await r.json() as {ok?:boolean;companies?:Company[]};
  if (!j.ok || !Array.isArray(j.companies)) throw new Error("Invalid BI company response");
  return j.companies.map(c=>({name:String(c.name??"").slice(0,200),domain:cleanDomain(c.domain)})).filter(c=>c.name);
}

export async function lenderCompanyList(db: Q, bi: () => Promise<Company[]> = biLenderCompanies): Promise<Company[]> {
  const all = [...(await bi()), ...(await localBiLenderCompanies(db))];
  const denied = (process.env.PGI_EXCLUDED_DOMAINS ?? "").split(",").map(cleanDomain).filter(Boolean);
  const seen = new Map<string, Company>();
  for (const c of all) { if (c.domain && denied.includes(c.domain)) continue; const k = companyKey(c); if (!seen.has(k)) seen.set(k, c); }
  return [...seen.values()];
}

async function send(http: Http, segmentId: string, action: "ADD" | "REMOVE", list: Company[]) {
  for (let i = 0; i < list.length; i += BATCH) {
    const elements = list.slice(i, i + BATCH).map((c) => ({ action, companyName: c.name, ...(c.domain ? { companyWebsiteDomain: c.domain } : {}) }));
    const {body} = await liRest(`/dmpSegments/${encodeURIComponent(segmentId)}/companies`, { method: "POST", restliMethod: "BATCH_CREATE", body: JSON.stringify({ elements }) }, http);
    if (body.elements?.some((e:any)=>e.error || Number(e.status)>=400)) throw new Error("Company batch refused");
  }
}

export type CompanyPushResult = { configured: boolean; segmentId?: string; name: string; created?: boolean; total: number; with_domain: number; added: number; removed: number; error?: string };

export async function pushCompanyAudience(db: Q, deps: { http?: Http; list?: () => Promise<Company[]>; sleep?: (ms: number) => Promise<void> } = {}): Promise<CompanyPushResult> {
  const http = deps.http ?? defaultHttp;
  const account = adsAccountId();
  const name = COMPANY_AUDIENCE_NAME;
  if (!adsConnected() || !account || !await permitted(db,"rw_dmp_segments")) return { configured: false, name, total: 0, with_domain: 0, added: 0, removed: 0 };
  const list = await (deps.list ?? (() => lenderCompanyList(db)))();
  const base = { name, total: list.length, with_domain: list.filter((c) => c.domain).length };
  try {
    const existing = await db.query(`SELECT segment_id FROM linkedin_audiences WHERE silo = 'BI' AND kind = $1`, [companyAudienceKind()]);
    let segmentId = existing.rows[0]?.segment_id ? String(existing.rows[0].segment_id) : "";
    let created = false;
    if (!segmentId) {
      const { res } = await liRest("/dmpSegments", { method: "POST", body: JSON.stringify({ name, sourcePlatform: "DIRECT_API", account: accountUrn(account), type: "COMPANY", destinations: [{ destination: "LINKEDIN" }] }) }, http);
      segmentId = String(res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id") ?? "").replace(/^urn:li:dmpSegment:/, "");
      if (!segmentId) throw new Error("LinkedIn created the audience but did not say its id.");
      await db.query(
        `INSERT INTO linkedin_audiences (silo, kind, segment_id, name) VALUES ('BI', $1, $2, $3)
         ON CONFLICT (silo, kind) DO UPDATE SET segment_id = EXCLUDED.segment_id, name = EXCLUDED.name`, [companyAudienceKind(), segmentId, name]);
      created = true;
      await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(5000);
    }
    const prev = await db.query(`SELECT company_key, name, domain FROM linkedin_audience_companies WHERE kind = $1`, [companyAudienceKind()]);
    const before = new Map<string, Company>(prev.rows.map((r: any) => [String(r.company_key), { name: String(r.name ?? ""), domain: r.domain ?? null }]));
    const nowKeys = new Set(list.map(companyKey));
    const add = list.filter((c) => !before.has(companyKey(c)));
    const remove = [...before.entries()].filter(([k]) => !nowKeys.has(k)).map(([, c]) => c);
    await send(http, segmentId, "ADD", add);
    await send(http, segmentId, "REMOVE", remove);
    for (const c of add) await db.query(`INSERT INTO linkedin_audience_companies (kind, company_key, name, domain) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [companyAudienceKind(), companyKey(c), c.name, c.domain]);
    if (remove.length) await db.query(`DELETE FROM linkedin_audience_companies WHERE kind = $1 AND company_key = ANY($2::text[])`, [companyAudienceKind(), remove.map(companyKey)]);
    await db.query(`UPDATE linkedin_audiences SET last_pushed_at = now(), last_count = $2, last_error = NULL WHERE silo = 'BI' AND kind = $1`, [companyAudienceKind(), list.length]);
    return { configured: true, segmentId, created, ...base, added: add.length, removed: remove.length };
  } catch (err) {
    const error = String((err as Error)?.message ?? err).slice(0, 300);
    console.warn("[linkedin_company_audience] push failed", { message: error });
    try { await db.query(`UPDATE linkedin_audiences SET last_error = $2 WHERE silo = 'BI' AND kind = $1`, [companyAudienceKind(), error]); }
    catch (e) { console.warn("[linkedin_company_audience] could not record the error", { message: (e as Error)?.message }); }
    return { configured: true, ...base, added: 0, removed: 0, error };
  }
}
