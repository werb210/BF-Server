// BF_SERVER_STALLED_DEALS_v1 - the stalled-deals list for the portal: GET /api/next-actions?mine=1
import { Router } from "express";
import { safeHandler } from "../middleware/safeHandler.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { buildNextActions } from "../services/nextActions.js";

const router = Router();
router.get("/", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  if (silo !== "BF") return res.json({ ok: true, items: [] });
  const me = req.user?.id ?? req.user?.userId ?? null;
  const mine = String(req.query?.mine ?? "") === "1";
  const items = await buildNextActions("BF", 100, { ownerUserId: mine ? me : null });
  res.json({ ok: true, items });
}));
export default router;
