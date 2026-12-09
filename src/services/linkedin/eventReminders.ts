// BF_SERVER_LINKEDIN_MORE_v1 (7) - emails to the people who registered for a LinkedIn event made from the portal:
// a reminder the day before, another about an hour before, and a thank-you after (the event's own follow-up text, or
// a short default). Sent as direct emails to people who asked to attend, from the silo's own name. Each person gets
// each email once (linkedin_event_mail); an event can be switched off (reminders_on).
import { sendTransactional } from "../sendgridService.js";
import type { Q } from "./adsAuth.js";
import { ALBERTA_TZ } from "../../lib/albertaTime.js";

export type Kind = "day" | "hour" | "after";
const H = 3_600_000;
const brandName = (silo: string) => (silo === "BI" ? "Boreal Risk Management" : "Boreal Financial");

/** Which email is due for an event right now, if any. */
export function dueKind(startsAt: Date, endsAt: Date | null, now: Date): Kind | null {
  const s = startsAt.getTime(); const e = (endsAt ?? new Date(s + H)).getTime(); const t = now.getTime();
  if (t >= s - 75 * 60_000 && t < s) return "hour";
  if (t >= s - 24 * H && t < s - 2 * H) return "day";
  if (t >= e + H && t < e + 72 * H) return "after";
  return null;
}

export function whenText(d: Date): string {
  const f = (tz: string, withDate: boolean) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, ...(withDate ? { weekday: "long", month: "long", day: "numeric" } : {}), hour: "numeric", minute: "2-digit" }).format(d);
  return `${f(ALBERTA_TZ, true)} Alberta time (${f("America/Toronto", false)} Eastern)`; // Alberta is UTC-6 all year
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function emailFor(kind: Kind, ev: { name: string; starts_at: Date; join_url: string | null; url: string | null; followup_text: string | null; silo: string }, firstName: string | null) {
  const brand = brandName(ev.silo);
  const hi = `Hi ${firstName?.trim() || "there"},`;
  const link = ev.join_url || ev.url;
  const join = link ? `<p><a href="${esc(link)}">${ev.join_url ? "Join the event" : "See the event on LinkedIn"}</a></p>` : "";
  if (kind === "day") return { subject: `Tomorrow: ${ev.name}`.slice(0, 200), html: `<p>${esc(hi)}</p><p>A reminder that <b>${esc(ev.name)}</b> is on ${esc(whenText(ev.starts_at))}.</p>${join}<p>See you there.</p><p>${brand}</p>` };
  if (kind === "hour") return { subject: `Starting soon: ${ev.name}`.slice(0, 200), html: `<p>${esc(hi)}</p><p><b>${esc(ev.name)}</b> starts in about an hour, at ${esc(whenText(ev.starts_at))}.</p>${join}<p>${brand}</p>` };
  const body = ev.followup_text?.trim()
    ? ev.followup_text.trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("")
    : `<p>Thanks for registering for <b>${esc(ev.name)}</b>. If you have questions, or would like to talk about anything we covered, just reply to this email.</p>`;
  return { subject: `Thanks for registering: ${ev.name}`.slice(0, 200), html: `<p>${esc(hi)}</p>${body}<p>${brand}</p>` };
}

export async function sendEventEmails(db: Q, now = new Date(), send: typeof sendTransactional = sendTransactional): Promise<{ sent: number; failed: number }> {
  let sent = 0, failed = 0;
  const evs = await db.query(
    `SELECT event_id, silo, name, url, join_url, starts_at, ends_at, followup_text FROM linkedin_events
      WHERE reminders_on AND starts_at IS NOT NULL AND starts_at > now() - interval '5 days' AND starts_at < now() + interval '2 days'`);
  for (const ev of evs.rows) {
    const kind = dueKind(new Date(ev.starts_at), ev.ends_at ? new Date(ev.ends_at) : null, now);
    if (!kind) continue;
    const people = await db.query(
      `SELECT l.id, l.email, split_part(coalesce(l.name, ''), ' ', 1) AS first_name, l.contact_id::text AS contact_id
         FROM linkedin_leads l WHERE l.event_id = $1 AND coalesce(btrim(l.email), '') <> ''
          AND NOT EXISTS (SELECT 1 FROM linkedin_event_mail m WHERE m.event_id = l.event_id AND m.lead_id = l.id AND m.kind = $2)`,
      [ev.event_id, kind]);
    for (const p of people.rows) {
      const claim = await db.query(`INSERT INTO linkedin_event_mail (event_id, lead_id, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING lead_id`, [ev.event_id, p.id, kind]);
      if (!claim.rows.length) continue;
      const m = emailFor(kind, { ...ev, starts_at: new Date(ev.starts_at) }, p.first_name || null);
      try {
        const r = await send({ to: String(p.email), subject: m.subject, html: m.html, contactId: p.contact_id ?? null, fromName: brandName(String(ev.silo)) });
        if (r?.ok) sent++;
        else { failed++; await db.query(`UPDATE linkedin_event_mail SET ok = false WHERE event_id = $1 AND lead_id = $2 AND kind = $3`, [ev.event_id, p.id, kind]); console.warn("[linkedin_events] email not sent", { eventId: ev.event_id, kind, status: r?.status }); }
      } catch (err) {
        failed++;
        await db.query(`UPDATE linkedin_event_mail SET ok = false WHERE event_id = $1 AND lead_id = $2 AND kind = $3`, [ev.event_id, p.id, kind]);
        console.warn("[linkedin_events] email failed", { eventId: ev.event_id, kind, message: (err as Error)?.message });
      }
    }
  }
  return { sent, failed };
}
