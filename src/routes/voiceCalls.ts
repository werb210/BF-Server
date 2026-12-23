// BF_SERVER_BLOCK_v501_OUTBOUND_CORE_v1
// Staff-initiated outbound call entry. Creates conference, dials customer
// or staff target into it. Staff browser then joins via SDK using the
// conferenceFriendly we return.

import { Router, urlencoded } from "express";
import { auth, requireAuthorization } from "../middleware/auth.js";
import { ROLES } from "../auth/roles.js"; // BF_SERVER_v821_DIALER
import { scopedRequest } from "../visibility/scopedDb.js"; // BF_SERVER_v870_CRM_DATA_MODEL
import { twilioWebhookValidation } from "../middleware/twilioWebhookValidation.js";
import { generateVoiceToken, parseVoiceTokenApp } from "../telephony/services/tokenService.js"; // BF_SERVER_VOICE_TOKEN_ROUTE_v1
import { pool } from "../db.js";

// BF_SERVER_BLOCK_CALL_CONTACT_RESOLVE_v1 — resolve the CRM contact for a dialed
// call when the client did not send one. Order: explicit contactId -> the
// application's crm_contact_id -> an existing contact by phone (last-10,
// silo-scoped). Never creates a contact. Pure + unit-tested.
type QueryRunner = (text: string, params: unknown[]) => Promise<{ rows: any[] }>;
export async function resolveCallContactId(
  q: QueryRunner,
  args: { contactId: string | null; applicationId: string | null; toPstn: string; silo: string },
): Promise<string | null> {
  if (args.contactId) return args.contactId;
  if (args.applicationId) {
    const ar = await q(
      `SELECT contact_id AS crm_contact_id FROM applications WHERE id::text = ($1)::text LIMIT 1`, // applications has contact_id (production log)
      [args.applicationId],
    ).catch((err: any) => { console.warn("[silent-query] routes/voiceCalls.ts", { message: err?.message }); return { rows: [] as any[] }; });
    const cid = (ar.rows[0]?.crm_contact_id as string | null | undefined) ?? null;
    if (cid) return cid;
  }
  if (args.toPstn) {
    const digits = args.toPstn.replace(/[^0-9]/g, "");
    const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
    if (last10) {
      const cr = await q(
        `SELECT id FROM contacts
           WHERE silo = $2 AND phone IS NOT NULL
             AND length(regexp_replace(phone, '[^0-9]', '', 'g')) >= 10
             AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
           ORDER BY created_at ASC LIMIT 1`,
        [last10, args.silo],
      ).catch((err: any) => { console.warn("[silent-query] routes/voiceCalls.ts", { message: err?.message }); return { rows: [] as any[] }; });
      return (cr.rows[0]?.id as string | undefined) ?? null;
    }
  }
  return null;
}
import {
  createConference,
  addParticipantRow,
  dialPstnIntoConference,
  dialClientIntoConference,
} from "../voice/conferenceService.js";
import { getCallerId } from "../voice/twilioClient.js";
import voiceMidCallRoutes from "./voiceMidCall.js";
// BF_SERVER_CALLER_DISPLAY_v148
import { resolveDisplayName } from "../modules/voice/callerDisplay.js";
import { safeHandler } from "../middleware/safeHandler.js"; // BF_SERVER_v789_SAFE_HANDLERS

const router = Router();

// BF_SERVER_VOICE_TOKEN_ROUTE_v1 - native iOS dialer POSTs /api/voice/token
// (body {lineId}, X-Silo header) and decodes {token}; that route did not
// exist (only GET /api/telephony/token), so every iOS call 404'd at token
// fetch. Identity-scoped token, same generator the portal/dialer-web use.
router.post("/token", auth, async (req: any, res) => {
  const identity: string = req.user?.userId || req.user?.id || req.user?.sub || "";
  if (!identity) return res.status(401).json({ error: "unauthorized" });
  try {
    // BF_SERVER_v817_IPAD_VOIP - optional `app` ("dialer" default | "portal-ios" | "dialer-android") in body, query or X-Boreal-App header picks the push credential.
    const app = parseVoiceTokenApp(req.body?.app ?? req.query?.app ?? req.get?.("X-Boreal-App"));
    const token = generateVoiceToken(identity, { app });
    // BF_SERVER_v817_DIALER_MESSAGING - register the client identity in staff_presence so the
    // IVR can ring this dialler by VoIP push even after its heartbeat goes stale.
    const { recordVoiceTokenIssued } = await import("../modules/presence/presenceService.js");
    await recordVoiceTokenIssued(String(identity), String(identity));
    return res.status(200).json({ token, identity });
  } catch (err: any) {
    console.error("[voice/token] generation failed:", err?.message || err);
    return res.status(500).json({ error: "token_generation_failed", message: String(err?.message || err) });
  }
});


function normalizeE164(raw: string): string {
  const s = (raw ?? "").trim();
  if (/^\+\d{8,15}$/.test(s)) return s;
  const digits = s.replace(/\D+/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return "";
}

// BF_SERVER_INTERNAL_RING_CALLER_v1 — internal Twilio invites carry our own
// caller ID, so resolve their caller from the live conference instead.
// BF_SERVER_CALLER_RESOLVE_v1 — resolve an inbound caller's number to a CRM
// contact (name + id + most-recent application) so the incoming-call toast
// shows who is calling and staff can open the contact mid-call. Read-only.
router.post("/resolve-caller", auth, safeHandler(async (req: any, res) => {
  const raw = typeof req.body?.phone === "string" ? req.body.phone : "";

  // BF_SERVER_INTERNAL_CALLER_v54 - a portal-to-portal ring arrives as
  // "client:<user uuid>". Resolve the user directly; never treat a UUID as a
  // phone number, which is what produced "Unknown caller".
  const clientIdentity = /^client:(.+)$/i.exec(raw.trim())?.[1]?.trim() ?? "";

  // BF_SERVER_CLIENT_APP_CALLER_v1
  // The client mini-portal mints `client-<applicationId>` (clientVoice.ts), so
  // it arrives here as "client:client-<uuid>". The v54 branch below looks the
  // remainder up in `users` - correct for a staff ring, never a match for an
  // applicant - and then blanks the phone, so the caller showed as Unknown
  // even with an application open in front of them. Resolve through the
  // application to its contact first.
  const clientAppId = /^client-([0-9a-f-]{36})$/i.exec(clientIdentity)?.[1] ?? "";
  if (clientAppId) {
    try {
      const { rows } = await pool.query(
        `SELECT c.id::text          AS contact_id,
                -- BF_SERVER_CALLER_COLUMNS_v351 - contacts has no full_name and applications
                -- has no business_name; the query threw and every Call Us! caller was Unknown.
                CASE WHEN COALESCE(TRIM(c.name), '') = '' OR c.name ILIKE '%(application started)%' OR c.name ILIKE 'unknown' THEN NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), '') ELSE TRIM(c.name) END AS full_name,
                c.phone,
                a.id::text          AS application_id,
                COALESCE(NULLIF(TRIM(a.name), ''), NULLIF(TRIM(a.business_legal_name), '')) AS business_name
           FROM applications a
           LEFT JOIN contacts c ON c.id = a.contact_id
          WHERE a.id::text = $1
          LIMIT 1`,
        [clientAppId],
      );
      const hit = rows[0];
      if (hit) {
        const display = String(hit.full_name ?? "").trim()
          || String(hit.business_name ?? "").trim()
          || null;
        if (display) {
          return res.json({
            ok: true,
            matched: true,
            isStaff: false,
            name: display,
            contactId: hit.contact_id ?? null,
            applicationId: hit.application_id,
            // BF_SERVER_CLIENT_CALL_CALLER_ID_v326
            companyName: String(hit.business_name ?? "").trim() || null,
            phone: hit.phone ?? null,
          });
        }
      }
    } catch (err: any) {
      console.error("resolve_caller_client_app_failed", { message: err?.message || String(err) });
    }
  }
  if (clientIdentity) {
    try {
      const { rows } = await pool.query(
        `SELECT id::text AS user_id, first_name, last_name, email
           FROM users WHERE id::text = ($1)::text LIMIT 1`,
        [clientIdentity],
      );
      const staff = rows[0];
      if (staff) {
        const fullName = [staff.first_name, staff.last_name]
          .map((part: unknown) => String(part ?? "").trim())
          .filter(Boolean)
          .join(" ");
        const display = fullName || (staff.email && String(staff.email).trim()) || null;
        if (display) {
          return res.json({ ok: true, matched: true, isStaff: true, name: display, userId: staff.user_id });
        }
      }
    } catch (err: any) {
      console.error("resolve_caller_identity_failed", { message: err?.message || String(err) });
    }
  }

  // Digits only mean a phone number when the caller is not an internal identity.
  const phone10 = clientIdentity ? "" : raw.replace(/[^0-9]/g, "").slice(-10);

  const conferenceFriendly = typeof req.body?.conferenceFriendly === "string"
    ? req.body.conferenceFriendly.trim()
    : "";
  if (conferenceFriendly) {
    try {
      const internal = await pool.query(
        `SELECT u.id::text AS user_id, u.first_name, u.last_name, u.email
           FROM conferences c
           JOIN conference_participants cp
             ON cp.conference_id = c.id
            AND cp.kind = 'staff'
            AND cp.identity = c.created_by_user_id::text
           JOIN users u ON u.id::text = cp.identity
          WHERE c.friendly_name = $1
            AND c.direction = 'internal'
          ORDER BY c.created_at DESC
          LIMIT 1`,
        [conferenceFriendly],
      );
      const staff = internal.rows[0];
      if (staff) {
        const fullName = [staff.first_name, staff.last_name]
          .map((part: unknown) => String(part ?? "").trim())
          .filter(Boolean)
          .join(" ");
        const display = fullName || (staff.email && String(staff.email).trim()) || null;
        return res.json({ ok: true, matched: true, isStaff: true, name: display, userId: staff.user_id });
      }
    } catch (err: any) {
      console.error("resolve_caller_internal_failed", { message: err?.message || String(err) });
    }
  }

  if (phone10.length < 10) return res.json({ ok: true, matched: false, isStaff: false, name: null });

  // BF_SERVER_VOICE_AUDIT_v686 - a colleague's own number names the colleague. It used to be checked only
  // after contacts, so a test application filed with a staff member's cell (Caden's number on a
  // "Todd Werboweski" contact) named the wrong person on every call from that phone.
  try {
    const staffFirst = await pool.query(
      `SELECT id::text AS user_id, first_name, last_name, email FROM users
        WHERE active = true AND $1 IN (right(regexp_replace(coalesce(phone_number, ''), '[^0-9]', '', 'g'), 10), right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10), right(regexp_replace(coalesce(direct_number, ''), '[^0-9]', '', 'g'), 10)) /* BF_SERVER_QUICK_CALL_NAMES_v1 - a colleague's direct line names them too */
        ORDER BY first_name ASC NULLS LAST, last_name ASC NULLS LAST LIMIT 1`, [phone10]);
    const colleague = staffFirst.rows[0];
    if (colleague) {
      const name = [colleague.first_name, colleague.last_name].map((p: unknown) => String(p ?? "").trim()).filter(Boolean).join(" ")
        || String(colleague.email ?? "").trim() || null;
      if (name) return res.json({ ok: true, matched: true, isStaff: true, name, userId: colleague.user_id });
    }
  } catch (err: any) {
    console.error("resolve_caller_staff_first_failed", { message: err?.message || String(err) });
  }
  // BF_SERVER_VOICE_AUDIT_v686 - contacts are matched only in the silo of the line or screen the call is on,
  // so an Insurance test contact can no longer name a Financial caller.
  const callSilo = String(req.body?.silo || req.headers["x-silo"] || "BF").toUpperCase();

  try {
    const { rows } = await pool.query(
      `SELECT c.id::text AS contact_id, c.name,
              coalesce(c.company_name, '') AS company,
              (SELECT a.id::text FROM applications a WHERE a.contact_id = c.id ORDER BY a.updated_at DESC NULLS LAST LIMIT 1) AS application_id,
              (SELECT a.name FROM applications a WHERE a.contact_id = c.id ORDER BY a.updated_at DESC NULLS LAST LIMIT 1) AS application_name
         FROM contacts c
        WHERE right(regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g'), 10) = $1
          AND c.silo = $2
        ORDER BY c.updated_at DESC NULLS LAST LIMIT 1`,
      [phone10, callSilo],
    );
    const r = rows[0];
    if (r) {
      const display = (r.name && String(r.name).trim()) || (r.company && String(r.company).trim()) || null;
      return res.json({ ok: true, matched: true, isStaff: false, name: display, contactId: r.contact_id, companyName: r.company || null, applicationId: r.application_id || null, applicationName: r.application_name || null });
    }
  } catch (err: any) {
    console.error("resolve_caller_contact_failed", { message: err?.message || String(err) });
  }

  // BF_SERVER_STAFF_CALLER_RESOLVE_v1 — internal callers live in users, not
  // contacts. This lookup remains independent so contact SQL failures cannot
  // suppress the staff-directory fallback.
  try {
    const staffResult = await pool.query(
      `SELECT id::text AS user_id, first_name, last_name, email
         FROM users
        WHERE active = true
          AND $1 IN (right(regexp_replace(coalesce(phone_number, ''), '[^0-9]', '', 'g'), 10), right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10), right(regexp_replace(coalesce(direct_number, ''), '[^0-9]', '', 'g'), 10)) /* BF_SERVER_QUICK_CALL_NAMES_v1 - a colleague's direct line names them too */
        ORDER BY first_name ASC NULLS LAST, last_name ASC NULLS LAST LIMIT 1`,
      [phone10],
    );
    const staff = staffResult.rows[0];
    if (!staff) return res.json({ ok: true, matched: false, isStaff: false, name: null });
    const fullName = [staff.first_name, staff.last_name]
      .map((part: unknown) => String(part ?? "").trim())
      .filter(Boolean)
      .join(" ");
    const display = fullName || (staff.email && String(staff.email).trim()) || null;
    return res.json({ ok: true, matched: true, isStaff: true, name: display, userId: staff.user_id });
  } catch (err: any) {
    console.error("resolve_caller_staff_failed", { message: err?.message || String(err) });
  }
  return res.json({ ok: true, matched: false, isStaff: false, name: null });
}));

// BF_SERVER_v831_DIALER_POLISH - incoming calls logged before v829 never recorded who answered, so only later ones can
// be told apart as missed.
export const MISSED_STATUS_SINCE = "2026-10-20T00:00:00-06:00";

// BF_SERVER_RECENT_CALLS_v1 - recent calls for the logged-in staff member, newest
// first, with the resolved contact name. Powers the dialer "Recents" list.
// BF_SERVER_v870_CRM_DATA_MODEL - calls on records this user may not see are left out, and an unlinked caller is
// named only from contacts this user may see.
router.get("/recent-calls", auth, scopedRequest, safeHandler(async (req: any, res) => {
  const userId = req.user?.userId ?? req.user?.id ?? null;
  if (!userId) return res.json({ ok: true, items: [] });
  const r = await pool
    .query(
      // BF_SERVER_v831_DIALER_POLISH - call_sid: the row's "Call summary" in the dialler needs it, and the outer list
      // dropped it, so the summary never loaded. status 'missed': an incoming call nobody answered (no answering leg was
      // recorded, which v829 started doing) - these all showed as plain "Incoming".
      // BF_SERVER_RECENT_CALLS_FAST_v2 (Dec 23) - the Phone tab took 10 s and came back empty (statement timeout): the
      // caller-name match ran a regex over every contact once per call. Now: newest 60 calls first, each contact's
      // phone digits worked out once, and the other two branches look at their newest 60 rows only.
      `WITH recent AS (
         SELECT cl.* FROM call_logs cl
          WHERE cl.staff_user_id = $1 OR (cl.direction = 'inbound' AND cl.staff_user_id IS NULL)
          ORDER BY cl.created_at DESC LIMIT 60
       ), nums AS (
         SELECT DISTINCT right(regexp_replace(phone_number, '[^0-9]', '', 'g'), 10) AS d FROM recent
          WHERE length(regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g')) >= 10
       ), cphones AS (
         SELECT c9.id, c9.name, c9.updated_at, right(regexp_replace(c9.phone, '[^0-9]', '', 'g'), 10) AS d
           FROM contacts c9 WHERE length(regexp_replace(COALESCE(c9.phone, ''), '[^0-9]', '', 'g')) >= 10
         UNION ALL
         SELECT c9.id, c9.name, c9.updated_at, right(regexp_replace(c9.secondary_phone, '[^0-9]', '', 'g'), 10) AS d
           FROM contacts c9 WHERE length(regexp_replace(COALESCE(c9.secondary_phone, ''), '[^0-9]', '', 'g')) >= 10
       ), pmatch AS (
         SELECT DISTINCT ON (p.d) p.d, p.name FROM cphones p WHERE p.d IN (SELECT d FROM nums)
          ORDER BY p.d, p.updated_at DESC NULLS LAST, p.id
       )
       SELECT id, direction, status, duration_seconds, created_at, phone_number, contact_id, contact_name, disposition, sid AS call_sid
         FROM (
           SELECT cl.id::text AS id, cl.direction,
                  CASE WHEN cl.direction = 'inbound' AND cl.answered_leg_sid IS NULL AND cl.staff_user_id IS NULL
                            AND cl.created_at >= '${MISSED_STATUS_SINCE}'::timestamptz
                            AND COALESCE(cl.status, '') NOT IN ('initiated', 'ringing', 'queued', 'in-progress')
                       THEN 'missed' ELSE cl.status END AS status,
                  cl.duration_seconds, cl.created_at,
                  cl.phone_number, cl.crm_contact_id AS contact_id,
                  -- BF_SERVER_CALLER_COLUMNS_v351 - a placeholder contact name falls back to
                  -- the person's own name, then the phone match, then the application's business.
                  COALESCE(
                    CASE WHEN COALESCE(TRIM(c.name), '') = '' OR c.name ILIKE '%(application started)%'
                              OR c.name ILIKE 'unknown'
                         THEN NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), '')
                         ELSE TRIM(c.name) END,
                    CASE WHEN pc.name ILIKE '%(application started)%' OR pc.name ILIKE 'unknown%' THEN NULL ELSE pc.name END,
                    (SELECT COALESCE(NULLIF(TRIM(ap.name), ''), NULLIF(TRIM(ap.business_legal_name), '')) FROM applications ap WHERE ap.id::text = cl.application_id::text LIMIT 1),
                    c.name
                  ) AS contact_name,
                  -- BF_SERVER_RECENT_CALLS_DISPOSITION_v203
                  cl.disposition,
                  cl.twilio_call_sid AS sid
             -- BF_SERVER_RECENT_CALLS_SPEED_v1 - take the newest 60 calls first: the phone-number match below
             -- scans contacts once per call, and running it over every call ever logged hit the statement
             -- timeout (2026-12-21), which left the Phone tab saying "None yet".
             FROM recent cl
             LEFT JOIN contacts c ON c.id = cl.crm_contact_id
             -- BF_SERVER_INBOUND_CONTACT_NAME_v1 - inbound calls carry no crm_contact_id; match the caller's number
             -- to CRM contacts on the last 10 digits (BF_SERVER_INBOUND_RECENTS_v1: shared-line inbound calls show to all).
             LEFT JOIN pmatch pc ON pc.d = right(regexp_replace(COALESCE(cl.phone_number, ''), '[^0-9]', '', 'g'), 10)
           UNION ALL
           -- BF_SERVER_BLOCK_v_OUTBOUND_RECENTS_UNION_v1 - outbound calls placed via
           -- the web dialer are recorded in crm_call_log; the conference/status
           -- webhook path that writes call_logs is unreliable, which left the Phone
           -- "Outgoing" column empty after May 2026. Surface those outbound calls
           -- here so Outgoing matches Incoming. Dedup against call_logs by call sid.
           SELECT ccl.id::text AS id, ccl.direction, 'completed'::text AS status,
                  ccl.duration_sec AS duration_seconds, ccl.created_at,
                  ccl.to_number AS phone_number, ccl.contact_id, c2.name AS contact_name,
                  NULL::text AS disposition,  -- BF_SERVER_RECENT_CALLS_UNION_v228
                  ccl.twilio_call_sid AS sid
             FROM crm_call_log ccl
             LEFT JOIN contacts c2 ON c2.id = ccl.contact_id
            -- BF_SERVER_OUTBOUND_SEEDED_OWNER_v1 - the browser dialer stamps outbound calls
            -- with the seeded-admin id (00..099) instead of the real caller, so a per-user
            -- filter hid them. Surface those too (mirrors the shared inbound line).
            WHERE ccl.id IN (SELECT x.id FROM crm_call_log x
                              WHERE (x.owner_id = $1 OR x.owner_id = '00000000-0000-0000-0000-000000000099') AND x.direction = 'outbound'
                              ORDER BY x.created_at DESC LIMIT 60)
              AND (ccl.twilio_call_sid IS NULL
                   OR NOT EXISTS (SELECT 1 FROM call_logs k WHERE k.twilio_call_sid = ccl.twilio_call_sid))
              -- BF_SERVER_RECENT_CALLS_NO_DOUBLES_v1 (Dec 23) - a dialler call is logged twice: call_logs (the call's own
              -- sid, at the start) and here (the conference sid "CF...", at the end, no number). The same call showed as two
              -- Outgoing rows, one without a Call button. Drop this copy when call_logs has the call.
              AND NOT EXISTS (SELECT 1 FROM recent k WHERE k.direction = 'outbound'
                                AND (ccl.contact_id IS NULL OR k.crm_contact_id IS NULL OR k.crm_contact_id::text = ccl.contact_id::text)
                                AND k.created_at BETWEEN ccl.created_at - make_interval(secs => COALESCE(ccl.duration_sec, 0) + 180) AND ccl.created_at + interval '60 seconds')
           UNION ALL
           -- BF_SERVER_OUTBOUND_SEEDED_OWNER_v1 - browser-dialer outbound calls are logged to
           -- call_events (event_type='call.ended') owned by the seeded-admin id (00..099).
           -- PR #2753 dropped this branch, which left the Phone "Outgoing" column empty.
           -- Restore it, surface the seeded-owner rows, and dedup by call sid.
           SELECT ce.id::text AS id, ce.direction, 'completed'::text AS status,
                  ce.duration_seconds AS duration_seconds, ce.occurred_at AS created_at,
                  ce.to_number AS phone_number, ce.contact_id, c3.name AS contact_name,
                  NULL::text AS disposition,  -- BF_SERVER_RECENT_CALLS_UNION_v228
                  ce.twilio_call_sid AS sid
             FROM call_events ce
             LEFT JOIN contacts c3 ON c3.id = ce.contact_id
            WHERE ce.id IN (SELECT y.id FROM call_events y
                             WHERE (y.user_id = $1 OR y.user_id = '00000000-0000-0000-0000-000000000099')
                               AND y.direction = 'outbound' AND y.event_type = 'call.ended'
                             ORDER BY y.occurred_at DESC LIMIT 60)
              AND (ce.twilio_call_sid IS NULL
                   OR (NOT EXISTS (SELECT 1 FROM call_logs k WHERE k.twilio_call_sid = ce.twilio_call_sid)
                       AND NOT EXISTS (SELECT 1 FROM crm_call_log k2 WHERE k2.twilio_call_sid = ce.twilio_call_sid)))
              -- BF_SERVER_RECENT_CALLS_NO_DOUBLES_v1 - the same call's end-of-call copy (conference sid, no number).
              AND NOT EXISTS (SELECT 1 FROM recent k WHERE k.direction = 'outbound'
                                AND (ce.contact_id IS NULL OR k.crm_contact_id IS NULL OR k.crm_contact_id::text = ce.contact_id::text)
                                AND k.created_at BETWEEN ce.occurred_at - make_interval(secs => COALESCE(ce.duration_seconds, 0) + 180) AND ce.occurred_at + interval '60 seconds')
         ) merged
        ORDER BY created_at DESC
        LIMIT 50`,
      [userId],
    )
    .catch((e: unknown) => { console.error("[voice.recent-calls] query_failed", (e as Error)?.message); return { rows: [] as any[] }; });
  // BF_SERVER_BLOCK_v542 - one row per outbound call (see collapseOutboundLegs).
  return res.json({ ok: true, items: collapseOutboundLegs(r.rows ?? []) });
}));

// BF_SERVER_BLOCK_v542_ONE_ROW_PER_CALL - an outbound call is written twice with
// DIFFERENT Twilio SIDs (the dialer's own leg and the PSTN leg), so the sid dedup
// above cannot catch it: one row is logged when the call starts (number, no
// duration) and one when it ends (duration, often no number, stamped at the END
// time). The Phone tab showed both. Pair a no-duration row with a timed row whose
// START (end time minus duration) is within 2 minutes, keep one row: the timed
// one, dated at the start, carrying the number so the Call button works.
export function collapseOutboundLegs(rows: any[]): any[] {
  const ms = (v: unknown) => new Date(String(v ?? "")).getTime();
  const out = rows.map((r) => ({ ...r }));
  const drop = new Set<number>();
  const timed = out
    .map((r, i) => ({ r, i, start: ms(r.created_at) - Number(r.duration_seconds ?? 0) * 1000 }))
    .filter((x) => x.r.direction !== "inbound" && Number(x.r.duration_seconds) > 0 && Number.isFinite(x.start));
  const used = new Set<number>();
  out.forEach((r, i) => {
    if (r.direction === "inbound" || Number(r.duration_seconds) > 0) return;
    const t = ms(r.created_at);
    if (!Number.isFinite(t)) return;
    const match = timed
      .filter((x) => !used.has(x.i) && Math.abs(x.start - t) <= 120_000)
      .sort((x, y) => Math.abs(x.start - t) - Math.abs(y.start - t))[0];
    if (!match) return;
    used.add(match.i);
    drop.add(i);
    const keep = out[match.i];
    keep.phone_number = keep.phone_number || r.phone_number;
    keep.contact_id = keep.contact_id || r.contact_id;
    keep.contact_name = keep.contact_name || r.contact_name;
    keep.disposition = keep.disposition || r.disposition;
    keep.created_at = r.created_at;
  });
  return out.filter((_, i) => !drop.has(i)).sort((x, y) => ms(y.created_at) - ms(x.created_at));
}

// BF_SERVER_v831_DIALER_POLISH - caller ID for the iPhone when the app is closed: every contact's number and name in
// the request's silo (voice/callerDirectory.ts). Staff only.
router.get("/caller-directory", auth, requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }), scopedRequest /* BF_SERVER_v870_CRM_DATA_MODEL */, safeHandler(async (_req: any, res) => {
  const { getSilo } = await import("../middleware/silo.js");
  const { callerDirectory } = await import("../voice/callerDirectory.js");
  const entries = await callerDirectory(pool, getSilo(res));
  return res.status(200).json({ ok: true, entries });
}));

// BF_SERVER_DIRECT_LINES_v688 - admins give each staff member their own direct number (Settings -> Phone lines).
router.get("/direct-numbers", auth, safeHandler(async (_req: any, res) => {
  const { rows } = await pool.query(
    `SELECT id::text AS id, trim(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) AS name, email, direct_number
       FROM users WHERE coalesce(active, true) = true AND role IN ('Admin','Staff','admin','staff')
      ORDER BY first_name NULLS LAST, last_name NULLS LAST`);
  return res.json({ ok: true, users: rows });
}));

// BF_SERVER_v909_AVAILABLE_NUMBERS - Admin: Twilio numbers not yet anyone's direct line (and not the main lines).
router.get("/available-numbers", auth, safeHandler(async (req: any, res) => {
  if (String(req.user?.role ?? "").toLowerCase() !== "admin") return res.status(403).json({ ok: false, error: "admin_only" });
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) return res.json({ ok: true, configured: false, numbers: [] });
  try {
    const { sharedTwilio } = await import("../lib/sharedClients.js");
    const { availableNumbers } = await import("../voice/availableNumbers.js");
    const client: any = sharedTwilio(sid, token);
    const numbers = await availableNumbers(pool, async () => (await client.incomingPhoneNumbers.list({ limit: 200 })).map((n: any) => ({ phoneNumber: String(n.phoneNumber ?? ""), friendlyName: n.friendlyName ?? null })));
    res.setHeader("Cache-Control", "no-store");
    return res.json({ ok: true, configured: true, numbers });
  } catch (err: any) {
    console.error("available_numbers_failed", { message: err?.message });
    return res.status(502).json({ ok: false, error: "twilio_unavailable", message: "Could not read the phone numbers from Twilio. Try again in a minute." });
  }
}));

router.put("/direct-numbers/:userId", auth, safeHandler(async (req: any, res) => {
  if (String(req.user?.role ?? "").toLowerCase() !== "admin") return res.status(403).json({ ok: false, error: "admin_only" });
  const raw = String(req.body?.direct_number ?? "").trim();
  const { e164 } = await import("../voice/directLines.js");
  const number = raw ? e164(raw) : null;
  if (raw && !number) return res.status(400).json({ ok: false, error: "invalid_number", message: "Enter a full phone number, e.g. +1 825 451 1768." });
  try {
    const r = await pool.query(`UPDATE users SET direct_number = $2 WHERE id::text = $1 RETURNING id::text AS id, direct_number`, [req.params.userId, number]);
    if (!r.rows[0]) return res.status(404).json({ ok: false, error: "not_found" });
    return res.json({ ok: true, user: r.rows[0] });
  } catch (err: any) {
    if (err?.code === "23505") return res.status(409).json({ ok: false, error: "number_in_use", message: "Another staff member already has that number." });
    console.error("direct_number_update_failed", { message: err?.message });
    return res.status(500).json({ ok: false, error: "update_failed" });
  }
}));

// BF_SERVER_v969_CALLER_ID_PER_BUSINESS - the outgoing line each business shows (Insurance, SLF, Keystone).
router.get("/business-lines", auth, safeHandler(async (_req: any, res) => {
  const { listSiloLines } = await import("../voice/directLines.js");
  res.json({ ok: true, lines: await listSiloLines(pool) });
}));
router.put("/business-lines/:silo", auth, safeHandler(async (req: any, res) => {
  if (String(req.user?.role ?? "").toLowerCase() !== "admin") return res.status(403).json({ ok: false, error: "admin_only" });
  const { setSiloLineNumber } = await import("../voice/directLines.js");
  try {
    return res.json({ ok: true, line: await setSiloLineNumber(pool, req.params.silo, req.body?.number) });
  } catch (err: any) {
    const code = String(err?.message ?? "");
    if (code === "unknown_business") return res.status(404).json({ ok: false, error: code });
    if (code === "invalid_number") return res.status(400).json({ ok: false, error: code, message: "Enter a full phone number, e.g. +1 888 555 0142." });
    throw err;
  }
}));

router.post("/calls", auth, async (req: any, res) => {
  const target = req.body ?? {};
  const userId: string = req.user?.userId || req.user?.id || req.user?.sub || "";
  if (!userId) return res.status(401).json({ ok: false, error: "unauthorized" });

  const silo = String(req.body?.silo || req.headers["x-silo"] || "BF").toUpperCase();
  const applicationId = target.applicationId ?? null;
  const contactId = target.contactId ?? null;

  // Mode A: PSTN  -> { to: "+1..." }
  // Mode B: staff -> { staffIdentity: "<user-uuid>" }
  let kind: "pstn" | "staff";
  let toPstn = "";
  let staffIdentity = "";
  if (target.staffIdentity && typeof target.staffIdentity === "string") {
    kind = "staff";
    staffIdentity = target.staffIdentity.trim();
  } else {
    toPstn = normalizeE164(target.to ?? "");
    if (!toPstn) return res.status(400).json({ ok: false, error: "invalid_to" });
    kind = "pstn";
  }

  try {
    const resolvedContactId = await resolveCallContactId(
      (text, params) => pool.query(text, params),
      { contactId, applicationId, toPstn, silo },
    );
    const conf = await createConference({
      createdByUserId: userId,
      silo,
      direction: kind === "staff" ? "internal" : "outbound",
      applicationId,
      contactId: resolvedContactId,
    });

    // Caller participant row (staff in browser — joined when their SDK
    // hits the conference-join webhook).
    const callerPid = await addParticipantRow({
      conferenceId: conf.id,
      kind: "staff",
      identity: userId,
      role: "moderator",
      // BF_SERVER_CALLER_DISPLAY_v148 - userId was the last resort here too.
      displayName: req.user?.name || req.user?.email || await resolveDisplayName(pool, userId),
    });

    // Callee participant row + dial.
    if (kind === "pstn") {
      // BF_SERVER_DIRECT_LINES_v688 - show the caller's own direct number when they have one.
      const { callerIdForCall } = await import("../voice/directLines.js");
      const callerId = await callerIdForCall(pool, userId, silo); // BF_SERVER_v969_CALLER_ID_PER_BUSINESS - the business's own line, else the direct number, else the 866
      if (!callerId) return res.status(503).json({ ok: false, error: "caller_id_unconfigured" });
      // BF_SERVER_v829_DIALER_RELIABILITY - dialOnJoin (the iPhone dialler): the customer is dialled when the staff
      // leg joins the conference (conferenceWebhooks /conference/join), so a staff side that fails or hangs up during
      // setup never leaves the customer ringing into an empty call.
      // BF_SERVER_MEETING_DIAL_FIX_v1 - dialling Boreal's own 866 from the app: nobody is dialled out. The staff leg goes
      // straight into the phone menu when it connects (routes/webhooks.ts), so the access code keys reach the menu.
      const { isMainLineNumber } = await import("../voice/mainLine.js");
      const ownMenuLine = isMainLineNumber(toPstn);
      const dialOnJoin = target.dialOnJoin === true || ownMenuLine;
      const calleePid = await addParticipantRow({
        conferenceId: conf.id,
        kind: "pstn",
        phoneNumber: toPstn,
        // BF_SERVER_CALLER_DISPLAY_v148 - was `?? toPstn`, which put a bare
        // E.164 string in the call UI whenever the caller did not supply a name.
        displayName: await resolveDisplayName(pool, toPstn, target.contactName),
        ...(ownMenuLine ? { status: "own_menu_line" } : dialOnJoin ? { status: "pending_dial" } : {}),
      });
      if (dialOnJoin) {
        return res.json({
          ok: true,
          conferenceId: conf.id,
          conferenceFriendly: conf.friendly_name,
          callerParticipantId: callerPid,
          calleeParticipantId: calleePid,
          calleeCallSid: null,
          dialOnJoin: target.dialOnJoin === true,
        });
      }
      const calleeSid = await dialPstnIntoConference({
        conferenceId: conf.id,
        conferenceFriendly: conf.friendly_name,
        toNumber: toPstn,
        fromNumber: callerId,
        participantId: calleePid,
      });
      return res.json({
        ok: true,
        conferenceId: conf.id,
        conferenceFriendly: conf.friendly_name,
        callerParticipantId: callerPid,
        calleeParticipantId: calleePid,
        calleeCallSid: calleeSid,
      });
    } else {
      const calleePid = await addParticipantRow({
        conferenceId: conf.id,
        kind: "staff",
        identity: staffIdentity,
        // BF_SERVER_CALLER_DISPLAY_v148 - was `?? staffIdentity`, which is how
        // a raw staff user UUID ended up displayed on quick calls.
        displayName: await resolveDisplayName(pool, staffIdentity, target.contactName),
      });
      // BF_SERVER_QUICK_CALL_NAMES_v1 - the colleague's phone shows the caller's own direct line (which names them),
      // not the company default number, which belongs to someone else and showed as "Unknown caller".
      const { directNumberFor } = await import("../voice/directLines.js");
      const callerLine = await directNumberFor(pool, userId).catch((err: unknown) => {
        console.warn("quick_call_direct_number_lookup_failed", { message: err instanceof Error ? err.message : String(err) });
        return null;
      });
      const calleeSid = await dialClientIntoConference({
        conferenceFriendly: conf.friendly_name,
        identity: staffIdentity,
        participantId: calleePid,
        ...(callerLine ? { fromNumber: callerLine } : {}),
      });
      return res.json({
        ok: true,
        conferenceId: conf.id,
        conferenceFriendly: conf.friendly_name,
        callerParticipantId: callerPid,
        calleeParticipantId: calleePid,
        calleeCallSid: calleeSid,
      });
    }
  } catch (e: any) {
    console.error("voice_calls_create_failed", { message: e?.message, code: e?.code });
    return res.status(500).json({ ok: false, error: "call_setup_failed", message: e?.message });
  }
});

router.get("/conferences/:id", auth, safeHandler(async (req, res) => {
  const { getConferenceById } = await import("../voice/conferenceService.js");
  const { pool } = await import("../db.js");
  const conf = await getConferenceById(req.params.id);
  if (!conf) return res.status(404).json({ ok: false, error: "not_found" });
  const parts = await pool.query(
    `SELECT * FROM conference_participants WHERE conference_id = $1 ORDER BY created_at`,
    [req.params.id],
  );
  const { withDisplayNames } = await import("../voice/conferenceService.js"); // BF_SERVER_QUICK_CALL_NAMES_v1
  return res.json({ ok: true, conference: conf, participants: await withDisplayNames(parts.rows) });
}));

// BF_SERVER_v784_VOICE_STATUS - the dialer posts /api/voice/status, but the
// handler lived in routes/voice.ts, which is never mounted, so every post 404'd.
// The dialer sends {callStatus}; the old schema wanted {callId, status}. Both work.
const CALL_STATUSES = new Set([
  "queued", "initiated", "ringing", "in-progress", "completed", "busy", "failed", "no-answer", "canceled",
]);
// BF_SERVER_v785_VOICE_STATUS_TWILIO - voiceIncoming.ts also points Twilio's
// statusCallback here. A request carrying X-Twilio-Signature is validated as a
// Twilio webhook; anything else still needs staff auth.
function twilioOrStaffAuth(req: any, res: any, next: any) {
  if (req.get("X-Twilio-Signature")) return twilioWebhookValidation(req, res, next);
  return auth(req, res, next);
}
router.post("/status", urlencoded({ extended: false }), twilioOrStaffAuth, (req: any, res) => {
  const body = req.body ?? {};
  const rawStatus = body.status ?? body.callStatus ?? body.CallStatus;
  const status = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  if (!CALL_STATUSES.has(status)) {
    return res.status(400).json({ ok: false, error: "invalid_status" });
  }
  const rawCallId = body.callId ?? body.callSid ?? body.CallSid;
  const callId = typeof rawCallId === "string" && rawCallId.trim() ? rawCallId.trim() : null;
  return res.status(200).json({ status: "ok", data: { received: true, callId, callStatus: status } });
});

// BF_SERVER_v821_DIALER - the caller card for the iPhone dialler's incoming-call / in-call screen.
//   GET /api/voice/caller-card?phone=<E.164>  (staff; silo from X-Silo like every other route)
//   -> { found, contactId?, name?, company?, stage?, applicationId?, lastNote? (<=140), lastContactAt?, tags? }
router.get("/caller-card", auth, requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] }), safeHandler(async (req: any, res) => {
  const { callerCardFor, toE164 } = await import("../voice/callerCard.js");
  const raw = typeof req.query?.phone === "string" ? req.query.phone : "";
  if (!toE164(raw)) return res.status(400).json({ error: { code: "invalid_phone", message: "phone must be an E.164 number, e.g. +14035550123" } });
  const { getSilo } = await import("../middleware/silo.js");
  return res.status(200).json(await callerCardFor(pool, raw, getSilo(res)));
}));

// v504b -- mid-call endpoints live on the same /voice mount
router.use("/", voiceMidCallRoutes);

export default router;
