// BF_SERVER_STALLED_DEALS_v1 - weekday mornings (from 8 am Alberta) each owner gets one list of their stalled BF deals:
// an email and a phone notice, each file with the next step. Files with no owner go to the admins. Once a day per person
// (stalled_deals_digest_log). Nothing is sent when nothing is stalled.
import type { Pool } from "pg";
import { claimedTick } from "./claim.js";
import { buildNextActions, type NextAction } from "../services/nextActions.js";

const TICK_MS = 10 * 60 * 1000;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

/** Alberta wall clock (UTC-6 all year). */
export function albertaNow(now: Date): { day: string; hour: number; weekday: number } {
  const t = new Date(now.getTime() - 6 * 3_600_000);
  return { day: t.toISOString().slice(0, 10), hour: t.getUTCHours(), weekday: t.getUTCDay() };
}

export function digestEmail(name: string, items: NextAction[], base: string): { subject: string; html: string; text: string } {
  const n = items.length;
  const subject = `${n} deal${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} a nudge today`;
  const rows = items.map((x) => `<li><a href="${base}/applications/${encodeURIComponent(x.applicationId)}"><strong>${esc(x.businessName || "Unnamed file")}</strong></a>`
    + `${x.stage ? ` (${esc(x.stage)})` : ""}<br>${esc(x.action)} - ${esc(x.reason)}</li>`).join("");
  const html = `<p>Good morning ${esc(name || "")},</p><p>These files have stalled. Most urgent first:</p><ol>${rows}</ol><p><a href="${base}/portal">Open the portal</a></p>`;
  const text = `Good morning ${name},\n\nThese files have stalled:\n\n` + items.map((x, i) => `${i + 1}. ${x.businessName || "Unnamed file"}${x.stage ? ` (${x.stage})` : ""}: ${x.action} - ${x.reason}`).join("\n");
  return { subject, html, text };
}

type Deps = {
  build: () => Promise<NextAction[]>;
  email: (to: string, subject: string, html: string, text: string) => Promise<unknown>;
  push: (userId: string, title: string, body: string) => Promise<unknown>;
};

export async function runStalledDigest(pool: Pick<Pool, "query">, now = new Date(), deps?: Partial<Deps>): Promise<number> {
  const { day, hour, weekday } = albertaNow(now);
  if (weekday === 0 || weekday === 6 || hour < 8 || hour >= 17) return 0;
  const items = await (deps?.build ?? (() => buildNextActions("BF", 500, { cap: 500 })))();
  if (!items.length) return 0;
  const admins = (await pool.query(`SELECT id::text AS id FROM users WHERE active = true AND role = 'Admin' AND (silo IS NULL OR silo = 'BF')`)).rows.map((r: any) => r.id);
  const byOwner = new Map<string, NextAction[]>();
  for (const x of items) {
    for (const who of x.ownerUserId ? [x.ownerUserId] : admins) byOwner.set(who, [...(byOwner.get(who) ?? []), x]);
  }
  const base = String(process.env.PORTAL_URL ?? "https://staff.boreal.financial").replace(/\/$/, "");
  const email = deps?.email ?? (async (to: string, subject: string, html: string, text: string) => {
    const { sendTransactional } = await import("../services/sendgridService.js");
    void text; return sendTransactional({ to, subject, html });
  });
  const push = deps?.push ?? (async (userId: string, title: string, body: string) => {
    const { sendStaffAlert } = await import("../services/notifications/staffAlerts.js");
    return sendStaffAlert({ userId, title, body, category: "TASK", type: "task_due", data: { url: "/portal" } as any }, { query: pool.query.bind(pool) as any });
  });
  let sent = 0;
  for (const [userId, list] of byOwner) {
    const claim = await pool.query(
      `INSERT INTO stalled_deals_digest_log (digest_date, user_id, items) VALUES ($1::date, $2::uuid, $3) ON CONFLICT DO NOTHING RETURNING user_id`,
      [day, userId, list.length]);
    if (!claim.rows.length) continue;
    const u = (await pool.query(`SELECT email, first_name FROM users WHERE id = $1::uuid AND active = true`, [userId])).rows[0];
    if (!u) continue;
    const top = list.slice(0, 15);
    const m = digestEmail(String(u.first_name ?? ""), top, base);
    if (u.email) await email(String(u.email), m.subject, m.html, m.text).catch((e: unknown) => console.warn("[stalled-digest] email", e instanceof Error ? e.message : e));
    await push(userId, m.subject, top.slice(0, 3).map((x) => x.businessName || "Unnamed file").join(", ") + (top.length > 3 ? ` and ${top.length - 3} more` : ""))
      .catch((e: unknown) => console.warn("[stalled-digest] push", e instanceof Error ? e.message : e));
    sent += 1;
  }
  return sent;
}

export function startStalledDealsDigest(pool: Pool): { stop: () => void } {
  const tick = claimedTick("stalled_deals_digest", async () => {
    try { await runStalledDigest(pool); } catch (e) { console.error("[stalled-digest]", e instanceof Error ? e.message : e); }
  });
  const timer = setInterval(() => { void tick(); }, TICK_MS);
  return { stop: () => clearInterval(timer) };
}
