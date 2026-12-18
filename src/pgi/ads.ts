import { createHash } from "node:crypto";
import {
  accountUrn,
  adsAccountId,
  adsConnected,
  defaultHttp,
  liRest,
  type Http,
  type Q,
} from "../services/linkedin/adsAuth.js";

export const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
export const configuredIds = (key: string) => [
  ...new Set(
    (process.env[key] ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter((x) => /^\d+$/.test(x)),
  ),
];

export async function permitted(db: Q, ...needed: string[]) {
  const id = adsAccountId();
  if (process.env.PGI_ADS_ENABLED !== "true" || !adsConnected() || !id || id !== process.env.PGI_AD_ACCOUNT_ID)
    return false;
  const r = await db.query(
    `SELECT scopes,accounts FROM linkedin_ads_connection
     WHERE id=1 AND connected_by IS NOT NULL AND connected_at IS NOT NULL
       AND grant_fingerprint=$1 AND (refresh_expires_at IS NULL OR refresh_expires_at>now())`,
    [sha256(process.env.LINKEDIN_ADS_REFRESH_TOKEN!.trim())],
  );
  const row = r.rows[0];
  const scopes = new Set(String(row?.scopes ?? "").split(/[\s,]+/));
  return (
    Array.isArray(row?.accounts) &&
    row.accounts.some((a: { id: string }) => a.id === id) &&
    ["r_ads", ...needed].every((s) => scopes.has(s))
  );
}

// Each audience requires explicit matching permission. A suppression removes a
// member even when a duplicate of the same email is still tagged as eligible.
export async function audienceHashes(db: Q, kind: "seed" | "exclusion") {
  const { rows } = await db.query(
    `SELECT lower(btrim(c.email)) AS email,
       bool_or(coalesce(c.marketing_opt_out,false) OR c.marketing_contact IS FALSE OR s.email IS NOT NULL) AS suppressed,
       bool_or('pgi_ads_approved'=ANY(c.tags)) AS approved,
       bool_or('pgi_ads_exclude'=ANY(c.tags)) AS excluded
     FROM contacts c LEFT JOIN email_suppressions s ON s.email=lower(btrim(c.email))
       AND (s.brands IS NULL OR 'BI'=ANY(s.brands))
     WHERE c.silo='BI' AND c.merged_into_id IS NULL AND c.email LIKE '%@%'
     GROUP BY lower(btrim(c.email))`,
  );
  return rows
    .filter((r) => r.approved && !r.suppressed && !!r.excluded === (kind === "exclusion"))
    .map((r) => sha256(r.email));
}

// Manage targeting on a staff-selected PAUSED campaign only. Preserve its geography,
// other facets and exclusions. IDs here are serving adSegments, not DMP upload IDs.
export async function targetCampaign(db: Q, id: string, http: Http = defaultHttp) {
  const titles = configuredIds("PGI_JOB_TITLE_IDS");
  const companies = configuredIds("PGI_COMPANY_AD_SEGMENT");
  const exclusions = configuredIds("PGI_EXCLUSION_AD_SEGMENT");
  if (
    !configuredIds("PGI_CAMPAIGN_IDS").includes(id) ||
    !titles.length ||
    companies.length !== 1 ||
    exclusions.length !== 1 ||
    companies[0] === exclusions[0] ||
    !(await permitted(db, "rw_ads", "rw_dmp_segments"))
  )
    return false;
  const path = `/adAccounts/${adsAccountId()}/adCampaigns/${id}`;
  const { body } = await liRest(path, {}, http);
  const current = body.targetingCriteria;
  if (body.status !== "PAUSED" || body.account !== accountUrn(adsAccountId()) || !Array.isArray(current?.include?.and))
    return false;
  const segment = "urn:li:adTargetingFacet:audienceSegments";
  const title = "urn:li:adTargetingFacet:titles";
  const include = current.include.and.filter((x: any) => !x.or?.[segment] && !x.or?.[title]);
  if (!include.some((x: any) => x.or?.["urn:li:adTargetingFacet:locations"]?.length)) return false;
  include.push(
    { or: { [segment]: companies.map((n) => "urn:li:adSegment:" + n) } },
    { or: { [title]: titles.map((n) => "urn:li:title:" + n) } },
  );
  const exclude = current.exclude?.or ?? {};
  const blocked = [...new Set([...(exclude[segment] ?? []), "urn:li:adSegment:" + exclusions[0]])];
  const targetingCriteria = { include: { and: include }, exclude: { or: { ...exclude, [segment]: blocked } } };
  await liRest(
    path,
    {
      method: "POST",
      restliMethod: "PARTIAL_UPDATE",
      body: JSON.stringify({ patch: { $set: { targetingCriteria } } }),
    },
    http,
  );
  return true;
}

export async function conversionTotals(db: Q, http: Http = defaultHttp) {
  const campaigns = configuredIds("PGI_CAMPAIGN_IDS").map((id) => `urn:li:sponsoredCampaign:${id}`);
  if (!campaigns.length || !(await permitted(db, "r_ads_reporting"))) return null;
  const day = (d: Date) => `(year:${d.getUTCFullYear()},month:${d.getUTCMonth() + 1},day:${d.getUTCDate()})`;
  const range = `(start:${day(new Date(Date.now() - 29 * 86400000))},end:${day(new Date())})`;
  const { body } = await liRest(
    `/adAnalytics?q=analytics&pivot=CAMPAIGN&timeGranularity=ALL&dateRange=${range}` +
      `&accounts=List(${encodeURIComponent(accountUrn(adsAccountId()))})&campaigns=List(${campaigns.map(encodeURIComponent).join(",")})` +
      "&fields=pivotValues,impressions,clicks,externalWebsiteConversions",
    {},
    http,
  );
  const totals = { days: 30, impressions: 0, clicks: 0, conversions: 0 };
  for (const row of body.elements ?? []) {
    if (!campaigns.includes(row.pivotValues?.[0])) continue;
    totals.impressions += Number(row.impressions ?? 0);
    totals.clicks += Number(row.clicks ?? 0);
    totals.conversions += Number(row.externalWebsiteConversions ?? 0);
  }
  return totals;
}
