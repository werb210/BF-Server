// BF_SERVER_BLOCK_v122a_SILO_SOURCE_FIXES_v1 — silo from getSilo(res) at every read site
import { reachFilterSql } from "../services/crm/reachFilter.js"; // BF_SERVER_CRM_REACH_FILTER_v1
import { normalizeLinkedInUrl } from "../services/linkedin/connectQueue.js"; // BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1
import { linksFilterSql } from "../services/crm/linksFilter.js"; // BF_SERVER_LINKS_FILTER_v1
import { Router } from "express";
import { pushContactToOutlook } from "../modules/o365/contactSync.js"; // BF_SERVER_BLOCK_v_CONTACTS_OUTLOOK_SYNC_v1
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { CAPABILITIES } from "../auth/capabilities.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { requireAdmin } from "../middleware/requireAdmin.js";
import { respondOk } from "../utils/respondOk.js";
import { handleListCrmTimeline } from "../modules/crm/timeline.controller.js";
import { SupportController } from "../modules/support/support.controller.js";
import { pool } from "../db.js";
import { askAI } from "../modules/ai/openai.service.js"; // BF_SERVER_CRM_AI_SUMMARY_v1
import { normalizePhoneNumber } from "../modules/auth/phone.js";
import { bumpBiOutreachToContacted } from "../services/biOutreach.js"; // BF_SERVER_BLOCK_v344_BI_OUTREACH_AUTOADVANCE_v1
import { getSilo, resolveSiloFromRequest } from "../middleware/silo.js";
import { createContact } from "../services/contacts.js";
import { getStorage } from "../lib/storage/index.js"; // BF_SERVER_CONTACT_DOCUMENTS_v1
import notesRoutes from "./crm/notes.js";
import contactMergeRoutes from "./crm/contactMerge.js"; // BF_SERVER_CONTACT_MERGE_v1
import historyRecycleRoutes from "./crm/historyRecycle.js"; // BF_SERVER_CRM_HISTORY_RECYCLE_v1
import outlookCardRoutes from "./crm/outlookCard.js"; // BF_SERVER_OUTLOOK_CARD_v1
import emailContactSettingsRoutes from "./crm/emailContactSettings.js"; // BF_SERVER_EMAIL_CONTACTS_v1
import activityPreviewRoutes from "./crm/activityPreviews.js"; // BF_SERVER_ACTIVITY_PREVIEWS_v1
import emailsRoutes from "./crm/emails.js";
import meetingsRoutes, { biMeetingsRouter } from "./crm/meetings.js";
import callsActivityRoutes from "./crm/calls.js";
import timelineRoutes from "./crm/timeline.js";
import sharedMailboxesRoutes from "./crm/sharedMailboxes.js";
import inboxRoutes from "./crm/inbox.js";
import voicemailsRoutes from "./crm/voicemails.js"; // BF_SERVER_BLOCK_v830_VOICEMAILS_LIST
import crmUnifyRoutes from "./crmUnify.js"; // BF_SERVER_v856_CRM_UNIFY
import { SYSTEM_TAGS, parseTagFilter, untaggedSql } from "../modules/crmUnify/tags.js"; // BF_SERVER_v856_CRM_UNIFY
import { dedupeStageEvents } from "../modules/crmUnify/contactPanel.js"; // BF_SERVER_v856_CRM_UNIFY
import { logWarnSwallowed } from "../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678
import { logWarn } from "../observability/logger.js"; // BF_SERVER_v789_WAITLIST_NO_TAKEOVER
import { createMayaLeadFollowUp, isMayaWebsiteLead } from "../leads/mayaLeadFollowUp.js"; // BF_SERVER_v887_MAYA_LEAD_TASK
import { emitAutomationEvent } from "../modules/automation/automationEngine.js"; // BF_SERVER_v786_WORKFLOW_GRAPH
import { linkContactToCompanyQuietly } from "../services/crm/companyFromEmail.js"; // BF_SERVER_v907_EMAIL_DOMAIN_COMPANY
import { auditRefusal, lockedAmong, refuseIfAnyLocked, refuseIfLocked } from "../retention/retention.js"; // BF_SERVER_v855_RETENTION
import { CRM_RULES, recordGuard } from "../visibility/recordGuard.js"; // BF_SERVER_v870_CRM_DATA_MODEL
import { ownerFilterSql, scopeForRequest, visibleIds } from "../visibility/scope.js"; // BF_SERVER_v870_CRM_DATA_MODEL
import { scopedRequest } from "../visibility/scopedDb.js"; // BF_SERVER_v870_CRM_DATA_MODEL
import { customFieldFilters, customFieldSortExpr } from "../customFields/definitions.js"; // BF_SERVER_v870_CRM_DATA_MODEL
import { checkNewRecordValues, listDefinitions, writeRecordValues } from "../customFields/service.js"; // BF_SERVER_v870_CRM_DATA_MODEL
import { crmActorId, crmActorParams, crmActorSource, setCrmActor } from "../lib/crmActor.js"; // BF_SERVER_CRM_HISTORY_RECYCLE_v1

const router = Router();

// BF_SERVER_v786_WORKFLOW_GRAPH - automation triggers from contact create / edit / import.
function emitFieldChanges(silo: string, contactId: string, before: any, after: any, fields: string[], source = "edit"): void {
  for (const field of fields) {
    const from = before?.[field] ?? null;
    const to = after?.[field] ?? null;
    if (String(from ?? "") === String(to ?? "")) continue;
    void emitAutomationEvent("contact.field_changed", { silo, contactId, data: { field, from, to, source } });
  }
}

// Public website lead intake endpoint
router.post("/web-leads", SupportController.createWebLead);

router.use(requireAuth);
router.use(requireCapability([CAPABILITIES.CRM_READ]));
router.use(recordGuard(CRM_RULES)); // BF_SERVER_v870_CRM_DATA_MODEL - single contacts/companies and everything under them
// BF_SERVER_v870_CRM_DATA_MODEL - duplicate finding, merging and clean-up compare records across the whole database, so they
// need a user who sees every record. Tagging checks each id.
async function requireAllRecords(req: any, res: any, next: any) {
  try {
    const scope = await scopeForRequest(req, pool as any);
    if (scope.mode !== "all") return res.status(403).json({ ok: false, error: "all_records_required", message: "Only people who can see every record can find or merge duplicates." });
    next();
  } catch (err) { next(err); }
}
router.use(["/contacts/dedupe-preview", "/contacts/dedupe-merge", "/contacts/merge",
  "/unified/duplicates", "/unified/cleanup", "/unified/merge", "/unified/people/backfill"], requireAllRecords);
// BF_SERVER_v870_CRM_DATA_MODEL - the duplicate banner on a contact: candidates only among the contacts this user may
// see (merging still needs a user who sees every record). Voicemails, the CRM timeline and the shared inbox list read
// only activity on visible records.
router.get("/contacts/:id/duplicate-candidates", scopedRequest);
router.get(["/voicemails", "/voicemails/*", "/timeline", "/inbox", "/inbox/*"], scopedRequest);
router.post("/unified/tags/apply", async (req: any, res: any, next: any) => {
  try {
    const kind = req.body?.entity === "company" ? "company" : "contact";
    const want: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const scope = await scopeForRequest(req, pool as any);
    if (scope.mode !== "all") {
      const ok = await visibleIds(pool as any, scope, kind, want);
      req.body = { ...req.body, ids: want.filter((id) => ok.has(id)) };
    }
    next();
  } catch (err) { next(err); }
});
// BF_SERVER_v856_CRM_UNIFY - tags, company people/details, duplicates + merge, clean-up, AI summary sources (every silo).
router.use("/unified", crmUnifyRoutes);
router.use(historyRecycleRoutes); // BF_SERVER_CRM_HISTORY_RECYCLE_v1 - field history and the recycle bin
router.use(outlookCardRoutes); // BF_SERVER_OUTLOOK_CARD_v1 - the Outlook sidebar
router.use(emailContactSettingsRoutes); // BF_SERVER_EMAIL_CONTACTS_v1
router.use(activityPreviewRoutes); // BF_SERVER_ACTIVITY_PREVIEWS_v1

// BF_SERVER_BLOCK_BI_ROUND7_OPS_DASHBOARD_v1
router.get("/leads", safeHandler(async (req: any, res: any) => {
  // BF_SERVER_v789_SILO_SCOPING - leads are silo-scoped (crm_leads.silo, default BF).
  const silo = resolveSiloFromRequest(req);
  const result = await pool.query(`
    SELECT
      id,
      company_name,
      full_name,
      phone,
      email,
      industry,
      years_in_business,
      monthly_revenue,
      annual_revenue,
      ar_outstanding,
      source,
      tags,
      created_at
    FROM crm_leads
    WHERE silo = $1
    ORDER BY created_at DESC
    LIMIT 500
  `, [silo]).catch((err: any) => {
    console.warn("crm.leads.query_failed", {
      message: err?.message, code: err?.code,
    });
    return { rows: [] as any[] };
  });
  const leads = result.rows.map((r: any) => ({
    id: r.id,
    companyName: r.company_name ?? undefined,
    fullName: r.full_name ?? undefined,
    email: r.email ?? "",
    phone: r.phone ?? undefined,
    industry: r.industry ?? undefined,
    yearsInBusiness: r.years_in_business ?? undefined,
    monthlyRevenue: r.monthly_revenue ?? undefined,
    annualRevenue: r.annual_revenue ?? undefined,
    arBalance: r.ar_outstanding ?? undefined,
    source: r.source ?? "website",
    status: "new",
    tags: Array.isArray(r.tags) ? r.tags : [],
    createdAt: r.created_at,
  }));
  return res.status(200).json(leads);
}));
// BF_SERVER_BLOCK_v152_CRM_WRITE_CAPABILITY_v1 — CRM_WRITE required
// for any mutating handler. The router-level CRM_READ stays for GET.
const requireCrmWrite = requireCapability([CAPABILITIES.CRM_WRITE]);

// BF_SERVER_CRM_SEGMENTS_v1 - saved contact filters (HubSpot-style segments/lists).
// filters is opaque jsonb (the contacts-list filter params); the portal re-applies
// it via the existing /api/crm/contacts endpoint, so there is no dynamic SQL here.
router.get("/segments", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT id::text, name, filters, created_at FROM crm_segments WHERE silo = $1 ORDER BY name ASC`, [silo]);
  respondOk(res, rows);
}));
router.get("/segments/:id", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT id::text, name, filters, created_at FROM crm_segments WHERE id = $1::uuid AND silo = $2`, [req.params.id, silo]);
  if (!rows[0]) return res.status(404).json({ error: { code: "not_found" } });
  respondOk(res, rows[0]);
}));
router.post("/segments", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const name = String(req.body?.name ?? "").trim();
  if (!name) return res.status(400).json({ error: { code: "name_required" } });
  const filters = req.body?.filters && typeof req.body.filters === "object" ? req.body.filters : {};
  const userId = req.user?.id ?? req.user?.userId ?? null;
  const { rows } = await pool.query(
    `INSERT INTO crm_segments (silo, name, filters, created_by)
     VALUES ($1, $2, $3::jsonb, $4) RETURNING id::text, name, filters, created_at`,
    [silo, name, JSON.stringify(filters), userId]);
  respondOk(res, rows[0]);
}));
router.delete("/segments/:id", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const r = await pool.query(`DELETE FROM crm_segments WHERE id = $1::uuid AND silo = $2`, [req.params.id, silo]);
  respondOk(res, { deleted: r.rowCount ?? 0 });
}));



router.get("/contacts/:id/ad-attribution", safeHandler(async (req: any, res: any) => {
  const contactId = String(req.params.id ?? "");
  const resolved = await pool.query(
    `SELECT campaign_name, ad_group_name, keyword AS keyword_text, keyword_match_type,
            click_date::text AS click_date, gclid
       FROM contact_ad_attribution
      WHERE contact_id::text = $1
      ORDER BY updated_at DESC
      LIMIT 1`,
    [contactId],
  ).catch((error) => {
    console.warn("[crm] ad attribution read failed", String(error));
    return { rows: [] as any[] };
  });

  const raw = await pool.query(
    `SELECT payload FROM (
        SELECT event.payload, event.created_at
          FROM crm_timeline_events event
         WHERE event.contact_id::text = $1 AND event.event_type = 'attribution'
        UNION ALL
        SELECT application.metadata->'attribution' AS payload, application.created_at
          FROM applications application
         WHERE application.contact_id::text = $1
           AND jsonb_typeof(application.metadata->'attribution') = 'object'
      ) attribution
      ORDER BY created_at DESC
      LIMIT 1`,
    [contactId],
  ).catch((error) => {
    console.warn("[crm] attribution read failed", String(error));
    return { rows: [] as any[] };
  });
  const utm = raw.rows[0]?.payload ?? null;

  if (resolved.rows[0]) {
    return res.json({ ok: true, data: { ad: { source: "google_ads", resolved: true, ...resolved.rows[0] }, utm } });
  }
  const clickId = utm ? (utm.gclid ?? utm.gbraid ?? utm.wbraid ?? null) : null;
  if (clickId) {
    return res.json({ ok: true, data: { ad: { source: "google_ads", resolved: false, click_date: utm.capturedAt ?? null }, utm } });
  }
  return res.json({ ok: true, data: { ad: null, utm } });
}));

// BF_SERVER_CLARITY_PLAYBACK_v170 - direct link to this contact's Clarity session
// recording for the CRM "Clarity" button. Returns the most recent application's
// stored player URL, scoped to the caller's silo; null when none has been
// captured yet (older contacts, cookieless/ad-blocked sessions).
router.get("/contacts/:id/clarity-recording", safeHandler(async (req: any, res: any) => {
  const contactId = String(req.params.id ?? "");
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT metadata->>'clarity_playback_url' AS url
       FROM applications
      WHERE contact_id::text = $1
        AND silo = $2
        AND metadata->>'clarity_playback_url' IS NOT NULL
      ORDER BY updated_at DESC
      LIMIT 1`,
    [contactId, silo],
  ).catch((err: any) => { console.warn("[silent-query] routes/crm.ts", { message: err?.message }); return { rows: [] as any[] }; });
  return res.json({ ok: true, data: { url: rows[0]?.url ?? null } });
}));

router.get("/contacts/:id/companies", safeHandler(async (req: any, res: any) => {
  try {
    const cParams: unknown[] = [req.params.id];
    const cScope = ownerFilterSql(await scopeForRequest(req, pool as any), "company", "companies", cParams); // BF_SERVER_v870_CRM_DATA_MODEL
    const { rows } = await pool.query(
      `SELECT *
       FROM companies
       WHERE (id IN (
         SELECT company_id
         FROM contacts
         WHERE id = $1
       )
       OR name = (
         SELECT company_name
         FROM contacts
         WHERE id = $1
         LIMIT 1
       )) AND ${cScope}`,
      cParams
    );

    return res.json(rows);
  } catch {
    return res.json([]);
  }
}));

// BF_SERVER_CRM_AI_SUMMARY_v1 - AI summary of a contact's recent notes + messages.
router.get("/contacts/:id/ai-summary", safeHandler(async (req: any, res: any) => {
  // BF_SERVER_BLOCK_v534 - every channel, applications, visits and company website.
  const { contactBrief } = await import("../services/crm/contactBrief.js");
  const summary = await contactBrief(String(req.params.id), resolveSiloFromRequest(req));
  return respondOk(res, { summary });
}));
// BF_SERVER_CONTACT_STAGE_HISTORY_v1 - stage-change audit trail across the contact's applications.
router.get("/contacts/:id/stage-events", safeHandler(async (req: any, res: any) => {
  const id = req.params.id;
  const silo = resolveSiloFromRequest(req); // BF_SERVER_v789_SILO_SCOPING
  const { rows } = await pool.query(
    `SELECT e.id::text, e.application_id::text AS application_id, e.from_stage, e.to_stage,
            e.trigger, e.triggered_by, e.reason, e.created_at, (a.submitted_at IS NOT NULL) AS app_submitted
       FROM application_stage_events e
       JOIN applications a ON a.id = e.application_id
      WHERE e.application_id IN (SELECT id FROM applications WHERE contact_id = $1::uuid AND silo = $2)
      ORDER BY e.created_at DESC
      LIMIT 300`, [id, silo]);
  respondOk(res, dedupeStageEvents(rows as any[]).slice(0, 100)); // BF_SERVER_v856_CRM_UNIFY
}));
router.get("/contacts/:id/applications", safeHandler(async (req: any, res: any) => {
  // BF_SERVER_BLOCK_v302_CRM_CONTACT_APPLICATIONS_SCHEMA_FIX_v1
  // The CRM contact-drawer "Applications" sub-section consumes this
  // endpoint and renders { id, stage, contactId } per ContactDetailsDrawer
  // -> fetchApplications. The old query referenced two columns that do not
  // exist on the applications table: `stage` (the real columns are
  // pipeline_state / current_stage / status) and `archived` (only
  // offers.is_archived exists — applications has no archived flag at all).
  // Postgres rejected the query with "column does not exist" and the
  // catch-all swallowed it, so the sub-section silently rendered as empty
  // for every contact regardless of how many applications they had.
  // Use the canonical columns and surface the catch failures via warn so
  // the next schema drift is visible.
  try {
    const aParams: unknown[] = [req.params.id, resolveSiloFromRequest(req)]; // BF_SERVER_v789_SILO_SCOPING
    const aScope = ownerFilterSql(await scopeForRequest(req, pool as any), "application", "applications", aParams); // BF_SERVER_v870_CRM_DATA_MODEL
    const { rows } = await pool.query(
      `SELECT id::text                                          AS id,
              coalesce(pipeline_state, current_stage, status, '') AS stage,
              contact_id::text                                    AS "contactId"
         FROM applications
        WHERE contact_id::text = $1 AND silo = $2 AND ${aScope}
        ORDER BY created_at DESC`,
      aParams
    );

    return res.json(rows);
  } catch (err: any) {
    // eslint-disable-next-line no-console
    console.warn('crm.contact_applications.query_failed', {
      contactId: req.params.id,
      message: err?.message,
      code: err?.code,
    });
    return res.json([]);
  }
}));

router.get("/", safeHandler((_req: any, res: any) => {
  respondOk(res, {
    customers: [],
    contacts: [],
    totalCustomers: 0,
    totalContacts: 0,
  });
}));

router.get("/customers", safeHandler((req: any, res: any) => {
  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 25;
  respondOk(
    res,
    {
      customers: [],
      total: 0,
    },
    {
      page,
      pageSize,
    }
  );
}));

// BF_SERVER_CRM_COUNTS_v1 - total contacts + companies for the selected silo, powering
// the CRM tab count badges. Cheap silo-scoped COUNT(*).
router.get("/counts", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  // BF_SERVER_v870_CRM_DATA_MODEL - counts of what this user may see. BF_SERVER_v885_COUNTS - archived (merged) contacts are
  // left out, the same as the list, so the tab count matches the pager.
  const scope = await scopeForRequest(req, pool as any);
  const cp: unknown[] = [silo];
  const c = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM contacts c WHERE c.silo = $1 AND coalesce(c.status, 'active') <> 'archived' AND ${ownerFilterSql(scope, "contact", "c", cp)}`, cp);
  const cop: unknown[] = [silo];
  const co = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM companies co WHERE co.silo = $1 AND coalesce(co.status, '') <> 'archived' AND ${ownerFilterSql(scope, "company", "co", cop)}`, cop);
  res.json({ data: { contacts: c.rows[0]?.n ?? 0, companies: co.rows[0]?.n ?? 0 } });
}));

router.get("/contacts", safeHandler(async (req: any, res: any) => {
  const page = Math.max(Number(req.query.page) || 1, 1);
  const pageSize = Math.min(Number(req.query.pageSize) || 200, 500);
  const offset = (page - 1) * pageSize;
  // v635: accept both `search` (server original) and `q` (frontend ContactsPage). Companies route uses `q`; this aligns Contacts.
  const search = (typeof req.query.search === "string" && req.query.search.trim())
    || (typeof req.query.q === "string" && req.query.q.trim())
    || "";
  const ownerId = typeof req.query.owner_id === "string" ? req.query.owner_id.trim() : "";
  const leadStatus = typeof req.query.lead_status === "string" ? req.query.lead_status.trim() : "";
  const hasActiveApplications = req.query.has_active_applications === "true";

  // BF_SERVER_BLOCK_v123_READINESS_SQL_AND_SILO_AUTH_RESOLUTION_v1 — re-resolve silo
  // from req.user (siloMiddleware ran before requireAuth and stamped BF default).
  const silo = resolveSiloFromRequest(req);

  const contactsColumnCheck = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'contacts'
       AND column_name = ANY($1::text[])`,
    [["company_name", "company_id", "lead_status", "tags", "owner_id", "status"]]
  ).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/crm.ts:315", ({ rows: [] as Array<{ column_name: string }> })));
  const availableColumns = new Set(contactsColumnCheck.rows.map((row) => row.column_name));
  const hasCompanyName = availableColumns.has("company_name");
  const hasCompanyId = availableColumns.has("company_id");
  const hasLeadStatus = availableColumns.has("lead_status");
  const hasTags = availableColumns.has("tags");
  const hasOwnerId = availableColumns.has("owner_id");
  const hasStatus = availableColumns.has("status"); // BF_SERVER_CONTACTS_HIDE_ARCHIVED_v1
  // BF_SERVER_BLOCK_v81_CONTACTS_SORT — accept ?sort=col:dir from the portal.
  // Whitelist columns; unknown sort falls back to created_at desc.
  const SORT_COLS = new Set(["name", "company_name", "lead_status", "owner_name", "created_at", "tags", "marketing_contact"]); // v974: every column sorts
  const rawSort = typeof req.query.sort === "string" ? req.query.sort : "";
  const [sortCol, sortDir] = rawSort.split(":");
  const orderCol = SORT_COLS.has(sortCol) ? sortCol : "created_at";
  const orderDir = sortDir && sortDir.toLowerCase() === "asc" ? "ASC" : "DESC";
  // company_name and owner_name require their joined table aliases; map them.
  // BF_SERVER_v870_CRM_DATA_MODEL - custom field columns sort (sort=cf_<name>:asc) and filter (cf_<name>=...).
  const contactDefs = await listDefinitions(pool as any, "contact", silo);
  const cfSort = customFieldSortExpr(contactDefs, sortCol ?? "", "c");
  const orderColExpr = cfSort ??
    (orderCol === "company_name" ? "co.name"
    : orderCol === "owner_name" ? "u.first_name"
    // BF_SERVER_v974_CRM_SORT_ALL_COLUMNS - Tags sorts by the tags as they read left to right (untagged last);
    // Marketing sorts Yes/No.
    : orderCol === "tags" ? (hasTags ? "NULLIF(lower(array_to_string(coalesce(c.tags, '{}'::text[]), ' ')), '')" : "c.created_at")
    : orderCol === "marketing_contact" ? "COALESCE(c.marketing_contact, true)"
    : `c.${orderCol}`);

  const values: unknown[] = [silo];
  const where: string[] = ["c.silo = $1"];
  // BF_SERVER_v870_CRM_DATA_MODEL - only the contacts this user may see (all / team / own).
  where.push(ownerFilterSql(await scopeForRequest(req, pool as any), "contact", "c", values));
  where.push(...customFieldFilters(contactDefs, req.query ?? {}, "c", values));
  // BF_SERVER_CONTACTS_HIDE_ARCHIVED_v1 - merged/archived contacts must not appear in the CRM list.
  if (hasStatus) where.push("coalesce(c.status, 'active') <> 'archived'");
  // BF_SERVER_v958_MARKETING_CONTACTS - ?marketing=yes | no.
  const marketingFilter = String(req.query.marketing ?? "").trim().toLowerCase();
  if (marketingFilter === "yes" || marketingFilter === "true") where.push("COALESCE(c.marketing_contact, true) = true");
  if (marketingFilter === "no" || marketingFilter === "false") where.push("COALESCE(c.marketing_contact, true) = false");
  // BF_SERVER_CRM_REACH_FILTER_v1 (Todd 2026-11-29: "filter the CRM so I can see all without an email and or a phone").
  const reachSql = reachFilterSql(String(req.query.reach ?? ""), "c.email", "c.phone");
  if (reachSql) where.push(reachSql);
  const linksSql = linksFilterSql("contact", req.query.links, "c"); // BF_SERVER_LINKS_FILTER_v1
  if (linksSql) where.push(`(${linksSql})`);

  // BF_SERVER_CONTACTS_COMPANY_FILTER_v1 — the portal company page requests a single company's
  // people via ?companyId=<uuid>. Without this filter the endpoint ignored companyId and returned
  // every contact in the silo, so unrelated lenders showed under the company's "Other" people.
  const companyId = (typeof req.query.companyId === "string" ? req.query.companyId
    : typeof req.query.company_id === "string" ? req.query.company_id : "").trim();
  if (companyId) {
    if (!hasCompanyId || !/^[0-9a-f-]{36}$/i.test(companyId)) {
      where.push("1 = 0");
    } else {
      values.push(companyId);
      where.push(`c.company_id = $${values.length}`);
    }
  }

  if (ownerId) {
    if (!hasOwnerId) {
      where.push("1 = 0");
    } else {
      values.push(ownerId);
      where.push(`c.owner_id = $${values.length}`);
    }
  }
  if (leadStatus) {
    if (!hasLeadStatus) {
      values.push(leadStatus);
      where.push(`$${values.length} = 'New'`);
    } else {
      values.push(leadStatus);
      where.push(`coalesce(c.lead_status, 'New') = $${values.length}`);
    }
  }
  // BF_SERVER_BLOCK_v805_TAG_FILTER — filter contacts by a single tag (e.g. "active"); case-insensitive.
  // BF_SERVER_v856_CRM_UNIFY - ?tags=a,b (any of) and __none__ (no staff tags; system tags alone count as untagged).
  const tagSel = parseTagFilter(req.query ?? {});
  if (hasTags && (tagSel.tags.length || tagSel.untagged)) {
    const ors: string[] = [];
    if (tagSel.tags.length) {
      values.push(tagSel.tags);
      ors.push(`EXISTS (SELECT 1 FROM unnest(coalesce(c.tags, '{}'::text[])) t WHERE bf_norm_tag(t) = ANY($${values.length}::text[]))`);
    }
    if (tagSel.untagged) {
      values.push([...SYSTEM_TAGS]);
      ors.push(untaggedSql("c.tags", values.length));
    }
    where.push(`(${ors.join(" OR ")})`);
  }
  if (search) {
    values.push(`%${search}%`);
    const like = values.length;
    const searchParts = [
      `c.name ILIKE $${like}`,
      `c.email ILIKE $${like}`,
      `c.phone ILIKE $${like}`,
    ];
    // BF_SERVER_BLOCK_v_CRM_PHONE_SEARCH_v1 - match phone regardless of formatting
    // (dashes/spaces/parens/+1): when the term has >=7 digits, compare digits-only
    // so "403-555-0123" finds a "+14035550123" contact.
    const phoneDigits = search.replace(/[^0-9]/g, "");
    if (phoneDigits.length >= 7) {
      values.push(`%${phoneDigits}%`);
      searchParts.push(`regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') ILIKE $${values.length}`);
    }
    if (hasCompanyName) {
      searchParts.push(`coalesce(c.company_name, '') ILIKE $${like}`);
    }
    searchParts.push(`coalesce(co.name, '') ILIKE $${like}`); // BF_SERVER_v856_CRM_UNIFY - the linked company's name
    if (hasTags) {
      searchParts.push(`array_to_string(coalesce(c.tags, '{}'::text[]), ' ') ILIKE $${like}`);
    }
    if (hasLeadStatus) {
      searchParts.push(`coalesce(c.lead_status, 'New') ILIKE $${like}`);
    }
    // BF_SERVER_CRM_SEARCH_NOT_OWNER_v1 - the free-text search used to OR in the
    // OWNER's name, so typing "todd wer" returned every contact owned by Todd
    // Werboweski rather than contacts named Todd. Owner is already filterable via
    // the "All owners" dropdown (owner_id), so searching it here is both redundant
    // and actively wrong. Search now matches the CONTACT only.
    where.push(`(${searchParts.join(" OR ")})`);
  }
  if (hasActiveApplications) {
    where.push(`EXISTS (
      SELECT 1
      FROM applications a
      WHERE a.contact_id = c.id
        AND coalesce(a.archived, false) = false
    )`);
  }

  // BF_SERVER_CRM_LIST_TOTALS_v1 - the list endpoints returned rows + {page,pageSize}
  // but no total, so the portal could only guess whether a next page existed
  // ("a full page came back"). Count over the SAME filters, before pageSize/offset
  // are appended to `values`, so the parameter indexes still line up.
  const countSql = `SELECT count(*)::int AS total
    FROM contacts c
    LEFT JOIN companies co ON ${hasCompanyId ? "c.company_id = co.id" : "false"}
    LEFT JOIN users u ON ${hasOwnerId ? "c.owner_id = u.id" : "false"}
    WHERE ${where.join(" AND ")}`;
  const countRes = await pool.query(countSql, values);
  const total = Number(countRes.rows[0]?.total ?? 0);

  values.push(pageSize, offset);

  const sql = `SELECT
      c.id,
      c.name,
      c.first_name,
      c.last_name,
      c.email,
      c.phone,
      coalesce(nullif(btrim(co.name), ''), ${hasCompanyName ? "nullif(btrim(c.company_name), '')" : "NULL::text"},
               (SELECT coalesce(nullif(btrim(a2.business_legal_name), ''), nullif(btrim(a2.metadata->'business'->>'companyName'), ''))
                  FROM applications a2 WHERE a2.contact_id = c.id ORDER BY (a2.submitted_at IS NOT NULL) DESC, a2.updated_at DESC NULLS LAST LIMIT 1),
               '') AS company_name,
      ${hasCompanyId ? "c.company_id" : "NULL::uuid"} AS company_id,
      ${hasLeadStatus ? "coalesce(c.lead_status, 'New')" : "'New'::text"} AS lead_status,
      ${hasTags ? "coalesce(c.tags, '{}')" : "'{}'::text[]"} AS tags,
      ${hasOwnerId ? "c.owner_id" : "NULL::uuid"} AS owner_id,
      coalesce(u.first_name || ' ' || u.last_name, '') AS owner_name,
      c.created_at,
      c.silo,
      c.custom_fields,
      COALESCE(c.marketing_contact, true) AS marketing_contact,
      COALESCE(c.marketing_opt_out, false) AS marketing_opt_out,
      -- BF_SERVER_CRM_MARKETING_REASON_v1 (Todd 2026-11-30) - why a contact cannot get campaign email: a bounce or spam
      -- report (from any business's mail), an unsubscribe from this business, a "stop all email" unsubscribe, or opted
      -- out by staff. Only an unsubscribe is shown as "Unsubscribed".
      (CASE WHEN COALESCE(c.marketing_opt_out, false) OR EXISTS (SELECT 1 FROM email_suppressions x WHERE x.email = lower(btrim(coalesce(c.email, ''))) AND x.email <> '') THEN coalesce((
        SELECT CASE WHEN s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce') THEN 'bounced'
                    WHEN s.reason IN ('spamreport', 'spam_report', 'complaint') THEN 'spam'
                    WHEN s.brands IS NULL THEN 'unsubscribed_all'
                    ELSE 'unsubscribed' END
          FROM email_suppressions s
         WHERE s.email IN (lower(btrim(coalesce(c.email, ''))), lower(btrim(coalesce(c.secondary_email, '')))) AND s.email <> ''
           AND (s.brands IS NULL OR coalesce(c.silo, 'BF') = ANY (s.brands))
         ORDER BY (s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce')) DESC, (s.brands IS NOT NULL) DESC
         LIMIT 1), CASE WHEN COALESCE(c.marketing_opt_out, false) THEN 'opted_out' END) END) AS marketing_block
    FROM contacts c
    LEFT JOIN companies co ON ${hasCompanyId ? "c.company_id = co.id" : "false"}
    LEFT JOIN users u ON ${hasOwnerId ? "c.owner_id = u.id" : "false"}
    WHERE ${where.join(" AND ")}
    ORDER BY ${orderColExpr} ${orderDir} NULLS LAST, c.created_at DESC, c.id DESC -- BF_SERVER_CRM_STABLE_PAGING_v1: a tie (a whole import shares one created_at) gave pages that repeated and skipped contacts
    LIMIT $${values.length - 1} OFFSET $${values.length}`;

  const { rows } = await pool.query(sql, values);
  respondOk(res, rows, { page, pageSize, total }); // BF_SERVER_CRM_LIST_TOTALS_v1
}));

router.post("/contacts", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const {
    name,
    first_name,
    last_name,
    email,
    phone,
    dob,
    ssn,
    address_street,
    address_city,
    address_state,
    address_zip,
    address_country,
    ownership_percent,
    role,
    is_primary_applicant,
    company_id,
  } = req.body ?? {};
  let fname = String(first_name ?? "").trim();
  let lname = String(last_name ?? "").trim();
  const fullNameRaw = String(name ?? "").trim();
  if ((!fname || !lname) && fullNameRaw) {
    const parts = fullNameRaw.split(/\s+/).filter(Boolean);
    if (!fname) fname = parts[0] ?? "";
    if (!lname) lname = parts.slice(1).join(" ") || "Unknown";
  }
  if (!fname) return res.status(400).json({ error: { field: "first_name", message: "first_name is required" } });
  if (!lname) return res.status(400).json({ error: { field: "last_name", message: "last_name is required" } });
  if (dob && !/^\d{4}-\d{2}-\d{2}$/.test(String(dob))) {
    return res.status(400).json({ error: { field: "dob", message: "dob must be yyyy-mm-dd" } });
  }
  const parsedOwnership = ownership_percent == null ? null : Number(ownership_percent);
  if (parsedOwnership != null && (Number.isNaN(parsedOwnership) || parsedOwnership < 0 || parsedOwnership > 100)) {
    return res.status(400).json({ error: { field: "ownership_percent", message: "ownership_percent must be between 0 and 100" } });
  }
  const validRoles = new Set(["applicant", "partner", "guarantor", "other", "unknown"]);
  const normalizedRole = String(role ?? "unknown").toLowerCase();
  if (!validRoles.has(normalizedRole)) {
    return res.status(400).json({ error: { field: "role", message: "invalid role" } });
  }
  if (company_id != null && !/^[0-9a-f-]{36}$/i.test(String(company_id))) {
    return res.status(400).json({ error: { field: "company_id", message: "company_id must be a UUID" } });
  }

  // BF_SERVER_v870_CRM_DATA_MODEL - custom field values are checked before the contact is created.
  const cf = await checkNewRecordValues(pool as any, "contact", resolveSiloFromRequest(req), req.body?.custom_fields ?? {}, { requireAll: req.body?.custom_fields !== undefined });
  if (cf.errors.length) return res.status(400).json({ error: "invalid_custom_fields", message: cf.errors.map((e) => e.error).join(" "), errors: cf.errors });

  const silo = resolveSiloFromRequest(req);
  const ownerId = req.user?.id ?? req.user?.userId ?? null;
  const row = await createContact(pool, {
    first_name: fname,
    last_name: lname,
    email: email ?? null,
    phone: phone ?? null,
    dob: dob ?? null,
    ssn: ssn ? String(ssn) : null,
    address_street: address_street ?? null,
    address_city: address_city ?? null,
    address_state: address_state ?? null,
    address_zip: address_zip ?? null,
    address_country: address_country ?? null,
    ownership_percent: parsedOwnership,
    role: normalizedRole as "applicant" | "partner" | "guarantor" | "other" | "unknown",
    is_primary_applicant: is_primary_applicant === true,
    company_id: company_id ?? null,
    silo,
    owner_id: ownerId,
  });

  if (row?.id && Object.keys(cf.value).length) {
    const w = await pool.query(`UPDATE contacts SET custom_fields = $2::jsonb WHERE id = $1 RETURNING custom_fields`, [row.id, JSON.stringify(cf.value)]);
    (row as any).custom_fields = w.rows[0]?.custom_fields ?? cf.value;
  }
  // BF_SERVER_v907_EMAIL_DOMAIN_COMPANY - a work email attaches the contact to its company (found or created).
  if (row?.id && !company_id && email) {
    const link = await linkContactToCompanyQuietly(pool as any, String(row.id));
    if (link) { (row as any).company_id = link.company_id; (row as any).company_created = link.created; }
  }
  if (row?.id) void pushContactToOutlook(pool, String(row.id)); // BF_SERVER_BLOCK_v_CONTACTS_OUTLOOK_SYNC_v1
  // BF_SERVER_v786_WORKFLOW_GRAPH - automation trigger.
  if (row?.id) void emitAutomationEvent("contact.created", { silo, contactId: String(row.id), data: { source: "manual" } });
  // BF_SERVER_v961_PHONE_EXTENSION - an extension typed in its own box (one typed on the end of the number is split by the database).
  if (String(req.body?.phone_extension ?? "").trim()) {
    const e = await pool.query(`UPDATE contacts SET phone_extension = $2 WHERE id = $1 RETURNING phone_extension`, [row.id, String(req.body.phone_extension).trim().slice(0, 12)]);
    (row as any).phone_extension = e.rows[0]?.phone_extension ?? null;
  }
  return res.status(201).json({ ok: true, data: row });
}));


// BF_SERVER_IMPORT_REFERRAL_PARTNER_v1 - "MICHAEL KISER" -> "Michael Kiser" so emails don't say "Hi MICHAEL".
// Only all-capital names change; "McDonald" or "de la Cruz" typed properly are left alone.
export function fixCaps(name: string): string {
  if (!name || name !== name.toUpperCase() || !/[A-Z]{2}/.test(name)) return name;
  return name.toLowerCase().replace(/(^|[\s'\-.])([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase());
}

// BF_SERVER_v971_IMPORT_LIST_FIELDS - shared by the contact and company imports.
export function importList(v: unknown): string[] {
  const parts = Array.isArray(v) ? v.map((x) => String(x ?? "")) : String(v ?? "").split(/[;|]/);
  return [...new Set(parts.map((x) => x.trim().slice(0, 80)).filter(Boolean))].slice(0, 30);
}
export function importCustom(v: unknown): Record<string, string | number | boolean> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(k)) continue;
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
    else if (typeof val === "boolean") out[k] = val;
    else if (String(val ?? "").trim()) out[k] = String(val).trim().slice(0, 2000);
  }
  return Object.keys(out).length ? out : null;
}

// BF_SERVER_BLOCK_v759_CONTACT_CSV_IMPORT — bulk upsert from a CSV the portal
// parsed client-side. Dedupe by email within the silo: existing -> update with
// the new (non-empty) fields; new -> insert. Imported contacts are owned by the
// importing staff user; an existing contact's owner is filled only if unset.
router.post("/contacts/import", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const ownerId = req.user?.id ?? req.user?.userId ?? null;
  const rows: any[] = Array.isArray(req.body?.rows) ? req.body.rows : [];
  // BF_SERVER_IMPORT_CONSENT_v1 - when the importer marks the file as express-consented
  // (application terms), stamp the CASL consent fields so contacts are SMS-marketable.
  const smsConsentExpress = req.body?.smsConsentExpress === true;
  // BF_SERVER_v958_MARKETING_CONTACTS - imported contacts are NOT marketing contacts unless the importer ticks
  // "Make these marketing contacts" (marketingContacts: true) or a row's Marketing contact column says yes.
  // A row's column wins; an existing contact keeps its setting unless the file or the row says otherwise; a contact
  // who unsubscribed is never made a marketing contact again by an import.
  const fileMarketing = req.body?.marketingContacts === true;
  // BF_SERVER_IMPORT_REFERRAL_PARTNER_v1 (Todd 2026-12-02, SLF contractor list) - an import can (a) tag every row
  // (fileTags), and (b) credit every row to a referral partner (referrerId, Admin only): each contact gets the
  // partner as its referrer and its own referral code, so an application from any campaign link is credited.
  const fileTags = importList(req.body?.fileTags);
  let referrerId: string | null = null;
  if (req.body?.referrerId) {
    if (String(req.user?.role ?? "") !== "Admin") return res.status(403).json({ error: { field: "referrerId", message: "Only an Admin can credit an import to a referral partner." } });
    const ref = await pool.query(`SELECT id::text AS id FROM users WHERE id::text = $1 AND role = 'Referrer' LIMIT 1`, [String(req.body.referrerId)]);
    if (!ref.rows[0]) return res.status(400).json({ error: { field: "referrerId", message: "That referral partner was not found." } });
    referrerId = ref.rows[0].id;
  }
  const referredIds: string[] = [];
  const rowMarketing = (r: any): boolean | null => {
    const v = r?.marketing_contact;
    if (typeof v === "boolean") return v;
    const t = String(v ?? "").trim().toLowerCase();
    if (["yes", "y", "true", "1", "x", "marketing"].includes(t)) return true;
    if (["no", "n", "false", "0", "non-marketing", "not marketing"].includes(t)) return false;
    return null;
  };
  if (!Array.isArray(req.body?.rows)) {
    return res.status(400).json({ error: { field: "rows", message: "rows[] is required" } });
  }
  if (rows.length > 20000) {
    return res.status(400).json({ error: { field: "rows", message: "too many rows (max 20000)" } });
  }

  const colRes = await pool.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'contacts'`,
  );
  const cols = new Set<string>(colRes.rows.map((r: any) => r.column_name));
  const has = (c: string) => cols.has(c);

  let created = 0;
  let updated = 0;
  let skipped = 0;
  let matchedByName = 0; // BF_SERVER_CRM_HISTORY_RECYCLE_v1
  let matchedByPhone = 0;
  // BF_SERVER_v900_IMPORT_OWNER - an Owner column (staff email or full name) assigns each row to that staff member.
  // A value that matches no active staff user falls back to the importer and is counted in owners_unmatched.
  const ownerCache = new Map<string, string | null>();
  const unmatchedOwners = new Set<string>();
  const resolveOwner = async (rawOwner: unknown): Promise<string | null> => {
    const key = String(rawOwner ?? "").trim().toLowerCase();
    if (!key) return null;
    if (ownerCache.has(key)) return ownerCache.get(key)!;
    let id: string | null = null;
    try {
      const u = await pool.query(
        `SELECT id FROM users
          WHERE deleted_at IS NULL AND COALESCE(disabled, false) = false
            AND (lower(email) = $1 OR lower(COALESCE(o365_user_email, '')) = $1
                 OR lower(trim(COALESCE(first_name, '') || ' ' || COALESCE(last_name, ''))) = $1)
          ORDER BY (lower(email) = $1) DESC
          LIMIT 1`,
        [key],
      );
      id = u.rows[0]?.id ? String(u.rows[0].id) : null;
    } catch (err) {
      console.warn("[crm-import] owner lookup failed", { message: (err as Error)?.message });
    }
    if (!id) unmatchedOwners.add(String(rawOwner).trim());
    ownerCache.set(key, id);
    return id;
  };
  // BF_SERVER_v786_WORKFLOW_GRAPH - automation events fire after COMMIT.
  const createdIds: string[] = [];
  const changed: Array<{ id: string; before: any; after: Record<string, unknown> }> = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setCrmActor(client, crmActorId(req), "import"); // BF_SERVER_CRM_HISTORY_RECYCLE_v1
    for (const raw of rows) {
      const r = raw ?? {};
      const email = String(r.email ?? "").trim();
      let fname = fixCaps(String(r.first_name ?? "").trim());
      let lname = fixCaps(String(r.last_name ?? "").trim());
      const full = fixCaps(String(r.name ?? "").trim());
      if ((!fname || !lname) && full) {
        const parts = full.split(/\s+/).filter(Boolean);
        if (!fname) fname = parts[0] ?? "";
        if (!lname) lname = parts.slice(1).join(" ");
      }
      if (!email && !fname && !lname) { skipped++; continue; }

      const phone = String(r.phone ?? "").trim() || null;
      const companyName = String(r.company_name ?? "").trim() || null;
      const jobTitle = String(r.job_title ?? "").trim() || null;
      const leadStatus = String(r.lead_status ?? "").trim() || null;
      const displayName = `${fname} ${lname}`.trim();
      const rowOwnerId = await resolveOwner(r.owner);

      // BF_SERVER_v971_IMPORT_LIST_FIELDS - list imports (prospect lists) carry more than the basics: tags, a mobile,
      // a mailing address, "do not text" and extra research fields. All optional; a file without them imports as before.
      const xTags = importList([...importList(r.tags), ...fileTags]);
      const xMobile = String(r.mobile ?? "").trim() || null;
      const xAddr = {
        address_street: String(r.address_street ?? "").trim() || null, address_city: String(r.address_city ?? "").trim() || null,
        address_state: String(r.address_state ?? "").trim() || null, address_zip: String(r.address_zip ?? "").trim() || null,
        address_country: String(r.address_country ?? "").trim() || null,
      };
      const xCustom = importCustom(r.custom_fields);
      const xNoText = r.sms_opt_out === true;
      let xCompanyId: string | null = null;
      if (companyName && has("company_id")) {
        // BF_SERVER_CRM_HISTORY_RECYCLE_v1 - "Acme Inc." finds "ACME"; an exact spelling still wins.
        const co = await client.query(
          `SELECT id FROM companies WHERE silo = $1 AND (lower(name) = lower($2) OR bf_norm_company(name) = bf_norm_company($2))
             AND bf_norm_company($2) <> '' ORDER BY (lower(name) = lower($2)) DESC LIMIT 1`,
          [silo, companyName],
        );
        xCompanyId = co.rows[0]?.id ?? null;
      }

      // BF_SERVER_CRM_HISTORY_RECYCLE_v1 - smarter matching, in order: the same email; else the same person (name with
      // apostrophes, accents and punctuation ignored) at the same company; else the same phone and a matching name.
      // A person found by name or phone keeps their email; a different email from the file goes in Secondary email.
      let existingId: string | null = null;
      let existingRow: any = null;
      let matchedLoosely = false;
      if (email) {
        const ex = await client.query(
          `SELECT * FROM contacts WHERE silo = $1 AND lower(email) = lower($2) LIMIT 1`,
          [silo, email],
        );
        existingRow = ex.rows[0] ?? null;
      }
      if (!existingRow && displayName && companyName) {
        const exName = await client.query(
          `SELECT c.* FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
            WHERE c.silo = $1 AND c.merged_into_id IS NULL
              AND bf_norm_person(c.name) = bf_norm_person($2) AND bf_norm_person($2) <> ''
              AND bf_norm_company($3) <> ''
              AND (bf_norm_company(c.company_name) = bf_norm_company($3) OR bf_norm_company(co.name) = bf_norm_company($3))
            ORDER BY (COALESCE(c.email, '') = '') DESC, c.created_at LIMIT 1`,
          [silo, displayName, companyName],
        );
        if (exName.rows[0]) { existingRow = exName.rows[0]; matchedByName++; matchedLoosely = true; }
      }
      const phone10 = String(phone ?? "").replace(/\D/g, "").slice(-10);
      if (!existingRow && displayName && phone10.length === 10) {
        const exPhone = await client.query(
          `SELECT * FROM contacts
            WHERE silo = $1 AND merged_into_id IS NULL
              AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2
              AND bf_same_person_name(name, $3) LIMIT 1`,
          [silo, phone10, displayName],
        );
        if (exPhone.rows[0]) { existingRow = exPhone.rows[0]; matchedByPhone++; matchedLoosely = true; }
      }
      if (existingRow) {
        existingId = String(existingRow.id);
        if (email && String(existingRow.email ?? "").toLowerCase() !== email.toLowerCase()) {
          if (!String(existingRow.email ?? "").trim()) {
            await client.query(`UPDATE contacts SET email = $2 WHERE id = $1`, [existingId, email]);
          } else if (has("secondary_email") && !String(existingRow.secondary_email ?? "").trim()) {
            await client.query(`UPDATE contacts SET secondary_email = $2 WHERE id = $1`, [existingId, email]);
          }
        }
        changed.push({ id: existingId, before: existingRow, after: { first_name: fname || null, last_name: lname || null, phone, company_name: companyName, job_title: jobTitle, lead_status: leadStatus } });
      }

      if (existingId) {
        const sets: string[] = [];
        const vals: any[] = [];
        let i = 1;
        const overwrite = (col: string, val: any) => {
          if (has(col) && val != null && val !== "") { sets.push(`${col} = $${i}`); vals.push(val); i++; }
        };
        if (!matchedLoosely) { // BF_SERVER_CRM_HISTORY_RECYCLE_v1 - a name match keeps the spelling already on file
          overwrite("first_name", fname || null);
          overwrite("last_name", lname || null);
          overwrite("name", displayName || null);
        }
        overwrite("phone", phone);
        overwrite("company_name", companyName);
        overwrite("job_title", jobTitle);
        overwrite("lead_status", leadStatus);
        overwrite("secondary_phone", xMobile); // v971
        for (const [col, val] of Object.entries(xAddr)) overwrite(col, val);
        if (has("company_id") && xCompanyId) { sets.push(`company_id = COALESCE(company_id, $${i})`); vals.push(xCompanyId); i++; }
        if (has("tags") && xTags.length) { sets.push(`tags = (SELECT ARRAY(SELECT DISTINCT unnest(coalesce(contacts.tags,'{}'::text[]) || $${i}::text[])))`); vals.push(xTags); i++; }
        if (has("custom_fields") && xCustom) { sets.push(`custom_fields = COALESCE(custom_fields, '{}'::jsonb) || $${i}::jsonb`); vals.push(JSON.stringify(xCustom)); i++; }
        if (has("sms_opt_out") && xNoText) { sets.push("sms_opt_out = true"); }
        if (has("owner_id") && rowOwnerId) { sets.push(`owner_id = $${i}`); vals.push(rowOwnerId); i++; }
        else if (has("owner_id") && ownerId) { sets.push(`owner_id = COALESCE(owner_id, $${i})`); vals.push(ownerId); i++; }
        if (has("updated_at")) { sets.push("updated_at = now()"); }
        const mk = rowMarketing(r) ?? (fileMarketing ? true : null); // BF_SERVER_v958_MARKETING_CONTACTS
        if (has("marketing_contact") && mk !== null) { sets.push(`marketing_contact = ($${i}::boolean AND NOT COALESCE(marketing_opt_out, false))`); vals.push(mk); i++; }
        if (smsConsentExpress) {
          if (has("sms_consent")) { sets.push(`sms_consent = $${i}`); vals.push(true); i++; }
          if (has("consent_basis")) { sets.push(`consent_basis = $${i}`); vals.push("express"); i++; }
          if (has("consent_source")) { sets.push(`consent_source = $${i}`); vals.push("CBF application terms"); i++; }
          if (has("consent_at")) { sets.push("consent_at = COALESCE(consent_at, now())"); }
          if (has("marketing_opt_out")) { sets.push(`marketing_opt_out = $${i}`); vals.push(false); i++; }
          if (has("sms_opt_out")) { sets.push(`sms_opt_out = $${i}`); vals.push(false); i++; }
        }
        if (!sets.length) { skipped++; continue; }
        vals.push(existingId);
        await client.query(`UPDATE contacts SET ${sets.join(", ")} WHERE id = $${i}`, vals);
        if (referrerId) referredIds.push(existingId);
        updated++;
      } else {
        const insCols: string[] = [];
        const ph: string[] = [];
        const vals: any[] = [];
        let i = 1;
        const add = (col: string, val: any) => {
          if (has(col)) { insCols.push(col); ph.push(`$${i}`); vals.push(val); i++; }
        };
        add("first_name", fname || "");
        add("last_name", lname || "");
        add("name", displayName || email || "");
        add("email", email || null);
        add("phone", phone);
        add("company_name", companyName);
        add("job_title", jobTitle);
        add("lead_status", leadStatus || "New");
        add("silo", silo);
        add("owner_id", rowOwnerId ?? ownerId);
        if (smsConsentExpress) {
          add("sms_consent", true);
          add("consent_basis", "express");
          add("consent_source", "CBF application terms");
          add("consent_at", new Date().toISOString());
          add("marketing_opt_out", false);
          add("sms_opt_out", false);
        }
        add("marketing_contact", rowMarketing(r) ?? fileMarketing); // BF_SERVER_v958_MARKETING_CONTACTS
        if (xMobile) add("secondary_phone", xMobile); // v971
        for (const [col, val] of Object.entries(xAddr)) if (val) add(col, val);
        if (xCompanyId) add("company_id", xCompanyId);
        if (xTags.length) add("tags", xTags);
        if (xCustom && has("custom_fields")) { insCols.push("custom_fields"); ph.push(`$${i}::jsonb`); vals.push(JSON.stringify(xCustom)); i++; }
        if (xNoText && !smsConsentExpress) add("sms_opt_out", true);
        const ins = await client.query(
          `INSERT INTO contacts (${insCols.join(", ")}) VALUES (${ph.join(", ")}) RETURNING id`,
          vals,
        );
        if (ins.rows[0]?.id) createdIds.push(String(ins.rows[0].id));
        if (referrerId && ins.rows[0]?.id) referredIds.push(String(ins.rows[0].id));
        created++;
      }
    }
    // BF_SERVER_IMPORT_REFERRAL_PARTNER_v1 - an existing referrer is never replaced; a code is minted only once.
    if (referrerId && referredIds.length) {
      await client.query(
        `UPDATE contacts SET referrer_id = COALESCE(referrer_id, $2::uuid),
                ref_code = COALESCE(ref_code, 'BF-' || upper(substr(md5(gen_random_uuid()::text), 1, 10)))
          WHERE id = ANY($1::uuid[])`,
        [referredIds, referrerId],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  // BF_SERVER_v786_WORKFLOW_GRAPH - contact.created (source import) and contact.field_changed, in the background.
  void (async () => {
    for (const cid of createdIds) await emitAutomationEvent("contact.created", { silo, contactId: cid, data: { source: "import" } });
    for (const c of changed) {
      const after = { ...c.before };
      for (const [k, v] of Object.entries(c.after)) if (v != null && v !== "") after[k] = v;
      emitFieldChanges(silo, c.id, c.before, after, Object.keys(c.after), "import");
    }
  })();
  return res.json({ ok: true, created, updated, skipped, total: rows.length, referred: referredIds.length, matched_by_name: matchedByName, matched_by_phone: matchedByPhone, owners_unmatched: [...unmatchedOwners].slice(0, 50) });
}));

// BF_SERVER_CRM_COMPANY_IMPORT_ENDPOINT — upsert companies by name within silo. Mirrors /contacts/import.
router.post("/companies/import", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const ownerId = req.user?.id ?? req.user?.userId ?? null;
  const rows: any[] = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!Array.isArray(req.body?.rows)) {
    return res.status(400).json({ error: { field: "rows", message: "rows[] is required" } });
  }
  if (rows.length > 20000) {
    return res.status(400).json({ error: { field: "rows", message: "too many rows (max 20000)" } });
  }

  const colRes = await pool.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'companies'`,
  );
  const cols = new Set<string>(colRes.rows.map((r: any) => r.column_name));
  const has = (c: string) => cols.has(c);
  const splitList = (v: any): string[] => String(v ?? "").split(/[;,|]/).map((s) => s.trim()).filter(Boolean);

  let created = 0;
  let updated = 0;
  let skipped = 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setCrmActor(client, crmActorId(req), "import"); // BF_SERVER_CRM_HISTORY_RECYCLE_v1
    for (const raw of rows) {
      const r = raw ?? {};
      const name = String(r.name ?? "").trim();
      if (!name) { skipped++; continue; }

      const industry = String(r.industry ?? "").trim() || null;
      const domain = String(r.domain ?? "").trim() || null;
      const city = String(r.city ?? "").trim() || null;
      const region = String(r.region ?? "").trim() || null;
      const financing = splitList(r.types_of_financing);
      const tags = splitList(r.tags);
      // BF_SERVER_v971_IMPORT_LIST_FIELDS - optional website, phone, mailing address, head count and research fields. BF_SERVER_COMPANY_IMPORT_EMAIL_v1 - and the company email.
      const xText: Record<string, string | null> = {};
      for (const col of ["website", "phone", "email", "address_street", "address_city", "address_state", "address_zip", "address_country", "country", "province"]) {
        xText[col] = String(r[col] ?? "").trim() || null;
      }
      const xStaff = Number.isFinite(Number(r.employee_count)) && Number(r.employee_count) > 0 ? Math.round(Number(r.employee_count)) : null;
      const xCustom = importCustom(r.custom_fields);
      // BF_SERVER_CRM_HISTORY_RECYCLE_v1 - the same company spelled differently ("Acme Inc." / "ACME") or on the same
      // website domain is one company; an exact name still wins.
      const xDomain = String(r.domain ?? r.website ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0] || null;
      const ex = await client.query(
        `SELECT id FROM companies
          WHERE silo = $1 AND (lower(name) = lower($2) OR (bf_norm_company($2) <> '' AND bf_norm_company(name) = bf_norm_company($2))
                OR ($3::text IS NOT NULL AND lower(COALESCE(domain, '')) = $3::text))
          ORDER BY (lower(name) = lower($2)) DESC LIMIT 1`,
        [silo, name, xDomain],
      );
      const existingId: string | null = ex.rows[0]?.id ?? null;

      if (existingId) {
        const sets: string[] = [];
        const vals: any[] = [];
        let i = 1;
        const overwrite = (col: string, val: any) => {
          if (has(col) && val != null && val !== "") { sets.push(`${col} = $${i}`); vals.push(val); i++; }
        };
        overwrite("industry", industry);
        overwrite("domain", domain);
        overwrite("city", city);
        overwrite("region", region);
        for (const [col, val] of Object.entries(xText)) overwrite(col, val);
        overwrite("employee_count", xStaff);
        if (has("custom_fields") && xCustom) { sets.push(`custom_fields = COALESCE(custom_fields, '{}'::jsonb) || $${i}::jsonb`); vals.push(JSON.stringify(xCustom)); i++; }
        if (has("types_of_financing") && financing.length) {
          sets.push(`types_of_financing = $${i}`);
          vals.push(financing);
          i++;
        }
        if (has("tags") && tags.length) {
          sets.push(`tags = (SELECT ARRAY(SELECT DISTINCT unnest(coalesce(companies.tags,'{}'::text[]) || $${i}::text[])))`);
          vals.push(tags);
          i++;
        }
        if (has("owner_id") && ownerId) { sets.push(`owner_id = COALESCE(owner_id, $${i})`); vals.push(ownerId); i++; }
        if (has("updated_at")) { sets.push("updated_at = now()"); }
        if (!sets.length) { skipped++; continue; }
        vals.push(existingId);
        await client.query(`UPDATE companies SET ${sets.join(", ")} WHERE id = $${i}`, vals);
        updated++;
      } else {
        const insCols: string[] = [];
        const ph: string[] = [];
        const vals: any[] = [];
        let i = 1;
        const add = (col: string, val: any) => {
          if (has(col)) { insCols.push(col); ph.push(`$${i}`); vals.push(val); i++; }
        };
        add("name", name);
        add("industry", industry);
        add("domain", domain);
        add("city", city);
        add("region", region);
        if (has("types_of_financing")) { insCols.push("types_of_financing"); ph.push(`$${i}`); vals.push(financing); i++; }
        if (has("tags")) { insCols.push("tags"); ph.push(`$${i}`); vals.push(tags); i++; }
        for (const [col, val] of Object.entries(xText)) if (val) add(col, val);
        if (xStaff) add("employee_count", xStaff);
        if (xCustom && has("custom_fields")) { insCols.push("custom_fields"); ph.push(`$${i}::jsonb`); vals.push(JSON.stringify(xCustom)); i++; }
        add("silo", silo);
        add("owner_id", ownerId);
        await client.query(`INSERT INTO companies (${insCols.join(", ")}) VALUES (${ph.join(", ")})`, vals);
        created++;
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return res.json({ created, updated, skipped });
}));


// BF_SERVER_BLOCK_v777_DEDUPE_PREVIEW — read-only. Counts duplicate contact
// groups (same normalized email, or same last-10 phone) and anonymous
// "Website Visitor" rows for the selected silo. NON-DESTRUCTIVE — the merge
// ships separately after review. Registered before /contacts/:id so the path
// isn't captured as an :id.
// BF_SERVER_v958_MARKETING_CONTACTS - how many contacts are marketing contacts. Boreal's own campaigns have no monthly
// allowance, so budget is null here (Keystone fills it in from the brokerage's plan).
router.get("/contacts/marketing-summary", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const { EMAIL_BLAST_ELIGIBLE_SQL } = await import("../services/marketingSendRunner.js");
  const c = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE COALESCE(c.marketing_contact, true))::int AS marketing,
            count(*) FILTER (WHERE COALESCE(c.marketing_opt_out, false))::int AS unsubscribed,
            count(*) FILTER (WHERE (CASE WHEN COALESCE(c.marketing_opt_out, false) OR EXISTS (SELECT 1 FROM email_suppressions x WHERE x.email = lower(btrim(coalesce(c.email, ''))) AND x.email <> '') THEN coalesce((
          SELECT CASE WHEN s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce') THEN 'bounced'
                      WHEN s.reason IN ('spamreport', 'spam_report', 'complaint') THEN 'spam'
                      WHEN s.brands IS NULL THEN 'unsubscribed_all'
                      ELSE 'unsubscribed' END
            FROM email_suppressions s
           WHERE s.email IN (lower(btrim(coalesce(c.email, ''))), lower(btrim(coalesce(c.secondary_email, '')))) AND s.email <> ''
             AND (s.brands IS NULL OR coalesce(c.silo, 'BF') = ANY (s.brands))
           ORDER BY (s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce')) DESC, (s.brands IS NOT NULL) DESC
           LIMIT 1), CASE WHEN COALESCE(c.marketing_opt_out, false) THEN 'opted_out' END) END) = 'bounced')::int AS bounced,
            count(*) FILTER (WHERE (CASE WHEN COALESCE(c.marketing_opt_out, false) OR EXISTS (SELECT 1 FROM email_suppressions x WHERE x.email = lower(btrim(coalesce(c.email, ''))) AND x.email <> '') THEN coalesce((
          SELECT CASE WHEN s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce') THEN 'bounced'
                      WHEN s.reason IN ('spamreport', 'spam_report', 'complaint') THEN 'spam'
                      WHEN s.brands IS NULL THEN 'unsubscribed_all'
                      ELSE 'unsubscribed' END
            FROM email_suppressions s
           WHERE s.email IN (lower(btrim(coalesce(c.email, ''))), lower(btrim(coalesce(c.secondary_email, '')))) AND s.email <> ''
             AND (s.brands IS NULL OR coalesce(c.silo, 'BF') = ANY (s.brands))
           ORDER BY (s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce')) DESC, (s.brands IS NOT NULL) DESC
           LIMIT 1), CASE WHEN COALESCE(c.marketing_opt_out, false) THEN 'opted_out' END) END) = 'spam')::int AS spam,
            count(*) FILTER (WHERE (CASE WHEN COALESCE(c.marketing_opt_out, false) OR EXISTS (SELECT 1 FROM email_suppressions x WHERE x.email = lower(btrim(coalesce(c.email, ''))) AND x.email <> '') THEN coalesce((
          SELECT CASE WHEN s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce') THEN 'bounced'
                      WHEN s.reason IN ('spamreport', 'spam_report', 'complaint') THEN 'spam'
                      WHEN s.brands IS NULL THEN 'unsubscribed_all'
                      ELSE 'unsubscribed' END
            FROM email_suppressions s
           WHERE s.email IN (lower(btrim(coalesce(c.email, ''))), lower(btrim(coalesce(c.secondary_email, '')))) AND s.email <> ''
             AND (s.brands IS NULL OR coalesce(c.silo, 'BF') = ANY (s.brands))
           ORDER BY (s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce')) DESC, (s.brands IS NOT NULL) DESC
           LIMIT 1), CASE WHEN COALESCE(c.marketing_opt_out, false) THEN 'opted_out' END) END) IN ('unsubscribed', 'unsubscribed_all'))::int AS unsubscribed_only,
            count(*) FILTER (WHERE (CASE WHEN COALESCE(c.marketing_opt_out, false) OR EXISTS (SELECT 1 FROM email_suppressions x WHERE x.email = lower(btrim(coalesce(c.email, ''))) AND x.email <> '') THEN coalesce((
          SELECT CASE WHEN s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce') THEN 'bounced'
                      WHEN s.reason IN ('spamreport', 'spam_report', 'complaint') THEN 'spam'
                      WHEN s.brands IS NULL THEN 'unsubscribed_all'
                      ELSE 'unsubscribed' END
            FROM email_suppressions s
           WHERE s.email IN (lower(btrim(coalesce(c.email, ''))), lower(btrim(coalesce(c.secondary_email, '')))) AND s.email <> ''
             AND (s.brands IS NULL OR coalesce(c.silo, 'BF') = ANY (s.brands))
           ORDER BY (s.reason IN ('bounce', 'dropped', 'blocked', 'hard_bounce')) DESC, (s.brands IS NOT NULL) DESC
           LIMIT 1), CASE WHEN COALESCE(c.marketing_opt_out, false) THEN 'opted_out' END) END) = 'opted_out')::int AS opted_out,
            count(*) FILTER (WHERE ${EMAIL_BLAST_ELIGIBLE_SQL})::int AS emailable,
            count(*) FILTER (WHERE COALESCE(c.marketing_contact, true) AND (c.email IS NULL OR position('@' in c.email) < 2))::int AS no_email
       FROM contacts c WHERE c.silo = $1 AND coalesce(c.status, 'active') <> 'archived' AND c.merged_into_id IS NULL`,
    [silo]);
  const row = c.rows[0] ?? {};
  res.json({ ok: true, total: Number(row.total ?? 0), marketing: Number(row.marketing ?? 0), unsubscribed: Number(row.unsubscribed ?? 0),
    blocked: { bounced: Number(row.bounced ?? 0), spam: Number(row.spam ?? 0), unsubscribed: Number(row.unsubscribed_only ?? 0), opted_out: Number(row.opted_out ?? 0) }, emailable: Number(row.emailable ?? 0), no_email: Number(row.no_email ?? 0), budget: null });
}));

router.get("/contacts/dedupe-preview", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const emailGroups = await pool.query(
    `SELECT lower(trim(email)) AS key, count(*)::int AS n,
            array_agg(id ORDER BY created_at ASC) AS ids,
            array_agg(coalesce(name,'(no name)') ORDER BY created_at ASC) AS names
       FROM contacts
      WHERE silo = $1 AND email IS NOT NULL AND trim(email) <> ''
        AND coalesce(status,'active') <> 'archived'
      GROUP BY lower(trim(email)) HAVING count(*) > 1
      ORDER BY count(*) DESC`, [silo]);
  const phoneGroups = await pool.query(
    `SELECT right(regexp_replace(phone,'[^0-9]','','g'),10) AS key, count(*)::int AS n,
            array_agg(id ORDER BY created_at ASC) AS ids,
            array_agg(coalesce(name,'(no name)') ORDER BY created_at ASC) AS names
       FROM contacts
      WHERE silo = $1 AND phone IS NOT NULL
        AND length(regexp_replace(phone,'[^0-9]','','g')) >= 10
        AND coalesce(status,'active') <> 'archived'
      GROUP BY right(regexp_replace(phone,'[^0-9]','','g'),10) HAVING count(*) > 1
      ORDER BY count(*) DESC`, [silo]);
  const wv = await pool.query(
    `SELECT count(*)::int AS n FROM contacts
      WHERE silo = $1 AND coalesce(status,'active') <> 'archived'
        AND name ILIKE 'website visitor%'`, [silo]);
  const mergedAway = (rows: any[]) => rows.reduce((a, g) => a + (Number(g.n) - 1), 0);
  res.json({
    silo,
    emailDuplicateGroups: emailGroups.rows.length,
    emailContactsMergedAway: mergedAway(emailGroups.rows),
    phoneDuplicateGroups: phoneGroups.rows.length,
    phoneContactsMergedAway: mergedAway(phoneGroups.rows),
    websiteVisitorCount: wv.rows[0]?.n ?? 0,
    sampleEmailGroups: emailGroups.rows.slice(0, 10),
    samplePhoneGroups: phoneGroups.rows.slice(0, 10),
  });
}));

// BF_SERVER_BLOCK_v779_DEDUPE_MERGE — staff-triggered contact dedupe. Defaults to
// DRY-RUN (no changes); pass ?execute=true to apply. Merges active contacts that
// share a normalized email, then (on the survivors) a last-10 phone, into the
// earliest "canonical" row; repoints EVERY public table that has a contact_id
// column (uuid or text-like) to the canonical id; then ARCHIVES the duplicates
// (status='archived' — reversible, never hard-deleted, like v688). Also archives
// anonymous "Website Visitor" rows that have no application/message/note/task/
// call attached. Idempotent: after a run each group has one active contact.
router.post("/contacts/dedupe-merge", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const execute = String(req.query.execute ?? "") === "true";
  const quoteIdent = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;

  const refCols = await pool.query<{ table_name: string; data_type: string }>(
    `SELECT table_name, data_type
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND column_name = 'contact_id'
        AND table_name <> 'contacts'
        AND data_type IN ('uuid', 'text', 'character varying', 'character')
      ORDER BY table_name`,
  );
  const refTables = refCols.rows;

  const emailQ = `SELECT lower(trim(email)) AS key,
                         array_agg(id ORDER BY created_at ASC, id ASC) AS ids,
                         array_agg(coalesce(name,'(no name)') ORDER BY created_at ASC, id ASC) AS names
                    FROM contacts
                   WHERE silo = $1 AND email IS NOT NULL AND trim(email) <> ''
                     AND coalesce(status,'active') <> 'archived'
                   GROUP BY lower(trim(email)) HAVING count(*) > 1
                   ORDER BY count(*) DESC`;
  const phoneQ = `SELECT right(regexp_replace(phone,'[^0-9]','','g'),10) AS key,
                         array_agg(id ORDER BY created_at ASC, id ASC) AS ids,
                         array_agg(coalesce(name,'(no name)') ORDER BY created_at ASC, id ASC) AS names
                    FROM contacts
                   WHERE silo = $1 AND phone IS NOT NULL
                     AND length(regexp_replace(phone,'[^0-9]','','g')) >= 10
                     AND coalesce(status,'active') <> 'archived'
                   GROUP BY right(regexp_replace(phone,'[^0-9]','','g'),10) HAVING count(*) > 1
                   ORDER BY count(*) DESC`;
  const wvWhere = `c.silo = $1 AND c.name ILIKE 'website visitor%'
          AND coalesce(c.status,'active') <> 'archived'
          AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.contact_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM application_contacts ac WHERE ac.contact_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM communications_messages m WHERE m.contact_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM crm_notes n WHERE n.contact_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.contact_id = c.id) -- BF_SERVER_v789_TASKS_UNIFIED
          AND NOT EXISTS (SELECT 1 FROM call_events e WHERE e.contact_id = c.id)`;
  const toPlan = (rows: any[]) => rows.map((r: any) => ({
    key: r.key,
    canonicalId: r.ids[0],
    dupIds: r.ids.slice(1),
    names: r.names,
  }));
  const planArchiveCount = (plan: any[]) => plan.reduce((a: number, g: any) => a + g.dupIds.length, 0);

  if (!execute) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const eg = await client.query(emailQ, [silo]);
      const emailPlan = toPlan(eg.rows);
      for (const g of emailPlan) {
        if (g.dupIds.length) {
          await client.query(`UPDATE contacts SET status='archived' WHERE id = ANY($1::uuid[])`, [g.dupIds]);
        }
      }
      const pg = await client.query(phoneQ, [silo]);
      await client.query("ROLLBACK");

      const phonePlan = toPlan(pg.rows);
      const wv = await pool.query(`SELECT count(*)::int AS n FROM contacts c WHERE ${wvWhere}`, [silo]);
      res.json({
        mode: "dry-run", silo,
        emailGroups: emailPlan.length,
        emailContactsToArchive: planArchiveCount(emailPlan),
        phoneGroups: phonePlan.length,
        phoneContactsToArchive: planArchiveCount(phonePlan),
        anonymousWebsiteVisitorsToArchive: wv.rows[0]?.n ?? 0,
        referenceTablesRepointed: refTables.map((t: { table_name: string }) => t.table_name),
        sampleEmailGroups: emailPlan.slice(0, 10),
        samplePhoneGroups: phonePlan.slice(0, 10),
        note: "DRY-RUN — nothing changed. Re-run with ?execute=true to apply.",
      });
      return;
    } catch (e: any) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {
        // Ignore rollback failures; surface the original error.
      }
      throw e;
    } finally {
      client.release();
    }
  }

  const client = await pool.connect();
  const repointed: Record<string, number> = {};
  let archived = 0;
  try {
    await client.query("BEGIN");
    await setCrmActor(client, crmActorId(req), "merge"); // BF_SERVER_CRM_HISTORY_RECYCLE_v1
    const mergeGroups = async (groups: any[]) => {
      for (const g of groups) {
        if (!g.dupIds?.length) continue;
        for (const t of refTables) {
          const tableName = quoteIdent(t.table_name);
          const sql = t.data_type === "uuid"
            ? `UPDATE public.${tableName} SET contact_id = $1 WHERE contact_id = ANY($2::uuid[])`
            : `UPDATE public.${tableName} SET contact_id = $1::text WHERE contact_id::text = ANY($2::text[])`;
          const r = await client.query(sql, [g.canonicalId, g.dupIds]);
          if (r.rowCount) repointed[t.table_name] = (repointed[t.table_name] ?? 0) + r.rowCount;
        }
        const a = await client.query(
          `UPDATE contacts SET status='archived', updated_at=now() WHERE id = ANY($1::uuid[])`,
          [g.dupIds],
        );
        archived += a.rowCount ?? 0;
      }
    };
    const eg = await client.query(emailQ, [silo]);
    await mergeGroups(toPlan(eg.rows));
    const pg = await client.query(phoneQ, [silo]); // survivors only
    await mergeGroups(toPlan(pg.rows));
    const wv = await client.query(`UPDATE contacts c SET status='archived', updated_at=now() WHERE ${wvWhere}`, [silo]);
    await client.query("COMMIT");
    res.json({
      mode: "executed",
      silo,
      contactsArchived: archived,
      anonymousWebsiteVisitorsArchived: wv.rowCount ?? 0,
      referencesRepointed: repointed,
    });
  } catch (e: any) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}));

router.get("/contacts/:id", safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return res.status(400).json({ error: "invalid_id" });
  }
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT c.*,
            coalesce(nullif(btrim(co.name), ''), nullif(btrim(c.company_name), ''),
                     (SELECT coalesce(nullif(btrim(a2.business_legal_name), ''), nullif(btrim(a2.metadata->'business'->>'companyName'), ''))
                        FROM applications a2 WHERE a2.contact_id = c.id ORDER BY (a2.submitted_at IS NOT NULL) DESC, a2.updated_at DESC NULLS LAST LIMIT 1)) AS company_name,
            (u.first_name || ' ' || u.last_name) AS owner_name,
            -- BF_SERVER_CRM_CONTACT_APPLICATION_IDS_v1: contact-detail panels key off
            -- contact.applicationIds; this aggregates every linked application id so the
            -- applicant/advisors/partners/business panels actually render.
            COALESCE((
              SELECT array_agg(DISTINCT aid)
                FROM (
                  SELECT ac.application_id::text AS aid
                    FROM application_contacts ac
                   WHERE ac.contact_id = c.id
                  UNION
                  SELECT a.id::text AS aid
                    FROM applications a
                   WHERE a.contact_id = c.id
                ) x
            ), ARRAY[]::text[]) AS "applicationIds"
     FROM contacts c
     LEFT JOIN companies co ON co.id = c.company_id
     LEFT JOIN users u ON u.id = c.owner_id
     WHERE c.id = $1 AND c.silo = $2
     LIMIT 1`,
    [id, silo],
  );
  if (!rows.length) return res.status(404).json({ error: "not_found" });
  res.json({ data: rows[0] });
}));

router.patch("/contacts/:id", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  const ALLOWED = [
    "first_name", "last_name", "name", "email", "phone", "job_title",
    "lead_status", "lifecycle_stage", "owner_id", "company_id",
    // BF_SERVER_CONTACT_PATCH_ADDRESS_v1 - "notes" is not a contacts column (every PATCH that sent it failed with a 500);
    // the address columns are, and had no way to be edited.
    "address_street", "address_city", "address_state", "address_zip", "address_country",
    "secondary_email", "secondary_phone", // BF_SERVER_CONTACT_SECONDARY_v1
    "phone_extension", // BF_SERVER_v961_PHONE_EXTENSION
    "linkedin_url", // BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1 - stored as https://www.linkedin.com/in/<name>/
  ];
  if (req.body && typeof req.body.linkedin_url === "string" && req.body.linkedin_url.trim()) {
    const li = normalizeLinkedInUrl(req.body.linkedin_url);
    if (!li) return res.status(400).json({ error: "bad_linkedin_url", message: "That is not a LinkedIn profile link (linkedin.com/in/...)." });
    req.body.linkedin_url = li;
  }
  const updates: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  for (const k of ALLOWED) {
    if (k in (req.body ?? {})) {
      updates.push(`${k} = $${i++}`);
      params.push(req.body[k] === "" ? null : req.body[k]);
    }
  }
  // BF_SERVER_v958_MARKETING_CONTACTS - the "Marketing contact" yes/no. Someone who unsubscribed cannot be put back.
  if (typeof req.body?.marketing_contact === "boolean") {
    if (req.body.marketing_contact === true && /^[0-9a-f-]{36}$/i.test(id)) {
      const o = await pool.query(`SELECT COALESCE(marketing_opt_out, false) AS out FROM contacts WHERE id = $1`, [id]);
      if (o.rows[0]?.out === true) return res.status(409).json({ error: "unsubscribed", message: "This contact unsubscribed from marketing, so they cannot be made a marketing contact." });
    }
    updates.push(`marketing_contact = $${i++}`);
    params.push(req.body.marketing_contact);
  }
  // BF_SERVER_v870_CRM_DATA_MODEL - custom field values: { custom_fields: { name: value | null } }.
  if (req.body?.custom_fields !== undefined) {
    const w = await writeRecordValues(pool as any, "contact", id, req.body.custom_fields);
    if (!w.ok) return res.status(w.status).json({ error: "invalid_custom_fields", message: w.errors.map((e) => e.error).join(" "), errors: w.errors });
    if (!updates.length) {
      const { rows } = await pool.query(`SELECT * FROM contacts WHERE id = $1`, [id]);
      return res.json({ data: rows[0] ?? null });
    }
  }
  if (!updates.length) return res.json({ data: null });
  // BF_SERVER_v786_WORKFLOW_GRAPH - read the old values so contact.field_changed carries from/to.
  const before = /^[0-9a-f-]{36}$/i.test(id) ? (await pool.query(`SELECT * FROM contacts WHERE id = $1`, [id])).rows[0] ?? null : null;
  params.push(id);
  params.push(...crmActorParams(req)); // BF_SERVER_CRM_HISTORY_RECYCLE_v1 - field history says who
  const { rows } = await pool.query(
    `UPDATE contacts SET ${updates.join(", ")}, updated_at = NOW()
       FROM ${crmActorSource(i + 1)}
     WHERE id = $${i} RETURNING contacts.*`,
    params,
  );
  // BF_SERVER_v907_EMAIL_DOMAIN_COMPANY - a new work email on a contact with no company attaches it to that company.
  if (rows[0] && "email" in (req.body ?? {}) && !rows[0].company_id) {
    const link = await linkContactToCompanyQuietly(pool as any, id);
    if (link) rows[0].company_id = link.company_id;
  }
  void pushContactToOutlook(pool, id); // BF_SERVER_BLOCK_v_CONTACTS_OUTLOOK_SYNC_v1
  if (before && rows[0]) emitFieldChanges(String(rows[0].silo ?? "BF"), id, before, rows[0], ALLOWED);
  res.json({ data: rows[0] ?? null });
}));

router.get("/companies", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const q = String(req.query.q ?? "").trim();
  const sort = String(req.query.sort ?? "created_at:desc");
  const [sortColRaw, sortDirRaw] = sort.split(":");
  const sortColAllowed = ["name", "industry", "owner_name", "created_at"];
  const sortCol = sortColAllowed.includes(sortColRaw) ? sortColRaw : "created_at";
  const sortDir = sortDirRaw === "asc" ? "ASC" : "DESC";
  // BF_SERVER_v870_CRM_DATA_MODEL - custom field sort and filters.
  const companyDefs = await listDefinitions(pool as any, "company", silo);
  const cfSort = customFieldSortExpr(companyDefs, sortColRaw ?? "", "co");

  const params: unknown[] = [silo];
  // BF_SERVER_COMPANY_ARCHIVE_v1 - archived companies (kept for the 7-year file rule) are not listed.
  let where = "co.silo = $1 AND coalesce(co.status, '') <> 'archived'";
  // BF_SERVER_v870_CRM_DATA_MODEL - only the companies this user may see.
  where += ` AND ${ownerFilterSql(await scopeForRequest(req, pool as any), "company", "co", params)}`;
  for (const cond of customFieldFilters(companyDefs, req.query ?? {}, "co", params)) where += ` AND ${cond}`;
  if (q) {
    params.push(`%${q}%`);
    where +=
      ` AND (co.name ILIKE $${params.length}` +
      ` OR co.domain ILIKE $${params.length}` +
      ` OR co.industry ILIKE $${params.length}` +
      ` OR array_to_string(coalesce(co.tags, '{}'::text[]), ' ') ILIKE $${params.length}` +
      ` OR array_to_string(coalesce(co.types_of_financing, '{}'::text[]), ' ') ILIKE $${params.length}` +
      ` OR coalesce(co.city, '') ILIKE $${params.length}` +
      // BF_SERVER_CRM_SEARCH_NOT_OWNER_v1 - same fix as contacts: do not match the
      // owner's name in free-text search; that is what the owner_id filter is for.
      ` OR coalesce(co.region, '') ILIKE $${params.length})`;
  }
  const coLinksSql = linksFilterSql("company", req.query.links, "co"); // BF_SERVER_LINKS_FILTER_v1
  if (coLinksSql) where += ` AND (${coLinksSql})`;
  // BF_SERVER_CRM_COMPANY_OWNER_FILTER — owner dropdown parity with contacts.
  const ownerId = String(req.query.owner_id ?? "").trim();
  if (ownerId) {
    params.push(ownerId);
    where += ` AND co.owner_id = $${params.length}`;
  }
  // BF_SERVER_CRM_COMPANY_TAG_FILTER — single-tag filter parity with contacts.
  // BF_SERVER_v856_CRM_UNIFY - same tag filter as contacts: ?tags=a,b (any of), __none__ = no staff tags.
  const coTagSel = parseTagFilter(req.query ?? {});
  if (coTagSel.tags.length || coTagSel.untagged) {
    const ors: string[] = [];
    if (coTagSel.tags.length) {
      params.push(coTagSel.tags);
      ors.push(`EXISTS (SELECT 1 FROM unnest(coalesce(co.tags, '{}'::text[])) t WHERE bf_norm_tag(t) = ANY($${params.length}::text[]))`);
    }
    if (coTagSel.untagged) {
      params.push([...SYSTEM_TAGS]);
      ors.push(untaggedSql("co.tags", params.length));
    }
    where += ` AND (${ors.join(" OR ")})`;
  }
  // BF_SERVER_CRM_LIST_TOTALS_v1 - companies had NO paging at all: a hardcoded
  // LIMIT 500 and no page/pageSize/total. Contacts has always paged; this brings
  // companies to parity so the portal can render the same pager on both.
  const countRes = await pool.query(
    `SELECT count(*)::int AS total
       FROM companies co
       LEFT JOIN users u ON u.id = co.owner_id
      WHERE ${where}`,
    params,
  );
  const total = Number(countRes.rows[0]?.total ?? 0);

  const page = Math.max(Number(req.query.page) || 1, 1);
  const pageSize = Math.min(Number(req.query.pageSize) || 200, 500);
  const offset = (page - 1) * pageSize;
  const pagedParams = [...params, pageSize, offset];

  const { rows } = await pool.query(
    `SELECT co.*, (u.first_name || ' ' || u.last_name) AS owner_name
     FROM companies co
     LEFT JOIN users u ON u.id = co.owner_id
     WHERE ${where}
     ORDER BY ${cfSort ? `${cfSort} ${sortDir} NULLS LAST` : sortCol === "owner_name" ? `owner_name ${sortDir}` : `co.${sortCol} ${sortDir}`}, co.id DESC
     LIMIT $${pagedParams.length - 1} OFFSET $${pagedParams.length}`,
    pagedParams,
  );
  respondOk(res, rows, { page, pageSize, total }); // BF_SERVER_CRM_LIST_TOTALS_v1
}));

// BF_SERVER_CRM_COMPANY_AI_SUMMARY_v1 - AI summary of a company's recent activity
// (company + its contacts' notes/messages).
router.get("/companies/:id/ai-summary", safeHandler(async (req: any, res: any) => {
  // BF_SERVER_BLOCK_v534 - every channel, applications, visits and company website.
  const { companyBrief } = await import("../services/crm/contactBrief.js");
  const summary = await companyBrief(String(req.params.id), resolveSiloFromRequest(req));
  return respondOk(res, { summary });
}));
router.get("/companies/:id", safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return res.status(400).json({ error: "invalid_id" });
  }
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT co.*, (u.first_name || ' ' || u.last_name) AS owner_name
     FROM companies co
     LEFT JOIN users u ON u.id = co.owner_id
     WHERE co.id = $1 AND co.silo = $2
     LIMIT 1`,
    [id, silo],
  );
  if (!rows.length) return res.status(404).json({ error: "not_found" });
  res.json({ data: rows[0] });
}));

router.post("/companies", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const silo = String(getSilo(res) ?? req.user?.silo ?? "BF").toUpperCase();
  const b = req.body ?? {};
  const name = String(b.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "name required" });
  // BF_SERVER_v870_CRM_DATA_MODEL - custom field values on create (required fields enforced when the form sends any).
  const cf = await checkNewRecordValues(pool as any, "company", silo, b.custom_fields ?? {}, { requireAll: b.custom_fields !== undefined });
  if (cf.errors.length) return res.status(400).json({ error: "invalid_custom_fields", message: cf.errors.map((e) => e.error).join(" "), errors: cf.errors });
  const { rows } = await pool.query(
    `INSERT INTO companies
       (name, industry, domain, city, region, types_of_financing,
        owner_id, silo, custom_fields)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
     RETURNING *`,
    [
      name,
      b.industry ?? null,
      b.domain ?? null,
      b.city ?? null,
      b.region ?? null,
      Array.isArray(b.types_of_financing) ? b.types_of_financing : [],
      req.user?.id ?? req.user?.userId ?? null,
      silo,
      JSON.stringify(cf.value),
    ],
  );
  res.status(201).json({ data: rows[0] });
}));

router.patch("/companies/:id", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  const ALLOWED = ["name", "industry", "domain", "city", "region", "types_of_financing", "owner_id"];
  const updates: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  for (const k of ALLOWED) {
    if (k in (req.body ?? {})) {
      updates.push(`${k} = $${i++}`);
      params.push(req.body[k]);
    }
  }
  // BF_SERVER_v870_CRM_DATA_MODEL - custom field values.
  if (req.body?.custom_fields !== undefined) {
    const w = await writeRecordValues(pool as any, "company", id, req.body.custom_fields);
    if (!w.ok) return res.status(w.status).json({ error: "invalid_custom_fields", message: w.errors.map((e) => e.error).join(" "), errors: w.errors });
    if (!updates.length) {
      const { rows } = await pool.query(`SELECT * FROM companies WHERE id = $1`, [id]);
      return res.json({ data: rows[0] ?? null });
    }
  }
  if (!updates.length) return res.json({ data: null });
  params.push(id);
  params.push(...crmActorParams(req)); // BF_SERVER_CRM_HISTORY_RECYCLE_v1
  const { rows } = await pool.query(
    `UPDATE companies SET ${updates.join(", ")}, updated_at = NOW()
       FROM ${crmActorSource(i + 1)}
     WHERE id = $${i} RETURNING companies.*`,
    params,
  );
  res.json({ data: rows[0] ?? null });
}));

router.delete("/contacts/:id", requireAdmin, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "invalid_id" });
  const silo = String(getSilo(res) ?? req.user?.silo ?? "BF").toUpperCase();
  if (await refuseIfLocked(req, res, "contact", id)) return; // BF_SERVER_v855_RETENTION
  const { rowCount } = await pool.query(
    `DELETE FROM contacts USING ${crmActorSource(3)} WHERE id = $1 AND silo = $2`, [id, silo, ...crmActorParams(req)], // BF_SERVER_CRM_HISTORY_RECYCLE_v1 - goes to the recycle bin
  );
  if (!rowCount) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true });
}));

router.delete("/companies/:id", requireAdmin, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "invalid_id" });
  const silo = String(getSilo(res) ?? req.user?.silo ?? "BF").toUpperCase();
  if (await refuseIfLocked(req, res, "company", id)) return; // BF_SERVER_v855_RETENTION
  const { rowCount } = await pool.query(
    `DELETE FROM companies USING ${crmActorSource(3)} WHERE id = $1 AND silo = $2`, [id, silo, ...crmActorParams(req)], // BF_SERVER_CRM_HISTORY_RECYCLE_v1
  );
  if (!rowCount) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true });
}));

// BF_SERVER_BLOCK_v326_TIMELINE_CALLS_v1
// Portal dialer POSTs every completed call to
// /api/crm/timeline/calls with the shape
// { contactId, number, durationSeconds, outcome, failureReason }.
// Pre-fix that endpoint returned 404 because the only POST route
// for calls is mounted under /contacts/:id/calls (handled by
// callsActivityRoutes from ./crm/calls.js). The dialer code does
// not know the contact id at the path-segment level -- it knows
// the contactId only in the body. So the POST flow needs a
// body-keyed endpoint, not a path-keyed one.
//
// This route persists to the SAME crm_call_log table that the
// /contacts/:id/calls handler writes to, so the timeline UNION in
// ./crm/timeline.ts continues to surface these rows. Direction
// defaults to 'outbound' (the only thing the portal dialer fires
// today; inbound logging will route through the Twilio webhook
// handler, not this endpoint). Notes column packs outcome +
// failureReason as a tagged string for now -- a later block adds
// dedicated outcome/failure columns once the dialer's call state
// machine is consolidated (v200 dialer consolidation).
router.post("/timeline/calls", requireCrmWrite, safeHandler(async (req: any, res: any) => {
  // BF_SERVER_BLOCK_47_v1 -- FK-safe insert. The portal dialer
  // sometimes hands us a contact_id / company_id / user_id that
  // doesn't exist in the DB (web dialer fires before the contact
  // is fully created; or a phone-only call has no contact). The
  // INSERT then fails with a 23503 FK violation -> safeHandler
  // returns 409 "constraint_violation". Validate first; null any
  // ref that doesn't resolve so the call still records.
  const rawUserId = req.user?.id ?? req.user?.userId ?? null;
  const silo = resolveSiloFromRequest(req);
  const b = req.body ?? {};
  const rawContactId: string | null = b.contactId ?? b.contact_id ?? null;
  const rawCompanyId: string | null = b.companyId ?? b.company_id ?? null;
  const toNumber: string | null = b.number ?? b.to ?? b.to_number ?? null;
  const durationSec: number | null =
    typeof b.durationSeconds === "number" ? b.durationSeconds
      : typeof b.duration_sec === "number" ? b.duration_sec
        : null;
  if (!rawContactId && !toNumber) {
    return res.status(400).json({ error: { message: "contactId or number required", code: "validation_error" } });
  }

  // Helper -- resolve a UUID against a table; return the id if it
  // exists, else null. Cheap (PK lookup) and safe.
  async function resolve(id: string | null, table: "contacts" | "companies" | "users"): Promise<string | null> {
    if (!id || typeof id !== "string") return null;
    // basic UUID shape gate so we never blow up the query
    if (!/^[0-9a-f-]{32,40}$/i.test(id)) return null;
    try {
      const r = await pool.query(`SELECT id FROM ${table} WHERE id = $1 LIMIT 1`, [id]);
      return r.rowCount && r.rowCount > 0 ? id : null;
    } catch {
      return null;
    }
  }

  const [contactId, companyId, userId] = await Promise.all([
    resolve(rawContactId, "contacts"),
    resolve(rawCompanyId, "companies"),
    resolve(rawUserId, "users"),
  ]);

  // BF_SERVER_BLOCK_v335_CALL_CONTACT_BY_PHONE_v1 — dialer calls often arrive with no
  // contactId, so they never attach to a contact on the timeline. When contactId is
  // null, resolve the OTHER party's phone (to_number for outbound, from_number for
  // inbound) to a contact in this silo by last-10 digits and stamp it.
  let resolvedContactId: string | null = contactId;
  if (!resolvedContactId) {
    const dir = String(b.direction ?? "outbound");
    const fromNumber = b.fromNumber ?? b.from_number ?? null;
    const otherParty = dir === "inbound" ? fromNumber : toNumber;
    const d = String(otherParty ?? "").replace(/[^0-9]/g, "").slice(-10);
    if (d) {
      try {
        const m = await pool.query(
          `SELECT id FROM contacts
             WHERE silo = $1
               AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = $2
             ORDER BY created_at ASC LIMIT 1`,
          [silo, d],
        );
        if (m.rows[0]?.id) resolvedContactId = m.rows[0].id as string;
      } catch { /* best-effort; never block call logging */ }
    }
  }

  const outcomePart = b.outcome ? `outcome:${b.outcome}` : null;
  const failurePart = b.failureReason ? `failure:${b.failureReason}` : null;
  const notes = [outcomePart, failurePart].filter(Boolean).join(" ") || null;
  const { rows } = await pool.query(
    `INSERT INTO crm_call_log
       (direction, from_number, to_number, twilio_call_sid, duration_sec,
        recording_url, notes, owner_id, contact_id, company_id, silo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [
      String(b.direction ?? "outbound"),
      b.fromNumber ?? b.from_number ?? null,
      toNumber,
      b.callSid ?? b.twilio_call_sid ?? null,
      durationSec,
      b.recordingUrl ?? b.recording_url ?? null,

      notes,
      userId,
      resolvedContactId,
      companyId,
      silo,
    ],
  );
  void bumpBiOutreachToContacted(resolvedContactId); // BF_SERVER_BLOCK_v344_BI_OUTREACH_AUTOADVANCE_v1
  res.status(201).json({
    ok: true,
    data: rows[0],
    // Echo back any IDs that didn't resolve so the dialer can
    // re-link a created contact later (or just log it).
    nulled: {
      contact_id: rawContactId && !contactId ? rawContactId : null,
      company_id: rawCompanyId && !companyId ? rawCompanyId : null,
      owner_id: rawUserId && !userId ? rawUserId : null,
    },
  });
}));

// #48 — contact email feed: subject/body for inline expand + read-receipt.
router.get("/contacts/:id/emails", safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return res.status(400).json({ error: "invalid_id" });
  }
  const { rows } = await pool.query(
    // BF_SERVER_BLOCK_v770_EMAIL_OPEN_DETAIL: open_count + each open's time.
    `SELECT e.id, e.subject, e.body_html, e.from_address, e.to_addresses,
            e.opened_at, e.created_at,
            COALESCE(oc.n, 0) AS open_count,
            COALESCE(oc.opens, '[]'::json) AS opens
       FROM crm_email_log e
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS n,
                json_agg(json_build_object('opened_at', ev.opened_at)
                         ORDER BY ev.opened_at) AS opens
           FROM email_open_events ev
          WHERE ev.email_log_id = e.id
       ) oc ON true
      -- BF_SERVER_TIMELINE_ORPHANS_v383 - also emails logged with no contact whose
      -- from/to/cc address matches this contact's email or secondary email, same silo.
      WHERE e.contact_id = $1
         OR (e.contact_id IS NULL AND EXISTS (
              SELECT 1 FROM contacts c
                CROSS JOIN LATERAL (VALUES (c.email), (c.secondary_email)) AS ce(v)
               WHERE c.id::text = $1::text
                 AND e.silo = c.silo
                 AND NULLIF(lower(trim(ce.v)), '') IS NOT NULL
                 AND lower(trim(ce.v)) IN (
                       SELECT lower(trim(coalesce(substring(u.a from '<([^>]+)>'), u.a)))
                         FROM unnest(array_prepend(e.from_address, e.to_addresses || e.cc_addresses)) AS u(a))))
      ORDER BY e.created_at DESC
      LIMIT 200`,
    [id]
  );
  return res.json({ items: rows });
}));

// BF_SERVER_CALL_AI_SUMMARY_v1 - AI post-call summary from the transcript, saved to the timeline.
router.post("/calls/:conferenceId/ai-summary", safeHandler(async (req: any, res: any) => {
  const id = req.params.conferenceId;
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT t.full_text AS transcript, cf.contact_id::text AS contact_id
       FROM conferences cf LEFT JOIN call_transcripts t ON t.conference_id = cf.id
      WHERE cf.id = $1::uuid`, [id]);
  const transcript = rows[0]?.transcript;
  const contactId = rows[0]?.contact_id ?? null;
  if (!transcript || !String(transcript).trim()) {
    return respondOk(res, { summary: "No transcript is available for this call yet." });
  }
  const summary = await askAI([
    { role: "system", content: "You are a post-call assistant for a commercial-lending brokerage. Summarize this call transcript for the broker in 3-5 short bullet points, then a 'Follow-ups:' line listing concrete next actions and any commitments made. Be factual and concise; never invent details and never promise funding." },
    { role: "user", content: `Call transcript:
${String(transcript).slice(0, 6000)}` },
  ]);
  if (contactId) {
    await pool.query(
      `INSERT INTO crm_notes (body, contact_id, silo) VALUES ($1, $2::uuid, $3)`,
      [`AI call summary
${summary}`, contactId, silo]).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "routes/crm.ts:1365");});
  }
  return respondOk(res, { summary, savedToTimeline: !!contactId });
}));

// #49 — contact call feed: recording + transcript joined by conference.
router.get("/contacts/:id/calls", safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return res.status(400).json({ error: "invalid_id" });
  }
  const { rows } = await pool.query(
    `SELECT cf.id AS conference_id,
            cf.direction,
            cf.started_at,
            cf.ended_at,
            cf.created_at,
            r.url           AS recording_url,
            r.duration_sec  AS recording_duration_sec,
            r.status        AS recording_status,
            t.full_text     AS transcript_text,
            t.segments_json AS transcript_segments,
            t.voice_intelligence_summary AS transcript_summary
       FROM conferences cf
       LEFT JOIN call_recordings  r ON r.conference_id = cf.id
       LEFT JOIN call_transcripts t ON t.conference_id = cf.id
      -- BF_SERVER_BLOCK_v770_CALLS_ORPHAN_RECOVERY: a call orphaned at dial
      -- time (conferences.contact_id NULL) still surfaces when a participant
      -- phone matches this contact's phone on the last 10 digits.
      WHERE cf.contact_id = $1
         -- BF_SERVER_v786_ROOM_RECORDINGS - conference room recordings linked to this contact.
         OR cf.id IN (SELECT r2.conference_id FROM call_recording_contacts rc JOIN call_recordings r2 ON r2.id = rc.recording_id WHERE rc.contact_id::text = $1)
         OR cf.id IN (
              SELECT cp.conference_id
                FROM conference_participants cp
                JOIN contacts c ON c.id::text = $1
               WHERE c.phone IS NOT NULL
                 AND cp.phone_number IS NOT NULL
                 AND length(regexp_replace(cp.phone_number, '[^0-9]', '', 'g')) >= 10
                 AND right(regexp_replace(cp.phone_number, '[^0-9]', '', 'g'), 10)
                   = right(regexp_replace(c.phone, '[^0-9]', '', 'g'), 10)
            )
      ORDER BY cf.created_at DESC
      LIMIT 200`,
    [id]
  );
  return res.json({ items: rows });
}));

// BF_SERVER_CONTACT_MERGE_v1 - serves GET /contacts/:id/duplicate-candidates and
// POST /contacts/merge. Safe to mount here: GET "/contacts/:id" cannot match the deeper
// candidates path, and there is no POST "/contacts/:id" to swallow "merge".
router.use("/contacts", contactMergeRoutes);

router.use("/contacts/:id/notes", notesRoutes);
router.use("/contacts/:id/emails", emailsRoutes);
router.use("/contacts/:id/meetings", meetingsRoutes);
router.use("/bi-meetings", biMeetingsRouter); // BF_SERVER_BI_MEETING_INVITES_v1
router.use("/contacts/:id/calls", callsActivityRoutes);
// BF_SERVER_READINESS_SCORE_v1
// Latest credit-readiness submission for a contact, for the right rail of the CRM record.
// BF only: readiness is a Boreal Financial funnel and does not exist for BI.
router.get(
  "/contacts/:id/credit-readiness",
  safeHandler(async (req: any, res: any) => {
    const contactId = String(req.params.id ?? "").trim();
    if (!contactId) return res.json({ ok: true, data: null });

    const { rows } = await pool.query(
      `SELECT rs.id, rs.readiness_score, rs.readiness_tier, rs.readiness_over_ask,
              rs.company_name, rs.full_name,
              rs.industry, rs.business_location, rs.funding_type, rs.requested_amount,
              rs.purpose_of_funds, rs.sales_history_years, rs.annual_revenue_range,
              rs.avg_monthly_revenue_range, rs.accounts_receivable_range,
              rs.fixed_assets_value_range, rs.created_at
         FROM readiness_sessions rs
         JOIN contacts c ON c.id = $1::uuid
        WHERE rs.crm_lead_id = c.id
           -- crm_lead_id is set on every live row, but fall back to the identity fields
           -- so a contact created some other way still matches its own submission.
           OR (rs.email IS NOT NULL AND c.email IS NOT NULL
               AND lower(rs.email) = lower(c.email))
        ORDER BY rs.created_at DESC
        LIMIT 1`,
      [contactId],
    );

    return res.json({ ok: true, data: rows[0] ?? null });
  }),
);

router.use("/contacts/:id/timeline", timelineRoutes);

// BF_SERVER_NOTIFY_CONTACT_v626 - staff Notify button: app first, SMS fallback, logged on the timeline.
router.post(
  "/contacts/:id/notify",
  safeHandler(async (req: any, res: any) => {
    const { cleanNotice, notifyContact } = await import("../services/notifications/notifyContact.js");
    const notice = cleanNotice(req.body?.title, req.body?.body);
    if (!notice) return res.status(400).json({ ok: false, error: "message_required" });
    const actor = String(req.user?.id ?? req.user?.userId ?? "");
    const actorUserId = /^[0-9a-f-]{36}$/i.test(actor) ? actor : null;
    const staffName = [req.user?.first_name, req.user?.last_name].filter(Boolean).join(" ") || null;
    const result = await notifyContact({ contactId: String(req.params.id), ...notice, actorUserId, staffName });
    if (!result.ok && result.error === "contact_not_found") return res.status(404).json(result);
    return res.status(result.ok ? 200 : 502).json(result);
  }),
);

router.use("/companies/:id/notes", notesRoutes);
router.use("/companies/:id/emails", emailsRoutes);
router.use("/companies/:id/meetings", meetingsRoutes);
router.use("/companies/:id/calls", callsActivityRoutes);
router.use("/companies/:id/timeline", timelineRoutes);

router.use("/shared-mailboxes", sharedMailboxesRoutes);
router.use("/inbox", inboxRoutes);
router.use("/voicemails", voicemailsRoutes); // BF_SERVER_BLOCK_v830_VOICEMAILS_LIST

router.get("/timeline", safeHandler(handleListCrmTimeline));
router.get("/web-leads", SupportController.fetchWebLeads);

const ids = (v: any) => Array.isArray(v) ? v.map(String).filter(Boolean) : [];
// BF_SERVER_v870_CRM_DATA_MODEL - bulk actions only touch records the user may see; the rest of the selection is ignored.
async function visibleSelection(req: any, kind: "contact" | "company"): Promise<string[]> {
  const selected = ids(req.body?.ids);
  const scope = await scopeForRequest(req, pool as any);
  if (scope.mode === "all") return selected;
  const ok = await visibleIds(pool as any, scope, kind, selected);
  return selected.filter((id) => ok.has(id));
}

type SkippedDelete = { id: string; name: string; reason: string };
/** BF_SERVER_v907_PARTIAL_BULK_DELETE - which of the selected records can go, and why the others cannot. */
async function planBulkDelete(req: any, type: "contact" | "company", ids: string[],
  protectedReasons: (ids: string[]) => Promise<Map<string, string>>): Promise<{ deletable: string[]; skipped: SkippedDelete[]; locked: string[] }> {
  const skipped: SkippedDelete[] = [];
  const nameOf = new Map<string, string>();
  const lockedRows = ids.length ? await lockedAmong(type, ids) : [];
  const locked = lockedRows.map((l) => l.id);
  for (const l of lockedRows) {
    skipped.push({ id: l.id, name: nameOf.get(l.id) ?? l.id, reason: (l as any).reason === "hold" ? "on a legal hold" : "kept on record (retention)" });
  }
  const rest = ids.filter((id) => !locked.includes(id));
  const fk = rest.length ? await protectedReasons(rest) : new Map<string, string>();
  for (const [id, reason] of fk) skipped.push({ id, name: nameOf.get(id) ?? id, reason });
  const deletable = rest.filter((id) => !fk.has(id));
  if (skipped.length) {
    // The names, so the portal can say which records were left and why.
    const table = type === "contact" ? "contacts" : "companies";
    const label = type === "contact" ? "COALESCE(NULLIF(name, ''), email, id::text)" : "COALESCE(NULLIF(name, ''), id::text)";
    const n = await pool.query(`SELECT id::text AS id, ${label} AS name FROM ${table} WHERE id = ANY($1::uuid[])`, [skipped.map((x) => x.id)]);
    for (const r of n.rows as any[]) nameOf.set(String(r.id), String(r.name));
    for (const x of skipped) x.name = nameOf.get(x.id) ?? x.name;
  }
  // A partial delete still records every refused locked record (the all-refused case is audited by refuseIfAnyLocked).
  if (deletable.length) for (const l of lockedRows) await auditRefusal(req, type, l.id, l);
  return { deletable, skipped, locked };
}

// BF_SERVER_v907_PARTIAL_BULK_DELETE - a mass delete removes the records that can be deleted and reports the rest with
// the reason (kept on record, linked to an application, has contacts), instead of refusing the whole selection with
// "fk_protected". When nothing at all can be deleted the old answers stand: 423 (retention) or 409 (fk_protected).
router.post('/contacts/bulk-delete', requireCrmWrite, safeHandler(async (req: any, res: any) => {
  const selected = await visibleSelection(req, "contact"); const silo = getSilo(res);
  if (!selected.length) return res.json({ deleted: 0, protectedIds: [], skipped: [] });
  // BF_SERVER_v855_RETENTION - check only records in this silo, before the general FK protection.
  const candidates = await pool.query(`SELECT id FROM contacts WHERE id = ANY($1::uuid[]) AND silo = $2`, [selected, silo]);
  const plan = await planBulkDelete(req, 'contact', candidates.rows.map((r: any) => String(r.id)), async (ids) => {
    // v692: protect contacts attached to an application (direct FK or join table).
    const r = await pool.query(
      `SELECT c.id::text AS id FROM contacts c
        WHERE c.id = ANY($1::uuid[]) AND c.silo = $2
          AND (EXISTS (SELECT 1 FROM applications a WHERE a.contact_id = c.id)
               OR EXISTS (SELECT 1 FROM application_contacts ac WHERE ac.contact_id = c.id))`,
      [ids, silo]
    );
    return new Map(r.rows.map((x: any) => [String(x.id), "linked to an application"]));
  });
  if (!plan.deletable.length) {
    if (plan.locked.length && await refuseIfAnyLocked(req, res, 'contact', plan.locked)) return;
    return res.status(409).json({ error: 'fk_protected', protectedIds: plan.skipped.map((x) => x.id), skipped: plan.skipped });
  }
  const out = await pool.query(`DELETE FROM contacts USING ${crmActorSource(3)} WHERE id = ANY($1::uuid[]) AND silo = $2`, [plan.deletable, silo, ...crmActorParams(req)]); // BF_SERVER_CRM_HISTORY_RECYCLE_v1
  res.json({ deleted: out.rowCount ?? 0, protectedIds: plan.skipped.map((x) => x.id), skipped: plan.skipped });
}));

router.post('/contacts/bulk-tag', safeHandler(async (req: any, res: any) => {
  const selected = await visibleSelection(req, "contact"); const tags = ids(req.body?.tags); const op = String(req.body?.op ?? 'add'); const silo = getSilo(res);
  let sql = `UPDATE contacts SET tags = $2::text[] WHERE id = ANY($1::uuid[]) AND silo = $3`;
  const params:any[] = [selected, tags, silo];
  if (op === 'add') { sql = `UPDATE contacts SET tags = (SELECT ARRAY(SELECT DISTINCT unnest(coalesce(contacts.tags,'{}'::text[]) || $2::text[]))) WHERE id = ANY($1::uuid[]) AND silo = $3`; }
  if (op === 'remove') { sql = `UPDATE contacts SET tags = ARRAY(SELECT t FROM unnest(coalesce(tags,'{}'::text[])) t WHERE NOT (t = ANY($2::text[]))) WHERE id = ANY($1::uuid[]) AND silo = $3`; }
  const out = await pool.query(sql, params); res.json({ updated: out.rowCount ?? 0 });
}));

router.post('/contacts/bulk-assign', safeHandler(async (req: any, res: any) => {
  const selected = await visibleSelection(req, "contact"); const ownerUserId = String(req.body?.ownerUserId ?? ''); const silo = getSilo(res);
  const u = await pool.query(`SELECT id FROM users WHERE id::text = ($1)::text LIMIT 1`, [ownerUserId]); if (!u.rows[0]) return res.status(400).json({ error: 'invalid_owner' });
  const out = await pool.query(`UPDATE contacts SET owner_id = $2 WHERE id = ANY($1::uuid[]) AND silo = $3`, [selected, ownerUserId, silo]); res.json({ updated: out.rowCount ?? 0 });
}));

// BF_SERVER_v958_MARKETING_CONTACTS - mark many contacts as marketing / not marketing at once: the selected ids, or
// every contact (that this user may see) with any of the given tags. Contacts who unsubscribed are never marked yes.
router.post('/contacts/bulk-marketing', requireCrmWrite, safeHandler(async (req: any, res: any) => {
  if (typeof req.body?.marketing !== 'boolean') return res.status(400).json({ error: 'marketing_required', message: 'Say whether these are marketing contacts (marketing: true or false).' });
  const silo = resolveSiloFromRequest(req);
  const marketing: boolean = req.body.marketing;
  const tags = ids(req.body?.tags).map((t) => String(t).trim()).filter(Boolean);
  if (tags.length) {
    const values: unknown[] = [silo, marketing, tags];
    const scopeSql = ownerFilterSql(await scopeForRequest(req, pool as any), "contact", "c", values);
    const out = await pool.query(
      `UPDATE contacts c SET marketing_contact = $2, updated_at = now()
        WHERE c.silo = $1 AND COALESCE(c.marketing_contact, true) <> $2
          AND ($2 = false OR COALESCE(c.marketing_opt_out, false) = false)
          AND EXISTS (SELECT 1 FROM unnest(coalesce(c.tags, '{}'::text[])) t WHERE bf_norm_tag(t) = ANY(SELECT bf_norm_tag(x) FROM unnest($3::text[]) x))
          AND ${scopeSql}`,
      values);
    return res.json({ updated: out.rowCount ?? 0 });
  }
  const selected = await visibleSelection(req, "contact");
  if (!selected.length) return res.json({ updated: 0 });
  const out = await pool.query(
    `UPDATE contacts SET marketing_contact = $2, updated_at = now()
      WHERE id = ANY($1::uuid[]) AND silo = $3 AND ($2 = false OR COALESCE(marketing_opt_out, false) = false)`,
    [selected, marketing, silo]);
  res.json({ updated: out.rowCount ?? 0, skipped_unsubscribed: marketing ? selected.length - (out.rowCount ?? 0) : 0 });
}));

router.post('/companies/bulk-delete', safeHandler(async (req: any, res: any) => {
  const selected = await visibleSelection(req, "company"); const silo = getSilo(res); // BF_SERVER_v907_PARTIAL_BULK_DELETE
  if (!selected.length) return res.json({ deleted: 0, protectedIds: [], skipped: [] });
  const candidates = await pool.query(`SELECT id FROM companies WHERE id = ANY($1::uuid[]) AND silo = $2`, [selected, silo]);
  const plan = await planBulkDelete(req, 'company', candidates.rows.map((r: any) => String(r.id)), async (ids) => {
    const r = await pool.query(
      `SELECT co.id::text AS id,
              EXISTS (SELECT 1 FROM applications a WHERE a.company_id = co.id) AS has_applications,
              EXISTS (SELECT 1 FROM contacts c WHERE c.company_id = co.id) AS has_contacts
         FROM companies co WHERE co.id = ANY($1::uuid[]) AND co.silo = $2`,
      [ids, silo]
    );
    const out = new Map<string, string>();
    for (const x of r.rows as any[]) {
      if (x.has_applications) out.set(String(x.id), "has applications");
      else if (x.has_contacts) out.set(String(x.id), "has contacts (delete or move them first)");
    }
    return out;
  });
  if (!plan.deletable.length) {
    if (plan.locked.length && await refuseIfAnyLocked(req, res, 'company', plan.locked)) return; // BF_SERVER_v855_RETENTION
    return res.status(409).json({ error: 'fk_protected', protectedIds: plan.skipped.map((x) => x.id), skipped: plan.skipped });
  }
  const out = await pool.query(`DELETE FROM companies USING ${crmActorSource(3)} WHERE id = ANY($1::uuid[]) AND silo = $2`, [plan.deletable, silo, ...crmActorParams(req)]); // BF_SERVER_CRM_HISTORY_RECYCLE_v1
  res.json({ deleted: out.rowCount ?? 0, protectedIds: plan.skipped.map((x) => x.id), skipped: plan.skipped });
}));

router.post('/companies/bulk-tag', safeHandler(async (req: any, res: any) => {
  const selected = await visibleSelection(req, "company"); const tags = ids(req.body?.tags); const op = String(req.body?.op ?? 'add'); const silo = getSilo(res);
  let sql = `UPDATE companies SET tags = $2::text[] WHERE id = ANY($1::uuid[]) AND silo = $3`;
  if (op === 'add') sql = `UPDATE companies SET tags = (SELECT ARRAY(SELECT DISTINCT unnest(coalesce(companies.tags,'{}'::text[]) || $2::text[]))) WHERE id = ANY($1::uuid[]) AND silo = $3`;
  if (op === 'remove') sql = `UPDATE companies SET tags = ARRAY(SELECT t FROM unnest(coalesce(tags,'{}'::text[])) t WHERE NOT (t = ANY($2::text[]))) WHERE id = ANY($1::uuid[]) AND silo = $3`;
  const out = await pool.query(sql, [selected, tags, silo]); res.json({ updated: out.rowCount ?? 0 });
}));

router.post('/companies/bulk-assign', safeHandler(async (req: any, res: any) => {
  const selected = await visibleSelection(req, "company"); const ownerUserId = String(req.body?.ownerUserId ?? ''); const silo = getSilo(res);
  const u = await pool.query(`SELECT id FROM users WHERE id::text = ($1)::text LIMIT 1`, [ownerUserId]); if (!u.rows[0]) return res.status(400).json({ error: 'invalid_owner' });
  const out = await pool.query(`UPDATE companies SET owner_id = $2 WHERE id = ANY($1::uuid[]) AND silo = $3`, [selected, ownerUserId, silo]); res.json({ updated: out.rowCount ?? 0 });
}));


// #47/#50 — resolve the contact's most recent application and return its
// owner/guarantor (personal_net_worth) and advisor (professional_advisors) forms.
router.get("/contacts/:id/application-forms", safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "invalid_id" });
  const app = await pool.query(
    `SELECT id FROM applications WHERE contact_id = $1 ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST LIMIT 1`,
    [id]
  );
  const appId = app.rows[0]?.id;
  if (!appId) return res.json({ owners: null, advisors: null });
  const { rows } = await pool.query(
    `SELECT doc_type, data FROM application_form_responses WHERE application_id = $1 AND doc_type IN ('personal_net_worth','professional_advisors')`,
    [appId]
  );
  let owners: any = null, advisors: any = null;
  for (const r of rows) {
    if (r.doc_type === "personal_net_worth") owners = r.data;
    if (r.doc_type === "professional_advisors") advisors = r.data?.advisors ?? null;
  }
  return res.json({ owners, advisors });
}));

// MAYA_LEAD_CAPTURE_v1 — Maya visitor.identify / waitlist.join intake.
// Creates (or updates) a CRM contact the moment a website visitor gives a name
// PLUS an email or phone, so the lead is immediately marketable. Deduped by
// email/phone within the request silo; new leads land in that silo with status 'prospect'. Public
// intake (the agent calls this server-to-server); gated by name + contact.
router.post("/startup-waitlist", safeHandler(async (req: any, res: any) => {
  const name = (req.body?.name ?? req.body?.fullName ?? "").toString().trim();
  const email = ((req.body?.email ?? "").toString().trim().toLowerCase()) || null;
  const phoneRaw = ((req.body?.phone ?? "").toString().trim()) || null;
  const phone = phoneRaw ? (normalizePhoneNumber(phoneRaw) ?? phoneRaw) : null;
  if (!name || (!email && !phone)) {
    res.status(200).json({ ok: false, error: "name_and_contact_required" });
    return;
  }
  const parts = name.split(/\s+/);
  const firstName = parts[0] ?? name;
  const lastName = parts.length > 1 ? parts.slice(1).join(" ") : "";
  // BF_SERVER_v789_WAITLIST_NO_TAKEOVER - the match is scoped to the request silo, and an
  // existing contact's name/email/phone is never overwritten: only null/empty fields are
  // filled. If the email belongs to one contact and the phone to another, neither is touched.
  const silo = resolveSiloFromRequest(req);
  const existing = await pool.query(
    `select id, (email is not null and $1::text is not null and email = $1::text) as email_match,
            (phone is not null and $2::text is not null and phone = $2::text) as phone_match
       from contacts
      where silo = $3
        and ((email = $1::text and $1::text is not null) or (phone = $2::text and $2::text is not null))
      order by created_at asc`,
    [email, phone, silo],
  );
  const emailMatch = existing.rows.find((r: any) => r.email_match);
  const phoneMatch = existing.rows.find((r: any) => r.phone_match);
  if (emailMatch && phoneMatch && String(emailMatch.id) !== String(phoneMatch.id)) {
    logWarn("crm.startup_waitlist.contact_conflict", {
      silo,
      emailContactId: String(emailMatch.id),
      phoneContactId: String(phoneMatch.id),
    });
    res.status(200).json({ ok: true, id: null, created: false, conflict: true });
    return;
  }
  const match = emailMatch ?? phoneMatch;
  let id: string;
  let created = false;
  if (match) {
    id = match.id;
    await pool.query(
      `update contacts
          set name       = case when coalesce(name, '') = '' then $2 else name end,
              first_name = case when coalesce(first_name, '') = '' then $3 else first_name end,
              last_name  = case when coalesce(last_name, '') = '' then $4 else last_name end,
              email      = case when coalesce(email, '') = '' then $5 else email end,
              phone      = case when coalesce(phone, '') = '' then $6 else phone end,
              updated_at = now()
        where id = $1 and silo = $7`,
      [id, name || null, firstName || null, lastName || null, email, phone, silo],
    );
  } else {
    created = true;
    const ins = await pool.query(
      `insert into contacts (id, name, first_name, last_name, email, phone, status, silo, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, 'prospect', $6, now(), now())
       returning id`,
      [name || null, firstName, lastName, email, phone, silo],
    );
    id = ins.rows[0].id;
  }
  // BF_SERVER_UNDER_10K_WAITLIST_v735 - one endpoint for both lists. list = "under_10k"
  // (Canadian businesses under $10k/month revenue) or "startup" (the default). The tag tells
  // staff which list someone is on; the form's checkbox is express consent to contact them,
  // recorded so the SMS screen can reach them without the 6-month implied-consent limit.
  const list = String(req.body?.list ?? "startup") === "under_10k" ? "under_10k_revenue_waitlist" : "startup_waitlist";
  const consent = req.body?.consent === true;
  await pool.query(
    `UPDATE contacts
        SET tags = (SELECT ARRAY(SELECT DISTINCT unnest(COALESCE(tags, '{}') || ARRAY[$2::text]))),
            sms_consent    = CASE WHEN $3 THEN true ELSE sms_consent END,
            consent_basis  = CASE WHEN $3 THEN 'express' ELSE consent_basis END,
            consent_at     = CASE WHEN $3 THEN now() ELSE consent_at END,
            consent_source = CASE WHEN $3 THEN 'waitlist_form' ELSE consent_source END,
            updated_at = now()
      WHERE id = $1 AND silo = $4`,
    [id, list, consent, silo],
  );
  // BF_SERVER_v887_MAYA_LEAD_TASK - a lead Maya captured in the website chat gets a call-back task for its owner
  // (lead rotation, else the contact owner, else an Admin). The lead is already saved: a task failure is logged, not fatal.
  let followUpTaskId: string | null = null;
  if (isMayaWebsiteLead(req.body?.source)) {
    try {
      const r = await createMayaLeadFollowUp(pool as any, { contactId: id, silo, name, isNewContact: created, message: (req.body?.message ?? "").toString().trim() || null });
      followUpTaskId = r.created ? r.taskId : null;
      if (!r.created) logWarn("crm.startup_waitlist.maya_task_skipped", { contactId: String(id), reason: r.reason });
    } catch (err) {
      logWarn("crm.startup_waitlist.maya_task_failed", { contactId: String(id), message: err instanceof Error ? err.message : String(err) });
    }
  }
  res.status(200).json({ ok: true, id, created, list, followUpTaskId });
}));

// BF_SERVER_CONTACT_DOCUMENTS_v1 - list documents filed against a contact (e.g. auto-filed
// inbound email attachments), silo-scoped.
router.get("/contacts/:id/documents", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT id::text AS id, filename, content_type AS "contentType", size_bytes AS "sizeBytes",
            source, created_at AS "createdAt"
       FROM contact_documents
      WHERE contact_id::text = $1 AND silo = $2
      ORDER BY created_at DESC`,
    [req.params.id, silo],
  );
  return res.json(rows);
}));

// BF_SERVER_CONTACT_DOCUMENTS_v1 - download one contact document as base64 JSON (the portal
// decodes it to a Blob), silo-scoped and verified to belong to the contact.
router.get("/contacts/:id/documents/:docId/download", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query<{ filename: string; content_type: string | null; blob_name: string }>(
    `SELECT filename, content_type, blob_name
       FROM contact_documents
      WHERE id::text = $1 AND contact_id::text = $2 AND silo = $3
      LIMIT 1`,
    [req.params.docId, req.params.id, silo],
  );
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: "not_found" });
  const obj = await getStorage().get(doc.blob_name);
  if (!obj) return res.status(404).json({ error: "blob_missing" });
  return res.json({
    name: doc.filename,
    contentType: doc.content_type ?? obj.contentType ?? "application/octet-stream",
    contentBytes: obj.buffer.toString("base64"),
  });
}));

// BF_SERVER_VISITOR_JOURNEY_v1 - full pre-application journey for a contact: which ad
// brought them, every page + dwell time, the drop-off page, and their wizard path.
router.get("/contacts/:id/journey", requireAuth, safeHandler(async (req: any, res: any) => {
  const contactId = String(req.params.id);
  const sess = await pool.query(
    `SELECT session_id, first_seen_at, last_seen_at, landing_page, referrer, gclid,
            utm_source, utm_medium, utm_campaign, utm_term, utm_content
       FROM visitor_sessions WHERE contact_id = $1 ORDER BY first_seen_at ASC`,
    [contactId],
  );
  // BF_SERVER_JOURNEY_APP_STEPS_v77
  // Beacon data only exists for visitors whose session was stitched. The wizard step is
  // ALSO recorded on the application itself, at metadata->>'currentStep', and that is
  // populated for every applicant regardless of tracking. Returning it means a contact
  // card can always answer "how far did they get", even with zero journey events - which
  // is the case for everyone who landed directly on client.boreal.financial.
  //
  // The current_step COLUMN is dead data, stuck at 1. metadata->>'currentStep' is live.
  const apps = await pool.query(
    `SELECT id,
            NULLIF(metadata->>'currentStep','')::int AS current_step,
            submitted_at,
            created_at,
            updated_at,
            pipeline_state
       FROM applications
      WHERE contact_id = $1
      ORDER BY created_at DESC
      LIMIT 20`,
    [contactId],
  );
  const allApplications = apps.rows.map((r: any) => ({
    id: r.id,
    currentStep: r.current_step ?? null,
    submitted: Boolean(r.submitted_at),
    submittedAt: r.submitted_at ?? null,
    createdAt: r.created_at,
    lastActivityAt: r.updated_at,
    pipelineState: r.pipeline_state ?? null,
  }));
  // BF_SERVER_v856_CRM_UNIFY - a submitted application shows as submitted; unfinished drafts (restarts of the wizard)
  // are collapsed: after a submit they are only counted, before one only the newest draft shows.
  const submittedApps = allApplications.filter((a: any) => a.submitted);
  const applications = submittedApps.length ? submittedApps : allApplications.slice(0, 1);
  const draftsCollapsed = allApplications.length - applications.length;

  if (!sess.rows.length) return respondOk(res, { sessions: [], events: [], applications, draftsCollapsed });
  const ids = sess.rows.map((r: any) => r.session_id);
  const ev = await pool.query(
    `SELECT session_id, event_type, path, title, step, dwell_ms, occurred_at, meta
       FROM visitor_events WHERE session_id = ANY($1) ORDER BY occurred_at ASC LIMIT 1000`,
    [ids],
  );
  // BF_SERVER_v814_JOURNEY_DETAIL - the field, button and form names behind each step ("Filled in: Annual revenue").
  // Only these named keys are passed on; nothing a visitor typed is ever recorded.
  for (const e of ev.rows as any[]) e.detail = journeyDetail(e.meta);
  for (const e of ev.rows as any[]) delete e.meta;
  const pageviews = ev.rows.filter((e: any) => e.event_type === "pageview");
  const lastPage = pageviews.length ? pageviews[pageviews.length - 1] : null;
  const totalDwell = pageviews.reduce((acc: number, e: any) => acc + (Number(e.dwell_ms) || 0), 0);
  const wizardSteps = ev.rows.filter((e: any) => e.event_type === "wizard_step");
  const submitted = ev.rows.some((e: any) => e.event_type === "application_submitted");
  respondOk(res, {
    sessions: sess.rows,
    events: ev.rows,
    applications, // BF_SERVER_JOURNEY_APP_STEPS_v77
    draftsCollapsed, // BF_SERVER_v856_CRM_UNIFY
    summary: {
      pageviewCount: pageviews.length,
      totalDwellMs: totalDwell,
      exitPage: submitted ? null : lastPage?.path ?? null,
      lastWizardStep: wizardSteps.length ? wizardSteps[wizardSteps.length - 1].step : null,
      submitted: submitted || submittedApps.length > 0, // BF_SERVER_v856_CRM_UNIFY - the application is the truth
    },
  });
}));

// BF_SERVER_v814_JOURNEY_DETAIL
const JOURNEY_DETAIL_KEYS = ["field", "label", "form", "section", "depth", "fields", "reason"] as const;
export function journeyDetail(meta: unknown): Record<string, string | number> | null {
  let m: any = meta;
  if (typeof m === "string") { try { m = JSON.parse(m); } catch { return null; } }
  if (!m || typeof m !== "object") return null;
  const out: Record<string, string | number> = {};
  for (const k of JOURNEY_DETAIL_KEYS) {
    const v = m[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, 80);
  }
  return Object.keys(out).length ? out : null;
}

export default router;
