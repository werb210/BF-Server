import express from "express";
import { pool } from "../../db.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { respondOk } from "../../utils/respondOk.js";
// BF_SERVER_BLOCK_BI_ROUND5_CRM_SILO_RESOLVE_v1
import { resolveSiloFromRequest } from "../../middleware/silo.js";
import { createCrmMeeting } from "../../services/crmMeetings/create.js"; // BF_SERVER_DIALER_MEETINGS_v1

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
  const row = await createCrmMeeting({ userId: String(userId), silo, contactId, companyId, title, body: b }); // BF_SERVER_DIALER_MEETINGS_v1
  res.status(201).json({ ok: true, data: row });
}));

function resolveScope(req: any): { contactId: string | null; companyId: string | null } {
  const isContact = req.baseUrl?.includes("/contacts/");
  const id = req.params.id;
  return isContact ? { contactId: id, companyId: req.body?.companyId ?? null }
    : { companyId: id, contactId: req.body?.contactId ?? null };
}

export default router;
