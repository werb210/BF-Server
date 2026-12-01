// BF_SERVER_ACTIVITY_PREVIEWS_v1 (Todd 2026-12-01, HubSpot parity) - a one-sentence summary under each email, note,
// logged call, call recording, Teams meeting and voicemail on the timeline, so a contact's history can be skimmed
// without opening every item. Made on demand for the items on screen, then kept (crm_activity_previews), and made
// again only if the item's text changes. Short text needs no AI: it is its own preview.
import crypto from "node:crypto";
import type { Pool } from "pg";
import { sharedOpenAI } from "../../lib/sharedClients.js";
import { emailHtmlToText, topMessage } from "./emailSignature.js";

export type PreviewKind = "email" | "note" | "call_logged" | "recording" | "meeting" | "voicemail";
export const PREVIEW_KINDS: ReadonlySet<string> = new Set(["email", "note", "call_logged", "recording", "meeting", "voicemail"]);
export type PreviewRequest = { kind: PreviewKind; id: string };

const SHORT = 160;      // text this short is shown as is
const MAX_INPUT = 6000; // characters sent to the model
const MAX_NEW_PER_CALL = 25;

type Q = Pick<Pool, "query">;

export function cleanText(kind: string, raw: string): string {
  let t = String(raw ?? "");
  if (kind === "email") t = topMessage(emailHtmlToText(t)).join("\n");
  return t.replace(/\s+/g, " ").trim();
}

export const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 32);

/** The text behind each requested item, from its own table, limited to this silo. */
export async function loadSourceTexts(db: Q, silo: string, items: PreviewRequest[]): Promise<Map<string, string>> {
  const byKind = new Map<string, string[]>();
  for (const it of items) {
    if (!PREVIEW_KINDS.has(it.kind) || !/^[0-9a-z-]{6,64}$/i.test(it.id)) continue;
    byKind.set(it.kind, [...(byKind.get(it.kind) ?? []), it.id]);
  }
  const out = new Map<string, string>();
  const put = (kind: string, rows: Array<{ id: string; t: string | null }>) => {
    for (const r of rows) if (r.t) out.set(`${kind}:${r.id}`, cleanText(kind, r.t));
  };
  const q = async (kind: string, sql: string) => {
    const ids = byKind.get(kind);
    if (!ids?.length) return;
    try {
      const r = await db.query(sql, [ids, silo]);
      put(kind, r.rows as any[]);
    } catch (err) {
      console.warn("[activity-previews] source read failed", { kind, message: err instanceof Error ? err.message : String(err) });
    }
  };
  await q("note", `SELECT id::text AS id, body AS t FROM crm_notes WHERE id::text = ANY($1::text[]) AND silo = $2`);
  await q("email", `SELECT id::text AS id, COALESCE(subject, '') || E'\\n' || COALESCE(body_html, '') AS t FROM crm_email_log WHERE id::text = ANY($1::text[]) AND silo = $2`);
  await q("call_logged", `SELECT id::text AS id, notes AS t FROM crm_call_log WHERE id::text = ANY($1::text[]) AND silo = $2`);
  await q("voicemail", `SELECT id::text AS id, COALESCE(transcript, transcription) AS t FROM voicemails WHERE id::text = ANY($1::text[]) AND (silo = $2 OR silo IS NULL)`);
  await q("recording", `SELECT cr.id::text AS id, COALESCE(ct.voice_intelligence_summary, ct.full_text) AS t
                          FROM call_recordings cr JOIN conferences cf ON cf.id = cr.conference_id
                          LEFT JOIN call_transcripts ct ON ct.conference_id = cr.conference_id
                         WHERE cr.id::text = ANY($1::text[]) AND cf.silo = $2`);
  await q("meeting", `SELECT tm.id::text AS id, COALESCE(tm.maya_summary, tm.transcript_text) AS t FROM teams_meetings tm WHERE tm.id::text = ANY($1::text[]) AND tm.silo = $2
                      UNION ALL
                      SELECT m.id::text, m.attendee_description FROM crm_meetings m WHERE m.id::text = ANY($1::text[]) AND m.silo = $2`);
  return out;
}

export type Summarize = (kind: string, text: string) => Promise<string | null>;

export const defaultSummarize: Summarize = async (kind, text) => {
  if (!process.env.OPENAI_API_KEY) return null;
  const what = kind === "email" ? "email" : kind === "note" ? "note" : kind === "meeting" ? "meeting" : "phone call";
  const r = await sharedOpenAI().chat.completions.create({
    model: process.env.ACTIVITY_PREVIEW_MODEL || process.env.BANKING_LLM_MODEL || "gpt-5.4-mini",
    messages: [
      { role: "system", content: "You write one-line previews for a CRM timeline used by a business-lending brokerage. One plain sentence, at most 22 words, saying what happened or what was asked or agreed. No greeting, no names of the staff member, no quotation marks, no markdown." },
      { role: "user", content: `Summarise this ${what} in one line:\n\n${text.slice(0, MAX_INPUT)}` },
    ],
  } as any);
  const line = String((r as any)?.choices?.[0]?.message?.content ?? "").replace(/\s+/g, " ").replace(/^["'“]|["'”]$/g, "").trim();
  return line ? line.slice(0, 220) : null;
};

/** Previews for the requested items: kept ones straight away, short text as is, up to 25 new ones made now. */
export async function getPreviews(db: Q, silo: string, items: PreviewRequest[], summarize: Summarize = defaultSummarize): Promise<Record<string, string>> {
  const unique = [...new Map(items.slice(0, 200).map((i) => [`${i.kind}:${i.id}`, i])).values()];
  if (!unique.length) return {};
  const texts = await loadSourceTexts(db, silo, unique);
  const keys = [...texts.keys()];
  if (!keys.length) return {};
  const kept = await db.query(`SELECT key, summary, source_hash FROM crm_activity_previews WHERE key = ANY($1::text[])`, [keys]);
  const keptBy = new Map((kept.rows as any[]).map((r) => [String(r.key), r]));
  const out: Record<string, string> = {};
  let made = 0;
  for (const key of keys) {
    const text = texts.get(key)!;
    if (!text) continue;
    if (text.length <= SHORT) { out[key] = text; continue; }
    const h = sha(text);
    const k = keptBy.get(key);
    if (k && k.source_hash === h) { out[key] = String(k.summary); continue; }
    if (made >= MAX_NEW_PER_CALL) continue;
    made++;
    try {
      const line = await summarize(key.split(":")[0]!, text);
      if (!line) continue;
      out[key] = line;
      await db.query(
        `INSERT INTO crm_activity_previews (key, summary, source_hash, created_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (key) DO UPDATE SET summary = EXCLUDED.summary, source_hash = EXCLUDED.source_hash, created_at = now()`,
        [key, line, h],
      );
    } catch (err) {
      console.warn("[activity-previews] summary failed", { key, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}
