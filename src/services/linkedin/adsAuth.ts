import { createHash } from "node:crypto";
// BF_SERVER_LINKEDIN_ADS_CONNECT_v1 - Connect LinkedIn Ads from the portal.
//
// LinkedIn approved app 264632498 for Lead Sync, Matched Audiences and the Conversions API. An Admin pastes the
// app's Client ID and Secret in Settings > Your services; Connect LinkedIn Ads (Marketing > Ads > LinkedIn) then runs
// LinkedIn's sign-in once and saves the refresh token (sealed, in vendor_keys) so the ads report, conversions, lead
// sync and audiences all read it from LINKEDIN_ADS_REFRESH_TOKEN as before. Marketing-platform refresh tokens last a
// year; the portal shows when it runs out so someone signs in again in time.
//
// Scopes: only the products the app has. Asking for one it lacks makes LinkedIn refuse the whole sign-in, so the
// list can be changed with LINKEDIN_ADS_SCOPES (space or comma separated) once the Advertising API is approved.
import { saveVendorKeys } from "../../integrations/vendorKeys.js";
import { FULL_ADS_APP_SCOPES } from "./scopes.js"; // BF_SERVER_LINKEDIN_ONE_TOKEN_v1
import { seal } from "../../social/crypto.js";
import { linkedinUsesAdsApp } from "../../social/networks.js";

export const LI_TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
export const LI_AUTH_URL = "https://www.linkedin.com/oauth/v2/authorization";
export const LI_REST = "https://api.linkedin.com/rest";

export type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
export type Http = (url: string, init?: RequestInit) => Promise<Response>;
export const defaultHttp: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });

const envv = (k: string, env: NodeJS.ProcessEnv = process.env) => String(env[k] ?? "").trim();

/** Lead Sync, Conversions API, Matched Audiences and the Advertising API: the scopes app 264632498 ("Boreal Portal
 *  Pages") lists on its Auth tab (checked 2026-12-08). r_ads lets Connect find the ad account; r_ads_reporting feeds
 *  the spend report. */
// BF_SERVER_LINKEDIN_ONE_TOKEN_v1 - the Ads permissions plus the social-posting ones (same app, one token).
export const DEFAULT_ADS_SCOPES = FULL_ADS_APP_SCOPES;

export function adsScopes(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = envv("LINKEDIN_ADS_SCOPES", env);
  const list = raw ? raw.split(/[\s,]+/).filter(Boolean) : DEFAULT_ADS_SCOPES;
  return Array.from(new Set(list));
}

export function liVersion(env: NodeJS.ProcessEnv = process.env): string {
  return envv("LINKEDIN_API_VERSION", env) || "202605";
}

export function adsAppConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(envv("LINKEDIN_ADS_CLIENT_ID", env) && envv("LINKEDIN_ADS_CLIENT_SECRET", env));
}
export function adsConnected(env: NodeJS.ProcessEnv = process.env): boolean {
  return adsAppConfigured(env) && Boolean(envv("LINKEDIN_ADS_REFRESH_TOKEN", env));
}
export function adsAccountId(env: NodeJS.ProcessEnv = process.env): string {
  return envv("LINKEDIN_ADS_ACCOUNT_ID", env).replace(/[^0-9]/g, "");
}
export const accountUrn = (id: string) => `urn:li:sponsoredAccount:${id}`;

export function serverBase(env: NodeJS.ProcessEnv = process.env): string {
  return (envv("PUBLIC_BASE_URL", env) || envv("SERVER_URL", env) || "https://server.boreal.financial").replace(/\/+$/, "");
}
export function portalBase(env: NodeJS.ProcessEnv = process.env): string {
  return (envv("PORTAL_URL", env) || "https://staff.boreal.financial").replace(/\/+$/, "");
}
/** The address to add under Authorized redirect URLs in the LinkedIn app's Auth tab. */
export function adsRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  return `${serverBase(env)}/api/linkedin-ads/callback`;
}

export function adsConnectUrl(state: string, env: NodeJS.ProcessEnv = process.env): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: envv("LINKEDIN_ADS_CLIENT_ID", env),
    redirect_uri: adsRedirectUri(env),
    state,
    scope: adsScopes(env).join(" "),
  });
  return `${LI_AUTH_URL}?${q}`;
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  let body: any = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const msg = body?.error_description ?? body?.message ?? (typeof body?.error === "string" ? body.error : "") ?? "";
    throw Object.assign(new Error(String(msg || `HTTP ${res.status}`).slice(0, 300)), { status: res.status });
  }
  return body;
}

let tokenCache: { refresh: string; token: string; expiresAt: number } | null = null;
export function resetLinkedInTokenCacheForTests(): void { tokenCache = null; }
export function forgetLinkedInAccessToken(): void { tokenCache = null; } // BF_SERVER_LINKEDIN_ONE_TOKEN_v1

/** A fresh access token from the saved refresh token (cached until a minute before it expires). */
export async function liAccessToken(http: Http = defaultHttp, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const refresh = envv("LINKEDIN_ADS_REFRESH_TOKEN", env);
  if (!refresh) throw new Error("linkedin_ads_not_connected");
  if (tokenCache && tokenCache.refresh === refresh && tokenCache.expiresAt > Date.now() + 60_000) return tokenCache.token;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refresh,
    client_id: envv("LINKEDIN_ADS_CLIENT_ID", env),
    client_secret: envv("LINKEDIN_ADS_CLIENT_SECRET", env),
  });
  let j: any;
  try { j = await readJson(await http(LI_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body })); }
  catch (err) {
    // BF_SERVER_LINKEDIN_ONE_TOKEN_v1 - say plainly that the saved sign-in no longer works, so the fix (Connect again) is clear.
    throw Object.assign(new Error(`The LinkedIn sign-in no longer works (${err instanceof Error ? err.message : String(err)}). Click Connect LinkedIn again in Marketing > Ads > LinkedIn.`), { status: 401 });
  }
  const token = String(j.access_token ?? "");
  if (!token) throw new Error("linkedin_ads_token_empty");
  tokenCache = { refresh, token, expiresAt: Date.now() + Number(j.expires_in ?? 3600) * 1000 };
  return token;
}

/** One call to LinkedIn's versioned REST API. `path` starts with "/". Returns the parsed body and the response. */
export async function liRest(path: string, init: RequestInit & { restliMethod?: string } = {}, http: Http = defaultHttp): Promise<{ body: any; res: Response }> {
  const token = await liAccessToken(http);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Linkedin-Version": liVersion(),
    "X-Restli-Protocol-Version": "2.0.0",
    ...(init.body ? { "Content-Type": "application/json" } : {}),
    ...(init.restliMethod ? { "X-RestLi-Method": init.restliMethod } : {}),
    ...((init.headers as Record<string, string>) ?? {}),
  };
  const { restliMethod: _m, ...rest } = init;
  const res = await http(`${LI_REST}${path}`, { ...rest, headers });
  const body = await readJson(res);
  return { body, res };
}

export type AdAccount = { id: string; name: string | null; role: string | null };

/** Ad accounts the signed-in member can use. Needs r_ads, which the app may not have yet: empty on any refusal. */
export async function discoverAdAccounts(http: Http = defaultHttp): Promise<AdAccount[]> {
  try {
    const { body } = await liRest("/adAccountUsers?q=authenticatedUser", {}, http);
    const out: AdAccount[] = [];
    for (const el of body?.elements ?? []) {
      const id = String(el?.account ?? "").replace(/^urn:li:sponsoredAccount:/, "").replace(/[^0-9]/g, "");
      if (id) out.push({ id, name: null, role: el?.role ? String(el.role) : null });
    }
    return out;
  } catch (err) {
    console.info("[linkedin_ads] ad accounts not readable with this app's scopes", { message: (err as Error)?.message });
    return [];
  }
}

export type LinkedInOrganization = { id: string; name: string | null };

/** Company pages the signed-in member administers (r_organization_admin). Empty on any refusal. */
export async function discoverOrganizations(http: Http = defaultHttp): Promise<LinkedInOrganization[]> {
  try {
    const { body } = await liRest("/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED", {}, http);
    const out: LinkedInOrganization[] = [];
    for (const el of body?.elements ?? []) {
      const id = String(el?.organization ?? el?.organizationTarget ?? "").replace(/^urn:li:organization:/, "").replace(/[^0-9]/g, "");
      if (!id || out.some((o) => o.id === id)) continue;
      let name: string | null = null;
      try {
        const { body: org } = await liRest(`/organizations/${id}`, {}, http);
        name = org?.localizedName ? String(org.localizedName) : null;
      } catch (err) {
        console.info("[linkedin_ads] organization name not readable", { id, message: (err as Error)?.message });
      }
      out.push({ id, name });
    }
    return out;
  } catch (err) {
    console.info("[linkedin_ads] company pages not readable with this app's scopes", { message: (err as Error)?.message });
    return [];
  }
}

export async function refreshOrganizations(db: Q, http: Http = defaultHttp): Promise<LinkedInOrganization[]> {
  const orgs = await discoverOrganizations(http);
  await db.query(
    `INSERT INTO linkedin_ads_connection (id, organizations, updated_at) VALUES (1, $1::jsonb, now())
     ON CONFLICT (id) DO UPDATE SET organizations = EXCLUDED.organizations, updated_at = now()`,
    [JSON.stringify(orgs)],
  );
  return orgs;
}

/** Finishes the sign-in: saves the refresh token, fills in the ad account when exactly one is visible. */
export async function finishAdsConnect(db: Q, code: string, userId: string | null, http: Http = defaultHttp): Promise<{ accounts: AdAccount[]; accountId: string; scopes: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: adsRedirectUri(),
    client_id: envv("LINKEDIN_ADS_CLIENT_ID"),
    client_secret: envv("LINKEDIN_ADS_CLIENT_SECRET"),
  });
  const tok = await readJson(await http(LI_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }));
  const refresh = String(tok.refresh_token ?? "");
  if (!refresh) throw new Error("LinkedIn did not give a refresh token. The app needs an approved Marketing product (Lead Sync, Matched Audiences or Conversions).");
  const scopes = String(tok.scope ?? adsScopes().join(" "));
  const refreshExpiresAt = Number(tok.refresh_token_expires_in) > 0 ? new Date(Date.now() + Number(tok.refresh_token_expires_in) * 1000) : null;
  await saveVendorKeys(db, { LINKEDIN_ADS_REFRESH_TOKEN: refresh }, userId);
  tokenCache = { refresh, token: String(tok.access_token ?? ""), expiresAt: Date.now() + Number(tok.expires_in ?? 3600) * 1000 };
  // BF_SERVER_LINKEDIN_MORE_v1 - whose sign-in this is (so another staff member's own profile is never overwritten).
  let memberUrn: string | null = null;
  try {
    const me = await readJson(await http("https://api.linkedin.com/v2/me", { headers: { Authorization: `Bearer ${String(tok.access_token ?? "")}` } }));
    memberUrn = me?.id ? `urn:li:person:${String(me.id)}` : null;
  } catch (err) { console.info("[linkedin_ads] member id not readable", { message: (err as Error)?.message }); }
  // BF_SERVER_LINKEDIN_ONE_TOKEN_v1 - the same sign-in replaces the social-posting one (LinkedIn just retired it):
  // this member's own profile and the company pages, never another staff member's profile.
  if (linkedinUsesAdsApp()) {
    await db.query(
      `UPDATE social_accounts SET access_token_enc = $1, refresh_token_enc = $2, expires_at = $3, status = 'connected', last_error = NULL, updated_at = now()
        WHERE network = 'linkedin' AND (external_id LIKE 'urn:li:organization:%' OR ($4::text IS NOT NULL AND external_id = $4))`,
      [seal(String(tok.access_token ?? "")), seal(refresh), Number(tok.expires_in) > 0 ? new Date(Date.now() + Number(tok.expires_in) * 1000).toISOString() : null, memberUrn],
    );
  }

  const accounts = await discoverAdAccounts(http);
  let accountId = adsAccountId();
  if (!accountId && accounts.length === 1) {
    accountId = accounts[0]!.id;
    await saveVendorKeys(db, { LINKEDIN_ADS_ACCOUNT_ID: accountId }, userId);
  }
  const organizations = await discoverOrganizations(http);
  await db.query(
    `INSERT INTO linkedin_ads_connection (id, connected_by, connected_at, scopes, refresh_expires_at, accounts, organizations, member_urn, grant_fingerprint, updated_at)
     VALUES (1, $1::uuid, now(), $2, $3, $4::jsonb, $5::jsonb, $6, $7, now())
     ON CONFLICT (id) DO UPDATE SET connected_by = EXCLUDED.connected_by, connected_at = now(), scopes = EXCLUDED.scopes, grant_fingerprint=EXCLUDED.grant_fingerprint,
       refresh_expires_at = EXCLUDED.refresh_expires_at, accounts = EXCLUDED.accounts, organizations = EXCLUDED.organizations,
       member_urn = COALESCE(EXCLUDED.member_urn, linkedin_ads_connection.member_urn), updated_at = now()`,
    [userId, scopes, refreshExpiresAt ? refreshExpiresAt.toISOString() : null, JSON.stringify(accounts), JSON.stringify(organizations), memberUrn, tok.scope ? createHash("sha256").update(refresh).digest("hex") : null],
  );
  return { accounts, accountId, scopes };
}

export async function disconnectAds(db: Q, userId: string | null): Promise<void> {
  await saveVendorKeys(db, { LINKEDIN_ADS_REFRESH_TOKEN: null }, userId);
  tokenCache = null;
  await db.query(`UPDATE linkedin_ads_connection SET connected_at = NULL, refresh_expires_at = NULL, updated_at = now() WHERE id = 1`);
}
