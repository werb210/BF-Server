// BF_SERVER_WEEKLY_BRIEFING_v1 (Todd 2026-12-27: "yes at 8 AM for Andrew and I") - Monday 8 am Alberta, one email to
// Todd and Andrew (the Admins named Todd or Andrew; WEEKLY_BRIEFING_EMAILS, comma separated, overrides): last week in numbers for BF and Boreal Risk Management, the deals that need a nudge, offers waiting,
// and what Maya did. Once a week per person (weekly_briefing_log). Figures come straight from the database; nothing estimated.
import { buildNextActions, type NextAction } from "./nextActions.js";
import { getBi } from "../engagement/notify.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const money = (n: unknown) => `$${Math.round(Number(n) || 0).toLocaleString("en-CA")}`;

export type BriefingData = {
  newApps: number; submitted: number; funded: { n: number; amount: number }; offersWaiting: { n: number; amount: number };
  openPipeline: { n: number; amount: number }; stuck: NextAction[];
  maya: { tasks: number; callSummaries: number; docMessages: number; callFlags: number; repeatLeads: number };
  bi: Record<string, number> | null;
};

export async function briefingData(db: Q, build: () => Promise<NextAction[]> = () => buildNextActions("BF", 500, { cap: 500 })): Promise<BriefingData> {
  const one = async (sql: string) => (await db.query(sql)).rows[0] ?? {};
  const a = await one(`SELECT
      count(*) FILTER (WHERE created_at > now() - interval '7 days' AND COALESCE(pipeline_state, '') NOT IN ('draft', 'Draft', ''))::int AS new_apps,
      count(*) FILTER (WHERE submitted_at > now() - interval '7 days')::int AS submitted,
      count(*) FILTER (WHERE funded_at > now() - interval '7 days')::int AS funded_n,
      COALESCE(sum(requested_amount) FILTER (WHERE funded_at > now() - interval '7 days'), 0) AS funded_amount,
      count(*) FILTER (WHERE funded_at IS NULL AND COALESCE(pipeline_state, '') NOT IN ('draft', 'Draft', '', 'Funded', 'Declined', 'Fraud', 'Withdrawn', 'Closed', 'Lost'))::int AS open_n,
      COALESCE(sum(requested_amount) FILTER (WHERE funded_at IS NULL AND COALESCE(pipeline_state, '') NOT IN ('draft', 'Draft', '', 'Funded', 'Declined', 'Fraud', 'Withdrawn', 'Closed', 'Lost')), 0) AS open_amount
    FROM applications WHERE silo = 'BF'`);
  const o = await one(`SELECT count(*)::int AS n, COALESCE(sum(o.amount), 0) AS amount FROM offers o JOIN applications a ON a.id::text = o.application_id
      WHERE a.silo = 'BF' AND o.status IN ('pending', 'pending_acceptance') AND COALESCE(o.is_archived, false) = false AND a.funded_at IS NULL`);
  const m = await one(`SELECT
      (SELECT count(*)::int FROM tasks WHERE source = 'WORKFLOW' AND created_at > now() - interval '7 days') AS tasks,
      (SELECT count(*)::int FROM call_transcripts WHERE voice_intelligence_summary IS NOT NULL AND updated_at > now() - interval '7 days') AS calls,
      (SELECT count(*)::int FROM document_chaser_log WHERE sent_at > now() - interval '7 days' AND channel <> 'none') AS docs,
      (SELECT COALESCE(sum(jsonb_array_length(flags)), 0)::int FROM conversation_checks WHERE created_at > now() - interval '7 days') AS flags,
      (SELECT count(*)::int FROM repeat_funding_signals WHERE created_at > now() - interval '7 days') AS repeat`);
  const bi = await getBi("/weekly-summary").then((r) => (r?.data && typeof r.data === "object" ? r.data : null)).catch(() => null);
  return {
    newApps: Number(a.new_apps ?? 0), submitted: Number(a.submitted ?? 0),
    funded: { n: Number(a.funded_n ?? 0), amount: Number(a.funded_amount ?? 0) },
    offersWaiting: { n: Number(o.n ?? 0), amount: Number(o.amount ?? 0) },
    openPipeline: { n: Number(a.open_n ?? 0), amount: Number(a.open_amount ?? 0) },
    stuck: (await build().catch(() => [])).slice(0, 8),
    maya: { tasks: Number(m.tasks ?? 0), callSummaries: Number(m.calls ?? 0), docMessages: Number(m.docs ?? 0), callFlags: Number(m.flags ?? 0), repeatLeads: Number(m.repeat ?? 0) },
    bi,
  };
}

const BI_LABELS: Record<string, string> = {
  new_applications: "New PGI applications", quotes_ready: "Quotes ready", policies_bound: "Policies bound",
  invites_sent: "LinkedIn invitations sent", accepted: "LinkedIn acceptances", replies: "Replies from lenders and banks", partners_signed: "Partners signed",
};

export function briefingEmail(name: string, d: BriefingData, base: string): { subject: string; html: string } {
  const li = (label: string, v: string) => `<li>${esc(label)}: <strong>${esc(v)}</strong></li>`;
  const bf = [li("New applications", String(d.newApps)), li("Sent to lenders", String(d.submitted)),
    li("Funded", `${d.funded.n} (${money(d.funded.amount)} requested)`), li("Offers waiting on the client", `${d.offersWaiting.n} (${money(d.offersWaiting.amount)})`),
    li("Open pipeline", `${d.openPipeline.n} files, ${money(d.openPipeline.amount)} requested`)].join("");
  const bi = d.bi ? Object.entries(d.bi).filter(([k]) => BI_LABELS[k]).map(([k, v]) => li(BI_LABELS[k]!, String(v))).join("") : "";
  const stuck = d.stuck.length
    ? `<ol>${d.stuck.map((x) => `<li><a href="${base}/applications/${encodeURIComponent(x.applicationId)}">${esc(x.businessName || "Unnamed file")}</a>: ${esc(x.action)} - ${esc(x.reason)}</li>`).join("")}</ol>`
    : "<p>Nothing is stuck.</p>";
  const maya = [li("Follow-up tasks created", String(d.maya.tasks)), li("Calls summarised", String(d.maya.callSummaries)),
    li("Clients told what documents are missing", String(d.maya.docMessages)), li("Things to double-check from calls", String(d.maya.callFlags)),
    li("Funded clients lined up for more funding", String(d.maya.repeatLeads))].join("");
  const html = `<p>Good morning ${esc(name)},</p><p>Here is last week.</p>`
    + `<h3>Boreal Financial</h3><ul>${bf}</ul>`
    + (bi ? `<h3>Boreal Risk Management</h3><ul>${bi}</ul>` : "")
    + `<h3>Deals that need a nudge</h3>${stuck}<h3>What Maya did</h3><ul>${maya}</ul><p><a href="${base}/portal">Open the portal</a></p>`;
  return { subject: `Your Monday briefing: ${d.funded.n} funded, ${d.openPipeline.n} open files`, html };
}

/** Monday from 8 am Alberta, once per Admin per week. Returns how many were sent. */
export async function runWeeklyBriefing(db: Q, now = new Date(), deps: { send?: (to: string, subject: string, html: string) => Promise<unknown>; build?: () => Promise<NextAction[]> } = {}): Promise<number> {
  const t = new Date(now.getTime() - 6 * 3_600_000);
  if (t.getUTCDay() !== 1 || t.getUTCHours() < 8 || t.getUTCHours() >= 12) return 0;
  const week = t.toISOString().slice(0, 10);
  const admins = (await db.query(`SELECT id::text AS id, email, first_name FROM users WHERE active = true AND COALESCE(btrim(email), '') <> ''
        AND (CASE WHEN $2::text <> '' THEN lower(email) = ANY(string_to_array(lower($2::text), ','))
                  ELSE role = 'Admin' AND lower(first_name) IN ('todd', 'andrew') END)
      AND NOT EXISTS (SELECT 1 FROM weekly_briefing_log l WHERE l.week_start = $1::date AND l.user_id = users.id)`, [week, String(process.env.WEEKLY_BRIEFING_EMAILS ?? "").replace(/\s+/g, "")])).rows;
  if (!admins.length) return 0;
  const data = await briefingData(db, deps.build);
  const base = String(process.env.PORTAL_URL ?? "https://staff.boreal.financial").replace(/\/$/, "");
  const send = deps.send ?? (async (to: string, subject: string, html: string) => (await import("./sendgridService.js")).sendTransactional({ to, subject, html }));
  let n = 0;
  for (const u of admins) {
    const claim = await db.query(`INSERT INTO weekly_briefing_log (week_start, user_id) VALUES ($1::date, $2::uuid) ON CONFLICT DO NOTHING RETURNING user_id`, [week, u.id]);
    if (!claim.rows.length) continue;
    const m = briefingEmail(String(u.first_name ?? ""), data, base);
    await send(String(u.email), m.subject, m.html).then(() => { n += 1; }).catch((e: unknown) => console.warn("[weekly-briefing] email", e instanceof Error ? e.message : e));
  }
  return n;
}
