// BF_SERVER_MOVE_GLOBAL_UNSUBS_TO_BRM_v1 (Todd 2026-11-30: yes) - 305 contacts showed "Unsubscribed from all Boreal email".
// They were on SendGrid's account-wide unsubscribe list because Boreal Risk Management emails had no unsubscribe group of
// their own before Nov 25, so one click stopped every brand. Once: for every account-wide unsubscribe we hold, put the
// address on Boreal Risk Management's group (still unsubscribed from BRM), take it off the account-wide list, mark our copy
// BRM-only and give the Boreal Financial / Keystone contacts their marketing back. Bounces and spam reports are not touched.
import type { Pool } from "pg";

const JOB = "move_global_unsubs_to_brm_v1";
const UNSUB = ["unsubscribe", "group_unsubscribe", "sendgrid_unsubscribe"];
export const BRM_GROUP_NAME = "Boreal Risk Management";
type Q = Pick<Pool, "query">;
type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
export type MoveDeps = { fetch: FetchLike; apiKey: string | undefined };

async function brmGroup(deps: MoveDeps, headers: Record<string, string>): Promise<number | null> {
  const fromEnv = Number(process.env.BI_SENDGRID_UNSUBSCRIBE_GROUP_ID);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  const r = await deps.fetch("https://api.sendgrid.com/v3/asm/groups", { headers });
  const groups = r.ok ? await r.json().catch(() => []) : [];
  const g = (Array.isArray(groups) ? groups : []).find((x: any) => String(x?.name ?? "").trim().toLowerCase() === BRM_GROUP_NAME.toLowerCase());
  return Number(g?.id) || null;
}

export async function moveGlobalUnsubscribesToBrm(db: Q, deps: MoveDeps): Promise<{ checked: number; moved: number; marked: number; released: number; skipped?: string }> {
  const claim = await db.query(`INSERT INTO bf_one_time_jobs (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name`, [JOB]);
  if (!claim.rowCount) return { checked: 0, moved: 0, marked: 0, released: 0, skipped: "already_done" };
  const headers = { Authorization: `Bearer ${deps.apiKey ?? ""}`, "Content-Type": "application/json" };
  const group = deps.apiKey ? await brmGroup(deps, headers).catch(() => null) : null;
  if (!group) {
    await db.query(`DELETE FROM bf_one_time_jobs WHERE name = $1`, [JOB]); // try again on the next start
    return { checked: 0, moved: 0, marked: 0, released: 0, skipped: "no_brm_group" };
  }
  const rows = await db.query(`SELECT email FROM email_suppressions WHERE brands IS NULL AND reason = ANY($1::text[]) AND email <> ''`, [UNSUB]);
  const emails = (rows.rows as Array<{ email: string }>).map((r) => r.email);
  const done: string[] = [];
  let moved = 0;
  for (const email of emails) {
    try {
      const g = await deps.fetch(`https://api.sendgrid.com/v3/asm/suppressions/global/${encodeURIComponent(email)}`, { headers });
      const body = g.ok ? await g.json().catch(() => ({})) : {};
      if (body?.recipient_email) {
        const add = await deps.fetch(`https://api.sendgrid.com/v3/asm/groups/${group}/suppressions`, { method: "POST", headers, body: JSON.stringify({ recipient_emails: [email] }) });
        if (!add.ok) { console.warn("[move-global-unsubs] group add failed", { status: add.status }); continue; }
        const del = await deps.fetch(`https://api.sendgrid.com/v3/asm/suppressions/global/${encodeURIComponent(email)}`, { method: "DELETE", headers });
        if (!del.ok && del.status !== 404) { console.warn("[move-global-unsubs] account-wide delete failed", { status: del.status }); continue; }
        moved += 1;
      }
      done.push(email);
    } catch (err) {
      console.warn("[move-global-unsubs] failed for one address", { message: (err as Error)?.message });
    }
  }
  const marked = done.length
    ? await db.query(`UPDATE email_suppressions SET brands = ARRAY['BI']::text[] WHERE email = ANY($1::text[]) AND brands IS NULL AND reason = ANY($2::text[])`, [done, UNSUB])
    : { rowCount: 0 };
  const released = done.length
    ? await db.query(
      `UPDATE contacts c SET marketing_opt_out = false, marketing_contact = true, updated_at = now()
        WHERE c.marketing_opt_out = true AND coalesce(c.silo, 'BF') <> 'BI'
          AND (lower(btrim(coalesce(c.email, ''))) = ANY($1::text[]) OR lower(btrim(coalesce(c.secondary_email, ''))) = ANY($1::text[]))
          AND NOT EXISTS (SELECT 1 FROM email_suppressions s
                           WHERE s.email IN (lower(btrim(coalesce(c.email, ''))), lower(btrim(coalesce(c.secondary_email, '')))) AND s.email <> ''
                             AND s.reason = ANY($2::text[]) AND (s.brands IS NULL OR coalesce(c.silo, 'BF') = ANY (s.brands)))`,
      [done, UNSUB])
    : { rowCount: 0 };
  const result = { checked: emails.length, moved, marked: marked.rowCount ?? 0, released: released.rowCount ?? 0 };
  await db.query(`UPDATE bf_one_time_jobs SET done_at = now(), result = $2::jsonb WHERE name = $1`, [JOB, JSON.stringify(result)]);
  console.log("[move-global-unsubs] done", result);
  return result;
}

export function startMoveGlobalUnsubscribes(pool: Q): { stop: () => void } {
  const t = setTimeout(() => {
    void moveGlobalUnsubscribesToBrm(pool, { fetch: fetch as unknown as FetchLike, apiKey: process.env.SENDGRID_API_KEY })
      .catch((err) => console.warn("[move-global-unsubs] crashed", { message: (err as Error)?.message }));
  }, 2 * 60_000);
  t.unref?.();
  return { stop: () => clearTimeout(t) };
}
