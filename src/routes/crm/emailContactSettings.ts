// BF_SERVER_EMAIL_CONTACTS_v1 - Settings > CRM > Email:
//   GET /api/crm/settings/email-contacts   { create_from_sent: "off"|"work"|"all", enrich_from_signatures: boolean }
//   PUT /api/crm/settings/email-contacts   Admin only
import { Router } from "express";
import { pool } from "../../db.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { actorId, auditFor, isAdmin } from "../../settingsPack/common.js";
import { getEmailContactSettings, saveEmailContactSettings } from "../../modules/crm/emailContacts.js";

const router = Router();

router.get("/settings/email-contacts", safeHandler(async (_req: any, res: any) => {
  res.json({ data: await getEmailContactSettings(pool) });
}));

router.put("/settings/email-contacts", safeHandler(async (req: any, res: any) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "admin_only", message: "Only an Admin can change this." });
  const saved = await saveEmailContactSettings(pool, req.body ?? {}, actorId(req));
  await auditFor(req, "crm.email_contacts.settings", saved);
  res.json({ data: saved });
}));

export default router;
