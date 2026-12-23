// BF_SERVER_REPORTS6_10_v780 - pipeline movement, average deal size, goals, meetings, tasks. Boreal Financial silo.
import { pool } from "../../db.js";
import type { Ctx } from "./data2.js";

function days(v: unknown, fallback: number): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 1095) : fallback;
}
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Math.round(Number(v)));
const LOST = `(a.funded_at IS NULL AND (a.status = 'DECLINED' OR COALESCE(a.pipeline_state, '') ILIKE 'reject%' OR COALESCE(a.current_stage, '') ILIKE 'reject%'))`;
const STAFF_NAME = `COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.email, 'Unassigned')`;

/** 6. What entered, was submitted, funded or was lost in the window - with amounts. */
export async function pipelineMovement(q: Record<string, unknown>) {
  const d = days(q.days, 30);
  const { rows } = await pool.query(
    `SELECT 'Started' AS label, count(*)::int AS files, COALESCE(sum(requested_amount), 0) AS amount FROM applications a
       WHERE a.silo = 'BF' AND a.created_at >= now() - ($1 || ' days')::interval
     UNION ALL
     SELECT 'Submitted to lenders', count(*)::int, COALESCE(sum(requested_amount), 0) FROM applications a
       WHERE a.silo = 'BF' AND a.submitted_at >= now() - ($1 || ' days')::interval
     UNION ALL
     SELECT 'Funded', count(*)::int, COALESCE(sum(requested_amount), 0) FROM applications a
       WHERE a.silo = 'BF' AND a.funded_at >= now() - ($1 || ' days')::interval
     UNION ALL
     SELECT 'Lost', count(*)::int, COALESCE(sum(requested_amount), 0) FROM applications a
       WHERE a.silo = 'BF' AND ${LOST} AND a.updated_at >= now() - ($1 || ' days')::interval`,
    [d],
  );
  return { days: d, rows: rows.map((r: any) => ({ label: r.label, files: r.files, amount: num(r.amount) })) };
}

export const PRODUCT_LABEL_SQL = (col: string) => `CASE
    WHEN NULLIF(btrim(${col}), '') IS NULL THEN 'Other'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('equipment', 'equipment finance', 'equipment financing', 'equipment loan') THEN 'Equipment finance'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('term', 'term loan', 'term loans') THEN 'Term loan'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('loc', 'line of credit', 'lines of credit') THEN 'Line of credit'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('mca', 'merchant cash advance') THEN 'Merchant cash advance'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('sba', 'sba / government', 'sba government', 'government', 'sba loan') THEN 'SBA / Government'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('standard', 'unknown', 'not sure') THEN 'Not chosen' -- BF_SERVER_PRODUCT_LABELS_v2 (Dec 23): "Standard" is the wizard's default, not a product
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('po', 'purchase order', 'purchase order finance') THEN 'Purchase order finance'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('media', 'media funding') THEN 'Media'
    WHEN lower(regexp_replace(${col}, '[_-]+', ' ', 'g')) IN ('abl', 'asset based lending', 'asset based') THEN 'Asset based lending'
    ELSE initcap(lower(regexp_replace(btrim(${col}), '[_-]+', ' ', 'g'))) END`;

/** 7. Average and median requested amount, by product and by lead source. */
export async function averageDealSize(q: Record<string, unknown>) {
  const d = days(q.days, 365);
  const shape = (r: any) => ({ label: r.label, files: r.files, average: num(r.average), median: num(r.median), funded_average: r.funded_average === null ? null : num(r.funded_average) });
  const base = `FROM applications a WHERE a.silo = 'BF' AND a.requested_amount > 0 AND a.created_at >= now() - ($1 || ' days')::interval`;
  const cols = `count(*)::int AS files, avg(a.requested_amount) AS average,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY a.requested_amount) AS median,
                avg(a.requested_amount) FILTER (WHERE a.funded_at IS NOT NULL) AS funded_average`;
  // BF_SERVER_PRODUCT_LABELS_v1 - "MEDIA", "media" and "Media", "EQUIPMENT" and "Equipment finance" were separate rows.
  const byProduct = (await pool.query(`SELECT ${PRODUCT_LABEL_SQL("a.product_category")} AS label, ${cols} ${base} GROUP BY 1 ORDER BY 2 DESC`, [d])).rows.map(shape);
  const bySource = (await pool.query(`SELECT COALESCE(NULLIF(a.source, ''), 'Direct') AS label, ${cols} ${base} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, [d])).rows.map(shape);
  return { days: d, byProduct, bySource };
}

/** 8. This month's funding and commission targets per staff member, with progress. Staff see their own. */
export async function goals(_q: Record<string, unknown>, ctx: Ctx) {
  const { rows } = await pool.query(
    `WITH m AS (SELECT date_trunc('month', now())::date AS month),
     done AS (
       SELECT a.owner_user_id AS user_id,
              COALESCE(sum(a.requested_amount) FILTER (WHERE a.funded_at >= (SELECT month FROM m)), 0) AS funded,
              COALESCE(sum(a.commission_received_amount) FILTER (WHERE a.commission_received_at >= (SELECT month FROM m)), 0) AS commission
         FROM applications a WHERE a.silo = 'BF' AND a.owner_user_id IS NOT NULL GROUP BY 1)
     SELECT u.id::text AS user_id, ${STAFF_NAME} AS name, g.funding_target, g.commission_target,
            COALESCE(done.funded, 0) AS funded, COALESCE(done.commission, 0) AS commission
       FROM users u
       LEFT JOIN report_goals g ON g.user_id = u.id AND g.month = (SELECT month FROM m)
       LEFT JOIN done ON done.user_id = u.id
      WHERE COALESCE(u.is_active, true) = true AND u.role IN ('Admin', 'Staff')
        AND u.id <> '00000000-0000-0000-0000-000000000001'::uuid -- the client app system user is not a person
        AND ($1::boolean OR u.id::text = $2)
      ORDER BY name`,
    [ctx.role === "Admin", ctx.userId],
  );
  const month = new Date(); month.setUTCDate(1);
  return {
    month: month.toISOString().slice(0, 7),
    canEdit: ctx.role === "Admin",
    rows: rows.map((r: any) => ({ userId: r.user_id, name: r.name, fundingTarget: r.funding_target === null ? null : num(r.funding_target), funded: num(r.funded), commissionTarget: r.commission_target === null ? null : num(r.commission_target), commission: num(r.commission) })),
  };
}

/** 9. Client bookings: booked, held (past and not cancelled), cancelled, upcoming, and how many led to a funded file. */
export async function meetings(q: Record<string, unknown>) {
  const d = days(q.days, 90);
  const { rows } = await pool.query(
    `SELECT COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), b.staff_email) AS label,
            count(*)::int AS booked,
            count(*) FILTER (WHERE b.status <> 'cancelled' AND b.starts_at < now())::int AS held,
            count(*) FILTER (WHERE b.status = 'cancelled')::int AS cancelled,
            count(*) FILTER (WHERE b.status <> 'cancelled' AND b.starts_at >= now())::int AS upcoming,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM applications a WHERE a.contact_id = b.contact_id AND a.funded_at IS NOT NULL AND a.funded_at > b.starts_at))::int AS led_to_funded
       FROM client_bookings b LEFT JOIN users u ON u.id = b.staff_user_id
      WHERE b.created_at >= now() - ($1 || ' days')::interval
      GROUP BY 1 ORDER BY 2 DESC`,
    [d],
  );
  return { days: d, note: "Held means the time has passed and it was not cancelled; no-shows are not recorded yet.", rows };
}

/** 10. Tasks per person: open, overdue, completed in the window, and completed on time. Staff see their own. */
export async function tasksReport(q: Record<string, unknown>, ctx: Ctx) {
  const d = days(q.days, 30);
  const { rows } = await pool.query(
    `SELECT ${STAFF_NAME} AS label,
            count(*) FILTER (WHERE t.completed_at IS NULL)::int AS open,
            count(*) FILTER (WHERE t.completed_at IS NULL AND t.due_at < now())::int AS overdue,
            count(*) FILTER (WHERE t.completed_at >= now() - ($1 || ' days')::interval)::int AS completed,
            count(*) FILTER (WHERE t.completed_at >= now() - ($1 || ' days')::interval AND (t.due_at IS NULL OR t.completed_at <= t.due_at))::int AS on_time
       FROM tasks t LEFT JOIN users u ON u.id = t.assignee_user_id
      WHERE t.deleted_at IS NULL AND COALESCE(t.silo, 'BF') = 'BF'
        AND ($2::boolean OR t.assignee_user_id::text = $3)
      GROUP BY 1 ORDER BY 3 DESC, 2 DESC`,
    [d, ctx.role === "Admin", ctx.userId],
  );
  return { days: d, rows };
}


/** BF_SERVER_GOAL_PLAN_v1 (Todd 2026-12-20) - a whole year of monthly targets per person, with what was actually funded
 *  and received each month, so Todd and Andrew can set goals a quarter or more ahead. Staff see their own row. */
export async function goalPlan(yearRaw: unknown, ctx: Ctx) {
  const now = new Date();
  const y = Number(yearRaw);
  const year = Number.isInteger(y) && y >= 2024 && y <= 2100 ? y : now.getUTCFullYear();
  const start = `${year}-01-01`;
  const { rows } = await pool.query(
    `WITH months AS (SELECT generate_series($1::date, ($1::date + interval '11 months')::date, interval '1 month')::date AS month),
     people AS (
       SELECT u.id, ${STAFF_NAME} AS name FROM users u
        WHERE COALESCE(u.is_active, true) = true AND u.role IN ('Admin', 'Staff')
          AND u.id <> '00000000-0000-0000-0000-000000000001'::uuid
          AND ($2::boolean OR u.id::text = $3)),
     done AS (
       SELECT a.owner_user_id AS user_id, date_trunc('month', a.funded_at)::date AS month, sum(a.requested_amount) AS funded, NULL::numeric AS commission
         FROM applications a WHERE a.silo = 'BF' AND a.funded_at >= $1::date AND a.funded_at < ($1::date + interval '1 year') GROUP BY 1, 2
       UNION ALL
       SELECT a.owner_user_id, date_trunc('month', a.commission_received_at)::date, NULL, sum(a.commission_received_amount)
         FROM applications a WHERE a.silo = 'BF' AND a.commission_received_at >= $1::date AND a.commission_received_at < ($1::date + interval '1 year') GROUP BY 1, 2)
     SELECT p.id::text AS user_id, p.name, to_char(m.month, 'YYYY-MM') AS month, g.funding_target, g.commission_target,
            COALESCE((SELECT sum(d.funded) FROM done d WHERE d.user_id = p.id AND d.month = m.month), 0) AS funded,
            COALESCE((SELECT sum(d.commission) FROM done d WHERE d.user_id = p.id AND d.month = m.month), 0) AS commission
       FROM people p CROSS JOIN months m
       LEFT JOIN report_goals g ON g.user_id = p.id AND g.month = m.month
      ORDER BY p.name, m.month`,
    [start, ctx.role === "Admin", ctx.userId],
  );
  type PlanMonth = { month: string; fundingTarget: number | null; commissionTarget: number | null; funded: number; commission: number };
  const people = new Map<string, { userId: string; name: string; months: PlanMonth[] }>();
  for (const r of rows as any[]) {
    const p = people.get(r.user_id) ?? { userId: String(r.user_id), name: String(r.name), months: [] as PlanMonth[] };
    p.months.push({ month: r.month, fundingTarget: r.funding_target === null ? null : num(r.funding_target), commissionTarget: r.commission_target === null ? null : num(r.commission_target), funded: num(r.funded), commission: num(r.commission) });
    people.set(r.user_id, p);
  }
  return { year, canEdit: ctx.role === "Admin", people: [...people.values()] };
}
