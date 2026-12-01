// BF_SERVER_ACTIVITY_PREVIEWS_v1 - POST /api/crm/activity-previews { items: [{ kind, id }] } -> { data: { "kind:id": "one line" } }
// The portal asks for the timeline items on screen; kept previews come back at once, up to 25 new ones are made.
import { Router } from "express";
import { pool } from "../../db.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { resolveSiloFromRequest } from "../../middleware/silo.js";
import { getPreviews, PREVIEW_KINDS, type PreviewRequest } from "../../modules/crm/activityPreviews.js";

const router = Router();

router.post("/activity-previews", safeHandler(async (req: any, res: any) => {
  const raw = Array.isArray(req.body?.items) ? req.body.items : [];
  const items: PreviewRequest[] = raw
    .map((x: any) => ({ kind: String(x?.kind ?? ""), id: String(x?.id ?? "") }))
    .filter((x: any) => PREVIEW_KINDS.has(x.kind) && x.id)
    .slice(0, 200);
  res.json({ data: await getPreviews(pool, resolveSiloFromRequest(req), items) });
}));

export default router;
