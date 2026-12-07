// BF_SERVER_INTEGRATION_ERRORS_v1 - staff screen: open failures by service, resolve one or all.
//   GET  /api/integration-errors?service=&status=open|resolved|all&silo=   list (newest first) + open counts per service
//   POST /api/integration-errors/:id/resolve
//   POST /api/integration-errors/resolve-all   { service? }
import { Router } from "express";
import { pool } from "../db.js";
import { auth, requireAuthorization } from "../middleware/auth.js";
import { ROLES } from "../auth/roles.js";
import { safeHandler } from "../middleware/safeHandler.js";

const router = Router();
const staff = [auth, requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF] })];
const SERVICES = ["sendgrid", "twilio", "microsoft", "signnow"];

router.get("/", ...staff, safeHandler(async (req: any, res: any) => {
  const service = SERVICES.includes(String(req.query.service)) ? String(req.query.service) : null;
  const status = ["open", "resolved", "all"].includes(String(req.query.status)) ? String(req.query.status) : "open";
  const silo = req.query.silo ? String(req.query.silo).toUpperCase() : null;
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const where: string[] = []; const params: unknown[] = [];
  if (service) { params.push(service); where.push(`service = $${params.length}`); }
  if (silo) { params.push(silo); where.push(`silo = $${params.length}`); }
  if (status === "open") where.push("resolved_at IS NULL");
  if (status === "resolved") where.push("resolved_at IS NOT NULL");
  params.push(limit);
  const rows = await pool.query(
    `SELECT id::text, silo, service, kind, message, target, context, occurred_at, resolved_at
       FROM integration_errors ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY occurred_at DESC LIMIT $${params.length}`, params);
  const counts = await pool.query(
    `SELECT service, count(*)::int AS open, max(occurred_at) AS last_at
       FROM integration_errors WHERE resolved_at IS NULL ${silo ? "AND silo = $1" : ""} GROUP BY service`, silo ? [silo] : []);
  const byService: Record<string, { open: number; last_at: string | null }> = {};
  for (const s of SERVICES) byService[s] = { open: 0, last_at: null };
  for (const r of counts.rows as any[]) byService[r.service] = { open: r.open, last_at: r.last_at };
  res.json({ errors: rows.rows, services: byService });
}));

router.post("/:id/resolve", ...staff, safeHandler(async (req: any, res: any) => {
  const r = await pool.query(`UPDATE integration_errors SET resolved_at = now(), resolved_by = $2 WHERE id = $1 AND resolved_at IS NULL`, [req.params.id, req.user?.userId ?? req.user?.id ?? null]);
  res.json({ ok: true, resolved: r.rowCount ?? 0 });
}));

router.post("/resolve-all", ...staff, safeHandler(async (req: any, res: any) => {
  const service = SERVICES.includes(String(req.body?.service)) ? String(req.body.service) : null;
  const r = await pool.query(
    `UPDATE integration_errors SET resolved_at = now(), resolved_by = $1 WHERE resolved_at IS NULL ${service ? "AND service = $2" : ""}`,
    service ? [req.user?.userId ?? req.user?.id ?? null, service] : [req.user?.userId ?? req.user?.id ?? null]);
  res.json({ ok: true, resolved: r.rowCount ?? 0 });
}));

export default router;
