// BF_SERVER_MAYA_VOICE_v1 (Todd 2026-12-29) - staff run the portal by voice. Two changes need the staff
// member's "yes" first, and a spoken yes is enough (Todd): moving a file's stage (BF and Boreal Risk
// Management) and sending a drafted SMS. Each preview writes a maya_pending_actions row; the agent keeps its
// id and sends it back only when the staff member's latest message is an explicit approval. A row is usable
// once, by the staff member it was made for, within 15 minutes.
// Also BI reads/writes the agent needs (find, note) as proxies, because the agent only talks to BF-Server.
import { Router, type Request, type Response } from "express";
import { pool } from "../db.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { logError } from "../observability/logger.js";
import { signServiceToken } from "../auth/serviceTokens.js";
import { verifyMayaService, audit } from "./mayaStaff.js";
import { ApplicationStage, isParkedState } from "../modules/applications/pipelineState.js";
import { transitionPipelineState } from "../modules/applications/applications.service.js";
import { sendSms } from "../modules/notifications/sms.service.js";

const router = Router();
export const MAYA_VOICE_TTL_MINUTES = 15;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Stages Maya may move a BF file to. Accepted (funded amount), Funded (funding gate), Fraud and Hold (reasons,
 * a client email) stay on the portal's own buttons. */
export const MAYA_BF_STAGES: string[] = [
  ApplicationStage.RECEIVED,
  ApplicationStage.IN_REVIEW,
  ApplicationStage.DOCUMENTS_REQUIRED,
  ApplicationStage.ADDITIONAL_STEPS_REQUIRED,
  ApplicationStage.OFF_TO_LENDER,
  ApplicationStage.OFFER,
  ApplicationStage.REJECTED,
];

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z]+/g, " ").trim();
const BF_ALIASES: Record<string, string> = {
  "new": ApplicationStage.RECEIVED,
  "review": ApplicationStage.IN_REVIEW,
  "docs required": ApplicationStage.DOCUMENTS_REQUIRED,
  "documents": ApplicationStage.DOCUMENTS_REQUIRED,
  "additional steps": ApplicationStage.ADDITIONAL_STEPS_REQUIRED,
  "lender": ApplicationStage.OFF_TO_LENDER,
  "sent to lender": ApplicationStage.OFF_TO_LENDER,
  "declined": ApplicationStage.REJECTED,
};

/** "in review", "In Review", "off to the lender" -> the stored stage name, or null. */
export function resolveBfStage(spoken: unknown): string | null {
  const s = typeof spoken === "string" ? norm(spoken).replace(/\bthe\b/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!s) return null;
  const exact = MAYA_BF_STAGES.find((st) => norm(st) === s);
  return exact ?? BF_ALIASES[s] ?? null;
}

/** BI stages are snake_case enum values; BI-Server checks the value itself. */
export function resolveBiStage(spoken: unknown): string | null {
  const s = typeof spoken === "string" ? norm(spoken) : "";
  if (!s) return null;
  const aliases: Record<string, string> = { "review": "under_review", "in review": "under_review", "new": "new_application", "documents": "documents_pending", "docs pending": "documents_pending", "sent to pgi": "sent_to_pgi", "issued": "policy_issued" };
  return aliases[s] ?? s.replace(/ /g, "_");
}

const BI_SERVER_URL = () => (process.env.BI_SERVER_URL || "https://bi-server-cse0apamgkheb9d5.canadacentral-01.azurewebsites.net").replace(/\/+$/, "");
type BiCaller = (path: string, body: Record<string, unknown>) => Promise<{ status: number; json: any }>;
let biCaller: BiCaller = async (path, body) => {
  const r = await fetch(`${BI_SERVER_URL()}/api/v1/bi${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${signServiceToken("bi-server", { source: "maya-service" })}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
/** Tests swap the BI call. */
export function _setBiCaller(fn: BiCaller): void { biCaller = fn; }

async function staffUser(id: string | null): Promise<{ id: string; name: string; role: string } | null> {
  if (!id) return null;
  const r = await pool.query<{ id: string; name: string | null; role: string }>(
    `SELECT id::text AS id, COALESCE(NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), ''), email) AS name, role
       FROM users WHERE id::text = $1 AND COALESCE(disabled, false) = false AND role IN ('Admin', 'Staff', 'Ops') LIMIT 1`,
    [id],
  );
  const u = r.rows[0];
  return u ? { id: u.id, name: u.name ?? "Staff", role: u.role } : null;
}

async function createPending(kind: string, staffUserId: string, silo: string, payload: Record<string, unknown>): Promise<string | null> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO maya_pending_actions (kind, payload, staff_user_id, silo, expires_at)
     VALUES ($1, $2::jsonb, $3, $4, now() + make_interval(mins => $5::int)) RETURNING id::text AS id`,
    [kind, JSON.stringify(payload), staffUserId, silo, MAYA_VOICE_TTL_MINUTES],
  );
  return r.rows[0]?.id ?? null;
}

/** Atomic: a preview is used once, by its own staff member, before it expires. */
async function claimPending(id: string | null, kind: string, staffUserId: string): Promise<Record<string, any> | null> {
  if (!id || !UUID.test(id)) return null;
  const r = await pool.query<{ payload: Record<string, any> }>(
    `UPDATE maya_pending_actions SET status = 'sending', decided_at = now()
      WHERE id::text = $1 AND kind = $2 AND status = 'pending' AND staff_user_id::text = $3 AND expires_at > now()
      RETURNING payload`,
    [id, kind, staffUserId],
  );
  return r.rows[0]?.payload ?? null;
}

async function finishPending(id: string, status: "sent" | "failed", result: Record<string, unknown>): Promise<void> {
  await pool.query(`UPDATE maya_pending_actions SET status = $2, result = $3::jsonb WHERE id::text = $1`, [id, status, JSON.stringify(result)]);
}

router.post(
  "/staff/move-stage",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const silo = (str(req.body?.silo) ?? "BF").toUpperCase() === "BI" ? "BI" : "BF";
    const staff = await staffUser(str(req.body?.staff_user_id) ?? str(req.body?.user_id));
    if (!staff) return res.status(403).json({ ok: false, error: "staff_user_required" });
    const confirm = req.body?.confirm === true;
    try {
      if (confirm) {
        const pendingId = str(req.body?.pending_action_id);
        const p = await claimPending(pendingId, "stage_move", staff.id);
        if (!p) return res.status(409).json({ ok: false, error: "pending_action_invalid" });
        if (p.silo === "BI") {
          const r = await biCaller("/maya/staff/move-stage", { application_id: p.application_id, stage: p.to, staff_name: staff.name });
          const ok = r.status < 300 && r.json?.ok === true;
          await finishPending(pendingId!, ok ? "sent" : "failed", { status: r.status, error: r.json?.error ?? null });
          await audit({ audience: "staff", tool: "application.move_stage", args: { silo: "BI", application_id: p.application_id, to: p.to }, ok, summary: ok ? `moved to ${p.to}` : String(r.json?.error ?? r.status), userId: staff.id });
          return ok ? res.json({ ok: true, moved: true, label: p.label, from: p.from, to: p.to }) : res.status(502).json({ ok: false, error: r.json?.error ?? "bi_move_failed" });
        }
        const cur = await pool.query<{ pipeline_state: string | null }>(`SELECT pipeline_state FROM applications WHERE id::text = $1 LIMIT 1`, [p.application_id]);
        if (cur.rows[0]?.pipeline_state !== p.from) {
          await finishPending(pendingId!, "failed", { error: "stage_changed" });
          return res.status(409).json({ ok: false, error: "stage_changed", summary: "The file moved since the preview, so nothing was changed. Ask again." });
        }
        await transitionPipelineState({ applicationId: p.application_id, nextState: p.to, actorUserId: staff.id, actorRole: staff.role as any, trigger: "maya_voice", reason: "Moved by voice through Maya" });
        await finishPending(pendingId!, "sent", { to: p.to });
        await audit({ audience: "staff", tool: "application.move_stage", args: { silo: "BF", application_id: p.application_id, to: p.to }, ok: true, summary: `moved ${p.from} -> ${p.to}`, userId: staff.id });
        return res.json({ ok: true, moved: true, label: p.label, from: p.from, to: p.to });
      }

      const applicationId = str(req.body?.application_id);
      if (!applicationId || !UUID.test(applicationId)) return res.status(400).json({ ok: false, error: "application_id_required" });
      if (silo === "BI") {
        const to = resolveBiStage(req.body?.stage);
        const brief = await biCaller("/maya/staff/application-brief", { application_id: applicationId });
        const app = brief.json?.application;
        if (brief.status >= 300 || !app) return res.status(404).json({ ok: false, error: "application_not_found" });
        const stages: string[] = Array.isArray(brief.json?.stages) ? brief.json.stages : [];
        if (!to || !stages.includes(to)) return res.status(400).json({ ok: false, error: "invalid_stage", stages });
        if (to === app.stage) return res.json({ ok: true, already: true, summary: `${app.label} is already in ${to}.` });
        const pending_action_id = await createPending("stage_move", staff.id, "BI", { silo: "BI", application_id: applicationId, label: app.label, from: app.stage, to });
        const summary = `Move ${app.label} from ${app.stage} to ${to}? Say yes to go ahead.`;
        return res.json({ ok: true, preview: true, pending_action_id, summary, expires_in_minutes: MAYA_VOICE_TTL_MINUTES });
      }
      const to = resolveBfStage(req.body?.stage);
      if (!to) return res.status(400).json({ ok: false, error: "invalid_stage", stages: MAYA_BF_STAGES, summary: "Maya can move files to Received, In Review, Documents Required, Additional Steps Required, Off to Lender, Offer or Rejected. Use the portal for Accepted, Funded, Hold and Fraud." });
      const r = await pool.query<{ pipeline_state: string | null; silo: string | null; label: string | null }>(
        `SELECT a.pipeline_state, a.silo, COALESCE(NULLIF(a.name, ''), a.id::text) AS label FROM applications a WHERE a.id::text = $1 LIMIT 1`,
        [applicationId],
      );
      const app = r.rows[0];
      if (!app || (app.silo && app.silo !== "BF")) return res.status(404).json({ ok: false, error: "application_not_found" });
      if (isParkedState(app.pipeline_state)) return res.status(400).json({ ok: false, error: "parked", summary: `${app.label} is on ${app.pipeline_state}. Take it off in the portal.` });
      if (app.pipeline_state === to) return res.json({ ok: true, already: true, summary: `${app.label} is already in ${to}.` });
      if ((app.pipeline_state === ApplicationStage.RECEIVED || app.pipeline_state === ApplicationStage.DOCUMENTS_REQUIRED) && to === ApplicationStage.OFF_TO_LENDER) {
        return res.status(400).json({ ok: false, error: "invalid_transition", summary: "A file can't go straight from Received or Documents Required to Off to Lender." });
      }
      const pending_action_id = await createPending("stage_move", staff.id, "BF", { silo: "BF", application_id: applicationId, label: app.label, from: app.pipeline_state, to });
      const summary = `Move ${app.label} from ${app.pipeline_state ?? "no stage"} to ${to}? Say yes to go ahead.`;
      return res.json({ ok: true, preview: true, pending_action_id, summary, expires_in_minutes: MAYA_VOICE_TTL_MINUTES });
    } catch (e: any) {
      logError("maya_move_stage_failed", { code: "maya_move_stage_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "move_stage_failed" });
    }
  }),
);

/** A spoken yes sends the SMS draft Maya made (comm.send_sms). Same row the portal's Send button uses. */
router.post(
  "/staff/sms-confirm",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const staff = await staffUser(str(req.body?.staff_user_id) ?? str(req.body?.user_id));
    if (!staff) return res.status(403).json({ ok: false, error: "staff_user_required" });
    const pendingId = str(req.body?.pending_action_id);
    const p = await claimPending(pendingId, "sms", staff.id);
    if (!p) return res.status(409).json({ ok: false, error: "pending_action_invalid" });
    const to = String(p.to ?? "");
    const body = String(p.body ?? "");
    try {
      const sent: any = await sendSms({ to, message: body });
      await finishPending(pendingId!, "sent", { sid: sent?.sid ?? null, by: "voice" });
      await audit({ audience: "staff", tool: "comm.send_sms", args: { to, pending_id: pendingId, confirmed_by: staff.id, by: "voice" }, ok: true, summary: `sent sms to ${to}`, userId: staff.id });
      return res.json({ ok: true, sent: true, to });
    } catch (e: any) {
      await finishPending(pendingId!, "failed", { error: String(e?.message ?? "send_failed").slice(0, 500) });
      logError("maya_voice_sms_failed", { code: "maya_voice_sms_failed", error: e?.message ?? "unknown" });
      return res.status(502).json({ ok: false, error: "send_failed" });
    }
  }),
);

router.post(
  "/staff/bi-find",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    try {
      const r = await biCaller("/maya/staff/find", { query: str(req.body?.query) ?? "" });
      return res.status(r.status < 500 ? r.status : 502).json(r.json);
    } catch (e: any) {
      logError("maya_bi_find_failed", { code: "maya_bi_find_failed", error: e?.message ?? "unknown" });
      return res.status(502).json({ ok: false, error: "bi_unreachable" });
    }
  }),
);

router.post(
  "/staff/bi-add-note",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const staff = await staffUser(str(req.body?.staff_user_id) ?? str(req.body?.user_id));
    if (!staff) return res.status(403).json({ ok: false, error: "staff_user_required" });
    const body = str(req.body?.body);
    if (!body) return res.status(400).json({ ok: false, error: "body_required" });
    try {
      const r = await biCaller("/maya/staff/add-note", { application_id: str(req.body?.application_id), body: `${body}\n- ${staff.name} (via Maya)` });
      await audit({ audience: "staff", tool: "bi.add_note", args: { application_id: str(req.body?.application_id) }, ok: r.json?.ok === true, summary: r.json?.ok ? "note added" : String(r.json?.error ?? r.status), userId: staff.id });
      return res.status(r.status < 500 ? r.status : 502).json(r.json);
    } catch (e: any) {
      logError("maya_bi_add_note_failed", { code: "maya_bi_add_note_failed", error: e?.message ?? "unknown" });
      return res.status(502).json({ ok: false, error: "bi_unreachable" });
    }
  }),
);

export default router;
