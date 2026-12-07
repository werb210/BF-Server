// BF_SERVER_DIALER_MEETINGS_v1 (Todd 2026-12-07) - book or log a meeting from the dialler (BF and KS) right after a call.
//   POST /api/telephony/calls/:id/meeting
//     { mode: "book" | "log", start_at (ISO; book: required, log: defaults to now), duration_min? (default 30),
//       title?, online? (book: Teams link, default true), notes? }
// Book: an Outlook event (Teams when online) with the contact invited, on the staff member's calendar.
// Log: the meeting already happened; it is recorded on the contact, no calendar event.
// Either way the contact's timeline gets a note. `:id` is our call id or the Twilio CallSid.
import type { Response } from "express";
import { pool } from "../../db.js";
import { parseCallRef } from "./callRef.js";
import { createCrmMeeting } from "../../services/crmMeetings/create.js";
import { logWarnSwallowed } from "../../lib/logWarnSwallowed.js";
import { ALBERTA_TZ } from "../../lib/albertaTime.js";

export const MEETING_MODES = ["book", "log"] as const;

export type MeetingRequest = { mode: "book" | "log"; startAt: Date; endAt: Date; title: string | null; online: boolean; notes: string | null };

/** Check the body. Returns the request or a plain-words problem. */
export function parseMeetingRequest(b: any, now: Date = new Date()): MeetingRequest | { problem: string } {
  const mode = b?.mode === "log" ? "log" : b?.mode === "book" ? "book" : null;
  if (!mode) return { problem: "Choose book or log." };
  const raw = typeof b?.start_at === "string" && b.start_at.trim() ? new Date(b.start_at) : mode === "log" ? now : null;
  if (!raw || Number.isNaN(raw.getTime())) return { problem: "Pick a date and time for the meeting." };
  const minutes = Math.min(480, Math.max(5, Math.round(Number(b?.duration_min) || 30)));
  const startAt = mode === "log" && !b?.start_at ? new Date(raw.getTime() - minutes * 60_000) : raw;
  if (mode === "book" && startAt.getTime() < now.getTime() - 5 * 60_000) return { problem: "That time has passed. Use Log for a meeting that already happened." };
  const title = typeof b?.title === "string" && b.title.trim() ? b.title.trim().slice(0, 200) : null;
  const notes = typeof b?.notes === "string" && b.notes.trim() ? b.notes.trim().slice(0, 5000) : null;
  return { mode, startAt, endAt: new Date(startAt.getTime() + minutes * 60_000), title, online: mode === "book" && b?.online !== false, notes };
}

const when = (d: Date) => d.toLocaleString("en-CA", { timeZone: ALBERTA_TZ, dateStyle: "medium", timeStyle: "short" }) + " MT";

export async function callMeetingHandler(req: any, res: Response) {
  const ref = parseCallRef(req.params.id);
  if (!ref) return res.status(400).json({ success: false, error: "invalid_call_id" });
  const staffUserId = req.user?.userId || req.user?.id || req.user?.sub;
  if (!staffUserId) return res.status(401).json({ success: false, error: "unauthenticated" });
  const parsed = parseMeetingRequest(req.body ?? {});
  if ("problem" in parsed) return res.status(400).json({ success: false, error: "invalid_request", message: parsed.problem });

  const { findCallForStaff } = await import("./callAttribution.js");
  const found = await findCallForStaff(pool, ref, String(staffUserId));
  if (!found) return res.status(404).json({ success: false, error: "call_not_found", message: "This call isn't linked to you, so the meeting could not be saved." });
  if (!found.contactId) {
    return res.status(409).json({ success: false, error: "no_contact", message: "This call isn't matched to a contact yet. Add the caller as a contact, then book the meeting from their page." });
  }
  const c = await pool.query(`SELECT name, first_name, last_name, email, company_id::text AS company_id FROM contacts WHERE id = $1::uuid`, [found.contactId]);
  const contact = c.rows[0] ?? {};
  const name = String(contact.name || [contact.first_name, contact.last_name].filter(Boolean).join(" ") || "").trim();
  const title = parsed.title ?? (name ? `Meeting with ${name}` : "Meeting");
  const silo = String(found.silo || "BF");
  const email = typeof contact.email === "string" && contact.email.includes("@") ? contact.email : null;
  const row = await createCrmMeeting({
    userId: String(staffUserId), silo, contactId: found.contactId, companyId: contact.company_id ?? null, title,
    logOnly: parsed.mode === "log", callLogId: found.id,
    body: {
      start_at: parsed.startAt.toISOString(), end_at: parsed.endAt.toISOString(), online: parsed.online,
      internal_note: parsed.notes, attendees: parsed.mode === "book" && email ? [{ address: email, name: name || email }] : [],
    },
  });
  const note = parsed.mode === "book"
    ? `Meeting booked after a call: ${title}, ${when(parsed.startAt)}.${email ? ` Invite sent to ${email}.` : " No email on file, so no invite was sent."}${parsed.notes ? `\n${parsed.notes}` : ""}`
    : `Meeting logged after a call: ${title}, ${when(parsed.startAt)}.${parsed.notes ? `\n${parsed.notes}` : ""}`;
  await pool.query(`INSERT INTO crm_notes (body, contact_id, silo) VALUES ($1, $2::uuid, $3)`, [note, found.contactId, silo])
    .catch((err: unknown) => { logWarnSwallowed(err, "modules/calls/callMeeting.ts:note"); });
  return res.status(201).json({
    success: true,
    data: {
      meetingId: row?.id ?? null,
      mode: parsed.mode,
      title,
      startAt: parsed.startAt.toISOString(),
      calendarAdded: Boolean(row?.graph_id),
      joinUrl: typeof row?.location === "string" && row.location.startsWith("https://") ? row.location : null,
      invited: parsed.mode === "book" ? email : null,
    },
  });
}
