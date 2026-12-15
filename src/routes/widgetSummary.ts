// BF_SERVER_WIDGET_SUMMARY_v41
// One small payload for a home-screen widget: pipeline count, tasks due today,
// unread messages, commission earned. A widget refreshes on the system's
// schedule, in the background, on a device that may be asleep - so it gets ONE
// cheap authenticated call, not four.
//
// Every figure here is deliberately the same figure the portal already shows.
// A widget that disagrees with the dashboard is worse than no widget, so the
// commission expression below is copied from GET /api/dashboard/metrics rather
// than rewritten: 2% unless the lender product carries an override.
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { scopedRequest } from "../visibility/scopedDb.js"; // BF_SERVER_v870_CRM_DATA_MODEL - only the records this user may see (and ?team_id=)
import { getSilo } from "../middleware/silo.js";
import { isKeystoneWidgetCall, ksWidgetFor, requestedWidgetSilo } from "../modules/ks/ksWidget.js"; // BF_SERVER_v854_KS_WIDGETS
import { ApplicationStage } from "../modules/applications/pipelineState.js";
// BF_SERVER_WIDGET_PARKED_v109
import { liveStageFilter } from "../modules/applications/reportingScope.js";

const router = Router();

// The board's own definition of a real deal: no companion legs, no drafts, no
// nameless rows. Kept here as one constant so the application counts cannot
// drift apart from each other the way they would if each query spelled it out.
const REAL_DEAL = `
  a.parent_application_id IS NULL
  AND COALESCE(a.pipeline_state, '') NOT IN ('draft', 'Draft', '')
  AND COALESCE(NULLIF(TRIM(a.name), ''), NULLIF(TRIM(a.business_legal_name), '')) IS NOT NULL
  AND LOWER(TRIM(COALESCE(a.name, a.business_legal_name, ''))) NOT IN ('draft', 'draft application')
  -- BF_SERVER_WIDGET_PARKED_v109
  -- This excluded drafts and said nothing about parked states, so Fraud- and
  -- Hold-marked files counted in the widget's pipeline total and its commission
  -- figure. dashboard.ts has always applied reportingScope; this surface never
  -- adopted it, so the two disagreed - and the Hold dialog tells staff in writing
  -- that a held file "drops out of live pipeline and commission figures".
  ${liveStageFilter("a.pipeline_state")}`;

router.get("/summary", requireAuth, scopedRequest, safeHandler(async (req: any, res: any) => {
  const silo = getSilo(res);
  const userId = req.user?.id ?? req.user?.userId ?? null;

  // BF_SERVER_v854_KS_WIDGETS - Keystone (KS) is a sales operation: open deals, KS tasks and messages, paying licensees,
  // finished demos with no follow-up, support tickets. Only staff allowed into the Keystone CRM get the figures;
  // anyone else gets an empty Keystone summary with the reason, never another silo's numbers.
  if (isKeystoneWidgetCall(requestedWidgetSilo(req), silo)) {
    return res.json(await ksWidgetFor(pool, req.user, userId));
  }

  const [pipeline, tasksDue, unread, earned, nextTask] = await Promise.all([
    pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM applications a
        WHERE UPPER(a.silo) = UPPER($1) AND ${REAL_DEAL}`,
      [silo],
    ),

    // Tasks the signed-in user owes today. Unassigned tasks count too: on a
    // small team an unclaimed call due today is still someone's problem, and a
    // widget reading zero while the Tasks page shows work is a trust problem.
    // BF_SERVER_WIDGET_LIVE_FIGURES_v1 - due (today or earlier) and overdue in one pass, by the same rule, so the
    // widget's "Tasks due" and "Overdue" can never disagree the way they did when the app counted overdue itself.
    pool.query<{ count: string; past_due: string }>(
      `SELECT COUNT(*)::text AS count,
              COUNT(*) FILTER (WHERE t.due_at::date < now()::date)::text AS past_due
         FROM tasks t
        WHERE t.silo = $1
          AND t.deleted_at IS NULL
          AND t.status <> 'COMPLETED'
          AND t.due_at::date <= now()::date
          AND (t.assignee_user_id = $2 OR t.assignee_user_id IS NULL)`,
      [silo, userId],
    ),

    // Inbound and unread, matching the Messages list: a deleted contact sets
    // contact_id to NULL, and those orphaned threads are hidden there too.
    pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM communications_messages m
        WHERE m.silo = $1
          AND m.read_at IS NULL
          AND m.direction = 'inbound'
          AND m.contact_id IS NOT NULL`,
      [silo],
    ),

    // Commission on funded deals only - the Accepted bucket. Same expression
    // as the dashboard: funded amount, accepted term sheet, or amount asked;
    // converted to CAD; 2% unless the product overrides it.
    pool.query<{ commission: string }>(
      `SELECT COALESCE(SUM(
                (COALESCE(a.funded_amount, off.amount, a.requested_amount, 0)
                   * COALESCE((SELECT to_cad FROM fx_rates WHERE currency = a.funded_currency), 1))
                * (COALESCE(lp.commission, 2) / 100.0)
              ), 0)::text AS commission
         FROM applications a
         LEFT JOIN lender_products lp ON lp.id = a.lender_product_id::text
         LEFT JOIN LATERAL (
           SELECT o.amount FROM offers o
            WHERE o.application_id = a.id AND o.status = 'accepted'
            ORDER BY o.updated_at DESC NULLS LAST
            LIMIT 1
         ) off ON TRUE
        WHERE UPPER(a.silo) = UPPER($1)
          -- BF_SERVER_WIDGET_PARKED_v109
          -- The funded_amount arm of this OR bypassed every stage test: a deal
          -- marked Fraud AFTER funding still carried its funded_amount, so it
          -- kept earning commission in this figure forever. The Fraud dialog
          -- promises removal "from commission and every report, in every
          -- period". REAL_DEAL now carries the parked exclusion, but this arm
          -- has to be constrained too or it re-admits exactly those rows.
          AND (a.pipeline_state = $2 OR a.funded_amount IS NOT NULL)
          AND ${REAL_DEAL}`,
      [silo, ApplicationStage.ACCEPTED],
    ),

    // BF_SERVER_WIDGET_LIVE_FIGURES_v1 - the next task this person owes (overdue first, then soonest), so the widget can
    // refresh it on its own instead of keeping whatever the app last wrote.
    pool.query<{ id: string; title: string; type: string; due_at: string | null; contact_name: string | null }>(
      `SELECT t.id::text AS id, t.title, t.type, t.due_at,
              coalesce(nullif(trim(c.name), ''), co.name) AS contact_name
         FROM tasks t
         LEFT JOIN contacts c ON c.id = t.contact_id
         LEFT JOIN companies co ON co.id = t.company_id
        WHERE t.silo = $1
          AND t.deleted_at IS NULL
          AND t.status <> 'COMPLETED'
          AND t.due_at IS NOT NULL
          AND (t.assignee_user_id = $2 OR t.assignee_user_id IS NULL)
        ORDER BY t.due_at ASC
        LIMIT 1`,
      [silo, userId],
    ),
  ]);

  const num = (value: string | undefined) => {
    const parsed = Number(value ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  res.json({
    silo,
    pipelineCount: num(pipeline.rows[0]?.count),
    tasksDueToday: num(tasksDue.rows[0]?.count),
    tasksOverdue: num(tasksDue.rows[0]?.past_due), // BF_SERVER_WIDGET_LIVE_FIGURES_v1
    nextTask: nextTask.rows[0] ? {
      id: nextTask.rows[0].id, title: String(nextTask.rows[0].title ?? "Task").slice(0, 200), type: String(nextTask.rows[0].type ?? "TODO").slice(0, 20),
      dueAt: nextTask.rows[0].due_at ? new Date(nextTask.rows[0].due_at).toISOString() : null, contactName: nextTask.rows[0].contact_name ?? null,
    } : null,
    unreadMessages: num(unread.rows[0]?.count),
    commissionEarned: Math.round(num(earned.rows[0]?.commission)),
    currency: "CAD",
    // A widget renders whatever it last fetched, possibly for hours. This lets
    // it say "as of 9:14" rather than presenting stale numbers as current.
    asOf: new Date().toISOString(),
  });
}));

// BF_SERVER_MARKETING_WIDGET_v1 (Todd 2026-12-15) - the iPad "Boreal Marketing" widget signs in here (BF), so this passes
// its own staff token on to BI-Server, where the PGI marketing figures live. Nothing is computed or stored here.
router.get("/marketing", requireAuth, safeHandler(async (req: any, res: any) => {
  const base = (process.env.BI_SERVER_URL || "https://bi-server-cse0apamgkheb9d5.canadacentral-01.azurewebsites.net").replace(/\/+$/, "");
  try {
    const r = await fetch(`${base}/api/v1/bi/widget/marketing`, {
      headers: { Authorization: String(req.headers.authorization ?? ""), "X-Silo": "BI", Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    const body = await r.json().catch(() => null);
    res.set("Cache-Control", "no-store");
    return res.status(r.ok ? 200 : 502).json(r.ok ? body : { ok: false, error: "bi_unavailable" });
  } catch (err) {
    console.warn("[widget] marketing figures from BI-Server failed", { message: err instanceof Error ? err.message : String(err) });
    return res.status(502).json({ ok: false, error: "bi_unavailable" });
  }
}));

export default router;
