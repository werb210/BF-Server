// BF_SERVER_LINKEDIN_ADS_CONNECT_v1 - /api/linkedin-ads: connect LinkedIn Ads, Lead Sync, Matched Audiences.
//   GET   /callback          PUBLIC - LinkedIn sends the browser back here after sign-in
//   GET   /status            connection, ad account, scopes, last lead sync, audiences, conversions set up?
//   POST  /connect           Admin / Marketing: { url } to LinkedIn's sign-in page
//   POST  /disconnect        Admin: forget the saved sign-in
//   GET   /leads             the latest LinkedIn leads and the CRM contact each became
//   POST  /leads/sync        Admin / Marketing: read new leads now
//   GET   /forms             lead forms seen so far and the silo each one's leads go to
//   PATCH /forms/:id         Admin / Marketing: { silo: "BF" | "BI" | "SLF" }
//   POST  /audiences/push    Admin / Marketing: { type: "seed" | "exclusion", productCategory?, minAmount?, maxAmount? }
import { Router } from "express";
import jwt from "jsonwebtoken";
import { pool } from "../db.js";
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { CAPABILITIES } from "../auth/capabilities.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { VendorKeyError } from "../integrations/vendorKeys.js";
import { adsAccountId, adsAppConfigured, adsConnected, adsConnectUrl, adsRedirectUri, adsScopes, disconnectAds, finishAdsConnect, portalBase } from "../services/linkedin/adsAuth.js";
import { syncLinkedInLeads } from "../services/linkedin/leadSync.js";
import { listLinkedInAudiences, pushLinkedInAudience } from "../services/linkedin/audiences.js";
import { linkedInConversionsConfigured } from "../services/linkedInAdsConversions.js";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const userIdOf = (req: any) => { const v = String(req.user?.userId ?? req.user?.id ?? ""); return UUID.test(v) ? v : null; };
const back = (outcome: "connected" | "error", why = "") =>
  `${portalBase()}/marketing?tab=ads&ads=linkedin&linkedin=${outcome}${why ? `&why=${encodeURIComponent(why.slice(0, 200))}` : ""}`;

router.get("/callback", safeHandler(async (req: any, res: any) => {
  if (typeof req.query.error === "string") return res.redirect(back("error", String(req.query.error_description ?? "The sign-in was cancelled.")));
  let st: { uid: string | null; p: string };
  try { st = jwt.verify(String(req.query.state ?? ""), String(process.env.JWT_SECRET), { algorithms: ["HS256"] }) as any; }
  catch { return res.redirect(back("error", "The sign-in took too long. Try Connect again.")); }
  if (st.p !== "linkedin_ads") return res.redirect(back("error", "The sign-in did not match. Try Connect again."));
  try {
    await finishAdsConnect(pool as any, String(req.query.code ?? ""), st.uid);
    return res.redirect(back("connected"));
  } catch (err) {
    const why = err instanceof VendorKeyError
      ? (err.code === "set_in_azure" ? "LINKEDIN_ADS_REFRESH_TOKEN is set in Azure. Remove it there first." : "The server cannot store the sign-in (no encryption key).")
      : err instanceof Error ? err.message : "The connection failed.";
    console.warn("[linkedin_ads] connect failed", { message: why });
    return res.redirect(back("error", why));
  }
}));

router.use(requireAuth);
router.use(requireCapability([CAPABILITIES.MARKETING_VIEW]));
const canManage = (req: any, res: any, next: any) => (["Admin", "Marketing"].includes(String(req.user?.role)) ? next() : res.status(403).json({ ok: false, error: "forbidden", message: "Only Admin and Marketing can do this." }));
const adminOnly = (req: any, res: any, next: any) => (String(req.user?.role) === "Admin" ? next() : res.status(403).json({ ok: false, error: "forbidden", message: "Only an Admin can do this." }));

router.get("/status", safeHandler(async (req: any, res: any) => {
  const conn = (await pool.query(`SELECT connected_at, scopes, refresh_expires_at, accounts, last_lead_sync_at, last_lead_sync_error FROM linkedin_ads_connection WHERE id = 1`)).rows[0] ?? null;
  const counts = (await pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE submitted_at > now() - interval '30 days')::int AS last30 FROM linkedin_leads`)).rows[0] ?? { total: 0, last30: 0 };
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    app_configured: adsAppConfigured(),
    connected: adsConnected(),
    account_id: adsAccountId() || null,
    accounts: conn?.accounts ?? [],
    scopes_requested: adsScopes(),
    scopes_granted: conn?.scopes ?? null,
    connected_at: adsConnected() ? conn?.connected_at ?? null : null,
    refresh_expires_at: adsConnected() ? conn?.refresh_expires_at ?? null : null,
    redirect_uri: adsRedirectUri(),
    lead_sync: { last_at: conn?.last_lead_sync_at ?? null, last_error: conn?.last_lead_sync_error ?? null, total: counts.total, last_30_days: counts.last30 },
    audiences: await listLinkedInAudiences(pool as any, resolveSiloFromRequest(req)),
    conversions_configured: linkedInConversionsConfigured(),
  });
}));

router.post("/connect", canManage, safeHandler(async (req: any, res: any) => {
  if (!adsAppConfigured()) return res.status(409).json({ ok: false, error: "not_configured", message: "Add the LinkedIn Ads app's Client ID and Secret in Settings > Your services first." });
  if (!process.env.JWT_SECRET) return res.status(409).json({ ok: false, error: "not_configured", message: "JWT_SECRET is missing on the server." });
  const state = jwt.sign({ uid: userIdOf(req), p: "linkedin_ads" }, String(process.env.JWT_SECRET), { expiresIn: "10m" });
  res.json({ ok: true, url: adsConnectUrl(state) });
}));

router.post("/disconnect", adminOnly, safeHandler(async (req: any, res: any) => {
  try { await disconnectAds(pool as any, userIdOf(req)); }
  catch (err) {
    if (err instanceof VendorKeyError) return res.status(409).json({ ok: false, error: err.code, message: err.code === "set_in_azure" ? "The sign-in is set in Azure; remove LINKEDIN_ADS_REFRESH_TOKEN there." : "Could not disconnect." });
    throw err;
  }
  res.json({ ok: true });
}));

router.get("/leads", safeHandler(async (req: any, res: any) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const r = await pool.query(
    `SELECT l.id, l.form_id, l.form_name, l.submitted_at, l.silo, l.name, l.email, l.phone, l.company, l.job_title, l.answers,
            l.contact_id, l.task_id, l.note, c.name AS contact_name
       FROM linkedin_leads l LEFT JOIN contacts c ON c.id = l.contact_id
      ORDER BY l.submitted_at DESC LIMIT $1`,
    [limit],
  );
  res.json({ ok: true, leads: r.rows });
}));

router.post("/leads/sync", canManage, safeHandler(async (_req: any, res: any) => {
  const result = await syncLinkedInLeads({ db: pool as any });
  if (!result.configured) return res.status(409).json({ ok: false, error: "not_configured", message: "Connect LinkedIn Ads and set the ad account number first." });
  res.json({ ok: !result.error, result, ...(result.error ? { message: `LinkedIn said: ${result.error}` } : {}) });
}));

router.get("/forms", safeHandler(async (_req: any, res: any) => {
  const r = await pool.query(
    `SELECT f.form_id, f.name, f.silo, f.updated_at, (SELECT count(*)::int FROM linkedin_leads l WHERE l.form_id = f.form_id) AS leads
       FROM linkedin_lead_forms f ORDER BY f.updated_at DESC`,
  );
  res.json({ ok: true, forms: r.rows });
}));

router.patch("/forms/:id", canManage, safeHandler(async (req: any, res: any) => {
  const silo = String(req.body?.silo ?? "");
  if (!["BF", "BI", "SLF"].includes(silo)) return res.status(400).json({ ok: false, error: "validation_error", message: "Choose BF, BI or SLF." });
  const r = await pool.query(`UPDATE linkedin_lead_forms SET silo = $2, updated_at = now() WHERE form_id = $1 RETURNING form_id`, [String(req.params.id), silo]);
  if (!r.rows.length) return res.status(404).json({ ok: false, error: "not_found" });
  res.json({ ok: true });
}));

router.post("/audiences/push", canManage, safeHandler(async (req: any, res: any) => {
  const b = req.body ?? {};
  const kind = b.type === "exclusion" ? "exclusion" : "seed";
  const filters = { productCategory: b.productCategory || undefined, minAmount: typeof b.minAmount === "number" ? b.minAmount : undefined, maxAmount: typeof b.maxAmount === "number" ? b.maxAmount : undefined };
  const result = await pushLinkedInAudience({ db: pool as any }, resolveSiloFromRequest(req), kind, filters);
  if (!result.configured) return res.status(409).json({ ok: false, error: "not_configured", message: "Connect LinkedIn Ads and set the ad account number first." });
  res.json({ ok: !result.error, result, ...(result.error ? { message: `LinkedIn said: ${result.error}` } : {}) });
}));

export default router;
