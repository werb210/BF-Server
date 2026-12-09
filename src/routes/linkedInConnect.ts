// BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1 - /api/linkedin-connect: invite CRM contacts to connect on LinkedIn, by hand.
//   GET  /queue?silo=&limit=          today's list (about 15 a day, never past LinkedIn's ~100 a week)
//   POST /contacts/:id/status         { status: "invited" | "connected" | "skipped" | null, linkedin_url? }
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { CAPABILITIES } from "../auth/capabilities.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { STATUSES, dailyQueue, normalizeLinkedInUrl, setLinkedInStatus } from "../services/linkedin/connectQueue.js";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const userIdOf = (req: any) => { const v = String(req.user?.userId ?? req.user?.id ?? ""); return UUID.test(v) ? v : null; };

router.use(requireAuth);

router.get("/queue", requireCapability([CAPABILITIES.CRM_READ]), safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const data = await dailyQueue(pool as any, { silo, userId: userIdOf(req), limit: Number(req.query.limit) || undefined });
  res.json({ ok: true, data });
}));

router.post("/contacts/:id/status", requireCapability([CAPABILITIES.CRM_WRITE]), safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!UUID.test(id)) return res.status(400).json({ ok: false, error: "bad_id" });
  const raw = req.body?.status;
  const status = raw === null || raw === "" ? null : String(raw);
  if (status !== null && !(STATUSES as readonly string[]).includes(status)) {
    return res.status(400).json({ ok: false, error: "bad_status", message: "Status must be invited, connected or skipped." });
  }
  let url: string | null = null;
  if (req.body?.linkedin_url) {
    url = normalizeLinkedInUrl(req.body.linkedin_url);
    if (!url) return res.status(400).json({ ok: false, error: "bad_url", message: "That is not a LinkedIn profile link (linkedin.com/in/...)." });
  }
  const row = await setLinkedInStatus(pool as any, id, status as any, userIdOf(req), url);
  if (!row) return res.status(404).json({ ok: false, error: "not_found" });
  res.json({ ok: true, data: row });
}));

export default router;
