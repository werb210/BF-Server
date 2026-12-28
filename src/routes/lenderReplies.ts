// BF_SERVER_LENDER_REPLY_READER_v1 - staff view of what Maya read in lender emails for one file.
//   GET  /api/lender-replies/applications/:id                       Admin, Staff: the emails read, newest first, with any draft offer
//   POST /api/lender-replies/applications/:id/offers/:offerId/add   Admin, Staff: add Maya's draft offer to the file's offers
//   POST /api/lender-replies/applications/:id/offers/:offerId/dismiss  Admin, Staff: throw the draft away
// 404 when the file is not in the caller's silo.
import { Router } from "express";
import { pool } from "../db.js";
import { auth, requireAuthorization } from "../middleware/auth.js";
import { ROLES } from "../auth/roles.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { getSilo } from "../middleware/silo.js";

const router = Router();
const staff = [auth, requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF] })];

async function inSilo(id: string, res: any): Promise<boolean> {
  const silo = getSilo(res) ?? null;
  const r = await pool.query(`SELECT 1 FROM applications WHERE id::text = $1 AND ($2::text IS NULL OR silo IS NULL OR upper(silo) = upper($2::text))`, [id, silo]);
  return r.rows.length > 0;
}

router.get("/applications/:id", ...staff, safeHandler(async (req: any, res) => {
  const id = String(req.params.id);
  if (!(await inSilo(id, res))) return res.status(404).json({ ok: false, error: "not_found" });
  const r = await pool.query(
    `SELECT r.message_id, r.kind, r.summary, r.received_at, r.decided, l.name AS lender,
            o.id::text AS offer_id, o.amount::text AS amount, o.rate_factor, o.term, o.payment_frequency, o.expiry_date, o.maya_draft
       FROM lender_reply_reads r LEFT JOIN lenders l ON l.id::text = r.lender_id LEFT JOIN offers o ON o.id = r.offer_id
      WHERE r.application_id = $1 AND r.kind <> 'other' ORDER BY r.received_at DESC NULLS LAST LIMIT 50`, [id]);
  res.json({ ok: true, data: r.rows });
}));

router.post("/applications/:id/offers/:offerId/:action(add|dismiss)", ...staff, safeHandler(async (req: any, res) => {
  const id = String(req.params.id);
  if (!(await inSilo(id, res))) return res.status(404).json({ ok: false, error: "not_found" });
  const add = req.params.action === "add";
  const r = await pool.query(
    `UPDATE offers SET maya_draft = false, is_archived = CASE WHEN $3 THEN false ELSE true END, archived_at = CASE WHEN $3 THEN NULL ELSE now() END, updated_at = now()
      WHERE id::text = $1 AND application_id = $2 AND maya_draft = true RETURNING id`, [String(req.params.offerId), id, add]);
  if (!r.rows.length) return res.status(404).json({ ok: false, error: "not_found" });
  await pool.query(`UPDATE lender_reply_reads SET decided = $2 WHERE offer_id::text = $1`, [String(req.params.offerId), add ? "added" : "dismissed"]);
  res.json({ ok: true });
}));

export default router;
