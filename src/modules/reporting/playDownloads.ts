// BF_SERVER_PLAY_DOWNLOADS_v1 (Todd 2026-11-30) - Marketing > Mobile apps "Store downloads": Google Play installs from the
// monthly statistics reports Google writes to the developer account's Cloud Storage bucket
// (gs://pubsite_prod_.../stats/installs/installs_<package>_<YYYYMM>_overview.csv, UTF-16). Read with a service account that
// has "View app information and download bulk reports" in Play Console.
// Server settings: GOOGLE_PLAY_SA_JSON (the service account key file, as JSON or base64) and PLAY_REPORTS_BUCKET
// (the bucket name from Play Console > Download reports > Copy Cloud Storage URI).
import { createSign } from "node:crypto";

export type PlayConfig = { email: string; key: string; bucket: string };

export function playConfig(e: NodeJS.ProcessEnv = process.env): PlayConfig | null {
  const raw = String(e.GOOGLE_PLAY_SA_JSON ?? "").trim();
  const bucket = String(e.PLAY_REPORTS_BUCKET ?? "").trim().replace(/^gs:\/\//, "").replace(/\/.*$/, "");
  if (!raw || !bucket) return null;
  let j: any = null;
  try { j = JSON.parse(raw); } catch { try { j = JSON.parse(Buffer.from(raw, "base64").toString("utf8")); } catch { return null; } }
  if (!j?.client_email || !j?.private_key) return null;
  return { email: String(j.client_email), key: String(j.private_key).replace(/\\n/g, "\n"), bucket };
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: Fetch = (u, i) => fetch(u, i);
/** Test seam. */
export function setPlayFetchForTests(f: Fetch | null) { fetchImpl = f ?? ((u, i) => fetch(u, i)); cache = null; }

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

export function serviceAccountAssertion(cfg: PlayConfig, nowSec = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: cfg.email, scope: "https://www.googleapis.com/auth/devstorage.read_only",
    aud: "https://oauth2.googleapis.com/token", iat: nowSec, exp: nowSec + 3600 }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(cfg.key);
  return `${head}.${body}.${b64url(sig)}`;
}

async function token(cfg: PlayConfig): Promise<string> {
  const r = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: serviceAccountAssertion(cfg) }).toString(),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j?.access_token) throw new Error(`google_token_${r.status}`);
  return String(j.access_token);
}

/** Reports are UTF-16LE with a byte-order mark; older ones are UTF-8. */
export function decodeReport(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length > 1 && buf[1] === 0) return buf.toString("utf16le");
  return buf.toString("utf8").replace(/^﻿/, "");
}

/** Daily user installs per day ("YYYY-MM-DD" -> installs) from one overview report. */
export function parseInstallsOverview(csv: string): Map<string, number> {
  const out = new Map<string, number>();
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return out;
  const head = lines[0]!.split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
  const iDate = head.indexOf("Date");
  let iN = head.indexOf("Daily User Installs");
  if (iN < 0) iN = head.indexOf("Daily Device Installs");
  if (iDate < 0 || iN < 0) return out;
  for (const l of lines.slice(1)) {
    const c = l.split(",").map((x) => x.trim().replace(/^"|"$/g, ""));
    const n = Number(c[iN]);
    if (c[iDate] && Number.isFinite(n)) out.set(c[iDate]!, (out.get(c[iDate]!) ?? 0) + n);
  }
  return out;
}

export type PlayDownloads = { days: number; total: number; byApp: { app: string; installs: number }[]; latestDay: string | null };
let cache: { at: number; key: string; value: PlayDownloads } | null = null;

/** Installs over the last `days` days, per package, from the last two months of reports (cached 6 hours). */
export async function playDownloads(cfg: PlayConfig, days: number, now = Date.now()): Promise<PlayDownloads> {
  const n = Math.max(1, Math.min(60, Math.round(days) || 30));
  const key = `${cfg.bucket}:${n}`;
  if (cache && cache.key === key && now - cache.at < 6 * 3600_000) return cache.value;
  const t = await token(cfg);
  const auth = { Authorization: `Bearer ${t}` };
  const months = [0, 1, 2].map((k) => { const d = new Date(now); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - k); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`; });
  const list = await fetchImpl(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(cfg.bucket)}/o?prefix=${encodeURIComponent("stats/installs/")}`, { headers: auth });
  if (!list.ok) throw new Error(`play_reports_list_${list.status}`);
  const items: any[] = ((await list.json()) as any)?.items ?? [];
  const wanted = items.map((i) => String(i?.name ?? "")).filter((name) => /_overview\.csv$/.test(name) && months.some((m) => name.includes(`_${m}_`)));
  const since = new Date(now - n * 86_400_000).toISOString().slice(0, 10);
  const per = new Map<string, number>();
  let latest: string | null = null;
  for (const name of wanted) {
    const r = await fetchImpl(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(cfg.bucket)}/o/${encodeURIComponent(name)}?alt=media`, { headers: auth });
    if (!r.ok) continue;
    const app = name.replace(/^.*installs_/, "").replace(/_\d{6}_overview\.csv$/, "");
    for (const [day, v] of parseInstallsOverview(decodeReport(Buffer.from(await r.arrayBuffer())))) {
      if (day < since) continue;
      per.set(app, (per.get(app) ?? 0) + v);
      if (!latest || day > latest) latest = day;
    }
  }
  const byApp = [...per].map(([app, installs]) => ({ app, installs })).sort((a, b) => b.installs - a.installs);
  const value = { days: n, total: byApp.reduce((s, a) => s + a.installs, 0), byApp, latestDay: latest };
  cache = { at: now, key, value };
  return value;
}

/** The "google" entry of the Mobile apps report. */
export async function googleStoreEntry(days: number, e: NodeJS.ProcessEnv = process.env) {
  const cfg = playConfig(e);
  if (!cfg) return { connected: false, note: "Add the Play reports service account (GOOGLE_PLAY_SA_JSON) and bucket (PLAY_REPORTS_BUCKET) to the server." };
  try {
    const d = await playDownloads(cfg, days);
    if (!d.latestDay) return { connected: true, note: "No install report from Google yet; Google publishes them a few days into each month.", downloads: d };
    const per = d.byApp.map((a) => `${a.app} ${a.installs.toLocaleString("en-CA")}`).join(", ");
    return { connected: true, note: `${d.total.toLocaleString("en-CA")} installs in the last ${d.days} days, to ${d.latestDay}${per ? ` (${per})` : ""}.`, downloads: d };
  } catch (err) {
    console.warn("[mobile-apps] Google Play reports read failed", { message: (err as Error)?.message });
    return { connected: false, note: "Google Play reports could not be read just now; check the service account has report access." };
  }
}
