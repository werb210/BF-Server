import { REVIEW_DEMO_EMAIL } from "./reviewDemoData.js"; // BF_SERVER_BOOKING_SKIP_REVIEW_v1
import { isReviewPhone } from "./reviewLogin.js";
import { ALBERTA_TZ } from "../lib/albertaTime.js"; // BF_SERVER_ALBERTA_TIME_v743 - Alberta is UTC-6 all year
// BF_SERVER_CLIENT_BOOKING_v738 - clients book a 30-minute phone call or Teams meeting.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { graphAppFetch, isAppGraphConfigured } from "./teams/graphAppClient.js";

export const TZ = ALBERTA_TZ;
export const SLOT_MIN = 30;
export const DAY_START_H = 9;
export const DAY_END_H = 17;
export const MIN_NOTICE_H = 2;
export type BookingKind = "phone" | "teams";
// BF_SERVER_BOOKING_MAILBOX_v749 / BF_SERVER_INTAKE_ROUND_ROBIN_v749 - email is the login (used for link names); mailbox is the
// Outlook calendar. They differ: Andrew logs in as andrew@ but his mailbox is andrew.p@, and
// andrew@ does not exist in the tenant, so events posted to the login email failed.
export type Staff = { id: string; email: string; first_name: string | null; signed_in?: boolean; mailbox?: string };
export const mailboxOf = (staff: Staff): string => (staff.mailbox || staff.email).toLowerCase();

function tzOffsetMin(at: Date, tz = TZ): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - at.getTime()) / 60_000);
}
export function albertaTime(y: number, m: number, d: number, h: number, min = 0): Date {
  const guess = new Date(Date.UTC(y, m - 1, d, h, min));
  return new Date(guess.getTime() - tzOffsetMin(guess) * 60_000);
}
function albertaYmdDow(at: Date): { y: number; m: number; d: number; dow: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(at).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(String(p.weekday)) };
}
// BF_SERVER_v869_BOOKING_PAGES - a meeting type sets the length, phone or video, the buffer kept free around it, the
// minimum notice and how far ahead clients can book (ported from KS-server #38). Without one, the original 30-minute
// call (2 hours' notice, 14 days ahead, weekdays 9 to 5 Alberta time) applies, exactly as before.
export type MeetingType = {
  id: string | null; slug: string; name: string; description: string | null; duration_min: number; kind: "phone" | "video";
  buffer_min: number; min_notice_min: number; max_days_ahead: number;
};
export const DEFAULT_MEETING_TYPE: MeetingType = {
  id: null, slug: "call", name: "Phone call", description: null, duration_min: SLOT_MIN, kind: "phone",
  buffer_min: 0, min_notice_min: MIN_NOTICE_H * 60, max_days_ahead: 14,
};
/** Weekly booking hours (Alberta time): day 0 = Sunday, each [start, end) as "HH:MM". */
export type BookingHours = Record<number, Array<[string, string]>>;
const pad = (h: number) => `${String(h).padStart(2, "0")}:00`;
export const DEFAULT_BOOKING_HOURS: BookingHours = { 0: [], 1: [[pad(DAY_START_H), pad(DAY_END_H)]], 2: [[pad(DAY_START_H), pad(DAY_END_H)]], 3: [[pad(DAY_START_H), pad(DAY_END_H)]], 4: [[pad(DAY_START_H), pad(DAY_END_H)]], 5: [[pad(DAY_START_H), pad(DAY_END_H)]], 6: [] };
const hhmm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

export function candidateSlots(now: Date, days = 14, opts: { durationMin?: number; minNoticeMin?: number; hours?: BookingHours } = {}): Date[] {
  const out: Date[] = [];
  const duration = opts.durationMin ?? SLOT_MIN;
  const earliest = now.getTime() + (opts.minNoticeMin ?? MIN_NOTICE_H * 60) * 60_000;
  const hours = opts.hours ?? DEFAULT_BOOKING_HOURS;
  for (let i = 0; i <= days; i += 1) {
    const day = albertaYmdDow(new Date(now.getTime() + i * 86_400_000));
    for (const [start, end] of hours[day.dow] ?? []) {
      for (let m = hhmm(start); m + duration <= hhmm(end); m += 30) {
        const t = albertaTime(day.y, day.m, day.d, Math.floor(m / 60), m % 60);
        if (t.getTime() >= earliest && !out.some((x) => x.getTime() === t.getTime())) out.push(t);
      }
    }
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}
export function overlaps(slot: Date, busy: Array<{ start: Date; end: Date }>, durationMin = SLOT_MIN, bufferMin = 0): boolean {
  const s = slot.getTime() - bufferMin * 60_000, e = slot.getTime() + (durationMin + bufferMin) * 60_000;
  return busy.some((b) => b.start.getTime() < e && b.end.getTime() > s);
}

/** BF_SERVER_v869_BOOKING_PAGES - the client's own cancel / reschedule link carries a random token; only its hash is kept. */
export function newManageToken(): { token: string; hash: string } {
  const token = randomBytes(24).toString("base64url");
  return { token, hash: manageTokenHash(token) };
}
export function manageTokenHash(token: string): string {
  return createHash("sha256").update(String(token)).digest("hex");
}
export async function bookableStaff(): Promise<Staff[]> {
  const only = String(process.env.BOOKING_STAFF_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  // swallow-ok: this query has no catch; the guardrail's scan reaches a later HTTP error-body read
  const { rows } = await pool.query<Staff>(`SELECT id::text, lower(email) AS email, first_name,
        lower(COALESCE(NULLIF(trim(o365_user_email), ''), email)) AS mailbox,
        (last_login_at IS NOT NULL OR o365_refresh_token IS NOT NULL) AS signed_in
      FROM users
      WHERE COALESCE(active, true) AND deleted_at IS NULL AND COALESCE(disabled, false) = false
        AND role IN ('Admin', 'Staff') AND email ILIKE '%@boreal.financial'
      ORDER BY first_name NULLS LAST`);
  return only.length ? rows.filter((r) => only.includes(r.email) || only.includes(mailboxOf(r))) : rows;
}
// BF_SERVER_INTAKE_ROUND_ROBIN_v749 - the general booking page (/book) and the client portal's
// "Book a call" go to the Intake team: every staff member signed in to Office 365 except the
// people in BOOKING_INTAKE_EXCLUDE (default: Andrew). Personal links (/book-todd) are unchanged.
export const DEFAULT_INTAKE_EXCLUDE = "andrew@boreal.financial,andrew.p@boreal.financial";
export function intakeExcludes(): string[] {
  return String(process.env.BOOKING_INTAKE_EXCLUDE ?? DEFAULT_INTAKE_EXCLUDE).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}
export function intakeTeam(staff: Staff[]): Staff[] {
  const exclude = intakeExcludes();
  return staff.filter((s) => s.signed_in !== false && !exclude.includes(s.email.toLowerCase()) && !exclude.includes(mailboxOf(s)));
}
// Round robin: of the people free at the chosen time, whoever was booked least recently goes
// next; someone never booked goes first. Ties fall back to first name order.
export function roundRobinPick(freeIds: string[], lastBooked: Map<string, number>): string | null {
  if (!freeIds.length) return null;
  return [...freeIds].sort((a, b) => (lastBooked.get(a) ?? -1) - (lastBooked.get(b) ?? -1))[0]!;
}
export async function busyTimes(emails: string[], from: Date, to: Date): Promise<Map<string, Array<{ start: Date; end: Date }>>> {
  const out = new Map<string, Array<{ start: Date; end: Date }>>();
  if (!emails.length || !isAppGraphConfigured()) return out;
  const resp = await graphAppFetch(`/users/${encodeURIComponent(emails[0]!)}/calendar/getSchedule`, {
    method: "POST", headers: { "Content-Type": "application/json", Prefer: 'outlook.timezone="UTC"' },
    body: JSON.stringify({ schedules: emails, startTime: { dateTime: from.toISOString().slice(0, 19), timeZone: "UTC" }, endTime: { dateTime: to.toISOString().slice(0, 19), timeZone: "UTC" }, availabilityViewInterval: SLOT_MIN }),
  });
  if (!resp.ok) throw new Error("graph_getschedule_failed status=" + resp.status + " " + (await resp.text().catch(() => "")).slice(0, 200)); // swallow-ok
  const json = (await resp.json()) as { value?: Array<{ scheduleId: string; scheduleItems?: Array<{ status?: string; start: { dateTime: string }; end: { dateTime: string } }> }> };
  for (const s of json.value ?? []) out.set(s.scheduleId.toLowerCase(), (s.scheduleItems ?? []).filter((i) => i.status !== "free").map((i) => ({ start: new Date(i.start.dateTime + "Z"), end: new Date(i.end.dateTime + "Z") })));
  return out;
}
/** BF_SERVER_BOOKING_TEAMS_v1 - the people a booking can go to: one person, a named team, or the Intake team. */
export function staffPool(everyone: Staff[], staffId: string | null, teamEmails?: string[] | null): Staff[] {
  if (staffId) return everyone.filter((s) => s.id === staffId);
  if (teamEmails) return everyone.filter((s) => teamEmails.includes(s.email.toLowerCase()) || teamEmails.includes(mailboxOf(s)));
  return intakeTeam(everyone);
}
export async function openSlots(now: Date, staffId: string | null, days?: number, type: MeetingType = DEFAULT_MEETING_TYPE, hours?: BookingHours, teamEmails?: string[] | null): Promise<Array<{ startsAt: string; staffIds: string[] }>> {
  const everyone = await bookableStaff();
  const staff = staffPool(everyone, staffId, teamEmails);
  // BF_SERVER_v869_BOOKING_PAGES - the meeting type's length, buffer, notice and booking window.
  const duration = type.duration_min, buffer = type.buffer_min;
  const slots = candidateSlots(now, days ?? type.max_days_ahead, { durationMin: duration, minNoticeMin: type.min_notice_min, hours });
  if (!slots.length || !staff.length) return [];
  const busy = await busyTimes(staff.map(mailboxOf), new Date(slots[0]!.getTime() - buffer * 60_000), new Date(slots[slots.length - 1]!.getTime() + (duration + buffer) * 60_000));
  const taken = await pool.query<{ staff_user_id: string | null; staff_email: string; starts_at: string; duration_min: number | null }>(`SELECT staff_user_id::text, lower(staff_email) AS staff_email, starts_at, duration_min FROM client_bookings WHERE status = 'booked' AND starts_at >= $1`, [new Date(slots[0]!.getTime() - 4 * 3_600_000).toISOString()]);
  const bookedFor = (s: Staff) => taken.rows.filter((b) => b.staff_user_id === s.id || b.staff_email === s.email || b.staff_email === mailboxOf(s))
    .map((b) => ({ start: new Date(b.starts_at), end: new Date(new Date(b.starts_at).getTime() + Number(b.duration_min || SLOT_MIN) * 60_000) }));
  return slots.map((t) => ({ startsAt: t.toISOString(), staffIds: staff.filter((s) => !overlaps(t, busy.get(mailboxOf(s)) ?? [], duration, buffer) && !overlaps(t, bookedFor(s), duration, buffer)).map((s) => s.id) })).filter((x) => x.staffIds.length > 0);
}
// BF_SERVER_v786_BOOKING_CRM - a phone booking needs a real North American number: 10 digits,
// or 11 starting with 1, formatting ignored. Stored as E.164 (+1XXXXXXXXXX). null = not valid.
export function bookingPhoneE164(raw: unknown): string | null {
  const d = String(raw ?? "").replace(/[^0-9]/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return null;
}

type BookingResult = { ok: true; booking: { id: string; startsAt: string; staffFirstName: string | null; kind: BookingKind; joinUrl: string | null; manageToken?: string; contactId?: string; contactCreated?: boolean; durationMin?: number } } | { ok: false; reason: string };

export class BookingCalendarError extends Error {
  constructor(message: string, readonly bookingId: string) { super(message); this.name = "BookingCalendarError"; }
}

// BF_SERVER_BOOKING_SKIP_REVIEW_v1 - App Store / Google Play reviewers sign in as the demo client (Alex Morgan,
// review@example.com, the REVIEW_LOGIN_PHONE number) and sometimes book a call. That booking must not reach Outlook,
// the CRM or a confirmation email: the invite bounces from example.com and a fake booking lands in a staff calendar.
// The caller answers as if it worked so the reviewer sees the normal confirmation.
export function isStoreReviewBooking(email: string, phone: string | null): boolean {
  if (String(email ?? "").trim().toLowerCase() === REVIEW_DEMO_EMAIL) return true;
  return Boolean(phone) && isReviewPhone(String(phone));
}

// BF_SERVER_v786_BOOKING_CRM - CRM first, Outlook second. The contact (found by email or the
// last 10 digits of the phone, else created), the client_bookings row and the CRM meeting row
// (crm_meetings: what the Meetings tab and the timeline read) all exist before Graph is called.
// If Graph fails the CRM records stay, marked failed, and the caller answers 503.
export async function createBooking(input: { kind: BookingKind; startsAt: Date; staffId: string | null; name: string; email: string; phone: string | null; notes: string | null; now?: Date;
  /** BF_SERVER_v869_BOOKING_PAGES */ meetingType?: MeetingType; hours?: BookingHours; smsReminders?: boolean;
  /** BF_SERVER_BOOKING_TEAMS_v1 */ teamEmails?: string[] | null; teamLabel?: string; extraTags?: string[]; pgi?: { rep: string | null; campaign: string | null; company: string | null; previous?: string; publish: boolean } }): Promise<BookingResult> {
  const type = input.meetingType ?? DEFAULT_MEETING_TYPE;
  if (["pgi-call","pgi-teams"].includes(type.slug) && !input.pgi) {
    return { ok:false, reason:"pgi_context_required" };
  }
  const match = (await openSlots(input.now ?? new Date(), input.staffId, type.id ? type.max_days_ahead + 1 : 15, type, input.hours, input.teamEmails)).find((s) => new Date(s.startsAt).getTime() === input.startsAt.getTime());
  if (!match) return { ok: false, reason: "slot_taken" };
  const everyone = await bookableStaff();
  const staffList = input.staffId ? everyone : staffPool(everyone, null, input.teamEmails);
  const last = await pool.query<{ staff_user_id: string; last_at: string }>(`SELECT staff_user_id::text, max(created_at) AS last_at FROM client_bookings WHERE staff_user_id IS NOT NULL GROUP BY 1`);
  const lastAssigned = new Map(last.rows.map((r) => [r.staff_user_id, new Date(r.last_at).getTime()] as [string, number]));
  const pickId = input.staffId ?? roundRobinPick(match.staffIds, lastAssigned)!;
  const staff = staffList.find((s) => s.id === pickId);
  if (!staff) return { ok: false, reason: "staff_unavailable" };
  const phone = input.phone ? bookingPhoneE164(input.phone) : null;
  const end = new Date(input.startsAt.getTime() + type.duration_min * 60_000);
  const subject = (type.id ? type.name : (input.kind === "teams" ? "Teams meeting" : "Phone call")) + " with " + input.name + " - " + (input.teamLabel || "Boreal Financial");
  const tags = ["booked_call", ...(input.extraTags ?? [])];
  const location = input.kind === "phone" ? "Phone call - Boreal calls " + (phone ?? "") : "Microsoft Teams";

  // BI owns PGI contacts, meetings, consent and outreach. Only reserve the calendar here.
  let contactId: string | null = null;
  let contactCreated = false;
  if (!input.pgi) {
    // 1. Contact: find by email or last-10 phone; fill what is missing; tag; owner if none.
    const contact = await pool.query<{ id: string; name: string | null; email: string | null; phone: string | null; owner_id: string | null }>(
      `SELECT id::text, name, email, phone, owner_id::text FROM contacts
        WHERE silo = 'BF' AND merged_into_id IS NULL
          AND (lower(email) = lower($1) OR ($2::text IS NOT NULL AND right(regexp_replace(COALESCE(phone,''), '[^0-9]', '', 'g'), 10) = right(regexp_replace($2::text, '[^0-9]', '', 'g'), 10)))
        ORDER BY updated_at DESC NULLS LAST LIMIT 1`, [input.email, phone]);
    contactId = contact.rows[0]?.id ?? null;
    if (contactId) {
      await pool.query(
        `UPDATE contacts SET name = COALESCE(NULLIF(name, ''), $2), email = COALESCE(NULLIF(email, ''), $3), phone = COALESCE(NULLIF(phone, ''), $4),
                tags = (SELECT ARRAY(SELECT DISTINCT unnest(COALESCE(tags, '{}') || $6::text[]))),
                owner_id = COALESCE(owner_id, $5::uuid), updated_at = now()
          WHERE id = $1::uuid`, [contactId, input.name, input.email, phone, staff.id, tags]);
    } else {
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO contacts (id, name, email, phone, silo, tags, owner_id, created_at, updated_at) VALUES ($1,$2,$3,$4,'BF',$6::text[],$5::uuid,now(),now()) RETURNING id::text`,
        [randomUUID(), input.name, input.email, phone, staff.id, tags]);
      contactId = ins.rows[0]!.id;
      contactCreated = true;
      // BF_SERVER_v869_LEAD_ROTATION - a new lead from the team page gets its owner in turn (a booking on someone's own
      // page stays theirs).
      if (!input.staffId && !input.teamEmails) {
        const { assignRotatingOwner } = await import("../leads/leadRotation.js");
        await assignRotatingOwner(pool as any, contactId, "booking", { replaceOwnerId: staff.id, silo: "BF" });
      }
    }
  }

  // 2. The booking and the CRM meeting.
  const id = randomUUID();
  const meetingId = randomUUID();
  const manage = newManageToken(); // BF_SERVER_v869_BOOKING_PAGES
  if (input.pgi) {
    try {
      await pool.query(
        `INSERT INTO client_bookings (id,staff_user_id,staff_email,kind,starts_at,duration_min,
           client_name,client_email,client_phone,notes,manage_token_hash,pgi)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
        [id,staff.id,mailboxOf(staff),input.kind,input.startsAt.toISOString(),type.duration_min,
          input.name,input.email,phone,input.notes,manage.hash,JSON.stringify(input.pgi)]);
    } catch (err) {
      if ((err as {code?:string}).code === "23505") return { ok:false, reason:"slot_taken" };
      throw err;
    }
  } else {
    await pool.query(`INSERT INTO client_bookings (id, contact_id, staff_user_id, staff_email, kind, starts_at, duration_min, client_name, client_email, client_phone, notes, crm_meeting_id, meeting_type_id, manage_token_hash, sms_reminders)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [id, contactId, staff.id, mailboxOf(staff), input.kind, input.startsAt.toISOString(), type.duration_min, input.name, input.email, phone, input.notes, meetingId, type.id, manage.hash, input.smsReminders === true && Boolean(phone)]);
    await pool.query(`INSERT INTO crm_meetings (id, title, attendee_description, start_at, end_at, location, attendees_json, owner_id, contact_id, silo, meeting_type, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::uuid,$9::uuid,'BF',$10,'scheduled')`,
      [meetingId, subject, input.notes, input.startsAt.toISOString(), end.toISOString(), location, JSON.stringify([{ name: input.name, email: input.email, phone }]), staff.id, contactId, input.kind]);

    const { emitAutomationEvent } = await import("../modules/automation/automationEngine.js");
    if (contactCreated) void emitAutomationEvent("contact.created", { silo: "BF", contactId, data: { source: "booking" } });
    void emitAutomationEvent("booking.created", { silo: "BF", contactId, data: { booking_id: id, kind: input.kind, starts_at: input.startsAt.toISOString(), staff_user_id: staff.id } });
  }

  // 3. Outlook.
  const bodyLines = [input.kind === "phone" ? "We will call you at " + (phone ?? "the number you gave") + "." : "Join with the Teams link in this invitation.", input.notes ? "Notes: " + input.notes : ""].filter(Boolean);
  let ev: { id?: string; onlineMeeting?: { joinUrl?: string } };
  try {
    const resp = await graphAppFetch(`/users/${encodeURIComponent(mailboxOf(staff))}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      ...(input.pgi ? { transactionId:id } : {}), subject, body: { contentType: "Text", content: bodyLines.join(String.fromCharCode(10)) }, start: { dateTime: input.startsAt.toISOString().slice(0, 19), timeZone: "UTC" }, end: { dateTime: end.toISOString().slice(0, 19), timeZone: "UTC" }, attendees: [{ emailAddress: { address: input.email, name: input.name }, type: "required" }], location: { displayName: location }, isOnlineMeeting: input.kind === "teams", ...(input.kind === "teams" ? { onlineMeetingProvider: "teamsForBusiness" } : {}), allowNewTimeProposals: false,
    }) });
    if (!resp.ok) throw new Error("graph_create_event_failed status=" + resp.status + " " + (await resp.text().catch(() => "")).slice(0, 200)); // swallow-ok
    ev = (await resp.json()) as { id?: string; onlineMeeting?: { joinUrl?: string } };
    if (input.pgi && !ev.id) throw new Error("graph_booking_not_confirmed");
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    console.error("[booking] Outlook event failed; CRM records kept and marked failed", { bookingId: id, meetingId, contactId, reason });
    await pool.query(`UPDATE client_bookings SET status = 'failed', failure_reason = $2 WHERE id = $1`, [id, reason]);
    if (!input.pgi) await pool.query(`UPDATE crm_meetings SET status = 'failed', updated_at = now() WHERE id = $1`, [meetingId]);
    throw new BookingCalendarError(reason, id);
  }
  const joinUrl = ev.onlineMeeting?.joinUrl ?? null;
  await pool.query(`UPDATE client_bookings SET graph_event_id = $2, join_url = $3 WHERE id = $1`, [id, ev.id ?? null, joinUrl]);
  if (!input.pgi) await pool.query(`UPDATE crm_meetings SET graph_id = $2, location = COALESCE($3, location), updated_at = now() WHERE id = $1`, [meetingId, ev.id ?? null, joinUrl]);
  // BF_SERVER_v888_TEAMS_IN_APP - register the Teams booking like a CRM-scheduled meeting, so the
  // client can join it in the app and the existing poller brings back the recording link,
  // transcript and Maya summary onto the contact's timeline. Auto-record as the CRM popup does.
  if (!input.pgi && input.kind === "teams" && contactId && ev.id && joinUrl) {
    const { registerBookingTeamsMeeting } = await import("./teams/inAppMeetings.js");
    await registerBookingTeamsMeeting({ contactId, crmMeetingId: meetingId, staffUserId: staff.id, staffMailbox: mailboxOf(staff), subject, graphEventId: ev.id, joinUrl, startsAt: input.startsAt, endsAt: end });
    const { enableAutoRecording } = await import("./teams/autoRecord.js");
    void enableAutoRecording(pool, ev.id, mailboxOf(staff), joinUrl);
  }
  return { ok: true, booking: { id, startsAt: input.startsAt.toISOString(), staffFirstName: staff.first_name, kind: input.kind, joinUrl, manageToken: manage.token, contactId: contactId ?? undefined, contactCreated, durationMin: type.duration_min } };
}
