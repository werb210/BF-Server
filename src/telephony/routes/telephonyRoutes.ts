import express, { type Request, type Response } from "express";
import { v4 as uuid } from "uuid";
import { auth } from "../../middleware/auth.js";
import { generateVoiceToken } from "../services/tokenService.js";
import { pool } from "../../db.js";
import { recomputePresence, setManualBusy } from "../../modules/presence/presenceService.js";
// BF_SERVER_PRESENCE_EXPLAIN_v142
import { explainTeam } from "../../modules/presence/explainPresence.js";
import watchCallRoutes from "../../watch/callRoutes.js";
// BF_SERVER_CALL_DISPOSITION_v145
import { CALL_DISPOSITIONS, planForDisposition } from "../../modules/calls/callDisposition.js";
import { describeCrmUpdate, safeDispositionCrmUpdate } from "../../modules/calls/dispositionCrmUpdate.js"; // BF_SERVER_CALL_OUTCOME_CRM_v273
// BF_SERVER_CALL_REF_v161
import { parseCallRef, callRefPredicate } from "../../modules/calls/callRef.js";
import { logWarnSwallowed } from "../../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678
import { replayKey } from "../../middleware/replayKey.js"; // BF_SERVER_v831_DIALER_POLISH
import { callMeetingHandler } from "../../modules/calls/callMeeting.js"; // BF_SERVER_DIALER_MEETINGS_v1

const router = express.Router();
import { sharedTwilio } from "../../lib/sharedClients.js";
import { safeHandler } from "../../middleware/safeHandler.js"; // BF_SERVER_v789_SAFE_HANDLERS // BF_SERVER_SNAT_REUSE_v784
router.use("/watch", watchCallRoutes);
const HEARTBEAT_MIN_INTERVAL_MS = 25_000;
const lastPresenceHeartbeatByUser = new Map<string, number>();

function isTwilioEnabled(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_VOICE_APP_SID &&
    process.env.TWILIO_API_KEY &&
    process.env.TWILIO_API_SECRET,
  );
}

const REQUIRED_VOICE_TOKEN_ENV = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_API_KEY",
  "TWILIO_API_SECRET",
  "TWILIO_VOICE_APP_SID",
] as const;

function getMissingVoiceTokenEnv(): string[] {
  return REQUIRED_VOICE_TOKEN_ENV.filter((key) => {
    const value = process.env[key];
    return typeof value !== "string" || value.trim().length === 0;
  });
}

// ── Voice token ──────────────────────────────────────────────────────────────
router.get("/token", auth, async (req: any, res: Response) => {
  const missingEnv = getMissingVoiceTokenEnv();
  if (missingEnv.length > 0) {
    return res.status(503).json({
      success: false,
      error: "telephony_not_configured",
      message: "Missing required Twilio env vars for voice token generation",
      missing: missingEnv,
    });
  }
  const identity: string = req.user?.userId || req.user?.id || req.user?.sub || uuid();
  try {
    const token = generateVoiceToken(identity);
    const userResult = await pool.query<{ outbound_caller_id: string | null }>(`SELECT outbound_caller_id FROM users WHERE id = $1 LIMIT 1`, [identity]).catch((err: any) => { console.warn("[silent-query] telephony/routes/telephonyRoutes.ts", { message: err?.message }); return { rows: [] as any[] }; });
    const userOutbound = userResult.rows[0]?.outbound_caller_id ?? null;
    const envOutbound = process.env.TWILIO_DEFAULT_OUTBOUND_CALLER_ID ?? null;
    const outboundCallerId = userOutbound ?? envOutbound;
    const missingOutboundCallerId = !outboundCallerId;
    // Upsert presence on token fetch — means the browser is alive
    await pool.query(
      `INSERT INTO staff_presence (user_id, twilio_identity, status, last_heartbeat, updated_at)
       VALUES ($1, $2, 'available', now(), now())
       ON CONFLICT (user_id) DO UPDATE
         -- BF_SERVER_PRESENCE_AUTO_BUSY_v1 — bump heartbeat/identity only; the
         -- recompute below derives status from reasons + hours.
         SET twilio_identity = $2, last_heartbeat = now(), updated_at = now()`,
      [identity, identity]
    ).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:65");}); // non-fatal
    await recomputePresence(identity).catch(() => {});
    return res.status(200).json({ success: true, data: { token, identity, outbound_caller_id: outboundCallerId, missing_outbound_caller_id: missingOutboundCallerId } });
  } catch (err) {
    // BF_SERVER_TELEPHONY_TOKEN_DIAG_v1 - surface the swallowed generation error
    console.error("[telephony/token] generation failed:", err);
    return res.status(500).json({
      success: false,
      error: "token_generation_failed",
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

// ── Presence ─────────────────────────────────────────────────────────────────
// BF_SERVER_BLOCK_v144_TELEPHONY_AUTH_v1 — was unauthed; leaks staff online status.
router.get("/presence", auth, async (_req: Request, res: Response) => {
  try {
    // Return staff online in last 5 minutes
    const result = await pool.query<{ user_id: string; status: string; twilio_identity: string | null }>(
      `SELECT user_id, status, twilio_identity FROM staff_presence
       WHERE last_heartbeat > now() - interval '5 minutes'
         AND status != 'offline'`
    );
    res.json({ staff: result.rows });
  } catch {
    res.json({ staff: [] });
  }
});

router.post("/presence", auth, safeHandler(async (req: any, res: Response) => {
  const status = req.body?.status;
  if (!["available", "busy", "offline"].includes(status)) {
    return res.status(400).json({ error: "status must be available, busy, or offline" });
  }
  const userId = req.user?.userId || req.user?.id;
  if (!userId) return res.status(401).json({ error: "unauthorized" });
  // BF_SERVER_v830_DIALER_CONTROLS - "offline" (the dialler going to the background, signing out) no longer touches
  // Busy and no longer counts as a heartbeat. It cleared manual_busy and stamped last_heartbeat = now(), so Busy lasted
  // only until the next app switch and a backgrounded phone looked online. Now it only ends the heartbeat.
  if (status === "offline") {
    await pool.query(
      `UPDATE staff_presence SET last_heartbeat = LEAST(last_heartbeat, now() - interval '10 minutes'), updated_at = now() WHERE user_id = $1`,
      [userId],
    ).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:presence-offline"); });
    await recomputePresence(userId).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:presence-offline-recompute"); });
    return res.json({ ok: true, status });
  }
  // BF_SERVER_PRESENCE_AUTO_BUSY_v1 — topbar toggle sets the manual_busy reason.
  const manualBusy = status === "busy";
  await pool.query(
    `INSERT INTO staff_presence (user_id, status, manual_busy, last_heartbeat, updated_at)
     VALUES ($1, 'available', $2, now(), now())
     ON CONFLICT (user_id) DO UPDATE SET manual_busy = $2, last_heartbeat = now(), updated_at = now()`,
    [userId, manualBusy]
  ).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:112");});
  await setManualBusy(userId, manualBusy).catch(() => {});
  res.json({ ok: true, status });
}));

// Heartbeat — client should call no more than once every 30 seconds to keep presence alive.
router.post("/presence/heartbeat", auth, safeHandler(async (req: any, res: Response) => {
  const userId = req.user?.userId || req.user?.id;
  if (!userId) return res.status(401).json({ error: "unauthorized" });

  const now = Date.now();
  const lastHeartbeatAt = lastPresenceHeartbeatByUser.get(userId) ?? 0;
  if (now - lastHeartbeatAt < HEARTBEAT_MIN_INTERVAL_MS) {
    {
      const pr = await pool.query(`SELECT status, coalesce(on_call,false) AS on_call FROM staff_presence WHERE user_id = $1`, [userId]).catch((err: any) => { console.warn("[silent-query] telephony/routes/telephonyRoutes.ts", { message: err?.message }); return { rows: [] as any[] }; });
      return res.json({ ok: true, throttled: true, status: pr.rows[0]?.status ?? "available", onCall: !!pr.rows[0]?.on_call });
    }
  }
  lastPresenceHeartbeatByUser.set(userId, now);

  await pool.query(
    // BF_SERVER_PRESENCE_AUTO_BUSY_v1 — bump heartbeat; recompute derives status.
    `UPDATE staff_presence SET last_heartbeat = now() WHERE user_id = $1`,
    [userId]
  ).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:137");});
  await recomputePresence(userId).catch(() => {});
  const pr = await pool.query(`SELECT status, coalesce(on_call,false) AS on_call FROM staff_presence WHERE user_id = $1`, [userId]).catch((err: any) => { console.warn("[silent-query] telephony/routes/telephonyRoutes.ts", { message: err?.message }); return { rows: [] as any[] }; });
  res.json({ ok: true, status: pr.rows[0]?.status ?? "available", onCall: !!pr.rows[0]?.on_call });
}));

// ── Call status / log ─────────────────────────────────────────────────────────
// BF_SERVER_PRESENCE_EXPLAIN_v142
// Answers "the app was open, why did the call say nobody was available".
// Returns the same rows inbound routing sees, plus the specific blocking
// reason for each, so this never has to be guessed at again.
router.get("/presence/diagnostics", auth, async (_req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(
      `SELECT user_id, twilio_identity, status, last_heartbeat,
              manual_busy, on_call, in_meeting
         FROM staff_presence
        ORDER BY last_heartbeat DESC NULLS LAST
        LIMIT 50`
    );
    const summary = explainTeam(rows as never[]);
    return res.json({
      success: true,
      data: {
        now: new Date().toISOString(),
        ...summary,
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "presence_diagnostics_failed",
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

// BF_SERVER_CALL_DISPOSITION_v145 - expose the shared workflow to dialer and portal.
router.get("/dispositions", auth, (_req: Request, res: Response) => {
  res.json({ success: true, data: { dispositions: CALL_DISPOSITIONS } });
});

// BF_SERVER_v829_DIALER_RELIABILITY - the iPhone dialler reports what happened on its own calls (answer tapped, audio
// handed over, connected, failures) in batches, so a slow or failed call can be traced afterwards. The shipped app had
// no error reporting at all.
//   POST /api/telephony/client-events { appVersion?, events: [{ event, at (ISO), callRef?, metadata? }] } (<= 100)
router.post("/client-events", auth, safeHandler(async (req: any, res: Response) => {
  const userId = req.user?.userId || req.user?.id || req.user?.sub || null;
  const { normalizeClientEvents } = await import("../../modules/calls/dialerClientEvents.js");
  const events = normalizeClientEvents(req.body?.events);
  if (!events.length) return res.status(400).json({ ok: false, error: "no_events" });
  const appVersion = typeof req.body?.appVersion === "string" ? req.body.appVersion.slice(0, 40) : null;
  await pool.query(
    `INSERT INTO dialer_client_events (user_id, app_version, event, call_ref, metadata, occurred_at)
     SELECT $1::uuid, $2, e.event, e.call_ref, e.metadata, e.occurred_at
       FROM jsonb_to_recordset($3::jsonb) AS e(event text, call_ref text, metadata jsonb, occurred_at timestamptz)`,
    [userId, appVersion, JSON.stringify(events)],
  );
  return res.json({ ok: true, stored: events.length });
}));

// BF_SERVER_v831_DIALER_POLISH - an outcome resent from the dialler's offline queue writes one CRM note, not two.
router.post("/calls/:id/disposition", auth, replayKey("disposition"), async (req: any, res: Response) => {
  // BF_SERVER_CALL_REF_v161 - the dialer only ever holds a Twilio CallSid, so
  // accept either that or our own call id.
  const ref = parseCallRef(req.params.id);
  if (!ref) return res.status(400).json({ success: false, error: "invalid_call_id" });
  const id = ref.value;
  const plan = planForDisposition(req.body?.disposition);
  if (!plan) return res.status(400).json({ success: false, error: "unknown_disposition" });
  const staffUserId = req.user?.userId || req.user?.id || req.user?.sub;
  if (!staffUserId) return res.status(401).json({ success: false, error: "unauthenticated" });

  try {
    // BF_SERVER_v829_DIALER_RELIABILITY - an inbound call is logged under the caller's CallSid; the dialler holds its
    // own leg's sid. findCallForStaff resolves either (and claims an unattributed inbound call for the caller's leg).
    const { findCallForStaff } = await import("../../modules/calls/callAttribution.js");
    const found = await findCallForStaff(pool, ref, String(staffUserId));
    if (!found) return res.status(404).json({ success: false, error: "call_not_found", message: "This call isn't linked to you, so the outcome could not be saved." });
    await pool.query(`UPDATE call_logs SET disposition = $1, updated_at = now() WHERE id = $2::uuid`, [plan.disposition, found.id]);
    const row: any = { id: found.id, contact_id: found.contactId, silo: found.silo };

    // BF_SERVER_v829_DIALER_RELIABILITY - the task is keyed on the call_logs id. It was keyed on the ref, which for a
    // CallSid ("CA...") failed the ::uuid cast, so no task was ever made while the app was told one was.
    let followUpCreated = false;
    if (plan.followUp && row?.contact_id) {
      await pool.query(
        `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, contact_id, source, source_ref_id)
         SELECT $1, $2, $3, 'TODO', 'MEDIUM', now() + ($4 || ' days')::interval, $5::uuid, $6::uuid, 'CALL_DISPOSITION', $7::uuid
          WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE source = 'CALL_DISPOSITION' AND source_ref_id = $7::uuid)`,
        [row.silo, plan.followUp.label, `Auto-created from call outcome: ${plan.disposition}`,
          String(plan.followUp.days), staffUserId, row.contact_id, row.id],
      ).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:205");});
      const made = await pool.query(`SELECT 1 FROM tasks WHERE source = 'CALL_DISPOSITION' AND source_ref_id = $1::uuid LIMIT 1`, [row.id])
        .catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:followup-check", { rows: [] as any[] }));
      followUpCreated = made.rows.length > 0;
    }

    // BF_SERVER_CALL_OUTCOME_CRM_v273 - update the contact itself, then note what changed.
    const crmUpdate = await safeDispositionCrmUpdate(row?.contact_id, plan.disposition, (sql, params) => pool.query(sql, params as any[]));

    if (row?.contact_id) {
      await pool.query(
        `INSERT INTO crm_notes (body, contact_id, silo) VALUES ($1, $2::uuid, $3)`,
        [plan.timelineNote + (crmUpdate ? describeCrmUpdate(crmUpdate) : ""), row.contact_id, row.silo],
      ).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:218");});
    }

    return res.json({
      success: true,
      data: {
        callId: id,
        disposition: plan.disposition,
        followUpCreated, // BF_SERVER_v829_DIALER_RELIABILITY - only when the task exists
        suppressOutreach: plan.suppressOutreach,
        crmUpdate, // v273
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "disposition_failed",
      message: err instanceof Error ? err.message : String(err),
    });
  }
});

// BF_SERVER_DIALER_MEETINGS_v1 - book or log a meeting from the dialler after a call.
router.post("/calls/:id/meeting", auth, replayKey("call_meeting"), safeHandler(callMeetingHandler));

router.get("/call-status", auth, safeHandler(async (_req, res) => {
  const result = await pool.query(
    `SELECT id, phone_number, direction, status, duration_seconds, created_at
     FROM call_logs ORDER BY created_at DESC LIMIT 50`
  ).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:244", ({ rows: [] })));
  res.json({ calls: result.rows });
}));

// BF_SERVER_BLOCK_v144_TELEPHONY_AUTH_v1 — was unauthed.
router.post("/call-status", auth, (_req: Request, res: Response) => { res.json({ updated: true }); });

// ── Outbound call ─────────────────────────────────────────────────────────────
router.post("/outbound-call", auth, async (req: any, res: Response) => {
  const { to, contactId, applicationId } = req.body ?? {};
  if (!to) return res.status(400).json({ error: "to is required" });
  if (!isTwilioEnabled()) return res.status(503).json({ error: "Telephony not configured" });

  // BF_SERVER_BLOCK_v326_OUTBOUND_CALL_FROM_ENV_FALLBACK_v1
  // Same env-var-name mismatch as v325 (which fixed it in
  // /api/communications/sms). Pre-fix this read:
  //   TWILIO_FROM_NUMBER ?? TWILIO_PHONE_NUMBER ?? TWILIO_CALLER_ID
  // None of TWILIO_FROM_NUMBER or TWILIO_CALLER_ID are recognized in
  // src/config/schema.ts -- only TWILIO_PHONE, TWILIO_FROM, TWILIO_NUMBER,
  // TWILIO_PHONE_NUMBER are validated. So if the operator set their
  // outbound caller ID under TWILIO_FROM / TWILIO_PHONE / TWILIO_NUMBER
  // (the most common Twilio naming conventions), this endpoint 503'd
  // "TWILIO_FROM_NUMBER not set" and staff "Call client" buttons in
  // the pipeline / CRM / drawer all failed silently because the UI's
  // catch swallows the 503.
  // Match v325's fallback chain exactly so the same env var works for
  // both outbound voice and outbound SMS.
  const from = process.env.TWILIO_FROM_NUMBER
    ?? process.env.TWILIO_PHONE_NUMBER
    ?? process.env.TWILIO_FROM
    ?? process.env.TWILIO_PHONE
    ?? process.env.TWILIO_NUMBER
    ?? process.env.TWILIO_CALLER_ID;
  if (!from) return res.status(503).json({ error: "Twilio FROM number not set (set TWILIO_PHONE_NUMBER or TWILIO_FROM or TWILIO_PHONE)" });

  try {
    const { default: twilio } = await import("twilio");
    const client: any = sharedTwilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!);
    const call = await client.calls.create({
      to,
      from,
      url: `${process.env.PUBLIC_BASE_URL ?? "https://server.boreal.financial"}/api/webhooks/twilio/voice/twiml`,
      statusCallback: `${process.env.PUBLIC_BASE_URL ?? "https://server.boreal.financial"}/api/webhooks/twilio/voice`,
      statusCallbackMethod: "POST",
    });
    // Log the call.
    // BF_SERVER_BLOCK_BI_ROUND5_B_v1 -- include silo so BI silo
    // outbound calls log as silo='BI' instead of falling through
    // to the column default 'BF'. Source: resolveSiloFromRequest
    // (X-Silo header / ?silo / allowlist / user primary).
    const staffId = req.user?.userId;
    const { resolveSiloFromRequest } = await import("../../middleware/silo.js");
    const silo = resolveSiloFromRequest(req);
    await pool.query(
      `INSERT INTO call_logs (id, phone_number, from_number, to_number, twilio_call_sid,
         direction, status, staff_user_id, crm_contact_id, application_id, silo, created_at, started_at)
       VALUES (gen_random_uuid(), $1, $2, $1, $3, 'outbound', 'initiated', $4, $5, $6, $7, now(), now())
       ON CONFLICT DO NOTHING`,
      [to, from, call.sid, staffId ?? null, contactId ?? null, applicationId ?? null, silo]
    ).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "telephony/routes/telephonyRoutes.ts:300");});
    res.json({ success: true, callSid: call.sid });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? "call_failed" });
  }
});

// BF_SERVER_BLOCK_v695_QUICK_CALL_v1 — staff quick-call slots for the dialer.
// GET returns callable staff (with their twilio identity + presence) plus the
// caller's saved 3 picks; PUT saves the caller's picks (staff user ids).
router.get("/quick-call", auth, safeHandler(async (req: any, res: Response) => {
  const userId = req.user?.userId || req.user?.id;
  if (!userId) return res.status(401).json({ error: "unauthorized" });
  const staff = await pool.query(
    `SELECT u.id AS user_id,
            NULLIF(trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')), '') AS name,
            u.email,
            u.profile_image_url,
            sp.twilio_identity AS identity,
            (sp.status = 'available' AND sp.last_heartbeat > now() - interval '5 minutes') AS online
       FROM users u
       LEFT JOIN staff_presence sp ON sp.user_id = u.id
      -- BF_SERVER_BLOCK_v825_QUICKCALL_MATCH_TEAM_LIST: use the EXACT filter as /api/team/users
      -- (listStaffUsers) so quick-call shows the same staff. The old v788 query also tested the
      -- legacy u.active / u.disabled columns, which wrongly excluded staff (e.g. Caden) whose
      -- legacy active=false even though is_active=true and status=ACTIVE.
      WHERE COALESCE(u.is_active, true) = true
        AND u.deleted_at IS NULL
        AND u.role IN ('Admin', 'Staff', 'Ops', 'Marketing')
        AND u.id <> $1
      ORDER BY name NULLS LAST, u.email`,
    [userId],
  );
  const me = await pool.query(
    `SELECT coalesce(quick_call_slots, '[]'::jsonb) AS slots FROM users WHERE id = $1`,
    [userId],
  );
  res.json({
    staff: staff.rows.map((r: any) => ({
      userId: r.user_id,
      name: r.name || r.email,
      identity: r.identity ?? null,
      avatarUrl: r.profile_image_url ?? null,
      online: !!r.online,
    })),
    slots: Array.isArray(me.rows[0]?.slots) ? me.rows[0].slots : [],
  });
}));

router.put("/quick-call", auth, safeHandler(async (req: any, res: Response) => {
  const userId = req.user?.userId || req.user?.id;
  if (!userId) return res.status(401).json({ error: "unauthorized" });
  const slots = Array.isArray(req.body?.slots)
    ? req.body.slots.filter((x: unknown) => typeof x === "string").slice(0, 3)
    : [];
  await pool.query(`UPDATE users SET quick_call_slots = $2::jsonb WHERE id = $1`, [userId, JSON.stringify(slots)]);
  res.json({ ok: true, slots });
}));

export default router;
