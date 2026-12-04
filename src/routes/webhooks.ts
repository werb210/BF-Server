import { Router } from "express";
import { bumpBiOutreachToEngagedByPhone } from "../services/biOutreach.js"; // BF_SERVER_BLOCK_v345_BI_OUTREACH_ENGAGED_v1
import express from "express";
import twilio from "twilio";
import VoiceResponse from "twilio/lib/twiml/VoiceResponse.js";
import MessagingResponse from "twilio/lib/twiml/MessagingResponse.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { handleVoiceStatusWebhook } from "../modules/voice/voice.service.js";
import { pool } from "../db.js";
// BF_SERVER_VOICEMAIL_ENRICH_v8
import { enrichAndDistributeVoicemail } from "../modules/voice/voicemailEnrich.service.js";
import { eventBus } from "../events/eventBus.js";
// BF_SERVER_BLOCK_v305_TWILIO_WEBHOOK_SIGNATURES_v1 — reuse the canonical
// signature validation middleware (with full diag logging, see
// src/middleware/twilioWebhookValidation.ts) on every Twilio webhook
// instead of an inline ad-hoc check.
import { twilioWebhookValidation } from "../middleware/twilioWebhookValidation.js";
import { findCallLogByTwilioSid } from "../modules/calls/calls.repo.js"; // BF_SERVER_VOICEMAIL_PER_STAFF_v1
import { logWarnSwallowed } from "../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678

void twilio;
// BF_SERVER_v869_PHONE_MENU - has an Admin saved a phone menu? (A lookup failure keeps ring-all, logged.)
async function phoneMenuSaved(): Promise<boolean> {
  try {
    const { pool } = await import("../db.js");
    const r = await pool.query(`SELECT 1 FROM phone_menu_config WHERE id = 1`);
    return (r.rows ?? []).length > 0;
  } catch (err: any) {
    console.warn("phone_menu_lookup_failed", { message: err?.message });
    return false;
  }
}

const router = Router();

// BF_SERVER_BLOCK_v324_TWILIO_WEBHOOKS_URLENCODED_BODY_v1
// Twilio webhooks POST application/x-www-form-urlencoded data. app.ts only
// applies express.json() globally, NOT express.urlencoded(). Pre-fix every
// handler in this router received req.body = undefined (then defaulted to
// {}), with two compounding effects:
//   1. /twilio/voice/twiml: params.To was undefined, the looksLikePhone /
//      outboundFlag checks failed, and inbound calls ALL fell through to
//      the "Sorry, no agents available, please leave a message" voicemail
//      prompt instead of bridging to staff -- the user-reported symptom
//      "Twilio calling features are broken."
//   2. After v305 (signature validation), validateRequest hashes the URL
//      plus the form-encoded body params. With req.body = {} but Twilio's
//      signature computed over the actual params, every webhook 403'd
//      "invalid_signature." Even Twilio retries (5x over ~24h) fail
//      identically; the call log / SMS rows never get written.
// The fix is router-level express.urlencoded BEFORE the per-route
// twilioWebhookValidation middleware. extended:false matches Twilio's
// flat key=value body shape and matches the working voiceStatus.ts /
// twilioVoice.ts pattern (both apply the same parser per-route). express
// is now imported alongside Router for this purpose.
router.use(express.urlencoded({ extended: false }));

const BASE_URL = process.env.PUBLIC_BASE_URL ?? "https://server.boreal.financial";

// BF_SERVER_BLOCK_v305_TWILIO_WEBHOOK_SIGNATURES_v1
// Five of six Twilio webhooks previously accepted unauthenticated POSTs:
//   /twilio/voice/twiml      — built TwiML that bridged a call to a body-
//                              supplied `to` number (toll-fraud vector).
//   /twilio/voice/no-answer  — built TwiML response (lower-impact spam).
//   /twilio/voicemail        — INSERTed attacker-supplied RecordingUrl,
//                              CallSid, duration, From number into
//                              voicemails (data injection / DB junk).
//   /twilio/sms              — INSERTed attacker-supplied SMS body and
//                              From into messages (spoofed-from injection).
//   /inbound (sms alias)     — same as /twilio/sms.
// Only POST /twilio/voice (status webhook) verified x-twilio-signature.
// This block adds the canonical twilioWebhookValidation middleware to
// every webhook handler in this router so all six fail-closed on a
// missing/invalid signature. Twilio's validateRequest already does a
// timing-safe compare internally, so no separate HMAC is needed.

// ── Inbound TwiML — serve XML to ring all available staff simultaneously ─────
// BF_SERVER_BLOCK_v503_INBOUND_RING_ALL_v1
// Inbound (PSTN + mini-portal) now joins a freshly-created conference,
// then ring-alls available staff into the same conference. First answer
// wins; outstanding legs are auto-canceled on the conference's
// participant-join event in conferenceWebhooks. Voicemail fallback
// preserved for the no-staff case.

// BF_SERVER_BLOCK_BI_ROUND5_7BIS_v1 -- Voice SDK outbound calls now
// create a call_logs row on the way through this webhook so the
// downstream status callback finds it to update. Pre-fix, SDK calls
// were never logged; only REST-path outbound calls (/api/telephony/
// outbound-call) made it into call_logs.
router.post("/twilio/voice/twiml", twilioWebhookValidation, safeHandler(async (req: any, res: any) => {
  res.setHeader("Content-Type", "text/xml");
  const params = req.body ?? {};
  // BF_SERVER_v890_TWIML_STATUS_CALLBACK - the TwiML App's Status Callback URL points at this TwiML URL, so every call's
  // "completed" event arrived here as if it were a new call: it ran the no-number branch ("There is no number to call")
  // and the call's final status and duration were never recorded. A status callback (Twilio sends CallbackSource) is now
  // recorded as a status update and answered with an empty response.
  if (typeof params.CallbackSource === "string" && params.CallbackSource.trim()) {
    const sid = String(params.CallSid ?? "").trim();
    if (sid) {
      await handleVoiceStatusWebhook({
        callSid: sid,
        callStatus: typeof params.CallStatus === "string" ? params.CallStatus : null,
        callDuration: params.CallDuration ?? params.Duration ?? null,
        from: typeof params.From === "string" ? params.From : null,
        to: typeof params.To === "string" ? params.To : null,
        errorCode: params.ErrorCode ? String(params.ErrorCode) : null,
        errorMessage: typeof params.ErrorMessage === "string" ? params.ErrorMessage : null,
      });
    }
    console.log(JSON.stringify({ event: "voice_status_on_twiml_url", callSid: sid || null, callStatus: params.CallStatus ?? null }));
    res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    return;
  }
  const to = String(params.To ?? params.to ?? "").trim();
  const from = String(params.From ?? params.from ?? "").trim();
  const callSid = String(params.CallSid ?? params.callSid ?? "").trim();

  // ── v503: SDK-initiated outbound from staff browser (params.conferenceFriendly)
  // joins existing conference instead of doing legacy Dial-Number.
  const sdkConfFriendly = String(params.conferenceFriendly ?? "").trim();

  // BF_SERVER_BLOCK_v655_PIPELINE_AND_DIALER_v1
  // Single entry log so we can correlate every Twilio TwiML POST with
  // a call SID. Without this, when a dial fails at the DTLS layer the
  // BF-Server log shows nothing and we have to guess which branch ran.
  console.log(JSON.stringify({
    event: "voice_twiml_request",
    callSid: callSid || null,
    from: from || null,
    to: to || null,
    conferenceFriendly: sdkConfFriendly || null,
  }));

  // BF_SERVER_STAFF_JOIN_ROOM_v759 - a staff member pressed "Join room" on a calendar event.
  const meetingSlug = String(params.meetingSlug ?? "").trim();
  if (meetingSlug && from.startsWith("client:")) {
    const { roomBySlug, staffRoomJoinTwiml } = await import("../services/meetingRooms.js");
    const room = await roomBySlug(meetingSlug).catch((err: unknown) => {
      console.warn("[staff-join-room] room lookup failed", { slug: meetingSlug, message: err instanceof Error ? err.message : String(err) });
      return null;
    });
    console.log(JSON.stringify({ event: "staff_join_room", callSid: callSid || null, slug: meetingSlug, found: Boolean(room) }));
    return res.send(await staffRoomJoinTwiml(room, new Date(), from || null));
  }

  if (sdkConfFriendly) {
    const { default: VoiceResponse } = await import("twilio/lib/twiml/VoiceResponse.js");
    const { pool } = await import("../db.js");
    const { getConferenceByFriendly, addParticipantRow, setParticipantCallSid } = await import("../voice/conferenceService.js");
    const { getPublicBaseUrl } = await import("../voice/twilioClient.js");

    // BF_SERVER_BLOCK_v655_PIPELINE_AND_DIALER_v1
    // Retry the conference lookup once with a 250ms back-off. The conf
    // row was just INSERTed by /api/voice/calls; Twilio's TwiML POST
    // arrives ~100-200ms later, occasionally before pool/replica
    // visibility. Pre-v655 a single miss fell through to the legacy
    // stranger-call branch, which returns voicemail TwiML and trips
    // "Disconnecting… DTLS closed" on the browser.
    let conf = await getConferenceByFriendly(sdkConfFriendly);
    if (!conf) {
      await new Promise((r) => setTimeout(r, 250));
      conf = await getConferenceByFriendly(sdkConfFriendly);
    }

    if (conf) {
      const identity = from.startsWith("client:") ? from.slice("client:".length) : "";
      // Find existing caller participant row (created by /api/voice/calls) or create one.
      const r = await pool.query(
        `SELECT id FROM conference_participants
          WHERE conference_id = $1 AND identity = $2 AND status IN ('invited','ringing')
          ORDER BY created_at DESC LIMIT 1`,
        [conf.id, identity],
      );
      let pid: string;
      if (r.rows[0]?.id) {
        pid = r.rows[0].id;
        if (callSid) await setParticipantCallSid(pid, callSid);
      } else {
        pid = await addParticipantRow({
          conferenceId: conf.id, kind: "staff", identity,
          role: "moderator", displayName: identity,
        });
        if (callSid) await setParticipantCallSid(pid, callSid);
      }
      // BF_SERVER_MEETING_DIAL_FIX_v1 - the staff member dialled Boreal's own 866 (to join a meeting by its access code):
      // send their leg straight into the phone menu, so every key they press reaches the menu, instead of joining an
      // outbound conference whose far end is our own menu (key presses do not cross a conference).
      {
        const { isMainLineNumber } = await import("../voice/mainLine.js");
        if (isMainLineNumber(to)) {
          await pool.query(`UPDATE conference_participants SET status = 'left' WHERE conference_id = $1`, [conf.id])
            .catch((err: unknown) => console.warn("own_menu_line_participant_update_failed", { callSid, message: err instanceof Error ? err.message : String(err) }));
          console.log(JSON.stringify({ event: "voice_twiml_own_menu_line", callSid: callSid || null, conferenceFriendly: sdkConfFriendly }));
          const vown = new VoiceResponse();
          vown.redirect({ method: "POST" }, `${getPublicBaseUrl()}/api/webhooks/twilio/reception/greeting`);
          return res.send(vown.toString());
        }
      }
      const base = getPublicBaseUrl();
      const vrs = new VoiceResponse();
      console.log(JSON.stringify({
        event: "voice_twiml_redirect_to_conference_join",
        callSid: callSid || null,
        conferenceFriendly: sdkConfFriendly,
        conferenceId: conf.id,
        participantId: pid,
      }));
      // BF_SERVER_OUTBOUND_CALL_LOG_v1
      // Every staff outbound call from the browser dialer lands HERE, in the conference
      // branch - and this branch returns without writing a call_logs row. The only code
      // that logs an outbound call is the isSdkOutbound branch further down, which this
      // early return skips entirely. Result: outbound call logging silently died the day
      // the dialer moved to conference calling (last outbound row: 2026-05-21), while
      // inbound kept working. Seven weeks of calls exist in Twilio and in the recordings,
      // and are absent from Recents and from every contact timeline.
      //
      // Log it here, attached to the contact so it reaches the timeline. Non-fatal: a
      // logging failure must never drop a live call.
      try {
        const dialed = String(params.To ?? params.to ?? "").trim();
        if (/^\+?\d{8,15}$/.test(dialed)) {
          const { startCall } = await import("../modules/calls/calls.service.js");
          const siloParam = String(params.silo ?? params.Silo ?? "").trim().toUpperCase() || "BF";
          const appIdParam = String(params.applicationId ?? params.applicationid ?? "").trim() || null;

          // Resolve the contact by last-10-digits, the same rule the voicemail and
          // timeline resolvers use, so the call appears on the person's record.
          const cm = await pool.query<{ id: string }>(
            `SELECT id FROM contacts
              WHERE silo = $2
                AND right(regexp_replace(coalesce(phone,''), '[^0-9]', '', 'g'), 10)
                  = right(regexp_replace($1, '[^0-9]', '', 'g'), 10)
              ORDER BY created_at ASC
              LIMIT 1`,
            [dialed, siloParam],
          ).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/webhooks.ts:168", ({ rows: [] as { id: string }[] })));

          // callerId is declared further down (in the isSdkOutbound branch we never
          // reach), so resolve the same env chain here rather than reordering that code.
          const outboundFrom =
            process.env.TWILIO_CALLER_ID
            || process.env.TWILIO_FROM_NUMBER
            || process.env.TWILIO_PHONE_NUMBER
            || process.env.TWILIO_FROM
            || process.env.TWILIO_PHONE
            || null;

          await startCall({
            phoneNumber: dialed,
            fromNumber: outboundFrom,
            toNumber: dialed,
            direction: "outbound",
            status: "initiated",
            staffUserId: identity,
            twilioCallSid: callSid,
            crmContactId: cm.rows[0]?.id ?? null,
            applicationId: appIdParam,
            silo: siloParam,
          });
          console.log("[voice] outbound conference call logged", {
            callSid, to: dialed, contact_id: cm.rows[0]?.id ?? null,
          });
        }
      } catch (err: any) {
        console.error("voice_conference_call_log_failed", {
          callSid, message: err?.message ?? String(err),
        });
      }

      vrs.redirect({ method: "POST" }, `${base}/api/webhooks/twilio/conference/join?conf=${encodeURIComponent(sdkConfFriendly)}&pid=${encodeURIComponent(pid)}`);
      return res.send(vrs.toString());
    }

    // BF_SERVER_BLOCK_v655_PIPELINE_AND_DIALER_v1
    // conferenceFriendly was provided but the conference was not found
    // even after the retry. Do NOT fall through to the legacy
    // stranger-call branch — that branch returns voicemail TwiML
    // (Say + Record) which presents to the browser as
    // "Disconnecting… DTLS closed" with no accept event. Instead,
    // return a loud Say + Hangup so the operator hears a concrete
    // error and we get a single grep-able log line.
    console.log(JSON.stringify({
      event: "voice_twiml_conference_not_found_after_retry",
      callSid: callSid || null,
      conferenceFriendly: sdkConfFriendly,
    }));
    const vrErr = new VoiceResponse();
    vrErr.say(
      { voice: "Polly.Joanna" },
      "We could not reach the conference for this call. Please hang up and try again.",
    );
    vrErr.hangup();
    return res.send(vrErr.toString());
  }

  // BF_SERVER_CLIENT_CALL_CALLER_ID_v326
  // Twilio takes From verbatim as the caller ID on a call placed TO a client
  // identity. Do not send unusable numbers because Twilio rejects invalid From.
  const callerNumberOrEmpty = (raw: unknown): string => {
    const digits = String(raw ?? "").replace(/[^0-9]/g, "");
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
    if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
    return "";
  };

  // ── v503: mini-portal inbound (client:client-*) -> conference + ring-all
  if (from.startsWith("client:client-")) {
    // BF_SERVER_CLIENT_CALL_STATUS_GUARD_v353 - Twilio posts the end-of-call status
    // callback (CallStatus=completed, CallbackSource present) to this same URL.
    // It was handled as a brand-new call: a second conference was created and the
    // reused CallSid then failed with a 409 constraint_violation, leaving an orphan
    // conference behind on every Call Us! hang-up. A status callback is not a call.
    const clientCallStatus = String(req.body?.CallStatus ?? "").toLowerCase();
    if (req.body?.CallbackSource || ["completed", "canceled", "busy", "failed", "no-answer"].includes(clientCallStatus)) {
      return res.send("<Response/>");
    }
    const { default: VoiceResponse } = await import("twilio/lib/twiml/VoiceResponse.js");
    const { pool } = await import("../db.js");
    const { createConference, addParticipantRow, setParticipantCallSid, dialClientIntoConference, broadcastIncomingRing } = await import("../voice/conferenceService.js");
    const { getPublicBaseUrl } = await import("../voice/twilioClient.js");
    const available = await pool.query<{ user_id: string; twilio_identity: string }>(
      `SELECT user_id, twilio_identity FROM staff_presence
        WHERE status = 'available'
          AND last_heartbeat > now() - interval '5 minutes'
          AND twilio_identity IS NOT NULL`,
    ).catch((err: any) => { console.warn("[silent-query] routes/webhooks.ts", { message: err?.message }); return { rows: [] as any[] }; });
    const vrc = new VoiceResponse();
    if (available.rows.length === 0) {
      vrc.say({ voice: "Polly.Joanna" }, "No agents are available right now. Please leave a message after the tone.");
      vrc.record({ maxLength: 120, playBeep: true, action: "/api/webhooks/twilio/voicemail" });
      return res.send(vrc.toString());
    }
    const conf = await createConference({
      silo: "BF", direction: "client_miniportal", createdByUserId: null,
      friendlyName: `mp_${callSid.slice(-12)}_${Date.now()}`,
    });
    // BF_SERVER_CLIENT_CALL_CALLER_ID_v326
    // Resolve the applicant once and give every staff surface the same caller.
    const clientIdentity = from.slice("client:".length);
    const clientAppId = /^client-([0-9a-f-]{36})$/i.exec(clientIdentity)?.[1] ?? "";
    let clientDisplay = "Client mini-portal";
    let clientPhone = "";
    if (clientAppId) {
      const who = await pool.query<{ full_name: string | null; business_name: string | null; phone: string | null }>( // swallow-ok: failure is logged; never drop a live call
        // BF_SERVER_CALLER_COLUMNS_v351 - read columns that exist (see voiceCalls.ts).
        `SELECT CASE WHEN COALESCE(TRIM(c.name), '') = '' OR c.name ILIKE '%(application started)%' OR c.name ILIKE 'unknown' THEN NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), '') ELSE TRIM(c.name) END AS full_name, COALESCE(NULLIF(TRIM(a.name), ''), NULLIF(TRIM(a.business_legal_name), '')) AS business_name, c.phone
           FROM applications a
           LEFT JOIN contacts c ON c.id = a.contact_id
          WHERE a.id::text = $1
          LIMIT 1`,
        [clientAppId],
      ).catch((err: any) => {
        console.error("client_miniportal_caller_lookup_failed", { applicationId: clientAppId, message: err?.message });
        return { rows: [] as Array<{ full_name: string | null; business_name: string | null; phone: string | null }> };
      });
      const hit = who.rows[0];
      if (hit) {
        const name = String(hit.full_name ?? "").trim();
        const business = String(hit.business_name ?? "").trim();
        const label = [name, business].filter(Boolean).join(" · ");
        if (label) clientDisplay = label;
        clientPhone = callerNumberOrEmpty(hit.phone);
      }
    }
    console.log(JSON.stringify({
      event: "client_miniportal_caller_resolved",
      callSid: callSid || null,
      applicationId: clientAppId || null,
      hasPhone: !!clientPhone,
      display: clientDisplay,
    }));
    const callerPid = await addParticipantRow({
      conferenceId: conf.id, kind: "client_miniportal",
      identity: clientIdentity, displayName: clientDisplay,
    });
    if (callSid) await setParticipantCallSid(callerPid, callSid);
    // Ring all staff in parallel.
    const staffIds: string[] = [];
    // BF_SERVER_v829_DIALER_RELIABILITY - not awaited: answering Twilio no longer waits on one Twilio API call per staff
    // phone, which delayed the caller's audio. Each leg's CallSid is saved as it is placed (conferenceService).
    void Promise.all(available.rows.map(async (row) => {
      const pid = await addParticipantRow({
        conferenceId: conf.id, kind: "staff",
        identity: row.twilio_identity, displayName: row.twilio_identity,
      });
      staffIds.push(String(row.user_id));
      try {
        await dialClientIntoConference({
          conferenceFriendly: conf.friendly_name,
          identity: row.twilio_identity, participantId: pid,
          fromNumber: clientPhone,
        });
      } catch (e: any) { console.warn("ring_all_dial_failed", { identity: row.twilio_identity, message: e?.message }); }
    })).catch((e: any) => console.warn("ring_all_failed", { callSid, message: e?.message }));
    void broadcastIncomingRing(conf.id, clientPhone || from); // BF_SERVER_INCOMING_RING_ARGS_v1
    const base = getPublicBaseUrl();
    vrc.redirect({ method: "POST" }, `${base}/api/webhooks/twilio/conference/join?conf=${encodeURIComponent(conf.friendly_name)}&pid=${encodeURIComponent(callerPid)}`);
    return res.send(vrc.toString());
  }

  // ── v503: PSTN inbound -> conference + ring-all staff
  const looksLikePhoneFrom = /^\+?\d{8,15}$/.test(from);
  if (looksLikePhoneFrom && !from.startsWith("client:")) {
    // BF_SERVER_v869_BLOCKED_NUMBERS - a blocked caller never rings anyone (a polite message, or voicemail). Direct
    // lines, the 866 menu and ring-all all pass through here.
    {
      const { pool: blockPool } = await import("../db.js");
      const { handleBlockedCall } = await import("../voice/blockedNumbers.js");
      const { default: BlockVR } = await import("twilio/lib/twiml/VoiceResponse.js");
      const vb = new BlockVR();
      if (await handleBlockedCall(blockPool as any, vb, from, callSid || null)) return res.send(vb.toString());
    }
    // BF_SERVER_v853_KS_PHONE_SUPPORT - the Keystone number has its own menu, queues and silo (routes/ksVoice.ts).
    await (await import("../modules/ks/ksPhone.js")).refreshKsLine((await import("../db.js")).pool as any); // BF_SERVER_v970_BUSINESS_LINE_INBOUND
    if ((await import("../modules/ks/ksPhone.js")).isKsVoiceNumber(to)) {
      const { default: KsVoiceResponse } = await import("twilio/lib/twiml/VoiceResponse.js");
      const vks = new KsVoiceResponse();
      vks.redirect({ method: "POST" }, "/api/webhooks/twilio/ks/voice");
      console.log(JSON.stringify({ event: "ks_voice_redirect", callSid: callSid || null }));
      return res.send(vks.toString());
    }
    // BF_SERVER_INBOUND_CALL_LOG_v1 — record every inbound PSTN call up front so
    // the later /twilio/voice status callback can find it. Without this the
    // callback logs voice_webhook_call_not_found and the call never lands in
    // call history (true for both the reception IVR and ring-all paths below).
    try {
      const { startCall } = await import("../modules/calls/calls.service.js");
      await startCall({
        phoneNumber: from,
        fromNumber: from,
        toNumber: to || null,
        direction: "inbound",
        status: "initiated",
        staffUserId: null,
        twilioCallSid: callSid || null,
        silo: "BF",
      });
    } catch (err: any) {
      console.warn("inbound_call_log_create_failed", { callSid, message: err?.message });
    }
    const { default: VoiceResponse } = await import("twilio/lib/twiml/VoiceResponse.js");
    // BF_SERVER_DIRECT_LINES_v688 - a call to a staff member's direct number rings only them,
    // then goes to their own voicemail. Every other number (the 866 main line) keeps the receptionist.
    try {
      const { pool: dlPool } = await import("../db.js");
      const { staffForDirectNumber } = await import("../voice/directLines.js");
      const owner = await staffForDirectNumber(dlPool, to);
      if (owner) {
        const vdl = new VoiceResponse();
        // BF_SERVER_v821_DIALER - outside the owner's call hours: "{Name} is away right now..." (press 1 = ring anyway).
        const { awayStatus } = await import("../voice/callHours.js");
        const away = await awayStatus(dlPool, owner.userId);
        if (away.away) {
          const { awayTwiml } = await import("../voice/staffRing.js");
          awayTwiml(vdl, { name: owner.name.split(" ")[0] || owner.name, userId: owner.userId, urgentPassthrough: away.urgentPassthrough, ring: "direct" });
          console.log(JSON.stringify({ event: "direct_line_away", callSid, to, staffUserId: owner.userId, urgentPassthrough: away.urgentPassthrough }));
          return res.send(vdl.toString());
        }
        // BF_SERVER_v830_DIALER_CONTROLS - Busy (the dialler / portal switch) now applies to the direct line too: the
        // caller hears "{Name} is away right now", can press 1 if it is urgent, else leaves a voicemail.
        const { ownerIsBusy } = await import("../voice/callHours.js");
        if (await ownerIsBusy(dlPool, owner.userId)) {
          const { awayTwiml } = await import("../voice/staffRing.js");
          awayTwiml(vdl, { name: owner.name.split(" ")[0] || owner.name, userId: owner.userId, urgentPassthrough: true, ring: "direct" });
          console.log(JSON.stringify({ event: "direct_line_busy", callSid, to, staffUserId: owner.userId }));
          return res.send(vdl.toString());
        }
        // BF_SERVER_v820_WATCH_CALLS - an owner with the standalone Watch fallback on: the app rings for 15 s, then
        // direct-unavailable?cell=1 rings their verified cell with the press-1 screen (sequential, never parallel).
        // BF_SERVER_v821_DIALER - plus the caller card on the <Client> and recording of the bridged call.
        const { ringDirectLine } = await import("../voice/staffRing.js");
        const rung = await ringDirectLine(vdl, dlPool, { owner, from, callSid });
        console.log(JSON.stringify({ event: "direct_line_call", callSid, to, staffUserId: owner.userId, cellFallback: rung.watchCell, recorded: rung.recorded }));
        return res.send(vdl.toString());
      }
    } catch (err: any) {
      console.warn("direct_line_lookup_failed", { callSid, message: err?.message });
    }
    // BF_SERVER_v970_BUSINESS_LINE_INBOUND - the Insurance line has its own greeting and goes straight to Risk Management.
    try {
      const { pool: lnPool } = await import("../db.js");
      const { siloForLineNumber } = await import("../voice/directLines.js");
      if ((await siloForLineNumber(lnPool, to)) === "BI") {
        const vln = new VoiceResponse();
        vln.redirect({ method: "POST" }, "/api/webhooks/twilio/reception/line?silo=BI");
        return res.send(vln.toString());
      }
    } catch (err: any) {
      console.warn("business_line_lookup_failed", { callSid, message: err?.message });
    }
    // BF_SERVER_RECEPTION_v1 — hand PSTN callers to the phone menu instead of ring-all.
    // BF_SERVER_v869_PHONE_MENU - on when RECEPTION_ENABLED=true (as today) or once an Admin has saved a phone menu
    // (Settings > Phone menu); RECEPTION_ENABLED=false keeps ring-all.
    if (process.env.RECEPTION_ENABLED === "true" || (process.env.RECEPTION_ENABLED !== "false" && await phoneMenuSaved())) {
      const vredir = new VoiceResponse();
      vredir.redirect({ method: "POST" }, "/api/webhooks/twilio/reception/greeting");
      return res.send(vredir.toString());
    }
    const { pool } = await import("../db.js");
    const { createConference, addParticipantRow, setParticipantCallSid, dialClientIntoConference, broadcastIncomingRing } = await import("../voice/conferenceService.js");
    const { getPublicBaseUrl } = await import("../voice/twilioClient.js");
    const available = await pool.query<{ user_id: string; twilio_identity: string }>(
      `SELECT user_id, twilio_identity FROM staff_presence
        WHERE status = 'available'
          AND last_heartbeat > now() - interval '5 minutes'
          AND twilio_identity IS NOT NULL`,
    ).catch((err: any) => { console.warn("[silent-query] routes/webhooks.ts", { message: err?.message }); return { rows: [] as any[] }; });
    const vrp = new VoiceResponse();
    if (available.rows.length === 0) {
      vrp.say({ voice: "Polly.Joanna" }, "Thanks for calling. No agents are available right now. Please leave a message after the tone.");
      vrp.record({ maxLength: 120, playBeep: true, action: "/api/webhooks/twilio/voicemail" });
      return res.send(vrp.toString());
    }
    const conf = await createConference({
      silo: "BF", direction: "inbound", createdByUserId: null,
      friendlyName: `in_${callSid.slice(-12)}_${Date.now()}`,
    });
    const callerPid = await addParticipantRow({
      conferenceId: conf.id, kind: "pstn",
      phoneNumber: from, displayName: from,
    });
    if (callSid) await setParticipantCallSid(callerPid, callSid);
    const staffIds: string[] = [];
    // BF_SERVER_v829_DIALER_RELIABILITY - not awaited: answering Twilio no longer waits on one Twilio API call per staff
    // phone, which delayed the caller's audio. Each leg's CallSid is saved as it is placed (conferenceService).
    void Promise.all(available.rows.map(async (row) => {
      const pid = await addParticipantRow({
        conferenceId: conf.id, kind: "staff",
        identity: row.twilio_identity, displayName: row.twilio_identity,
      });
      staffIds.push(String(row.user_id));
      try {
        await dialClientIntoConference({
          conferenceFriendly: conf.friendly_name,
          identity: row.twilio_identity, participantId: pid, fromNumber: from,
        });
      } catch (e: any) { console.warn("ring_all_dial_failed", { identity: row.twilio_identity, message: e?.message }); }
    })).catch((e: any) => console.warn("ring_all_failed", { callSid, message: e?.message }));
    void broadcastIncomingRing(conf.id, from); // BF_SERVER_INCOMING_RING_ARGS_v1
    const base = getPublicBaseUrl();
    vrp.redirect({ method: "POST" }, `${base}/api/webhooks/twilio/conference/join?conf=${encodeURIComponent(conf.friendly_name)}&pid=${encodeURIComponent(callerPid)}`);
    return res.send(vrp.toString());
  }

  const outboundFlag = params.outbound === "1" || params.outbound === 1 || params.outbound === true;
  const looksLikePhone = /^\+?\d{10,15}$/.test(to);
  // BF_SERVER_BLOCK_50_v1 -- match the fallback chain used by the
  // /api/telephony/outbound-call REST endpoint so the SAME env var
  // works for both REST-initiated and WebRTC-initiated calls. If the
  // operator set the outbound number under TWILIO_FROM_NUMBER,
  // TWILIO_PHONE_NUMBER, TWILIO_FROM, or TWILIO_PHONE, those need to
  // resolve here too. Without this, Twilio's edge calls vr.dial with
  // callerId="" and rejects error 13225 "Invalid From attribute",
  // disconnecting the call within ~10ms of connect.
  const callerId =
       process.env.TWILIO_CALLER_ID
    || process.env.TWILIO_NUMBER
    || process.env.TWILIO_FROM_NUMBER
    || process.env.TWILIO_PHONE_NUMBER
    || process.env.TWILIO_FROM
    || process.env.TWILIO_PHONE
    || "";

  // BF_SERVER_BLOCK_BI_ROUND5_7BIS_v1 -- create the call_logs row on
  // the way through, but only for SDK-initiated outbound calls. The
  // "client:" prefix on params.From is Twilio's convention for an
  // SDK-originated call; the suffix is the JWT user.userId we baked
  // into the access token at /api/telephony/token, which lets us
  // reuse it as staff_user_id without an extra lookup. Everything is
  // wrapped to fail-open: a DB hiccup must not break the call.
  const rawFrom = String(params.From ?? params.from ?? "").trim();
  const isSdkOutbound = rawFrom.startsWith("client:") && looksLikePhone && to;
  // BF_SERVER_DIALLER_DIRECT_LINE_v699 - staff (not client-app "client-<applicationId>") calls show
  // the caller's own direct number, else the 866 main line. callerIdForUser never throws.
  const sdkIdentity = rawFrom.startsWith("client:") ? rawFrom.slice("client:".length).trim() : "";
  const isStaffSdkCall = Boolean(isSdkOutbound) && sdkIdentity !== "" && !sdkIdentity.startsWith("client-");
  // BF_SERVER_DIALLER_LINE_PER_BUSINESS_v1 - the dialler sends the line (business) it is calling from as the
  // "silo" parameter (iOS line switcher, portal's active business). That business's own line is shown when it has
  // one (BI, SLF, KS), else the caller's direct number, else the 866. No silo, or BF, keeps the old rule.
  const sdkCallSilo = String(params.silo ?? params.Silo ?? "").trim().toUpperCase();
  const effectiveCallerId = isStaffSdkCall
    ? (sdkCallSilo && sdkCallSilo !== "BF"
        ? await (await import("../voice/directLines.js")).callerIdForCall(pool, sdkIdentity, sdkCallSilo)
        : await (await import("../voice/directLines.js")).callerIdForUser(pool, sdkIdentity))
    : callerId;
  if (isSdkOutbound) {
    const callSid = String(params.CallSid ?? params.callSid ?? "").trim() || null;
    const identity = rawFrom.slice("client:".length).trim() || null;
    const siloParam = String(params.silo ?? params.Silo ?? "").trim().toUpperCase() || "BF";
    const applicationIdParam = (() => {
      const v = String(params.applicationId ?? params.applicationid ?? "").trim();
      return v.length > 0 ? v : null;
    })();
    try {
      const { startCall } = await import("../modules/calls/calls.service.js");
      await startCall({
        phoneNumber: to,
        fromNumber: effectiveCallerId || null,
        toNumber: to,
        direction: "outbound",
        status: "initiated",
        staffUserId: identity,
        twilioCallSid: callSid,
        applicationId: applicationIdParam,
        silo: siloParam,
      });
    } catch (err: any) {
      // Non-fatal; the call still proceeds. The downstream status
      // webhook will surface voice_webhook_call_not_found if the
      // row really did fail to land, which is the existing observable.
      // eslint-disable-next-line no-console
      console.warn("voice_twiml_call_log_create_failed", {
        callSid,
        identity,
        silo: siloParam,
        applicationId: applicationIdParam,
        message: err?.message,
        code: err?.code,
      });
    }
  }

  const vr = new VoiceResponse();
  // BF_SERVER_BLOCK_50_v1 -- guard against empty callerId. Twilio
  // rejects vr.dial with no callerId for outbound; speak the failure
  // instead so the operator hears it instead of an instant hangup.
  if ((looksLikePhone || outboundFlag) && to && !effectiveCallerId) {
    vr.say({ voice: "Polly.Joanna" },
      "Outbound calling is not configured. Please set the Twilio caller ID environment variable on the server.");
    vr.hangup();
    res.send(vr.toString());
    return;
  }
  if ((looksLikePhone || outboundFlag) && to) {
    // BF_SERVER_v821_DIALER - a staff app call placed with a bare To (no conferenceFriendly) was a plain
    // <Dial><Number>: never recorded, so never transcribed or summarised. Record it like a conference call: a call
    // record row, the notice to both parties (the callee hears it on answer, before being connected), dual channel.
    let rec: string | null = null;
    if (isStaffSdkCall && callSid) {
      const { openCallRecord, outboundRecordName } = await import("../voice/recordedDial.js");
      const { contactForPhone } = await import("../voice/watchCellFallback.js");
      const contact = await contactForPhone(pool, to);
      rec = await openCallRecord(pool, {
        friendlyName: outboundRecordName(callSid), direction: "outbound",
        silo: String(params.silo ?? params.Silo ?? "").trim().toUpperCase() || "BF",
        contactId: contact?.id ?? null, createdByUserId: sdkIdentity,
        participants: [{ kind: "staff", identity: sdkIdentity, callSid }, { kind: "pstn", phone: to }],
      });
    }
    const { RECORDING_NOTICE, consentUrl, recordingDialAttrs } = await import("../voice/recordedDial.js");
    if (rec) vr.say({ voice: "Polly.Joanna" }, RECORDING_NOTICE);
    const dial = vr.dial({ callerId: effectiveCallerId, answerOnBridge: true, timeout: 30, ...recordingDialAttrs(rec) } as any);
    if (rec) dial.number({ url: consentUrl(), method: "POST" } as any, to);
    else dial.number(to);
  } else if (rawFrom.startsWith("client:")) {
    // BF_SERVER_STAFF_LEG_NO_VOICEMAIL_v1 — a staff browser (SDK) leg that
    // lands here has no conference to join (it ended, or the callee never
    // answered). Hang up. A staff leg must never be routed to the inbound
    // "leave a message" voicemail — that produced phantom voicemails and the
    // "no agents available" the operator heard on their own outbound call.
    // BF_SERVER_v877_NO_NUMBER_CALL - a staff app call with nothing to dial (no number, no conference, no room)
    // used to drop silently. Say why, and log which parameters it carried so the app that sent it can be found.
    if (!to && !sdkConfFriendly && !meetingSlug) {
      const sent = Object.keys(params).filter((k) => !/^(AccountSid|ApiVersion|ApplicationSid|CallSid|CallStatus|Called|Caller|Direction|From|To)$/.test(k));
      console.warn(JSON.stringify({ event: "staff_call_without_number", callSid: callSid || null, from: from || null, params: sent }));
      vr.say({ voice: "Polly.Joanna" }, "There is no number to call.");
    }
    vr.hangup();
  } else {
    vr.say({ voice: "Polly.Joanna" }, "Sorry, no agents are available right now. Please leave a message after the tone.");
    vr.record({ maxLength: 120, playBeep: true, action: "/api/webhooks/twilio/voicemail" });
  }

  const twiml = vr.toString();
  console.log(JSON.stringify({ event: "voice_twiml_generated", to, from, callerId: callerId || null, twiml })); // BF_SERVER_BLOCK_v103_VOICE_TWIML_LOGGING_v1
  res.type("text/xml").send(twiml);
}));

// ── No-answer fallback — goes to voicemail ────────────────────────────────────
router.post("/twilio/voice/no-answer", twilioWebhookValidation, safeHandler(async (req: any, res: any) => {
  void req;
  res.setHeader("Content-Type", "text/xml");
  const vr = new VoiceResponse();
  vr.say({ voice: "Polly.Joanna" }, "Sorry, no agents are available right now. Please leave your name, number, and a brief message and we will call you back.");
  vr.record({
    action: `${BASE_URL}/api/webhooks/twilio/voicemail`,
    method: "POST",
    maxLength: 120,
    transcribe: false,
    playBeep: true,
  });
  res.send(vr.toString());
}));

// BF_SERVER_VOICEMAIL_UNIFY_v9
// Reception and dialer recordings share the same durable enrichment pipeline.
// Reply before starting the slow download/transcription work so Twilio does not
// time out and retry the recording callback.
router.post("/twilio/voicemail", twilioWebhookValidation, safeHandler(async (req: any, res: any) => {
  const { RecordingUrl, RecordingDuration, RecordingSid, CallSid, From } = req.body ?? {};

  // Preserve the reception IVR ownership hint; IVR calls may have no call log.
  const staffHint = typeof req.query?.staff === "string" && req.query.staff.trim()
    ? String(req.query.staff).trim()
    : null;
  const callSid = String(CallSid ?? "");
  const recordingSid = String(RecordingSid ?? CallSid ?? "");
  const fromNum = typeof From === "string" ? From : null;
  const durationSeconds = parseInt(String(RecordingDuration ?? "0"), 10) || null;

  // BF_SERVER_VOICEMAIL_BARE_ROW_v11
  // v9 removed the bare insert that used to live here, on the grounds that two
  // inserts produced duplicate voicemails. That was only true because the table
  // had no unique key. BF_SERVER_VOICEMAIL_UNIFY_v9's migration added
  // voicemails_recording_sid_uq, so the bare row and the enrichment upsert now
  // converge on one row instead of racing - and the reason the bare row existed
  // is still valid: enrichment downloads from Twilio and calls Whisper, and if
  // either is down it can throw BEFORE its own insert. Without this write there
  // would be no voicemail at all, only a log line.
  //
  // Written before the TwiML because it is two indexed statements; Twilio's
  // timeout is about the Whisper call further down, which stays detached.
  const vmStaffUserId = staffHint ?? (RecordingUrl && callSid
    ? await findCallLogByTwilioSid(callSid)
      .then((cl) => cl?.staff_user_id ?? null)
      .catch(() => null)
    : null);
  if (RecordingUrl && callSid) {
    await pool.query(
      `INSERT INTO voicemails (id, call_sid, recording_sid, recording_url, duration, from_number, staff_user_id, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (recording_sid) DO NOTHING`,
      [
        callSid,
        recordingSid,
        String(RecordingUrl),
        durationSeconds ?? 0,
        fromNum,
        vmStaffUserId,
      ],
    ).catch((e: any) =>
      console.error("voicemail_insert_failed", { call_sid: callSid, error: e?.message ?? String(e) }),
    );
  }

  res.setHeader("Content-Type", "text/xml");
  const vr = new VoiceResponse();
  vr.say({ voice: "Polly.Joanna" }, "Thank you. We will be in touch shortly. Goodbye.");
  vr.hangup();
  res.send(vr.toString());

  if (!RecordingUrl || !callSid) return;

  // Detached: transcription and blob copy take far longer than Twilio waits.
  // The row above already exists, so this upserts the enrichment onto it.
  void enrichAndDistributeVoicemail({
    callSid,
    recordingSid,
    recordingUrl: String(RecordingUrl),
    durationSeconds,
    fromNumber: fromNum,
    staffUserId: vmStaffUserId,
    silo: await (await import("../voice/directLines.js")).lineForCall(pool, req.body?.To).then((l) => l.silo).catch(() => null), // BF_SERVER_LINE_LABELS_v1
  }).catch((e: any) =>
    console.error("voicemail_enrich_failed", { call_sid: callSid, error: e?.message ?? String(e) }),
  );
}));

// ── Voice status webhook ─────────────────────────────────────────────────────
router.post(
  "/twilio/voice",
  twilioWebhookValidation,
  safeHandler(async (req: any, res: any) => {
    const payload = req.body ?? {};
    const callSid = typeof payload.CallSid === "string" ? payload.CallSid : null;
    if (callSid) {
      await handleVoiceStatusWebhook({
        callSid,
        callStatus: typeof payload.CallStatus === "string" ? payload.CallStatus : null,
        callDuration: payload.CallDuration ?? null,
        from: typeof payload.From === "string" ? payload.From : null,
        to: typeof payload.To === "string" ? payload.To : null,
        errorCode: payload.ErrorCode ? String(payload.ErrorCode) : null,
        errorMessage: typeof payload.ErrorMessage === "string" ? payload.ErrorMessage : null,
      });
    }
    res.status(200).json({ ok: true });
  })
);

// BF_SERVER_BLOCK_80_SMS_INBOUND_PERSIST_v1 - writes to communications_messages
// (was hitting non-existent `messages` table, silently swallowing the error).
// Broader phone lookup matches the voicemail handler on line 209.
async function persistInboundSms(req: any): Promise<void> {
  const { Body, From, To, MessageSid } = req.body ?? {};
  // BF_SERVER_SMS_MEDIA_v1 — capture inbound MMS media (Twilio posts NumMedia + MediaUrl0..N)
  // and stop dropping caption-less image MMS (Body empty but media present).
  const numMedia = Number.parseInt(String(req.body?.NumMedia ?? "0"), 10) || 0;
  const mediaUrl = numMedia > 0 ? (String(req.body?.MediaUrl0 ?? "").trim() || null) : null;
  if (!From || (!Body && !mediaUrl)) return;

  const fromNum = String(From);
  const toNum = typeof To === "string" ? To : null;
  const body = Body ? String(Body) : "[media]";
  const sid = typeof MessageSid === "string" ? MessageSid : null;
  // BF_SERVER_v869_BLOCKED_NUMBERS - a text from a blocked number is ignored (and logged).
  {
    const { pool: blockPool } = await import("../db.js");
    const { ignoreBlockedText } = await import("../voice/blockedNumbers.js");
    if (await ignoreBlockedText(blockPool as any, fromNum, body, sid)) return;
  }

  // BF_SERVER_BLOCK_v637_MOBILE_PHONE_AND_BACKFILL_v1 — contacts.mobile_phone does not exist.
  const contact = await pool.query<{ id: string; silo: string | null; name: string | null }>(
    /* BF_SERVER_SECONDARY_MATCH_v1 - also match the contact's secondary_phone so a text from a
       person's second number threads to the same contact; prefer a primary-phone match. */
    /* BF_SERVER_SMS_NOTIFY_CONTACT_NAME_v1 - also select name so the staff
       notification can say who texted instead of a bare phone number. */
    /* BF_SERVER_INBOUND_SMS_MERGED_CONTACT_v1
        A contact merge ARCHIVES the loser (status='archived', merged_into_id set) rather
        than deleting it, and copies the loser's phone onto the survivor's secondary_phone.
        Both records therefore match the sender's number, and the old tiebreak
        `created_at ASC` picked the OLDER row - the archived loser - every time. The inbound
        SMS then attached to a dead contact: invisible on the live contact's timeline and
        split into its own ghost thread in the SMS tab, while the bell notification still
        named the client correctly. Every merged contact was a permanent black hole for
        replies.

        Now: resolve the merge chain to its live survivor, never return an archived or
        already-merged contact, and break ties toward the most recently updated record. */
      `WITH matched AS (
         SELECT id, silo, name, status, merged_into_id, created_at, updated_at,
                (right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10)
                   = right(regexp_replace($1::text, '[^0-9]', '', 'g'), 10)) AS primary_match
           FROM contacts
          WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10)
                  = right(regexp_replace($1::text, '[^0-9]', '', 'g'), 10)
             OR right(regexp_replace(coalesce(secondary_phone, ''), '[^0-9]', '', 'g'), 10)
                  = right(regexp_replace($1::text, '[^0-9]', '', 'g'), 10)
       ),
       resolved AS (
         SELECT m.primary_match,
                coalesce(surv.id, m.id)                 AS id,
                coalesce(surv.silo, m.silo)             AS silo,
                coalesce(surv.name, m.name)             AS name,
                coalesce(surv.status, m.status)         AS status,
                coalesce(surv.updated_at, m.updated_at) AS updated_at,
                coalesce(surv.created_at, m.created_at) AS created_at
           FROM matched m
           LEFT JOIN contacts surv
             ON surv.id = m.merged_into_id
            AND coalesce(surv.status, '') <> 'archived'
            AND surv.merged_into_id IS NULL
       )
       SELECT DISTINCT ON (id) id, silo, name, primary_match
         FROM resolved
        WHERE coalesce(status, '') <> 'archived'
        ORDER BY id, primary_match DESC, updated_at DESC NULLS LAST, created_at ASC NULLS LAST
        LIMIT 1`,
    [fromNum]
  ).then((r) => r.rows[0] ?? null).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/webhooks.ts:638", null));

  let resolvedSilo = contact?.silo ?? null;
  if (!resolvedSilo && toNum) {
    const toSilo = await pool.query<{ silo: string | null }>(
      `SELECT silo
         FROM communications_messages
        WHERE right(regexp_replace(coalesce(to_number, ''), '[^0-9]', '', 'g'), 10)
            = right(regexp_replace($1::text,                '[^0-9]', '', 'g'), 10)
          AND silo IS NOT NULL
        ORDER BY created_at DESC
        LIMIT 1`,
      [toNum]
    ).then((r) => r.rows[0]?.silo ?? null).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/webhooks.ts:689", null));
    resolvedSilo = toSilo;
  }
  resolvedSilo = resolvedSilo ?? "BF";

  // BF_SERVER_v817_DIALER_MESSAGING - a text from a number with no contact used to be saved with
  // contact_id NULL, so it never showed on any contact and staff could not see who wrote. Create
  // the contact (named by the formatted number, role 'other' - the same shape smsInboundWebhook
  // uses) so the conversation groups under it in the portal and the dialler.
  let createdContactId: string | null = null;
  // Verification-code texts (a service texting a login code to our number) are not clients.
  const looksLikeCode = /(^|[^0-9])[0-9]{4,8}([^0-9]|$)/.test(body) && /\b(code|passcode|pin|otp)\b/i.test(body);
  if (!contact?.id && !looksLikeCode && fromNum.replace(/\D/g, "").length >= 10) {
    try {
      const { createContact } = await import("../services/contacts.js");
      const d = fromNum.replace(/\D/g, "");
      const ten = d.length === 11 && d.startsWith("1") ? d.slice(1) : d.length === 10 ? d : "";
      const label = ten ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : fromNum;
      const created = await createContact(pool, {
        first_name: label,
        last_name: "",
        phone: fromNum,
        role: "other",
        is_primary_applicant: false,
        silo: resolvedSilo,
      });
      createdContactId = created?.id ?? null;
    } catch (err) {
      console.warn(JSON.stringify({ event: "sms_inbound_contact_create_failed", from: fromNum, err: String(err).slice(0, 200) }));
    }
  }
  const inboundContactId: string | null = contact?.id ?? createdContactId;

  // v635_sms_match_log: log the contact lookup outcome so silent
  // persists are visible in Azure log stream.
  console.log(JSON.stringify({
    event: "sms_inbound_contact_match",
    from: fromNum,
    matched_contact_id: contact?.id ?? null,
    silo: resolvedSilo,
    sid,
  }));

  // BF_SERVER_BLOCK_v345_BI_OUTREACH_ENGAGED_v1 — an inbound SMS reply from a BI
  // outreach lead advances their pipeline stage to Engaged (matched by phone).
  void bumpBiOutreachToEngagedByPhone(fromNum);

  // ON CONFLICT on comm_messages_twilio_sid_idx (unique partial index from
  // migration 109) makes Twilio retries idempotent without a duplicate row.
  await pool.query(
    `INSERT INTO communications_messages
       (id, type, direction, status, contact_id, body, media_url, from_number, to_number, phone_number, twilio_sid, silo, created_at)
     VALUES (gen_random_uuid(), 'sms', 'inbound', 'received', $1, $2, $3, $4, $5, $4, $6, $7, now())
     ON CONFLICT (twilio_sid) WHERE twilio_sid IS NOT NULL DO NOTHING`,
    [inboundContactId, body, mediaUrl, fromNum, toNum, sid, resolvedSilo] // BF_SERVER_v817_DIALER_MESSAGING
  ).catch((err) => {
    // Surface the failure in logs instead of swallowing it silently.
    console.error({ event: "sms_inbound_persist_failed", err: String(err) });
  });

  eventBus.emit("sms.inbound.received", {
    contactId: inboundContactId, // BF_SERVER_v817_DIALER_MESSAGING
    from: fromNum,
    to: toNum,
    body,
    sid,
  });

  // BF_SERVER_SMS_NOTIFY_v1 - notify all staff (bell + push, no staff SMS) of an inbound SMS.
  try {
    const { notifyAllStaff } = await import("../services/notifications/notifyAllStaff.js");
    const preview = body.length > 120 ? body.slice(0, 120) + "..." : body;
    // BF_SERVER_SMS_NOTIFY_CONTACT_NAME_v1 - the contact is already resolved above
    // for contact_id; use their CRM name in the alert (falling back to the number
    // for unknown senders) so the bell matches what the SMS list shows.
    const senderLabel = contact?.name && contact.name.trim() ? contact.name.trim() : fromNum;
    const notifTitle = contact?.name && contact.name.trim() ? `New SMS from ${contact.name.trim()}` : "New SMS";
    await notifyAllStaff({ pool, silo: resolvedSilo, skipSms: true, notificationType: "sms_inbound", title: notifTitle, body: `${senderLabel}: ${preview}`, contextUrl: "/communications",
      watch: { category: "MESSAGE", eventType: "client_message", title: "New client message", body: "New client message" },
      // BF_SERVER_v820_WATCH_CALLS - lock-screen alert on the iPhone dialler, like iMessage: sender + short preview.
      staffAlert: { category: "SMS", type: "sms", title: senderLabel, body: Body ? preview : "Sent a picture",
        data: { contactId: inboundContactId, phone: /^\+[1-9]\d{7,14}$/.test(fromNum) ? fromNum : null, threadKind: "sms",
          senderName: contact?.name && contact.name.trim() ? contact.name.trim() : null } } }); // BF_SERVER_v822_CARPLAY
  } catch (e) { console.error("[notify] sms_inbound failed", String(e).slice(0, 150)); }
  console.log(JSON.stringify({
    event: "sms_inbound_persisted",
    contact_id: inboundContactId, // BF_SERVER_v817_DIALER_MESSAGING
    silo: resolvedSilo,
    sid,
  }));
}

// BF_SERVER_MEETING_DIAL_FIX_v1 - <Conference waitUrl> for meeting rooms. A person alone in a room used to hear only
// music and hung up thinking the call had failed (Todd, Andrew and a lender each sat alone in the same room within two
// minutes of each other on 2026-12-04). Now they are told they are the first one there and to stay on the line.
router.post("/twilio/meeting-room-wait", twilioWebhookValidation, safeHandler(async (_req: any, res: any) => {
  const { meetingRoomWaitTwiml } = await import("../services/meetingRooms.js");
  res.type("text/xml").send(await meetingRoomWaitTwiml());
}));

// ── Inbound SMS webhook ───────────────────────────────────────────────────────
// BF_SERVER_v786_ROOM_RECORDINGS - conference room status (start / end / join / leave), Twilio-signed.
// Creates the room's conferences row on the first join, records every participant and matches them to
// contacts, links the room recording to every participant, and fires meeting.completed at the end.
router.post("/twilio/meeting-room-status", twilioWebhookValidation, safeHandler(async (req: any, res: any) => {
  const roomId = String(req.query?.room ?? "").trim();
  const event = String(req.body?.StatusCallbackEvent ?? "").trim();
  const callSid = String(req.body?.CallSid ?? "").trim() || null;
  let from = String(req.body?.From ?? req.body?.Caller ?? req.query?.from ?? "").trim() || null;
  if (!roomId || !event) return res.status(200).send("");
  if (!from && callSid && event === "participant-join") {
    try {
      const { getTwilioClient } = await import("../voice/twilioClient.js");
      const call = await getTwilioClient().calls(callSid).fetch();
      from = String(call?.from ?? "") || null;
    } catch (err: any) {
      console.warn("[meeting-room] caller lookup failed", { callSid, message: err?.message ?? String(err) });
    }
  }
  try {
    const { handleRoomStatus } = await import("../services/meetingRoomConference.js");
    await handleRoomStatus({ roomId, event, callSid, conferenceSid: String(req.body?.ConferenceSid ?? "").trim() || null, from });
  } catch (err: any) {
    console.error("[meeting-room] status handling failed", { roomId, event, message: err?.message ?? String(err) });
  }
  return res.status(200).send("");
}));

router.post("/twilio/sms", twilioWebhookValidation, safeHandler(async (req: any, res: any) => {
  res.setHeader("Content-Type", "text/xml");
  const mr = new MessagingResponse();

  await persistInboundSms(req);

  // No auto-reply for now — staff replies manually from portal
  res.send(mr.toString());
}));

// Alias inbound SMS route for easier Twilio console config.
router.post("/inbound", twilioWebhookValidation, safeHandler(async (req: any, res: any) => {
  res.setHeader("Content-Type", "text/xml");
  const mr = new MessagingResponse();
  await persistInboundSms(req);
  res.send(mr.toString());
}));

// SignNow webhook (preserved)
// BF_SERVER_BLOCK_v141_SIGNNOW_WEBHOOK_REPAIR_v1 — removed the no-op
// /signnow echo. The real handler is in routes/signnow.ts and is
// mounted via rootRoutes; this echo was first-match-wins shadowing
// it because /webhooks mounts before rootRoutes in routeRegistry.
export default router;
