// BF_SERVER_CONVERSATION_CHECKS_v1 (Todd 2026-12-27) - not a lie detector. After a call or a Teams meeting with a
// client, Maya compares what was said with what is on file and lists anything that does not match, e.g.
// "Said 3 years in business - application says 18 months". Each flag carries the exact quote and the record it
// conflicts with, so staff can ask a follow-up question. A quote Maya cannot find word for word in the transcript is
// dropped, so nothing is made up. Staff only: not in the fraud score, the pre-screen or anything a lender or client sees.
import { askAI } from "../../modules/ai/openai.service.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export const FLAG_SOURCES = ["application", "bank statements", "credit summary", "company record"] as const;
export type FlagSource = (typeof FLAG_SOURCES)[number];
export type ConsistencyFlag = { topic: string; said: string; on_file: string; source: FlagSource; severity: "check" | "major" };
export type CheckDeps = { ask?: (system: string, user: string) => Promise<string> };

const MAX_FLAGS = 8;
const MAX_TRANSCRIPT = 24000;
// Never sent to the model: identity and account numbers are not what this check is about. Matched on whole words of
// the key ("yearsInBusiness" is kept even though it contains "sin").
const SKIP_WORDS = new Set(["sin", "ssn", "social", "account", "acct", "transit", "routing", "institution", "iban", "swift", "password",
  "token", "secret", "signature", "dob", "birth", "birthdate", "dateofbirth", "license", "licence", "passport", "card", "cvv", "ip",
  "device", "consent", "utm", "gclid", "fbclid", "url", "file", "files", "document", "documents", "upload", "uploads", "image", "photo", "base64"]);
const skipKey = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => SKIP_WORDS.has(w));

export const CHECK_SYSTEM_PROMPT =
  "You help staff at a commercial-lending brokerage. You get FACTS ON FILE for one loan application and the TRANSCRIPT " +
  "of a call or meeting with the applicant. List only clear conflicts: something the applicant said on the call that " +
  "does not match a fact on file (time in business, revenue, deposits, debts or other lenders, amount or use of funds, " +
  "ownership, industry, equipment, location, employees). Ignore rounding and differences under 15%, things that are not " +
  "on file, and anything said by staff. Do not judge honesty or tone, do not guess. Reply with ONLY JSON: " +
  '{"flags":[{"topic":"short label","said":"exact words from the transcript, under 200 characters","on_file":"what the file says","source":"application|bank statements|credit summary|company record","severity":"check|major"}]} ' +
  'Use "major" only for a big difference (for example double the revenue, or debts denied that are on file). Return {"flags":[]} when nothing conflicts.';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9$%.]+/g, " ").replace(/\s+/g, " ").trim();

/** Strict: malformed items are dropped, and a "said" that is not in the transcript word for word is dropped too. */
export function parseFlags(raw: unknown, transcript: string): ConsistencyFlag[] {
  let v: any = raw;
  if (typeof raw === "string") {
    try { v = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim()); } catch { return []; }
  }
  const list = Array.isArray(v) ? v : Array.isArray(v?.flags) ? v.flags : [];
  const hay = norm(transcript);
  const out: ConsistencyFlag[] = [];
  for (const f of list) {
    const said = String(f?.said ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    const onFile = String(f?.on_file ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    const topic = String(f?.topic ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const source = String(f?.source ?? "").toLowerCase().trim() as FlagSource;
    const n = norm(said);
    if (!topic || !onFile || n.length < 8 || !hay.includes(n) || !FLAG_SOURCES.includes(source)) continue;
    out.push({ topic, said, on_file: onFile, source, severity: f?.severity === "major" ? "major" : "check" });
    if (out.length === MAX_FLAGS) break;
  }
  return out;
}

/** Scalars from the application's metadata as "path: value" lines, minus identifiers and long text. */
export function flattenFacts(obj: unknown, prefix = "", out: string[] = []): string[] {
  if (out.length >= 150 || obj == null) return out;
  if (Array.isArray(obj)) { obj.slice(0, 10).forEach((x, i) => flattenFacts(x, `${prefix}[${i}]`, out)); return out; }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (skipKey(k)) continue;
      flattenFacts(v, prefix ? `${prefix}.${k}` : k, out);
    }
    return out;
  }
  const s = String(obj).trim();
  if (s && s.length <= 300 && !/^(true|false)$/i.test(s)) out.push(`${prefix}: ${s}`);
  else if (/^(true|false)$/i.test(s)) out.push(`${prefix}: ${s.toLowerCase()}`);
  return out;
}

const money = (n: unknown) => (n == null || !Number.isFinite(Number(n)) ? null : `$${Math.round(Number(n)).toLocaleString("en-CA")}`);

/** Everything on file worth comparing, as plain text sections. Null when there is no application. */
export async function factsOnFile(db: Q, applicationId: string): Promise<string | null> {
  const a = (await db.query(
    `SELECT a.metadata, a.requested_amount, a.business_legal_name, a.name, c.name AS company, c.annual_revenue, c.estimated_annual_revenue,
            c.province, c.country, c.industry
       FROM applications a LEFT JOIN companies c ON c.id = a.company_id WHERE a.id::text = $1 LIMIT 1`, [applicationId])).rows[0];
  if (!a) return null;
  const parts: string[] = [];
  const app = [`business: ${a.business_legal_name ?? a.name ?? ""}`, a.requested_amount != null ? `requested amount: ${money(a.requested_amount)}` : "", ...flattenFacts(a.metadata ?? {})].filter(Boolean);
  parts.push(`APPLICATION\n${app.join("\n")}`);
  const co = [a.company && `name: ${a.company}`, a.annual_revenue != null && `annual revenue: ${money(a.annual_revenue)}`,
    a.estimated_annual_revenue != null && `estimated annual revenue: ${money(a.estimated_annual_revenue)}`, a.industry && `industry: ${a.industry}`,
    (a.province || a.country) && `location: ${[a.province, a.country].filter(Boolean).join(", ")}`].filter(Boolean);
  if (co.length) parts.push(`COMPANY RECORD\n${co.join("\n")}`);
  const b = (await db.query(
    `SELECT total_avg_monthly_deposits, average_daily_balance, negative_balance_days, average_monthly_nsfs, months_detected, period_start, period_end
       FROM banking_analyses WHERE application_id = $1 AND status = 'analysis_complete' ORDER BY updated_at DESC LIMIT 1`, [applicationId])).rows[0];
  const stacking = (await db.query(
    `SELECT reasons FROM fraud_check_results WHERE application_id = $1 AND check_key = 'fraud_11' AND subject = '' LIMIT 1`, [applicationId])).rows[0];
  if (b || stacking) {
    const lines = b ? [
      `average monthly deposits: ${money(b.total_avg_monthly_deposits)}`, `average daily balance: ${money(b.average_daily_balance)}`,
      `days below zero: ${b.negative_balance_days ?? "?"}`, `NSFs a month: ${b.average_monthly_nsfs ?? "?"}`,
      `months of statements: ${b.months_detected ?? "?"} (${String(b.period_start ?? "").slice(0, 10)} to ${String(b.period_end ?? "").slice(0, 10)})`,
    ] : [];
    for (const r of Array.isArray(stacking?.reasons) ? stacking.reasons : []) if (r?.text && r.code !== "not_applicable") lines.push(`other lenders seen: ${String(r.text).slice(0, 200)}`);
    parts.push(`BANK STATEMENTS\n${lines.join("\n")}`);
  }
  const cs = (await db.query(`SELECT doc FROM credit_summaries_v2 WHERE application_id = $1 LIMIT 1`, [applicationId])).rows[0];
  if (cs?.doc) parts.push(`CREDIT SUMMARY\n${flattenFacts(cs.doc).join("\n").slice(0, 4000)}`);
  return parts.join("\n\n").slice(0, 12000);
}

/** The contact's application to compare against: the newest one still in play, else the newest. */
export async function applicationForContact(db: Q, contactId: string | null, silo: string | null): Promise<string | null> {
  if (!contactId) return null;
  const r = await db.query(
    `SELECT id::text AS id FROM applications
      WHERE contact_id::text = $1 AND upper(COALESCE(silo, 'BF')) = upper(COALESCE($2, 'BF'))
        AND COALESCE(pipeline_state, '') NOT IN ('draft', 'Draft', '')
      ORDER BY (funded_at IS NOT NULL OR pipeline_state IN ('Funded', 'Declined', 'Fraud')), updated_at DESC LIMIT 1`, [contactId, silo]);
  return r.rows[0]?.id ?? null;
}

/** BF_SERVER_LIVE_CALL_PROMPTS_v1 - the file a contact's call is compared with: BF here, Boreal Risk Management on
 *  BI-Server (appId "bi:<id>"). Nulls when there is no file. */
export async function loadFacts(db: Q, contactId: string | null, silo: string | null): Promise<{ appId: string | null; facts: string | null }> {
  if (String(silo ?? "").toUpperCase() === "BI") {
    const who = contactId ? (await db.query(`SELECT phone, email FROM contacts WHERE id::text = $1`, [contactId])).rows[0] : null;
    if (!who) return { appId: null, facts: null };
    const { getBi } = await import("../../engagement/notify.js");
    const r = await getBi(`/conversation-facts?phone=${encodeURIComponent(String(who.phone ?? ""))}&email=${encodeURIComponent(String(who.email ?? ""))}`);
    return { appId: r?.data?.application_id ? `bi:${r.data.application_id}` : null, facts: typeof r?.data?.facts === "string" ? r.data.facts : null };
  }
  const appId = await applicationForContact(db, contactId, silo);
  return { appId, facts: appId ? await factsOnFile(db, appId) : null };
}

export const defaultAsk = (system: string, user: string) => askAI([{ role: "system", content: system }, { role: "user", content: user }]);

/** Checks one call or meeting once. Never throws; returns how many flags were saved (null when not checked). */
export async function checkConversation(
  db: Q,
  c: { source: "call" | "meeting"; sourceId: string; contactId: string | null; silo: string | null; transcript: string; at?: Date | string | null },
  deps: CheckDeps = {},
): Promise<number | null> {
  try {
    const text = String(c.transcript ?? "").trim();
    if (text.length < 200) return null;
    const done = await db.query(`SELECT 1 FROM conversation_checks WHERE source = $1 AND source_id = $2`, [c.source, c.sourceId]);
    if (done.rows.length) return null;
    // BF_SERVER_CONVERSATION_CHECKS_BI_v1 - Boreal Risk Management calls run through this dialer, but the PGI
    // application lives on BI-Server: the facts come from there and the flags are saved there (and noted here, once).
    const bi = String(c.silo ?? "").toUpperCase() === "BI";
    const { appId, facts } = await loadFacts(db, c.contactId, c.silo);
    if (!appId || !facts) return null;
    const raw = await (deps.ask ?? defaultAsk)(CHECK_SYSTEM_PROMPT, `FACTS ON FILE\n${facts}\n\nTRANSCRIPT\n${text.slice(0, MAX_TRANSCRIPT)}`);
    const flags = parseFlags(raw, text);
    await db.query(
      `INSERT INTO conversation_checks (application_id, contact_id, silo, source, source_id, source_at, flags)
       VALUES ($1, $2::uuid, $3, $4, $5, $6, $7::jsonb) ON CONFLICT (source, source_id) DO NOTHING`,
      [appId, c.contactId, (c.silo ?? "BF").toUpperCase(), c.source, c.sourceId, c.at ?? null, JSON.stringify(flags)]);
    if (bi) {
      const { postBi } = await import("../../engagement/notify.js");
      await postBi("/conversation-checks", { application_id: appId.slice(3), source: c.source, source_id: c.sourceId, source_at: c.at ? new Date(c.at).toISOString() : null, flags });
    }
    return flags.length;
  } catch (err) {
    console.error(JSON.stringify({ event: "conversation_check_failed", source: c.source, sourceId: c.sourceId, message: err instanceof Error ? err.message : String(err) }));
    return null;
  }
}

/** For the application card: every checked call and meeting with flags, newest first. */
export async function listConversationChecks(db: Q, applicationId: string) {
  const r = await db.query(
    `SELECT k.id::text, k.source, k.source_id, k.source_at, k.flags, k.reviewed_at, k.created_at,
            COALESCE(u.first_name || ' ' || u.last_name, u.email) AS reviewed_by
       FROM conversation_checks k LEFT JOIN users u ON u.id = k.reviewed_by
      WHERE k.application_id = $1 AND jsonb_array_length(k.flags) > 0
      ORDER BY COALESCE(k.source_at, k.created_at) DESC LIMIT 50`, [applicationId]);
  return r.rows;
}
