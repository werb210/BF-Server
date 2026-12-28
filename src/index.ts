// BF_SERVER_TRACE_DEPRECATION_v183
// v155 added --trace-deprecation to package.json "start". Azure App Service
// launches `node dist/index.js` directly and never runs npm start, so the flag
// has never reached the process and the pg client.query deprecation still has
// no stack. This property is the in-process equivalent and does not depend on
// the startup command or on an app setting.
process.traceDeprecation = true;

// BF_SERVER_BLOCK_v_SAFE_ERROR_LOGGING_v1 - never console.error the raw error
// object: pg errors reference the live Connection (TLSSocket, processID,
// secretKey, query queue), so logging the object leaked DB credentials into the
// Azure log stream and flooded it. Log message + code + stack only.
function logFatal(tag: string, err: unknown): void {
  const e = err as { message?: unknown; code?: unknown; stack?: string } | null | undefined;
  const code = e && e.code != null ? ` (${String(e.code)})` : "";
  console.error(tag, String(e?.message ?? err) + code);
  if (e?.stack) console.error(e.stack);
}

// BF_SERVER_v784_PROCESS_HANDLERS - an unhandled rejection is logged only (one
// stray promise must not take the API down); an uncaught exception leaves the
// process in an undefined state, so log and exit(1) and let the host restart it.
process.on("unhandledRejection", (err) => {
  logFatal("[UNHANDLED REJECTION]", err);
});

process.on("uncaughtException", (err) => {
  logFatal("[UNCAUGHT EXCEPTION]", err);
  process.exit(1);
});

import "./startup/openaiMigration.js"; // OPENAI_MODEL_MIGRATION_v1 - must stay the first import
import "./system/errors.js";
import { createApp } from "./app.js";
import { initDb } from "./db/init.js";
import { verifyRequiredTables } from "./db/tableHealthCheck.js";
import { listRoutes } from "./debug/printRoutes.js";
import { pgcryptoAvailable } from "./security/ssnCrypto.js";
import { markReady } from "./startupState.js";
import { startKeepWarm } from "./ops/keepWarm.js";
import { initTeamWebSocket } from "./ws/teamSocket.js"; // BF_SERVER_BLOCK_v750_TEAM_CHAT
import { logGraphConfigStatus } from "./services/email/graphSendService.js"; // BF_SERVER_v72_BLOCK_1_5
import { initializeClientPushProvider } from "./services/clientPushService.js";
import { initializeWatchPushProvider } from "./watch/initWatchPush.js";
import { initializeStaffPushProvider } from "./services/notifications/staffAlerts.js"; // BF_SERVER_v820_WATCH_CALLS
import { assertJwtSecretAtStartup } from "./startup/jwtSecretPolicy.js"; // BF_SERVER_v789_JWT_SECRET_POLICY
import { warnIfOtpHashSaltDerived } from "./modules/auth/otpHashSalt.js"; // BF_SERVER_v789_OTP_HASH_SALT

const PORT = Number(process.env.PORT) || 8080;

if (process.env.NODE_ENV === "production") {
  const twilioSid = process.env.TWILIO_VERIFY_SERVICE_SID?.trim();
  const KNOWN_FAKE_SIDS = ["VA_YOUR_REAL_SERVICE_SID_HERE", "your_service_sid", "REPLACE_ME"];

  if (!twilioSid || KNOWN_FAKE_SIDS.some((fakeSid) => twilioSid.toUpperCase().includes(fakeSid.toUpperCase()))) {
    throw new Error(
      "[FATAL] TWILIO_VERIFY_SERVICE_SID must be a real Twilio Verify Service SID (starts with VA). " +
      "Get one at console.twilio.com → Verify → Services.",
    );
  }
}

export async function start(): Promise<void> {
  // BF_SERVER_v789_JWT_SECRET_POLICY - refuse to start on a missing, short or placeholder
  // JWT_SECRET (before any DB work); warn when shorter than 32.
  assertJwtSecretAtStartup(process.env.JWT_SECRET);
  warnIfOtpHashSaltDerived(process.env.OTP_HASH_SALT); // BF_SERVER_v789_OTP_HASH_SALT (logs once)
  // BF_SERVER_BLOCK_v335 -- push init moved after listen. Watch push is
  // optional, so its configuration must not stop the API accepting traffic.
  initializeClientPushProvider();
  // BF_SERVER_PUSH_CONFIG_DIAG_v153 - the provider logs only that it is not
  // configured; this says which variable names are absent, so a restart is
  // enough to diagnose it.
  try {
    const { pushConfigSummary } = await import("./modules/diagnostics/pushConfig.js");
    console.log(JSON.stringify({ event: "push_config", detail: pushConfigSummary() }));
  } catch {
    /* diagnostics must never block start */
  }
  await initDb();

  {
    const { pool } = await import("./db.js");
    const { runMigrations } = await import("./startup/runMigrations.js");
    try {
      // BF_SERVER_v789_MIGRATION_LOCK_WAIT - throws on any migration error and when the
      // migration lock is not acquired within 5 minutes; "All migrations applied" is
      // logged by runMigrations itself, only once every file really is applied.
      await runMigrations(pool);
      logGraphConfigStatus(); // BF_SERVER_v72_BLOCK_1_5
      try {
        const has = await pgcryptoAvailable(pool);
        console.log(JSON.stringify({ event: "ssn_crypto_mode", mode: has ? "pgcrypto" : "node_aes_256_gcm" }));
      } catch (err) {
        console.log(JSON.stringify({ event: "ssn_crypto_mode_check_failed", error: String(err) }));
      }
    } catch (err) {
      logFatal("[MIGRATIONS] FATAL - refusing to start:", err); // BF_SERVER_v789_MIGRATIONS_STRICT
      // Exit so Azure App Service restarts and does not route traffic to a broken schema.
      process.exit(1);
    }
  }
  // BF_SERVER_v886_OCR_REEXTRACT - once per database, re-read every stored document with the current field parser
  // (two minutes after start, in the background; never fatal).
  {
    const t = setTimeout(() => {
      void Promise.all([import("./db.js"), import("./modules/ocr/reextract.js")])
        .then(([{ pool }, m]) => m.runOcrReextractOnce(pool as any))
        .catch((err) => console.error("[startup] ocr re-extract failed:", err instanceof Error ? err.message : String(err)));
    }, 120_000);
    (t as any).unref?.();
  }
  // BF_SERVER_v918_REMOVE_SEEDED_TEMPLATES - the year-end (v903) and app-launch (v905) template seeders no longer run;
  // Todd removed those templates (migration 2026_11_24_v918_remove_seeded_templates.sql).

  // BF_SERVER_TEMPLATE_LANDING_BACKFILL_v28 - repair marketing template landing
  // pages (bad host from a misconfigured LANDING_BASE_URL, or seeded rows that
  // never had html and so never had a page). Deliberately not fatal.
  try {
    const { pool } = await import("./db.js");
    const { backfillTemplateLandingPages } = await import("./startup/templateLandingBackfill.js");
    const out = await backfillTemplateLandingPages(pool);
    console.log(JSON.stringify({ event: "template_landing_backfill", ...out }));
  } catch (err) {
    console.error(JSON.stringify({
      event: "template_landing_backfill_error",
      error: err instanceof Error ? err.message : String(err),
    }));
  }

  await verifyRequiredTables([
    "users",
    "applications",
    "documents",
    "lender_products",
    "audit_events",
    "otp_verifications",
  ]);

  if (process.env.NODE_ENV !== "test") {
    try {
      const { pool } = await import("./db.js");
      const { rows } = await pool.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM users WHERE role = 'Admin'"
      );

      const adminCount = rows[0]?.count ?? 0;
      const shouldBootstrap = adminCount === 0 || Boolean(process.env.BOOTSTRAP_ADMIN_PHONE?.trim());

      if (shouldBootstrap) {
        if (adminCount === 0) {
          console.log("[BOOTSTRAP] No admin users found — running seed...");
        } else {
          console.log("[BOOTSTRAP] BOOTSTRAP_ADMIN_PHONE set — running seed...");
        }

        const { seedAdminUser, seedSecondAdminUser } = await import("./db/seed.js");
        await seedAdminUser();
        await seedSecondAdminUser();
        console.log("[BOOTSTRAP] Admin users seeded.");
      }
    } catch (err) {
      console.warn(
        "[BOOTSTRAP] Seed check failed (table may not exist yet):",
        String(err)
      );
    }
  }
  const app = createApp();
  const routeSet = new Set(listRoutes(app).map((entry) => `${entry.method} ${entry.path}`));
  const requiredRoutes = [
    "POST /api/auth/otp/start",
    "POST /api/auth/otp/verify",
  ];

  const missing = requiredRoutes.filter((route) => !routeSet.has(route));
  if (missing.length > 0) {
    throw new Error(`Missing required auth routes: ${missing.join(", ")}`);
  }


  if (!process.env.MAYA_URL && !process.env.MAYA_SERVICE_URL) {
    console.warn(
      "[STARTUP][MAYA] MAYA_URL not set — all /api/maya/* and " +
      "/api/ai/maya/* routes will return 503. Set MAYA_URL on " +
      "App Service to the agent service URL."
    );
  }

  // BF_SERVER_v789_JWT_SECRET_POLICY - JWT_SECRET is validated at the top of start().

  // BF_AZURE_OCR_TERMSHEET_v44 — Azure Blob storage hard-check (production).
  // In development/test the storage factory falls back to LocalBackend.
  if (process.env.NODE_ENV === "production" && !process.env.AZURE_STORAGE_CONNECTION_STRING) {
    throw new Error(
      "[FATAL] AZURE_STORAGE_CONNECTION_STRING is required in production. " +
      "Set it on Azure App Service → Configuration → Application settings."
    );
  }

  // BF_SERVER_v869_SECURITY - every instance (workers or not) enforces the Admin's "require a passkey or two-step
  // sign-in" switch; it is re-read every minute.
  if (process.env.NODE_ENV !== "test") {
    try {
      const { pool } = await import("./db.js");
      const { startSecuritySettingsRefresh } = await import("./security/sessions.js");
      startSecuritySettingsRefresh(pool as any);
    } catch (err) {
      console.error("[startup] security settings refresh failed to start:", err);
    }
  }

  // BF_AZURE_OCR_TERMSHEET_v44 — start OCR + banking auto-workers.
  // Both are no-ops if NODE_ENV=test.
  // BF_SERVER_BLOCK_v479_BF_WORKERS_SWITCH - and off where BF_WORKERS_ENABLED=false (staging slot).
  const { bfWorkersEnabled } = await import("./startup/workersSwitch.js");
  if (process.env.NODE_ENV !== "test" && !bfWorkersEnabled()) {
    console.warn("[startup] BF workers NOT started: BF_WORKERS_ENABLED=false (staging slot) - this instance sends no texts, emails or lender packages");
  }
  if (process.env.NODE_ENV !== "test" && bfWorkersEnabled()) {
    // BF_SERVER_WORKER_STAGGER_v785 - start the background workers one at a time, 1.5 s apart, after the server is
    // already answering. Starting ~30 at once after a restart (e.g. a slot swap) opened a burst of new outbound
    // connections that exhausted Azure's SNAT ports and timed out the database for minutes (Oct 8 2026).
    const staggerMs = Math.max(0, Number(process.env.WORKER_STAGGER_MS ?? 1500));
    const workerStagger = () => new Promise<void>((resolve) => setTimeout(resolve, staggerMs));
    void (async () => {
    const { pool } = await import("./db.js");
    const { startOcrWorker } = await import("./modules/ocr/ocr.worker.js");
    const { startBankingAutoWorker } = await import("./workers/bankingAutoWorker.js");
    const workerStops: Array<() => void> = [];
    try { const w = startOcrWorker(); workerStops.push(w.stop); console.log("[startup] OCR worker started"); }
    catch (err) { console.error("[startup] OCR worker failed to start:", err); }
    await workerStagger();
    try { const w = startBankingAutoWorker(pool); workerStops.push(w.stop); console.log("[startup] banking auto-worker started"); }
    catch (err) { console.error("[startup] banking auto-worker failed to start:", err); }

    // BF_SERVER_v856_CRM_UNIFY - once per database: every application's partners, guarantors and advisors become CRM
    // contacts linked to the application and the company (crm_backfill_runs records the run).
    void import("./modules/crmUnify/peopleSync.js")
      .then((m) => m.backfillCrmPeopleOnce(pool))
      .catch((err) => console.warn("[startup] crm people backfill failed:", (err as Error)?.message ?? err));

    // BF_SERVER_v834_IMPORT_FIXES - fields for files imported from a Boreal package before v828 (once per file).
    void import("./services/brokerImport/packageBackfill.js")
      .then((m) => m.backfillPackagePrefill())
      .catch((err) => console.warn("[startup] package backfill failed:", (err as Error)?.message ?? err));

    // BF_SERVER_v869_SETTINGS_PACK - post-funding surveys (when an Admin switched them on) and booking reminders
    // 24 h and 1 h before.
    // BF_SERVER_v925_COMPANY_FROM_EMAIL - contacts with a work email and no company get one (matched or created) and are linked.
    const { startCompanyFromEmailWorker } = await import("./crm/companyFromEmail.js");
    await workerStagger();
    try { const w = startCompanyFromEmailWorker(pool); workerStops.push(w.stop); console.log("[startup] company-from-email worker started"); }
    catch (err) { console.error("[startup] company-from-email worker failed to start:", err); }
    const { startNpsSurveyWorker } = await import("./workers/npsSurveyWorker.js");
    await workerStagger();
    try { const w = startNpsSurveyWorker(pool); workerStops.push(w.stop); console.log("[startup] nps-survey worker started"); }
    catch (err) { console.error("[startup] nps-survey worker failed to start:", err); }
    // BF_SERVER_v937_SOCIAL_POSTING - scheduled social posts.
    const { startSocialPostsWorker } = await import("./workers/socialPostsWorker.js");
    await workerStagger();
    try { const w = startSocialPostsWorker(pool); workerStops.push(w.stop); console.log("[startup] social-posts worker started"); }
    catch (err) { console.error("[startup] social-posts worker failed to start:", err); }
    const { startBookingRemindersWorker } = await import("./workers/bookingRemindersWorker.js");
    await workerStagger();
    try { const w = startBookingRemindersWorker(pool); workerStops.push(w.stop); console.log("[startup] booking-reminders worker started"); }
    catch (err) { console.error("[startup] booking-reminders worker failed to start:", err); }
    // BF_SERVER_TEAMS_ATTENDEE_REMINDERS_v1 - Teams meeting attendees get Boreal's own reminder emails.
    const { startTeamsMeetingRemindersWorker } = await import("./workers/teamsMeetingRemindersWorker.js");
    await workerStagger();
    try { const w = startTeamsMeetingRemindersWorker(pool); workerStops.push(w.stop); console.log("[startup] teams-meeting-reminders worker started"); }
    catch (err) { console.error("[startup] teams-meeting-reminders worker failed to start:", err); }

    // BF_SERVER_v871_CALL_QUEUES - call queues: offers nobody answered, callers past the longest wait, dispatch.
    const { startCallQueueWorker } = await import("./workers/callQueueWorker.js");
    await workerStagger();
    try { const w = startCallQueueWorker(pool); workerStops.push(w.stop); console.log("[startup] call-queue worker started"); }
    catch (err) { console.error("[startup] call-queue worker failed to start:", err); }

    // BF_SERVER_v872_PAYMENTS - payment links: QuickBooks retries and expiry.
    const { startPaymentLinksWorker } = await import("./workers/paymentLinksWorker.js");
    await workerStagger();
    try { const w = startPaymentLinksWorker(pool); workerStops.push(w.stop); console.log("[startup] payment-links worker started"); }
    catch (err) { console.error("[startup] payment-links worker failed to start:", err); }

    // BF_SERVER_v874_MARKETING_TOOLS - lead scores refreshed every 30 minutes, silo by silo.
    const { startLeadScoreWorker } = await import("./workers/leadScoreWorker.js");
    await workerStagger();
    try { const w = startLeadScoreWorker(pool); workerStops.push(w.stop); console.log("[startup] lead-score worker started"); }
    catch (err) { console.error("[startup] lead-score worker failed to start:", err); }

    // BF_SERVER_v873_LENDER_API - lender API submit retries and status / balance polling.
    const { startLenderSyncWorker } = await import("./workers/lenderSyncWorker.js");
    await workerStagger();
    try { const w = startLenderSyncWorker(pool); workerStops.push(w.stop); console.log("[startup] lender-sync worker started"); }
    catch (err) { console.error("[startup] lender-sync worker failed to start:", err); }

    // BF_SERVER_v875_WEBHOOKS - outgoing webhooks: due deliveries every 10 seconds (batched per endpoint), log kept 30 days.
    const { startOutboundWebhookWorker } = await import("./workers/outboundWebhookWorker.js");
    await workerStagger();
    try { const w = startOutboundWebhookWorker(pool); workerStops.push(w.stop); console.log("[startup] outbound-webhook worker started"); }
    catch (err) { console.error("[startup] outbound-webhook worker failed to start:", err); }

    // BF_SERVER_BLOCK_v146_LENDER_PACKAGE_WORKER_v1
    const { startLenderPackageWorker } = await import("./workers/lenderPackageWorker.js");
    await workerStagger();
    try { const w = startLenderPackageWorker(pool); workerStops.push(w.stop); console.log("[startup] lender-package worker started"); }
    catch (err) { console.error("[startup] lender-package worker failed to start:", err); }

    // SignNow completion poller — embedded signing has no webhook subscription,
    // so poll document-group status and run the same finalize the webhook would.
    const { startSignNowCompletionPoller } = await import("./workers/signnowCompletionPoller.js");
    await workerStagger();
    try { const w = startSignNowCompletionPoller(pool); workerStops.push(w.stop); console.log("[startup] signnow completion poller started"); }
    catch (err) { console.error("[startup] signnow completion poller failed to start:", err); }

    // Push-based completion: register the SignNow signed-event webhook (reads of
    // signed docs are denied, so the webhook is the only reliable signal).
    try { const { ensureSignnowWebhook } = await import("./signnow/ensureWebhookSubscription.js"); void ensureSignnowWebhook(); console.log("[startup] signnow webhook subscription ensured"); }
    catch (err) { console.error("[startup] signnow webhook subscription failed:", err); }

    // BF_SERVER_BLOCK_v706_READ_RECEIPTS — stamp opened_at from inbox read receipts.
    const { startReadReceiptWorker } = await import("./workers/readReceiptWorker.js");
    await workerStagger();
    try { const w = startReadReceiptWorker(pool); workerStops.push(w.stop); console.log("[startup] read-receipt worker started"); }
    catch (err) { console.error("[startup] read-receipt worker failed to start:", err); }
    // BF_SERVER_AUTO_TAMPER_SCAN_v269 - tamper scan every newly uploaded document.
    const { startTamperScanWorker } = await import("./workers/tamperScanWorker.js");
    await workerStagger();
    try { const w = startTamperScanWorker(pool); workerStops.push(w.stop); console.log("[startup] tamper-scan worker started"); }
    catch (err) { console.error("[startup] tamper-scan worker failed:", err); }
    // BF_SERVER_v846_FRAUD - the fraud checks queue, the Keystone watchlist sync and the inside-job alerts.
    const { startFraudWorker } = await import("./workers/fraudWorker.js");
    await workerStagger();
    try { const w = startFraudWorker(pool); workerStops.push(w.stop); console.log("[startup] fraud worker started"); }
    catch (err) { console.error("[startup] fraud worker failed to start:", err); }
    // BF_SERVER_v852_CALC_QBO - QuickBooks fee invoices for signed media fee agreements (idle until QuickBooks is set up).
    const { startQboFeeInvoiceWorker } = await import("./workers/qboFeeInvoiceWorker.js");
    await workerStagger();
    try { const w = startQboFeeInvoiceWorker(pool); workerStops.push(w.stop); console.log("[startup] quickbooks fee-invoice worker started"); }
    catch (err) { console.error("[startup] quickbooks fee-invoice worker failed to start:", err); }
    // BF_SERVER_v864_ACTIVE_CONTRACTS - funded files become contracts; renewal engine; lender statement intake (hourly).
    const { startActiveContractsWorker } = await import("./workers/activeContractsWorker.js");
    await workerStagger();
    try { const w = startActiveContractsWorker(pool); workerStops.push(w.stop); console.log("[startup] active-contracts worker started"); }
    catch (err) { console.error("[startup] active-contracts worker failed to start:", err); }

    // BF_INBOUND_ATTACHMENT_WORKER_v1 - auto-file inbound email attachments to the CRM.
    const { startInboundAttachmentWorker } = await import("./workers/inboundAttachmentWorker.js");
    await workerStagger();
    try { const w = startInboundAttachmentWorker(pool); workerStops.push(w.stop); console.log("[startup] inbound-attachment worker started"); }
    catch (err) { console.error("[startup] inbound-attachment worker failed to start:", err); }

    // BF_SERVER_BLOCK_v797_EMAIL_OPEN_TRACKING — alert the sender if a 1:1 email goes unopened for 24 business hours.
    // BF_SERVER_ABANDONED_NUDGE_v61 - 4h SMS then a 2-day call task for anyone
    // who starts an application and does not finish.
    const { startAbandonedApplicationWorker } = await import("./workers/abandonedApplicationWorker.js");
    await workerStagger();
    try { const w = startAbandonedApplicationWorker(pool); workerStops.push(w.stop); console.log("[startup] abandoned-application worker started"); }
    catch (err) { console.warn("[startup] abandoned-application worker failed", err); }

    // BF_SERVER_BLOCK_v618 - automation builder: runs steps that are due (after waits, quiet hours, retries).
    const { startAutomationWorker } = await import("./workers/automationWorker.js");
    await workerStagger();
    try { const w = startAutomationWorker(pool); workerStops.push(w.stop); console.log("[startup] automation worker started"); }
    catch (err) { console.error("[startup] automation worker failed to start:", err); }

    const { startEmailFollowupWorker } = await import("./workers/emailFollowupWorker.js");
    await workerStagger();
    try { const w = startEmailFollowupWorker(pool); workerStops.push(w.stop); console.log("[startup] email follow-up worker started"); }
    catch (err) { console.error("[startup] email follow-up worker failed to start:", err); }

    // BF_SERVER_PRODUCT_KNOWLEDGE_SYNC_v1 - keep Maya product knowledge in sync with lender_products (incl. manual/SQL inserts).
    const { startProductKnowledgeWorker } = await import("./workers/productKnowledgeWorker.js");
    await workerStagger();
    try { const w = startProductKnowledgeWorker(pool); workerStops.push(w.stop); console.log("[startup] product-knowledge worker started"); }
    catch (err) { console.error("[startup] product-knowledge worker failed to start:", err); }

    // BF_SERVER_ADS_WEEKLY_EMAIL_v708
    const { startAdsWeeklyEmailWorker } = await import("./workers/adsWeeklyEmailWorker.js");
    await workerStagger();
    try { const w = startAdsWeeklyEmailWorker(pool); workerStops.push(w.stop); console.log(`[startup] ads-weekly-email worker started${(await import("./workers/adsWeeklyEmailWorker.js")).weeklyEmailsOn() ? "" : " (paused: set BF_WEEKLY_EMAILS=on to send)"}`); }
    catch (err) { console.error("[startup] ads-weekly-email worker failed to start:", err); }

    // BF_SERVER_ADS_WAREHOUSE_v1 - own Google Ads history locally.
    const { startGoogleAdsWarehouseWorker } = await import("./workers/googleAdsWarehouseWorker.js");
    await workerStagger();
    try { const w = startGoogleAdsWarehouseWorker(pool); workerStops.push(w.stop); console.log("[startup] ads-warehouse worker started"); }
    catch (err) { console.error("[startup] ads-warehouse worker failed to start:", err); }

    // BF_SERVER_MARKETING_KNOWLEDGE_v1 - ingest marketing templates + collateral into Maya knowledge.
    const { startMarketingKnowledgeWorker } = await import("./workers/marketingKnowledgeWorker.js");
    await workerStagger();
    try { const w = startMarketingKnowledgeWorker(pool); workerStops.push(w.stop); console.log("[startup] marketing-knowledge worker started"); }
    catch (err) { console.error("[startup] marketing-knowledge worker failed to start:", err); }

    // BF_SERVER_TEAMS_TRANSCRIPT_POLLER_v1 - pull Teams transcripts + recording links onto the CRM timeline.
    // BF_SERVER_BOOKINGS_TO_CRM_v1 - Microsoft Bookings appointments were displayed on the
    // calendar and nothing else; the prospect never became a CRM record.
    const { startBookingsWorker } = await import("./workers/bookingsWorker.js");
    await workerStagger();
    try { const b = startBookingsWorker(pool); workerStops.push(b.stop); console.log("[startup] bookings worker started"); }
    catch (e: any) { console.error("[startup] bookings worker failed to start", { message: e?.message }); }

    try { const { startWatchlistPepperLoader } = await import("./fraud/opsLink.js"); const w = startWatchlistPepperLoader(); workerStops.push(w.stop); } catch (err) { console.warn("[startup] watchlist key loader not started", (err as Error)?.message); } // BF_SERVER_WATCHLIST_BF_LINK_v1
    // BF_SERVER_UNIVERSAL_SUPPRESSION_v1 - SendGrid's unsubscribe/bounce lists copied into email_suppressions hourly.
    try { const { startSendgridSuppressionSync } = await import("./workers/sendgridSuppressionSync.js"); const w = startSendgridSuppressionSync(); workerStops.push(w.stop); console.log("[startup] sendgrid suppression sync started"); }
    catch (err) { console.error("[startup] sendgrid suppression sync failed to start:", err); }
    try { const { startMoveGlobalUnsubscribes } = await import("./workers/moveGlobalUnsubscribesToBrm.js"); const { pool } = await import("./db.js"); const w = startMoveGlobalUnsubscribes(pool); workerStops.push(w.stop); } catch (err) { console.warn("[startup] move global unsubscribes not started", (err as Error)?.message); } // BF_SERVER_MOVE_GLOBAL_UNSUBS_TO_BRM_v1

    // BF_SERVER_TEAM_PHASE_C_v671 - Team "Remind me" reminders.
    const { startTeamReminderWorker } = await import("./workers/teamReminderWorker.js");
    await workerStagger();
    try { const w = startTeamReminderWorker(); workerStops.push(w.stop); console.log("[startup] team-reminder worker started"); }
    catch (err) { console.error("[startup] team-reminder worker failed to start:", err); }

    const { startTeamsTranscriptWorker } = await import("./workers/teamsTranscriptWorker.js");
    await workerStagger();
    try { const w = startTeamsTranscriptWorker(pool); workerStops.push(w.stop); console.log("[startup] teams-transcript worker started"); }
    catch (err) { console.error("[startup] teams-transcript worker failed to start:", err); }

    // BF_SERVER_BLOCK_v744 — advance BI leads to Engaged on an email reply.
    const { startBiOutreachEmailReplyWorker } = await import("./workers/biOutreachEmailReplyWorker.js");
    await workerStagger();
    try { const w = startBiOutreachEmailReplyWorker(pool); workerStops.push(w.stop); console.log("[startup] BI outreach email-reply worker started"); }
    catch (err) { console.error("[startup] BI outreach email-reply worker failed to start:", err); }

    // BF_SERVER_ENGAGEMENT_v1 - outreach stages, follow-ups, the morning digest, and the reply catcher.
    try {
      const { startEngagementWorker } = await import("./engagement/engagementWorker.js");
      const { startReplyCatcher } = await import("./engagement/replyCatcher.js");
      await workerStagger();
      const a = startEngagementWorker(pool); workerStops.push(a.stop);
      const b = startReplyCatcher(pool); workerStops.push(b.stop);
      console.log("[startup] engagement worker and reply catcher started");
    } catch (err) { console.error("[startup] engagement workers failed to start:", err); }

    // BF_SERVER_GRAPH_WEBHOOKS_v1 - keep Graph mail subscriptions alive.
    const { startGraphSubscriptionWorker } = await import("./workers/graphSubscriptionWorker.js");
    await workerStagger();
    try { const gt = startGraphSubscriptionWorker(); workerStops.push(() => clearInterval(gt)); console.log("[startup] graph-subscription worker started"); }
    catch (err) { console.error("[startup] graph-subscription worker failed to start:", err); }

    const { startScheduledEmailWorker } = await import("./workers/scheduledEmailWorker.js");
    await workerStagger();
    try { const w = startScheduledEmailWorker(pool); workerStops.push(w.stop); console.log("[startup] scheduled-email worker started"); }
    catch (err) { console.error("[startup] scheduled-email worker failed to start:", err); }

    const { startSmsCascadeWorker } = await import("./workers/smsCascadeWorker.js");
    await workerStagger();
    try { const w = startSmsCascadeWorker(pool); workerStops.push(w.stop); console.log("[startup] sms-cascade worker started"); }
    catch (err) { console.error("[startup] sms-cascade worker failed to start:", err); }

    const { startSendQueueWorker } = await import("./workers/sendQueueWorker.js");
    await workerStagger();
    try { const w = startSendQueueWorker(pool); workerStops.push(w.stop); console.log("[startup] send-queue worker started"); }
    catch (err) { console.error("[startup] send-queue worker failed to start:", err); }

    // BF_SERVER_DEAD_LETTER_WORKER_v110
    // failed_jobs has four live producers - sms.service, ocr.provider, aiService
    // and crmWebhook all pushDeadLetter() on failure - and nothing has ever
    // drained it. Every failed SMS, OCR job, AI call and CRM lead push since the
    // table was created has been sitting there unretried, which is invisible:
    // the producer already returned successfully to its caller.
    //
    // Takes no pool argument, unlike the workers around it: it imports the pool
    // directly. Kept as-is rather than changed, so this block only starts the
    // worker and does not also alter how it reaches the database.
    const { startDeadLetterWorker } = await import("./workers/deadLetterWorker.js");
    await workerStagger();
    try { const w = startDeadLetterWorker(); workerStops.push(w.stop); console.log("[startup] dead-letter worker started"); }
    catch (err) { console.error("[startup] dead-letter worker failed to start:", err); }

    // BF_SERVER_BLOCK_v785_SEQUENCES
    const { startSequenceWorker } = await import("./workers/sequenceWorker.js");
    await workerStagger();
    try { const w = startSequenceWorker(pool); workerStops.push(w.stop); console.log("[startup] sequence worker started"); }
    catch (err) { console.error("[startup] sequence worker failed to start:", err); }

    // BF_SERVER_BLOCK_v787_EMAIL_REPLY_STOP_WORKER
    const { startMailReplyWorker } = await import("./workers/mailReplyWorker.js");
    await workerStagger();
    try { const w = startMailReplyWorker(pool); workerStops.push(w.stop); console.log("[startup] mail-reply worker started"); }
    catch (err) { console.error("[startup] mail-reply worker failed to start:", err); }

    // BF_SERVER_AD_CONVERSION_WORKER_v1 - upload offline conversions to Google Ads.
    const { startLinkedInWorker } = await import("./workers/linkedInWorker.js"); // BF_SERVER_LINKEDIN_LEAD_SYNC_v1
    await workerStagger();
    try { const w = startLinkedInWorker(pool); workerStops.push(w.stop); console.log("[startup] linkedin worker started"); }
    catch (err) { console.error("[startup] linkedin worker failed to start:", err); }
    const { startAdConversionWorker } = await import("./workers/adConversionWorker.js");
    await workerStagger();
    try { const w = startAdConversionWorker(pool); workerStops.push(w.stop); console.log("[startup] ad-conversion worker started"); }
    catch (err) { console.error("[startup] ad-conversion worker failed to start:", err); }

    // BF_SERVER_TODO_RECONCILE_v773 - every task (whatever created it) to and from Microsoft To Do.
    const { startTodoReconcileWorker } = await import("./workers/todoReconcileWorker.js");
    await workerStagger();
    try { const w = startTodoReconcileWorker(pool); workerStops.push(w.stop); console.log("[startup] todo-reconcile worker started"); }
    catch (err) { console.error("[startup] todo-reconcile worker failed to start:", err); }

    // BF_SERVER_LENDER_DIRECTORY_v1 - match open applications against the lender directory and learn from submissions.
    const { startLenderDirectoryWorker } = await import("./workers/lenderDirectoryWorker.js");
    await workerStagger();
    try { const w = startLenderDirectoryWorker(pool); workerStops.push(w.stop); console.log("[startup] lender-directory worker started"); }
    catch (err) { console.error("[startup] lender-directory worker failed to start:", err); }

    // BF_SERVER_TASKS_M6_v1 - task reminders + recurrence catch-up + daily digest.
    const { startTaskRemindersWorker } = await import("./workers/taskRemindersWorker.js");
    await workerStagger();
    try { const w = startTaskRemindersWorker(pool); workerStops.push(w.stop); console.log("[startup] task-reminders worker started"); }
    catch (err) { console.error("[startup] task-reminders worker failed to start:", err); }

    // BF_SERVER_STALLED_DEALS_v1 - weekday-morning stalled-deals list per owner.
    const { startStalledDealsDigest } = await import("./workers/stalledDealsDigest.js");
    try { const w = startStalledDealsDigest(pool); workerStops.push(w.stop); console.log("[startup] stalled-deals digest started"); }
    catch (err) { console.error("[startup] stalled-deals digest failed to start:", err); }

    // BF_SERVER_MAYA_PRODUCTIVITY_v1 - document chaser, repeat-funding spotter, Monday 8 am briefing.
    const { startMayaProductivity } = await import("./workers/mayaProductivity.js");
    try { const w = startMayaProductivity(pool); workerStops.push(w.stop); console.log("[startup] maya-productivity worker started"); }
    catch (err) { console.error("[startup] maya-productivity worker failed to start:", err); }

    // BF_SERVER_LENDER_REPLY_READER_v1 - lender emails move the deal on.
    const { startLenderReplyWorker } = await import("./workers/lenderReplyWorker.js");
    try { const w = startLenderReplyWorker(pool); workerStops.push(w.stop); console.log("[startup] lender-replies worker started"); }
    catch (err) { console.error("[startup] lender-replies worker failed to start:", err); }

    // BF_SERVER_BI_HANDOFF_RETRY_v397 - retry PGI handoffs that failed at submit time.
    try {
      const { startBiHandoffRetryWorker } = await import("./services/biHandoffRetry.js");
      await workerStagger();
      const worker = startBiHandoffRetryWorker();
      workerStops.push(worker.stop);
      console.log("[startup] bi-handoff-retry worker started");
    } catch (err) {
      console.error("[startup] bi-handoff-retry worker failed to start:", err);
    }

    // BF_SHARED_CONTACTS_STAGE2_v1 - read the silos into the shared contact list about once a night.
    try {
      const { startSharedContactsSyncWorker } = await import("./services/directory/siloSync.js");
      await workerStagger();
      const w = startSharedContactsSyncWorker(pool);
      workerStops.push(w.stop);
      console.log("[startup] shared-contacts-sync worker started");
    } catch (err) {
      console.error("[startup] shared-contacts-sync worker failed to start:", err);
    }

    // BF_SERVER_CRM_FLOWS_v1 - Boreal Financial and Keystone email flows.
    try {
      const { startCrmFlowWorker } = await import("./flows/flowWorker.js");
      await workerStagger();
      startCrmFlowWorker(pool as any);
      console.log("[startup] crm-flows worker started");
    } catch (err) {
      console.error("[startup] crm-flows worker failed to start:", err);
    }

    // BF_SERVER_PGI_MIRROR_LABELS_v357 - one catch-up pass a minute after boot.
    const pgiBackfill = setTimeout(() => {
      void import("./services/biDocMirror.js")
        .then((m) => m.backfillPgiMirrors(30))
        .catch((err) => console.error("[startup] pgi mirror backfill failed:", err));
    }, 60_000);
    (pgiBackfill as any).unref?.();

    // BF_SERVER_FX_RATE_WORKER_v355 - daily Bank of Canada USD->CAD rate.
    const { startFxRateWorker } = await import("./workers/fxRateWorker.js");
    await workerStagger();
    try { const w = startFxRateWorker(pool); workerStops.push(w.stop); console.log("[startup] fx-rate worker started"); }
    catch (err) { console.error("[startup] fx-rate worker failed to start:", err); }

    // BF_SERVER_BLOCK_v494_LENDER_EMAIL_BOUNCES - read lender bounce notices.
    // BF_SERVER_REPORTS15_18_v786 - daily pipeline snapshots for the Pipeline snapshot report.
    const { startPipelineSnapshotWorker } = await import("./workers/pipelineSnapshotWorker.js");
    await workerStagger();
    try { const w = startPipelineSnapshotWorker(pool); workerStops.push(w.stop); console.log("[startup] pipeline-snapshot worker started"); }
    catch (err) { console.error("[startup] pipeline-snapshot worker failed to start:", err); }
    const { startLenderBounceWorker } = await import("./workers/lenderBounceWorker.js");
    await workerStagger();
    try { const w = startLenderBounceWorker(pool); workerStops.push(w.stop); console.log("[startup] lender-bounce worker started"); }
    catch (err) { console.error("[startup] lender-bounce worker failed to start:", err); }
    // BF_SERVER_v823_LIVE_ACTIVITY - the client app's lock-screen application status.
    const { startClientStatusWorker } = await import("./workers/clientStatusWorker.js");
    await workerStagger();
    try { const w = startClientStatusWorker(pool); workerStops.push(w.stop); console.log("[startup] client-status worker started"); }
    catch (err) { console.error("[startup] client-status worker failed to start:", err); }
    // BF_SERVER_v867_BROKER_TOOLS_2 - invoice equipment onto contracts, credit line expiry reminders, contract signing status.
    const { startBrokerToolsWorker } = await import("./workers/brokerToolsWorker.js");
    await workerStagger();
    try { const w = startBrokerToolsWorker(pool); workerStops.push(w.stop); console.log("[startup] broker-tools worker started"); }
    catch (err) { console.error("[startup] broker-tools worker failed to start:", err); }

    // BF_SERVER_BLOCK_v665 — graceful shutdown. On container recycle the workers'
    // poll loops must stop BEFORE the pool tears down, otherwise each tick queries
    // a dying pool and logs "Connection terminated due to connection timeout".
    let shuttingDown = false;
    const gracefulShutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[shutdown] ${signal} received — stopping workers, draining pool`);
      for (const stop of workerStops) { try { stop(); } catch { /* ignore */ } }
      // BF_SERVER_v789_WORKER_CLAIM - hand the worker-lock session back first; pool.end() waits for it.
      try { const { closeWorkerLocks } = await import("./workers/claim.js"); await closeWorkerLocks(); }
      catch (err) { console.error("[shutdown] worker lock close failed:", (err as Error)?.message ?? String(err)); }
      try { await pool.end(); } catch (err) { console.error("[shutdown] pool.end failed:", err); }
      process.exit(0);
    };
    process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
    process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });
    })().catch((err) => console.error("[startup] worker startup failed", err));
  }

  const httpServer = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on ${PORT}`);
    void import("./lib/netSockets.js").then((m) => m.startSocketReport()).catch((err) => console.warn("[net-sockets] not started", err?.message)); // BF_SERVER_SNAT_REUSE_v784
    markReady();
    startKeepWarm();
    // Optional subsystems come up only once the port is serving.
    try {
      initializeWatchPushProvider();
    } catch (err) {
      console.error(JSON.stringify({ event: "watch_push_init_failed", error: String(err) }));
    }
    // BF_SERVER_v820_WATCH_CALLS - staff dialler alerts; optional, never stops the server.
    try {
      initializeStaffPushProvider();
    } catch (err) {
      console.error(JSON.stringify({ event: "staff_push_init_failed", error: String(err) }));
    }
  });
  initTeamWebSocket(httpServer); // BF_SERVER_BLOCK_v750_TEAM_CHAT
}

if (process.env.NODE_ENV !== "test") {
  // BF_SERVER_v784_PROCESS_HANDLERS - a failed boot must not leave a half-started process.
  start().catch((err) => {
    logFatal("[STARTUP FAILED]", err);
    process.exit(1);
  });
}
