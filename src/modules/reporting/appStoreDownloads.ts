// BF_SERVER_APP_STORE_DOWNLOADS_v1 (Todd 2026-11-30) - Marketing > Mobile apps "Store downloads": first-time App Store
// downloads per app from App Store Connect's daily sales summaries, with the team's existing App Store Connect API key
// (the same one the iOS uploads use). Only the private key itself (ASC_KEY_P8) has to be added to the server; the issuer,
// key id and vendor number are not secret and default to Boreal's.
import { gunzipSync } from "node:zlib";
import jwt from "jsonwebtoken";

export const ASC_DEFAULTS = { issuer: "9e660688-a1ff-4f1a-a93f-961184b92b32", keyId: "KR95VK6VH4", vendor: "94999344" };
export type AscConfig = { issuer: string; keyId: string; vendor: string; key: string };

export function ascConfig(e: NodeJS.ProcessEnv = process.env): AscConfig | null {
  const raw = String(e.ASC_KEY_P8 ?? e.APP_STORE_CONNECT_KEY_P8 ?? "").trim();
  if (!raw) return null;
  let key = raw.replace(/\\n/g, "\n");
  if (!key.includes("BEGIN")) {
    try { const d = Buffer.from(key, "base64").toString("utf8"); if (d.includes("BEGIN")) key = d; } catch { /* keep as given */ }
  }
  return {
    issuer: String(e.ASC_ISSUER_ID ?? "").trim() || ASC_DEFAULTS.issuer,
    keyId: String(e.ASC_KEY_ID ?? "").trim() || ASC_DEFAULTS.keyId,
    vendor: String(e.ASC_VENDOR_NUMBER ?? "").trim() || ASC_DEFAULTS.vendor,
    key,
  };
}

export function ascToken(cfg: AscConfig, nowSec = Math.floor(Date.now() / 1000)): string {
  return jwt.sign({ iss: cfg.issuer, iat: nowSec, exp: nowSec + 15 * 60, aud: "appstoreconnect-v1" }, cfg.key,
    { algorithm: "ES256", header: { alg: "ES256", kid: cfg.keyId, typ: "JWT" } });
}

/** Units of first-time downloads (product types 1, 1F, 1T, F1 ...) per app title in one sales summary TSV. */
export function parseSalesSummary(tsv: string): Map<string, number> {
  const out = new Map<string, number>();
  const lines = tsv.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return out;
  const head = lines[0]!.split("\t").map((h) => h.trim());
  const iTitle = head.indexOf("Title"), iUnits = head.indexOf("Units"), iType = head.indexOf("Product Type Identifier");
  if (iTitle < 0 || iUnits < 0 || iType < 0) return out;
  for (const line of lines.slice(1)) {
    const c = line.split("\t");
    const type = String(c[iType] ?? "").trim().toUpperCase();
    if (!/^(1|F1)/.test(type)) continue;
    const units = Number(c[iUnits]);
    if (!Number.isFinite(units) || units <= 0) continue;
    const title = String(c[iTitle] ?? "").trim() || "App";
    out.set(title, (out.get(title) ?? 0) + units);
  }
  return out;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: Fetch = (u, i) => fetch(u, i);
/** Test seam. */
export function setAscFetchForTests(f: Fetch | null) { fetchImpl = f ?? ((u, i) => fetch(u, i)); cache = null; }

export type StoreDownloads = { days: number; total: number; byApp: { title: string; units: number }[] };
let cache: { at: number; key: string; value: StoreDownloads } | null = null;
const TTL = 6 * 3600_000;

async function oneDay(cfg: AscConfig, token: string, date: string): Promise<Map<string, number>> {
  const q = new URLSearchParams({
    "filter[frequency]": "DAILY", "filter[reportType]": "SALES", "filter[reportSubType]": "SUMMARY",
    "filter[vendorNumber]": cfg.vendor, "filter[reportDate]": date, "filter[version]": "1_0",
  });
  const r = await fetchImpl(`https://api.appstoreconnect.apple.com/v1/salesReports?${q}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/a-gzip" } });
  if (r.status === 404) return new Map(); // no sales that day, or not published yet
  if (!r.ok) throw new Error(`app_store_connect_${r.status}: ${(await r.text()).slice(0, 200)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  return parseSalesSummary(text);
}

/** First-time downloads over the last `days` days (capped at 31; Apple publishes each day's summary the next day). */
export async function appStoreDownloads(cfg: AscConfig, days: number, now = Date.now()): Promise<StoreDownloads> {
  const n = Math.max(1, Math.min(31, Math.round(days) || 30));
  const key = `${cfg.keyId}:${n}`;
  if (cache && cache.key === key && now - cache.at < TTL) return cache.value;
  const token = ascToken(cfg, Math.floor(now / 1000));
  const dates = Array.from({ length: n }, (_, i) => new Date(now - (i + 1) * 86_400_000).toISOString().slice(0, 10));
  const sums = new Map<string, number>();
  for (let i = 0; i < dates.length; i += 6) {
    const maps = await Promise.all(dates.slice(i, i + 6).map((d) => oneDay(cfg, token, d)));
    for (const m of maps) for (const [t, u] of m) sums.set(t, (sums.get(t) ?? 0) + u);
  }
  const byApp = [...sums].map(([title, units]) => ({ title, units })).sort((a, b) => b.units - a.units);
  const value = { days: n, total: byApp.reduce((s, a) => s + a.units, 0), byApp };
  cache = { at: now, key, value };
  return value;
}

/** The "apple" entry of the Mobile apps report. */
export async function appleStoreEntry(days: number, e: NodeJS.ProcessEnv = process.env) {
  const cfg = ascConfig(e);
  if (!cfg) return { connected: false, note: "Add the App Store Connect key file (ASC_KEY_P8, key KR95VK6VH4) to the server." };
  try {
    const d = await appStoreDownloads(cfg, days);
    const per = d.byApp.map((a) => `${a.title} ${a.units.toLocaleString("en-CA")}`).join(", ");
    return { connected: true, note: `${d.total.toLocaleString("en-CA")} first-time downloads in the last ${d.days} days${per ? ` (${per})` : ""}.`, downloads: d };
  } catch (err) {
    console.warn("[mobile-apps] App Store Connect read failed", { message: (err as Error)?.message });
    return { connected: false, note: "App Store Connect did not answer just now; try again later." };
  }
}
