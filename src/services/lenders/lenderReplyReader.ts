// BF_SERVER_LENDER_REPLY_READER_v1 (Todd 2026-12-27) - Maya reads lender replies in the send-as mailbox and moves the
// deal on: an offer is read into a draft offer, hidden from the client until staff check it and add it to the file's offers, conditions become tasks, a
// decline is recorded with its reason and a task to send to the next lender, a question becomes a task. Only emails
// from a lender we sent that file to, naming the business, are read; everything else is left alone. Each email once.
import { askAI } from "../../modules/ai/openai.service.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
export type LenderMail = { id: string; from: string; subject: string; body: string; receivedAt: string };
export type Reading = {
  kind: "offer" | "conditions" | "decline" | "question" | "other";
  summary: string;
  amount?: number | null; rate?: string | null; term?: string | null; frequency?: string | null; expiry?: string | null;
  conditions?: string[]; reason?: string | null; question?: string | null;
};

export const READ_PROMPT =
  "You read an email from a lender to a commercial-lending broker about one loan application. Reply with ONLY JSON: " +
  '{"kind":"offer|conditions|decline|question|other","summary":"one sentence","amount":number|null,"rate":"rate or factor as written"|null,' +
  '"term":"as written"|null,"frequency":"daily|weekly|monthly|..."|null,"expiry":"YYYY-MM-DD"|null,"conditions":["each condition or document asked for"],' +
  '"reason":"decline reason as written"|null,"question":"what they asked"|null}. ' +
  "offer = an approval or offer with terms. conditions = approval pending items, or documents or information asked for. decline = they will not fund. " +
  "question = a question with no decision. other = anything else (out of office, thanks, marketing). Never invent terms; use null when not stated.";

const KINDS = new Set(["offer", "conditions", "decline", "question", "other"]);

export function parseReading(raw: unknown): Reading | null {
  let v: any = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim()); } catch { return null; } }
  if (!v || !KINDS.has(v.kind)) return null;
  const s = (x: unknown, n = 200) => (typeof x === "string" && x.trim() ? x.trim().slice(0, n) : null);
  const amount = Number(v.amount);
  return {
    kind: v.kind, summary: s(v.summary, 300) ?? "", amount: Number.isFinite(amount) && amount > 0 ? amount : null,
    rate: s(v.rate, 60), term: s(v.term, 60), frequency: s(v.frequency, 30), expiry: /^\d{4}-\d{2}-\d{2}$/.test(String(v.expiry ?? "")) ? v.expiry : null,
    conditions: Array.isArray(v.conditions) ? v.conditions.map((c: unknown) => s(c, 160)).filter(Boolean).slice(0, 6) as string[] : [],
    reason: s(v.reason, 300), question: s(v.question, 300),
  };
}

const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const STOP = new Set(["inc", "ltd", "corp", "llc", "co", "the", "limited", "corporation", "company", "and"]);

/** The file this email is about: sent to this sender's lender in the last 120 days, its business named in the email. */
export async function matchFile(db: Q, mail: LenderMail) {
  const domain = mail.from.split("@")[1]?.toLowerCase() ?? "";
  if (!domain || /^(gmail|outlook|hotmail|yahoo|icloud|live)\./.test(domain)) return null;
  const rows = (await db.query(
    `SELECT s.id AS submission_id, s.application_id, l.id::text AS lender_id, l.name AS lender_name, a.owner_user_id::text AS owner, a.contact_id::text AS contact_id,
            COALESCE(a.business_legal_name, a.name, '') AS business
       FROM lender_submissions s
       JOIN lenders l ON l.id::text = s.lender_id
       JOIN applications a ON a.id::text = s.application_id
      WHERE COALESCE(s.submitted_at, s.created_at) > now() - interval '120 days'
        AND $1 IN (SELECT lower(split_part(COALESCE(to_jsonb(l)->>k, ''), '@', 2)) FROM unnest(ARRAY['contact_email', 'submission_email', 'email', 'primary_contact_email']) k)`,
    [domain])).rows;
  const text = ` ${norm(`${mail.subject} ${mail.body}`)} `;
  const hits = rows.filter((r) => {
    const words = norm(String(r.business)).split(" ").filter((w) => w.length > 1 && !STOP.has(w));
    return words.length > 0 && text.includes(` ${words.join(" ")} `);
  });
  const ids = new Set(hits.map((h) => h.application_id));
  return ids.size === 1 ? hits[0] : null;
}

async function task(db: Q, owner: string | null, contactId: string | null, title: string, body: string, priority = "HIGH") {
  await db.query(
    `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, contact_id, created_by, source)
     SELECT 'BF', $1, $2, 'TODO', $3, now() + interval '4 hours', u, $4::uuid, u, 'WORKFLOW'
       FROM (SELECT coalesce($5::uuid, (SELECT id FROM users WHERE active = true AND role = 'Admin' ORDER BY created_at LIMIT 1)) AS u) x WHERE u IS NOT NULL`,
    [title.slice(0, 200), body.slice(0, 2000), priority, contactId, owner]);
}

/** Reads one email. Returns what it was, or null when it is not about one of our files (or was read before). */
export async function readLenderMail(db: Q, mail: LenderMail, ask: (system: string, user: string) => Promise<string> = (s, u) => askAI([{ role: "system", content: s }, { role: "user", content: u }])): Promise<Reading["kind"] | null> {
  const seen = await db.query(`SELECT 1 FROM lender_reply_reads WHERE message_id = $1`, [mail.id]);
  if (seen.rows.length) return null;
  const file = await matchFile(db, mail);
  if (!file) return null;
  const r = parseReading(await ask(READ_PROMPT, `From: ${mail.from}\nSubject: ${mail.subject}\n\n${mail.body.slice(0, 8000)}`));
  if (!r) return null;
  const claim = await db.query(
    `INSERT INTO lender_reply_reads (message_id, application_id, lender_id, kind, summary, received_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING RETURNING message_id`, [mail.id, file.application_id, file.lender_id, r.kind, r.summary, mail.receivedAt]);
  if (!claim.rows.length || r.kind === "other") return r.kind;
  const who = `${file.lender_name} on ${file.business || "a file"}`;
  await db.query(`UPDATE lender_submissions SET lender_response = $2::jsonb, response_received_at = now(), updated_at = now() WHERE id = $1`,
    [file.submission_id, JSON.stringify({ source: "email", kind: r.kind, summary: r.summary, reason: r.reason ?? null, at: mail.receivedAt })]);
  if (r.kind === "offer") {
    const o = await db.query(
      `INSERT INTO offers (id, application_id, lender_submission_id, lender_name, amount, rate_factor, term, payment_frequency, expiry_date, status, notes, lender_id,
                          is_archived, maya_draft, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9, CASE WHEN $10 ~* '^[0-9a-f-]{36}$' THEN $10::uuid END,
               true, true, now(), now()) RETURNING id::text`,
      [file.application_id, file.submission_id, file.lender_name, r.amount ?? null, r.rate, r.term, r.frequency, r.expiry,
       `Read by Maya from the lender's email "${mail.subject}". Check the terms before sending to the client.`, file.lender_id]);
    await db.query(`UPDATE lender_reply_reads SET offer_id = $2::uuid WHERE message_id = $1`, [mail.id, o.rows[0]?.id ?? null]);
    await task(db, file.owner, file.contact_id, `Offer from ${who}`, `${r.summary}\nOpen the file's Offers tab: Maya's reading of the email is waiting there. Check the terms, then Add to offers (the client sees nothing until you do).${r.conditions?.length ? `\nConditions: ${r.conditions.join("; ")}` : ""}`);
  } else if (r.kind === "conditions") {
    await task(db, file.owner, file.contact_id, `${who}: conditions to clear`, `${r.summary}\n${(r.conditions ?? []).map((c) => `- ${c}`).join("\n")}`);
  } else if (r.kind === "decline") {
    await task(db, file.owner, file.contact_id, `Declined by ${who}`, `Reason: ${r.reason ?? "not given"}\nSend the file to the next match on the Lenders tab, and let the client know.`, "MEDIUM");
  } else if (r.kind === "question") {
    await task(db, file.owner, file.contact_id, `${who} asked a question`, r.question ?? r.summary);
  }
  return r.kind;
}
