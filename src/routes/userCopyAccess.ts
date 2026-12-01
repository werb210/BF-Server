// BF_SERVER_COPY_ACCESS_v1 (Todd 2026-12-01, HubSpot parity) - "Copy permissions": give one staff member exactly the
// access another has, in one step, instead of setting role, silos, record visibility and teams by hand.
//   POST /api/users/:id/copy-access { from_user_id }
// Copies: role, custom role, primary silo, silos, record visibility, primary team and team memberships.
// Only an Admin may copy onto someone (mounted under the Admin-only users router), only a full Admin may hand out the
// Admin role, and nobody can change their own access this way. A role change revokes the person's open sessions,
// like the user screen does.
import { Router } from "express";
import { pool } from "../db.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { isFullAdmin } from "../roles/enforce.js";
import { clearStaffUserCache } from "../auth/staffUserState.js";
import { clearVisibilityCache } from "../visibility/scope.js";
import { recordAuditEvent } from "../modules/audit/audit.service.js";
import { logger } from "../server/utils/logger.js";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.post("/:id/copy-access", safeHandler(async (req: any, res: any) => {
  const targetId = String(req.params.id ?? "");
  const fromId = String(req.body?.from_user_id ?? "");
  if (!UUID.test(targetId) || !UUID.test(fromId)) return res.status(400).json({ error: "user_ids_required" });
  if (targetId === fromId) return res.status(400).json({ error: "same_user" });
  if (targetId === String(req.user?.userId ?? "")) return res.status(403).json({ error: "cannot_change_own_access", message: "You can't change your own access." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const src = await client.query(
      `SELECT role, custom_role_id, silo, silos, record_visibility, primary_team_id
         FROM users WHERE id = $1::uuid AND deleted_at IS NULL`, [fromId]);
    const tgt = await client.query(
      `SELECT role, custom_role_id::text AS custom_role_id, silo, silos, record_visibility, primary_team_id::text AS primary_team_id
         FROM users WHERE id = $1::uuid AND deleted_at IS NULL FOR UPDATE`, [targetId]);
    if (!src.rowCount || !tgt.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "user_not_found" }); }
    const from = src.rows[0] as any;
    const before = tgt.rows[0] as any;
    const role = String(from.role ?? "");
    if (["referrer", "lender", "client", "broker"].includes(role.toLowerCase())) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "not_staff", message: "Pick a staff member to copy from." });
    }
    if (role.toLowerCase() === "admin" && !isFullAdmin(req)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "full_admin_required", message: "Only an Admin can give someone the Admin role." });
    }
    await client.query(
      `UPDATE users SET role = $2, custom_role_id = $3, silo = $4, silos = $5, record_visibility = $6, primary_team_id = $7,
              token_version = token_version + CASE WHEN role IS DISTINCT FROM $2 OR custom_role_id IS DISTINCT FROM $3 THEN 1 ELSE 0 END,
              updated_at = now()
        WHERE id = $1::uuid`,
      [targetId, from.role, from.custom_role_id, from.silo, from.silos ?? [], from.record_visibility, from.primary_team_id],
    );
    await client.query(`DELETE FROM sales_team_members WHERE user_id = $1::uuid`, [targetId]);
    const teams = await client.query(
      `INSERT INTO sales_team_members (team_id, user_id, added_by)
       SELECT team_id, $1::uuid, $3 FROM sales_team_members WHERE user_id = $2::uuid
       ON CONFLICT DO NOTHING RETURNING team_id`,
      [targetId, fromId, req.user?.userId ?? null],
    );
    await client.query("COMMIT");
    clearStaffUserCache(targetId);
    clearVisibilityCache();
    const after = { role: from.role, custom_role_id: from.custom_role_id ?? null, silo: from.silo, silos: from.silos ?? [], record_visibility: from.record_visibility ?? null, primary_team_id: from.primary_team_id ?? null, teams: teams.rowCount ?? 0 };
    await recordAuditEvent({
      actorUserId: req.user?.userId ?? null, targetUserId: targetId, targetType: "user", targetId,
      action: "user_access_copied", ip: req.ip ?? null, userAgent: req.get?.("user-agent") ?? null, success: true,
      metadata: { from_user_id: fromId, before, after },
    }).catch((err: unknown) => logger.warn("user_access_copied_audit_failed", { message: err instanceof Error ? err.message : String(err) }));
    res.json({ ok: true, ...after });
  } catch (err) {
    await client.query("ROLLBACK").catch((e: unknown) => logger.warn("user_access_copy_rollback_failed", { message: e instanceof Error ? e.message : String(e) }));
    throw err;
  } finally {
    client.release();
  }
}));

export default router;
