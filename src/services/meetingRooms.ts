import { ALBERTA_TZ } from "../lib/albertaTime.js"; // BF_SERVER_ALBERTA_TIME_v743 - Alberta is UTC-6 all year
// BF_SERVER_MEETING_ROOMS_v736 - dial-in conference rooms with access codes and join links.
// A room opens 15 minutes before its start and stays open for its length plus 2 hours, so a
// code can't be reused to get into someone else's meeting days later.
import { randomInt, randomUUID } from "node:crypto";
import { pool } from "../db.js";

export const DIAL_IN_DISPLAY = "(866) 631-8939";
export const DIAL_IN_E164 = "+18666318939";
export const OPEN_BEFORE_MIN = 15;
export const STAY_OPEN_AFTER_MIN = 120;

export type MeetingRoom = { id: string; code: string; slug: string; title: string; host_user_id: string | null; application_id: string | null; contact_id: string | null; starts_at: string; duration_min: number; status: string };

export const conferenceName = (id: string) => "boreal-meet-" + id;
const newSlug = () => randomUUID().replace(/-/g, "").slice(0, 12);

export function isOpen(room: Pick<MeetingRoom, "starts_at" | "duration_min" | "status">, now = new Date()): boolean {
  if (room.status === "cancelled") return false;
  const start = new Date(room.starts_at).getTime();
  const opens = start - OPEN_BEFORE_MIN * 60_000;
  const closes = start + (room.duration_min + STAY_OPEN_AFTER_MIN) * 60_000;
  const t = now.getTime();
  return t >= opens && t <= closes;
}

/** One-tap dial string for phones: dial the 866, pick option 3, enter the code. */
// BF_SERVER_v827_CONFERENCE_DIAL - "3" and the code go in one burst after the call is answered. The greeting takes them
// together ("3" + code + "#"), so no digit is lost between menus (the old ",,3,,,code#" sent the code while the
// next menu was still loading, so part of it was dropped and the caller heard "try again").
export function oneTapDial(code: string): string { return DIAL_IN_E164 + ",,3" + code + "#"; }

export function joinUrl(slug: string): string {
  const base = (process.env.PUBLIC_SERVER_URL || "https://server.boreal.financial").replace(/[/]+$/, "");
  return base + "/api/meetings/join/" + slug;
}

export function inviteText(room: Pick<MeetingRoom, "title" | "code" | "slug" | "starts_at">): string {
  const when = new Date(room.starts_at).toLocaleString("en-CA", { timeZone: ALBERTA_TZ, dateStyle: "full", timeStyle: "short" });
  return [
    room.title,
    when + " (Alberta time)",
    "",
    "Join by phone: call " + DIAL_IN_DISPLAY + ", press 3, then enter access code " + room.code + " and press #.",
    "Meeting page: " + joinUrl(room.slug),
  ].join(String.fromCharCode(10));
}

/** A 6-digit code not already used by another room that is scheduled near the same time. */
async function freeCode(startsAt: Date): Promise<string> {
  for (let i = 0; i < 20; i += 1) {
    const code = String(randomInt(100000, 1000000));
    const clash = await pool.query(
      `SELECT 1 FROM meeting_rooms WHERE code = $1 AND status <> 'cancelled'
          AND starts_at BETWEEN $2::timestamptz - interval '3 days' AND $2::timestamptz + interval '3 days' LIMIT 1`,
      [code, startsAt.toISOString()],
    );
    if (!clash.rows.length) return code;
  }
  throw new Error("could_not_allocate_code");
}

export async function createRoom(input: { title: string; startsAt: Date; durationMin?: number; hostUserId: string | null; applicationId?: string | null; contactId?: string | null }): Promise<MeetingRoom> {
  const code = await freeCode(input.startsAt);
  const { rows } = await pool.query<MeetingRoom>(
    `INSERT INTO meeting_rooms (id, code, slug, title, host_user_id, application_id, contact_id, starts_at, duration_min)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING id::text, code, slug, title, host_user_id::text, application_id, contact_id::text, starts_at, duration_min, status`,
    [randomUUID(), code, newSlug(), input.title.slice(0, 160), input.hostUserId, input.applicationId ?? null, input.contactId ?? null, input.startsAt.toISOString(), Math.min(Math.max(input.durationMin ?? 60, 15), 480)],
  );
  return rows[0]!;
}

// BF_SERVER_NO_DUPLICATE_ROOMS_v764 - the same host creating the same meeting (same title, same start) again within
// 15 minutes gets the room already made, not a second room with a second code and a second Outlook event. This covers
// a double-click and a retry after a slow "Could not create the meeting" answer.
export async function recentDuplicateRoom(
  input: { title: string; startsAt: Date; hostUserId: string | null },
  query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> = (sql, params) => pool.query(sql, params as any[]),
): Promise<MeetingRoom | null> {
  const { rows } = await query(
    `SELECT id::text, code, slug, title, host_user_id::text, application_id, contact_id::text, starts_at, duration_min, status
       FROM meeting_rooms
      WHERE status <> 'cancelled' AND host_user_id::text IS NOT DISTINCT FROM $1 AND title = $2
        AND starts_at = $3::timestamptz AND created_at > now() - interval '15 minutes'
      ORDER BY created_at ASC LIMIT 1`,
    [input.hostUserId, input.title.slice(0, 160), input.startsAt.toISOString()],
  );
  return (rows[0] as MeetingRoom | undefined) ?? null;
}

/** The open room for a code entered on the phone, if any. */
export async function findOpenRoomByCode(code: string, now = new Date()): Promise<MeetingRoom | null> {
  const clean = String(code ?? "").replace(/[^0-9]/g, "");
  if (clean.length !== 6) return null;
  const { rows } = await pool.query<MeetingRoom>(
    `SELECT id::text, code, slug, title, host_user_id::text, application_id, contact_id::text, starts_at, duration_min, status
       FROM meeting_rooms WHERE code = $1 AND status <> 'cancelled'
      ORDER BY abs(extract(epoch FROM (starts_at - $2::timestamptz))) LIMIT 5`,
    [clean, now.toISOString()],
  );
  return rows.find((r) => isOpen(r, now)) ?? null;
}

export async function roomBySlug(slug: string): Promise<MeetingRoom | null> {
  const { rows } = await pool.query<MeetingRoom>(
    `SELECT id::text, code, slug, title, host_user_id::text, application_id, contact_id::text, starts_at, duration_min, status
       FROM meeting_rooms WHERE slug = $1 LIMIT 1`, [String(slug ?? "").slice(0, 40)]);
  return rows[0] ?? null;
}

// BF_SERVER_MEETING_PARTICIPANTS_v737 - invited people (up to 10 per room, host included),
// name search across CRM contacts and staff, and an email invite with the code and link.
export const MAX_PEOPLE = 10;
export type Person = { contactId?: string | null; userId?: string | null; name: string; email?: string | null; phone?: string | null };
export type Participant = Person & { id: string; invited_at: string | null };

export async function listParticipants(roomId: string): Promise<Participant[]> {
  const { rows } = await pool.query(
    `SELECT id::text, contact_id::text AS "contactId", user_id::text AS "userId", name, email, phone, invited_at
       FROM meeting_participants WHERE room_id::text = $1 ORDER BY created_at`, [roomId]);
  return rows as Participant[];
}

/** Adds people not already on the room; refuses to go over 10 including the host. */
export async function addParticipants(room: MeetingRoom, people: Person[]): Promise<{ added: Participant[]; refused: number }> {
  const existing = await listParticipants(room.id);
  const hostCounts = room.host_user_id && !existing.some((p) => p.userId === room.host_user_id) ? 1 : 0;
  let room_left = MAX_PEOPLE - hostCounts - existing.length;
  const seen = new Set(existing.map((p) => (p.contactId || p.userId || p.email || p.phone || p.name).toLowerCase()));
  const added: Participant[] = [];
  let refused = 0;
  // BF_SERVER_v786_ROOM_RECORDINGS - a typed-in attendee email becomes a CRM contact (found by email in the
  // room's silo, else created with just the email and tag meeting_attendee) and is linked on the participant row.
  const siloRow = await pool.query(`SELECT COALESCE(silo, 'BF') AS silo FROM meeting_rooms WHERE id::text = $1`, [room.id]);
  const silo = String(siloRow.rows[0]?.silo ?? "BF");
  for (const raw of people) {
    const p = { ...raw };
    if (!p.contactId && !p.userId && p.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email.trim())) {
      p.contactId = await attendeeContact(silo, p.email.trim());
    }
    const name = String(p.name ?? "").trim().slice(0, 120);
    if (!name) continue;
    const key = String(p.contactId || p.userId || p.email || p.phone || name).toLowerCase();
    if (seen.has(key)) continue;
    if (room_left <= 0) { refused += 1; continue; }
    const { rows } = await pool.query(
      `INSERT INTO meeting_participants (id, room_id, contact_id, user_id, name, email, phone)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id::text, contact_id::text AS "contactId", user_id::text AS "userId", name, email, phone, invited_at`,
      [randomUUID(), room.id, p.contactId || null, p.userId || null, name, p.email?.trim() || null, p.phone?.trim() || null]);
    added.push(rows[0] as Participant);
    seen.add(key); room_left -= 1;
  }
  return { added, refused };
}

async function attendeeContact(silo: string, email: string): Promise<string> {
  const found = await pool.query(
    `SELECT id::text AS id FROM contacts WHERE silo = $1 AND merged_into_id IS NULL AND (lower(email) = lower($2) OR lower(COALESCE(secondary_email, '')) = lower($2))
      ORDER BY (lower(email) = lower($2)) DESC, updated_at DESC NULLS LAST LIMIT 1`, [silo, email]);
  if (found.rows[0]) return found.rows[0].id;
  const ins = await pool.query(`INSERT INTO contacts (email, silo, tags, created_at, updated_at) VALUES ($1, $2, ARRAY['meeting_attendee'], now(), now()) RETURNING id::text AS id`, [email, silo]);
  const id = ins.rows[0].id as string;
  void import("../modules/automation/automationEngine.js").then((m) => m.emitAutomationEvent("contact.created", { silo, contactId: id, data: { source: "conference" } }))
    .catch((err: any) => console.warn("[automation] emit failed", err?.message ?? String(err)));
  return id;
}

export async function removeParticipant(roomId: string, participantId: string): Promise<boolean> {
  const r = await pool.query(`DELETE FROM meeting_participants WHERE room_id::text = $1 AND id::text = $2`, [roomId, participantId]);
  return Boolean(r.rowCount);
}

/** Name / email / phone search across Boreal Financial CRM contacts and active staff. */
// BF_SERVER_v787_WORKFLOW_ACCESS - contacts come from the caller's silo (default BF).
export async function searchPeople(q: string, silo: string = "BF"): Promise<Array<Person & { kind: "contact" | "staff"; detail: string }>> {
  const term = String(q ?? "").trim();
  if (term.length < 2) return [];
  const like = "%" + term.replace(/[%_]/g, "") + "%";
  const contacts = await pool.query(
    `SELECT id::text AS "contactId", COALESCE(NULLIF(name, ''), trim(COALESCE(first_name,'') || ' ' || COALESCE(last_name,''))) AS name,
            email, phone, company_name
       FROM contacts
      WHERE silo = $2 AND merged_into_id IS NULL
        AND (name ILIKE $1 OR first_name ILIKE $1 OR last_name ILIKE $1 OR email ILIKE $1 OR company_name ILIKE $1 OR phone ILIKE $1)
      ORDER BY updated_at DESC NULLS LAST LIMIT 8`, [like, String(silo || "BF").toUpperCase()]);
  const staff = await pool.query(
    `SELECT id::text AS "userId", trim(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')) AS name, email, phone_number AS phone
       FROM users
      WHERE COALESCE(active, true) AND (first_name ILIKE $1 OR last_name ILIKE $1 OR email ILIKE $1)
      ORDER BY first_name LIMIT 5`, [like]);
  return [
    ...staff.rows.filter((r: any) => r.name).map((r: any) => ({ ...r, kind: "staff" as const, detail: "Boreal staff" })),
    ...contacts.rows.filter((r: any) => r.name).map((r: any) => ({ contactId: r.contactId, name: r.name, email: r.email, phone: r.phone, kind: "contact" as const, detail: [r.company_name, r.email || r.phone].filter(Boolean).join(" - ") })),
  ];
}

// BF_SERVER_MEETING_NOTIFY_v741 - invites now go out through services/meetingNotify.ts (Outlook, text, email).

// BF_SERVER_STAFF_JOIN_ROOM_v759 - staff join a meeting room straight from the portal calendar (no dialling the
// 866, no access code). The portal's Twilio device connects with params.meetingSlug; this answers with the same
// conference callers reach through the 866 menu, recorded the same way. Pure, so it can be tested.
// BF_SERVER_v786_ROOM_RECORDINGS - both room <Conference> builders (the 866 access-code menu and the staff
// "Join room" button) record from the start, report start / end / join / leave to the signed
// meeting-room-status webhook (which creates the conferences row and the participants), and report the
// recording to the same recording status route dialer calls use, so the recording -> call_recordings ->
// transcription pipeline runs unchanged. caller = the leg's From, carried in case Twilio omits it.
export function roomConferenceAttrs(roomId: string, caller?: string | null): Record<string, unknown> {
  const base = (process.env.PUBLIC_BASE_URL || "https://server.boreal.financial").replace(/[/]+$/, "");
  const from = caller ? "&from=" + encodeURIComponent(caller) : "";
  return {
    startConferenceOnEnter: true, endConferenceOnExit: false, beep: "onEnter", record: "record-from-start",
    // BF_SERVER_MEETING_DIAL_FIX_v1 - alone in the room: "you're the first one here, stay on the line" (then music).
    waitUrl: base + "/api/webhooks/twilio/meeting-room-wait", waitMethod: "POST",
    statusCallback: base + "/api/webhooks/twilio/meeting-room-status?room=" + encodeURIComponent(roomId) + from,
    statusCallbackEvent: "start end join leave",
    statusCallbackMethod: "POST",
    recordingStatusCallback: base + "/api/webhooks/twilio/recording/status?conf=" + encodeURIComponent(conferenceName(roomId)),
    recordingStatusCallbackEvent: "in-progress completed absent",
    recordingStatusCallbackMethod: "POST",
  };
}

/** BF_SERVER_MEETING_DIAL_FIX_v1 - what someone alone in a meeting room hears: told to stay on the line, then music. */
export async function meetingRoomWaitTwiml(): Promise<string> {
  const { default: VoiceResponse } = await import("twilio/lib/twiml/VoiceResponse.js");
  const { DEFAULT_HOLD_MUSIC } = await import("../callQueues/queues.js");
  const v = new VoiceResponse();
  v.say({ voice: "Polly.Joanna" } as any, "You're the first one here. Please stay on the line. You'll be connected as soon as someone else joins the meeting.");
  v.play({ loop: 0 } as any, DEFAULT_HOLD_MUSIC);
  return v.toString();
}

export async function staffRoomJoinTwiml(room: MeetingRoom | null, now = new Date(), caller: string | null = null): Promise<string> {
  const { default: VoiceResponse } = await import("twilio/lib/twiml/VoiceResponse.js");
  const v = new VoiceResponse();
  if (!room || room.status === "cancelled") {
    v.say("That meeting room could not be found.");
    v.hangup();
  } else if (!isOpen(room, now)) {
    v.say("This meeting room opens " + OPEN_BEFORE_MIN + " minutes before the start time. Please try again then.");
    v.hangup();
  } else {
    const dial = v.dial();
    dial.conference(roomConferenceAttrs(room.id, caller) as any, conferenceName(room.id));
  }
  return v.toString();
}
