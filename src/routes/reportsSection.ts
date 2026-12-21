// BF_SERVER_REPORTS_SECTION_v714 - drag-and-drop Reports.
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { scopedRequest } from "../visibility/scopedDb.js"; // BF_SERVER_v870_CRM_DATA_MODEL - only the records this user may see (and ?team_id=)
import { catalogFor, reportByKey, canSee, normalizeRole } from "../services/reports/catalog.js";
import { DATA } from "../services/reports/data.js";
import { goalPlan } from "../services/reports/data6.js"; // BF_SERVER_GOAL_PLAN_v1
import { askReport, cleanSpec, runTable, type TableSpec } from "../services/reports/mayaReports.js"; // BF_SERVER_v930_MAYA_REPORTS

const router = Router();
const SILOS = new Set(["BF", "BI", "SLF", "KS"]); // BF_SERVER_SILO_DASHBOARDS_v1 - Keystone keeps its own Dashboard layout
const siloOf = (v: unknown) => (SILOS.has(String(v ?? "").toUpperCase()) ? String(v).toUpperCase() : "BF");
const uid = (req: any) => String(req.user?.userId ?? req.user?.id ?? "");
type Card = { id: string; report: string; size: "third" | "half" | "full"; days?: number; spec?: TableSpec }; // BF_SERVER_DASHBOARD_BOARD_v730 third = Small
export function cleanCards(role: unknown, raw: unknown): Card[] {
  if (!Array.isArray(raw)) return [];
  const out: Card[] = [];
  for (const c of raw.slice(0, 40)) {
    const def = reportByKey(String((c as any)?.report ?? ""));
    if (!def || !canSee(role, def.group)) continue;
    const days = Number((c as any)?.days);
    out.push({ id: String((c as any)?.id ?? "").slice(0, 60) || Math.random().toString(36).slice(2, 10), report: def.key,
      size: (c as any)?.size === "third" ? "third" : (c as any)?.size === "half" ? "half" : (c as any)?.size === "full" ? "full" : def.size,
      ...(Number.isFinite(days) && days > 0 ? { days: Math.min(Math.round(days), 365) } : {}),
      ...(def.key === "maya_table" && cleanSpec((c as any)?.spec) ? { spec: cleanSpec((c as any)?.spec)! } : {}) }); // BF_SERVER_v930_MAYA_REPORTS
  }
  return out;
}

router.get("/catalog", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = siloOf(req.query?.silo);
  // BF_SERVER_DASHBOARD_BOARD_v730 - the standard Dashboard sections are only offered on the Dashboard.
  const forDashboard = req.query?.for === "dashboard";
  res.json({ role: normalizeRole(req.user?.role), reports: catalogFor(req.user?.role).filter((r) => r.silo === silo && r.source !== "maya" && (forDashboard || r.source !== "dashboard")) });
}));
router.get("/layouts", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = siloOf(req.query?.silo);
  const role = req.user?.role;
  const mine = await pool.query("SELECT id::text, kind, name, position, cards FROM report_layouts WHERE owner_user_id = $1 AND silo = $2 AND team = false ORDER BY kind, position", [uid(req), silo]);
  const team = await pool.query("SELECT id::text, name, position, cards FROM report_layouts WHERE team = true AND silo = $1 ORDER BY position", [silo]);
  const dash = mine.rows.find((r: any) => r.kind === "dashboard");
  res.json({ silo, canPublishTeamTabs: normalizeRole(role) === "Admin",
    tabs: mine.rows.filter((r: any) => r.kind === "tab").map((r: any) => ({ id: r.id, name: r.name, cards: cleanCards(role, r.cards) })),
    dashboard: dash ? { cards: cleanCards(role, dash.cards) } : null,
    teamTabs: team.rows.map((r: any) => ({ id: r.id, name: r.name, cards: cleanCards(role, r.cards) })) });
}));
router.put("/layouts", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = siloOf(req.body?.silo); const owner = uid(req);
  if (!owner) { res.status(400).json({ error: "no_user" }); return; }
  const role = req.user?.role; const tabs = Array.isArray(req.body?.tabs) ? req.body.tabs.slice(0, 20) : [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM report_layouts WHERE owner_user_id = $1 AND silo = $2 AND team = false", [owner, silo]);
    let pos = 0;
    for (const t of tabs) await client.query("INSERT INTO report_layouts (owner_user_id, kind, silo, name, position, cards) VALUES ($1, 'tab', $2, $3, $4, $5)", [owner, silo, String(t?.name ?? "Tab").slice(0, 60) || "Tab", pos++, JSON.stringify(cleanCards(role, t?.cards))]);
    if (req.body?.dashboard) await client.query("INSERT INTO report_layouts (owner_user_id, kind, silo, name, position, cards) VALUES ($1, 'dashboard', $2, 'Dashboard', 0, $3)", [owner, silo, JSON.stringify(cleanCards(role, req.body.dashboard.cards))]);
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  res.json({ ok: true });
}));
router.put("/team-tabs", requireAuth, safeHandler(async (req: any, res: any) => {
  if (normalizeRole(req.user?.role) !== "Admin") { res.status(403).json({ error: "admin_only" }); return; }
  const silo = siloOf(req.body?.silo); const tabs = Array.isArray(req.body?.tabs) ? req.body.tabs.slice(0, 20) : [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("DELETE FROM report_layouts WHERE team = true AND silo = $1", [silo]);
    let pos = 0;
    for (const t of tabs) await client.query("INSERT INTO report_layouts (owner_user_id, kind, silo, name, position, team, cards) VALUES (NULL, 'tab', $1, $2, $3, true, $4)", [silo, String(t?.name ?? "Team").slice(0, 60) || "Team", pos++, JSON.stringify(cleanCards("Admin", t?.cards))]);
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  res.json({ ok: true });
}));
// BF_SERVER_v930_MAYA_REPORTS - POST /api/reports/ask { question, silo } -> a card to add: an existing report, or a live
// Maya table (its spec); GET /api/reports/maya-table?silo=&spec=<json> -> the table's rows, read fresh every time.
router.post("/ask", requireAuth, safeHandler(async (req: any, res: any) => {
  const out = await askReport(String(req.body?.question ?? ""), req.user?.role, siloOf(req.body?.silo));
  res.json(out);
}));
router.get("/maya-table", requireAuth, safeHandler(async (req: any, res: any) => {
  let raw: unknown = null;
  try { raw = JSON.parse(String(req.query?.spec ?? "null")); } catch { raw = null; }
  const spec = cleanSpec(raw);
  if (!spec) { res.status(400).json({ error: "invalid_spec" }); return; }
  res.json(await runTable(spec, siloOf(req.query?.silo)));
}));
router.get("/data/:key", requireAuth, scopedRequest, safeHandler(async (req: any, res: any) => {
  const def = reportByKey(String(req.params?.key ?? "")); const run = def ? DATA[def.key] : undefined;
  if (!def || !run) { res.status(404).json({ error: "unknown_report" }); return; }
  if (!canSee(req.user?.role, def.group)) { res.status(403).json({ error: "not_allowed" }); return; }
  res.json(await run(req.query ?? {}, { role: normalizeRole(req.user?.role), userId: uid(req) })); // BF_SERVER_REPORTS_BATCH2_v719
}));
// BF_SERVER_REPORTS_BATCH5_v776 - record (or clear) commission received from the lender. Admin only.
// POST /api/reports/commission-received  { applicationId, amount?, receivedOn?: "YYYY-MM-DD", clear?: true }
router.post("/commission-received", requireAuth, safeHandler(async (req: any, res: any) => {
  if (normalizeRole(req.user?.role) !== "Admin") { res.status(403).json({ error: "admin_only" }); return; }
  const appId = String(req.body?.applicationId ?? "").trim();
  if (!appId) { res.status(400).json({ error: "application_id_required" }); return; }
  let r;
  if (req.body?.clear === true) {
    r = await pool.query("UPDATE applications SET commission_received_at = NULL, commission_received_amount = NULL WHERE id::text = $1 AND silo = 'BF'", [appId]);
  } else {
    const raw = req.body?.amount;
    const amount = raw === null || raw === undefined || String(raw).trim() === "" ? null : Number(raw);
    if (amount !== null && !(Number.isFinite(amount) && amount >= 0)) { res.status(400).json({ error: "invalid_amount", message: "The amount must be a positive number." }); return; }
    const day = String(req.body?.receivedOn ?? "").trim();
    if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) { res.status(400).json({ error: "invalid_date", message: "Use a real date." }); return; }
    r = await pool.query("UPDATE applications SET commission_received_at = COALESCE($2::date::timestamptz, now()), commission_received_amount = $3 WHERE id::text = $1 AND silo = 'BF'", [appId, day || null, amount]);
  }
  if (!r.rowCount) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ ok: true });
}));
// BF_SERVER_REPORTS6_10_v780 - PUT /api/reports/goals { userId, fundingTarget?, commissionTarget? } (this month; Admin only)
router.put("/goals", requireAuth, safeHandler(async (req: any, res: any) => {
  if (normalizeRole(req.user?.role) !== "Admin") { res.status(403).json({ error: "admin_only" }); return; }
  const userId = String(req.body?.userId ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(userId)) { res.status(400).json({ error: "user_id_required" }); return; }
  const money = (raw: unknown): number | null | "bad" => {
    if (raw === null || raw === undefined || String(raw).trim() === "") return null;
    const n = Number(raw); return Number.isFinite(n) && n >= 0 ? n : "bad";
  };
  const f = money(req.body?.fundingTarget), c = money(req.body?.commissionTarget);
  if (f === "bad" || c === "bad") { res.status(400).json({ error: "invalid_amount", message: "Targets must be positive numbers." }); return; }
  // BF_SERVER_GOAL_PLAN_v1 - month: "YYYY-MM" to plan ahead (default: this month).
  const monthRaw = String(req.body?.month ?? "").trim();
  if (monthRaw && !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthRaw)) { res.status(400).json({ error: "invalid_month", message: "Month must be YYYY-MM." }); return; }
  await pool.query(
    `INSERT INTO report_goals (user_id, month, funding_target, commission_target, updated_at)
     VALUES ($1::uuid, COALESCE($4::date, date_trunc('month', now())::date), $2, $3, now())
     ON CONFLICT (user_id, month) DO UPDATE SET funding_target = EXCLUDED.funding_target, commission_target = EXCLUDED.commission_target, updated_at = now()`,
    [userId, f, c, monthRaw ? `${monthRaw}-01` : null],
  );
  res.json({ ok: true });
}));
// BF_SERVER_GOAL_PLAN_v1 - GET /api/reports/goal-plan?year=2027
router.get("/goal-plan", requireAuth, safeHandler(async (req: any, res: any) => {
  res.json(await goalPlan(req.query?.year, { role: normalizeRole(req.user?.role), userId: uid(req) } as any));
}));
export default router;
