// BF_SERVER_v846_FRAUD - Boreal's link to Keystone operations (KS-Ops), used only for the shared fraud watchlist.
// Boreal is a member of the Keystone watchlist; nothing else is sent to Keystone.
//   KS_OPS_URL      KS-Ops base URL
//   KS_LICENSEE_ID  the id KS-Ops gave Boreal
//   KS_OPS_KEY      shared secret, sent as X-KS-Ops-Key
// Every call is best effort: a failure is returned (and logged by the caller), never thrown.

// BF_SERVER_WATCHLIST_BF_LINK_v1 (Todd 2026-11-30) - without KS_LICENSEE_ID / KS_OPS_KEY, Boreal joins as KS-Ops' house
// member through the key it already shares with KS-Ops for the Keystone CRM (KS_OPS_CRM_KEY): {KS_OPS_URL}/api/bf/watchlist.
export type OpsConfig = { url: string; licenseeId: string | null; key: string; base: string; mode: "licensee" | "house" };
export type OpsFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json: () => Promise<any>; text: () => Promise<string> }>;

export type OpsResult = { ok: true; status: number; body: any } | { ok: false; status: number | null; error: string };

export const OPS_TIMEOUT_MS = 15_000;

/** The link settings: a licensee's own key, else Boreal's CRM key with KS-Ops, else null. */
export function opsConfig(env: NodeJS.ProcessEnv = process.env): OpsConfig | null {
  // BF_SERVER_WATCHLIST_OFF_KEYSTONE_v1 (Todd 2026-12-24: "do it") - Boreal no longer talks to Keystone. The live server
  // (process.env) has no watchlist link unless KS_WATCHLIST_LINK=on is set on purpose; the fraud checks carry on without
  // the shared watchlist, and nothing is fetched from or sent to Keystone. Settings passed in explicitly (tests) still work.
  if (env === process.env && String(env.KS_WATCHLIST_LINK ?? "").trim().toLowerCase() !== "on") return null;
  const url = (String(env.KS_OPS_URL ?? "").trim() || "https://ops.keystonecrm.online").replace(/\/+$/, "");
  const licenseeId = String(env.KS_LICENSEE_ID ?? "").trim();
  const key = String(env.KS_OPS_KEY ?? "").trim();
  if (licenseeId && key) return { url, licenseeId, key, base: `${url}/api/licensees/${encodeURIComponent(licenseeId)}`, mode: "licensee" };
  const crmKey = String(env.KS_OPS_CRM_KEY ?? "").trim();
  if (crmKey) return { url, licenseeId: null, key: crmKey, base: `${url}/api/bf/watchlist`, mode: "house" };
  return null;
}

/** POST {KS_OPS_URL}/api/licensees/{KS_LICENSEE_ID}/{path} with the ops key. */
export async function postToOps(
  path: "watchlist/report" | "watchlist/withdraw" | "watchlist/check" | "watchlist/opt-in",
  body: unknown,
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: OpsFetch } = {},
): Promise<OpsResult> {
  const cfg = opsConfig(opts.env);
  if (!cfg) return { ok: false, status: null, error: "ops_not_configured" };
  const doFetch: OpsFetch = opts.fetchImpl ?? (globalThis.fetch as unknown as OpsFetch);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OPS_TIMEOUT_MS);
  try {
    const r = await doFetch(`${cfg.base}/${cfg.mode === "house" ? path.replace(/^watchlist\//, "") : path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-KS-Ops-Key": cfg.key },
      body: JSON.stringify(body ?? {}),
      signal: ctrl.signal,
    });
    if (!r.ok) {
      let detail = "";
      try { detail = (await r.text()).slice(0, 200); } catch (err) { detail = String(err).slice(0, 200); }
      return { ok: false, status: r.status, error: `status_${r.status}${detail ? `: ${detail}` : ""}` };
    }
    let parsed: any = null;
    try { parsed = await r.json(); } catch (err) { console.warn("[fraud-ops-link] reply was not JSON", path, String(err)); }
    return { ok: true, status: r.status, body: parsed };
  } catch (err) {
    return { ok: false, status: null, error: (err as { message?: string })?.message ?? String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** BF_SERVER_WATCHLIST_BF_LINK_v1 - fetch the network watchlist key from KS-Ops and keep it in this process's settings
 *  (KS_WATCHLIST_PEPPER), so nobody copies it by hand. Does nothing when the key is already set. */
export async function loadWatchlistPepper(env: NodeJS.ProcessEnv = process.env, fetchImpl: OpsFetch | ((u: string, i: any) => Promise<any>) = globalThis.fetch as any): Promise<boolean> {
  if (String(env.KS_WATCHLIST_PEPPER ?? "").trim()) return true;
  const cfg = opsConfig(env);
  if (!cfg) return false;
  try {
    const r = await (fetchImpl as any)(`${cfg.base}/${cfg.mode === "house" ? "config" : "watchlist/config"}`, { method: "GET", headers: { "X-KS-Ops-Key": cfg.key } });
    if (!r.ok) { console.warn("[fraud-ops-link] watchlist key not available", { status: r.status }); return false; }
    const body = await r.json().catch(() => null);
    const pepper = String(body?.pepper ?? "").trim();
    if (pepper.length < 16) return false;
    env.KS_WATCHLIST_PEPPER = pepper;
    return true;
  } catch (err) {
    console.warn("[fraud-ops-link] watchlist key fetch failed", { message: (err as Error)?.message });
    return false;
  }
}

export function startWatchlistPepperLoader(env: NodeJS.ProcessEnv = process.env): { stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tries = 0;
  // Hourly until it works, for a day at most (the fraud screen says the link is not ready meanwhile).
  const run = async () => { if (!(await loadWatchlistPepper(env)) && ++tries < 24) { timer = setTimeout(run, 60 * 60_000); timer.unref?.(); } };
  if (!opsConfig(env) || String(env.KS_WATCHLIST_PEPPER ?? "").trim()) return { stop: () => undefined };
  timer = setTimeout(run, 30_000); timer.unref?.();
  return { stop: () => { if (timer) clearTimeout(timer); } };
}
