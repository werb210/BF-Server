// BF_SERVER_REPLY_DRAFTS_v1 (Todd 2026-12-27: "email, messages, team messages, and SMS") - Maya drafts a reply in the
// staff member's own voice for them to edit and send. Nothing is ever sent from here. The voice comes from that
// person's own recent sent messages; the facts come from the file (stage, documents still needed, offers) and the
// recent conversation. Maya never promises approval, rates or timing that are not on file.
import { askAI } from "../modules/ai/openai.service.js";
import { chaserItems } from "./documents/documentChaser.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
export type DraftChannel = "email" | "sms" | "message" | "teams";
export type DraftInput = { channel: DraftChannel; incoming: string; contactId?: string | null; subject?: string | null; thread?: string[]; instructions?: string | null };

const STYLE: Record<DraftChannel, string> = {
  email: "an email reply (greeting, short paragraphs, sign-off with the staff member's first name; no subject line)",
  sms: "a text message under 320 characters, no greeting line, no sign-off",
  message: "a chat message in the Boreal app, under 500 characters",
  teams: "a Microsoft Teams chat reply to a colleague, short and casual",
};

export async function voiceSamples(db: Q, userId: string): Promise<string[]> {
  const u = (await db.query(`SELECT first_name, last_name FROM users WHERE id::text = $1`, [userId])).rows[0];
  const name = [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim();
  if (!name) return [];
  const r = await db.query(
    `SELECT body FROM communications_messages WHERE direction = 'outbound' AND staff_name ILIKE $1 AND length(btrim(COALESCE(body, ''))) BETWEEN 20 AND 1500
      ORDER BY created_at DESC LIMIT 12`, [name]);
  return r.rows.map((x) => String(x.body).replace(/\s+/g, " ").trim().slice(0, 400));
}

export async function fileFacts(db: Q, contactId: string): Promise<{ lines: string[]; thread: string[] }> {
  const c = (await db.query(`SELECT COALESCE(name, btrim(COALESCE(first_name, '') || ' ' || COALESCE(last_name, ''))) AS name, first_name FROM contacts WHERE id::text = $1`, [contactId])).rows[0];
  const lines: string[] = c ? [`Contact: ${c.name}`] : [];
  const app = (await db.query(
    `SELECT a.id::text AS id, COALESCE(a.business_legal_name, a.name) AS business, a.pipeline_state, a.requested_amount, a.funded_at,
            (SELECT string_agg(o.lender_name || ' ' || COALESCE(o.amount::text, ''), '; ') FROM offers o WHERE o.application_id = a.id::text AND COALESCE(o.is_archived, false) = false) AS offers
       FROM applications a WHERE a.contact_id::text = $1 ORDER BY a.updated_at DESC LIMIT 1`, [contactId])).rows[0];
  if (app) {
    lines.push(`File: ${app.business ?? ""}, stage ${app.funded_at ? "Funded" : app.pipeline_state ?? "unknown"}${app.requested_amount ? `, requested $${Math.round(Number(app.requested_amount)).toLocaleString("en-CA")}` : ""}`);
    if (app.offers) lines.push(`Offers on file: ${app.offers}`);
    const it = await chaserItems(db, app.id).catch(() => null);
    const need = it ? [...it.stillNeeded, ...(it.missingMonths.length ? [`bank statements for ${it.missingMonths.join(", ")}`] : [])] : [];
    if (need.length) lines.push(`Documents still needed: ${need.join(", ")}`);
  }
  const t = (await db.query(
    `SELECT direction, body FROM communications_messages WHERE contact_id::text = $1 AND COALESCE(btrim(body), '') <> '' ORDER BY created_at DESC LIMIT 8`, [contactId])).rows;
  return { lines, thread: t.reverse().map((m) => `${m.direction === "inbound" ? "Them" : "Us"}: ${String(m.body).replace(/\s+/g, " ").slice(0, 300)}`) };
}

export async function draftReply(db: Q, userId: string, input: DraftInput, ask: (system: string, user: string) => Promise<string> = (s, u) => askAI([{ role: "system", content: s }, { role: "user", content: u }])): Promise<string> {
  const me = (await db.query(`SELECT first_name FROM users WHERE id::text = $1`, [userId])).rows[0];
  const samples = await voiceSamples(db, userId).catch(() => []);
  const ctx = input.contactId && input.channel !== "teams" ? await fileFacts(db, input.contactId).catch(() => ({ lines: [], thread: [] })) : { lines: [], thread: [] };
  const thread = [...ctx.thread, ...(input.thread ?? []).map((x) => String(x).slice(0, 300))].slice(-10);
  const system =
    `You draft ${STYLE[input.channel]} for ${me?.first_name ?? "a staff member"} at Boreal Financial, a commercial-lending brokerage. ` +
    "Write it as they would: match the tone, length and habits of their own messages below. Use only facts given here. " +
    "Never promise approval, a rate, an amount or a timeline that is not on file; if something is not known, say you will check. " +
    "Reply with the message text only.";
  const user = [
    samples.length ? `THEIR OWN RECENT MESSAGES (for voice only):\n${samples.map((s) => `- ${s}`).join("\n")}` : "",
    ctx.lines.length ? `ON FILE:\n${ctx.lines.join("\n")}` : "",
    thread.length ? `CONVERSATION SO FAR:\n${thread.join("\n")}` : "",
    input.subject ? `SUBJECT: ${input.subject}` : "",
    `MESSAGE TO REPLY TO:\n${String(input.incoming).slice(0, 4000)}`,
    input.instructions ? `WHAT THEY WANT TO SAY: ${String(input.instructions).slice(0, 500)}` : "",
  ].filter(Boolean).join("\n\n");
  const out = String(await ask(system, user)).trim().replace(/^```\w*\s*/, "").replace(/```$/, "").trim();
  return input.channel === "sms" ? out.slice(0, 480) : out.slice(0, 4000);
}
