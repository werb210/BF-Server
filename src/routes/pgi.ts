import { approvedMailbox } from "../pgi/mailPolicy.js";
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { principalFromRequest } from "../auth/principal.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { acknowledge, authorized, claim, enabled } from "../pgi/events.js";

const router = Router();
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (!enabled()) {
    res.sendStatus(404);
    return;
  }
  next();
});
router.use("/events", (req, res, next) => {
  const token = /^Bearer (\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
  if (!token || !authorized(token) || (req.get("x-silo") ?? "BI") !== "BI") {
    res.sendStatus(403);
    return;
  }
  next();
});
router.post(
  "/events/claim",
  safeHandler(async (_req, res) => {
    res.json({ events: await claim(pool) });
  }),
);
router.post(
  "/events/:id/ack",
  safeHandler(async (req, res) => {
    res.sendStatus((await acknowledge(pool, String(req.params.id), String(req.body?.lease ?? ""))) ? 204 : 409);
  }),
);

router.use(requireAuth, (req, res, next) => {
  if (
    principalFromRequest(req)?.kind !== "staff" ||
    resolveSiloFromRequest(req) !== "BI" ||
    !["Admin", "Staff", "Marketing", "Ops"].includes(String(req.user?.role))
  ) {
    res.sendStatus(403);
    return;
  }
  next();
});
// Only the signed-in owner can opt in. The mailbox/account pair must be provisioned separately.
router.put(
  "/mail",
  safeHandler(async (req, res) => {
    const user = req.user?.userId;
    if (!user) return res.sendStatus(403);
    if (req.body?.enabled === false) {
      await pool.query("DELETE FROM pgi_mail_consent WHERE user_id=$1", [user]);
      return res.sendStatus(204);
    }
    const account = String(req.body?.account ?? "");
    if (req.body?.enabled !== true || !/^urn:li:person:[\w-]+$/.test(account)) return res.sendStatus(400);
    const mailbox = approvedMailbox(account);
    if (!mailbox) return res.sendStatus(403);
    const r = await pool.query(
      `INSERT INTO pgi_mail_consent(user_id,mailbox,account)
     SELECT id,lower(o365_user_email),$2 FROM users
     WHERE id=$1 AND active IS TRUE AND lower(o365_user_email)=$3
     ON CONFLICT DO NOTHING RETURNING user_id`,
      [user, account, mailbox],
    );
    res.sendStatus(r.rows.length ? 204 : 409);
  }),
);
router.use((req, res, next) => {
  if (!["Admin", "Marketing"].includes(String(req.user?.role))) {
    res.sendStatus(403);
    return;
  }
  next();
});
router.get(
  "/review",
  safeHandler(async (_req, res) => {
    const r = await pool.query(`SELECT id,source,account,kind,occurred_at,evidence,state FROM pgi_events
    WHERE silo='BI' AND state IN ('review','dead') ORDER BY received_at LIMIT 100`);
    res.json({ events: r.rows });
  }),
);
router.post(
  "/review/:id",
  safeHandler(async (req, res) => {
    const { action, email } = req.body ?? {};
    if (
      !["dismiss", "resolve", "retry"].includes(action) ||
      (action === "resolve" &&
        (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254))
    )
      return res.sendStatus(400);
    const r = await pool.query(
      `UPDATE pgi_events SET reviewed_at=now(),reviewed_by=$2,attempts=0,available_at=now(),lease=NULL,
       state=CASE WHEN $3='dismiss' THEN 'dismissed' ELSE 'ready' END,
       resolution=coalesce($4::jsonb,resolution)
     WHERE silo='BI' AND id::text=$1 AND ((state='review' AND $3 IN ('resolve','dismiss'))
       OR (state='dead' AND $3 IN ('retry','dismiss'))) RETURNING id`,
      [
        req.params.id,
        req.user?.userId,
        action,
        action === "resolve" ? JSON.stringify({ email: email.toLowerCase() }) : null,
      ],
    );
    res.sendStatus(r.rows.length ? 204 : 409);
  }),
);
export default router;
