// BF_SERVER_CLIENT_STATUS_TEXT_v1 (Todd 2026-12-27) - a client texts "any update?" or "where's my file?" and gets a true
// answer straight from the file: the stage in plain words, what is still needed from them, and an offer waiting if
// there is one. Only for a number that matches a contact with a BF application; at most one automatic answer every
// 2 hours per contact. Anything else they text still goes to staff as before. Never says what a lender thinks.
import { chaserItems } from "./documents/documentChaser.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export const STATUS_QUESTION = /\b(status|update|updates|news|any word|heard (back|anything)|where('?s| is| are)? (my|our|the) (file|application|app|deal|loan|financing|funding)|how('?s| is) (my|our|the|it) (file|application|deal|loan|going|looking)|what('?s| is) (happening|going on)|approved( yet)?\??)\b/i;

const STAGE_TEXT: Record<string, string> = {
  received: "we have your application and are reviewing it",
  "in review": "we are reviewing your application",
  "documents required": "we are waiting on a few documents from you",
  "additional steps required": "there are a few extra steps for you in the Boreal app",
  "off to lender": "your file is with the lender and we are waiting for their answer",
  offer: "you have an offer waiting for you in the Boreal app",
  accepted: "your offer is accepted and we are working on funding",
  funded: "your financing has been funded",
  hold: "your file is on hold. Your advisor will be in touch",
  rejected: "this application was not approved. Your advisor can talk you through other options",
  declined: "this application was not approved. Your advisor can talk you through other options",
};

export function looksLikeStatusQuestion(body: string): boolean {
  const s = String(body ?? "").trim();
  return s.length > 0 && s.length <= 200 && STATUS_QUESTION.test(s);
}

/** The answer to send, or null when this text should just go to staff. */
export async function statusAnswer(db: Q, contactId: string, body: string): Promise<string | null> {
  if (!looksLikeStatusQuestion(body)) return null;
  const recent = await db.query(
    `SELECT 1 FROM communications_messages WHERE contact_id = $1::uuid AND direction = 'outbound' AND staff_name = 'Maya (auto)'
        AND created_at > now() - interval '2 hours' LIMIT 1`, [contactId]);
  if (recent.rows.length) return null;
  const app = (await db.query(
    `SELECT a.id::text AS id, a.pipeline_state, a.funded_at, c.first_name,
            (SELECT count(*)::int FROM offers o WHERE o.application_id = a.id::text AND o.status IN ('pending', 'pending_acceptance') AND COALESCE(o.is_archived, false) = false) AS offers
       FROM applications a JOIN contacts c ON c.id = a.contact_id
      WHERE a.contact_id = $1::uuid AND a.silo = 'BF' AND COALESCE(a.pipeline_state, '') NOT IN ('draft', 'Draft', '', 'Archived', 'Fraud')
      ORDER BY a.updated_at DESC LIMIT 1`, [contactId])).rows[0];
  if (!app) return null;
  const stage = String(app.funded_at ? "funded" : app.pipeline_state ?? "").toLowerCase();
  const where = STAGE_TEXT[stage] ?? "your file is being worked on";
  const parts = [`Hi${app.first_name ? ` ${app.first_name}` : ""}, ${where}.`];
  if (Number(app.offers) > 0 && stage !== "offer") parts.push("You also have an offer waiting in the Boreal app.");
  if (!app.funded_at && !["rejected", "declined", "hold"].includes(stage)) {
    const it = await chaserItems(db, app.id).catch(() => null);
    const need = it ? [...it.stillNeeded, ...(it.missingMonths.length ? [`bank statements for ${it.missingMonths.join(", ")}`] : [])] : [];
    if (need.length) parts.push(`Still needed from you: ${need.slice(0, 4).join(", ")}.`);
  }
  parts.push("Reply here if you'd like your advisor to call you.");
  return `Boreal Financial: ${parts.join(" ")}`.slice(0, 600);
}
