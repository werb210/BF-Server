import { Router } from "express";
import { logError } from "../observability/logger.js";
import { requireAuth, requireCapability } from "../middleware/auth.js";
import { CAPABILITIES } from "../auth/capabilities.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { respondOk } from "../utils/respondOk.js";
import { pool } from "../db.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { brokenLinksMessage, findBrokenLinks } from "../marketing/linkCheck.js"; // BF_SERVER_CAMPAIGN_LINK_CHECK_v1
import { createLandingPage, createLandingPageFromHtml, updateLandingPageHtml, slugFromLandingUrl, landingUrlForSlug, withViewInBrowser } from "../services/landingPage.service.js"; // BF_SERVER_BLOCK_v780_PUBLIC_LANDING
import { sendgridConfigured, sendOne, mergeFields } from "../services/sendgridService.js";
import { smsMarketingConfigured, sendMarketingSms, renderMarketingSms, smsSegments, smsSegmentPrice, SHORT_LINK_SAMPLE } from "../services/marketingSms.js";
import { SMS_ELIGIBLE_SQL, CONSENT_SQL as CONSENT_SQL_FOR_EMAIL } from "../services/smsConsent.js"; // BF_SERVER_SMS_CONSENT_v1
import { countEmailRecipients, countSmsRecipients, EMAIL_BLAST_ELIGIBLE_SQL, skipTextedDaysOf } from "../services/marketingSendRunner.js"; // BF_SERVER_SEND_QUEUE_v1 BF_SERVER_SEND_QUEUE_SMS_v1
import { enrollContactsDetailed, enrollSequence } from "../services/sequenceEngine.js"; // BF_SERVER_BLOCK_v785_SEQUENCES
import { suggestionsConfigured, buildSuggestions, applySuggestion, adsMutateAllowed, ADS_MUTATE_BLOCKED_REASON } from "../services/googleAdsSuggestions.js"; // BF_SERVER_ADS_WRITE_GATE_v56
import { linkedInSuggestionsConfigured, buildLinkedInSuggestions, applyLinkedInSuggestion } from "../services/linkedInAdsSuggestions.js"; // BF_SERVER_LINKEDIN_SUGGESTIONS_v1
import { previewIcp, buildHashedList, buildLinkedInAudienceCsv } from "../services/googleAdsCustomerMatch.js";
import { ga4Configured, runGa4Report } from "../services/ga4Service.js";
import { clarityConfigured, runClarityReport } from "../services/clarityService.js";
import { countryFromPhone } from "../services/nanpCountry.js"; // BF_SERVER_ABANDONED_AREA_CODE_v92
import { conversionsConfigured, findPendingConversions, uploadFundedConversions, submitConversionsConfigured, findPendingSubmitConversions, uploadSubmitConversions } from "../services/googleAdsConversions.js";
import { linkedInConversionsConfigured, findPendingLinkedInConversions, uploadFundedLinkedInConversions } from "../services/linkedInAdsConversions.js"; // BF_SERVER_LINKEDIN_CONVERSIONS_v1
import { googleAdsConfigured, runGoogleAdsReport, googleAdsSearch } from "../services/googleAdsService.js";
import { linkedInAdsConfigured, runLinkedInAdsReport } from "../services/linkedInAdsService.js"; // BF_SERVER_LINKEDIN_ADS_v1
import adSpendAnalysisRoutes from "./marketing/adSpendAnalysis.js"; // BF_SERVER_AD_SPEND_ANALYSIS_v1
import adClicksRoutes from "./marketing/adClicks.js"; // BF_SERVER_BLOCK_v614_AD_CLICKS
import customerMatchRoutes from "./marketing/customerMatch.js"; // BF_SERVER_CUSTOMER_MATCH_LISTS_v711
import adsStoryRoutes from "./marketing/adsStory.js"; // BF_SERVER_ADS_STORY_v707
// BF_EMAIL_TEMPLATE_IMPORTS_v1
import multer from "multer";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BlobServiceClient } from "@azure/storage-blob";
import { renderBrandedEmail, type BrandedEmailFields } from "../services/emailTemplateRender.js";
import { resolveScheduledAt, SendScheduleError } from "../services/sendSchedule.js"; // BF_SERVER_SEND_LATER_v35
import { parseCampaignOptions, type CampaignOptions } from "../marketing/campaignRunner.js"; // BF_SERVER_v874_MARKETING_TOOLS
import campaignReportRoutes from "../marketing/campaignReport.js"; // BF_SERVER_v874_MARKETING_TOOLS


const router = Router();

router.use(requireAuth);
router.use(requireCapability([CAPABILITIES.MARKETING_VIEW]));
router.use(campaignReportRoutes); // BF_SERVER_v874_MARKETING_TOOLS - GET /campaign-report (this silo's campaigns)

/**
 * BF_SERVER_v874_MARKETING_TOOLS - the email campaign send options (A/B subject test, each person's best time). Sends
 * the 400 and returns null when they do not make sense, or returns the options to store in the job's payload. No plan
 * limits or allowances: every Boreal marketer has both options.
 */
function campaignOptionsOr400(req: any, res: any, subject: string): CampaignOptions | null {
  const parsed = parseCampaignOptions(req.body ?? {}, subject);
  if (!parsed.ok) { res.status(400).json({ error: { code: parsed.error, message: parsed.message } }); return null; }
  return parsed.value;
}
router.use(adSpendAnalysisRoutes);
router.use(adsStoryRoutes); // BF_SERVER_ADS_STORY_v707
router.use(customerMatchRoutes); // BF_SERVER_CUSTOMER_MATCH_LISTS_v711
router.use(adClicksRoutes); // BF_SERVER_BLOCK_v614_AD_CLICKS

// BF_SERVER_BLOCK_v780_PUBLIC_LANDING — render+store a landing page from
// branded-email fields; returns the public boreal.finance URL.
router.post("/landing", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const b = req.body ?? {};
  const fields = {
    headline: String(b.headline ?? ""), heroUrl: String(b.heroUrl ?? ""),
    heroLink: String(b.heroLink ?? ""), body: String(b.body ?? ""),
    ctaLabel: String(b.ctaLabel ?? ""), ctaUrl: String(b.ctaUrl ?? ""),
    image2Url: String(b.image2Url ?? ""), image2Link: String(b.image2Link ?? ""),
  };
  const out = await createLandingPage({ fields, silo, title: b.title ?? b.headline ?? null, createdBy: req.user?.userId ?? null });
  respondOk(res, out);
}));

router.get("/", safeHandler((_req: any, res: any) => {
  respondOk(res, { status: "ok" });
}));

// BF_SERVER_ADS_CAMPAIGNS_v176
// This returned a hardcoded empty array. The portal's Negatives panel needs a
// campaign ID to attach a negative to, so staff had to copy a numeric ID out
// of the Google Ads URL by hand and the Add button sat silently disabled until
// they did. googleAdsSearch already exists and is already authenticated -
// list the account's campaigns through it.
router.get("/campaigns", safeHandler(async (req: any, res: any) => {
  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 25;
  if (!googleAdsConfigured()) {
    respondOk(res, { campaigns: [], total: 0, configured: false }, { page, pageSize });
    return;
  }
  try {
    const rows = await googleAdsSearch(
      "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type " +
      "FROM campaign WHERE campaign.status != 'REMOVED' ORDER BY campaign.name"
    );
    const campaigns = rows
      .map((r: any) => ({
        id: String(r?.campaign?.id ?? ""),
        name: String(r?.campaign?.name ?? "(unnamed)"),
        status: String(r?.campaign?.status ?? ""),
        channel: String(r?.campaign?.advertisingChannelType ?? ""),
      }))
      .filter((c: any) => c.id);
    const start = (page - 1) * pageSize;
    respondOk(
      res,
      { campaigns: campaigns.slice(start, start + pageSize), total: campaigns.length, configured: true },
      { page, pageSize }
    );
  } catch (err) {
    respondOk(
      res,
      { campaigns: [], total: 0, configured: true, error: (err as Error)?.message ?? "google_ads_search_failed" },
      { page, pageSize }
    );
  }
}));

// BF_SERVER_MARKETING_FUNNEL_v1 - internal application funnel from our own DB (no external deps):
// how many applications reached each wizard step, and how many submitted, with drop-off per step.
// BF_SERVER_SEND_HOLD_WINDOW_v1 - every queued blast is held this long before
// the worker will send it, so staff can cancel. 5 minutes.
const SEND_HOLD_MINUTES = 5;
router.get("/funnel", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const days = Math.min(Math.max(Number(req.query.days) || 90, 1), 365);
  const { rows } = await pool.query<{
    started: number; step2: number; step3: number; step4: number;
    step5: number; step6: number; submitted: number;
  }>(
    // BF_SERVER_BLOCK_v772_FUNNEL_METADATA_STEP: the wizard persists progress
    // into metadata.currentStep, not the current_step column (which the
    // save/resume path defaults to 1). Read the real source, and credit
    // submitted apps with the full path since submission implies all steps.
    `WITH a AS (
       SELECT COALESCE(
                GREATEST(NULLIF(metadata->>'furthestStep','')::int, NULLIF(metadata->>'currentStep','')::int), -- v389
                NULLIF(metadata->>'current_step','')::int,
                current_step, 1) AS step,
              submitted_at
         FROM applications
        WHERE silo = $1
          AND created_at >= now() - ($2 || ' days')::interval
          -- BF_SERVER_FUNNEL_COUNT_STEP1_v79
          -- v1 of this filter excluded every "Draft application" still sitting on
          -- step 1, to make "started" agree with GA4's form_start count. But a blank
          -- draft is not a phantom: /api/public/application/start only creates one
          -- AFTER the applicant has passed phone OTP. Each row is a verified human
          -- who reached step 1 and stopped. Excluding them made the chart tidier and
          -- hid the single most callable cohort in the business - the funnel showed
          -- 10 starts against 15 phone-verified contacts tagged application_started.
          -- They are counted. The step 1 -> step 2 drop is where they now show up,
          -- which is exactly where the problem actually is.
     )
     SELECT
       count(*)::int AS started,
       count(*) FILTER (WHERE step >= 2 OR submitted_at IS NOT NULL)::int AS step2,
       count(*) FILTER (WHERE step >= 3 OR submitted_at IS NOT NULL)::int AS step3,
       count(*) FILTER (WHERE step >= 4 OR submitted_at IS NOT NULL)::int AS step4,
       count(*) FILTER (WHERE step >= 5 OR submitted_at IS NOT NULL)::int AS step5,
       count(*) FILTER (WHERE step >= 6 OR submitted_at IS NOT NULL)::int AS step6,
       count(*) FILTER (WHERE submitted_at IS NOT NULL)::int AS submitted
     FROM a`,
    [silo, String(days)],
  );
  const r = rows[0] ?? { started: 0, step2: 0, step3: 0, step4: 0, step5: 0, step6: 0, submitted: 0 };
  const raw = [
    { key: "step1", label: "Step 1 \u00b7 Financial profile", count: Number(r.started) },
    { key: "step2", label: "Step 2 \u00b7 Product", count: Number(r.step2) },
    { key: "step3", label: "Step 3 \u00b7 Business", count: Number(r.step3) },
    { key: "step4", label: "Step 4 \u00b7 Applicant", count: Number(r.step4) },
    { key: "step5", label: "Step 5 \u00b7 Documents", count: Number(r.step5) },
    // BF_SERVER_MARKETING_SOURCE_HYGIENE_v1 - "Step 6 - Review" and "Submitted"
    // are the same event: step 6 IS the review page, and submitting is the only
    // thing you do on it. They therefore always rendered an identical count and
    // identical percentage, which reads as a broken chart rather than a funnel.
    // Keep the outcome row, drop the duplicate.
    { key: "submitted", label: "Step 6 \u00b7 Review \u0026 submit", count: Number(r.submitted) },
  ];
  const top = raw[0]?.count ?? 0;
  let prev = top;
  const steps = raw.map((sStep) => {
    const pctOfStart = top ? Math.round((sStep.count / top) * 1000) / 10 : 0;
    const dropFromPrev = prev ? Math.round((1 - sStep.count / prev) * 1000) / 10 : 0;
    prev = sStep.count;
    return { ...sStep, pctOfStart, dropFromPrev };
  });
  respondOk(res, { days, steps });
}));

// BF_SERVER_MARKETING_SOURCES_v1 - conversion by marketing source. Joins the
// internal funnel to apply-start attribution (utm_source, else referrer host,
// else 'direct'): how many applications each source STARTED vs SUBMITTED, and the
// conversion rate. Silo-aware.
// BF_SERVER_ABANDONED_LIST_v79
// Every applicant who passed phone OTP, started, and never submitted - with how far
// they got and how to reach them. This is a work queue, not a report: the whole point
// is that these people are contactable and nobody has contacted them.
// ?days=90&maxStep=6
// BF_SERVER_ABANDONED_EXCLUDE_v85
// Staff numbers that appear in the abandoned list only because they were used to
// test the wizard. Set ABANDONED_EXCLUDE_PHONES to a comma-separated list to add
// more without a deploy; the default covers Todd's mobile, which accounted for
// roughly half the rows. Stored as bare last-10 digits to match the SQL.
const EXCLUDED_ABANDONED_PHONES: string[] = String(
  process.env.ABANDONED_EXCLUDE_PHONES ?? "", // BF_SERVER_NO_PERSONAL_NUMBERS_v688c - set in App Service, not in code
)
  .split(",")
  .map((v) => v.replace(/[^0-9]/g, "").slice(-10))
  .filter((v) => v.length === 10);

router.get("/abandoned", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const days = Math.min(Math.max(Number(req.query.days) || 90, 1), 365);
  const { rows } = await pool.query(
    `SELECT a.id,
            COALESCE(
              GREATEST(NULLIF(a.metadata->>'furthestStep','')::int, NULLIF(a.metadata->>'currentStep','')::int), -- v389
              NULLIF(a.metadata->>'current_step','')::int,
              a.current_step, 1) AS step,
            a.created_at,
            a.updated_at,
            a.requested_amount,
            a.product_category,
            a.contact_id,
            c.name  AS contact_name,
            c.phone AS contact_phone,
            c.email AS contact_email,
            NULLIF(a.metadata->'attribution'->>'gclid','')      AS gclid,
            NULLIF(a.metadata->'attribution'->>'utm_source','') AS utm_source,
            NULLIF(a.metadata->'attribution'->>'utm_campaign','') AS utm_campaign,
            -- BF_SERVER_ABANDONED_COUNTRY_v86
            -- Whether to call this person is a different question in each country:
            -- the Canadian panel cannot fund under $10K/month, the US has SBA. The
            -- phone is useless for this - +1 covers both - so it comes from what
            -- they told us. businessLocation is asked on Step 1, and the business
            -- state is the fallback for anyone who got further before stopping.
            NULLIF(a.metadata->'kyc'->>'businessLocation','')  AS kyc_location,
            NULLIF(a.metadata->'business'->>'state','')        AS business_state,
            -- BF_SERVER_ABANDONED_REVENUE_v148
            -- Step1_KYC saves this before returning early on the Canadian hard
            -- stop, so it is present for the very rows that stopped there.
            NULLIF(a.metadata->'kyc'->>'monthlyRevenue','')     AS kyc_monthly_revenue,
            -- BF_SERVER_WIZARD_BLOCK_v153 - why they stopped, when we recorded it.
            (SELECT w.reason FROM wizard_block_events w
              WHERE w.application_id = a.id::text
              ORDER BY w.created_at DESC LIMIT 1)              AS block_reason,
            a.abandon_sms_sent_at
       FROM applications a
       LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.silo = $1
        AND a.submitted_at IS NULL
        AND a.created_at >= now() - ($2 || ' days')::interval
        -- BF_SERVER_ABANDONED_EXCLUDE_v85
        -- This is a call list, so a row nobody can be called on is noise. Two
        -- classes were burying the real leads: applications with no contact or a
        -- blank phone (wizard loads that never reached OTP - 63 rows, most of them
        -- unreachable), and staff test runs. Both are dropped in SQL rather than
        -- in the UI so the count in the header is the count you can actually work.
        AND c.phone IS NOT NULL
        AND btrim(c.phone) <> ''
        -- Compare on the last 10 digits: the column holds a mix of E.164 and
        -- national formats, so a literal string match would miss half of them.
        AND right(regexp_replace(c.phone, '[^0-9]', '', 'g'), 10) <> ALL($3::text[])
      ORDER BY a.updated_at DESC
      LIMIT 200`,
    [silo, String(days), EXCLUDED_ABANDONED_PHONES],
  );
  // BF_SERVER_ABANDONED_COUNTRY_v86
  // Most rows stop on Step 1 and only started persisting their answers recently,
  // so an unknown country is the normal case, not a bug. Return null and let the
  // portal show a dash rather than guessing US and having staff act on it.
  const CA_REGIONS = new Set(["AB","BC","MB","NB","NL","NS","NT","NU","ON","PE","QC","SK","YT"]);
  const resolveCountry = (location: string | null, state: string | null): "CA" | "US" | null => {
    const loc = String(location ?? "").trim().toLowerCase();
    if (loc.startsWith("canada")) return "CA";
    if (loc.startsWith("united states") || loc === "usa" || loc === "us") return "US";
    const st = String(state ?? "").trim().toUpperCase();
    if (st.length === 2) return CA_REGIONS.has(st) ? "CA" : "US";
    return null;
  };

  // BF_SERVER_ABANDONED_REVENUE_v148
  // The Canadian panel has no product below $10K average monthly revenue, so
  // these are not leads - calling them wastes the call and the applicant's time.
  // Only true when we know BOTH facts: an inferred country is not enough to
  // write someone off.
  const isBelowCanadianFloor = (revenue: string | null, country: string | null): boolean =>
    country === "CA" && String(revenue ?? "").trim() === "Under $10,000";

  const items = rows.map((r: any) => ({
    applicationId: r.id,
    step: Number(r.step) || 1,
    contactId: r.contact_id,
    name: r.contact_name,
    phone: r.contact_phone,
    email: r.contact_email,
    amount: r.requested_amount,
    product: r.product_category,
    source: r.gclid ? "google / cpc" : (r.utm_source || "direct"),
    campaign: r.utm_campaign,
    // BF_SERVER_ABANDONED_AREA_CODE_v92
    // v86 read businessLocation, which is the FIRST question on Step 1 - and
    // every row in this list stopped on Step 1, most of them before answering
    // it. The column was empty for exactly the people it was meant to describe.
    // The area code is the only signal we have for someone who typed nothing,
    // and we always have it: they passed phone OTP to get here.
    country: resolveCountry(r.kyc_location, r.business_state) ?? countryFromPhone(r.contact_phone),
    countryInferred: !resolveCountry(r.kyc_location, r.business_state),
    // BF_SERVER_ABANDONED_REVENUE_v148 - what they told us, and whether that
    // answer is the reason they stopped.
    monthlyRevenue: r.kyc_monthly_revenue ?? null,
    blockReason: r.block_reason ?? null, // BF_SERVER_WIZARD_BLOCK_v153
    belowCanadianFloor: isBelowCanadianFloor(
      r.kyc_monthly_revenue,
      resolveCountry(r.kyc_location, r.business_state) ?? countryFromPhone(r.contact_phone),
    ),
    startedAt: r.created_at,
    lastActivityAt: r.updated_at,
    nudgedAt: r.abandon_sms_sent_at,
  }));
  const byStep: Record<string, number> = {};
  for (const i of items) byStep[String(i.step)] = (byStep[String(i.step)] || 0) + 1;
  // BF_SERVER_ABANDONED_REVENUE_v148 - the callable count is the one that
  // matters when deciding whether this list is worth working today.
  const belowFloor = items.filter((i) => i.belowCanadianFloor).length;
  respondOk(res, {
    days, count: items.length, byStep, items,
    belowCanadianFloor: belowFloor,
    callable: items.length - belowFloor,
  });
}));

router.get("/sources", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const days = Math.min(Math.max(Number(req.query.days) || 90, 1), 365);
  const { rows } = await pool.query<{ source: string; started: number; submitted: number }>(
    // BF_SERVER_MARKETING_SOURCE_HYGIENE_v1
    // When no utm_source is present this falls back to the referrer host. That
    // meant our OWN domains showed up as acquisition sources: an applicant who
    // navigated from boreal.financial to client.boreal.financial was reported as
    // having been "referred by client.boreal.financial", sitting in the channel
    // list next to Google and organic. Self-referral is not acquisition - it is
    // internal navigation - and it both invents a channel and steals volume from
    // the real one.
    //
    // Internal hosts now fall through to 'direct', which is what an untagged
    // visit actually is. Matching is on the registrable domain so any subdomain
    // (www, client, staff, server) is covered without listing each.
    // BF_SERVER_GCLID_IS_A_SOURCE_v78
    // This resolved a source from utm_source, then the referrer host, then gave up
    // and said 'direct'. Google auto-tagging appends gclid and does NOT append
    // utm_source, so every single paid click - correctly captured, correctly
    // forwarded across the domain hop, correctly stored on the application - was
    // reported as direct. The Conversion by Source panel showed one row, 'direct',
    // against real ad spend, and there was no way to tell a paid application from
    // a typed-in-the-URL one. gclid/gbraid/wbraid now resolve first.
    `SELECT
       COALESCE(
         CASE WHEN COALESCE(metadata->'attribution'->>'gclid','')  <> '' THEN 'google / cpc'
              WHEN COALESCE(metadata->'attribution'->>'gbraid','') <> '' THEN 'google / cpc'
              WHEN COALESCE(metadata->'attribution'->>'wbraid','') <> '' THEN 'google / cpc'
              WHEN COALESCE(metadata->'attribution'->>'li_fat_id','') <> '' THEN 'linkedin / cpc'
         END,
         NULLIF(metadata->'attribution'->>'utm_source', ''),
         NULLIF(
           CASE
             WHEN split_part(
                    split_part(COALESCE(metadata->'attribution'->>'referrer',''), '//', 2),
                    '/', 1)
                  ILIKE ANY (ARRAY['%boreal.financial', '%boreal.insure', '%canadianbusinessfinancing.com'])
               THEN ''
             ELSE split_part(
                    split_part(COALESCE(metadata->'attribution'->>'referrer',''), '//', 2),
                    '/', 1)
           END, '') ,
         'direct'
       ) AS source,
       count(*)::int AS started,
       count(*) FILTER (WHERE submitted_at IS NOT NULL)::int AS submitted
     FROM applications
     WHERE silo = $1
       AND created_at >= now() - ($2 || ' days')::interval
     GROUP BY 1
     ORDER BY started DESC
     LIMIT 25`,
    [silo, String(days)],
  );
  const sources = rows.map((r) => {
    const started = Number(r.started), submitted = Number(r.submitted);
    return { source: r.source, started, submitted, conversion: started ? Math.round((submitted / started) * 1000) / 10 : 0 };
  });
  respondOk(res, { days, sources });
}));

// BF_SERVER_ATTRIBUTION_HEALTH_v78
// Every attribution question so far has been answered by inference. This answers it
// with counts: of the applications created in the window, how many actually carry a
// gclid, a utm_source, and a journey session id - and how many are queued for or
// already uploaded to Google Ads as conversions. If gclidCount is 0 the capture chain
// is broken upstream; if it is non-zero the chain works and only reporting was wrong.
router.get("/attribution-health", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const days = Math.min(Math.max(Number(req.query.days) || 90, 1), 365);
  const { rows } = await pool.query(
    `SELECT
       count(*)::int AS total,
       count(*) FILTER (WHERE submitted_at IS NOT NULL)::int AS submitted,
       count(*) FILTER (WHERE COALESCE(metadata->'attribution'->>'gclid','') <> '')::int AS with_gclid,
       count(*) FILTER (WHERE COALESCE(metadata->'attribution'->>'gbraid','') <> ''
                           OR COALESCE(metadata->'attribution'->>'wbraid','') <> '')::int AS with_braid,
       count(*) FILTER (WHERE COALESCE(metadata->'attribution'->>'utm_source','') <> '')::int AS with_utm,
       count(*) FILTER (WHERE COALESCE(metadata->'attribution'->>'sessionId','') <> '')::int AS with_journey,
       count(*) FILTER (WHERE metadata->'attribution' IS NULL)::int AS no_attribution_at_all,
       count(*) FILTER (WHERE submitted_at IS NOT NULL
                          AND COALESCE(metadata->'attribution'->>'gclid','') <> ''
                          AND metadata->'ad_submit_conversion_uploaded_at' IS NULL)::int AS submit_conversions_pending,
       count(*) FILTER (WHERE metadata->'ad_submit_conversion_uploaded_at' IS NOT NULL)::int AS submit_conversions_uploaded
     FROM applications
     WHERE silo = $1
       AND created_at >= now() - ($2 || ' days')::interval`,
    [silo, String(days)],
  );
  const stitched = await pool.query(
    `SELECT count(*)::int AS sessions,
            count(*) FILTER (WHERE contact_id IS NOT NULL)::int AS stitched
       FROM visitor_sessions
      WHERE first_seen_at >= now() - ($1 || ' days')::interval`,
    [String(days)],
  );
  respondOk(res, { days, applications: rows[0], journey: stitched.rows[0] });
}));

// BF_SERVER_MARKETING_GA4_v1 - GA4 traffic/sources/devices via the Analytics Data API.
router.get("/ga4", safeHandler(async (req: any, res: any) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  if (!ga4Configured()) { respondOk(res, { configured: false }); return; }
  const report = await runGa4Report(days);
  respondOk(res, report ?? { configured: false });
}));

// BF_SERVER_MARKETING_GOOGLE_ADS_v1 - Google Ads spend/performance (read).
router.get("/google-ads", safeHandler(async (req: any, res: any) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  if (!googleAdsConfigured()) { respondOk(res, { configured: false }); return; }
  const report = await runGoogleAdsReport(days);
  respondOk(res, report ?? { configured: false });
}));

// BF_SERVER_LINKEDIN_ADS_v1 - LinkedIn Ads spend/performance (read).
router.get("/linkedin-ads", safeHandler(async (req: any, res: any) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  if (!linkedInAdsConfigured()) { respondOk(res, { configured: false }); return; }
  const report = await runLinkedInAdsReport(days);
  respondOk(res, report ?? { configured: false });
}));

// BF_SERVER_MARKETING_CLARITY_v1 - Microsoft Clarity behavioral analytics (Data Export API).
// BF_SERVER_MARKETING_ADS_CONVERSIONS_v1 - closed-loop funded-deal conversions.
router.get("/google-ads/conversions/pending", safeHandler(async (_req: any, res: any) => {
  if (!conversionsConfigured()) { respondOk(res, { configured: false, pending: [] }); return; }
  const pending = await findPendingConversions();
  respondOk(res, { configured: true, count: pending.length, pending });
}));
router.post("/google-ads/conversions/upload", safeHandler(async (_req: any, res: any) => {
  const result = await uploadFundedConversions();
  respondOk(res, result);
}));

// BF_SERVER_AD_NEGATIVES_v1
// GET proposes terms that spent and converted nothing; POST writes only the
// terms a marketer selected. Both inherit this router's auth/capability guard.
router.get("/negative-candidates", safeHandler(async (req: any, res: any) => {
  const days = Math.max(1, Math.min(90, Number(req.query.days ?? 7) || 7));
  const minCost = Math.max(0, Number(req.query.minCost ?? 0) || 0);
  const { findNegativeCandidates } = await import("../services/googleAdsNegatives.js");
  const campaignId = String(req.query.campaignId ?? "").trim();
  const all = await findNegativeCandidates(days, minCost, campaignId || undefined);
  // BF_SERVER_NEGATIVE_GUARD_v623 - hide searches that are one of our own keywords,
  // brought in a lead, or converted; require a minimum number of clicks; and tell
  // the portal when Google Ads records no conversions at all ("converted nothing"
  // is meaningless then).
  const minClicks = Math.max(1, Math.min(50, Number(req.query.minClicks ?? 1) || 1));
  const guard = await import("../services/googleAdsNegativeGuard.js");
  let keywordCheck = "ok";
  let protectedTerms: string[] = [];
  let candidates = all.filter((c) => Number(c.clicks ?? 0) >= minClicks);
  try {
    const p = await guard.protectedSearches(campaignId || undefined);
    protectedTerms = Array.from(new Set([...p.keywords, ...p.leadKeywords, ...p.convertedSearches]));
    candidates = candidates.filter((c) => guard.protectionReason(c.searchTerm, "EXACT", p) === null);
  } catch (err: any) {
    keywordCheck = "unavailable";
    logError("negative_candidates_keyword_check_failed", { message: err?.message });
  }
  const accountConversions = await guard.accountConversions(30);
  res.json({ windowDays: days, minCost, minClicks, campaignId: campaignId || null, candidates, protectedTerms, accountConversions, keywordCheck });
}));

// BF_SERVER_NEGATIVE_GUARD_v623 - negatives already in Google Ads that block our own keywords.
router.get("/negative-conflicts", safeHandler(async (req: any, res: any) => {
  const campaignId = String(req.query.campaignId ?? "").trim();
  try {
    const { listConflicts } = await import("../services/googleAdsNegativeGuard.js");
    res.json({ conflicts: await listConflicts(campaignId || undefined) });
  } catch (error: any) {
    logError("negative_conflicts_failed", { message: error?.message });
    res.status(502).json({ error: "google_ads_read_failed", message: error?.message ?? "unknown" });
  }
}));

router.post("/negative-conflicts/remove", safeHandler(async (req: any, res: any) => {
  const resourceName = String(req.body?.resourceName ?? "").trim();
  if (!resourceName) { res.status(400).json({ error: "resourceName_required" }); return; }
  try {
    const { removeNegativeCriterion } = await import("../services/googleAdsNegativeGuard.js");
    await removeNegativeCriterion(resourceName);
    res.json({ ok: true });
  } catch (error: any) {
    res.status(502).json({ error: "google_ads_remove_failed", message: error?.message ?? "unknown" });
  }
}));

router.get("/negative-impact", safeHandler(async (req: any, res: any) => {
  const terms = String(req.query.terms ?? "").split("\n").map((term) => term.trim()).filter(Boolean);
  const matchType = (await import("../services/googleAdsNegatives.js")).parseNegativeMatchType(req.query.matchType); // BF_SERVER_BLOCK_v527
  const campaignId = String(req.query.campaignId ?? "").trim();
  if (terms.length === 0) { res.json({ impact: [] }); return; }
  const { negativeBlastRadius } = await import("../services/googleAdsNegatives.js");
  res.json({ impact: await negativeBlastRadius(terms, matchType, campaignId || undefined) });
}));

router.get("/negative-keywords/recent", safeHandler(async (_req: any, res: any) => {
  // BF_SERVER_NEGATIVES_RECONCILE_v707
  if (googleAdsConfigured()) {
    try {
      const live = await googleAdsSearch(
        "SELECT campaign_criterion.resource_name FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'",
      );
      const names = live.map((r: any) => String(r?.campaignCriterion?.resourceName ?? "")).filter(Boolean);
      // An empty response may mean Google could not provide data; never interpret it as "all removed".
      if (names.length > 0) await pool.query(
        `UPDATE ads_negatives_log SET removed_at = now()
          WHERE removed_at IS NULL AND resource_name LIKE 'customers/%/campaignCriteria/%'
            AND NOT (resource_name = ANY($1::text[]))`,
        [names],
      );
    } catch (err: any) {
      logError("negatives_reconcile_failed", { message: err?.message });
    }
  }
  const { rows } = await pool.query(
    `SELECT id, campaign_id, term, match_type, resource_name, added_at
       FROM ads_negatives_log WHERE removed_at IS NULL
      ORDER BY added_at DESC LIMIT 50`,
  );
  res.json({ negatives: rows });
}));

router.post("/negative-keywords/:id/remove", safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id ?? "");
  const { rows } = await pool.query(
    `SELECT resource_name FROM ads_negatives_log WHERE id = $1 AND removed_at IS NULL`,
    [id],
  );
  const resourceName = rows[0]?.resource_name;
  if (!resourceName) { res.status(404).json({ error: "not_found_or_not_removable" }); return; }
  try {
    const { removeCampaignNegative } = await import("../services/googleAdsNegatives.js");
    await removeCampaignNegative(String(resourceName));
    await pool.query(`UPDATE ads_negatives_log SET removed_at = now() WHERE id = $1`, [id]);
    res.json({ ok: true });
  } catch (error: any) {
    res.status(502).json({ error: "google_ads_remove_failed", message: error?.message ?? "unknown" });
  }
}));

router.post("/negative-keywords", safeHandler(async (req: any, res: any) => {
  const campaignId = String(req.body?.campaignId ?? "").trim();
  const terms = Array.isArray(req.body?.terms) ? req.body.terms : [];
  const matchType = (await import("../services/googleAdsNegatives.js")).parseNegativeMatchType(req.body?.matchType); // BF_SERVER_BLOCK_v527
  if (!campaignId) { res.status(400).json({ error: "campaignId_required" }); return; }
  if (terms.length === 0) { res.status(400).json({ error: "terms_required" }); return; }
  try {
    // BF_SERVER_NEGATIVE_GUARD_v623 - refuse any negative that would block one of our
    // keywords, a lead's keyword or a converting search. No keyword list, no negatives.
    const guard = await import("../services/googleAdsNegativeGuard.js");
    let guardData;
    try { guardData = await guard.protectedSearches(campaignId); }
    catch (err: any) {
      logError("negative_add_keyword_check_failed", { campaignId, message: err?.message });
      res.status(502).json({ error: "keyword_check_unavailable", message: "Could not read this campaign's keywords from Google Ads, so nothing was blocked." });
      return;
    }
    const refused: Array<{ term: string; error: string }> = [];
    const allowedTerms = terms.map((t: unknown) => String(t ?? "").trim()).filter(Boolean).filter((t: string) => {
      const why = guard.protectionReason(t, matchType, guardData);
      if (why) refused.push({ term: t, error: why });
      return !why;
    });
    if (allowedTerms.length === 0) { res.json({ ok: true, matchType, added: [], failed: refused }); return; }
    const { addCampaignNegatives } = await import("../services/googleAdsNegatives.js");
    const result = await addCampaignNegatives(campaignId, allowedTerms, matchType);
    result.failed = [...refused, ...result.failed];
    // BF_SERVER_NEGATIVES_SAFETY_v419 - record it so the portal can undo it.
    for (const term of result.added) {
      await pool.query(
        `INSERT INTO ads_negatives_log (campaign_id, term, match_type, resource_name, added_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [campaignId, term, matchType, result.resourceNames?.[term] ?? null, req.user?.id ?? null],
      ).catch((err: any) => { logError("ads_negative_audit_insert_failed", {
        // BF_SERVER_NEGATIVES_AUDIT_LOGGED_v432 - a dropped audit row means the
        // negative is live in Google with no record and no undo. Never silent.
          campaignId, term, matchType, message: err?.message ?? String(err),
        });
      });
    }
    res.json({ ok: true, matchType, ...result });
  } catch (error: any) {
    res.status(502).json({ error: "google_ads_mutate_failed", message: error?.message ?? "unknown" });
  }
}));

// Report configuration and queue counts for each Google Ads conversion signal.
// BF_SERVER_ADS_ENHANCED_v403 - run the Customer Match refresh now (otherwise weekly).
router.post("/google-ads/customer-match/sync", safeHandler(async (_req: any, res: any) => {
  const { syncCustomerMatch } = await import("../services/googleAdsEnhanced.js");
  respondOk(res, await syncCustomerMatch(true));
}));

router.get("/google-ads/conversions/status", safeHandler(async (_req: any, res: any) => {
  const { conversionStatus } = await import("../services/googleAdsLeadSignals.js");
  respondOk(res, await conversionStatus());
}));

// BF_SERVER_ADS_SUBMIT_ROUTES_v1 - submitted-application conversions use a
// separate action from funded uploads so both can apply to one application.
router.get("/google-ads/conversions/submit-pending", safeHandler(async (_req: any, res: any) => {
  if (!submitConversionsConfigured()) { respondOk(res, { configured: false, pending: [] }); return; }
  const pending = await findPendingSubmitConversions();
  respondOk(res, { configured: true, count: pending.length, pending });
}));
router.post("/google-ads/conversions/submit-upload", safeHandler(async (_req: any, res: any) => {
  const result = await uploadSubmitConversions();
  respondOk(res, result);
}));

// BF_SERVER_LINKEDIN_CONVERSIONS_v1 - closed-loop funded-deal conversions to LinkedIn.
router.get("/linkedin-ads/conversions/pending", safeHandler(async (_req: any, res: any) => {
  if (!linkedInConversionsConfigured()) { respondOk(res, { configured: false, pending: [] }); return; }
  const pending = await findPendingLinkedInConversions();
  respondOk(res, { configured: true, count: pending.length, pending });
}));
router.post("/linkedin-ads/conversions/upload", safeHandler(async (_req: any, res: any) => {
  const result = await uploadFundedLinkedInConversions();
  respondOk(res, result);
}));

// BF_SERVER_MARKETING_ICP_PRODUCTS_v1 - product categories present on funded apps.
router.get("/google-ads/icp/products", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query<{ product_category: string }>(
    `SELECT DISTINCT product_category FROM applications
      WHERE silo = $1 AND pipeline_state = ANY(ARRAY['Accepted','Funded'])
        AND COALESCE(product_category,'') <> ''
      ORDER BY product_category`,
    [silo],
  );
  respondOk(res, { products: rows.map((r) => r.product_category) });
}));

// BF_SERVER_MARKETING_ICP_v1 - ideal-client engine (Customer Match seed + exclusion).
router.get("/google-ads/icp/preview", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const filters = { productCategory: req.query.productCategory ? String(req.query.productCategory) : undefined, minAmount: req.query.minAmount ? Number(req.query.minAmount) : undefined, maxAmount: req.query.maxAmount ? Number(req.query.maxAmount) : undefined };
  respondOk(res, await previewIcp(silo, filters));
}));
router.post("/google-ads/icp/export", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const b = req.body || {};
  const type = b.type === "exclusion" ? "exclusion" : "seed";
  const filters = { productCategory: b.productCategory || undefined, minAmount: typeof b.minAmount === "number" ? b.minAmount : undefined, maxAmount: typeof b.maxAmount === "number" ? b.maxAmount : undefined };
  respondOk(res, await buildHashedList(silo, filters, type));
}));

// BF_SERVER_LINKEDIN_AUDIENCE_v1 - LinkedIn Matched Audiences contact list export.
router.post("/linkedin-ads/icp/export", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const b = req.body || {};
  const type = b.type === "exclusion" ? "exclusion" : "seed";
  const filters = { productCategory: b.productCategory || undefined, minAmount: typeof b.minAmount === "number" ? b.minAmount : undefined, maxAmount: typeof b.maxAmount === "number" ? b.maxAmount : undefined };
  respondOk(res, await buildLinkedInAudienceCsv(silo, filters, type));
}));

// BF_SERVER_MARKETING_ADS_SUGGESTIONS_v1 - Maya campaign recommendations (human-approved).
router.get("/google-ads/suggestions", safeHandler(async (req: any, res: any) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
  if (!suggestionsConfigured()) { respondOk(res, { configured: false, suggestions: [] }); return; }
  // BF_SERVER_ADS_PAUSE_GUARD_v707: zero recorded conversions is not enough evidence to pause ads.
  // BF_SERVER_MAYA_ADS_INSIGHTS_v712 - apply every standing ad rule and add full-picture findings.
  const built = await buildSuggestions(days);
  const { accountConversions } = await import("../services/googleAdsNegativeGuard.js");
  const conversions = await accountConversions(days);
  const { applyAdRules } = await import("../services/adsRules.js");
  const ruled = applyAdRules(built.suggestions, { conversions });
  const { fullPictureInsights } = await import("../services/adsPicture.js");
  const insights = await fullPictureInsights(days);
  respondOk(res, { ...built, suggestions: ruled.suggestions, insights, ...(ruled.caveats.length ? { caveat: ruled.caveats[0] } : {}) });
}));
router.post("/google-ads/suggestions/apply", safeHandler(async (req: any, res: any) => {
  // BF_SERVER_ADS_WRITE_GATE_v56 - a 403, not a 200 with ok:false, so a blocked
  // attempt is visible rather than looking like an ordinary failed apply.
  if (!adsMutateAllowed()) {
    res.status(403).json({ ok: false, error: "ads_mutate_disabled", message: ADS_MUTATE_BLOCKED_REASON });
    return;
  }
  const action = req.body && req.body.action;
  if (!action || typeof action.type !== "string") { respondOk(res, { ok: false, error: "missing action" }); return; }
  // BF_SERVER_MAYA_ADS_INSIGHTS_v712 - budgets and bid strategy are Todd's alone.
  const { isToddOnlyAction } = await import("../services/adsRules.js");
  if (isToddOnlyAction(action)) {
    res.status(403).json({ ok: false, error: "todd_only", message: "Budgets and bid strategy are changed by Todd in Google Ads, not from the portal." });
    return;
  }
  respondOk(res, await applySuggestion(action));
}));

// BF_SERVER_LINKEDIN_SUGGESTIONS_v1 - Maya LinkedIn campaign recommendations (human-approved).
router.get("/linkedin-ads/suggestions", safeHandler(async (req: any, res: any) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
  if (!linkedInSuggestionsConfigured()) { respondOk(res, { configured: false, suggestions: [] }); return; }
  respondOk(res, await buildLinkedInSuggestions(days));
}));
router.post("/linkedin-ads/suggestions/apply", safeHandler(async (req: any, res: any) => {
  const action = req.body && req.body.action;
  if (!action || typeof action.type !== "string") { respondOk(res, { ok: false, error: "missing action" }); return; }
  respondOk(res, await applyLinkedInSuggestion(action));
}));

// BF_SERVER_MARKETING_EMAIL_v1 - SendGrid bulk marketing email (BF silo).
// BF_SERVER_v910_EMAIL_CONSENT - record email marketing consent for contacts the brokerage confirms are marketing
// contacts. Admin only. Never touches anyone who unsubscribed or has no email, never overwrites consent already on
// file, and records who confirmed it, when, and the source they gave.
const MISSING_EMAIL_CONSENT = `c.silo = $1 AND c.merged_into_id IS NULL AND COALESCE(c.email,'') <> ''
  AND COALESCE(c.marketing_opt_out,false) = false AND c.email_consent_basis IS NULL AND NOT ${CONSENT_SQL_FOR_EMAIL}
  AND ($2::text[] IS NULL OR COALESCE(c.tags,'{}') && $2)`;
router.get("/email/consent-gap", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const tags = Array.isArray(req.query?.tags) ? req.query.tags.map(String) : req.query?.tags ? String(req.query.tags).split(",").filter(Boolean) : null;
  const r = await pool.query(`SELECT count(*)::int AS n FROM contacts c WHERE ${MISSING_EMAIL_CONSENT}`, [silo, tags?.length ? tags : null]);
  respondOk(res, { missing: r.rows[0]?.n ?? 0 });
}));
router.post("/email/consent-record", safeHandler(async (req: any, res: any) => {
  if (String(req.user?.role ?? "").toLowerCase() !== "admin") return res.status(403).json({ ok: false, error: "admin_only", message: "Only an Admin can record consent." });
  const silo = resolveSiloFromRequest(req);
  const source = String(req.body?.source ?? "").trim().slice(0, 300);
  if (req.body?.confirm !== true || source.length < 5) {
    return res.status(400).json({ ok: false, error: "confirmation_required", message: "Say where these contacts' consent came from, and confirm." });
  }
  const tags = Array.isArray(req.body?.tags) && req.body.tags.length ? req.body.tags.map(String) : null;
  const actor = String(req.user?.userId ?? req.user?.id ?? "");
  const r = await pool.query(
    `UPDATE contacts c SET email_consent_basis = 'marketing_list', email_consent_at = now(),
            email_consent_source = $3, updated_at = now()
      WHERE ${MISSING_EMAIL_CONSENT} RETURNING c.id`,
    [silo, tags, `${source} (confirmed by user ${actor || "unknown"})`],
  );
  try {
    const { recordAuditEvent } = await import("../modules/audit/audit.service.js");
    await recordAuditEvent({ actorUserId: actor || null, targetUserId: null, targetType: "contacts", targetId: null, action: "email_consent_recorded",
      success: true, metadata: { silo, count: r.rowCount ?? 0, source, tags } });
  } catch (err) { logError("email_consent_audit_failed", { error: String((err as Error)?.message ?? err) }); }
  respondOk(res, { recorded: r.rowCount ?? 0 });
}));

router.get("/email/segments", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const tags = await pool.query(
    // BF_SERVER_v910_SEGMENT_TOTALS - every tag with an email address, n = can be emailed, total = all with that tag,
    // so a tag whose contacts lack email consent shows "1 of 60" instead of silently showing 1 (or vanishing).
    `SELECT tag, count(*) FILTER (WHERE eligible)::int AS n, count(*)::int AS total FROM (
       SELECT unnest(c.tags) AS tag, (${EMAIL_BLAST_ELIGIBLE_SQL}) AS eligible FROM contacts c
        WHERE c.silo = $1 AND COALESCE(c.email,'') <> '' -- BF_SERVER_v789_EMAIL_BLAST_CONSENT
     ) t GROUP BY tag ORDER BY total DESC, n DESC`,
    [silo],
  );
  const total = await pool.query(
    `SELECT count(*)::int AS n FROM contacts c WHERE c.silo = $1 AND ${EMAIL_BLAST_ELIGIBLE_SQL}`,
    [silo],
  );
  const withEmail = await pool.query(`SELECT count(*)::int AS n FROM contacts c WHERE c.silo = $1 AND COALESCE(c.email,'') <> ''`, [silo]);
  respondOk(res, { configured: sendgridConfigured(), all: total.rows[0]?.n ?? 0, with_email: withEmail.rows[0]?.n ?? 0, segments: tags.rows });
}));

// BF_SERVER_TEST_SEND_REAL_CONTACT_v26 - test sends hardcoded
// { first_name: "there" }, so staff could never see what a real recipient would
// get and reasonably read it as the CRM lookup being broken. It was not: real
// campaign sends merge correctly. Resolve the test recipient against contacts in
// the same silo - by email for email tests, by phone digits for SMS - and fall
// back to the old literal only when nothing matches.
async function testSendVars(silo: string, target: string, channel: "email" | "sms") {
  const fallback = { first_name: "there", name: "there", email: channel === "email" ? target : "", company: "" };
  try {
    const digits = target.replace(/\D/g, "");
    const r = channel === "email"
      ? await pool.query(
          `SELECT c.name, c.first_name, c.last_name, c.email, co.name AS company
             FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
            WHERE c.silo = $1 AND lower(c.email) = lower($2) LIMIT 1`,
          [silo, target])
      : await pool.query(
          `SELECT c.name, c.first_name, c.last_name, c.email, co.name AS company
             FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
            WHERE c.silo = $1
              AND right(regexp_replace(COALESCE(c.phone,''), '[^0-9]', '', 'g'), 10) = right($2, 10)
            LIMIT 1`,
          [silo, digits]);
    const row = r.rows[0];
    if (!row) return fallback;
    // BF_SERVER_TEST_SEND_NAME_COLUMN_v29 - prefer the same source the real send
    // uses. first_name/last_name are NULL on rows created after the v303
    // backfill, so reading them alone silently produced the "there" fallback for
    // contacts that merge perfectly well in a live campaign.
    // BF_SERVER_CI_GREEN_AND_NAME_PRECEDENCE_v30 - contacts.name is what the live
    // send merges from, so it must win outright. first_name/last_name are the
    // fallback for rows where name is blank, not the other way round.
    const split = [row.first_name, row.last_name].filter(Boolean).join(" ").trim();
    const full = String(row.name || "").trim() || split;
    return {
      first_name: full.split(/\s+/)[0] || String(row.first_name || "").trim() || "there",
      name: full || "there",
      email: String(row.email || (channel === "email" ? target : "")),
      company: String(row.company || ""),
    };
  } catch {
    return fallback;
  }
}

router.post("/email/send", safeHandler(async (req: any, res: any) => {
  if (!sendgridConfigured()) { respondOk(res, { configured: false, error: "sendgrid_not_configured", message: "SendGrid is not configured; no email was sent." }); return; }
  const silo = resolveSiloFromRequest(req);
  const b = req.body || {};
  const subject = String(b.subject || "").trim();
  const html = String(b.html || "").trim();
  if (!subject || !html) { respondOk(res, { error: "subject and html required" }); return; }
  if (b.test && typeof b.test === "string") {
    const vars = await testSendVars(silo, String(b.test), "email"); // BF_SERVER_TEST_SEND_REAL_CONTACT_v26
    const r = await sendOne({ to: b.test, subject: mergeFields(subject, vars), html: mergeFields(html, vars) });
    if (!r.ok) console.error("sendgrid_test_failed", { to: b.test, status: r.status, error: r.error });
    const linkProblems = await findBrokenLinks(html); // BF_SERVER_CAMPAIGN_LINK_CHECK_v1 - warn on a test
    respondOk(res, { test: true, ...r, brokenLinks: linkProblems, ...(linkProblems.length ? { warning: brokenLinksMessage(linkProblems) } : {}) });
    return;
  }
  // BF_SERVER_CAMPAIGN_LINK_CHECK_v1 - every link must load before a campaign is queued.
  {
    const linkProblems = await findBrokenLinks(html);
    if (linkProblems.length) {
      res.status(400).json({ error: "broken_links", message: brokenLinksMessage(linkProblems), brokenLinks: linkProblems });
      return;
    }
  }
  const tag = b.tag ? String(b.tag) : null;
  const templateId = b.templateId ? String(b.templateId) : null; // BF_SERVER_TEMPLATE_ANALYTICS_v1
  // BF_SERVER_EMAIL_HARDENING_v1 - raw email panel gains include/exclude tag
  // parity with the branded composer; previously b.tags/b.excludeTags were
  // silently dropped here and the blast targeted the whole silo.
  const includeTags = tagArr(b.tags);
  const excludeTags = tagArr(b.excludeTags);
  // BF_SERVER_v932_EMAIL_NO_TAG_ALL - no include tag = every contact (minus excluded tags and opt-outs), as the screen says.
  const options = campaignOptionsOr400(req, res, subject); // BF_SERVER_v874_MARKETING_TOOLS
  if (!options) return;
  // BF_SERVER_BLOCK_v782_VIEW_IN_BROWSER: host a public copy, inject the link.
  // BF_SERVER_EMAIL_HARDENING_v1 - landing hosting is best-effort; a failed
  // insert must not 500 the whole blast.
  let htmlOut = html;
  try {
    const { url: __viewUrl } = await createLandingPageFromHtml(html, silo, subject, req.user?.userId ?? null);
    htmlOut = withViewInBrowser(html, __viewUrl);
  } catch (e) { console.error("landing_page_failed", { error: e instanceof Error ? e.message : String(e) }); }
  // BF_SERVER_SEND_QUEUE_v1 - small blasts send inline (unchanged response);
  // large ones go to the durable background queue (no cap, no request blocking).
  const skipTextedDays = skipTextedDaysOf(b.skipTextedDays); // BF_SERVER_v923_SKIP_TEXTED
  const total = await countEmailRecipients(pool, silo, tag, includeTags, excludeTags, skipTextedDays);
  if (total === 0) { respondOk(res, { configured: true, recipients: 0, sent: 0, failed: 0, capped: false }); return; }
  // BF_SERVER_ALWAYS_QUEUE_v1 - always use the durable queue; inline sends cannot resume.
  // BF_SERVER_v791_DEAD_INLINE_SEND - countEmailRecipients returns count(*)::int (a
  // non-negative integer, 0 when no row) and total === 0 returned above, so every
  // request reaching here queues; the old inline runEmailSend fallback was unreachable.
  // BF_SERVER_SEND_LATER_v35
  let schedule;
  try {
    schedule = resolveScheduledAt((req.body ?? {}).sendAt, SEND_HOLD_MINUTES);
  } catch (err) {
    if (err instanceof SendScheduleError) {
      res.status(400).json({ error: { code: err.code, message: err.message } });
      return;
    }
    throw err;
  }
  const job = await pool.query<{ id: string; not_before: string }>(
    `INSERT INTO marketing_send_jobs (channel, silo, tag, payload, total, created_by, not_before)
     VALUES ('email', $1, $2, $3, $4, $5, $6::timestamptz) RETURNING id, not_before`,
    // BF_SERVER_EMAIL_TWO_COLUMN_ONLY_v15 - `resend` rides along in the payload
    // so the worker that picks this job up honours it too.
    [silo, tag, JSON.stringify({ subject, html: htmlOut, tags: includeTags, excludeTags, skipTextedDays, templateId, resend: b.resend === true, ...options }), total, req.user?.userId ?? null, schedule.at.toISOString()],
  );
  respondOk(res, { configured: true, queued: true, jobId: job.rows[0].id, total, notBefore: job.rows[0].not_before, holdMinutes: SEND_HOLD_MINUTES, scheduled: schedule.scheduled });
}));

// BF_SERVER_SEND_QUEUE_v1 - background blast job status (for the portal progress UI).
router.get("/send-jobs", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  // BF_SERVER_SEND_JOBS_SUBJECT_v36 - the portal renders the campaign name from
  // `subject`. BF never selected it, so every BF row fell back to `tag` (empty on
  // a whole-silo blast) and rendered "(untitled)". The subject lives in payload.
  const r = await pool.query(
    `SELECT id, channel, tag, status, total, sent, failed, error, created_at, started_at, finished_at, not_before,
            cancel_requested, payload->>'subject' AS subject, payload->>'templateId' AS template_id,
            payload->'tags' AS p_tags, payload->'excludeTags' AS p_exclude, payload->'skipTextedDays' AS p_skip
       FROM marketing_send_jobs WHERE silo = $1 ORDER BY created_at DESC LIMIT 50`,
    [silo],
  );
  // BF_SERVER_SEND_JOBS_LIVE_COUNT_v1 (Todd 2026-11-30) - a queued email reads its recipients when it sends, so a count
  // taken when it was booked (2,014 on Nov 11) goes stale as contacts are added. Show the count as it stands now.
  const arr = (v: unknown): string[] | null => (Array.isArray(v) ? v.map(String) : null);
  const jobs = [];
  for (const { p_tags, p_exclude, p_skip, ...row } of r.rows as any[]) {
    if (row.channel === "email" && row.status === "queued" && !row.started_at) {
      try {
        const skip = Number.isInteger(Number(p_skip)) && p_skip !== null ? Number(p_skip) : null;
        row.total = await countEmailRecipients(pool, silo, row.tag ?? null, arr(p_tags), arr(p_exclude), skip);
      } catch (err) {
        console.warn("send_jobs_live_count_failed", { id: row.id, message: (err as Error)?.message });
      }
    }
    jobs.push(row);
  }
  respondOk(res, { jobs });
}));
router.get("/send-jobs/:id", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const r = await pool.query(
    `SELECT id, channel, tag, status, total, sent, failed, error, created_at, started_at, finished_at, not_before,
            cancel_requested, payload->>'subject' AS subject, payload->>'templateId' AS template_id
       FROM marketing_send_jobs WHERE id = $1 AND silo = $2`,
    [req.params.id, silo],
  );
  respondOk(res, r.rows[0] || { error: "not found" });
}));

// BF_SERVER_CAMPAIGN_RECIPIENTS_v1 (Todd 2026-12-01) - who a campaign went to, and who opened or clicked, so a
// follow-up (an apology for a broken link, a reminder) can go to exactly those people.
//   GET /api/marketing/send-jobs/:id/recipients?engaged=clicked|opened
router.get("/send-jobs/:id/recipients", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const engaged = req.query.engaged === "clicked" ? "clicked" : req.query.engaged === "opened" ? "opened" : null;
  const r = await pool.query(
    `SELECT cs.contact_id::text AS contact_id, c.name, c.email, cs.sent_at, cs.opened_at, cs.clicked_at
       FROM campaign_sends cs
       JOIN marketing_send_jobs j ON j.id = cs.job_id AND j.silo = $2
       LEFT JOIN contacts c ON c.id = cs.contact_id
      WHERE cs.job_id::text = $1
        AND ($3::text IS NULL OR ($3::text = 'clicked' AND cs.clicked_at IS NOT NULL) OR ($3::text = 'opened' AND cs.opened_at IS NOT NULL))
      ORDER BY COALESCE(cs.clicked_at, cs.opened_at, cs.sent_at) DESC
      LIMIT 10000`,
    [String(req.params.id), silo, engaged],
  );
  respondOk(res, { count: r.rows.length, recipients: r.rows });
}));

// BF_SERVER_SEND_HOLD_WINDOW_v1 - cancel a queued blast during its hold window.
// BF_SERVER_SEND_KILL_SWITCH_v1 - a queued job (hold window, not started) is
// canceled outright; a running job is flagged cancel_requested so the send
// runner aborts between recipients within ~50 sends.
router.post("/send-jobs/:id/cancel", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const q = await pool.query(
    `UPDATE marketing_send_jobs
        SET status='canceled', finished_at=now(), updated_at=now()
      WHERE id = $1 AND silo = $2 AND status='queued' AND started_at IS NULL
      RETURNING id`,
    [req.params.id, silo],
  );
  if (q.rows[0]) { respondOk(res, { canceled: true, id: q.rows[0].id, phase: "held" }); return; }
  const run = await pool.query(
    `UPDATE marketing_send_jobs
        SET cancel_requested=true, updated_at=now()
      WHERE id = $1 AND silo = $2 AND status='running'
      RETURNING id`,
    [req.params.id, silo],
  );
  if (run.rows[0]) { respondOk(res, { canceled: true, id: run.rows[0].id, phase: "stopping" }); return; }
  // BF_SERVER_CANCEL_REASON_v36 - a 200 with canceled:false and no status left
  // the portal unable to explain why the row would not go away. Report the
  // terminal status so the UI can say what actually happened.
  const cur = await pool.query<{ status: string }>(
    `SELECT status FROM marketing_send_jobs WHERE id = $1 AND silo = $2`,
    [req.params.id, silo],
  );
  const status = cur.rows[0]?.status ?? null;
  respondOk(res, { canceled: false, status, reason: status ? "already finished" : "not found" });
}));

// BF_SERVER_MARKETING_SMS_v1 - bulk SMS + 36h fallback-email cascade (BF silo).
// BF_SERVER_SMS_AUDIENCE_INCL_EXCL_v1 - tag segments for SMS, parity with email, and the
// counts now reflect CASL eligibility. `all` is who we may lawfully text today;
// `ineligible` is the gap, so the portal shows why the audience shrank instead of
// silently shipping a smaller number.
router.get("/sms/segments", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const tags = await pool.query(
    `SELECT tag, count(*)::int AS n FROM (
       SELECT unnest(c.tags) AS tag FROM contacts c
        WHERE c.silo = $1 AND ${SMS_ELIGIBLE_SQL}
     ) t GROUP BY tag ORDER BY n DESC`,
    [silo],
  );
  const all = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM contacts c WHERE c.silo = $1 AND ${SMS_ELIGIBLE_SQL}`, [silo]);
  const withMobile = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM contacts c
      WHERE c.silo = $1 AND COALESCE(c.phone,'') <> '' AND (c.line_type IS NULL OR c.line_type = 'mobile')`, [silo]);
  // BF_SERVER_SMS_ALL_COUNT_EXACT_v1 (Dec 23) - "Everyone you can text (6454)" while the button said "Send to 206":
  // the label counted consent only, the send also needs a Canadian mobile and one text per phone. Use the send's count.
  const consented = all.rows[0]?.n ?? 0;
  const eligible = await countSmsRecipients(pool, silo, null).catch((e: unknown) => { console.error("[marketing.sms.segments] exact_count_failed", (e as Error)?.message); return consented; });
  const mobiles = withMobile.rows[0]?.n ?? 0;
  respondOk(res, {
    configured: smsMarketingConfigured(),
    all: eligible,
    segments: tags.rows,
    // BF_SERVER_SMS_AUDIENCES_v726 - audiences no tag can express (exact counts come from /sms/audience-count).
    audiences: (await import("../services/marketingSendRunner.js")).SMS_AUDIENCES,
    mobiles,
    ineligible: Math.max(0, mobiles - eligible),
  });
}));

router.post("/sms/send", safeHandler(async (req: any, res: any) => {
  if (!smsMarketingConfigured()) { respondOk(res, { configured: false }); return; }
  const silo = resolveSiloFromRequest(req);
  const b = req.body || {};
  const body = String(b.body || "").trim();
  if (!body) { respondOk(res, { error: "message body required" }); return; }
  if (b.test && typeof b.test === "string") {
    const text = renderMarketingSms({
      body,
      vars: await testSendVars(silo, String(b.test), "sms"), // BF_SERVER_TEST_SEND_REAL_CONTACT_v26
      link: b.linkUrl ? String(b.linkUrl) : null,
    });
    const r = await sendMarketingSms(b.test, text);
    const linkProblems = await findBrokenLinks(`${body} ${b.linkUrl ?? ""}`); // BF_SERVER_CAMPAIGN_LINK_CHECK_v1
    respondOk(res, { test: true, preview: text, ...r, brokenLinks: linkProblems, ...(linkProblems.length ? { warning: brokenLinksMessage(linkProblems) } : {}) });
    return;
  }
  {
    const linkProblems = await findBrokenLinks(`${body} ${b.linkUrl ?? ""}`); // BF_SERVER_CAMPAIGN_LINK_CHECK_v1
    if (linkProblems.length) {
      res.status(400).json({ error: "broken_links", message: brokenLinksMessage(linkProblems), brokenLinks: linkProblems });
      return;
    }
  }
  const tag = b.tag ? String(b.tag) : null;
  const templateId = b.templateId ? String(b.templateId) : null; // BF_SERVER_TEMPLATE_ANALYTICS_v1
  const linkUrl = b.linkUrl ? String(b.linkUrl) : null;
  const fbSubject = b.fallbackSubject ? String(b.fallbackSubject) : null;
  const fbHtml = b.fallbackHtml ? String(b.fallbackHtml) : null;
  const includeTags = tagArr(b.tags);       // BF_SERVER_SMS_AUDIENCE_INCL_EXCL_v1
  const excludeTags = tagArr(b.excludeTags);
  // BF_SERVER_SEND_QUEUE_SMS_v1 - small blasts inline; large ones queue (no cap, no blocking).
  // BF_SERVER_SMS_CASCADE_COMPLETE_v12 - the audience is wider when a fallback
  // email exists, so the number shown must be computed the same way.
  const total = await countSmsRecipients(pool, silo, tag, includeTags, excludeTags, Boolean(fbHtml));
  if (total === 0) { respondOk(res, { configured: true, recipients: 0, smsSent: 0, emailSent: 0, failed: 0 }); return; }
  // BF_SERVER_SMS_SEND_SAFETY_v710
  const expected = b.expectedCount === undefined || b.expectedCount === null ? null : Number(b.expectedCount);
  if (expected !== null && Number.isFinite(expected) && expected !== total) {
    res.status(409).json({ error: { code: "audience_changed", message: `The audience is now ${total}, not ${expected}. Check it and confirm again.` }, total });
    return;
  }
  let schedule;
  try {
    schedule = resolveScheduledAt((req.body ?? {}).sendAt, SEND_HOLD_MINUTES);
  } catch (err) {
    if (err instanceof SendScheduleError) {
      res.status(400).json({ error: { code: err.code, message: err.message } });
      return;
    }
    throw err;
  }
  const dup = await pool.query<{ id: string; not_before: string; total: number }>(
    `SELECT id, not_before, total FROM marketing_send_jobs
      WHERE channel = 'sms' AND silo = $1 AND status IN ('queued','running')
        AND payload->>'body' = $2 AND created_at > now() - interval '1 minute'
      ORDER BY created_at DESC LIMIT 1`, [silo, body],
  );
  if (dup.rows[0]) {
    respondOk(res, { configured: true, queued: true, jobId: dup.rows[0].id, total: dup.rows[0].total, notBefore: dup.rows[0].not_before, holdMinutes: SEND_HOLD_MINUTES, duplicate: true });
    return;
  }
  const job = await pool.query<{ id: string; not_before: string }>(
    `INSERT INTO marketing_send_jobs (channel, silo, tag, payload, total, created_by, not_before)
     VALUES ('sms', $1, $2, $3, $4, $5, $6::timestamptz) RETURNING id, not_before`,
    [silo, tag, JSON.stringify({ body, linkUrl, fbSubject, fbHtml, templateId, tags: includeTags, excludeTags }), total, req.user?.userId ?? null, schedule.at.toISOString()],
  );
  respondOk(res, { configured: true, queued: true, jobId: job.rows[0].id, total, notBefore: job.rows[0].not_before, holdMinutes: SEND_HOLD_MINUTES, scheduled: schedule.scheduled });
}));

// BF_SERVER_v935_SMS_PLAIN_SEGMENTS - what a text will cost before it is sent: the exact text a recipient gets (plain
// quotes, short link, opt-out line), its segments and an estimate for the audience.
//   POST /api/marketing/sms/preview { body, linkUrl?, recipients? }
router.post("/sms/preview", safeHandler(async (req: any, res: any) => {
  const b = req.body || {};
  const body = String(b.body || "");
  const text = renderMarketingSms({ body, vars: { first_name: "Alexandra", name: "Alexandra Smith", company: "Northern Lights Trucking" }, link: b.linkUrl ? SHORT_LINK_SAMPLE() : null });
  const raw = smsSegments(body);
  const seg = smsSegments(text);
  const recipients = Math.max(0, Math.floor(Number(b.recipients) || 0));
  const price = smsSegmentPrice();
  respondOk(res, {
    text, encoding: seg.encoding, characters: seg.characters, segments: seg.segments,
    replaced: raw.nonGsm.filter((c) => !seg.nonGsm.includes(c)), nonGsm: seg.nonGsm,
    pricePerSegmentUsd: price, perTextUsd: +(seg.segments * price).toFixed(4), recipients,
    estimatedUsd: +(seg.segments * price * recipients).toFixed(2),
  });
}));

router.get("/sms/audience-count", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const tag = typeof req.query.tag === "string" && req.query.tag.trim() ? req.query.tag.trim() : null;
  const n = await countSmsRecipients(pool, silo, tag, tagArr(req.query.include), tagArr(req.query.exclude), req.query.fallback === "1");
  respondOk(res, { n });
}));

router.get("/clarity", safeHandler(async (req: any, res: any) => {
  const days = Math.min(Math.max(Number(req.query.days) || 3, 1), 3);
  if (!clarityConfigured()) { respondOk(res, { configured: false }); return; }
  const report = await runClarityReport(days);
  respondOk(res, report ?? { configured: false });
}));

// BF_EMAIL_TEMPLATE_ROUTES_v1 - branded email template (BF): save/load, image upload, preview, send.
const emailAssetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

async function uploadMarketingImage(buf: Buffer, contentType: string, ext: string): Promise<string | null> {
  const conn = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!conn) return null;
  const containerName = process.env.AZURE_STORAGE_CONTAINER_MARKETING || "marketing-assets";
  const svc = BlobServiceClient.fromConnectionString(conn);
  const container = svc.getContainerClient(containerName);
  await container.createIfNotExists({ access: "blob" });
  const blob = container.getBlockBlobClient(`email/${randomUUID()}${ext}`);
  await blob.uploadData(buf, { blobHTTPHeaders: { blobContentType: contentType || "application/octet-stream" } });
  return blob.url;
}

function templateFieldsFromBody(b: any): BrandedEmailFields {
  return {
    headline: String(b.headline || ""),
    heroUrl: String(b.heroUrl || ""),
    heroLink: String(b.heroLink || ""),
    body: String(b.body || ""),
    ctaLabel: String(b.ctaLabel || ""),
    ctaUrl: String(b.ctaUrl || ""),
    image2Url: String(b.image2Url || ""),
    image2Link: String(b.image2Link || ""),
    // BF_EMAIL_TWO_COLUMN_FIELDS_v1 - templateFieldsFromBody is the ONLY path
    // from composer payload to renderBrandedEmail. The renderer accepts the
    // second column under three alias sets (headline2/body2, secondHeadline/
    // secondBody, rightHeadline/rightBody) but this mapper forwarded NONE of
    // them, so a second column typed in the composer was silently dropped from
    // both the preview and the send. Forward the canonical pair plus the
    // right-hand image, and accept any alias the caller sends.
    headline2: String(b.headline2 || b.secondHeadline || b.rightHeadline || b.column2Headline || ""),
    body2: String(b.body2 || b.secondBody || b.rightBody || b.column2Body || ""),
    rightImageUrl: String(b.rightImageUrl || b.column2ImageUrl || ""),
    rightImageLink: String(b.rightImageLink || b.column2ImageLink || ""),
    cta2Label: String(b.cta2Label || ""),
    cta2Url: String(b.cta2Url || ""),
  };
}

router.get("/email/template", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const r = await pool.query(`SELECT headline, hero_url, hero_link, body, cta_label, cta_url, image2_url, image2_link, headline2, body2, right_image_url, right_image_link, cta2_label, cta2_url FROM marketing_email_template WHERE silo = $1`, [silo]);
  const row: any = r.rows[0] || {};
  // BF_EMAIL_TEMPLATE_SECOND_COLUMN_v1 - a one-column template stores these
  // empty and reloads as one column; a two-column template reloads with both.
  respondOk(res, { template: {
    headline: row.headline ?? "", heroUrl: row.hero_url ?? "", heroLink: row.hero_link ?? "",
    body: row.body ?? "", ctaLabel: row.cta_label ?? "", ctaUrl: row.cta_url ?? "",
    image2Url: row.image2_url ?? "", image2Link: row.image2_link ?? "",
    headline2: row.headline2 ?? "", body2: row.body2 ?? "",
    rightImageUrl: row.right_image_url ?? "", rightImageLink: row.right_image_link ?? "",
    cta2Label: row.cta2_label ?? "", cta2Url: row.cta2_url ?? "",
  } });
}));

router.post("/email/template", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const f = templateFieldsFromBody(req.body || {});
  await pool.query(
    `INSERT INTO marketing_email_template (silo, headline, hero_url, hero_link, body, cta_label, cta_url, image2_url, image2_link, headline2, body2, right_image_url, right_image_link, cta2_label, cta2_url, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())
     ON CONFLICT (silo) DO UPDATE SET headline=$2, hero_url=$3, hero_link=$4, body=$5, cta_label=$6, cta_url=$7, image2_url=$8, image2_link=$9, headline2=$10, body2=$11, right_image_url=$12, right_image_link=$13, cta2_label=$14, cta2_url=$15, updated_at=now()`,
    [silo, f.headline, f.heroUrl, f.heroLink, f.body, f.ctaLabel, f.ctaUrl, f.image2Url, f.image2Link,
     f.headline2 ?? "", f.body2 ?? "", f.rightImageUrl ?? "", f.rightImageLink ?? "",
     f.cta2Label ?? "", f.cta2Url ?? ""],
  );
  respondOk(res, { saved: true });
}));

router.post("/email/template/preview", safeHandler(async (req: any, res: any) => {
  respondOk(res, { html: renderBrandedEmail(templateFieldsFromBody(req.body || {})) });
}));

router.post("/email/assets/upload", emailAssetUpload.single("file"), safeHandler(async (req: any, res: any) => {
  const file = (req as any).file as { buffer: Buffer; originalname: string; mimetype: string } | undefined;
  if (!file || !file.buffer || !file.buffer.length) { respondOk(res, { error: "no file" }); return; }
  if (!/^image\//.test(file.mimetype || "")) { respondOk(res, { error: "image files only" }); return; }
  try {
    const ext = (path.extname(file.originalname || "") || ".png").toLowerCase();
    const url = await uploadMarketingImage(file.buffer, file.mimetype, ext);
    if (!url) { respondOk(res, { error: "storage not configured" }); return; }
    respondOk(res, { url });
  } catch {
    respondOk(res, { error: "upload failed (check Allow Blob public access)" });
  }
}));

// BF_SERVER_EMAIL_AUDIENCE_INCL_EXCL_v1 - sanitize a tag list from body/query.
// BF_SERVER_v789_EMAIL_BLAST_CONSENT - an empty include list used to mean "the whole
// silo". Like sequences (BF_SERVER_SEQUENCE_CONSENT_GATE_v31) a blast now fails closed:
// no tag and no include tags is no audience.
export function emailAudienceMissing(tag: string | null, includeTags: string[] | null): boolean {
  return !(tag && tag.trim()) && !(includeTags && includeTags.length > 0);
}

export { skipTextedDaysOf } from "../services/marketingSendRunner.js"; // BF_SERVER_v923_SKIP_TEXTED

function tagArr(v: unknown): string[] | null {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const out = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
  return out.length ? out : null;
}

// BF_SERVER_EMAIL_AUDIENCE_INCL_EXCL_v1 - live recipient count for an
// include/exclude tag combination (branded email composer preview).
router.get("/email/audience-count", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const include = tagArr(req.query.include);
  const exclude = tagArr(req.query.exclude);
  const n = await countEmailRecipients(pool, silo, null, include, exclude, skipTextedDaysOf(req.query.skipTexted)); // BF_SERVER_v923_SKIP_TEXTED
  respondOk(res, { n });
}));

router.post("/email/send-template", safeHandler(async (req: any, res: any) => {
  if (!sendgridConfigured()) { respondOk(res, { configured: false, error: "sendgrid_not_configured", message: "SendGrid is not configured; no email was sent." }); return; }
  const silo = resolveSiloFromRequest(req);
  const b = req.body || {};
  const subject = String(b.subject || "").trim();
  if (!subject) { respondOk(res, { error: "subject required" }); return; }
  const html = renderBrandedEmail(templateFieldsFromBody(b));
  if (b.test && typeof b.test === "string") {
    const vars = await testSendVars(silo, String(b.test), "email"); // BF_SERVER_TEST_SEND_REAL_CONTACT_v26
    const r = await sendOne({ to: b.test, subject: mergeFields(subject, vars), html: mergeFields(html, vars) });
    const linkProblems = await findBrokenLinks(html); // BF_SERVER_CAMPAIGN_LINK_CHECK_v1 - warn on a test
    respondOk(res, { test: true, ...r, brokenLinks: linkProblems, ...(linkProblems.length ? { warning: brokenLinksMessage(linkProblems) } : {}) });
    return;
  }
  { // BF_SERVER_CAMPAIGN_LINK_CHECK_v1 - every link must load before a campaign is queued.
    const linkProblems = await findBrokenLinks(html);
    if (linkProblems.length) { res.status(400).json({ error: "broken_links", message: brokenLinksMessage(linkProblems), brokenLinks: linkProblems }); return; }
  }
  const tag = b.tag ? String(b.tag) : null;
  const templateId = b.templateId ? String(b.templateId) : null; // BF_SERVER_TEMPLATE_ANALYTICS_SENDTPL_v1
  // BF_SERVER_EMAIL_AUDIENCE_INCL_EXCL_v1 - multi-tag include/exclude audience.
  const includeTags = tagArr(b.tags);
  const excludeTags = tagArr(b.excludeTags);
  // BF_SERVER_v932_EMAIL_NO_TAG_ALL - no include tag = every contact (minus excluded tags and opt-outs), as the screen says.
  const options = campaignOptionsOr400(req, res, subject); // BF_SERVER_v874_MARKETING_TOOLS
  if (!options) return;
  // BF_SERVER_BLOCK_v782_VIEW_IN_BROWSER
  // BF_SERVER_EMAIL_HARDENING_v1 - landing hosting is best-effort here too.
  let htmlOut = html;
  try {
    const { url: __viewUrl } = await createLandingPageFromHtml(html, silo, subject, req.user?.userId ?? null);
    htmlOut = withViewInBrowser(html, __viewUrl);
  } catch (e) { console.error("landing_page_failed", { error: e instanceof Error ? e.message : String(e) }); }
  const skipTextedDays = skipTextedDaysOf(b.skipTextedDays); // BF_SERVER_v923_SKIP_TEXTED
  const total = await countEmailRecipients(pool, silo, tag, includeTags, excludeTags, skipTextedDays);
  if (total === 0) { respondOk(res, { configured: true, recipients: 0, sent: 0, failed: 0 }); return; }
  // BF_SERVER_ALWAYS_QUEUE_v1 - always use the durable queue; inline sends cannot resume.
  // BF_SERVER_v791_DEAD_INLINE_SEND - countEmailRecipients returns count(*)::int (a
  // non-negative integer, 0 when no row) and total === 0 returned above, so every
  // request reaching here queues; the old inline runEmailSend fallback was unreachable.
  // BF_SERVER_SEND_LATER_v35
  let schedule;
  try {
    schedule = resolveScheduledAt((req.body ?? {}).sendAt, SEND_HOLD_MINUTES);
  } catch (err) {
    if (err instanceof SendScheduleError) {
      res.status(400).json({ error: { code: err.code, message: err.message } });
      return;
    }
    throw err;
  }
  const job = await pool.query<{ id: string; not_before: string }>(
    `INSERT INTO marketing_send_jobs (channel, silo, tag, payload, total, created_by, not_before) VALUES ('email', $1, $2, $3, $4, $5, $6::timestamptz) RETURNING id, not_before`,
    // BF_SERVER_EMAIL_TWO_COLUMN_ONLY_v15 - `resend` rides along in the payload
    // so the worker that picks this job up honours it too.
    [silo, tag, JSON.stringify({ subject, html: htmlOut, tags: includeTags, excludeTags, skipTextedDays, templateId, resend: b.resend === true, ...options }), total, req.user?.userId ?? null, schedule.at.toISOString()],
  );
  respondOk(res, { configured: true, queued: true, jobId: job.rows[0].id, total, notBefore: job.rows[0].not_before, holdMinutes: SEND_HOLD_MINUTES, scheduled: schedule.scheduled });
}));

// BF_SERVER_BLOCK_v783_MARKETING_TEMPLATES — named templates per channel.
router.get("/templates", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const channel = String(req.query.channel || "").trim();
  const params: any[] = [silo];
  let where = "silo = $1";
  if (channel) { params.push(channel); where += ` AND channel = $${params.length}`; }
  // BF_SERVER_EMAIL_TEMPLATE_FULL_FIELDS_v1 - also return html and link_url so the composer can restore the
  // full template (headline/hero/CTA live inside html) and show the landing URL
  // on pick. Previously only body+subject came back.
  const r = await pool.query(
    `SELECT id, channel, name, body, link_url, subject, html, fields, updated_at
       FROM marketing_template WHERE ${where} ORDER BY updated_at DESC LIMIT 200`,
    params,
  );
  // BF_SERVER_TEMPLATE_LANDING_BACKFILL_v28 - v25 rebuilt the URL on save only,
  // so a row written while LANDING_BASE_URL was wrong kept displaying the broken
  // string every time the template was loaded. Rebuild on read as well: the slug
  // is the only durable part, the host is always derived from current config.
  respondOk(res, {
    items: r.rows.map((row: any) => {
      const slug = slugFromLandingUrl(row.link_url);
      return { ...row, landingUrl: slug ? landingUrlForSlug(slug) : (row.link_url ?? null) };
    }),
  });
}));

router.post("/templates", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const b = req.body || {};
  const channel = String(b.channel || "").trim();
  const name = String(b.name || "").trim();
  if (!channel || !name) { respondOk(res, { error: "channel and name required" }); return; }
  // BF_SERVER_EMAIL_TEMPLATE_LANDING_v1 - an email template also hosts a public landing-page copy
  // and returns its URL, so the operator can paste it into an SMS template for a sequence.
  // BF_SERVER_TEMPLATE_SAVE_BY_NAME_v18 - saving under an existing name UPDATES
  // that template instead of inserting a second one. There is no unique index on
  // (silo, channel, name) and none is added here: a UNIQUE migration would fail
  // outright on any duplicates already in the table and a failed migration
  // crash-loops the App Service. Resolving by lookup is safe on dirty data.
  const prior = await pool.query(
    `SELECT id, link_url FROM marketing_template
      WHERE silo = $1 AND channel = $2 AND name = $3
      ORDER BY updated_at DESC LIMIT 1`,
    [silo, channel, name],
  );
  const priorRow = prior.rows[0] ?? null;

  let landingUrl: string | null = b.linkUrl ?? null;
  if (channel === "email" && b.html) {
    try {
      const priorSlug = slugFromLandingUrl(priorRow?.link_url);
      const title = String(b.subject || name || "Boreal");
      // Rewrite the existing page in place so links already sent stay live and
      // show the current copy. Fall through to a new page if the slug is gone.
      if (priorSlug && await updateLandingPageHtml(priorSlug, String(b.html), title)) {
        // BF_SERVER_LANDING_URL_REBUILD_v25 - rebuild from the current base
        // instead of trusting the stored string. Keeping the slug means links
        // already sent stay live; rebuilding the host means a value written
        // while LANDING_BASE_URL was wrong self-heals on the next save.
        landingUrl = landingUrlForSlug(priorSlug);
      } else {
        const lp = await createLandingPageFromHtml(String(b.html), silo, title, req.user?.userId ?? null);
        landingUrl = lp.url;
      }
    } catch (e) {
      console.error("email_template_landing_failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // BF_SERVER_TEMPLATE_FIELDS_ROUNDTRIP_v17 - persist the whole composer state.
  // Without this only subject/body/html survived, so loading a saved template
  // left the previous template's headline, images and buttons in the form and
  // the right column empty.
  const fields = b.fields && typeof b.fields === "object" ? JSON.stringify(b.fields) : null;
  let id: string;
  let replaced = false;
  if (priorRow) {
    await pool.query(
      `UPDATE marketing_template
          SET body = $2, link_url = $3, subject = $4, html = $5, fields = $6, updated_at = now()
        WHERE id = $1`,
      [priorRow.id, b.body ?? null, landingUrl, b.subject ?? null, b.html ?? null, fields],
    );
    id = priorRow.id;
    replaced = true;
  } else {
    const r = await pool.query(
      `INSERT INTO marketing_template (silo, channel, name, body, link_url, subject, html, fields, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [silo, channel, name, b.body ?? null, landingUrl, b.subject ?? null, b.html ?? null, fields, req.user?.userId ?? null],
    );
    id = r.rows[0].id;
  }
  respondOk(res, { id, saved: true, landingUrl, replaced });
}));

// BF_SERVER_EMAIL_LINK_CLICKS_v19 - which links people actually clicked.
// GET /api/marketing/link-clicks            -> every link, last 90 days
// GET /api/marketing/link-clicks?templateId= -> one template
// GET /api/marketing/link-clicks?days=30
router.get("/link-clicks", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const templateId = String(req.query.templateId || "").trim();
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 90));
  const params: any[] = [silo, days];
  let where = "silo = $1 AND clicked_at > now() - ($2 || ' days')::interval";
  if (templateId) { params.push(templateId); where += ` AND template_id = $${params.length}`; }
  const r = await pool.query(
    `SELECT url,
            count(*)::int AS clicks,
            count(DISTINCT contact_id)::int AS contacts,
            max(clicked_at) AS last_clicked
       FROM email_link_clicks
      WHERE ${where}
      GROUP BY url
      ORDER BY clicks DESC, last_clicked DESC
      LIMIT 200`,
    params,
  );
  respondOk(res, { items: r.rows, days, templateId: templateId || null });
}));

// BF_SERVER_EMAIL_LINK_CLICKS_v19 - who clicked one specific link.
router.get("/link-clicks/contacts", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const url = String(req.query.url || "").trim();
  if (!url) { respondOk(res, { items: [] }); return; }
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 90));
  const r = await pool.query(
    `SELECT c.id, c.first_name, c.last_name, c.email,
            count(*)::int AS clicks,
            max(e.clicked_at) AS last_clicked
       FROM email_link_clicks e
       JOIN contacts c ON c.id::text = e.contact_id
      WHERE e.silo = $1 AND e.url = $2
        AND e.clicked_at > now() - ($3 || ' days')::interval
      GROUP BY c.id, c.first_name, c.last_name, c.email
      ORDER BY last_clicked DESC
      LIMIT 500`,
    [silo, url, days],
  );
  respondOk(res, { items: r.rows, url, days });
}));

router.delete("/templates/:id", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  await pool.query("DELETE FROM marketing_template WHERE id = $1 AND silo = $2", [String(req.params.id), silo]);
  respondOk(res, { deleted: true });
}));

// BF_SERVER_TEMPLATE_ANALYTICS_v1 - per-template sends/opens/clicks/replies. Sends/opens/clicks
// from the template_send_events ledger; replies attributed to the last template sent to that
// contact before an inbound message ("last-template-sent" heuristic). Forward-only by design.
router.get("/templates/analytics", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const r = await pool.query(
    `SELECT t.id, t.channel, t.name, t.updated_at,
            COALESCE(s.sends, 0)::int   AS sends,
            COALESCE(s.opens, 0)::int   AS opens,
            COALESCE(s.clicks, 0)::int  AS clicks,
            COALESCE(rp.replies, 0)::int AS replies
       FROM marketing_template t
       LEFT JOIN (
         SELECT template_id,
                count(*)          AS sends,
                count(opened_at)  AS opens,
                count(clicked_at) AS clicks
           FROM template_send_events
          WHERE silo = $1
          GROUP BY template_id
       ) s ON s.template_id = t.id::text
       LEFT JOIN (
         -- BF_SERVER_REPLY_CHANNEL_MATCH_v1 - only count an inbound message as a
         -- reply to a template when the CHANNEL matches: an email template counts
         -- inbound email, an SMS template counts inbound SMS. Without this, an
         -- inbound SMS from a contact whose last template was an email blast was
         -- miscounted as an "email reply" (the phantom "15 replies" bug).
         SELECT tse.template_id, count(*) AS replies
           FROM communications_messages m
           JOIN LATERAL (
             SELECT e.template_id, e.channel
               FROM template_send_events e
              WHERE e.contact_id = m.contact_id::text AND e.sent_at < m.created_at
              ORDER BY e.sent_at DESC
              LIMIT 1
           ) tse ON true
          WHERE m.direction = 'inbound' AND m.silo = $1
            AND m.type = tse.channel
          GROUP BY tse.template_id
       ) rp ON rp.template_id = t.id::text
      WHERE t.silo = $1
      ORDER BY t.updated_at DESC
      LIMIT 200`,
    [silo],
  );
  respondOk(res, { items: r.rows });
}));

// BF_SERVER_SEQUENCE_SEGMENTS_v1 — sequence steps may send email or SMS, so the
// audience includes every contact reachable through either channel. Keep this
// separate from /sms/segments, whose stricter eligibility is correct for blasts.
router.get("/segments", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const reachable = `(COALESCE(c.email,'') <> '' OR COALESCE(c.phone,'') <> '')
                     AND COALESCE(c.marketing_opt_out,false) = false`;
  const tags = await pool.query(
    `SELECT tag, count(*)::int AS n FROM (
       SELECT unnest(c.tags) AS tag FROM contacts c
        WHERE c.silo = $1 AND ${reachable}
     ) t GROUP BY tag ORDER BY n DESC`,
    [silo],
  );
  const total = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM contacts c
      WHERE c.silo = $1 AND ${reachable}`,
    [silo],
  );
  respondOk(res, { all: total.rows[0]?.n ?? 0, segments: tags.rows });
}));

// BF_SERVER_BLOCK_v785_SEQUENCES — drip sequence CRUD + activate/pause.
router.get("/sequences", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const r = await pool.query(
    `SELECT s.id, s.name, s.audience_tag, s.audience_include_tags, s.audience_exclude_tags, s.status, s.stop_on_reply, s.created_at,
            (SELECT count(*)::int FROM marketing_sequence_steps st WHERE st.sequence_id=s.id) AS steps,
            (SELECT count(*)::int FROM marketing_sequence_enrollments e WHERE e.sequence_id=s.id) AS enrolled,
            (SELECT count(*)::int FROM marketing_sequence_enrollments e WHERE e.sequence_id=s.id AND e.status='active') AS active,
            (SELECT count(*)::int FROM marketing_sequence_enrollments e WHERE e.sequence_id=s.id AND e.status='completed') AS completed,
            (SELECT count(*)::int FROM marketing_sequence_enrollments e WHERE e.sequence_id=s.id AND e.status='replied') AS replied,
            -- BF_SERVER_SEQUENCE_TSE_METRICS_v1 - email sends/opens/clicks from the
            -- authoritative template_send_events ledger (same source Template
            -- Performance uses), attributed via the sequence's step templates. The old
            -- sequence-specific ledgers under-counted sends (804 vs 1631 real) and
            -- barely tracked opens (3 vs 456 real).
            (SELECT count(*)::int FROM template_send_events tse
               WHERE tse.channel='email' AND tse.silo=s.silo
                 AND tse.template_id IN (SELECT st.template_id::text FROM marketing_sequence_steps st
                                          WHERE st.sequence_id=s.id AND st.template_id IS NOT NULL)) AS emails_sent,
            (SELECT count(*)::int FROM crm_timeline_events t WHERE t.event_type='sequence_step_sent' AND t.payload->>'sequenceId'=s.id::text AND t.payload->>'channel'='sms') AS sms_sent,
            (SELECT count(*)::int FROM sequence_sends ss WHERE ss.sequence_id=s.id AND ss.channel='sms' AND ss.clicked_at IS NOT NULL) AS sms_clicks,
            (SELECT count(tse.opened_at)::int FROM template_send_events tse
               WHERE tse.channel='email' AND tse.silo=s.silo
                 AND tse.template_id IN (SELECT st.template_id::text FROM marketing_sequence_steps st
                                          WHERE st.sequence_id=s.id AND st.template_id IS NOT NULL)) AS email_opens,
            (SELECT count(tse.clicked_at)::int FROM template_send_events tse
               WHERE tse.channel='email' AND tse.silo=s.silo
                 AND tse.template_id IN (SELECT st.template_id::text FROM marketing_sequence_steps st
                                          WHERE st.sequence_id=s.id AND st.template_id IS NOT NULL)) AS email_clicks,
            (SELECT count(*)::int FROM marketing_sequence_enrollments e JOIN contacts c ON c.id=e.contact_id WHERE e.sequence_id=s.id AND c.marketing_opt_out=true) AS unsubscribed
       FROM marketing_sequences s WHERE s.silo=$1 ORDER BY s.created_at DESC LIMIT 200`,
    [silo]);
  respondOk(res, { items: r.rows });
}));

router.get("/sequences/:id", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const s = await pool.query(`SELECT id, name, audience_tag, audience_include_tags, audience_exclude_tags, status, stop_on_reply, quiet_start, quiet_end FROM marketing_sequences WHERE id=$1 AND silo=$2`, [String(req.params.id), silo]);
  if (s.rowCount === 0) { respondOk(res, { item: null }); return; }
  const steps = await pool.query(`SELECT step_order, channel, wait_minutes, condition, subject, body, html, link_url, template_id, sms_template_id, email_template_id, assignee_user_id, task_type, task_priority, task_queue_id, task_pause FROM marketing_sequence_steps WHERE sequence_id=$1 ORDER BY step_order ASC`, [String(req.params.id)]);
  respondOk(res, { item: s.rows[0], steps: steps.rows });
}));

// BF_SERVER_SEQ_AUTO_TEMPLATES_v1
const uuidOrNull = (v: unknown): string | null =>
  typeof v === "string" && /^[0-9a-fA-F-]{36}$/.test(v.trim()) ? v.trim() : null;

// BF_SERVER_SEQ_AUDIENCE_TAGS_v1 — normalize API input to unique, non-empty tags.
const tagList = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.map((tag) => String(tag).trim()).filter(Boolean))] : [];

router.post("/sequences", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const b = req.body || {};
  const name = String(b.name || "").trim();
  const steps = Array.isArray(b.steps) ? b.steps : [];
  if (!name || steps.length === 0) { respondOk(res, { error: "name and at least one step required" }); return; }
  const seq = await pool.query(
    `INSERT INTO marketing_sequences (silo, name, audience_tag, audience_include_tags, audience_exclude_tags, stop_on_reply, quiet_start, quiet_end, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [silo, name, b.audienceTag ? String(b.audienceTag) : null,
     tagList(b.includeTags ?? b.audienceIncludeTags), tagList(b.excludeTags ?? b.audienceExcludeTags),
     b.stopOnReply !== false, Number(b.quietStart ?? 9), Number(b.quietEnd ?? 21), req.user?.userId ?? null]);
  const seqId = seq.rows[0].id;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i] || {};
    await pool.query(
      // BF_SERVER_SEQ_TASK_STEP_v1 - task-step fields ride along.
      // BF_SERVER_SEQ_AUTO_TEMPLATES_v1 - an auto step carries a template per
      // channel. Accepts camelCase or snake_case so the shared canvas can send
      // either. uuid-guarded so a stray value cannot 500 the whole save on the cast.
      // BF_SERVER_SEQ_STEP_ASSIGNEE_v1 - who a task step is for. uuid-guarded so a
      // stray value cannot 500 the whole save on the cast.
      `INSERT INTO marketing_sequence_steps (sequence_id, step_order, channel, wait_minutes, condition, subject, body, html, link_url, template_id, sms_template_id, email_template_id, assignee_user_id, task_type, task_priority, task_queue_id, task_pause)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [seqId, i, String(st.channel || "email"), Number(st.waitMinutes ?? 0), String(st.condition || "always"), st.subject ?? null, st.body ?? null, st.html ?? null, st.linkUrl ?? null, st.templateId ?? null,
       uuidOrNull(st.smsTemplateId ?? st.sms_template_id), uuidOrNull(st.emailTemplateId ?? st.email_template_id),
       uuidOrNull(st.assigneeUserId ?? st.assignee_user_id),
       st.taskType ?? null, st.taskPriority ?? null, st.taskQueueId ?? null, st.taskPause !== false]);
  }
  respondOk(res, { id: seqId, saved: true });
}));

router.post("/sequences/:id/activate", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const id = String(req.params.id);
  const upd = await pool.query(`UPDATE marketing_sequences SET status='active', updated_at=now() WHERE id=$1 AND silo=$2 RETURNING id`, [id, silo]);
  if (upd.rowCount === 0) { respondOk(res, { error: "not found" }); return; }
  const enrolled = await enrollSequence(pool, id);
  respondOk(res, { activated: true, enrolled });
}));

// BF_SERVER_SEQ_ENROLL_CONTACTS_v1 - enroll contacts picked in the CRM list view.
// This intentionally works while paused; activation controls processing, not enrollment.
router.post("/sequences/:id/enroll", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const id = String(req.params.id);
  const owns = await pool.query(`SELECT 1 FROM marketing_sequences WHERE id=$1 AND silo=$2`, [id, silo]);
  if (owns.rowCount === 0) { respondOk(res, { error: "not found" }); return; }
  const raw = Array.isArray(req.body?.contactIds) ? req.body.contactIds : [];
  const ids = [...new Set(raw.map((value: unknown) => String(value).trim()).filter((value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)))] as string[];
  if (!ids.length) { respondOk(res, { error: "contactIds required" }); return; }
  // BF_SERVER_ENROLL_SKIPS_v1 - report who was dropped and why.
  const result = await enrollContactsDetailed(pool, id, ids);
  const enrolled = result.enrolled;
  respondOk(res, { enrolled, requested: ids.length, skipped: result.skipped });
}));

router.post("/sequences/:id/pause", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  await pool.query(`UPDATE marketing_sequences SET status='paused', updated_at=now() WHERE id=$1 AND silo=$2`, [String(req.params.id), silo]);
  respondOk(res, { paused: true });
}));

router.delete("/sequences/:id", requireAuth, safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const id = String(req.params.id);
  await pool.query(`DELETE FROM marketing_sequence_enrollments WHERE sequence_id=$1`, [id]);
  await pool.query(`DELETE FROM marketing_sequence_steps WHERE sequence_id=$1`, [id]);
  await pool.query(`DELETE FROM marketing_sequences WHERE id=$1 AND silo=$2`, [id, silo]);
  respondOk(res, { deleted: true });
}));

// BF_SERVER_AUTOMATIONS_INVENTORY_v1 - read-only list of every background automation
// ("when X happens -> do Y") currently wired and firing. Source of truth for the
// portal Automations section. Curated from the running workers + event hooks.
router.get("/automations", requireAuth, safeHandler(async (_req: any, res: any) => {
  const items = [
    { id: "product-knowledge", name: "Product knowledge sync", type: "scheduled", cadence: "Every 10 min", trigger: "A lender product is added or changed", action: "Ingest it into Maya's knowledge; prune removed products", status: "active" },
    { id: "marketing-knowledge", name: "Marketing knowledge sync", type: "scheduled", cadence: "Every 10 min", trigger: "A marketing template or collateral file is added", action: "Ingest it into Maya's knowledge", status: "active" },
    { id: "sequence-worker", name: "Drip sequences", type: "scheduled", cadence: "Every 30 sec", trigger: "A contact is enrolled in a sequence and a step is due", action: "Send the next email/SMS step", status: "active" },
    { id: "sms-cascade", name: "SMS-to-email fallback", type: "scheduled", cadence: "36h after send", trigger: "A marketing SMS gets no click and no reply within 36h", action: "Send the fallback marketing email", status: "active" },
    { id: "scheduled-email", name: "Scheduled email send", type: "scheduled", cadence: "When due", trigger: "A drafted email reaches its scheduled send time", action: "Send it via Outlook/Graph", status: "active" },
    { id: "email-followup", name: "Unopened-email nudge", type: "scheduled", cadence: "24 business hrs", trigger: "A staff 1:1 email is not opened within 24 business hours", action: "Notify the sender to follow up", status: "active" },
    { id: "read-receipt", name: "Email open tracking", type: "scheduled", cadence: "Polling", trigger: "A recipient opens a tracked email", action: "Log the open on the contact timeline", status: "active" },
    { id: "mail-reply", name: "Inbound reply capture", type: "scheduled", cadence: "Polling", trigger: "A contact replies by email", action: "File the reply on the timeline (stops their sequence if set)", status: "active" },
    { id: "task-reminders", name: "Task reminders", type: "scheduled", cadence: "When due", trigger: "A task reminder time passes", action: "Send an in-app notification", status: "active" },
    { id: "lender-package", name: "Lender package dispatch", type: "scheduled", cadence: "Job queue", trigger: "An application is finalized for sending", action: "Dispatch the package to the selected lenders", status: "active" },
    { id: "banking-auto", name: "Banking analysis", type: "scheduled", cadence: "When OCR ready", trigger: "Bank-statement documents finish OCR", action: "Run the banking analysis", status: "active" },
    { id: "inbound-attachment", name: "Inbound attachment filing", type: "scheduled", cadence: "Every few min", trigger: "An inbound email has attachments", action: "File them to the matching CRM contact", status: "active" },
    { id: "signnow-poller", name: "SignNow completion", type: "scheduled", cadence: "Polling", trigger: "A SignNow document is signed", action: "Finalize the application", status: "active" },
    { id: "bi-outreach-reply", name: "BI outreach auto-advance", type: "scheduled", cadence: "Polling", trigger: "A BI outreach lead replies", action: "Advance New/Contacted -> Engaged", status: "active" },
    { id: "sendgrid-suppress", name: "CASL suppression", type: "event", cadence: "On event", trigger: "An email bounces, is marked spam, or unsubscribes", action: "Flag the contact opted-out (no more marketing)", status: "active" },
    { id: "stop-on-reply", name: "Stop sequence on reply", type: "event", cadence: "On event", trigger: "A contact replies while in a stop-on-reply sequence", action: "Stop their sequence", status: "active" },
    { id: "signnow-referrer", name: "Referrer activation", type: "event", cadence: "On event", trigger: "A referrer signs their agreement in SignNow", action: "Activate the referrer / attach the signed PNW", status: "active" },
    { id: "product-update-notify", name: "Product update alert", type: "event", cadence: "On event", trigger: "A lender product is updated", action: "Notify staff", status: "active" },
    // BF_SERVER_CONTACT_FORM_AUTOMATION_v1 - surfaced in the live Automations list.
    { id: "contact-form-autoreply", name: "Contact form auto-reply", type: "event", cadence: "On submit", trigger: "Someone submits the website contact form", action: "Tag the contact \"Contact form\" and send the BF-After contact form template email", status: "active" },
  ];
  respondOk(res, { items });
}));

// BF_SERVER_ADS_WAREHOUSE_v1 - locally-owned Google Ads history (survives restarts and
// Google's retention). ?days=90&level=campaign|keyword|search_term. Daily series +
// per-name totals, read from google_ads_daily, not from the Google API.
router.get("/google-ads/history", requireAuth, safeHandler(async (req: any, res: any) => {
  const days = Math.min(Math.max(parseInt(String(req.query.days ?? "90"), 10) || 90, 1), 730);
  const level = ["campaign", "keyword", "search_term"].includes(String(req.query.level)) ? String(req.query.level) : "campaign";
  const series = await pool.query(
    `SELECT stat_date, SUM(cost)::float AS cost, SUM(impressions)::bigint AS impressions,
            SUM(clicks)::bigint AS clicks, SUM(conversions)::float AS conversions,
            SUM(conv_value)::float AS conv_value
       FROM google_ads_daily
      WHERE level = $1 AND stat_date >= (CURRENT_DATE - $2::int)
      GROUP BY stat_date ORDER BY stat_date ASC`,
    [level, days],
  );
  const byName = await pool.query(
    `SELECT name, SUM(cost)::float AS cost, SUM(impressions)::bigint AS impressions,
            SUM(clicks)::bigint AS clicks, SUM(conversions)::float AS conversions,
            SUM(conv_value)::float AS conv_value
       FROM google_ads_daily
      WHERE level = $1 AND stat_date >= (CURRENT_DATE - $2::int)
      GROUP BY name ORDER BY cost DESC LIMIT 50`,
    [level, days],
  );
  respondOk(res, { level, days, series: series.rows, byName: byName.rows });
}));

export default router;
