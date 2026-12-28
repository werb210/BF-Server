// BF_SERVER_PRE_CALL_BRIEF_v1 (Todd 2026-12-27) - before you dial: a short brief of the file and the questions the file
// cannot answer yet, so the call fills the gaps. Built from the database only (no AI), so it is instant and never wrong
// about what is on file. GET /api/calls/brief?contactId= or ?phone=
import { chaserItems } from "../documents/documentChaser.js";
import { flattenFacts } from "../consistency/conversationChecks.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
const money = (n: unknown) => (n == null || !Number.isFinite(Number(n)) ? null : `$${Math.round(Number(n)).toLocaleString("en-CA")}`);
const ago = (d: unknown) => {
  const t = d ? new Date(String(d)).getTime() : NaN; if (!Number.isFinite(t)) return "";
  const days = Math.floor((Date.now() - t) / 86_400_000); return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
};

/** What a broker usually needs that the file does not say yet. */
export const QUESTIONS: Array<{ test: RegExp; ask: string }> = [
  { test: /(years?|time|months?)\s?in\s?business|business\s?start|established|founded|incorporat(ed|ion)\s?date|start\s?date/i, ask: "How long have you been in business?" },
  { test: /annual\s?(revenue|sales)|monthly\s?(revenue|sales)|revenue|sales|turnover/i, ask: "What are your monthly sales, roughly?" },
  { test: /use\s?of\s?funds|purpose|funds?\s?for|what.*for/i, ask: "What will the money be used for?" },
  { test: /credit\s?score|fico|beacon|credit\s?rating/i, ask: "Roughly what is your personal credit score?" },
  { test: /existing\s?(debt|loans?)|other\s?(lenders?|loans?|advances?)|current\s?(debt|loans?)|liabilit/i, ask: "Any other loans or cash advances right now?" },
  { test: /industry|naics|business\s?type|type\s?of\s?business/i, ask: "What does the business do?" },
  { test: /owner(ship)?\s?%|ownership|percent\s?owned|shareholders?/i, ask: "Who owns the business, and how much each?" },
];

export async function preCallBrief(db: Q, who: { contactId?: string | null; phone?: string | null }, silo = "BF") {
  const p10 = String(who.phone ?? "").replace(/\D/g, "").slice(-10);
  const c = (await db.query(
    `SELECT c.id::text AS id, COALESCE(c.name, btrim(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))) AS name, c.first_name,
            co.name AS company
       FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
      WHERE ($1::text <> '' AND c.id::text = $1) OR ($2::text <> '' AND right(regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g'), 10) = $2)
      ORDER BY c.updated_at DESC NULLS LAST LIMIT 1`, [who.contactId ?? "", p10.length === 10 ? p10 : ""])).rows[0];
  if (!c) return { found: false as const, lines: ["No contact on file for this number."], questions: [] as string[] };
  const app = (await db.query(
    `SELECT id::text AS id, COALESCE(business_legal_name, name) AS business, pipeline_state, requested_amount, metadata, updated_at, funded_at
       FROM applications WHERE contact_id::text = $1 AND upper(COALESCE(silo, 'BF')) = upper($2)
      ORDER BY (funded_at IS NOT NULL), updated_at DESC LIMIT 1`, [c.id, silo])).rows[0];
  const lastCall = (await db.query(
    `SELECT t.voice_intelligence_summary AS s, t.updated_at FROM call_transcripts t JOIN conferences cf ON cf.id = t.conference_id
      WHERE cf.contact_id::text = $1 AND t.voice_intelligence_summary IS NOT NULL ORDER BY t.updated_at DESC LIMIT 1`, [c.id])).rows[0];
  const lastMsg = (await db.query(
    `SELECT direction, body, created_at FROM communications_messages WHERE contact_id::text = $1 AND COALESCE(btrim(body), '') <> ''
      ORDER BY created_at DESC LIMIT 1`, [c.id])).rows[0];
  const tasks = (await db.query(
    `SELECT title FROM tasks WHERE contact_id::text = $1 AND deleted_at IS NULL AND completed_at IS NULL ORDER BY due_at NULLS LAST LIMIT 3`, [c.id])).rows;

  const lines: string[] = [`${c.name || "Unnamed contact"}${c.company ? `, ${c.company}` : ""}`];
  const questions: string[] = [];
  if (app) {
    lines.push(`File: ${app.business || "Unnamed"} - ${app.funded_at ? "funded" : app.pipeline_state || "in progress"}${app.requested_amount ? `, asking ${money(app.requested_amount)}` : ""} (updated ${ago(app.updated_at)})`);
    const facts = flattenFacts(app.metadata ?? {}).join("\n");
    const keys = facts.split("\n").map((l) => l.split(":")[0] ?? "").join(" ");
    for (const q of QUESTIONS) if (!q.test.test(keys)) questions.push(q.ask);
    if (!app.requested_amount) questions.unshift("How much are you looking for?");
    if (!app.funded_at) {
      const it = await chaserItems(db, app.id).catch(() => null);
      if (it) {
        const docs = [...it.stillNeeded, ...(it.missingMonths.length ? [`bank statements for ${it.missingMonths.join(", ")}`] : []), ...it.unreadable.map((n) => `a clearer copy of ${n}`)];
        if (docs.length) questions.push(`Can you send ${docs.slice(0, 4).join(", ")}?`);
      }
    }
  } else {
    lines.push("No application yet.");
    questions.push("What are you looking to finance, and how much?", "How long have you been in business?", "What are your monthly sales, roughly?");
  }
  if (lastCall?.s) lines.push(`Last call (${ago(lastCall.updated_at)}): ${String(lastCall.s).replace(/\s+/g, " ").slice(0, 240)}`);
  if (lastMsg?.body) lines.push(`Last ${lastMsg.direction === "inbound" ? "message from them" : "message we sent"} (${ago(lastMsg.created_at)}): "${String(lastMsg.body).replace(/\s+/g, " ").slice(0, 140)}"`);
  if (tasks.length) lines.push(`Open tasks: ${tasks.map((t: any) => t.title).join("; ")}`);
  return { found: true as const, contactId: c.id, applicationId: app?.id ?? null, lines, questions: questions.slice(0, 6) };
}
