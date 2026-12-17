import { denyPgiAi } from "../pgi/communications.js";
// BF_SERVER_BLOCK_v214_MAYA_STAFF_PIPELINE_QUERY_v1
// Routes called by the agent (Maya service) on behalf of staff
// audience. Service-JWT-authed with the shared JWT_SECRET. Every
// call writes a row to maya_audit.
import { createHash, randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { signServiceToken, verifyServiceToken } from "../auth/serviceTokens.js"; // BF_SERVER_v789_SERVICE_TOKENS
import { pool } from "../db.js";
import { applicationProfileFromMetadata, mergedProfileFromMetadata } from "../services/applications/applicationProfile.js"; // BF_SERVER_MAYA_SEES_PORTAL_v782
import { safeHandler } from "../middleware/safeHandler.js";
import { logError } from "../observability/logger.js";
import { sendgridConfigured, sendOne, mergeFields } from "../services/sendgridService.js"; // BF_SERVER_MAYA_MKT_TOOLS_v1
import { smsMarketingConfigured, sendMarketingSms, renderMarketingSms } from "../services/marketingSms.js"; // BF_SERVER_MAYA_MKT_TOOLS_v1
import { countEmailRecipients, runEmailSend, countSmsRecipients, runSmsSend, phone10 } from "../services/marketingSendRunner.js"; // BF_SERVER_MAYA_MKT_TOOLS_v1
import { createLandingPageFromHtml, withViewInBrowser } from "../services/landingPage.service.js";
import { brokenLinksMessage, findBrokenLinks } from "../marketing/linkCheck.js"; // BF_SERVER_CAMPAIGN_LINK_CHECK_v1 // BF_SERVER_MAYA_MKT_TOOLS_v1
import { runPipelineQuery } from "../services/mayaPipelineQuery.js";
import { retrieveContext } from "../modules/ai/knowledge.service.js";
import { parseAndResolveMentions } from "../services/notes/mentions.js"; // BF_SERVER_MAYA_CRM_TOOLS_v1
import { logWarnSwallowed } from "../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678
import { productCategoryLabel } from "../modules/applications/productCategoryChange.js"; // BF_SERVER_v887_PRODUCT_LABELS

const router = Router();

// Authenticate before resolving any saved communication target.
const externalTool = (req: Request, res: Response, next: import("express").NextFunction) =>
  verifyMayaService(req) ? denyPgiAi(req,res,next) : next();

// BF_SERVER_MAYA_INSIGHTS_v655 - exported for mayaStaffInsights.ts.
export function verifyMayaService(req: Request): { source: string } | null {
  const auth = req.header("authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  try {
    // BF_SERVER_v789_SERVICE_TOKENS - shared verifier: HS256 only, the agent's
    // own key (AGENT_SERVICE_JWT_SECRET) when set, aud must be bf-server if present.
    const p = verifyServiceToken(m[1]).claims as { kind?: string; source?: string };
    if (p?.kind !== "service") return null;
    // Maya service mints JWTs with source='maya-service' or
    // source='agent'. Accept either so the agent repo doesn't
    // have to coordinate naming.
    if (p.source !== "maya-service" && p.source !== "agent") return null;
    return { source: String(p.source) };
  } catch {
    return null;
  }
}

// BF_SERVER_BLOCK_v492_MAYA_REAL_DOCUMENTS - every Maya document answer read
// application_required_documents, which is EMPTY in production (0 rows while
// documents holds 123). Maya therefore said "0 missing / documents complete" on
// every file. Build the rows from computeOutstandingDocs (the portal's Request
// Items and the client app's needed list) plus each document's real status.
// mode "client": anything uploaded counts as done (never ask a client to
// re-upload something waiting on staff review). mode "staff": uploaded but not
// yet accepted is still outstanding, labelled "awaiting review".
// BF_SERVER_MAYA_KNOWS_CLIENT_v779 - the client's own answers, minus ID numbers and banking (matched by whole words in
// the key: "businessName" contains the letters "sin" and "ssn" but is not one).
const MAYA_NEVER_WORDS = new Set(["ssn", "sin", "ein", "bn", "bank", "routing", "transit", "institution", "password", "signature", "token", "card"]);
const MAYA_NEVER_KEYS = new Set(["businessnumber", "taxid", "identitynumber", "idnumber", "socialinsurancenumber", "socialsecuritynumber", "accountnumber"]);
export function mayaSafeFields(obj: unknown): Record<string, any> | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const words = k.split(/(?=[A-Z][a-z])|[_\-\s]+/).map((w) => w.toLowerCase()).filter(Boolean);
    if (MAYA_NEVER_KEYS.has(k.toLowerCase().replace(/[_\-\s]/g, "")) || words.some((w) => MAYA_NEVER_WORDS.has(w))) continue;
    if (v === null || v === undefined || v === "") continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

async function mayaDocRows(appId: string, mode: "staff" | "client"): Promise<{ rows: Array<{ document_category: string; status: string; is_required: boolean }> }> {
  try {
    const { computeOutstandingDocs } = await import("./clientDocumentsNeeded.js");
    const out = await computeOutstandingDocs(appId);
    const up = await pool.query<{ category: string | null; status: string | null }>(
      `SELECT category, status FROM documents WHERE application_id::text = $1`, [appId]);
    const byCat = new Map<string, Set<string>>();
    for (const d of up.rows) {
      if (!d.category) continue;
      if (!byCat.has(d.category)) byCat.set(d.category, new Set());
      byCat.get(d.category)!.add(String(d.status ?? "").toLowerCase());
    }
    const needed = new Set(out.stillNeeded.map((d) => d.document_type));
    const rejected = new Set(out.rejected.map((d) => d.document_type));
    const rows = out.required.map((d) => {
      const statuses = byCat.get(d.document_type) ?? new Set<string>();
      let status: string;
      if (needed.has(d.document_type)) status = rejected.has(d.document_type) ? "rejected" : "missing";
      else if (statuses.has("accepted")) status = "accepted";
      // BF_SERVER_MAYA_FACTS_v803 - an upload not yet reviewed is "received" for clients (it was called "accepted",
      // so Maya said "awaiting review" and "all accepted" about the same file).
      else status = mode === "client" ? "received" : "uploaded";
      const label = d.label || d.document_type;
      const suffix = status === "uploaded" ? " (uploaded, awaiting review)" : status === "received" ? " (received - our team is reviewing it)" : status === "rejected" ? " (rejected - needs re-upload)" : "";
      return { document_category: label + suffix, status, is_required: true };
    });
    return { rows };
  } catch (e: any) {
    logError("maya_doc_rows_failed", { code: "maya_doc_rows_failed", error: e?.message ?? "unknown" });
    return { rows: [] };
  }
}

export async function audit(opts: {
  audience: "visitor" | "client" | "staff";
  tool: string;
  args: unknown;
  ok: boolean;
  summary: string;
  errorCode?: string;
  userId?: string | null;
  sessionId?: string | null;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO maya_audit
         (id, audience, user_id, session_id, tool, args_redacted, result_summary, ok, error_code)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
      [
        randomUUID(),
        opts.audience,
        opts.userId ?? null,
        opts.sessionId ?? null,
        opts.tool,
        JSON.stringify(opts.args ?? null),
        opts.summary.slice(0, 500),
        opts.ok,
        opts.errorCode ?? null,
      ],
    );
  } catch (e: any) {
    // Never block the response on audit failure.
    logError("maya_audit_insert_failed", {
      code: "maya_audit_insert_failed",
      tool: opts.tool,
      error: e?.message ?? "unknown",
    });
  }
}

router.post(
  "/staff/pipeline-query",
  safeHandler(async (req: Request, res: Response) => {
    const svc = verifyMayaService(req);
    if (!svc) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const question = typeof req.body?.question === "string" ? req.body.question : "";
    if (!question.trim()) {
      return res.status(400).json({ ok: false, error: "question_required" });
    }
    try {
      const result = await runPipelineQuery(question);
      await audit({
        audience: "staff",
        tool: "pipeline.query",
        args: { question },
        ok: !!result.ok,
        summary: result.summary ?? "",
        userId: typeof req.body?.user_id === "string" ? req.body.user_id : null,
        sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null,
      });
      return res.json(result);
    } catch (e: any) {
      await audit({
        audience: "staff",
        tool: "pipeline.query",
        args: { question },
        ok: false,
        summary: e?.message ?? "error",
        errorCode: "pipeline_query_exception",
      });
      logError("maya_pipeline_query_failed", {
        code: "maya_pipeline_query_failed",
        error: e?.message ?? "unknown",
      });
      return res.status(500).json({ ok: false, error: "pipeline_query_failed" });
    }
  }),
);

// BF_SERVER_MAYA_STAFF_CONTACT_FIND — staff contact lookup by name/email/phone/company.
router.post(
  "/staff/contact-find",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query) {
      return res.status(400).json({ ok: false, error: "query_required" });
    }
    const silo = typeof req.body?.silo === "string" ? req.body.silo.trim() : "";
    try {
      const params: unknown[] = [`%${query}%`];
      let where =
        "(c.name ILIKE $1 OR coalesce(c.email,'') ILIKE $1 OR coalesce(c.phone,'') ILIKE $1 OR coalesce(c.company_name,'') ILIKE $1)";
      if (silo) {
        params.push(silo);
        where += ` AND c.silo = $${params.length}`;
      }
      const { rows } = await pool.query(
        `SELECT c.id::text AS id, c.name, c.email, c.phone,
                coalesce(c.company_name, '') AS company,
                coalesce(c.lead_status, 'New') AS lead_status,
                c.silo
           FROM contacts c
          WHERE ${where}
          ORDER BY c.updated_at DESC NULLS LAST
          LIMIT 10`,
        params,
      );
      await audit({ audience: "staff", tool: "contact.find", args: { query, silo }, ok: true, summary: `${rows.length} matches`, userId: typeof req.body?.user_id === "string" ? req.body.user_id : null, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      return res.json({ ok: true, count: rows.length, contacts: rows });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "contact.find", args: { query, silo }, ok: false, summary: e?.message ?? "error", errorCode: "contact_find_exception" });
      logError("maya_contact_find_failed", { code: "maya_contact_find_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "contact_find_failed" });
    }
  }),
);

// BF_SERVER_MAYA_STAFF_APPLICATION_SUMMARY — one-shot deal summary for staff copilot.
router.post(
  "/staff/application-summary",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    let appId = typeof req.body?.application_id === "string" ? req.body.application_id.trim() : "";
    // BF_SERVER_MAYA_FACTS_v803 - staff ask by business name ("details on BIBUSA") or short id, not by UUID.
    const lookup = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!appId && lookup) {
      const { boardScope } = await import("./dashboard.js");
      const cleaned = lookup.replace(/^#/, "");
      const found = await pool.query<{ id: string }>(
        `SELECT a.id::text AS id FROM applications a
          WHERE UPPER(COALESCE(a.silo, 'BF')) = UPPER($3) AND ${boardScope("a")}
            AND (upper(right(a.id::text, length($2))) = upper($2)
                 OR a.name ILIKE $1 OR a.business_legal_name ILIKE $1)
          ORDER BY a.submitted_at DESC NULLS LAST, a.updated_at DESC NULLS LAST LIMIT 1`,
        ["%" + lookup.replace(/[%_]/g, "") + "%", cleaned.length >= 4 ? cleaned : "__no_short_id__", typeof req.body?.silo === "string" ? req.body.silo : "BF"],
      );
      appId = found.rows[0]?.id ?? "";
      if (!appId) return res.status(404).json({ ok: false, error: "not_found", message: "No application matches " + lookup });
    }
    if (!appId) {
      return res.status(400).json({ ok: false, error: "application_id_required" });
    }
    try {
      const ar = await pool.query(
        `SELECT id::text AS id, name, pipeline_state, status, requested_amount, product_type, updated_at,
                created_at, submitted_at, owner_user_id::text AS owner_user_id, -- BF_SERVER_BLOCK_v493
                COALESCE(NULLIF(business_legal_name, ''), name) AS business_name, product_category, funded_amount, funded_at, -- BF_SERVER_MAYA_FACTS_v803
                COALESCE((SELECT max(h.created_at) FROM application_stage_history h WHERE h.application_id = applications.id::text AND h.to_stage = applications.pipeline_state), submitted_at, created_at) AS stage_since,
                CASE WHEN UPPER(TRIM(COALESCE(metadata->>'country', metadata->>'businessCountry', metadata->>'businessLocation',
                       metadata->'kyc'->>'businessLocation', metadata->'kyc'->>'country', ''))) IN ('US', 'USA', 'UNITED STATES') THEN 'USD' ELSE 'CAD' END AS currency,
                signnow_app_signed_at, metadata->'signnow_embedded'->>'group_id' AS signnow_group_id, metadata->'sba_signnow' AS sba_signnow, -- BF_SERVER_v789_MAYA_SUMMARY_PORTAL
                (SELECT count(*) FROM application_lender_selections s WHERE s.application_id::text = applications.id::text AND s.finalized_at IS NOT NULL)::int AS finalized_lenders,
                bi_public_id, bi_completion_url -- BF_SERVER_BLOCK_v489
           FROM applications WHERE id::text = $1 LIMIT 1`,
        [appId],
      );
      const app = ar.rows[0];
      if (!app) {
        // BF_SERVER_BLOCK_v489 - audit the miss too, so a failing staff summary can be diagnosed.
        await audit({ audience: "staff", tool: "application.summary", args: { application_id: appId }, ok: false, summary: "application not found", errorCode: "not_found" });
        return res.status(404).json({ ok: false, error: "not_found" });
      }
      const cr = await pool.query(
        `SELECT c.name, c.email, c.phone, coalesce(c.company_name, '') AS company
           FROM application_contacts ac
           JOIN contacts c ON c.id = ac.contact_id
          WHERE ac.application_id::text = $1 AND ac.role = 'applicant'
          LIMIT 1`,
        [appId],
      );
      const applicant = cr.rows[0] ?? null;
      // BF_SERVER_BLOCK_v493_MAYA_DATES_OWNER - Maya could not say when a file was
      // started or who owns it; neither was in her summary.
      let owner: { name: string | null; email: string | null } | null = null;
      if (app.owner_user_id) {
        const ou = await pool.query<{ name: string | null; email: string | null }>(
          `SELECT NULLIF(TRIM(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')), '') AS name, email
             FROM users WHERE id::text = $1 LIMIT 1`,
          [app.owner_user_id],
        ).catch((err: any) => { logError("maya_owner_lookup_failed", { code: "maya_owner_lookup_failed", error: err?.message ?? "unknown" }); return { rows: [] as Array<{ name: string | null; email: string | null }> }; });
        owner = ou.rows[0] ? { name: ou.rows[0].name ?? null, email: ou.rows[0].email ?? null } : null;
      }
      const dr = await mayaDocRows(appId, "staff") /* BF_SERVER_BLOCK_v492 */;
      const docsTotal = dr.rows.length;
      const missing = dr.rows
        .filter((r: any) => String(r.status) !== "accepted")
        .map((r: any) => r.document_category)
        .filter(Boolean);
      const accepted = docsTotal - missing.length;
      const stage = app.pipeline_state ?? app.status ?? "unknown";
      const nextAction =
        missing.length > 0
          ? `Collect ${missing.length} outstanding document(s): ${missing.join(", ")}`
          : "Documents complete — ready for lender match / submission review.";
      // BF_SERVER_MAYA_FACTS_v803 - where the file has been sent and what came back (staff only).
      const sent = await pool.query(
        `SELECT COALESCE(l.name, lp2.name, 'Lender') AS lender, ls.status, COALESCE(ls.submitted_at, ls.created_at) AS sent_at
           FROM lender_submissions ls
           LEFT JOIN lenders l ON l.id::text = ls.lender_id
           LEFT JOIN lender_products p ON p.id = ls.lender_id
           LEFT JOIN lenders lp2 ON lp2.id = p.lender_id
          WHERE ls.application_id = $1 ORDER BY COALESCE(ls.submitted_at, ls.created_at) DESC LIMIT 25`,
        [appId],
      ).catch((err: any) => { logError("maya_summary_submissions_failed", { code: "maya_summary_submissions_failed", error: err?.message ?? "unknown" }); return { rows: [] as any[] }; });
      const offerRows = await pool.query(
        `SELECT lender_name, amount, term, rate_factor, status FROM offers WHERE application_id = $1 AND COALESCE(is_archived, false) = false ORDER BY created_at DESC LIMIT 10`,
        [appId],
      ).catch((err: any) => { logError("maya_summary_offers_failed", { code: "maya_summary_offers_failed", error: err?.message ?? "unknown" }); return { rows: [] as any[] }; });
      // BF_SERVER_v789_MAYA_SUMMARY_PORTAL - the same offers rows the client mini-portal reads (GET /api/client/offers),
      // and the signing state the portal derives (deriveSigningStatus, shared with the staff header chip).
      const portalOffers = await pool.query(
        `SELECT o.lender_name, lp.name AS product_name, o.amount::text AS amount, o.rate_factor, o.term, o.status, o.expiry_date
           FROM offers o
           LEFT JOIN lender_submissions ls ON ls.id = o.lender_submission_id
           LEFT JOIN lender_products lp ON lp.id = ls.lender_id
          WHERE o.application_id::text = ($1)::text AND COALESCE(o.is_archived, false) = false
          ORDER BY o.updated_at DESC LIMIT 25`,
        [appId],
      ).catch((err: any) => { logError("maya_summary_portal_offers_failed", { code: "maya_summary_portal_offers_failed", error: err?.message ?? "unknown" }); return { rows: [] as any[] }; });
      const { deriveSigningStatus } = await import("../modules/applications/applications.routes.js");
      const signatureStatus = deriveSigningStatus({
        signedAt: app.signnow_app_signed_at ?? null,
        groupId: app.signnow_group_id ?? (Array.isArray(app.sba_signnow) && app.sba_signnow.length > 0 ? (app.sba_signnow[0]?.groupId ?? "sba") : null),
        finalizedLenders: Number(app.finalized_lenders ?? 0),
      });
      const summary = {
        applicationId: app.id,
        shortId: String(app.id).slice(-8).toUpperCase(),
        businessName: app.business_name ?? app.name,
        productCategory: app.product_category ?? null,
        currency: app.currency,
        fundedAmount: app.funded_amount ?? null,
        fundedAt: app.funded_at ?? null,
        daysInStage: Math.max(0, Math.floor((Date.now() - new Date(app.stage_since ?? app.created_at).getTime()) / 86_400_000)),
        sentToLenders: sent.rows.map((r: any) => ({ lender: r.lender, status: r.status ?? null, sentAt: r.sent_at ?? null })),
        offers: offerRows.rows.map((o: any) => ({ lender: o.lender_name ?? null, amount: o.amount == null ? null : Number(o.amount), term: o.term ?? null, rateOrFactor: o.rate_factor ?? null, status: o.status ?? null })),
        name: app.name,
        stage,
        status: app.status,
        requestedAmount: app.requested_amount,
        productType: productCategoryLabel(app.product_type) || app.product_type,
        applicant,
        docs: { total: docsTotal, accepted, missing },
        startedAt: app.created_at ?? null, // BF_SERVER_BLOCK_v493
        submittedAt: app.submitted_at ?? null,
        owner: owner ?? "unassigned",
        lastActivityAt: app.updated_at,
        nextAction,
      };
      await audit({ audience: "staff", tool: "application.summary", args: { application_id: appId }, ok: true, summary: `stage=${stage} missing=${missing.length}`, userId: typeof req.body?.user_id === "string" ? req.body.user_id : null, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      // BF_SERVER_BLOCK_v489_MAYA_ONE_STAGE - legacy top-level fields for the client tools.
      return res.json({
        ok: true,
        summary,
        id: app.id,
        name: app.name,
        pipeline_state: stage,
        status: app.status,
        requested_amount: app.requested_amount,
        documents: dr.rows.map((d: any) => ({ document_category: d.document_category, status: d.status })),
        bi_public_id: app.bi_public_id ?? null,
        bi_completion_url: app.bi_completion_url ?? null,
        // BF_SERVER_v789_MAYA_SUMMARY_PORTAL - what the client portal shows: offers, signing state, resume link.
        offers: portalOffers.rows.map((o: any) => ({
          lender_name: o.lender_name ?? null,
          product_name: o.product_name ?? null,
          amount: o.amount == null ? null : Number(o.amount),
          rate: o.rate_factor ?? null,
          term: o.term ?? null,
          status: o.status ?? null,
          expires_at: o.expiry_date ?? null,
        })),
        signature_status: signatureStatus,
        continuation_url: clientApplicationUrl(app.id),
      });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "application.summary", args: { application_id: appId }, ok: false, summary: e?.message ?? "error", errorCode: "application_summary_exception" });
      logError("maya_application_summary_failed", { code: "maya_application_summary_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "application_summary_failed" });
    }
  }),
);

// BF_SERVER_MAYA_STAFF_DRAFT_EMAIL — record a staff email draft (suggest-then-approve; never sends).
router.post(
  "/staff/draft-email", externalTool,
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const subject = typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    let to = typeof req.body?.to === "string" ? req.body.to.trim() : "";
    const contactId = typeof req.body?.contact_id === "string" ? req.body.contact_id.trim() : "";
    if (!subject || !body) {
      return res.status(400).json({ ok: false, error: "subject_and_body_required" });
    }
    try {
      if (!to && contactId) {
        const cr = await pool.query(`SELECT email FROM contacts WHERE id::text = $1 LIMIT 1`, [contactId]);
        to = cr.rows[0]?.email ?? "";
      }
      await audit({ audience: "staff", tool: "comm.draft_email", args: { to, subject, contact_id: contactId }, ok: true, summary: `draft to ${to || "(unspecified)"}`, userId: typeof req.body?.user_id === "string" ? req.body.user_id : null, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      return res.json({ ok: true, draft: { to, subject, body }, status: "draft_pending_approval", note: "Draft only — not sent. Staff must review and send." });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "comm.draft_email", args: { to, subject, contact_id: contactId }, ok: false, summary: e?.message ?? "error", errorCode: "draft_email_exception" });
      logError("maya_draft_email_failed", { code: "maya_draft_email_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "draft_email_failed" });
    }
  }),
);

// BF_SERVER_MAYA_STAFF_APPLICATION_NEWEST — resolve the newest deal (for "open newest application").
router.post(
  "/staff/application-newest",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    try {
      const { rows } = await pool.query(
        `SELECT id::text AS id, name, pipeline_state, status, requested_amount, product_type, created_at, updated_at
           FROM applications
          WHERE parent_application_id IS NULL
          ORDER BY created_at DESC NULLS LAST
          LIMIT 1`,
      );
      const app = rows[0] ?? null;
      await audit({ audience: "staff", tool: "application.open_newest", args: {}, ok: true, summary: app ? `app=${app.id}` : "none", userId: typeof req.body?.user_id === "string" ? req.body.user_id : null, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      return res.json({ ok: true, application: app });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "application.open_newest", args: {}, ok: false, summary: e?.message ?? "error", errorCode: "application_newest_exception" });
      logError("maya_application_newest_failed", { code: "maya_application_newest_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "application_newest_failed" });
    }
  }),
);

// BF_SERVER_MAYA_STAFF_AUDIT_RECENT — read recent Maya staff audit entries.
router.post(
  "/staff/audit-recent",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const limit = Math.min(Math.max(Number(req.body?.limit) || 10, 1), 50);
    const tool = typeof req.body?.tool === "string" ? req.body.tool.trim() : "";
    try {
      const params: unknown[] = [];
      let where = "audience = 'staff'";
      if (tool) {
        params.push(tool);
        where += ` AND tool = $${params.length}`;
      }
      params.push(limit);
      const { rows } = await pool.query(
        `SELECT tool, audience, result_summary, ok, error_code, ts
           FROM maya_audit
          WHERE ${where}
          ORDER BY ts DESC
          LIMIT $${params.length}`,
        params,
      );
      return res.json({ ok: true, count: rows.length, entries: rows });
    } catch (e: any) {
      logError("maya_audit_recent_failed", { code: "maya_audit_recent_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "audit_recent_failed" });
    }
  }),
);

// BF_SERVER_MAYA_STAFF_SEND_SMS
// BF_SERVER_v784_MAYA_SMS_CONFIRM - Maya NEVER sends from here any more. Every
// valid request (approved or not) only queues a maya_pending_actions row; the
// staff member confirms it in the portal (POST /api/maya/pending-actions/:id/confirm),
// which is the only place the SMS is actually sent. The agent's old 2-step flow
// (draft, then approved=true) calls this twice with the same text, so an
// identical pending, unexpired row for the same staff user is reused.
router.post(
  "/staff/send-sms", externalTool,
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    let to = typeof req.body?.to === "string" ? req.body.to.trim() : "";
    const contactId = typeof req.body?.contact_id === "string" ? req.body.contact_id.trim() : "";
    const applicationId = typeof req.body?.application_id === "string" ? req.body.application_id.trim() : "";
    const staffUserId = typeof req.body?.staff_user_id === "string" && req.body.staff_user_id.trim()
      ? req.body.staff_user_id.trim()
      : typeof req.body?.user_id === "string" && req.body.user_id.trim() ? req.body.user_id.trim() : null;
    const siloRaw = typeof req.body?.silo === "string" ? req.body.silo : (req.header("x-silo") || "");
    const silo = ["BF", "BI", "SLF", "KS"].includes(siloRaw.trim().toUpperCase()) ? siloRaw.trim().toUpperCase() : null; // BF_SERVER_v850_KS_CRM
    const approved = req.body?.approved === true;
    if (!body) return res.status(400).json({ ok: false, error: "body_required" });
    try {
      if (!to && contactId) {
        const cr = await pool.query(`SELECT phone FROM contacts WHERE id::text = $1 LIMIT 1`, [contactId]);
        to = cr.rows[0]?.phone ?? "";
      }
      if (!to) return res.status(400).json({ ok: false, error: "recipient_required" });
      const payload: Record<string, unknown> = { to, body };
      if (contactId) payload.contactId = contactId;
      if (applicationId) payload.applicationId = applicationId;
      const existing = await pool.query<{ id: string }>(
        `SELECT id FROM maya_pending_actions
          WHERE kind = 'sms' AND status = 'pending' AND expires_at > now()
            AND staff_user_id IS NOT DISTINCT FROM $1
            AND payload->>'to' = $2 AND payload->>'body' = $3
          ORDER BY created_at DESC LIMIT 1`,
        [staffUserId, to, body],
      );
      let pendingId: string | null = existing.rows[0]?.id ?? null;
      if (!pendingId) {
        const ins = await pool.query<{ id: string }>(
          `INSERT INTO maya_pending_actions (kind, payload, staff_user_id, silo)
           VALUES ('sms', $1::jsonb, $2, $3)
           RETURNING id`,
          [JSON.stringify(payload), staffUserId, silo],
        );
        pendingId = ins.rows[0]?.id ?? null;
      }
      await audit({ audience: "staff", tool: "comm.send_sms", args: { to, contact_id: contactId, approved, pending_id: pendingId }, ok: true, summary: `queued sms to ${to} for staff confirmation`, userId: staffUserId, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      return res.json({ ok: true, pending: true, pendingId, preview: { to, body } });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "comm.send_sms", args: { to, contact_id: contactId, approved }, ok: false, summary: e?.message ?? "error", errorCode: "send_sms_exception" });
      logError("maya_send_sms_failed", { code: "maya_send_sms_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "send_sms_failed" });
    }
  }),
);

// BF_SERVER_MAYA_STAFF_CALL_INITIATE — resolve number + audit; returns a dial directive (live calling wired later).
router.post(
  "/staff/call-initiate", externalTool,
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    let to = typeof req.body?.to === "string" ? req.body.to.trim() : "";
    const contactId = typeof req.body?.contact_id === "string" ? req.body.contact_id.trim() : "";
    try {
      if (!to && contactId) {
        const cr = await pool.query(`SELECT phone FROM contacts WHERE id::text = $1 LIMIT 1`, [contactId]);
        to = cr.rows[0]?.phone ?? "";
      }
      if (!to) return res.status(400).json({ ok: false, error: "recipient_required" });
      await audit({ audience: "staff", tool: "call.initiate", args: { to, contact_id: contactId }, ok: true, summary: `dial directive ${to}`, userId: typeof req.body?.user_id === "string" ? req.body.user_id : null, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      return res.json({ ok: true, to, contact_id: contactId || null });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "call.initiate", args: { to, contact_id: contactId }, ok: false, summary: e?.message ?? "error", errorCode: "call_initiate_exception" });
      logError("maya_call_initiate_failed", { code: "maya_call_initiate_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "call_initiate_failed" });
    }
  }),
);


// BF_SERVER_MAYA_KNOWLEDGE_SEARCH — agent retrieval over the trained knowledge base (all audiences).
router.post(
  "/knowledge-search",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query) return res.json({ ok: true, context: "" });
    try {
      const context = await retrieveContext(pool, query);
      return res.json({ ok: true, context });
    } catch (e: any) {
      logError("maya_knowledge_search_failed", { code: "maya_knowledge_search_failed", error: e?.message ?? "unknown" });
      return res.json({ ok: true, context: "" });
    }
  }),
);

// BF_SERVER_MAYA_PERSONA — agent reads tuned persona/greeting/tone (maya.* rules).
router.post(
  "/maya-persona",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    try {
      const { rows } = await pool.query<{ rule_key: string; rule_value: string }>(
        `SELECT rule_key, rule_value FROM ai_system_rules WHERE rule_key IN ('maya.persona','maya.greeting','maya.tone')`,
      );
      const cfg: Record<string, string> = {};
      for (const r of rows) cfg[r.rule_key] = r.rule_value;
      return res.json({ ok: true, persona: cfg["maya.persona"] ?? "", greeting: cfg["maya.greeting"] ?? "", tone: cfg["maya.tone"] ?? "" });
    } catch {
      return res.json({ ok: true, persona: "", greeting: "", tone: "" });
    }
  }),
);

// BF_SERVER_MAYA_UNDERWRITING_SUMMARY — read-only underwriting view (docs + lender-match state + blockers + draft request).
router.post(
  "/staff/underwriting-summary",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const appId = typeof req.body?.application_id === "string" ? req.body.application_id.trim() : "";
    if (!appId) return res.status(400).json({ ok: false, error: "application_id_required" });
    try {
      const ar = await pool.query(
        `SELECT id::text AS id, name, pipeline_state, status, requested_amount, product_type, updated_at,
                lender_matches, lender_matches_computed_at, lender_matches_stale, lender_matches_missing_inputs
           FROM applications WHERE id::text = $1 LIMIT 1`,
        [appId],
      );
      const app = ar.rows[0];
      if (!app) return res.status(404).json({ ok: false, error: "not_found" });

      const cr = await pool.query(
        `SELECT c.name, c.email, c.phone, coalesce(c.company_name, '') AS company
           FROM application_contacts ac
           JOIN contacts c ON c.id = ac.contact_id
          WHERE ac.application_id::text = $1 AND ac.role = 'applicant'
          LIMIT 1`,
        [appId],
      );
      const applicant = cr.rows[0] ?? null;

      const dr = await mayaDocRows(appId, "staff") /* BF_SERVER_BLOCK_v492 */;
      const required = dr.rows.filter((r: any) => r.is_required !== false);
      const missing = required
        .filter((r: any) => String(r.status) !== "accepted")
        .map((r: any) => r.document_category)
        .filter(Boolean);
      const acceptedCount = required.length - missing.length;
      const docsComplete = required.length > 0 && missing.length === 0;

      const rawMatches = app.lender_matches;
      const matches = Array.isArray(rawMatches)
        ? rawMatches
        : Array.isArray(rawMatches?.matches)
          ? rawMatches.matches
          : [];
      const matchCount = matches.length;
      const matchesStale = app.lender_matches_stale === true;
      const missingInputs = Array.isArray(app.lender_matches_missing_inputs) ? app.lender_matches_missing_inputs : [];

      const blockers: string[] = [];
      if (missing.length > 0) blockers.push(`${missing.length} required document(s) outstanding: ${missing.join(", ")}`);
      if (!app.lender_matches_computed_at) blockers.push("Lender matches not yet computed (they run when the last required document is accepted).");
      else if (matchesStale) blockers.push("Lender matches are stale — recompute after the recent document/data changes.");
      if (missingInputs.length > 0) blockers.push(`Match engine is missing inputs: ${missingInputs.map(String).join(", ")}.`);
      if (matchCount === 0 && app.lender_matches_computed_at) blockers.push("No lender matches found for the current profile.");

      const strengths: string[] = [];
      if (docsComplete) strengths.push("All required documents accepted.");
      if (matchCount > 0) strengths.push(`${matchCount} lender match(es) available.`);
      if (app.requested_amount) strengths.push(`Requested amount on file: ${app.requested_amount}.`);

      const firstName = applicant?.name ? String(applicant.name).split(" ")[0] : "";
      const draftRequest =
        missing.length > 0
          ? `Hi${firstName ? " " + firstName : ""}, to move your application forward we still need the following: ${missing.join(", ")}. You can upload them through your secure portal link. Thank you!`
          : "";

      const stage = app.pipeline_state ?? app.status ?? "unknown";
      const summary = {
        applicationId: app.id,
        name: app.name,
        stage,
        status: app.status,
        requestedAmount: app.requested_amount,
        productType: app.product_type,
        applicant,
        docs: { requiredTotal: required.length, accepted: acceptedCount, missing },
        lenderMatches: { count: matchCount, computedAt: app.lender_matches_computed_at, stale: matchesStale, missingInputs },
        strengths,
        blockers,
        draftRequest,
        readOnly: true,
        lastActivityAt: app.updated_at,
      };

      await audit({ audience: "staff", tool: "application.underwriting_summary", args: { application_id: appId }, ok: true, summary: `missing=${missing.length} matches=${matchCount}`, userId: typeof req.body?.user_id === "string" ? req.body.user_id : null, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      return res.json({ ok: true, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "application.underwriting_summary", args: { application_id: appId }, ok: false, summary: e?.message ?? "error", errorCode: "underwriting_summary_exception" });
      logError("maya_underwriting_summary_failed", { code: "maya_underwriting_summary_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "underwriting_summary_failed" });
    }
  }),
);

// BF_SERVER_MAYA_LENDER_MATCH_EXPLAIN — read-only: which lenders matched a deal and why.
router.post(
  "/staff/lender-match-explain",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const appId = typeof req.body?.application_id === "string" ? req.body.application_id.trim() : "";
    if (!appId) return res.status(400).json({ ok: false, error: "application_id_required" });
    try {
      const ar = await pool.query(
        `SELECT id::text AS id, name, requested_amount, product_type,
                lender_matches, lender_matches_inputs, lender_matches_missing_inputs,
                lender_matches_computed_at, lender_matches_stale
           FROM applications WHERE id::text = $1 LIMIT 1`,
        [appId],
      );
      const app = ar.rows[0];
      if (!app) return res.status(404).json({ ok: false, error: "not_found" });

      const raw = app.lender_matches;
      const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.matches) ? raw.matches : [];
      const matches = arr.slice(0, 10).map((m: any) => ({
        lender: m?.lenderName ?? m?.lender_name ?? null,
        product: m?.productName ?? m?.product_name ?? null,
        // BF_SERVER_v887_PRODUCT_LABELS - Maya reads the words to staff, not the stored code.
        category: productCategoryLabel(m?.productCategory ?? m?.product_category) || null,
        categoryCode: m?.productCategory ?? m?.product_category ?? null,
        matchPercent: m?.matchPercent ?? m?.match_percent ?? null,
        reasoning: m?.reasoning ?? null,
      }));
      const inputs = app.lender_matches_inputs && typeof app.lender_matches_inputs === "object" ? app.lender_matches_inputs : null;
      const missingInputs = Array.isArray(app.lender_matches_missing_inputs) ? app.lender_matches_missing_inputs : [];
      const computedAt = app.lender_matches_computed_at;
      const stale = app.lender_matches_stale === true;

      const notes: string[] = [];
      if (!computedAt) notes.push("Matches not computed yet (they run when the last required document is accepted).");
      else if (stale) notes.push("Matches are stale — recompute to reflect recent changes.");
      if (missingInputs.length > 0) notes.push(`Match engine was missing: ${missingInputs.map(String).join(", ")}.`);
      if (computedAt && arr.length === 0 && missingInputs.length === 0) notes.push("No lenders matched the current amount / product / profile.");

      const result = {
        applicationId: app.id,
        name: app.name,
        requestedAmount: app.requested_amount,
        productType: app.product_type,
        inputsUsed: inputs,
        missingInputs,
        computedAt,
        stale,
        matchCount: arr.length,
        matches,
        notes,
        readOnly: true,
      };

      await audit({ audience: "staff", tool: "lender.match_explain", args: { application_id: appId }, ok: true, summary: `matches=${arr.length} stale=${stale}`, userId: typeof req.body?.user_id === "string" ? req.body.user_id : null, sessionId: typeof req.body?.session_id === "string" ? req.body.session_id : null });
      return res.json({ ok: true, result });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "lender.match_explain", args: { application_id: appId }, ok: false, summary: e?.message ?? "error", errorCode: "lender_match_explain_exception" });
      logError("maya_lender_match_explain_failed", { code: "maya_lender_match_explain_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "lender_match_explain_failed" });
    }
  }),
);

// BF_SERVER_MAYA_F_PGI_READINESS_v1
// Read-only proxy: forwards a PGI document-status + carrier-readiness
// request to BI-Server (the Insurance-silo data owner) and audits to
// maya_audit. The agent only ever talks to BF-Server, so this keeps the
// single-server contract while the real read happens in BI-Server's
// /api/v1/bi/maya/staff/pgi-readiness endpoint. Accepts a BF application_id
// (resolved to its linked bi_public_id) or a bi_public_id directly.
const BI_SERVER_URL =
  process.env.BI_SERVER_URL ||
  "https://bi-server-cse0apamgkheb9d5.canadacentral-01.azurewebsites.net";

// NOTE: BI-Server's Maya routes accept source 'maya-service' | 'agent'
// only (NOT 'bf-server', which is reserved for the from-bf ingest routes).
function mintBiMayaServiceJwt(): string {
  return signServiceToken("bi-server", { source: "maya-service" }); // BF_SERVER_v789_SERVICE_TOKENS
}

router.post(
  "/staff/pgi-readiness",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) {
      return res.status(401).json({ ok: false, error: "service_jwt_required" });
    }
    const rawBiPublicId = typeof req.body?.bi_public_id === "string" ? req.body.bi_public_id.trim() : "";
    const appId = typeof req.body?.application_id === "string" ? req.body.application_id.trim() : "";
    if (!rawBiPublicId && !appId) {
      await audit({ audience: "staff", tool: "pgi.readiness", args: {}, ok: false, summary: "identifier required", errorCode: "validation_error" });
      return res.status(400).json({ ok: false, error: "application_id_or_bi_public_id_required" });
    }
    const userId = typeof req.body?.user_id === "string" ? req.body.user_id : null;
    const sessionId = typeof req.body?.session_id === "string" ? req.body.session_id : null;
    try {
      // Resolve the BI public_id. Priority: explicit bi_public_id → the
      // bi_public_id linked to a BF application → fall through to treating
      // application_id as a BI identifier (staff working the BI silo direct).
      let biPublicId = rawBiPublicId;
      let bfApplicationId: string | null = null;
      let bfAppExists = false;
      if (!biPublicId && appId) {
        const r = await pool.query<{ bi_public_id: string | null }>(
          `SELECT bi_public_id FROM applications WHERE id::text = $1 LIMIT 1`,
          [appId],
        );
        if (r.rows[0]) {
          bfAppExists = true;
          bfApplicationId = appId;
          biPublicId = r.rows[0].bi_public_id ?? "";
        }
      }

      // A known BF application that never opted into PGI has no BI row to read.
      if (bfAppExists && !biPublicId) {
        await audit({ audience: "staff", tool: "pgi.readiness", args: { application_id: appId }, ok: true, summary: "no_bi_link", userId, sessionId });
        return res.json({
          ok: true,
          result: {
            applicationId: appId,
            biLinked: false,
            readOnly: true,
            blockers: ["This application has no linked PGI / Boreal Risk Management submission."],
          },
        });
      }

      const identForBi = biPublicId || appId;
      const url = `${BI_SERVER_URL.replace(/\/+$/, "")}/api/v1/bi/maya/staff/pgi-readiness`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      let upstream: any = null;
      let upstreamStatus = 0;
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${mintBiMayaServiceJwt()}` },
          body: JSON.stringify({ public_id: identForBi }),
          signal: controller.signal,
        });
        upstreamStatus = resp.status;
        upstream = await resp.json().catch(() => null);
      } finally {
        clearTimeout(timeout);
      }

      if (upstreamStatus < 200 || upstreamStatus >= 300 || !upstream?.ok) {
        const code = upstream?.error ?? `bi_status_${upstreamStatus || "network"}`;
        await audit({ audience: "staff", tool: "pgi.readiness", args: { ident: identForBi }, ok: false, summary: String(code), errorCode: "bi_upstream_error", userId, sessionId });
        return res.status(upstreamStatus === 404 ? 404 : 502).json({ ok: false, error: code });
      }

      const result = { ...upstream.result, biLinked: true, bfApplicationId };
      const missingCount = Array.isArray(result?.missing) ? result.missing.length : 0;
      await audit({ audience: "staff", tool: "pgi.readiness", args: { ident: identForBi }, ok: true, summary: `missing=${missingCount} ready=${result?.carrier?.readyForCarrier}`, userId, sessionId });
      return res.json({ ok: true, result });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "pgi.readiness", args: {}, ok: false, summary: e?.message ?? "error", errorCode: "pgi_readiness_exception", userId, sessionId });
      logError("maya_pgi_readiness_failed", { code: "maya_pgi_readiness_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "pgi_readiness_failed" });
    }
  }),
);

// BF_SERVER_v789_MAYA_SUMMARY_PORTAL - the client app link every resume nudge sends (notifyContact,
// automation application_link, staff-message SMS): CLIENT_URL + /application/:id.
export function clientApplicationUrl(appId: string): string {
  const base = String(process.env.CLIENT_URL ?? "https://client.boreal.financial").replace(/\/$/, "");
  return `${base}/application/${encodeURIComponent(String(appId))}`;
}

// BF_SERVER_MAYA_BATCH_B_STAFF_READS_v1 — four read-only staff endpoints
// (lender-product lookup, contact-360 timeline, call/voicemail triage, deal
// risk flags). Service-JWT gated like the rest of mayaStaff; audits to
// maya_audit. BF-silo data only.
function biStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
function biNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
}

const PRODUCT_TYPE: Record<string, string> = {
  LOC: "Line of credit", LINE_OF_CREDIT: "Line of credit", TERM: "Term loan", TERM_LOAN: "Term loan", EQUIPMENT: "Equipment financing",
  FACTORING: "Invoice factoring", AR: "Accounts receivable financing", ABL: "Asset-based lending", MCA: "Merchant cash advance",
  SBA: "SBA loan", PO: "Purchase order financing", MEDIA: "Media financing", STARTUP: "Startup financing",
};
/** A lender-neutral product name for visitors and clients: its type and country, never the lender's brand. */
export function genericProductName(category: unknown, country: unknown): string {
  const c = String(category ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  const type = PRODUCT_TYPE[c] ?? (c ? c.charAt(0) + c.slice(1).toLowerCase().replace(/_/g, " ") : "Financing");
  const k = String(country ?? "").trim().toUpperCase();
  const where = k === "CA" ? "Canada" : k === "US" ? "United States" : "";
  return where ? `${type} (${where})` : type;
}

// 35. lender.products — search active lender products by category/country/amount.
router.post(
  "/staff/lender-products",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const category = biStr(req.body?.category);
    const country = biStr(req.body?.country);
    const amount = biNum(req.body?.amount);
    const audience = biStr(req.body?.audience);
    // BF_SERVER_MAYA_GENERIC_PRODUCT_NAMES_v1 - lender names only when the caller says it is staff; a missing audience
    // used to count as staff, which is how a website visitor was given a list of lenders.
    const isStaff = audience === "staff";
    try {
      const r = await pool.query(
        `SELECT lp.id::text AS id, lp.name, lp.category, lp.country,
                lp.amount_min, lp.amount_max, lp.interest_min, lp.interest_max,
                lp.rate_type, lp.rate_kind,
                lp.required_documents, l.name AS lender_name
           FROM lender_products lp
           JOIN lenders l ON l.id = lp.lender_id
          WHERE lp.active = true
            AND ($1::text IS NULL OR upper(lp.category) = upper($1))
            AND ($2::text IS NULL OR lp.country = $2)
            AND ($3::numeric IS NULL OR (
                  (lp.amount_min IS NULL OR lp.amount_min <= $3)
              AND (lp.amount_max IS NULL OR lp.amount_max >= $3)))
          ORDER BY l.name, lp.name
          LIMIT 50`,
        [category, country, amount],
      );
      // BF_SERVER_BLOCK_v473_MAYA_RANGES_v1 - the list above is capped at 50 rows and
      // Maya was quoting min/max amounts and rates from that sample, so the limits
      // changed between answers. These ranges are computed over EVERY matching
      // active product, grouped by category and rate kind (APR, monthly and factor
      // rates are never mixed).
      const rr = await pool.query(
        `SELECT upper(coalesce(lp.category, '')) AS category,
                lower(coalesce(lp.rate_kind, '')) AS rate_kind,
                COUNT(*)::int AS product_count,
                MIN(lp.amount_min) AS amount_min,
                MAX(lp.amount_max) AS amount_max,
                MIN(CASE WHEN lp.interest_min ~ '^\\s*[0-9]+(\\.[0-9]+)?\\s*%?\\s*$'
                         THEN regexp_replace(lp.interest_min, '[^0-9.]', '', 'g')::numeric END) AS interest_min,
                MAX(CASE WHEN lp.interest_max ~ '^\\s*[0-9]+(\\.[0-9]+)?\\s*%?\\s*$'
                         THEN regexp_replace(lp.interest_max, '[^0-9.]', '', 'g')::numeric END) AS interest_max
           FROM lender_products lp
           JOIN lenders l ON l.id = lp.lender_id
          WHERE lp.active = true
            AND ($1::text IS NULL OR upper(lp.category) = upper($1))
            AND ($2::text IS NULL OR lp.country = $2)
            AND ($3::numeric IS NULL OR (
                  (lp.amount_min IS NULL OR lp.amount_min <= $3)
              AND (lp.amount_max IS NULL OR lp.amount_max >= $3)))
          GROUP BY 1, 2
          ORDER BY 1, 2`,
        [category, country, amount],
      );
      const ranges = rr.rows.map((g: any) => ({
        category: g.category || null,
        rateKind: g.rate_kind || null,
        productCount: Number(g.product_count ?? 0),
        amountMin: g.amount_min == null ? null : Number(g.amount_min),
        amountMax: g.amount_max == null ? null : Number(g.amount_max),
        interestMin: g.interest_min == null ? null : Number(g.interest_min),
        interestMax: g.interest_max == null ? null : Number(g.interest_max),
      }));
      const totalMatching = ranges.reduce((n: number, g: any) => n + g.productCount, 0);
      const products = r.rows.map((p: any) => ({
        id: p.id,
        // Lender identity (name) is returned ONLY to staff. For visitor/client
        // audiences Maya may describe everything about the product economics but
        // must never know which lender it is, their address, phone, or contracts
        // — Boreal presents these as "our lending partners".
        ...(isStaff ? { lender: p.lender_name } : {}),
        // BF_SERVER_MAYA_GENERIC_PRODUCT_NAMES_v1 (Todd 2026-11-30) - product names often carry the lender's brand
        // ("AccordExpress Line of Credit"), and Maya read one out to a prospect. Outside staff, a product is named by its
        // type and country only.
        product: isStaff ? p.name : genericProductName(p.category, p.country),
        category: p.category ?? null,
        country: p.country ?? null,
        amountMin: p.amount_min ?? null,
        amountMax: p.amount_max ?? null,
        interestMin: p.interest_min ?? null,
        interestMax: p.interest_max ?? null,
        rateType: p.rate_type ?? null,
        rateKind: p.rate_kind ?? null,
        requiredDocuments: p.required_documents ?? null,
      }));
      const summary = totalMatching
        ? `${totalMatching} matching lender product(s)` + (totalMatching > products.length ? ` (listing ${products.length}).` : ".") + " Quote amount and rate limits from ranges, which cover every matching product - never from the listed sample."
        : "No active lender products match those filters.";
      await audit({ audience: "staff", tool: "lender.products", args: { category, country, amount }, ok: true, summary, userId: biStr(req.body?.user_id), sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, products, ranges, totalMatching, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "lender.products", args: { category, country, amount }, ok: false, summary: e?.message ?? "error", errorCode: "lender_products_exception" });
      logError("maya_lender_products_failed", { code: "maya_lender_products_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "lender_products_failed" });
    }
  }),
);

// 37. contact.timeline — UNION of call_events + communications_messages for a contact.
router.post(
  "/staff/contact-timeline",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const contactId = biStr(req.body?.contact_id);
    const silo = biStr(req.body?.silo);
    const limit = Math.min(biNum(req.body?.limit) ?? 25, 100);
    if (!contactId) return res.status(400).json({ ok: false, error: "contact_id_required" });
    try {
      const r = await pool.query(
        `SELECT kind, subtype, direction, created_at, from_number, to_number, body FROM (
            SELECT 'call' AS kind, event_type AS subtype, direction, created_at,
                   from_number, to_number, NULL::text AS body
              FROM call_events
             WHERE contact_id::text = $1 AND ($2::text IS NULL OR silo = $2)
            UNION ALL
            SELECT 'message' AS kind, type AS subtype, direction, created_at,
                   NULL::text AS from_number, NULL::text AS to_number, body
              FROM communications_messages
             WHERE contact_id::text = $1
         ) t
         ORDER BY created_at DESC
         LIMIT $3`,
        [contactId, silo, limit],
      );
      const events = r.rows.map((e: any) => ({ kind: e.kind, type: e.subtype ?? null, direction: e.direction ?? null, at: e.created_at, from: e.from_number ?? null, to: e.to_number ?? null, body: e.body ?? null }));
      const summary = events.length ? `${events.length} recent activity item(s).` : "No recent calls or messages for this contact.";
      await audit({ audience: "staff", tool: "contact.timeline", args: { contact_id: contactId, silo }, ok: true, summary, userId: biStr(req.body?.user_id), sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, events, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "contact.timeline", args: { contact_id: contactId, silo }, ok: false, summary: e?.message ?? "error", errorCode: "contact_timeline_exception" });
      logError("maya_contact_timeline_failed", { code: "maya_contact_timeline_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "contact_timeline_failed" });
    }
  }),
);

// 42. call.triage — recent voicemails + missed calls needing follow-up.
router.post(
  "/staff/call-triage",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const silo = biStr(req.body?.silo);
    const limit = Math.min(biNum(req.body?.limit) ?? 15, 50);
    try {
      const vm = await pool.query(`SELECT id::text AS id, call_sid, recording_url, created_at FROM voicemails ORDER BY created_at DESC LIMIT $1`, [limit]);
      const missed = await pool.query(
        `SELECT id::text AS id, contact_id::text AS contact_id, from_number, to_number, created_at
           FROM call_events
          WHERE event_type = 'call.missed' AND ($1::text IS NULL OR silo = $1)
          ORDER BY created_at DESC LIMIT $2`,
        [silo, limit],
      );
      const voicemails = vm.rows.map((v: any) => ({ id: v.id, callSid: v.call_sid, recordingUrl: v.recording_url, at: v.created_at }));
      const missedCalls = missed.rows.map((m: any) => ({ id: m.id, contactId: m.contact_id, from: m.from_number, to: m.to_number, at: m.created_at }));
      const summary = `${voicemails.length} voicemail(s) and ${missedCalls.length} missed call(s) awaiting follow-up.`;
      await audit({ audience: "staff", tool: "call.triage", args: { silo }, ok: true, summary, userId: biStr(req.body?.user_id), sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, voicemails, missedCalls, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "call.triage", args: { silo }, ok: false, summary: e?.message ?? "error", errorCode: "call_triage_exception" });
      logError("maya_call_triage_failed", { code: "maya_call_triage_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "call_triage_failed" });
    }
  }),
);

// 45. application.risk_flags — lightweight read-only risk flags for a deal.
router.post(
  "/staff/risk-flags",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const appId = biStr(req.body?.application_id);
    if (!appId) return res.status(400).json({ ok: false, error: "application_id_required" });
    try {
      const ar = await pool.query(`SELECT id::text AS id, name, pipeline_state, status, requested_amount, product_type, updated_at FROM applications WHERE id::text = $1 LIMIT 1`, [appId]);
      const app = ar.rows[0];
      if (!app) return res.status(404).json({ ok: false, error: "not_found" });
      const dr = await mayaDocRows(appId, "staff") /* BF_SERVER_BLOCK_v492 */;
      const missing = dr.rows.filter((r: any) => String(r.status) !== "accepted").map((r: any) => r.document_category).filter(Boolean);
      const flags: string[] = [];
      const amount = biNum(app.requested_amount);
      if (missing.length) flags.push(`${missing.length} document(s) outstanding: ${missing.join(", ")}`);
      if (amount != null && amount >= 1000000) flags.push("Large request (≥ $1M) — extra scrutiny.");
      const updated = app.updated_at ? new Date(app.updated_at).getTime() : null;
      const stale = updated != null && Date.now() - updated > 14 * 864e5 && !/funded|declined|closed/i.test(String(app.pipeline_state ?? app.status ?? ""));
      if (stale) flags.push("No activity in 14+ days — at risk of going cold.");
      const summary = flags.length ? `${flags.length} risk flag(s): ${flags.join("; ")}` : "No notable risk flags on this deal.";
      await audit({ audience: "staff", tool: "application.risk_flags", args: { application_id: appId }, ok: true, summary, userId: biStr(req.body?.user_id), sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, applicationId: app.id, stage: app.pipeline_state ?? app.status ?? null, flags, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "application.risk_flags", args: { application_id: appId }, ok: false, summary: e?.message ?? "error", errorCode: "risk_flags_exception" });
      logError("maya_risk_flags_failed", { code: "maya_risk_flags_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "risk_flags_failed" });
    }
  }),
);

// BF_SERVER_MAYA_BATCH_B2_STAFF_READS_v1 — five read-only staff endpoints
// (banking summary, credit-summary readout, contact notes, missing-doc request
// draft, daily briefing). Service-JWT gated; audits to maya_audit. BF silo.
function b2Str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
function b2Num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
}

// 28. banking.summary — latest banking-analysis metrics for a deal.
router.post(
  "/staff/banking-summary",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const appId = b2Str(req.body?.application_id);
    if (!appId) return res.status(400).json({ ok: false, error: "application_id_required" });
    try {
      const appRow = await pool.query(
        `SELECT banking_completed_at,
                COALESCE((metadata->>'banking_auto_skip')::boolean, false) AS banking_auto_skip
           FROM applications WHERE id::text = $1 LIMIT 1`,
        [appId],
      );
      if (appRow.rowCount === 0) return res.status(404).json({ ok: false, error: "not_found" });
      if (appRow.rows[0].banking_auto_skip) {
        await audit({ audience: "staff", tool: "banking.summary", args: { application_id: appId }, ok: true, summary: "auto_skip" });
        return res.json({ ok: true, applicationId: appId, available: false, summary: "Banking analysis was skipped — no bank statements were found on this application." });
      }
      const r = await pool.query(
        `SELECT total_avg_monthly_deposits, average_daily_balance, total_deposits,
                total_withdrawals, average_monthly_nsfs, months_profitable_numerator,
                months_profitable_denominator, period_start, period_end, months_detected, status, updated_at
           FROM banking_analyses
          WHERE application_id::text = $1
          ORDER BY updated_at DESC LIMIT 1`,
        [appId],
      );
      if (r.rowCount === 0) {
        await audit({ audience: "staff", tool: "banking.summary", args: { application_id: appId }, ok: true, summary: "waiting" });
        return res.json({ ok: true, applicationId: appId, available: false, summary: "No banking analysis yet — still waiting on or processing bank statements." });
      }
      const b = r.rows[0];
      const metrics = {
        avgMonthlyDeposits: b.total_avg_monthly_deposits ?? null,
        averageDailyBalance: b.average_daily_balance ?? null,
        totalDeposits: b.total_deposits ?? null,
        totalWithdrawals: b.total_withdrawals ?? null,
        avgMonthlyNSFs: b.average_monthly_nsfs ?? null,
        monthsProfitable: b.months_profitable_numerator != null && b.months_profitable_denominator != null ? `${b.months_profitable_numerator}/${b.months_profitable_denominator}` : null,
        periodStart: b.period_start ?? null,
        periodEnd: b.period_end ?? null,
        monthsDetected: b.months_detected ?? null,
        status: b.status ?? null,
      };
      const summary = `Banking: avg monthly deposits ${metrics.avgMonthlyDeposits ?? "n/a"}, avg daily balance ${metrics.averageDailyBalance ?? "n/a"}, avg monthly NSFs ${metrics.avgMonthlyNSFs ?? "n/a"}${metrics.monthsProfitable ? `, profitable ${metrics.monthsProfitable} months` : ""} over ${metrics.monthsDetected ?? "?"} month(s).`;
      await audit({ audience: "staff", tool: "banking.summary", args: { application_id: appId }, ok: true, summary: `nsf=${metrics.avgMonthlyNSFs ?? "?"}` });
      return res.json({ ok: true, applicationId: appId, available: true, metrics, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "banking.summary", args: { application_id: appId }, ok: false, summary: e?.message ?? "error", errorCode: "banking_summary_exception" });
      logError("maya_banking_summary_failed", { code: "maya_banking_summary_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "banking_summary_failed" });
    }
  }),
);

// 30. credit.summary — read existing credit summary (never regenerates).
router.post(
  "/staff/credit-summary",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const appId = b2Str(req.body?.application_id);
    if (!appId) return res.status(400).json({ ok: false, error: "application_id_required" });
    try {
      const r = await pool.query(
        `SELECT sections, status, version, updated_at
           FROM credit_summaries WHERE application_id::text = $1
          ORDER BY updated_at DESC LIMIT 1`,
        [appId],
      );
      if (r.rowCount === 0) {
        await audit({ audience: "staff", tool: "credit.summary", args: { application_id: appId }, ok: true, summary: "none" });
        return res.json({ ok: true, applicationId: appId, available: false, summary: "No credit summary has been generated for this deal yet." });
      }
      const row = r.rows[0];
      const sections = row.sections && typeof row.sections === "object" ? row.sections : {};
      const sectionReadout: Record<string, string> = {};
      for (const [key, val] of Object.entries(sections as Record<string, unknown>)) {
        let text = "";
        if (typeof val === "string") text = val;
        else if (val && typeof val === "object") {
          const narrative = (val as any).narrative ?? (val as any).text ?? (val as any).content;
          if (typeof narrative === "string") text = narrative;
          else text = JSON.stringify(val);
        }
        if (text.trim()) sectionReadout[key] = text.trim().slice(0, 400);
      }
      const summary = `Credit summary (status: ${row.status ?? "draft"}, v${row.version ?? 1}) with section(s): ${Object.keys(sectionReadout).join(", ") || "none populated"}.`;
      await audit({ audience: "staff", tool: "credit.summary", args: { application_id: appId }, ok: true, summary: `status=${row.status}` });
      return res.json({ ok: true, applicationId: appId, available: true, status: row.status ?? null, version: row.version ?? null, sections: sectionReadout, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "credit.summary", args: { application_id: appId }, ok: false, summary: e?.message ?? "error", errorCode: "credit_summary_exception" });
      logError("maya_credit_summary_failed", { code: "maya_credit_summary_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "credit_summary_failed" });
    }
  }),
);

// 31. notes.read — recent CRM notes for a contact (and/or company).
router.post(
  "/staff/notes-read",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const contactId = b2Str(req.body?.contact_id);
    const companyId = b2Str(req.body?.company_id);
    const silo = b2Str(req.body?.silo);
    const limit = Math.min(b2Num(req.body?.limit) ?? 20, 100);
    if (!contactId && !companyId) return res.status(400).json({ ok: false, error: "contact_id_or_company_id_required" });
    try {
      const r = await pool.query(
        `SELECT id::text AS id, body, owner_id::text AS owner_id, created_at
           FROM crm_notes
          WHERE ($1::uuid IS NULL OR contact_id = $1::uuid)
            AND ($2::uuid IS NULL OR company_id = $2::uuid)
            AND ($3::text IS NULL OR silo = $3)
          ORDER BY created_at DESC LIMIT $4`,
        [contactId, companyId, silo, limit],
      );
      const notes = r.rows.map((nr: any) => ({ id: nr.id, body: typeof nr.body === "string" ? nr.body.slice(0, 600) : "", ownerId: nr.owner_id ?? null, at: nr.created_at }));
      const summary = notes.length ? `${notes.length} note(s), most recent first.` : "No notes on file for this contact.";
      await audit({ audience: "staff", tool: "notes.read", args: { contact_id: contactId, company_id: companyId, silo }, ok: true, summary });
      return res.json({ ok: true, notes, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "notes.read", args: { contact_id: contactId, company_id: companyId, silo }, ok: false, summary: e?.message ?? "error", errorCode: "notes_read_exception" });
      logError("maya_notes_read_failed", { code: "maya_notes_read_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "notes_read_failed" });
    }
  }),
);

// 32. docs.request_draft — draft (NOT send) a missing-document request message.
router.post(
  "/staff/docs-request-draft", externalTool,
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const appId = b2Str(req.body?.application_id);
    if (!appId) return res.status(400).json({ ok: false, error: "application_id_required" });
    try {
      const ar = await pool.query(
        `SELECT a.name AS app_name, c.name AS applicant_name
           FROM applications a
           LEFT JOIN application_contacts ac ON ac.application_id = a.id AND ac.role = 'applicant'
           LEFT JOIN contacts c ON c.id = ac.contact_id
          WHERE a.id::text = $1 LIMIT 1`,
        [appId],
      );
      if (ar.rowCount === 0) return res.status(404).json({ ok: false, error: "not_found" });
      const applicantName = b2Str(ar.rows[0].applicant_name) ?? "there";
      const dr = { rows: (await mayaDocRows(appId, "client")).rows.filter((r) => r.status === "missing" || r.status === "rejected") } /* BF_SERVER_BLOCK_v492 + BF_SERVER_MAYA_FACTS_v803 */;
      const missing = dr.rows.map((r: any) => r.document_category).filter(Boolean);
      if (!missing.length) {
        await audit({ audience: "staff", tool: "docs.request_draft", args: { application_id: appId }, ok: true, summary: "nothing_missing" });
        return res.json({ ok: true, applicationId: appId, missing: [], draft: null, summary: "All required documents are in — nothing to request." });
      }
      const draft = `Hi ${applicantName.split(" ")[0]}, to keep your Boreal application moving we still need: ${missing.join(", ")}. You can upload them any time in your application — reply here if you have any questions. Thanks!`;
      await audit({ audience: "staff", tool: "docs.request_draft", args: { application_id: appId }, ok: true, summary: `missing=${missing.length}` });
      return res.json({ ok: true, applicationId: appId, missing, draft, summary: `Drafted a request for ${missing.length} document(s). Review and send manually — Maya does not send it.` });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "docs.request_draft", args: { application_id: appId }, ok: false, summary: e?.message ?? "error", errorCode: "docs_request_draft_exception" });
      logError("maya_docs_request_draft_failed", { code: "maya_docs_request_draft_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "docs_request_draft_failed" });
    }
  }),
);

// 43. daily.briefing — what needs staff attention right now (silo-scoped).
// BF_SERVER_SUGGESTED_NEXT_ACTIONS_v207
// Sits beside daily-briefing and shares its auth. The briefing counts; this names
// the file and the action.
router.post(
  "/staff/next-actions",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const silo = b2Str(req.body?.silo) ?? "BF";
    const limit = Number(req.body?.limit ?? 25);
    const { buildNextActions } = await import("../services/nextActions.js");
    const actions = await buildNextActions(silo, Number.isFinite(limit) ? limit : 25);
    await audit({
      audience: "staff",
      tool: "staff.next_actions",
      args: { silo },
      ok: true,
      summary: `${actions.length} suggested action(s)`,
    });
    return res.json({ ok: true, silo, actions });
  }),
);

router.post(
  "/staff/daily-briefing",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const silo = b2Str(req.body?.silo) ?? "BF";
    try {
      const num = async (sql: string, params: unknown[] = []): Promise<number> =>
        pool.query(sql, params).then((r) => Number((r.rows[0] as { n?: unknown })?.n ?? 0) || 0).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/mayaStaff.ts:1159", 0));
      const sp: unknown[] = [silo];
      const [
        newAppsToday, submittedToday, dealsAwaitingDocs, staleDeals,
        inboundSmsToday, inboundEmailsToday, chatsToday, recentNotes,
        openCrmTasks, openAppTasks, recentVoicemails, recentMissedCalls,
      ] = await Promise.all([
        num(`SELECT COUNT(*)::int AS n FROM applications WHERE ($1::text IS NULL OR silo = $1) AND created_at >= date_trunc('day', now())`, sp),
        num(`SELECT COUNT(*)::int AS n FROM applications WHERE ($1::text IS NULL OR silo = $1) AND submitted_at >= date_trunc('day', now())`, sp),
        // BF_SERVER_BLOCK_v493 - active deals in Documents Required, or with uploads awaiting review.
        num(`SELECT COUNT(DISTINCT a.id)::int AS n FROM applications a
              WHERE ($1::text IS NULL OR a.silo = $1)
                AND COALESCE(a.pipeline_state, a.status, '') !~* 'funded|declined|closed|rejected|draft'
                AND (a.pipeline_state = 'Documents Required'
                     OR EXISTS (SELECT 1 FROM documents d WHERE d.application_id = a.id
                                 AND lower(COALESCE(d.status, '')) NOT IN ('accepted', 'rejected')))`, sp),
        num(`SELECT COUNT(*)::int AS n FROM applications a WHERE ($1::text IS NULL OR a.silo = $1) AND a.updated_at < now() - interval '14 days' AND COALESCE(a.pipeline_state, a.status, '') !~* 'funded|declined|closed'`, sp),
        num(`SELECT COUNT(*)::int AS n FROM communications_messages WHERE ($1::text IS NULL OR silo = $1) AND lower(COALESCE(type, '')) = 'sms' AND lower(COALESCE(direction, '')) = 'inbound' AND created_at >= date_trunc('day', now())`, sp),
        num(`SELECT COUNT(*)::int AS n FROM communications_messages WHERE ($1::text IS NULL OR silo = $1) AND lower(COALESCE(type, '')) = 'email' AND lower(COALESCE(direction, '')) = 'inbound' AND created_at >= date_trunc('day', now())`, sp),
        num(`SELECT COUNT(*)::int AS n FROM communications_messages WHERE ($1::text IS NULL OR silo = $1) AND lower(COALESCE(type, '')) IN ('chat', 'message') AND lower(COALESCE(direction, '')) = 'inbound' AND created_at >= date_trunc('day', now())`, sp),
        num(`SELECT COUNT(*)::int AS n FROM crm_notes WHERE ($1::text IS NULL OR silo = $1) AND created_at >= date_trunc('day', now())`, sp),
        num(`SELECT COUNT(*)::int AS n FROM tasks WHERE ($1::text IS NULL OR silo = $1) AND deleted_at IS NULL AND status NOT IN ('COMPLETED', 'DEFERRED')`, sp), // BF_SERVER_MAYA_FACTS_v803 - crm_tasks is retired; tasks is the live table
        num(`SELECT COUNT(*)::int AS n FROM application_tasks t JOIN applications a ON a.id = t.application_id WHERE ($1::text IS NULL OR a.silo = $1) AND t.completed_at IS NULL`, sp),
        num(`SELECT COUNT(*)::int AS n FROM voicemails WHERE created_at > now() - interval '2 days'`),
        num(`SELECT COUNT(*)::int AS n FROM call_events WHERE event_type = 'call.missed' AND ($1::text IS NULL OR silo = $1) AND occurred_at > now() - interval '2 days'`, sp), // BF_SERVER_MAYA_FACTS_v803 - call_events has occurred_at, not created_at
      ]);
      const counts = {
        newAppsToday, submittedToday, dealsAwaitingDocs, staleDeals,
        inboundSmsToday, inboundEmailsToday, chatsToday, recentNotes,
        openTasks: openCrmTasks + openAppTasks, recentVoicemails, recentMissedCalls,
      };
      const parts: string[] = [];
      if (counts.newAppsToday) parts.push(`${counts.newAppsToday} new application(s) today`);
      if (counts.submittedToday) parts.push(`${counts.submittedToday} submitted today`);
      if (counts.dealsAwaitingDocs) parts.push(`${counts.dealsAwaitingDocs} deal(s) waiting on documents`);
      if (counts.staleDeals) parts.push(`${counts.staleDeals} stale deal(s) (14+ days quiet)`);
      if (counts.inboundSmsToday) parts.push(`${counts.inboundSmsToday} inbound SMS today`);
      if (counts.inboundEmailsToday) parts.push(`${counts.inboundEmailsToday} inbound email(s) today`);
      if (counts.chatsToday) parts.push(`${counts.chatsToday} new chat message(s) today`);
      if (counts.recentNotes) parts.push(`${counts.recentNotes} note(s) added today`);
      if (counts.openTasks) parts.push(`${counts.openTasks} open task(s)`);
      if (counts.recentVoicemails) parts.push(`${counts.recentVoicemails} recent voicemail(s)`);
      if (counts.recentMissedCalls) parts.push(`${counts.recentMissedCalls} recent missed call(s)`);
      const summary = parts.length
        ? `Here is your day in ${silo}: ${parts.join("; ")}.`
        : `Nothing outstanding in ${silo} right now — you are clear.`;
      await audit({ audience: "staff", tool: "daily.briefing", args: { silo }, ok: true, summary });
      return res.json({ ok: true, silo, counts, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "daily.briefing", args: { silo }, ok: false, summary: e?.message ?? "error", errorCode: "daily_briefing_exception" });
      logError("maya_daily_briefing_failed", { code: "maya_daily_briefing_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "daily_briefing_failed" });
    }
  }),
);

// BF_SERVER_MAYA_CLIENT_HISTORY_v1 — resolve a signed-in client's own
// application(s) by phone so Maya "knows them" without an application_id.
function myAppStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
router.post(
  "/staff/applications-by-phone",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const phone = myAppStr(req.body?.phone);
    const phone10 = phone ? phone.replace(/[^0-9]/g, "").slice(-10) : "";
    if (phone10.length < 10) {
      return res.json({ ok: true, applications: [], summary: "I don't have a valid phone number on file to look you up." });
    }
    try {
      const r = await pool.query(
        `SELECT a.id::text AS id, a.name, a.pipeline_state, a.status,
                a.requested_amount, a.product_type, a.updated_at,
                c.name AS contact_name, c.first_name, c.company_name, c.dob, c.email,
                -- BF_SERVER_FIND_MINE_PAYLOAD_v437 - phone and location were never
                -- selected, so Maya truthfully said she could not retrieve them.
                c.phone AS contact_phone,
                -- contacts stores these as address_city / address_state.
                COALESCE(c.address_city, a.metadata->>'city',
                         a.metadata->'kyc'->>'city',
                         a.metadata->'formData'->'kyc'->>'city') AS contact_city,
                COALESCE(c.address_state, a.metadata->>'province',
                         a.metadata->'kyc'->>'province',
                         a.metadata->'formData'->'kyc'->>'businessLocation') AS contact_region,
                COALESCE(a.metadata->>'industry', a.metadata->'kyc'->>'industry',
                         a.metadata->'formData'->'kyc'->>'industry') AS industry,
                COALESCE(a.metadata->>'yearsInBusiness', a.metadata->>'years_in_business',
                         a.metadata->'kyc'->>'yearsInBusiness',
                         a.metadata->'formData'->'kyc'->>'yearsInBusiness') AS years_in_business,
                COALESCE(a.metadata->>'annualRevenue', a.metadata->>'revenueLast12Months',
                         a.metadata->'kyc'->>'annualRevenue',
                         a.metadata->'formData'->'kyc'->>'annualRevenue') AS annual_revenue,
                -- BF_SERVER_MAYA_KNOWS_CLIENT_v779 - dates, and everything the client typed about their business and
                -- themselves (home address, date of birth, title, ownership), so Maya can answer "what do you have on me".
                a.created_at, a.submitted_at, a.metadata->'business' AS business_md, a.metadata->'applicant' AS applicant_md,
                a.metadata AS metadata_full, a.signnow_app_signed_at, a.funded_at -- BF_SERVER_MAYA_SEES_PORTAL_v782
           FROM applications a
           JOIN contacts c ON c.id = a.contact_id
          WHERE right(regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g'), 10) = $1
          ORDER BY a.updated_at DESC
          LIMIT 10`,
        [phone10],
      );
      // BF_SERVER_MAYA_PROFILE_ENRICH_v1 - include the caller's known profile and
      // per-application business details so client Maya can answer identity questions.
      const applications = r.rows.map((a: any) => ({
        id: a.id, name: a.name ?? null,
        shortId: String(a.id).slice(-4).toUpperCase(), // BF_SERVER_MAYA_FACTS_v803 - the "#61AE" the client sees in the app
        businessName: a.name ?? null, // BF_SERVER_BLOCK_v489
        stage: a.pipeline_state ?? a.status ?? null, status: a.status ?? null,
        requestedAmount: a.requested_amount ?? null, productType: a.product_type ?? null,
        updatedAt: a.updated_at,
        industry: a.industry ?? null,
        yearsInBusiness: a.years_in_business ?? null,
        annualRevenue: a.annual_revenue ?? null,
        // BF_SERVER_MAYA_KNOWS_CLIENT_v779
        startedAt: a.created_at ?? null,
        submittedAt: a.submitted_at ?? null,
        // BF_SERVER_MAYA_SEES_PORTAL_v782 - resolved exactly like the staff portal's Application tab.
        ...(() => {
          const p = applicationProfileFromMetadata(a.metadata_full);
          const m = mergedProfileFromMetadata(a.metadata_full);
          return {
            business: mayaSafeFields(m.business) ?? mayaSafeFields(a.business_md),
            owner: mayaSafeFields(m.applicant) ?? mayaSafeFields(a.applicant_md),
            financialProfile: mayaSafeFields(m.financial),
            otherOwners: (p.owners ?? []).map((o: any) => mayaSafeFields(o)).filter(Boolean),
            productCategory: p.productCategory,
          };
        })(),
        signed: Boolean(a.signnow_app_signed_at),
        fundedAt: a.funded_at ?? null,
      }));
      // v437 - the duplicate-contact problem: an application attaches to ONE of
      // several contact rows sharing this phone, and only some carry the number.
      // When the joined query finds nothing, fall back to the contact itself so
      // Maya says "I found you, no application yet" instead of denying a client
      // who has a live application on a sibling contact row.
      let first = r.rows[0] as any | undefined;
      if (!first) {
        const cr = await pool.query(
          `SELECT name AS contact_name, first_name, company_name, dob, email,
                  phone AS contact_phone, address_city AS contact_city,
                  address_state AS contact_region
             FROM contacts
            WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = $1
            ORDER BY updated_at DESC NULLS LAST
            LIMIT 1`,
          [phone10],
        );
        first = cr.rows[0] as any | undefined;
      }
      const contact = first ? {
        contactName: first.contact_name ?? null,
        firstName: first.first_name ?? null,
        // BF_SERVER_BLOCK_v489_MAYA_ONE_NAME - one business name: the most recent
        // application's, falling back to the CRM contact's company only when the
        // client has no application yet.
        companyName: (applications[0]?.businessName ?? null) || (first.company_name ?? null),
        dob: first.dob ?? (applications[0]?.owner?.dob as string | undefined) ?? null, // BF_SERVER_MAYA_KNOWS_CLIENT_v779 - date of birth typed in the application
        email: first.email ?? null,
        phone: first.contact_phone ?? null,
        city: first.contact_city ?? null,
        region: first.contact_region ?? null,
        // BF_SERVER_MAYA_KNOWS_CLIENT_v779 - home address from the most recent application
        homeAddress: applications[0]?.owner ? [applications[0].owner.street, applications[0].owner.city, applications[0].owner.state, applications[0].owner.zip].filter(Boolean).join(", ") || null : null,
      } : null;
      let latestDocs: { total: number; missing: string[]; documents?: Array<{ category: string; status: string }> } | null = null;
      let offers: Array<{ lender: string | null; amount: number | null; term: string | null; rate: string | null; status: string | null; expires: string | null }> = [];
      if (applications.length) {
        const dr = await mayaDocRows(String(applications[0].id), "client") /* BF_SERVER_BLOCK_v492 */;
        const missing = dr.rows.filter((x: any) => x.status === "missing" || x.status === "rejected").map((x: any) => x.document_category).filter(Boolean); // BF_SERVER_MAYA_FACTS_v803
        // BF_SERVER_MAYA_SEES_PORTAL_v782 - every document and its status, and the offers, as staff see them.
        latestDocs = { total: dr.rows.length, missing, documents: dr.rows.map((x: any) => ({ category: x.document_category, status: x.status })) };
        // BF_SERVER_MAYA_FACTS_v803 - each application's own document list (requirements differ by amount, product and country).
        for (const app of applications.slice(0, 5)) {
          const d2 = app.id === applications[0].id ? dr : await mayaDocRows(String(app.id), "client");
          (app as any).documents = { missing: d2.rows.filter((x: any) => x.status === "missing" || x.status === "rejected").map((x: any) => x.document_category),
            received: d2.rows.filter((x: any) => x.status === "received").map((x: any) => x.document_category),
            accepted: d2.rows.filter((x: any) => x.status === "accepted").map((x: any) => x.document_category) };
        }
        const or = await pool.query(
          `SELECT lender_name, amount, term, rate_factor, status, expiry_date FROM offers
            WHERE application_id = $1 AND COALESCE(is_archived, false) = false ORDER BY created_at DESC LIMIT 10`,
          [String(applications[0].id)],
        ).catch((err: unknown) => { console.warn("[maya] offers lookup failed", err instanceof Error ? err.message : String(err)); return { rows: [] as any[] }; });
        offers = or.rows.map((o: any) => ({ lender: o.lender_name ?? null, amount: o.amount === null ? null : Number(o.amount), term: o.term ?? null, rate: o.rate_factor ?? null, status: o.status ?? null, expires: o.expiry_date ?? null }));
      }
      const summary = applications.length
        ? `Found ${applications.length} application(s). Most recent: "${applications[0].name ?? "your application"}" at stage "${applications[0].stage ?? "in progress"}". Refer to the business as "${applications[0].businessName ?? applications[0].name ?? "your business"}" and use this stage - do not describe the stage any other way.`
        : "No applications found for that phone number yet — they may be just getting started.";
      await audit({ audience: "client", tool: "application.find_mine", args: { phone10 }, ok: true, summary: `${applications.length} apps`, userId: myAppStr(req.body?.user_id), sessionId: myAppStr(req.body?.session_id) });
      return res.json({ ok: true, contactName: contact?.contactName ?? null, contact, applications, latestDocs, offers, summary }); // BF_SERVER_MAYA_SEES_PORTAL_v782 - offers
    } catch (e: any) {
      await audit({ audience: "client", tool: "application.find_mine", args: { phone10 }, ok: false, summary: e?.message ?? "error", errorCode: "applications_by_phone_exception" });
      logError("maya_applications_by_phone_failed", { code: "maya_applications_by_phone_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "applications_by_phone_failed" });
    }
  }),
);

// BF_SERVER_MAYA_CRM_TOOLS_v1 - staff Maya CRM read+act (notes + tasks).
router.post(
  "/staff/crm-notes",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const contactId = biStr(req.body?.contact_id);
    if (!contactId) return res.status(400).json({ ok: false, error: "contact_id_required" });
    try {
      const r = await pool.query(
        `SELECT n.id::text AS id, n.body, n.created_at,
                NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), '') AS owner_name
           FROM crm_notes n LEFT JOIN users u ON u.id = n.owner_id
          WHERE n.contact_id::text = $1 ORDER BY n.created_at DESC LIMIT 50`,
        [contactId],
      );
      const notes = r.rows.map((x: any) => ({ id: x.id, body: x.body, at: x.created_at, owner: x.owner_name ?? null }));
      const summary = notes.length ? `${notes.length} note(s) for this contact.` : "No notes for this contact.";
      await audit({ audience: "staff", tool: "crm.notes", args: { contact_id: contactId }, ok: true, summary, sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, notes, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "crm.notes", args: { contact_id: contactId }, ok: false, summary: e?.message ?? "error", errorCode: "crm_notes_exception" });
      logError("maya_crm_notes_failed", { code: "maya_crm_notes_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "crm_notes_failed" });
    }
  }),
);

router.post(
  "/staff/crm-add-note",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const contactId = biStr(req.body?.contact_id);
    const noteBody = biStr(req.body?.body);
    // BF_SERVER_LENDER_SILO_v449 - coalesce(silo,'BF') below because a lender
    // row inserted before anyone assigns a silo must still be counted. A NULL
    // silently dropped every lender from the staff count for months.
    const silo = biStr(req.body?.silo) ?? "BF";
    if (!contactId || !noteBody) return res.status(400).json({ ok: false, error: "contact_id_and_body_required" });
    try {
      const mentions = await parseAndResolveMentions(noteBody);
      const r = await pool.query(
        `INSERT INTO crm_notes (body, owner_id, contact_id, company_id, silo, mentions)
         VALUES ($1, NULL, $2, NULL, $3, $4) RETURNING id::text AS id`,
        [noteBody, contactId, silo, mentions],
      );
      const summary = "Note added to the contact.";
      await audit({ audience: "staff", tool: "crm.add_note", args: { contact_id: contactId }, ok: true, summary, sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, id: r.rows?.[0]?.id ?? null, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "crm.add_note", args: { contact_id: contactId }, ok: false, summary: e?.message ?? "error", errorCode: "crm_add_note_exception" });
      logError("maya_crm_add_note_failed", { code: "maya_crm_add_note_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "crm_add_note_failed" });
    }
  }),
);

router.post(
  "/staff/crm-tasks",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const contactId = biStr(req.body?.contact_id);
    if (!contactId) return res.status(400).json({ ok: false, error: "contact_id_required" });
    try {
      // BF_SERVER_v789_MAYA_TASKS_ON_TASKS - reads the unified tasks table; status/priority are
      // mapped back to the lowercase values Maya already understands (open|done, none|low|medium|high).
      const taskSilo = biStr(req.body?.silo)?.toUpperCase() ?? null;
      const r = await pool.query(
        `SELECT t.id::text AS id, t.title,
                CASE t.status WHEN 'COMPLETED' THEN 'done' ELSE 'open' END AS status,
                lower(t.priority) AS priority, t.due_at,
                NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), '') AS assignee_name
           FROM tasks t LEFT JOIN users u ON u.id = t.assignee_user_id
          WHERE t.contact_id::text = $1 AND t.deleted_at IS NULL
            AND ($2::text IS NULL OR t.silo = $2::text)
          ORDER BY COALESCE(t.due_at, t.created_at) DESC LIMIT 50`,
        [contactId, taskSilo],
      );
      const tasks = r.rows.map((x: any) => ({ id: x.id, title: x.title, status: x.status ?? null, priority: x.priority ?? null, dueAt: x.due_at ?? null, assignee: x.assignee_name ?? null }));
      const summary = tasks.length ? `${tasks.length} task(s) for this contact.` : "No tasks for this contact.";
      await audit({ audience: "staff", tool: "crm.tasks", args: { contact_id: contactId }, ok: true, summary, sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, tasks, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "crm.tasks", args: { contact_id: contactId }, ok: false, summary: e?.message ?? "error", errorCode: "crm_tasks_exception" });
      logError("maya_crm_tasks_failed", { code: "maya_crm_tasks_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "crm_tasks_failed" });
    }
  }),
);

router.post(
  "/staff/crm-create-task",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const contactId = biStr(req.body?.contact_id);
    const title = biStr(req.body?.title);
    // BF_SERVER_v789_MAYA_TASKS_ON_TASKS - writes the unified tasks table with UPPERCASE values
    // that pass its CHECKs. assignee_user_id is NOT NULL: the staff user Maya acts for, else the
    // contact's owner; with neither the task cannot be created.
    const siloRaw = (biStr(req.body?.silo) ?? "BF").toUpperCase();
    const silo = siloRaw === "BI" || siloRaw === "SLF" || siloRaw === "KS" ? siloRaw : "BF"; // BF_SERVER_v850_KS_CRM
    const dueAt = biStr(req.body?.due_at);
    const priorityRaw = (biStr(req.body?.priority) ?? "none").toUpperCase();
    const priority = ["LOW", "MEDIUM", "HIGH"].includes(priorityRaw) ? priorityRaw : "NONE";
    const notes = biStr(req.body?.notes);
    const staffUserId = biStr(req.body?.staff_user_id) ?? biStr(req.body?.user_id);
    if (!contactId || !title) return res.status(400).json({ ok: false, error: "contact_id_and_title_required" });
    try {
      const r = await pool.query(
        `INSERT INTO tasks
           (silo, title, body, type, status, priority, due_at, assignee_user_id, contact_id, created_by, source)
         SELECT $1, $2, $3, 'TODO', 'NOT_STARTED', $4, $5::timestamptz, a.assignee, c.id, s.id, 'API'
           FROM contacts c
           LEFT JOIN users s ON s.id::text = $7::text
           CROSS JOIN LATERAL (SELECT COALESCE(s.id, c.owner_id) AS assignee) a
          WHERE c.id::text = $6::text AND a.assignee IS NOT NULL
         RETURNING id::text AS id`,
        [silo, title, notes ?? null, priority, dueAt ?? null, contactId, staffUserId ?? null],
      );
      if (!r.rows?.[0]) {
        await audit({ audience: "staff", tool: "crm.create_task", args: { contact_id: contactId }, ok: false, summary: "no assignee", errorCode: "crm_create_task_no_assignee" });
        return res.status(400).json({ ok: false, error: "assignee_required" });
      }
      const summary = "Task created for the contact.";
      await audit({ audience: "staff", tool: "crm.create_task", args: { contact_id: contactId, title }, ok: true, summary, sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, id: r.rows?.[0]?.id ?? null, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "crm.create_task", args: { contact_id: contactId }, ok: false, summary: e?.message ?? "error", errorCode: "crm_create_task_exception" });
      logError("maya_crm_create_task_failed", { code: "maya_crm_create_task_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "crm_create_task_failed" });
    }
  }),
);

// BF_SERVER_MAYA_MKT_TOOLS_v1 - staff Maya marketing read + gated send.
router.post(
  "/staff/marketing-overview",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const silo = biStr(req.body?.silo) ?? "BF";
    try {
      const emailSeg = await pool.query(
        `SELECT tag, count(*)::int AS n FROM (
           SELECT unnest(tags) AS tag FROM contacts
            WHERE silo = $1 AND COALESCE(email,'') <> '' AND COALESCE(marketing_opt_out,false) = false
         ) t GROUP BY tag ORDER BY n DESC`, [silo]);
      const emailAll = await pool.query(
        `SELECT count(*)::int AS n FROM contacts WHERE silo = $1 AND COALESCE(email,'') <> '' AND COALESCE(marketing_opt_out,false) = false`, [silo]);
      const smsSeg = await pool.query(
        `SELECT tag, count(*)::int AS n FROM (
           SELECT unnest(tags) AS tag FROM contacts
            WHERE silo = $1 AND COALESCE(phone,'') <> '' AND COALESCE(sms_opt_out,false) = false AND (line_type IS NULL OR line_type = 'mobile')
         ) t GROUP BY tag ORDER BY n DESC`, [silo]);
      const smsAll = await pool.query(
        `SELECT count(*)::int AS n FROM contacts WHERE silo = $1 AND COALESCE(phone,'') <> '' AND COALESCE(sms_opt_out,false) = false AND (line_type IS NULL OR line_type = 'mobile')`, [silo]);
      const jobs = await pool.query(
        `SELECT id::text AS id, channel, tag, status, total, sent, failed, created_at
           FROM marketing_send_jobs WHERE silo = $1 ORDER BY created_at DESC LIMIT 10`, [silo]);
      const email = { configured: sendgridConfigured(), all: emailAll.rows[0]?.n ?? 0, segments: emailSeg.rows };
      const sms = { configured: smsMarketingConfigured(), all: smsAll.rows[0]?.n ?? 0, segments: smsSeg.rows };
      const summary = `Email audience ${email.all} across ${email.segments.length} segment(s); SMS audience ${sms.all} across ${sms.segments.length} segment(s); ${jobs.rows.length} recent send job(s).`;
      await audit({ audience: "staff", tool: "marketing.overview", args: { silo }, ok: true, summary, sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, email, sms, recentJobs: jobs.rows, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "marketing.overview", args: { silo }, ok: false, summary: e?.message ?? "error", errorCode: "marketing_overview_exception" });
      logError("maya_marketing_overview_failed", { code: "maya_marketing_overview_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "marketing_overview_failed" });
    }
  }),
);

// BF_SERVER_v789_MAYA_MKT_CONFIRM - a confirmed Maya marketing send must carry the
// pending_action_id its own preview returned: same staff user, at most 15 minutes old,
// same channel/silo/segment/content, and usable once (claimed by an atomic UPDATE).
// A test send goes only to the requesting staff user's own email or phone.
export const MAYA_MKT_PREVIEW_TTL_MINUTES = 15;
const MAYA_MKT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function mayaStaffUserId(body: any): string | null {
  return biStr(body?.staff_user_id) ?? biStr(body?.user_id);
}
export function marketingSendFingerprint(parts: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
async function isStaffOwnRecipient(staffUserId: string, recipient: string, channel: "email" | "sms"): Promise<boolean> {
  const r = await pool.query<{ email: string | null; o365_user_email: string | null; phone: string | null; phone_number: string | null }>(
    `SELECT email, o365_user_email, phone, phone_number FROM users
      WHERE id::text = $1 AND COALESCE(disabled, false) = false AND role IN ('Admin', 'Staff', 'Ops', 'Marketing')
      LIMIT 1`,
    [staffUserId],
  );
  const u = r.rows[0];
  if (!u) return false;
  if (channel === "email") {
    const want = recipient.trim().toLowerCase();
    return want.length > 0 && [u.email, u.o365_user_email].some((e) => typeof e === "string" && e.trim().toLowerCase() === want);
  }
  const want = phone10(recipient);
  return want.length === 10 && [u.phone, u.phone_number].some((p) => phone10(p) === want);
}
async function createMarketingPreview(staffUserId: string, silo: string, payload: Record<string, unknown>): Promise<string | null> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO maya_pending_actions (kind, payload, staff_user_id, silo, expires_at)
     VALUES ('marketing_send', $1::jsonb, $2, $3, now() + make_interval(mins => $4::int))
     RETURNING id`,
    [JSON.stringify(payload), staffUserId, silo, MAYA_MKT_PREVIEW_TTL_MINUTES],
  );
  return r.rows[0]?.id ?? null;
}
async function consumeMarketingPreview(id: string, staffUserId: string, fingerprint: string): Promise<boolean> {
  const r = await pool.query<{ id: string }>(
    `UPDATE maya_pending_actions
        SET status = 'consumed', decided_at = now()
      WHERE id::text = $1 AND kind = 'marketing_send' AND status = 'pending'
        AND staff_user_id = $2 AND payload->>'fingerprint' = $3
        AND expires_at > now() AND created_at > now() - make_interval(mins => $4::int)
      RETURNING id`,
    [id, staffUserId, fingerprint, MAYA_MKT_PREVIEW_TTL_MINUTES],
  );
  return Boolean(r.rows[0]);
}

router.post(
  "/staff/marketing-send", externalTool,
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const silo = biStr(req.body?.silo) ?? "BF";
    const channel = (biStr(req.body?.channel) ?? "email").toLowerCase();
    const tag = biStr(req.body?.tag) ?? null;
    const test = biStr(req.body?.test) ?? null;
    const confirm = req.body?.confirm === true;
    const sid = biStr(req.body?.session_id);
    const staffUserId = mayaStaffUserId(req.body); // BF_SERVER_v789_MAYA_MKT_CONFIRM
    const pendingActionId = biStr(req.body?.pending_action_id);
    const testAllowed = async (ch: "email" | "sms"): Promise<boolean> =>
      Boolean(staffUserId && test && (await isStaffOwnRecipient(staffUserId, test, ch)));
    const claim = async (fingerprint: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> => {
      if (!staffUserId) return { ok: false, status: 400, error: "staff_user_required" };
      if (!pendingActionId || !MAYA_MKT_UUID.test(pendingActionId)) return { ok: false, status: 400, error: "pending_action_required" };
      if (!(await consumeMarketingPreview(pendingActionId, staffUserId, fingerprint))) return { ok: false, status: 409, error: "pending_action_invalid" };
      return { ok: true };
    };
    try {
      if (channel === "sms") {
        if (!smsMarketingConfigured()) return res.json({ ok: false, error: "sms_not_configured" });
        const body = biStr(req.body?.body);
        if (!body) return res.status(400).json({ ok: false, error: "body_required" });
        if (test) {
          if (!(await testAllowed("sms"))) return res.status(403).json({ ok: false, error: "test_recipient_not_staff" });
          const r = await sendMarketingSms(test, renderMarketingSms({
            body,
            vars: { first_name: "there", name: "there", email: test, company: "" },
            link: biStr(req.body?.linkUrl) ?? null,
          }));
          await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, test: true }, ok: true, summary: "Sent SMS test.", sessionId: sid });
          return res.json({ ...r, ok: true, test: true });
        }
        const fingerprint = marketingSendFingerprint({ channel: "sms", silo, tag, body });
        const total = await countSmsRecipients(pool, silo, tag);
        if (!confirm) {
          const pending_action_id = staffUserId ? await createMarketingPreview(staffUserId, silo, { channel: "sms", silo, tag, fingerprint, recipients: total }) : null;
          const summary = `PREVIEW: this SMS would reach ${total} recipient(s)${tag ? ` in segment '${tag}'` : " (entire opted-in SMS audience)"}. Nothing was sent. Confirm to send.`;
          await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, tag, preview: true, pending_action_id }, ok: true, summary, sessionId: sid, userId: staffUserId });
          return res.json({ ok: true, preview: true, channel: "sms", tag, recipients: total, pending_action_id, expires_in_minutes: MAYA_MKT_PREVIEW_TTL_MINUTES, summary });
        }
        { // BF_SERVER_CAMPAIGN_LINK_CHECK_v1
          const linkProblems = await findBrokenLinks(body);
          if (linkProblems.length) return res.status(400).json({ ok: false, error: "broken_links", summary: brokenLinksMessage(linkProblems), brokenLinks: linkProblems });
        }
        const smsClaim = await claim(fingerprint);
        if (!smsClaim.ok) return res.status(smsClaim.status).json({ ok: false, error: smsClaim.error });
        if (total === 0) return res.json({ ok: true, recipients: 0, smsSent: 0, emailSent: 0, failed: 0 });
        // BF_SERVER_SMS_SEND_SAFETY_v710
        const queued = await pool.query<{ id: string; not_before: string }>(
          `INSERT INTO marketing_send_jobs (channel, silo, tag, payload, total, created_by, not_before)
           VALUES ('sms', $1, $2, $3, $4, NULL, now() + interval '5 minutes') RETURNING id, not_before`,
          [silo, tag, JSON.stringify({ body, linkUrl: null, fbSubject: null, fbHtml: null, templateId: null, tags: null, excludeTags: null }), total],
        );
        const summary = `Queued SMS to ${total} recipient(s). It sends in 5 minutes and can be cancelled in Marketing until then.`;
        await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, tag, queued: true }, ok: true, summary, sessionId: sid });
        return res.json({ ok: true, queued: true, jobId: queued.rows[0].id, channel: "sms", recipients: total, notBefore: queued.rows[0].not_before, summary });
      }
      if (!sendgridConfigured()) return res.json({ ok: false, error: "email_not_configured" });
      const subject = biStr(req.body?.subject);
      const html = biStr(req.body?.html);
      if (!subject || !html) return res.status(400).json({ ok: false, error: "subject_and_html_required" });
      if (test) {
        if (!(await testAllowed("email"))) return res.status(403).json({ ok: false, error: "test_recipient_not_staff" });
        const merge = { first_name: "there", name: "there", email: test, company: "" };
        const r = await sendOne({ to: test, subject: mergeFields(subject, merge), html: mergeFields(html, merge) });
        await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, test: true }, ok: true, summary: "Sent email test.", sessionId: sid });
        return res.json({ ...r, ok: true, test: true });
      }
      // BF_SERVER_v789_EMAIL_BLAST_CONSENT - no whole-silo email blasts from Maya either.
      if (!tag || !tag.trim()) return res.status(400).json({ ok: false, error: "audience_required" });
      const fingerprint = marketingSendFingerprint({ channel: "email", silo, tag, subject, html });
      const total = await countEmailRecipients(pool, silo, tag);
      if (!confirm) {
        const pending_action_id = staffUserId ? await createMarketingPreview(staffUserId, silo, { channel: "email", silo, tag, fingerprint, recipients: total }) : null;
        const summary = `PREVIEW: this email would reach ${total} recipient(s)${tag ? ` in segment '${tag}'` : " (entire opted-in email audience)"}. Nothing was sent. Confirm to send.`;
        await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, tag, preview: true, pending_action_id }, ok: true, summary, sessionId: sid, userId: staffUserId });
        return res.json({ ok: true, preview: true, channel: "email", tag, recipients: total, pending_action_id, expires_in_minutes: MAYA_MKT_PREVIEW_TTL_MINUTES, summary });
      }
      { // BF_SERVER_CAMPAIGN_LINK_CHECK_v1 - a broken link stops the send, as on the Marketing screen.
        const linkProblems = await findBrokenLinks(html);
        if (linkProblems.length) return res.status(400).json({ ok: false, error: "broken_links", summary: brokenLinksMessage(linkProblems), brokenLinks: linkProblems });
      }
      const emailClaim = await claim(fingerprint);
      if (!emailClaim.ok) return res.status(emailClaim.status).json({ ok: false, error: emailClaim.error });
      if (total === 0) return res.json({ ok: true, recipients: 0, sent: 0, failed: 0 });
      const { url: viewUrl } = await createLandingPageFromHtml(html, silo, subject, null);
      const htmlOut = withViewInBrowser(html, viewUrl);
      if (total > 500) {
        const job = await pool.query<{ id: string }>(
          `INSERT INTO marketing_send_jobs (channel, silo, tag, payload, total, created_by)
           VALUES ('email', $1, $2, $3, $4, NULL) RETURNING id`,
          [silo, tag, JSON.stringify({ subject, html: htmlOut }), total]);
        const summary = `Queued email blast to ${total} recipient(s) (job ${job.rows[0].id}).`;
        await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, tag, queued: true }, ok: true, summary, sessionId: sid });
        return res.json({ ok: true, queued: true, jobId: job.rows[0].id, recipients: total, summary });
      }
      const out = await runEmailSend(pool, { silo, tag, subject, html: htmlOut });
      const summary = `Sent email to ${out.total} recipient(s): ${out.sent} sent, ${out.failed} failed.`;
      await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, tag, sent: true }, ok: true, summary, sessionId: sid });
      return res.json({ ok: true, sent: true, channel: "email", recipients: out.total, sentCount: out.sent, failed: out.failed, summary });
    } catch (e: any) {
      await audit({ audience: "staff", tool: "marketing.send_campaign", args: { channel, tag }, ok: false, summary: e?.message ?? "error", errorCode: "marketing_send_exception" });
      logError("maya_marketing_send_failed", { code: "maya_marketing_send_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "marketing_send_failed" });
    }
  }),
);

// BF_SERVER_MAYA_CATALOG_v1 - catalog counts for Maya (counts only, no lender names).
router.post(
  "/catalog-summary",
  safeHandler(async (req: Request, res: Response) => {
    if (!verifyMayaService(req)) return res.status(401).json({ ok: false, error: "service_jwt_required" });
    const silo = biStr(req.body?.silo) ?? "BF";
    try {
      const l = await pool.query(`SELECT count(*)::int AS n FROM lenders WHERE coalesce(silo, 'BF') = $1 AND active = true`, [silo]);
      const p = await pool.query(`SELECT count(*)::int AS n FROM lender_products WHERE coalesce(silo, 'BF') = $1 AND active = true`, [silo]);
      // BF_SERVER_CATALOG_COLUMNS_v429 - v413 invented column names. The real ones
      // are term_min/term_max (with term_unit) and rate_min_num/rate_max_num;
      // min_amount/max_amount were right. tsc cannot catch a wrong SQL identifier,
      // so this only surfaced as a runtime catalog_summary_failed in production.
      // BF_SERVER_MAYA_CATALOG_AMOUNTS_v413 - counts alone left the model to invent
      // every number it quoted. Return the real envelope per category: amount range,
      // term range and rate range, aggregated so no single lender is identifiable.
      const byCat = await pool.query(
        `SELECT category,
                count(*)::int                     AS n,
                min(NULLIF(min_amount, 0))::bigint AS min_amount,
                max(NULLIF(max_amount, 0))::bigint AS max_amount,
                min(NULLIF(term_min, 0))::int       AS term_min,
                max(NULLIF(term_max, 0))::int       AS term_max,
                max(term_unit)                      AS term_unit,
                min(NULLIF(rate_min_num, 0))::numeric AS rate_min_num,
                max(NULLIF(rate_max_num, 0))::numeric AS rate_max_num
           FROM lender_products
          WHERE coalesce(silo, 'BF') = $1 AND active = true
          GROUP BY category
          ORDER BY n DESC`, [silo]);
      const lenders = l.rows[0]?.n ?? 0;
      const products = p.rows[0]?.n ?? 0;
      const money = (v: unknown): string | null => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? `$${Math.round(n).toLocaleString("en-CA")}` : null;
      };
      const range = (lo: unknown, hi: unknown, fmt: (x: unknown) => string | null): string => {
        const a = fmt(lo); const b = fmt(hi);
        if (a && b) return a === b ? a : `${a} to ${b}`;
        return a ?? b ?? "";
      };
      const catStr = byCat.rows
        .map((r: any) => {
          const amt = range(r.min_amount, r.max_amount, money);
          return amt ? `${r.category} (${r.n}, ${amt})` : `${r.category} (${r.n})`;
        })
        .join(", ");
      const categories = byCat.rows.map((r: any) => ({
        category: r.category,
        count: r.n,
        min_amount: r.min_amount === null ? null : Number(r.min_amount),
        max_amount: r.max_amount === null ? null : Number(r.max_amount),
        term_min: r.term_min ?? null,
        term_max: r.term_max ?? null,
        term_unit: r.term_unit ?? null,
        rate_min: r.rate_min_num === null ? null : Number(r.rate_min_num),
        rate_max: r.rate_max_num === null ? null : Number(r.rate_max_num),
      }));
      const summary =
        `Boreal currently works with ${lenders} lender(s) offering ${products} financing product(s)` +
        (catStr ? ` across these categories: ${catStr}.` : ".") +
        " These amount, term and rate ranges are the real limits across our lending partners for each category." +
        " Never quote an amount, term or rate that is not in this data - if a category has no range here, say the range depends on the lender and offer to have someone confirm it.";
      await audit({ audience: "client", tool: "catalog.summary", args: { silo }, ok: true, summary, sessionId: biStr(req.body?.session_id) });
      return res.json({ ok: true, lenders, products, byCategory: categories, categories, summary });
    } catch (e: any) {
      await audit({ audience: "client", tool: "catalog.summary", args: { silo }, ok: false, summary: e?.message ?? "error", errorCode: "catalog_summary_exception" });
      logError("maya_catalog_summary_failed", { code: "maya_catalog_summary_failed", error: e?.message ?? "unknown" });
      return res.status(500).json({ ok: false, error: "catalog_summary_failed" });
    }
  }),
);

export default router;
