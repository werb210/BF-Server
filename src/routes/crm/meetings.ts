import express from "express";
import { pool } from "../../db.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { respondOk } from "../../utils/respondOk.js";
// BF_SERVER_BLOCK_BI_ROUND5_CRM_SILO_RESOLVE_v1
import { resolveSiloFromRequest } from "../../middleware/silo.js";
import { createCrmMeeting, MeetingInviteError } from "../../services/crmMeetings/create.js"; // BF_SERVER_DIALER_MEETINGS_v1

const router = express.Router({ mergeParams: true });

router.get("/", safeHandler(async (req: any, res: any) => {
  const { contactId, companyId } = resolveScope(req);
  const silo = resolveSiloFromRequest(req);
  const where: string[] = ["silo = $1"]; const params: unknown[] = [silo];
  if (contactId) { params.push(contactId); where.push(`contact_id = $${params.length}`); }
  if (companyId) { params.push(companyId); where.push(`company_id = $${params.length}`); }
  const { rows } = await pool.query(
    `SELECT * FROM crm_meetings WHERE ${where.join(" AND ")}
     ORDER BY start_at DESC LIMIT 200`,
    params,
  );
  respondOk(res, rows);
}));

router.post("/", safeHandler(async (req: any, res: any) => {
  const { contactId, companyId } = resolveScope(req);
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });

  const b = req.body ?? {};
  const title = (b.title ?? "").toString().trim();
  if (!title || !b.start_at || !b.end_at)
    return res.status(400).json({ error: "title, start_at, end_at required" });

  const silo = resolveSiloFromRequest(req);
  // BF_SERVER_MEETING_INVITE_REQUIRED_v1 - with attendees (or a Teams link) the invite must really go out.
  const requireInvite = (Array.isArray(b.attendees) && b.attendees.length > 0) || b.online === true || b.meeting_type === "teams";
  try {
    const row = await createCrmMeeting({ userId: String(userId), silo, contactId, companyId, title, body: b, requireInvite }); // BF_SERVER_DIALER_MEETINGS_v1
    res.status(201).json({ ok: true, data: row });
  } catch (e) {
    if (e instanceof MeetingInviteError) return res.status(409).json({ error: e.message, code: "meeting_invite_not_sent" });
    throw e;
  }
}));

/** BF_SERVER_BI_MEETING_INVITES_v1 (Todd 2026-12-20) - the BI silo's meeting button sends a real Outlook invite (and a
 *  Teams link) from the staff member's own Microsoft account, like BF. The BI contact lives in BI-Server, so nothing here
 *  points at a BF contact; the portal logs the meeting on the BI record with the link this returns. */
export const biMeetingsRouter = express.Router();
biMeetingsRouter.post("/", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const b = req.body ?? {};
  const title = (b.title ?? "").toString().trim();
  if (!title || !b.start_at || !b.end_at) return res.status(400).json({ error: "title, start_at, end_at required" });
  const attendees = (Array.isArray(b.attendees) ? b.attendees : []).filter((a: any) => a && typeof a.address === "string" && a.address.includes("@"));
  if (!attendees.length) return res.status(400).json({ error: "Add at least one attendee email so the invite can be sent." });
  try {
    const row = await createCrmMeeting({ userId: String(userId), silo: "BI", contactId: null, companyId: null, title, body: { ...b, attendees }, requireInvite: true });
    res.status(201).json({ ok: true, data: { id: row?.id ?? null, join_url: row?.location ?? null, graph_id: row?.graph_id ?? null } });
  } catch (e) {
    if (e instanceof MeetingInviteError) return res.status(409).json({ error: e.message, code: "meeting_invite_not_sent" });
    throw e;
  }
}));

function resolveScope(req: any): { contactId: string | null; companyId: string | null } {
  const isContact = req.baseUrl?.includes("/contacts/");
  const id = req.params.id;
  return isContact ? { contactId: id, companyId: req.body?.companyId ?? null }
    : { companyId: id, contactId: req.body?.contactId ?? null };
}

export default router;
