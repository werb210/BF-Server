import { conversionTotals, targetCampaign } from "../pgi/ads.js";
import { principalFromRequest } from "../auth/principal.js";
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
//   GET   /audiences/companies  the "PGI banks and lenders" company audience: last send, count, error
//   POST  /audiences/companies  Admin / Marketing: send every lender and bank organization to that LinkedIn audience
//   POST  /organizations/refresh  Admin / Marketing: read again which company pages the connected member runs
//   GET   /pages/stats       followers, totals and latest posts with their numbers, per company page (?fresh=1)
//   GET   /pages/comments    comments on the pages' latest posts, newest first
//   POST  /pages/comments/reply  Admin / Marketing: { organization_id, post_urn, comment_urn, text } - reply as the page
//   PATCH /events/:id        Admin / Marketing: { reminders_on?, followup_text? }
//   GET   /events            LinkedIn events created from the portal
//   POST  /events            Admin / Marketing: { organization_id, name, description?, starts_at, ends_at, format, url?,
//                            address?, silo?, bi_event_id? } -> the event on LinkedIn, with its registration form
import { Router } from "express";
import jwt from "jsonwebtoken";
import { pool } from "../db.js";
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { CAPABILITIES } from "../auth/capabilities.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { VendorKeyError } from "../integrations/vendorKeys.js";
import { adsAccountId, adsAppConfigured, adsConnected, adsConnectUrl, adsRedirectUri, adsScopes, disconnectAds, finishAdsConnect, portalBase, refreshOrganizations } from "../services/linkedin/adsAuth.js";
import { createLinkedInEvent } from "../services/linkedin/events.js"; // BF_SERVER_LINKEDIN_EVENTS_v1
import { pageComments, pageStats, replyToComment } from "../services/linkedin/pages.js"; // BF_SERVER_LINKEDIN_MORE_v1
import { companyAudienceKind, pushCompanyAudience } from "../services/linkedin/companyAudience.js"; // BF_SERVER_LINKEDIN_COMPANY_AUDIENCE_v1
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

// BF_SERVER_LINKEDIN_MORE_v1 (8) - PUBLIC: the LinkedIn Insight Tag partner ID for boreal.financial and boreal.insure,
// which load the tag only for visitors who accept cookies. Not a secret (it is in every page that runs the tag).
router.get("/insight-tag", (_req: any, res: any) => {
  const id = String(process.env.LINKEDIN_INSIGHT_PARTNER_ID ?? "").replace(/[^0-9]/g, "");
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Cache-Control", "public, max-age=900");
  res.json({ partner_id: id || null });
});

router.use(requireAuth);
router.use(requireCapability([CAPABILITIES.MARKETING_VIEW]));
const canManage = (req: any, res: any, next: any) => (["Admin", "Marketing"].includes(String(req.user?.role)) ? next() : res.status(403).json({ ok: false, error: "forbidden", message: "Only Admin and Marketing can do this." }));
const adminOnly = (req: any, res: any, next: any) => (String(req.user?.role) === "Admin" ? next() : res.status(403).json({ ok: false, error: "forbidden", message: "Only an Admin can do this." }));

const biStaff = (req:any,res:any,next:any) => resolveSiloFromRequest(req)==="BI" && principalFromRequest(req)?.kind==="staff"
  ? next() : res.sendStatus(403);

router.get("/pgi/conversions",biStaff,safeHandler(async (_req,res)=>{
  const totals = await conversionTotals(pool);
  if (!totals) return res.sendStatus(403);
  res.json(totals);
}));
router.post("/pgi/target/:id",biStaff,canManage,safeHandler(async (req,res)=>{
  res.sendStatus(await targetCampaign(pool,String(req.params.id)) ? 204 : 403);
}));

router.get("/status", safeHandler(async (req: any, res: any) => {
  const conn = (await pool.query(`SELECT connected_at, scopes, refresh_expires_at, accounts, organizations, last_lead_sync_at, last_lead_sync_error FROM linkedin_ads_connection WHERE id = 1`)).rows[0] ?? null;
  const counts = (await pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE submitted_at > now() - interval '30 days')::int AS last30 FROM linkedin_leads WHERE silo=$1`,[resolveSiloFromRequest(req)])).rows[0] ?? { total: 0, last30: 0 };
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    app_configured: adsAppConfigured(),
    connected: adsConnected(),
    account_id: adsAccountId() || null,
    accounts: conn?.accounts ?? [],
    organizations: conn?.organizations ?? [],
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

router.post("/organizations/refresh", canManage, safeHandler(async (_req: any, res: any) => {
  if (!adsConnected()) return res.status(409).json({ ok: false, error: "not_connected", message: "Connect LinkedIn Ads first." });
  res.json({ ok: true, organizations: await refreshOrganizations(pool as any) });
}));

router.get("/events", safeHandler(async (req: any, res: any) => {
  const r = await pool.query(
    `SELECT e.event_id, e.organization_id, e.silo, e.bi_event_id, e.name, e.url, e.starts_at, e.posted, e.created_at,
            e.ends_at, e.reminders_on, e.followup_text, -- BF_SERVER_LINKEDIN_MORE_v1
            (SELECT count(*)::int FROM linkedin_leads l WHERE l.event_id = e.event_id AND l.silo=e.silo) AS registrations,
            (SELECT coalesce(json_object_agg(k.kind, k.n), '{}'::json) FROM (SELECT kind, count(*)::int AS n FROM linkedin_event_mail m WHERE m.event_id = e.event_id AND m.ok GROUP BY kind) k) AS emails_sent
       FROM linkedin_events e WHERE e.silo=$1 ORDER BY e.created_at DESC LIMIT 100`,[resolveSiloFromRequest(req)],
  );
  res.json({ ok: true, events: r.rows });
}));

router.post("/events", canManage, safeHandler(async (req: any, res: any) => {
  if (!adsConnected()) return res.status(409).json({ ok: false, error: "not_connected", message: "Connect LinkedIn Ads first." });
  const b = req.body ?? {};
  const orgId = String(b.organization_id ?? "").replace(/[^0-9]/g, "");
  const name = String(b.name ?? "").trim();
  const startsAt = new Date(String(b.starts_at ?? "")), endsAt = new Date(String(b.ends_at ?? ""));
  const format = b.format === "in_person" ? "in_person" : b.format === "online" ? "online" : null;
  const problems: string[] = [];
  if (!orgId) problems.push("Choose the company page that hosts the event.");
  if (!name) problems.push("Give the event a name.");
  if (isNaN(startsAt.getTime()) || isNaN(endsAt.getTime())) problems.push("Give a start and end time.");
  else if (endsAt <= startsAt) problems.push("The end is before the start.");
  else if (startsAt.getTime() < Date.now()) problems.push("The start time has passed.");
  if (!format) problems.push("Choose online or in person.");
  if (format === "online" && !String(b.url ?? "").trim()) problems.push("Give the link people join from.");
  if (format === "in_person" && !String(b.address?.city ?? "").trim()) problems.push("Give the city.");
  if (problems.length) return res.status(400).json({ ok: false, error: "validation_error", message: problems.join(" ") });
  const silo = ["BF", "BI", "SLF"].includes(String(b.silo)) ? String(b.silo) : resolveSiloFromRequest(req);
  if (silo!==resolveSiloFromRequest(req) || (b.bi_event_id && silo!=="BI")) return res.sendStatus(403);
  const UUIDV = /^[0-9a-f-]{36}$/i;
  try {
    const out = await createLinkedInEvent(pool as any, {
      organizationId: orgId, name, description: typeof b.description === "string" ? b.description.trim() : null,
      startsAt, endsAt, format: format!, url: typeof b.url === "string" ? b.url.trim() : null,
      address: b.address && typeof b.address === "object" ? b.address : null,
      silo, biEventId: typeof b.bi_event_id === "string" && UUIDV.test(b.bi_event_id) ? b.bi_event_id : null, userId: userIdOf(req),
    });
    res.status(201).json({ ok: true, ...out });
  } catch (err) {
    res.status(502).json({ ok: false, error: "linkedin_refused", message: `LinkedIn said: ${(err as Error)?.message ?? "the event could not be created"}` });
  }
}));

router.get("/leads", safeHandler(async (req: any, res: any) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const r = await pool.query(
    `SELECT l.id, l.form_id, l.form_name, l.lead_type, l.event_id, l.submitted_at, l.silo, l.name, l.email, l.phone, l.company, l.job_title, l.answers,
            l.contact_id, l.task_id, l.note, c.name AS contact_name
       FROM linkedin_leads l LEFT JOIN contacts c ON c.id = l.contact_id AND c.silo=l.silo WHERE l.silo=$2
      ORDER BY l.submitted_at DESC LIMIT $1`,
    [limit,resolveSiloFromRequest(req)],
  );
  res.json({ ok: true, leads: r.rows });
}));

router.post("/leads/sync", canManage, safeHandler(async (_req: any, res: any) => {
  const result = await syncLinkedInLeads({ db: pool as any });
  if (!result.configured) return res.status(409).json({ ok: false, error: "not_configured", message: "Connect LinkedIn Ads and set the ad account number first." });
  res.json({ ok: !result.error, result, ...(result.error ? { message: `LinkedIn said: ${result.error}` } : {}) });
}));

router.get("/forms", safeHandler(async (req: any, res: any) => {
  const r = await pool.query(
    `SELECT f.form_id, f.name, f.silo, f.updated_at, (SELECT count(*)::int FROM linkedin_leads l WHERE l.form_id = f.form_id AND l.silo=f.silo) AS leads,
            f.auto_email_on, f.auto_email_subject, f.auto_email_body, f.sms_on, f.sms_consent_on_form, f.sms_body,
            f.flow_id::text AS flow_id, coalesce(f.owner_user_ids::text[], '{}') AS owner_user_ids -- BF_SERVER_LINKEDIN_MORE_v1
       FROM linkedin_lead_forms f WHERE f.silo=$1 ORDER BY f.updated_at DESC`,[resolveSiloFromRequest(req)],
  );
  res.json({ ok: true, forms: r.rows });
}));

// BF_SERVER_LINKEDIN_MORE_v1 (6) - also the form's instant follow-up: { silo?, auto_email_on?, auto_email_subject?,
// auto_email_body?, sms_on?, sms_consent_on_form?, sms_body?, flow_id? (or null), owner_user_ids? }
router.patch("/forms/:id", canManage, safeHandler(async (req: any, res: any) => {
  const b = req.body ?? {};
  const sets: string[] = []; const vals: unknown[] = [String(req.params.id)];
  const put = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if ("silo" in b) {
    if (!["BF", "BI", "SLF"].includes(String(b.silo))) return res.status(400).json({ ok: false, error: "validation_error", message: "Choose BF, BI or SLF." });
    if (b.silo!==resolveSiloFromRequest(req) && req.user?.role!=="Admin") return res.sendStatus(403);
    put("silo", String(b.silo));
  }
  for (const k of ["auto_email_on", "sms_on", "sms_consent_on_form"]) if (typeof b[k] === "boolean") put(k, b[k]);
  for (const [k, max] of [["auto_email_subject", 200], ["auto_email_body", 5000], ["sms_body", 480]] as const) {
    if (k in b) put(k, typeof b[k] === "string" ? b[k].trim().slice(0, max) || null : null);
  }
  const UUIDRE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if ("flow_id" in b) {
    if (b.flow_id && !UUIDRE.test(String(b.flow_id))) return res.status(400).json({ ok: false, error: "validation_error", message: "That flow was not found." });
    put("flow_id", b.flow_id || null);
  }
  if ("owner_user_ids" in b) {
    const ids = Array.isArray(b.owner_user_ids) ? b.owner_user_ids.map(String).filter((x: string) => UUIDRE.test(x)).slice(0, 20) : [];
    vals.push(ids); sets.push(`owner_user_ids = $${vals.length}::uuid[]`);
  }
  if (!sets.length) return res.status(400).json({ ok: false, error: "validation_error", message: "Nothing to change." });
  vals.push(resolveSiloFromRequest(req));
  const r = await pool.query(`UPDATE linkedin_lead_forms SET ${sets.join(", ")}, updated_at = now() WHERE form_id = $1 AND silo=$${vals.length} RETURNING form_id`, vals);
  if (!r.rows.length) return res.status(404).json({ ok: false, error: "not_found" });
  res.json({ ok: true });
}));

router.post("/audiences/push", canManage, safeHandler(async (req: any, res: any) => {
  const b = req.body ?? {};
  const kind = b.type === "exclusion" ? "exclusion" : "seed";
  const filters = { productCategory: b.productCategory || undefined, minAmount: typeof b.minAmount === "number" ? b.minAmount : undefined, maxAmount: typeof b.maxAmount === "number" ? b.maxAmount : undefined };
  if (resolveSiloFromRequest(req)==="BI" && principalFromRequest(req)?.kind!=="staff") return res.sendStatus(403);
  const result = await pushLinkedInAudience({ db: pool as any }, resolveSiloFromRequest(req), kind, filters);
  if (!result.configured) return res.status(409).json({ ok: false, error: "not_configured", message: "Connect LinkedIn Ads and set the ad account number first." });
  res.json({ ok: !result.error, result, ...(result.error ? { message: `LinkedIn said: ${result.error}` } : {}) });
}));

// BF_SERVER_LINKEDIN_MORE_v1 - company page numbers and comments.
router.get("/pages/stats", safeHandler(async (req: any, res: any) => {
  if (!adsConnected()) return res.json({ ok: true, data: [] });
  res.json({ ok: true, data: await pageStats(pool as any, undefined, req.query.fresh === "1") });
}));
router.get("/pages/comments", safeHandler(async (_req: any, res: any) => {
  if (!adsConnected()) return res.json({ ok: true, data: [] });
  res.json({ ok: true, data: await pageComments(pool as any) });
}));
router.post("/pages/comments/reply", canManage, safeHandler(async (req: any, res: any) => {
  try { res.json({ ok: true, data: await replyToComment(pool as any, req.body ?? {}) }); }
  catch (err: any) { res.status(err?.status === 400 ? 400 : 502).json({ ok: false, error: "reply_failed", message: err?.message ?? "LinkedIn refused the reply." }); }
}));
router.patch("/events/:id", canManage, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id).replace(/[^0-9]/g, "");
  const b = req.body ?? {};
  const r = await pool.query(
    `UPDATE linkedin_events SET reminders_on = COALESCE($2, reminders_on),
            followup_text = CASE WHEN $3::boolean THEN $4 ELSE followup_text END
      WHERE event_id = $1 AND silo=$5 RETURNING event_id, reminders_on, followup_text`,
    [id, typeof b.reminders_on === "boolean" ? b.reminders_on : null, "followup_text" in b, typeof b.followup_text === "string" ? b.followup_text.trim().slice(0, 3000) || null : null,resolveSiloFromRequest(req)],
  );
  if (!r.rowCount) return res.status(404).json({ ok: false, error: "not_found" });
  res.json({ ok: true, data: r.rows[0] });
}));

// BF_SERVER_LINKEDIN_COMPANY_AUDIENCE_v1
router.get("/audiences/companies", biStaff, safeHandler(async (_req: any, res: any) => {
  const r = await pool.query(`SELECT segment_id, name, last_pushed_at, last_count, last_error FROM linkedin_audiences WHERE silo = 'BI' AND kind = $1`, [companyAudienceKind()]);
  res.json({ ok: true, data: r.rows[0] ?? null });
}));
router.post("/audiences/companies", biStaff, canManage, safeHandler(async (_req: any, res: any) => {
  const result = await pushCompanyAudience(pool as any);
  if (!result.configured) return res.status(409).json({ ok: false, error: "not_configured", message: "Connect LinkedIn Ads and set the ad account number first." });
  res.json({ ok: !result.error, result, ...(result.error ? { message: `LinkedIn said: ${result.error}` } : {}) });
}));

export default router;
