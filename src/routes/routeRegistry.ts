import { Router } from "express";
import { ROLES, type Role } from "../auth/roles.js";
import adminRoutes from "./admin.js";
import automationRoutes from "./automations.js"; // BF_SERVER_AUTOMATION_ENGINE_v1
import nextActionsRoutes from "./nextActionsRoutes.js"; // BF_SERVER_STALLED_DEALS_v1
import clientPushRoutes from "./clientPush.js"; // BF_SERVER_CLIENT_PUSH_TOKEN_v1
import lenderSelfRoutes from "./lenderSelf.js"; // BF_SERVER_LENDER_SELF_v1
import referrerSelfRoutes from "./referrerSelf.js"; // BF_SERVER_REFERRER_SELF_v1
import brokerSelfRoutes from "./brokerSelf.js"; // BF_SERVER_BROKER_PORTAL_v717
import lenderReferralRoutes from "./lenderReferrals.js"; // BF_SERVER_v825_LENDER_REFERRALS
import lenderFilesRoutes from "./lenderFiles.js"; // BF_SERVER_LENDER_FILE_STATUS_v1
import applicationOriginRoutes from "./applicationOrigin.js"; // BF_SERVER_v828_APPLICATION_ORIGIN
import adminReferrersRoutes from "./adminReferrers.js"; // BF_SERVER_ADMIN_REFERRERS_v1
import slfRoutes from "./slf.js"; // BF_SERVER_BLOCK_v153_SLF_BACKEND_MINIMAL_v1
import applicationsRoutes from "../modules/applications/applications.routes.js";
import bankingRoutes from "./banking.js";
import calendarRoutes from "./calendar.js";
import callsRoutes from "./calls.js";
import clientRoutes from "./client.js";
// BF_SERVER_BLOCK_53_v1 -- mini-portal voice + needed-docs endpoints
import clientVoiceRoutes from "./clientVoice.js";
import clientDocumentsNeededRoutes from "./clientDocumentsNeeded.js";
// BF_SERVER_WATCH_SNAPSHOT_v1
import watchSnapshotRoutes from "../watch/snapshotRoutes.js";
// BF_SERVER_SUBMIT_FUNNEL_v1
import submitFunnelRoutes from "./client/submitFunnel.js";
import clientIssuesRoutes from "./clientIssues.js";
// BF_SERVER_PORTAL_ERRORS_v1
import portalErrorsRoutes from "./portalErrors.js";
import communicationsRoutes from "./communications.js";
import companiesRoutes from "./companies.js";
import crmRoutes from "./crm.js";
import lenderDirectoryRoutes from "./lenderDirectory.js"; // BF_SERVER_LENDER_DIRECTORY_v1
import integrationErrorRoutes from "../integrationErrors/routes.js"; // BF_SERVER_INTEGRATION_ERRORS_v1
import crmFlowRoutes from "../flows/flowRoutes.js"; // BF_SERVER_CRM_FLOWS_v1
import crmEngagementRoutes from "../engagement/engagementRoutes.js"; // BF_SERVER_ENGAGEMENT_v1
import crmViewRoutes from "../crmViews/viewRoutes.js"; // BF_SERVER_CRM_SAVED_VIEWS_v1
import creditRoutes from "./credit.js";
import creditSummaryRoutes from "./creditSummary.js";
import dashboardRoutes from "./dashboard.js";
import widgetSummaryRoutes from "./widgetSummary.js"; // BF_SERVER_WIDGET_SUMMARY_v41
import documentsRoutes from "./documents.js";
import accountantRoutes from "./accountant.js"; // BF_SERVER_ACCOUNTANT_UPLOAD_v1
import internalRoutes from "./_int.js";
import internalProcessingRoutes from "./internal/processing.js";
// BF_SERVER_BLOCK_v335_AUTH_HARDENING_AND_DEAD_CODE_v1 -- Edit 4
// Removed dead stub import from "./lender-submissions stub" entry.
// The mount handler was a stub returning {ok:true} for all GETs/POSTs with
// no validation, no auth, no real submission. BF-portal's only client
// (portal client file) was itself unused (no importers). The
// real lender-submission endpoints are at /api/portal/lender-submissions
// (in portal.ts), which v331 silo-hardened. Removing this dead mount
// closes a stub that silently swallowed any caller that ever hit it.
import marketingRoutes from "./marketing.js";
import socialRoutes from "./social.js"; // BF_SERVER_v937_SOCIAL_POSTING
import linkedInAdsRoutes from "./linkedInAds.js"; // BF_SERVER_LINKEDIN_ADS_CONNECT_v1
import linkedInConnectRoutes from "./linkedInConnect.js"; // BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1
import offersRoutes from "./offers.js";
import dealsRoutes from "./deals.js"; // BF_SERVER_v942_DEAL_CLOSE_REVENUE - Close tab, Revenue tab, broker pay
import licenseeDocumentsRoutes from "./licenseeDocuments.js"; // BF_SERVER_v938_OUR_TERM_SHEET - Settings > Your documents (term sheet template)
import offerAcceptanceRoutes from "./offerAcceptance.js";
// BF_MINI_PORTAL_NOTES_v47 - application-scoped notes
import applicationNotesRoutes from "./applicationNotes.js";
// BF_NOTIFICATIONS_v50
import notificationsRoutes from "./notifications.js";
import teamRoutes from "./team.js"; // BF_SERVER_BLOCK_v750_TEAM_CHAT
import messagesRoutes from "./messages.js";
import reportingRoutes from "./reporting.js";
import reportsRoutes from "./reports.js";
import settingsRoutes from "./settings.js";
import collateralRoutes from "./collateral.js"; // v693
import creditSummaryV2Routes from "./creditSummaryV2.js"; // BF_SERVER_BLOCK_v538
import creditResearchRoutes from "./creditResearch.js"; // BF_SERVER_BLOCK_v537
import creditCollateralRoutes from "./creditCollateral.js"; // BF_SERVER_BLOCK_v536
import creditFinancialsRoutes from "./creditFinancials.js"; // BF_SERVER_BLOCK_v535
import brokerImportRoutes from "./brokerImports.js"; // BF_SERVER_BLOCK_v521_BROKER_IMPORT
import templatesRoutes from "./templates.js"; // v693
import staffRoutes from "./staff.js";
import staffPushTokenRoutes from "./staffPushToken.js"; // BF_SERVER_v820_WATCH_CALLS
import { callHoursRouter, missedSummaryRouter, nextFollowUpRouter } from "./staffDialer.js"; // BF_SERVER_v821_DIALER
import supportRoutes from "./support.js";
import tasksRoutes from "./tasks.js";
import serviceBridgeRoutes from "./serviceBridge.js"; // BF_SERVER_SERVICE_BRIDGE_v1
import usersRoutes from "./users.js";
import o365TokensRoutes from "./o365Tokens.js";
import o365OAuthRoutes from "./o365OAuth.js";
import auditActivityRoutes from "./auditActivity.js"; // BF_SERVER_AUDIT_ACTIVITY_v802
import portalRoutes from "./portal.js";
import portalLendersRoutes from "./portalLenders.js";
import portalFeeAgreementRoutes from "./portalFeeAgreement.js"; // BF_SERVER_MEDIA_FEE_AGREEMENT_v709
import portalLenderProductsRoutes from "./portalLenderProducts.js";
// BF_SERVER_BLOCK_TWO_STAGE_v1
import applicationFormResponses from "./applicationFormResponses.js";
import lenderQaRoutes from "./lenderQa.js"; // BF_SERVER_LENDER_QA_v1
import lenderRepsRoutes from "./lenderReps.js"; // BF_SERVER_v960_LENDER_REPS
// BF_SERVER_BLOCK_v109_REQUIRED_DOCS_ROUTE_v1
import lenderProductsRequiredDocsRoutes from "./lenderProductsRequiredDocs.js";
// BF_SERVER_BLOCK_v128_REQUIRED_DOCS_PREVIEW_v1
import lenderProductsRequiredDocsPreviewRoutes from "./lenderProductsRequiredDocsPreview.js";
import documentTypesRouter from "./documentTypes.js";
import pwaRoutes from "./pwa.js";
import publicApplicationRoutes from "./publicApplication.js";
import visitorTrackRoutes from "./visitorTrack.js"; // BF_SERVER_VISITOR_JOURNEY_v1 (public)
import analyticsRoutes from "./analytics.js"; // BF_SERVER_v789_ANALYTICS_COLLECTOR (public, 60/min per IP)
import naicsRoutes from "./naics.js"; // BF_SERVER_NAICS_v83 (public)
import privacyRoutes from "./privacy.js"; // BF_SERVER_v868_QUEBEC_CONSENT (public)
// BF_SERVER_v869_SETTINGS_PACK - Settings pack ported from KS-server #38 (each router checks its own roles).
import phoneMenuRoutes from "./phoneMenu.js";
import securityRoutes from "./security.js";
import neverLogRoutes from "./neverLog.js";
import leadRotationRoutes from "./leadRotation.js";
import blockedNumbersRoutes from "./blockedNumbers.js";
import surveysRoutes from "./surveys.js";
import taskDefaultsRoutes from "./taskDefaults.js";
import recipientSuggestRoutes from "./recipientSuggest.js"; // BF_SERVER_RECIPIENT_SUGGEST_v100
import referralsRoutes from "./referrals.js";
import referralsExtRoutes from "./referralsExt.js";
import pipelineRoutes from "./pipeline.js";
import telephonyRoutes from "../telephony/routes/telephonyRoutes.js";
import realtimeRoutes from "../voice/realtimeRoutes.js";
import webhooksRoutes from "./webhooks.js";
import graphWebhooksRoutes from "./graphWebhooks.js"; // BF_SERVER_GRAPH_WEBHOOKS_v1
import webauthnRoutes from "./webauthn.js"; // BF_SERVER_WEBAUTHN_v1
import receptionRoutes from "./reception.js"; // BF_SERVER_RECEPTION_v1
import ksVoiceRoutes from "./ksVoice.js"; // BF_SERVER_v853_KS_PHONE_SUPPORT
import ksSupportRoutes from "./ksSupport.js"; // BF_SERVER_v853_KS_PHONE_SUPPORT
import meetingsRoutes from "./meetings.js"; // BF_SERVER_MEETING_ROOMS_v736
import clientBookingRoutes from "./clientBooking.js"; // BF_SERVER_CLIENT_BOOKING_v738
import emailPixelRoutes from "./emailPixel.js"; // BF_SERVER_BLOCK_v797_EMAIL_OPEN_TRACKING
import voiceCallsRoutes from "./voiceCalls.js";
import voiceMidCallRoutes from "./voiceMidCall.js";
import conferenceWebhooksRoutes from "./conferenceWebhooks.js";
import readinessRoutes from "./readiness.js";
import ocrAdminRoutes from "../modules/ocr/ocr.admin.routes.js"; // BF_SERVER_BLOCK_v617_MOUNT_OCR_ADMIN_v1
import signnowRoutes from "./signnow.js";
import submissionOrchestrationRoutes from "./submissionOrchestration.js"; // BF_SERVER_v74_BLOCK_1_7
import emailRoutes from "./email.js";
import smsRedirectRoutes from "./smsRedirect.js"; // BF_SERVER_SMS_REDIRECT_v1 (public)
import sendgridWebhookRoutes from "./sendgridWebhook.js"; // BF_SERVER_SENDGRID_WEBHOOK_v1 (public)
import websiteRoutes from "./website.js";
import mayaRoutes, { proxyMayaToAgent, mayaProxyRateLimit } from "./maya.js";
import mayaPendingActionsRouter from "./mayaPendingActions.js"; // BF_SERVER_v784_MAYA_SMS_CONFIRM
import aiMayaAlias from "./aiMayaAlias.js";
import mayaAdminStubs from "./mayaAdminStubs.js";
import mayaEscalateRoutes from "./mayaEscalate.js";
import issuesRoutes from "./issues.js";
import conversationsRoutes from "./conversations.js";
import smsInboundWebhookRoutes from "./smsInboundWebhook.js";
// BF_SERVER_BLOCK_v214_MAYA_STAFF_PIPELINE_QUERY_v1
import mayaStaffRouter, { verifyMayaService } from "./mayaStaff.js";
// BF_SERVER_v870_CRM_DATA_MODEL - custom fields, teams and record visibility, extra pipelines, custom roles.
import customFieldsRoutes from "./customFields.js";
import salesTeamsRoutes from "./salesTeams.js";
import pipelinesRoutes from "./pipelines.js";
import rolesRoutes from "./roles.js";
// BF_SERVER_v871_CALLING_TOOLS - call scripts and call queues.
import callScriptsRoutes from "./callScripts.js";
import callQueuesRoutes from "./callQueues.js";
import callQueueWebhooksRoutes from "./callQueueWebhooks.js";
// BF_SERVER_v872_DEAL_TOOLS - quotes, forecast, ID verification and payment links.
import forecastRoutes from "./forecast.js";
import scoreboardRoutes from "./scoreboard.js"; // BF_SERVER_TV_SCOREBOARD_v1
import kycRoutes from "./kyc.js";
import clientKycRoutes from "./clientKyc.js";
import paymentsRoutes from "./payments.js";
// BF_SERVER_v873_LENDER_API - lender API connections and the lenders' signed webhooks.
import lenderConnectionsRoutes from "./lenderConnections.js";
import lenderWebhooksRoutes from "./lenderWebhooks.js";
// BF_SERVER_v874_MARKETING_TOOLS - lead scoring and the website kit (staff settings; the public kit on other websites).
import leadScoreRoutes from "./leadScores.js";
import { websiteKitAdminRoutes, websiteKitPublicRoutes } from "./websiteKit.js";
// BF_SERVER_v875_INTEGRATIONS - outgoing webhooks, API keys and the public REST API, Microsoft sign-in settings.
import webhookEndpointsRoutes from "./webhookEndpoints.js";
import apiKeysRoutes from "./apiKeys.js";
import ssoSettingsRoutes from "./ssoSettings.js";
import publicApiRoutes from "../publicApi/router.js";
import { scopedAssistantRequest } from "../visibility/scopedDb.js";
import { recordGuard, type GuardRule } from "../visibility/recordGuard.js";
import mayaStaffInsightsRouter from "./mayaStaffInsights.js"; // BF_SERVER_MAYA_INSIGHTS_v655
import mayaVoiceRouter from "./mayaVoice.js"; // BF_SERVER_MAYA_VOICE_v1
import mayaStaffAdsRouter from "./mayaStaffAds.js"; // BF_SERVER_MAYA_ADS_v683
import mayaStaffAdsInsightsRouter from "./mayaStaffAdsInsights.js"; // BF_SERVER_MAYA_ADS_TOOLS_v712
import mayaClientChecklistRouter from "./mayaClientChecklist.js"; // BF_SERVER_v817_MAYA - client Maya reads the portal's own to-do list
import aiRoutes from "./ai.v2.js";
import o365Routes from "./o365.js";
import libraryPublicRoutes from "./libraryPublic.js"; // BF_SERVER_v810_LIBRARY_PLUS (public)
import diagnosticsRoutes from "./diagnostics.js";
import { createMountTracker } from "./_canonicalMount.js";
import { siloMiddleware } from "../middleware/silo.js";
import fraudRoutes from "./fraud.js"; // BF_SERVER_v846_FRAUD
import lenderReplyRoutes from "./lenderReplies.js"; // BF_SERVER_LENDER_REPLY_READER_v1
import replyDraftRoutes from "./replyDrafts.js"; // BF_SERVER_REPLY_DRAFTS_v1
import retentionRoutes from "./retention.js"; // BF_SERVER_v855_RETENTION
import activeContractsRoutes from "./activeContracts.js"; // BF_SERVER_v864_ACTIVE_CONTRACTS
import ksCrmRoutes from "./ksCrm.js"; // BF_SERVER_v850_KS_CRM
import ksMarketingRoutes from "./ksMarketing.js"; // BF_SERVER_v865_KS_MARKETING
import sharedContactRoutes from "./sharedContacts.js"; // BF_SERVER_SHARED_CONTACTS_v1
import quickbooksRoutes from "./quickbooks.js"; // BF_SERVER_v852_CALC_QBO
import vendorKeysRoutes from "./vendorKeys.js"; // BF_SERVER_v898_YOUR_SERVICES
import chatgptAdsRoutes from "./chatgptAds.js"; // BF_SERVER_v913_CHATGPT_ADS
import { requireAuth, requireAuthAllowClient } from "../middleware/auth.js";
import watchAuthRoutes from "../watch/authRoutes.js";
import watchDeviceRoutes from "../watch/deviceRoutes.js";
import watchDataRoutes from "../watch/dataRoutes.js";
import brokerToolsRoutes from "./brokerTools.js"; // BF_SERVER_v865_BROKER_TOOLS
import lenderUpdatesRoutes from "./lenderUpdates.js"; // BF_SERVER_v890_MAYA_LENDER_UPDATES
import clientBrokerRoutes from "./clientBroker.js"; // BF_SERVER_v865_BROKER_TOOLS
import dealDeskRoutes from "./dealDesk.js"; // BF_SERVER_v867_BROKER_TOOLS_2
import vendorPortalRoutes from "./vendorPortal.js"; // BF_SERVER_v867_BROKER_TOOLS_VENDORS
import clientCreditRoutes from "./clientCredit.js"; // BF_SERVER_v867_BROKER_TOOLS_CREDIT_BUREAU
import { safeHandler } from "../middleware/safeHandler.js"; // BF_SERVER_v789_SAFE_HANDLERS
import { mayaActingStaff } from "../services/mayaActingStaff.js"; // BF_SERVER_v868_MAYA_ACTING_STAFF

export type ApiRoute = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  roles: Role[];
};

export type ApiRouteMount = {
  path: string;
  router: Router;
};

const ALL_ROLES: Role[] = [
  ROLES.ADMIN,
  ROLES.STAFF,
  ROLES.MARKETING,
  ROLES.LENDER,
  ROLES.REFERRER,
];


const combinedPortalRoutes = Router();
combinedPortalRoutes.use(portalRoutes);
combinedPortalRoutes.use(portalLendersRoutes);
combinedPortalRoutes.use(portalFeeAgreementRoutes); // BF_SERVER_MEDIA_FEE_AGREEMENT_v709
// BF_SERVER_BLOCK_v110_REQUIRED_DOCS_ROUTE_ORDER_v1 - required-docs route
// MUST mount BEFORE portalLenderProductsRoutes. The latter has
// GET /lender-products/:id which captures `required-docs` as the :id
// value and 404s before our handler is reached.
combinedPortalRoutes.use(lenderProductsRequiredDocsRoutes);
// BF_SERVER_BLOCK_v128_REQUIRED_DOCS_PREVIEW_v1
combinedPortalRoutes.use(lenderProductsRequiredDocsPreviewRoutes);
combinedPortalRoutes.use(portalLenderProductsRoutes);
// BF_SERVER_BLOCK_TWO_STAGE_v1
combinedPortalRoutes.use(applicationFormResponses);
combinedPortalRoutes.use(lenderQaRoutes); // BF_SERVER_LENDER_QA_v1
combinedPortalRoutes.use(lenderRepsRoutes); // BF_SERVER_v960_LENDER_REPS
combinedPortalRoutes.use(documentTypesRouter);

const rootRoutes = Router();
rootRoutes.use(readinessRoutes);
rootRoutes.use(signnowRoutes);
// BF_SERVER_v77_BLOCK_1_11_OFFERS_COLLISION - fold orchestration into root mount
rootRoutes.use(submissionOrchestrationRoutes);
rootRoutes.use(mayaEscalateRoutes);
rootRoutes.use(issuesRoutes);
rootRoutes.use(conversationsRoutes);
rootRoutes.use(smsInboundWebhookRoutes);
rootRoutes.use(applicationFormResponses); // BF_SERVER_FORMRESP_ROOT_v1

const watchRoutes = Router();
watchRoutes.use("/auth", watchAuthRoutes);
watchRoutes.use("/devices", watchDeviceRoutes);
watchRoutes.use(watchSnapshotRoutes); // BF_SERVER_WATCH_FACE_v370 - before data routes' router-wide watchAuth
watchRoutes.use(watchDataRoutes);

const combinedMayaRoutes = Router();
// BF_SERVER_BLOCK_v674 - website widget posts /api/maya/website-chat
// BF_SERVER_v784_MAYA_RATE_LIMIT + BF_SERVER_v784_MAYA_IDENTITY - rate limited; the
// audience now comes from the verified token (X-Maya-Context), not the body.
combinedMayaRoutes.post("/website-chat", mayaProxyRateLimit, safeHandler(async (req, res) => {
  await proxyMayaToAgent(
    "/api/maya/message",
    "POST",
    {
      message: String((req.body?.message ?? "")).trim(),
      sessionId: req.body?.sessionId ?? null,
    },
    res,
    req
  );
}));
// BF_SERVER_v868_MAYA_ACTING_STAFF - the assistant's staff tools act only as the staff member named in the
// X-Maya-Context this server signed (the agent hands it back); a different staff_user_id or silo gets 403.
combinedMayaRoutes.use("/staff", mayaActingStaff((req) => Boolean(verifyMayaService(req))));
// BF_SERVER_v870_CRM_DATA_MODEL - the assistant's staff tools read only what the acting staff member (verified just
// above) may see. Only for verified service calls. Tools that read no contact, company or application (Ads, GA4,
// lender products, automations) are left alone.
const ASSISTANT_UNSCOPED = /^\/(ads-|ga4|lender-products|automations-overview|audit-recent)/;
combinedMayaRoutes.use("/staff", (req, res, next) => (verifyMayaService(req) && !ASSISTANT_UNSCOPED.test(req.path) ? scopedAssistantRequest(req, res, next) : next()));
combinedMayaRoutes.use(mayaRoutes);
combinedMayaRoutes.use(mayaPendingActionsRouter); // BF_SERVER_v784_MAYA_SMS_CONFIRM - /pending-actions (staff humans only)
combinedMayaRoutes.use(mayaAdminStubs);
// BF_SERVER_BLOCK_v214_MAYA_STAFF_PIPELINE_QUERY_v1
combinedMayaRoutes.use(mayaStaffRouter);
combinedMayaRoutes.use(mayaStaffInsightsRouter);
combinedMayaRoutes.use(mayaVoiceRouter); // BF_SERVER_MAYA_VOICE_v1 - stage moves and SMS by spoken yes, BI find/note
combinedMayaRoutes.use(mayaStaffAdsRouter); // BF_SERVER_MAYA_ADS_v683
combinedMayaRoutes.use(mayaStaffAdsInsightsRouter); // BF_SERVER_MAYA_ADS_TOOLS_v712
combinedMayaRoutes.use(mayaClientChecklistRouter); // BF_SERVER_v817_MAYA - POST /api/maya/client-checklist (service JWT, owner phone)

// BF_SERVER_v77_BLOCK_1_11_OFFERS_COLLISION - single mount at /offers,
// composed of the legacy offers router (list/create/status) plus the
// pending-acceptance router (accept / confirm-acceptance / decline).
const combinedOffersRoutes = Router();
combinedOffersRoutes.use(offersRoutes);
combinedOffersRoutes.use(offerAcceptanceRoutes);

// BF_SERVER_SUBMIT_FUNNEL_v1 — keep the existing admin surface and the funnel
// endpoints under one registry mount; duplicate paths are intentionally ignored.
const combinedAdminRoutes = Router();
combinedAdminRoutes.use(submitFunnelRoutes);
combinedAdminRoutes.use(adminRoutes);

// Register SMS inbound also at /api/sms/inbound for Twilio console config flexibility.
// Apply silo middleware globally to all /api routes.
export function applySiloMiddleware(app: import("express").Application): void {
  app.use("/api", siloMiddleware);
}

export const API_ROUTE_MOUNTS: ApiRouteMount[] = [
  { path: "/watch", router: watchRoutes },
  { path: "/_int", router: internalRoutes },
  { path: "/internal/processing", router: internalProcessingRoutes },
  { path: "/calendar", router: calendarRoutes },
  { path: "/calls", router: callsRoutes },
  { path: "/lender-directory", router: lenderDirectoryRoutes }, // BF_SERVER_LENDER_DIRECTORY_v1 - staff routes check auth themselves; /public/:token is open
  { path: "/lender", router: lenderSelfRoutes }, // BF_SERVER_LENDER_SELF_v1
  { path: "/lender-files", router: lenderFilesRoutes }, // BF_SERVER_LENDER_FILE_STATUS_v1
  { path: "/referrer", router: referrerSelfRoutes }, // BF_SERVER_REFERRER_SELF_v1
  { path: "/broker", router: brokerSelfRoutes }, // BF_SERVER_BROKER_PORTAL_v717
  { path: "/lender-referrals", router: lenderReferralRoutes }, // BF_SERVER_v825_LENDER_REFERRALS
  { path: "/application-origin", router: applicationOriginRoutes }, // BF_SERVER_v828_APPLICATION_ORIGIN
  { path: "/admin/referrers", router: adminReferrersRoutes }, // BF_SERVER_ADMIN_REFERRERS_v1
  { path: "/telephony", router: telephonyRoutes },
  { path: "/realtime", router: realtimeRoutes },
  { path: "/banking", router: bankingRoutes },
  { path: "/client", router: clientRoutes },
  { path: "/client/issues", router: clientIssuesRoutes },
  { path: "/admin", router: combinedAdminRoutes },
  { path: "/portal/errors", router: portalErrorsRoutes },
  { path: "/integration-errors", router: integrationErrorRoutes }, // BF_SERVER_INTEGRATION_ERRORS_v1
  { path: "/communications", router: communicationsRoutes },
  { path: "/companies", router: companiesRoutes },
  { path: "/credit", router: creditRoutes },
  { path: "/crm", router: crmRoutes },
  { path: "/dashboard", router: dashboardRoutes },
  { path: "/widget", router: widgetSummaryRoutes }, // BF_SERVER_WIDGET_SUMMARY_v41
  { path: "/credit-summary", router: creditSummaryRoutes },
  // BF_MINI_PORTAL_NOTES_v47 - mounted at /api/applications/:id/notes
  { path: "/applications/:id/notes", router: applicationNotesRoutes },
  // BF_NOTIFICATIONS_v50 - mounted at /api/notifications
  { path: "/notifications", router: notificationsRoutes },
  { path: "/team", router: teamRoutes }, // BF_SERVER_BLOCK_v750_TEAM_CHAT
  { path: "/documents", router: documentsRoutes },
  { path: "/accountant", router: accountantRoutes }, // BF_SERVER_ACCOUNTANT_UPLOAD_v1
  // BF_SERVER_BLOCK_v335_AUTH_HARDENING_AND_DEAD_CODE_v1 -- Edit 5
  // Mount removed: dead "/lender-submissions" stub route entry.
  // See Edit 4 above.
  { path: "/marketing", router: marketingRoutes },
  { path: "/social", router: socialRoutes }, // BF_SERVER_v937_SOCIAL_POSTING
  { path: "/linkedin-ads", router: linkedInAdsRoutes }, // BF_SERVER_LINKEDIN_ADS_CONNECT_v1 (/callback is public)
  { path: "/linkedin-connect", router: linkedInConnectRoutes }, // BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1
  { path: "/offers", router: combinedOffersRoutes },
  { path: "/deals", router: dealsRoutes }, // BF_SERVER_v942_DEAL_CLOSE_REVENUE
  { path: "/licensee-documents", router: licenseeDocumentsRoutes }, // BF_SERVER_v938_OUR_TERM_SHEET
  { path: "/messages", router: messagesRoutes },
  // BF_SERVER_BLOCK_53_v1
  { path: "/client/voice", router: clientVoiceRoutes },
  { path: "/client/documents-needed", router: clientDocumentsNeededRoutes },
  // BF_SERVER_v865_BROKER_TOOLS - deal tools for staff, and the client app's side of them.
  { path: "/broker-tools", router: brokerToolsRoutes },
  { path: "/lender-updates", router: lenderUpdatesRoutes }, // BF_SERVER_v890_MAYA_LENDER_UPDATES - Maya-proposed lender changes
  { path: "/client-broker", router: clientBrokerRoutes },
  // BF_SERVER_v867_BROKER_TOOLS_2 - invoices, credit lines, rate cards and structuring, scorecards, contracts, vendors, bureau.
  { path: "/deal-desk", router: dealDeskRoutes },
  { path: "/vendor-portal", router: vendorPortalRoutes }, // BF_SERVER_v867_BROKER_TOOLS_VENDORS - vendor / dealer portal (its own login check)
  { path: "/client-credit", router: clientCreditRoutes }, // BF_SERVER_v867_BROKER_TOOLS_CREDIT_BUREAU - client consent to a credit check
  { path: "/reporting", router: reportingRoutes },
  { path: "/reports", router: reportsRoutes },
  { path: "/settings", router: settingsRoutes },
  // BF_SERVER_v820_WATCH_CALLS - before "/staff": that router requires STAFF_OVERVIEW for everything under it.
  { path: "/staff/push-token", router: staffPushTokenRoutes },
  // BF_SERVER_v821_DIALER - dialler / Siri Shortcuts / Watch surfaces, also ahead of "/staff".
  { path: "/staff/next-follow-up", router: nextFollowUpRouter },
  { path: "/staff/missed-summary", router: missedSummaryRouter },
  { path: "/staff/call-hours", router: callHoursRouter },
  { path: "/staff", router: staffRoutes },
  { path: "/support", router: supportRoutes },
  { path: "/tasks", router: tasksRoutes },
  // BF_SERVER_SERVICE_BRIDGE_v1 - backend-to-backend only, guarded by the
  // service token inside the router. Not reachable with a staff JWT alone.
  { path: "/service", router: serviceBridgeRoutes },
  { path: "/users/me", router: o365TokensRoutes },
  { path: "/users", router: usersRoutes },
  { path: "/portal", router: combinedPortalRoutes },
  { path: "/pwa", router: pwaRoutes },
  { path: "/referrals", router: referralsRoutes },
  { path: "/referrals-ext", router: referralsExtRoutes }, // BF_SERVER_REFERRALS_EXT_MOUNT_v1 - own path (was colliding with /referrals)
  { path: "/pipeline", router: pipelineRoutes },
  { path: "/webhooks", router: webhooksRoutes },
  { path: "/webhooks/graph", router: graphWebhooksRoutes }, // BF_SERVER_GRAPH_WEBHOOKS_v1
  { path: "/track", router: emailPixelRoutes }, // BF_SERVER_BLOCK_v797_EMAIL_OPEN_TRACKING (public)
  { path: "/voice", router: voiceCallsRoutes },
  { path: "/webhooks/twilio/reception", router: receptionRoutes }, // BF_SERVER_RECEPTION_v1
  { path: "/webhooks/twilio/queue", router: callQueueWebhooksRoutes }, // BF_SERVER_v871_CALL_QUEUES (Twilio-signed)
  { path: "/webhooks/twilio/ks", router: ksVoiceRoutes }, // BF_SERVER_v853_KS_PHONE_SUPPORT - the Keystone sales / support line (Twilio)
  { path: "/ks/support", router: ksSupportRoutes }, // BF_SERVER_v853_KS_PHONE_SUPPORT - Keystone support tickets + phone settings
  { path: "/meetings", router: meetingsRoutes }, // BF_SERVER_MEETING_ROOMS_v736
  { path: "/booking", router: clientBookingRoutes }, // BF_SERVER_CLIENT_BOOKING_v738 (public)
  { path: "/webauthn", router: webauthnRoutes }, // BF_SERVER_WEBAUTHN_v1
  { path: "/webhooks/twilio", router: conferenceWebhooksRoutes },
  { path: "/sms", router: webhooksRoutes },
  { path: "/website", router: websiteRoutes },
  { path: "/maya", router: combinedMayaRoutes },
  { path: "/ai/maya", router: aiMayaAlias },
  { path: "/ai", router: aiRoutes },
  { path: "/email", router: emailRoutes },
  { path: "/r", router: smsRedirectRoutes }, // BF_SERVER_SMS_REDIRECT_v1 (public)
  { path: "/webhooks/sendgrid", router: sendgridWebhookRoutes }, // BF_SERVER_SENDGRID_WEBHOOK_v1 (public)
  { path: "/o365-oauth", router: o365OAuthRoutes },
  { path: "/audit", router: auditActivityRoutes }, // BF_SERVER_AUDIT_ACTIVITY_v802
  { path: "/o365", router: o365Routes },
  { path: "/shared", router: libraryPublicRoutes }, // BF_SERVER_v810_LIBRARY_PLUS - share links and upload links (public)
  { path: "/ocr/admin", router: ocrAdminRoutes },
  { path: "/_diag", router: diagnosticsRoutes },
  { path: "/public", router: publicApplicationRoutes },
  // BF_SERVER_VISITOR_JOURNEY_MOUNT_FIX_v1 - mounted at "/track/journey", NOT "/track":
  // emailPixelRoutes already owns "/track" and _canonicalMount drops duplicate mount paths
  // (keeping the first), which silently unmounted this collector. Public URL is unchanged:
  // POST /api/track/journey.
  { path: "/track/journey", router: visitorTrackRoutes }, // BF_SERVER_VISITOR_JOURNEY_v1 (public)
  { path: "/analytics", router: analyticsRoutes }, // BF_SERVER_v789_ANALYTICS_COLLECTOR (public, rate limited in the router)
  { path: "/naics", router: naicsRoutes }, // BF_SERVER_NAICS_v83 (public)
  { path: "/privacy", router: privacyRoutes }, // BF_SERVER_v868_QUEBEC_CONSENT - GET /api/privacy/region (public)
  // BF_SERVER_v869_SETTINGS_PACK
  { path: "/phone-menu", router: phoneMenuRoutes }, // Admin: Settings > Phone menu (the 866 menu)
  // BF_SERVER_v885_BOOKING_ORIGINAL - /booking-settings (Settings > Booking pages, My booking link) retired.
  { path: "/security", router: securityRoutes }, // staff: own sessions; Admin: anyone's, and the strong sign-in switch
  { path: "/never-log", router: neverLogRoutes }, // Admin: addresses and domains never logged to the CRM
  { path: "/lead-rotation", router: leadRotationRoutes }, // Admin: round-robin owners for new leads (per silo); staff: away
  { path: "/blocked-numbers", router: blockedNumbersRoutes }, // Admin: blocked callers and texters
  { path: "/surveys", router: surveysRoutes }, // public answers; Admin settings; Admin/Staff report
  { path: "/task-defaults", router: taskDefaultsRoutes }, // staff: follow-up task defaults and the prompt
  { path: "/recipients/suggest", router: recipientSuggestRoutes }, // BF_SERVER_RECIPIENT_SUGGEST_v100
  { path: "/", router: rootRoutes },
  { path: "/slf", router: slfRoutes },
  { path: "/applications", router: applicationsRoutes },
  { path: "/collateral", router: collateralRoutes }, // v693
  { path: "/credit-summary-v2", router: creditSummaryV2Routes }, // BF_SERVER_BLOCK_v538
  { path: "/credit-research", router: creditResearchRoutes }, // BF_SERVER_BLOCK_v537
  { path: "/credit-collateral", router: creditCollateralRoutes }, // BF_SERVER_BLOCK_v536
  { path: "/credit-financials", router: creditFinancialsRoutes }, // BF_SERVER_BLOCK_v535
  { path: "/broker-imports", router: brokerImportRoutes }, // BF_SERVER_BLOCK_v521_BROKER_IMPORT
  { path: "/templates", router: templatesRoutes }, // v693
  { path: "/fraud", router: fraudRoutes }, // BF_SERVER_v846_FRAUD - staff fraud checks; settings Admin only
  { path: "/reply-drafts", router: replyDraftRoutes }, // BF_SERVER_REPLY_DRAFTS_v1 - Maya drafts replies in your voice (never sends)
  { path: "/lender-replies", router: lenderReplyRoutes }, // BF_SERVER_LENDER_REPLY_READER_v1 - what Maya read in lender emails
  { path: "/retention", router: retentionRoutes }, // BF_SERVER_v855_RETENTION - staff status; Admin holds and report
  { path: "/active-contracts", router: activeContractsRoutes }, // BF_SERVER_v864_ACTIVE_CONTRACTS - contracts, renewals, compensation
  { path: "/ks/crm", router: ksCrmRoutes }, // BF_SERVER_v850_KS_CRM - KS-Ops ingest (X-KS-Ops-Key) + Keystone pipeline
  { path: "/directory", router: sharedContactRoutes }, // BF_SERVER_SHARED_CONTACTS_v1 - one list of brokers, lenders and banks for every silo
  { path: "/ks/marketing", router: ksMarketingRoutes }, // BF_SERVER_v865_KS_MARKETING - KS-Ops prospect marketing: CRM contacts out, timeline events in (X-KS-Ops-Key)
  { path: "/chatgpt-ads", router: chatgptAdsRoutes }, // BF_SERVER_v913_CHATGPT_ADS - Marketing > Ads > ChatGPT (Admin, Marketing)
  { path: "/vendor-keys", router: vendorKeysRoutes }, // BF_SERVER_v898_YOUR_SERVICES - Boreal's own verification-service keys (Admin)
  { path: "/quickbooks", router: quickbooksRoutes }, // BF_SERVER_v852_CALC_QBO - QuickBooks connection (Admin) + fee invoices
  // BF_SERVER_v870_CRM_DATA_MODEL
  { path: "/custom-fields", router: customFieldsRoutes }, // Settings > Properties: definitions (Admin), values on records (staff)
  { path: "/teams", router: salesTeamsRoutes }, // Settings > Teams: teams, members, record visibility (Admin); GET /me staff
  { path: "/pipelines", router: pipelinesRoutes }, // extra pipelines (Admin builds, staff move deals); Lending stays locked
  { path: "/roles", router: rolesRoutes }, // Settings > Users & roles: custom roles (full Admin); GET /me every staff member
  // BF_SERVER_v871_CALLING_TOOLS
  { path: "/call-scripts", router: callScriptsRoutes }, // Settings > Call scripts (Admin builds), runs on contacts, applications and calls (staff)
  { path: "/call-queues", router: callQueuesRoutes }, // Settings > Call queues: set-up and live panel (Admin), my availability (staff)
  // BF_SERVER_v872_DEAL_TOOLS
  { path: "/scoreboard", router: scoreboardRoutes }, // BF_SERVER_TV_SCOREBOARD_v1 - office TVs (screen token) and the Leaderboard report
  { path: "/forecast", router: forecastRoutes }, // weighted commission forecast; a file's expected close date and category
  { path: "/kyc", router: kycRoutes }, // staff ID verification, Admin settings, public signed vendor webhook
  { path: "/client/kyc", router: clientKycRoutes }, // the applicant's own verifications (OTP phone)
  { path: "/payments", router: paymentsRoutes }, // payment links for broker fees; public /pay and the signed Stripe webhook
  // BF_SERVER_v873_LENDER_API
  { path: "/lender-connections", router: lenderConnectionsRoutes }, // Lenders > Connection (Admin); Submit by API / sync on a file (staff)
  { path: "/lender-webhooks", router: lenderWebhooksRoutes }, // public: a lender's status pushes (address secret + signature)
  // BF_SERVER_v874_MARKETING_TOOLS - each router checks its own roles and resolves the silo per request.
  { path: "/lead-scores", router: leadScoreRoutes }, // staff: scores (record visibility applies); Admin/Marketing: rules
  { path: "/website-kit", router: websiteKitAdminRoutes }, // Admin/Marketing: the silo's kit settings and forms
  { path: "/kit", router: websiteKitPublicRoutes }, // public: answers only the website addresses listed for the key's silo
  // BF_SERVER_v875_INTEGRATIONS - Admin set-up per silo (webhooks, API keys) and Boreal-wide (Microsoft sign-in); the
  // public REST API answers only to an API key (its own JSON errors, the key's silo and permissions).
  { path: "/webhook-endpoints", router: webhookEndpointsRoutes },
  { path: "/api-keys", router: apiKeysRoutes },
  { path: "/sso-settings", router: ssoSettingsRoutes },
  { path: "/open/v1", router: publicApiRoutes },
];

// BF_SERVER_v870_CRM_DATA_MODEL - staff mounts whose routes address one application by id (router-relative patterns).
// The CRM, companies, portal, applications, documents and application-notes routers carry their own guards. A staff
// member who may not see the application gets 404 (as for an id that does not exist).
const APP_FIRST: GuardRule[] = [{ pattern: /^\/([^/]+)(?:\/|$)/, kind: "application" }];
export const RECORD_GUARDED_MOUNTS: Record<string, GuardRule[]> = {
  "/credit-summary": [{ pattern: /^\/([^/]+)(?:\/|$)/, kind: "application" }],
  "/credit-summary-v2": APP_FIRST,
  "/credit-research": APP_FIRST,
  "/credit-collateral": APP_FIRST,
  "/credit-financials": APP_FIRST,
  "/application-origin": APP_FIRST,
  "/banking": [{ pattern: /^\/applications\/([^/]+)(?:\/|$)/, kind: "application" }],
  "/fraud": [{ pattern: /^\/applications\/([^/]+)(?:\/|$)/, kind: "application" }],
  "/lender-replies": [{ pattern: /^\/applications\/([^/]+)(?:\/|$)/, kind: "application" }],
  "/retention": [{ pattern: /^\/applications\/([^/]+)(?:\/|$)/, kind: "application" }],
  "/kyc": [{ pattern: /^\/applications\/([^/]+)(?:\/|$)/, kind: "application" }], // BF_SERVER_v872_KYC
  "/forecast": [{ pattern: /^\/applications\/([^/]+)(?:\/|$)/, kind: "application" }], // BF_SERVER_v872_FORECAST
  "/lender-connections": [{ pattern: /^\/applications\/([^/]+)(?:\/|$)/, kind: "application" }], // BF_SERVER_v873_LENDER_API
  "/lender-referrals": [{ pattern: /^\/by-application\/([^/]+)(?:\/|$)/, kind: "application" }],
};

export const PORTAL_ROUTE_REQUIREMENTS: Pick<ApiRoute, "method" | "path">[] = [
  { method: "GET", path: "/api/auth/me" },
  { method: "GET", path: "/api/dashboard" },
  { method: "GET", path: "/api/client/submissions" },
  { method: "GET", path: "/api/crm" },
  { method: "GET", path: "/api/calendar" },
  { method: "GET", path: "/api/communications" },
  { method: "GET", path: "/api/marketing" },
  { method: "GET", path: "/api/lenders" },
  { method: "GET", path: "/api/settings" },
];


export const V1_REQUIRED_ROUTE_SURFACE = [
  "/api/client",
  "/api/portal",
  "/api/documents",
  "/api/banking",
  "/api/credit",
  "/api/lenders",
  "/api/offers",
  "/api/messages",
  "/api/calls",
  "/api/health",
] as const;

export const ROUTES: ApiRoute[] = [
  { method: "POST", path: "/api/auth/otp/start", roles: ALL_ROLES },
  { method: "POST", path: "/api/auth/otp/verify", roles: ALL_ROLES },
  { method: "POST", path: "/api/webauthn/register/options", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/webauthn/register/verify", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/webauthn/login/options", roles: [] },
  { method: "POST", path: "/api/webauthn/login/verify", roles: [] },
  { method: "GET", path: "/api/auth/me", roles: ALL_ROLES },
  { method: "POST", path: "/api/auth/logout", roles: ALL_ROLES },
  { method: "POST", path: "/api/auth/logout-all", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v789_STAFF_USER_STATE
  { method: "POST", path: "/api/auth/url-ticket", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v789_URL_TICKETS
  { method: "GET", path: "/api/telephony/token", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/telephony/outbound-call", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/telephony/presence", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/telephony/presence", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/telephony/presence/heartbeat", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/telephony/call-status", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET",  path: "/api/realtime/stream", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET",  path: "/api/realtime/diag",   roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/webhooks/twilio/voice/twiml", roles: [] },
  { method: "POST", path: "/api/webhooks/graph", roles: [] }, // BF_SERVER_GRAPH_WEBHOOKS_v1
  { method: "GET", path: "/api/webhooks/twilio/reception/voice", roles: [] }, // NOVA_VOICE_v1
  { method: "POST", path: "/api/webhooks/twilio/reception/greeting", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/reception/company", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/reception/intent", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/reception/unavailable", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/reception/group-next", roles: [] }, // BF_SERVER_v869_PHONE_MENU
  { method: "POST", path: "/api/webhooks/twilio/reception/ai", roles: [] }, // BF_SERVER_v869_PHONE_MENU
  { method: "GET", path: "/api/webhooks/twilio/reception/audio/:id", roles: [] }, // BF_SERVER_v869_PHONE_MENU
  { method: "POST", path: "/api/webhooks/twilio/reception/fallback", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/reception/screen", roles: [] }, // BF_SERVER_v820_WATCH_CALLS
  { method: "POST", path: "/api/webhooks/twilio/reception/screen-result", roles: [] }, // BF_SERVER_v820_WATCH_CALLS
  { method: "POST", path: "/api/webhooks/twilio/reception/away-choice", roles: [] }, // BF_SERVER_v821_DIALER
  { method: "POST", path: "/api/webhooks/twilio/reception/leg-status", roles: [] }, // BF_SERVER_v821_DIALER
  { method: "POST", path: "/api/webhooks/twilio/reception/recording-notice", roles: [] }, // BF_SERVER_v821_DIALER
  // BF_SERVER_v871_CALL_QUEUES - Twilio-signed queue webhooks.
  { method: "POST", path: "/api/webhooks/twilio/queue/wait", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/queue/left", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/queue/overflow", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/queue/overflow-choice", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/queue/bridge", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/queue/connecting", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/queue/agent-done", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/queue/agent-status", roles: [] },
  // BF_SERVER_v872_DEAL_TOOLS - public: the client's payment link, Stripe's and the ID vendor's signed webhooks, and the
  // client app's own quotes and ID checks (OTP phone, ownership checked in the route).
  { method: "GET", path: "/api/payments/pay/:token", roles: [] },
  { method: "GET", path: "/api/payments/pay/:token/done", roles: [] },
  { method: "POST", path: "/api/payments/stripe/webhook", roles: [] },
  { method: "POST", path: "/api/kyc/webhooks/:provider", roles: [] },
  { method: "POST", path: "/api/lender-webhooks/:connectionId/:token", roles: [] }, // BF_SERVER_v873_LENDER_API
  // BF_SERVER_v874_MARKETING_TOOLS - the website kit on other websites (public key + website address check)
  { method: "GET", path: "/api/kit/:key/kit.js", roles: [] },
  { method: "POST", path: "/api/kit/:key/forms/:formId", roles: [] },
  { method: "POST", path: "/api/kit/:key/chat", roles: [] },
  { method: "POST", path: "/api/kit/:key/track", roles: [] },
  { method: "POST", path: "/api/kit/:key/consent", roles: [] },
  // BF_SERVER_v875_INTEGRATIONS - Microsoft sign-in (state cookie + PKCE, one-time hand-off code) and the public REST
  // API (API key in the Authorization header; the OpenAPI document is open).
  { method: "GET", path: "/api/auth/sso/config", roles: [] },
  { method: "GET", path: "/api/auth/sso/:provider/start", roles: [] },
  { method: "GET", path: "/api/auth/sso/:provider/callback", roles: [] },
  { method: "POST", path: "/api/auth/sso/exchange", roles: [] },
  { method: "GET", path: "/api/open/v1/openapi.json", roles: [] },
  { method: "GET", path: "/api/client/kyc/applications/:id", roles: [] },
  { method: "POST", path: "/api/client/kyc/verifications/:vid/start", roles: [] },
  { method: "POST", path: "/api/client/kyc/verifications/:vid/upload", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/conference/join", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/conference/status", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/call/status", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/recording/status", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/meeting-room-status", roles: [] }, // BF_SERVER_v786_ROOM_RECORDINGS
  { method: "POST", path: "/api/webhooks/twilio/meeting-room-wait", roles: [] }, // BF_SERVER_MEETING_DIAL_FIX_v1
  { method: "POST", path: "/api/webhooks/twilio/transcription/event", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/voice/no-answer", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/voicemail", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/voice", roles: [] },
  { method: "POST", path: "/api/webhooks/twilio/sms", roles: [] },
  { method: "POST", path: "/api/sms/inbound", roles: [] },
  { method: "POST", path: "/api/twilio/voice", roles: [] },
  { method: "POST", path: "/api/twilio/voice/action", roles: [] },
  { method: "POST", path: "/api/twilio/recording", roles: [] },
  { method: "POST", path: "/api/twilio/status", roles: [] },
  { method: "POST", path: "/api/calls/start", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/calls/:id/status", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/calls/:id/end", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/calls", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/calls/transcript", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/client/submissions", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/client/submissions/:id/ocr-insights", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/client/submissions/:id/open", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/pipeline", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/pipeline/stages", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/crm", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/crm/contacts", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/crm/inbox", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/voicemails", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] }, // BF_SERVER_BLOCK_v830_VOICEMAILS_LIST
  { method: "GET", path: "/api/crm/shared-mailboxes", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/chatgpt-ads/campaigns", roles: [ROLES.ADMIN, ROLES.MARKETING] }, // BF_SERVER_v913_CHATGPT_ADS
  { method: "POST", path: "/api/chatgpt-ads/campaigns/:id/pause", roles: [ROLES.ADMIN, ROLES.MARKETING] }, // BF_SERVER_v913_CHATGPT_ADS
  { method: "POST", path: "/api/chatgpt-ads/campaigns/:id/activate", roles: [ROLES.ADMIN, ROLES.MARKETING] }, // BF_SERVER_v913_CHATGPT_ADS
  { method: "GET", path: "/api/vendor-keys", roles: [ROLES.ADMIN] }, // BF_SERVER_v898_YOUR_SERVICES
  { method: "PUT", path: "/api/vendor-keys", roles: [ROLES.ADMIN] }, // BF_SERVER_v898_YOUR_SERVICES
  { method: "GET", path: "/api/crm/contacts/:id/notes", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/contacts/:id/notes", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/contacts/:id/calls", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/contacts/:id/calls", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/contacts/:id/emails", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/contacts/:id/emails", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/contacts/:id/meetings", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/contacts/:id/meetings", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/bi-meetings", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] }, // BF_SERVER_BI_MEETING_INVITES_v1
  { method: "GET", path: "/api/crm/contacts/:id/timeline", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/contacts/:id/stage-events", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/calls/:conferenceId/ai-summary", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/automations", roles: [ROLES.ADMIN, ROLES.MARKETING, ROLES.STAFF] }, // BF_SERVER_v787_WORKFLOW_ACCESS
  { method: "POST", path: "/api/automations", roles: [ROLES.ADMIN, ROLES.MARKETING] },
  { method: "PATCH", path: "/api/automations/:id", roles: [ROLES.ADMIN, ROLES.MARKETING] },
  { method: "DELETE", path: "/api/automations/:id", roles: [ROLES.ADMIN, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/segments", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/segments/:id", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/segments", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "DELETE", path: "/api/crm/segments/:id", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/crm/contacts/:id/ai-summary", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/contacts/:id/ad-attribution", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/contacts/:id/clarity-recording", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] }, // BF_SERVER_CLARITY_PLAYBACK_v170
  { method: "GET", path: "/api/crm/companies/:id/notes", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/companies/:id/notes", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/companies/:id/calls", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/companies/:id/calls", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/companies/:id/emails", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/companies/:id/emails", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/companies/:id/meetings", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/crm/companies/:id/meetings", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/companies/:id/timeline", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/crm/companies/:id/ai-summary", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "POST", path: "/api/o365/mail/send", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] },
  { method: "GET", path: "/api/communications", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/calendar", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/calendar/events", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/tasks", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/marketing", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/lenders", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/settings", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/lender/me", roles: [ROLES.LENDER] },
  { method: "GET", path: "/api/lender/products", roles: [ROLES.LENDER] },
  { method: "PATCH", path: "/api/lender/me", roles: [ROLES.LENDER] },
  { method: "POST", path: "/api/lender/products", roles: [ROLES.LENDER] },
  { method: "PATCH", path: "/api/lender/products/:id", roles: [ROLES.LENDER] },
  { method: "POST", path: "/api/lenders/:lenderId/users", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/staff/overview", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "POST", path: "/api/staff/push-token", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v820_WATCH_CALLS
  { method: "DELETE", path: "/api/staff/push-token", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v820_WATCH_CALLS
  { method: "GET", path: "/api/staff/next-follow-up", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v821_DIALER
  { method: "GET", path: "/api/staff/missed-summary", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v821_DIALER
  { method: "GET", path: "/api/staff/call-hours", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v821_DIALER
  { method: "PUT", path: "/api/staff/call-hours", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v821_DIALER
  { method: "GET", path: "/api/calls/:callSid/summary", roles: [ROLES.ADMIN, ROLES.STAFF] }, // BF_SERVER_v821_DIALER
  { method: "GET", path: "/api/voice/caller-card", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] }, // BF_SERVER_v821_DIALER
  { method: "GET", path: "/api/templates/quick", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.OPS, ROLES.MARKETING] }, // BF_SERVER_v821_DIALER
  { method: "GET", path: "/api/dashboard", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/widget/summary", roles: [ROLES.ADMIN, ROLES.STAFF] }, // BF_SERVER_WIDGET_SUMMARY_v41
  { method: "POST", path: "/api/referrals", roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.REFERRER] },
  { method: "POST", path: "/api/website/credit-readiness", roles: [] },
  { method: "POST", path: "/api/website/contact", roles: [] },
  { method: "POST", path: "/api/public/application/start", roles: [] },
  { method: "POST", path: "/api/track/journey", roles: [] }, // BF_SERVER_VISITOR_JOURNEY_v1
  { method: "POST", path: "/api/analytics", roles: [] }, // BF_SERVER_v789_ANALYTICS_COLLECTOR
  { method: "GET", path: "/api/privacy/region", roles: [] }, // BF_SERVER_v868_QUEBEC_CONSENT
  { method: "GET", path: "/api/linkedin-ads/insight-tag", roles: [] }, // BF_SERVER_LINKEDIN_MORE_v1 - partner ID for the websites' tag
  { method: "POST", path: "/api/public/readiness", roles: [] },
  { method: "POST", path: "/api/crm/readiness", roles: [] },
  { method: "GET", path: "/api/client/application-stage", roles: [] },
  { method: "POST", path: "/api/client/application-status/watch", roles: [] }, // BF_SERVER_v823_LIVE_ACTIVITY
  { method: "DELETE", path: "/api/client/application-status/watch", roles: [] },
  { method: "POST", path: "/api/client/profile", roles: [] }, // BF_SERVER_v807_CLIENT_PROFILE
  { method: "GET", path: "/api/client/sms-updates", roles: [] }, // BF_SERVER_v809_SMS_UPDATES_CONSENT
  { method: "GET", path: "/api/shared/f/:token", roles: [] }, // BF_SERVER_v810_LIBRARY_PLUS
  { method: "POST", path: "/api/shared/f/:token/file", roles: [] }, // BF_SERVER_v810_LIBRARY_PLUS
  { method: "GET", path: "/api/shared/r/:token", roles: [] }, // BF_SERVER_v810_LIBRARY_PLUS
  { method: "POST", path: "/api/shared/r/:token/upload", roles: [] }, // BF_SERVER_v810_LIBRARY_PLUS
  { method: "POST", path: "/api/client/sms-updates", roles: [] }, // BF_SERVER_v809_SMS_UPDATES_CONSENT
  { method: "GET", path: "/api/client/signing-session", roles: [] },
  { method: "GET", path: "/api/client/readiness-prefill", roles: [] },
  { method: "GET", path: "/api/client/messages", roles: [] },
  { method: "POST", path: "/api/client/messages", roles: [] },
  { method: "POST", path: "/api/client/accountant", roles: [] },
  { method: "POST", path: "/api/accountant/applications/:id/upload", roles: [] }, // BF_SERVER_ACCOUNTANT_UPLOAD_v1
  // BF_SERVER_BLOCK_53_v1
  { method: "GET", path: "/api/client/voice/token", roles: [] },
  { method: "GET", path: "/api/client/documents-needed/needed", roles: [] },
  { method: "POST", path: "/api/webhooks/signnow", roles: [] },
  { method: "POST", path: "/api/email/send", roles: [ROLES.ADMIN, ROLES.STAFF] },
  { method: "GET", path: "/api/client/continuation/:token", roles: [] },
  { method: "GET", path: "/api/lender-directory/public/:token", roles: [] }, // BF_SERVER_LENDER_DIRECTORY_v1
  { method: "POST", path: "/api/lender-directory/public/:token", roles: [] }, // BF_SERVER_LENDER_DIRECTORY_v1
];

export function registerApiRouteMounts(app: Router): void {
  const mount = createMountTracker();

  mount(app, "/ocr/admin", Router().use(requireAuth, ocrAdminRoutes));
  mount(app, "/automations", Router().use(requireAuth, automationRoutes)); // BF_SERVER_AUTOMATION_ENGINE_v1
  mount(app, "/next-actions", Router().use(requireAuth, nextActionsRoutes)); // BF_SERVER_STALLED_DEALS_v1
  mount(app, "/crm/flows", Router().use(requireAuth, crmFlowRoutes)); // BF_SERVER_CRM_FLOWS_v1 - before /crm
  mount(app, "/crm/engagement", Router().use(requireAuth, crmEngagementRoutes)); // BF_SERVER_ENGAGEMENT_v1 - before /crm
  mount(app, "/crm/views", Router().use(requireAuth, crmViewRoutes)); // BF_SERVER_CRM_SAVED_VIEWS_v1 - before /crm
  mount(app, "/push", Router().use(requireAuthAllowClient, clientPushRoutes)); // BF_SERVER_v784_STAFF_ONLY_AUTH - applicant device registers its own token // BF_SERVER_CLIENT_PUSH_TOKEN_v1

  API_ROUTE_MOUNTS.forEach((entry) => {
    if (entry.path === "/ocr/admin") return;
    // BF_SERVER_v870_CRM_DATA_MODEL - mounts keyed by an application id check that the user may see that application.
    const guarded = RECORD_GUARDED_MOUNTS[entry.path]
      ? Router().use(recordGuard(RECORD_GUARDED_MOUNTS[entry.path], { requireFirst: true }), entry.router)
      : entry.router;
    mount(app, entry.path, guarded);
  });
}
