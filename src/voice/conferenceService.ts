// BF_SERVER_BLOCK_v500 -- conference DB layer (no Twilio calls here)
import { pool } from "../db.js";
import { mainLineNumber } from "./directLines.js"; // BF_SERVER_v817_DIALER_MESSAGING - caller-ID last resort

export type ParticipantKind = "staff" | "pstn" | "client_miniportal";
export type ParticipantRole = "moderator" | "participant";

export interface ConferenceRow {
  id: string;
  twilio_conference_sid: string | null;
  friendly_name: string;
  status: string;
  silo: string;
  created_by_user_id: string | null;
  application_id: string | null;
  contact_id: string | null;
  direction: string;
  recording_sid: string | null;
  recording_url: string | null;
  recording_status: string | null;
  recording_paused: boolean;
  started_at: string | null;
  ended_at: string | null;
}

export interface ParticipantRow {
  id: string;
  conference_id: string;
  twilio_call_sid: string | null;
  twilio_participant_label: string | null;
  identity: string | null;
  phone_number: string | null;
  kind: ParticipantKind;
  role: ParticipantRole;
  status: string;
  muted: boolean;
  on_hold: boolean;
  joined_at: string | null;
  left_at: string | null;
}

export async function createConference(args: {
  friendlyName?: string;
  silo?: string;
  createdByUserId?: string | null;
  applicationId?: string | null;
  contactId?: string | null;
  direction?: string;
}): Promise<ConferenceRow> {
  const __friendly = args.friendlyName && args.friendlyName.length > 0
    ? args.friendlyName
    : `bf-${Date.now()}-${(args.createdByUserId ?? "anon").slice(0, 8)}`;
  const { rows } = await pool.query<ConferenceRow>(
    `INSERT INTO conferences (friendly_name, silo, created_by_user_id, application_id, contact_id, direction)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [__friendly, args.silo ?? "BF", args.createdByUserId ?? null,
     args.applicationId ?? null, args.contactId ?? null, args.direction ?? "outbound"]
  );
  return rows[0];
}

export async function getConference(id: string): Promise<ConferenceRow | null> {
  const { rows } = await pool.query<ConferenceRow>(`SELECT * FROM conferences WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function getConferenceByFriendlyName(friendlyName: string): Promise<ConferenceRow | null> {
  const { rows } = await pool.query<ConferenceRow>(
    `SELECT * FROM conferences WHERE friendly_name = $1 ORDER BY created_at DESC LIMIT 1`,
    [friendlyName]
  );
  return rows[0] ?? null;
}

export async function updateConference(id: string, patch: Partial<ConferenceRow>): Promise<void> {
  const keys = Object.keys(patch);
  if (keys.length === 0) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  const values = keys.map(k => (patch as any)[k]);
  await pool.query(`UPDATE conferences SET ${sets}, updated_at = now() WHERE id = $1`, [id, ...values]);
}

export async function addParticipant(args: {
  conferenceId: string;
  identity?: string | null;
  phoneNumber?: string | null;
  kind: ParticipantKind;
  role?: ParticipantRole;
  status?: string;
  displayName?: string | null;
  [k: string]: any;
}): Promise<ParticipantRow> {
  const { rows } = await pool.query<ParticipantRow>(
    `INSERT INTO conference_participants (conference_id, identity, phone_number, kind, role, status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [args.conferenceId, args.identity ?? null, args.phoneNumber ?? null,
     args.kind, args.role ?? "participant", args.status ?? "invited"]
  );
  return rows[0];
}

export async function updateParticipantByCallSid(callSid: string, patch: Partial<ParticipantRow>): Promise<void> {
  const keys = Object.keys(patch);
  if (keys.length === 0) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  const values = keys.map(k => (patch as any)[k]);
  await pool.query(`UPDATE conference_participants SET ${sets} WHERE twilio_call_sid = $1`, [callSid, ...values]);
}

export async function attachCallSidToParticipant(participantId: string, callSid: string): Promise<void> {
  await pool.query(
    `UPDATE conference_participants SET twilio_call_sid = $2 WHERE id = $1`,
    [participantId, callSid]
  );
}

export async function listParticipants(conferenceId: string): Promise<ParticipantRow[]> {
  const { rows } = await pool.query<ParticipantRow>(
    `SELECT * FROM conference_participants WHERE conference_id = $1 ORDER BY created_at ASC`,
    [conferenceId]
  );
  return rows;
}

export async function findParticipantByCallSid(callSid: string): Promise<ParticipantRow | null> {
  const { rows } = await pool.query<ParticipantRow>(
    `SELECT * FROM conference_participants WHERE twilio_call_sid = $1`,
    [callSid]
  );
  return rows[0] ?? null;
}

// v599b compat shim begin --------------------------------------------------
// Surface that matches Codex-generated route files. Pure additive / wider.
import { createRequire as __req_v599b } from "module";
import { publishToUser as __pub, publishToUsers as __pubMany, publishBroadcast as __pubAll } from "./sseBus.js";

const __require_v599b = __req_v599b(import.meta.url);
const __twilio_v599b = __require_v599b("twilio");

function __getTw() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const tok = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !tok) throw new Error("twilio_not_configured");
  return __twilio_v599b(sid, tok);
}
function __baseUrl(): string {
  return process.env.PUBLIC_BASE_URL || "https://server.boreal.financial";
}
function __callerId(): string {
  return process.env.TWILIO_CALLER_ID
    || process.env.TWILIO_DEFAULT_OUTBOUND_CALLER_ID
    || process.env.TWILIO_FROM_NUMBER
    || process.env.TWILIO_PHONE_NUMBER
    || "";
}

// BF_SERVER_v817_DIALER_MESSAGING - caller ID for an outbound leg: the number the route
// resolved, else the configured caller ID, else the 866 main line.
export function __outboundFrom(fromNumber: unknown): string {
  const explicit = typeof fromNumber === "string" ? fromNumber.trim() : "";
  return explicit || __callerId() || mainLineNumber();
}

// ── Name aliases ──────────────────────────────────────────────────────────
export const getConferenceByFriendly = getConferenceByFriendlyName;
export const getConferenceById = getConference;
export const getParticipantBySid = findParticipantByCallSid;
export const setParticipantCallSid = attachCallSidToParticipant;

export async function getParticipantById(participantId: string): Promise<ParticipantRow | null> {
  const { pool } = await import("../db.js");
  const { rows } = await pool.query<ParticipantRow>(
    `SELECT * FROM conference_participants WHERE id = $1`, [participantId]
  );
  return rows[0] ?? null;
}

// addParticipantRow returns the *id string* (Codex assigns the result to string).
// Keep addParticipant available for callers that want the full row.
export async function addParticipantRow(args: any): Promise<string> {
  const row = await addParticipant(args);
  return row.id;
}

// ── State notifications (variadic to tolerate Codex's extra args) ─────────
/** BF_SERVER_QUICK_CALL_NAMES_v1 - conference_participants has no name column, so the dialers showed a colleague as their
 *  user id. Each participant goes out with a display_name: a staff member's name, a contact's name, or the number. */
export async function withDisplayNames<T extends { kind?: string | null; identity?: string | null; phone_number?: string | null }>(parts: T[]): Promise<Array<T & { display_name: string | null }>> {
  const { pool } = await import("../db.js");
  const { resolveDisplayName } = await import("../modules/voice/callerDisplay.js");
  return Promise.all(parts.map(async (p) => {
    const ref = p.kind === "pstn" ? p.phone_number : p.identity;
    let display_name: string | null = null;
    try { display_name = ref ? await resolveDisplayName(pool as any, ref) : null; }
    catch (err) { console.warn("[voice] participant name lookup failed", { message: err instanceof Error ? err.message : String(err) }); }
    return { ...p, display_name };
  }));
}

export async function notifyConferenceState(conferenceId: string, ..._extras: any[]): Promise<void> {
  const c = await getConference(conferenceId);
  if (!c) return;
  const parts = await withDisplayNames(await listParticipants(conferenceId));
  const staffIds = parts.filter(p => p.kind === "staff" && p.identity).map(p => p.identity as string);
  // BF_SERVER_LIVE_CALL_PROMPTS_v1 - a named event (transcript.live, recording.update, ...) was dropped here, so the
  // dialer's live transcript never arrived. It goes to the call's staff as well as the usual conference.update.
  const [event, data] = _extras;
  if (typeof event === "string" && event && event !== "conference.update") {
    const ids = [...new Set([...(c.created_by_user_id ? [c.created_by_user_id] : []), ...staffIds])];
    if (ids.length) __pubMany(ids, event, { conferenceId, ...(data && typeof data === "object" ? data : {}) });
    if (event === "call.prompt" && ids.length) { // BF_SERVER_DIALER_LIVE_PROMPTS_v1 - for the iPhone dialer, which polls
      // A direct line rings a staff member by their Twilio identity; their logins are by user id.
      let users: string[] = [];
      try {
        const { pool } = await import("../db.js");
        users = (await pool.query(`SELECT user_id::text AS id FROM staff_presence WHERE twilio_identity = ANY($1::text[])`, [ids])).rows.map((r: any) => r.id);
      } catch (err) {
        console.warn("[live_prompts] identity lookup failed", { message: err instanceof Error ? err.message : String(err) });
      }
      const { rememberPrompts } = await import("../services/consistency/liveCallPrompts.js");
      rememberPrompts([...ids, ...users], data);
      if (users.length) __pubMany(users.filter((u) => !ids.includes(u)), event, { conferenceId, ...(data && typeof data === "object" ? data : {}) });
    }
    if (event.startsWith("transcript.") || event === "call.prompt") return; // no full conference refresh per line
  }
  if (c.created_by_user_id) __pub(c.created_by_user_id, "conference.update", { conference: c, participants: parts });
  if (staffIds.length > 0) __pubMany(staffIds, "conference.update", { conference: c, participants: parts });
}

function __coerceConfId(v: any): string {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") return String(v.conference_id ?? v.id ?? "");
  return String(v);
}

export async function broadcastIncomingRing(conferenceIdOrRow: any, fromLabel?: string, ..._rest: any[]): Promise<void> {
  void _rest;
  const conferenceId = __coerceConfId(conferenceIdOrRow);
  if (!conferenceId) return;
  const parts = await listParticipants(conferenceId);
  const staffIds = parts.filter(p => p.kind === "staff" && p.identity).map(p => p.identity as string);
  // BF_SERVER_BLOCK_v839_INCOMING_CALLER_NUMBER — the client listens for
  // "conference.incoming" with { conferenceFriendly, fromDisplay }. Emit that
  // (carrying the real caller number) plus the legacy "incoming.call".
  const caller = fromLabel ?? "unknown";
  // BF_SERVER_INCOMING_RING_FRIENDLY_v1 — clients join conferences by their
  // friendly name, not by the database UUID carried in conferenceId.
  const confRow = await getConference(conferenceId);
  const friendly = confRow?.friendly_name || conferenceId;
  const legacy = { conferenceId, from: caller };
  const toast = { conferenceId, conferenceFriendly: friendly, fromDisplay: caller };
  if (staffIds.length === 0) {
    __pubAll("incoming.call", legacy);
    __pubAll("conference.incoming", toast);
  } else {
    __pubMany(staffIds, "incoming.call", legacy);
    __pubMany(staffIds, "conference.incoming", toast);
  }

  // BF_SERVER_INCOMING_CALL_PUSH_v1 - also fire a web push so staff get an OS-level notification
  // for an incoming call even when the portal is minimized or closed. Best-effort and after the
  // live ring so it never delays the ring. Pushes to everyone subscribed (shared inbound line).
  try {
    const { pushToUser } = await import("../services/notifications/pushToUser.js");
    const { listPwaSubscriptions } = await import("../repositories/pwa.repo.js");
    const subs = await listPwaSubscriptions();
    const userIds = Array.from(new Set(subs.map((sub) => sub.user_id).filter(Boolean)));
    const pushBody = caller && caller !== "unknown" ? ("Call from " + caller) : "Incoming call";
    await Promise.allSettled(
      userIds.map((uid) => pushToUser(uid as string, "Incoming call", pushBody, "/communications")),
    );
  } catch (e) {
    console.error("[incoming-call-push] failed", { error: String(e).slice(0, 200) });
  }
}

export async function broadcastIncomingAnswered(conferenceIdOrRow: any, ..._rest: any[]): Promise<void> {
  void _rest;
  const conferenceId = __coerceConfId(conferenceIdOrRow);
  if (!conferenceId) return;
  const parts = await listParticipants(conferenceId);
  const staffIds = parts.filter(p => p.kind === "staff" && p.identity).map(p => p.identity as string);
  __pubMany(staffIds, "incoming.answered", { conferenceId });
}

// ── Dial helpers ──────────────────────────────────────────────────────────
export interface DialIntoConferenceArgs {
  conferenceFriendlyName?: string;
  conferenceFriendly?: string;
  friendlyName?: string;
  conference?: string;
  conf?: string;
  conferenceId?: string;
  phoneNumber?: string | null;
  phone?: string | null;
  to?: string | null;
  toNumber?: string | null;
  fromNumber?: string | null;
  identity?: string | null;
  role?: "moderator" | "participant" | string;
  endOnExit?: boolean;
  /** BF_SERVER_v830_DIALER_CONTROLS - joins a call that already has two people: stays when another leaves. */
  multiParty?: boolean;
  [k: string]: any;
}

async function __resolveFriendly(a: DialIntoConferenceArgs): Promise<string> {
  if (a.conferenceFriendlyName) return String(a.conferenceFriendlyName);
  if (a.conferenceFriendly)     return String(a.conferenceFriendly);
  if (a.friendlyName)           return String(a.friendlyName);
  if (a.conference)             return String(a.conference);
  if (a.conf)                   return String(a.conf);
  if (a.conferenceId) {
    const c = await getConference(String(a.conferenceId));
    if (c?.friendly_name) return c.friendly_name;
  }
  return "";
}

export async function dialPstnIntoConference(args: DialIntoConferenceArgs): Promise<{ callSid: string }> {
  const friendly = await __resolveFriendly(args);
  const phone = String(args.phoneNumber ?? args.phone ?? args.to ?? args.toNumber ?? "");
  if (!friendly || !phone) throw new Error("dialPstnIntoConference: missing args");
  const tw = __getTw();
  const call = await tw.calls.create({
    // BF_SERVER_v817_DIALER_MESSAGING - honour the caller ID the route resolved (the staff
    // member's direct line / 866 main line); __callerId() ignored it and showed a generic number.
    to: phone, from: __outboundFrom(args.fromNumber),
    url: `${__baseUrl()}/api/webhooks/twilio/conference/join?conf=${encodeURIComponent(friendly)}&pid=${encodeURIComponent(String(args.participantId ?? ""))}${args.multiParty ? "&multi=1" : ""}`, // BF_SERVER_v830_DIALER_CONTROLS
    method: "POST",
    statusCallback: `${__baseUrl()}/api/webhooks/twilio/call/status`, // BF_SERVER_v817_DIALER_MESSAGING - /voice/call-status never existed; conferenceWebhooks serves /call/status
    statusCallbackEvent: ["initiated","ringing","answered","completed"],
    statusCallbackMethod: "POST",
  });
  await __attachLegSid(args.participantId, call.sid); // BF_SERVER_v829_DIALER_RELIABILITY
  return { callSid: call.sid };
}

// BF_SERVER_v829_DIALER_RELIABILITY - every leg we dial is saved on its participant row at once. Without the CallSid the
// customer's ringing leg could not be cancelled when staff hung up (their phone kept ringing into an empty call),
// busy / no-answer was never seen, and hold / mute / remove on the customer failed. Ring-all staff legs had the same
// gap, so the first answer never cancelled the others.
async function __attachLegSid(participantId: unknown, callSid: string | undefined): Promise<void> {
  const pid = String(participantId ?? "").trim();
  if (!pid || !callSid) return;
  try {
    await attachCallSidToParticipant(pid, callSid);
  } catch (err: any) {
    console.warn("[voice] could not save the leg's CallSid", { participantId: pid, callSid, message: err?.message });
  }
}

export async function dialClientIntoConference(args: DialIntoConferenceArgs): Promise<{ callSid: string }> {
  const friendly = await __resolveFriendly(args);
  const identity = String(args.identity ?? "");
  if (!friendly || !identity) throw new Error("dialClientIntoConference: missing args");
  const tw = __getTw();
  const call = await tw.calls.create({
    // BF_SERVER_CALLER_NUMBER_DISPLAY_v1 — show the real caller number on the
    // staff dialer instead of our own Twilio number. fromNumber is the PSTN
    // caller; fall back to our caller ID when no real number is available.
    to: `client:${identity}`,
    from: __outboundFrom(args.fromNumber), // BF_SERVER_v817_DIALER_MESSAGING - shared fallback chain
    url: `${__baseUrl()}/api/webhooks/twilio/conference/join?conf=${encodeURIComponent(friendly)}&pid=${encodeURIComponent(String(args.participantId ?? ""))}${args.multiParty ? "&multi=1" : ""}`, // BF_SERVER_v830_DIALER_CONTROLS
    method: "POST",
    statusCallback: `${__baseUrl()}/api/webhooks/twilio/call/status`, // BF_SERVER_v817_DIALER_MESSAGING - /voice/call-status never existed; conferenceWebhooks serves /call/status
    statusCallbackEvent: ["initiated","ringing","answered","completed"],
    statusCallbackMethod: "POST",
    timeout: 15, // BF_SERVER_NO_ANSWER_15S — ring staff 15s, then caller -> voicemail
  });
  await __attachLegSid(args.participantId, call.sid); // BF_SERVER_v829_DIALER_RELIABILITY
  return { callSid: call.sid };
}

export async function cancelPendingParticipantCall(participantId: string): Promise<void> {
  const p = await getParticipantById(participantId);
  if (!p?.twilio_call_sid) return;
  if (["completed","canceled","left"].includes(p.status)) return;
  try {
    const tw = __getTw();
    await tw.calls(p.twilio_call_sid).update({ status: "canceled" });
  } catch (err: any) {
    // BF_SERVER_v829_DIALER_RELIABILITY - best-effort, but logged (the leg may already have ended).
    console.warn("[voice] cancel ringing leg failed", { participantId, callSid: p.twilio_call_sid, message: err?.message });
  }
}
// v599b compat shim end ----------------------------------------------------
