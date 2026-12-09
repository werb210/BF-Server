// BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1 - the daily list of CRM contacts to invite to connect on LinkedIn.
// LinkedIn has no API for connection invites, and tools that click "Connect" for you break LinkedIn's rules and get
// accounts restricted. So the portal opens each person's profile (or a LinkedIn search for them) and the staff member
// clicks Connect; this records who was invited so the list moves on. LinkedIn allows about 100 invites a week.
type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const WEEKLY_INVITE_LIMIT = 100;
export const DEFAULT_DAILY = 15;
export const STATUSES = ["invited", "connected", "skipped"] as const;
export type LinkedInStatus = (typeof STATUSES)[number];

/** A LinkedIn profile link in one standard form, or null when it is not a linkedin.com/in/ link. */
export function normalizeLinkedInUrl(raw: unknown): string | null {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/in\/([^/?#]+)/i);
  if (!m) return null;
  return `https://www.linkedin.com/in/${decodeURIComponent(m[1]).replace(/[^\p{L}\p{N}_-]/gu, "")}/`;
}

/** Where the Connect button goes: the saved profile, else a LinkedIn people search for the name and company. */
/** BF_SERVER_LINKEDIN_SEARCH_NAME_v1 - a company name made from an email domain ("Drladvisory" from drladvisory.com)
 *  matches nobody on LinkedIn and turns the search up empty, so it is left out; real names ("DRL Advisory") stay. */
export function searchableCompany(company: string | null | undefined, email?: string | null): string | null {
  const co = String(company ?? "").trim();
  if (!co) return null;
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const domain = String(email ?? "").split("@")[1]?.split(".")[0] ?? "";
  if (domain && squash(co) === squash(domain) && !/\s/.test(co)) return null;
  if (/^[a-z0-9-]+\.[a-z.]{2,}$/i.test(co)) return null; // a bare domain
  return co;
}

export function openUrlFor(c: { linkedin_url?: string | null; name?: string | null; first_name?: string | null; last_name?: string | null; company_name?: string | null; email?: string | null }): string {
  const saved = normalizeLinkedInUrl(c.linkedin_url);
  if (saved) return saved;
  const name = String(c.name ?? "").trim() || [c.first_name, c.last_name].filter(Boolean).join(" ").trim();
  const keywords = [name, searchableCompany(c.company_name, c.email)].filter(Boolean).join(" ");
  return `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keywords)}`;
}

const REASONS = ["Open deal", "Lender or partner", "Customer", "Contact"];

/** Invites recorded in the last 7 days (any staff member) - LinkedIn's cap is per member, this is a guide. */
export async function invitesThisWeek(db: Db, userId: string | null): Promise<number> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM contacts
      WHERE linkedin_status = 'invited' AND linkedin_status_at > now() - interval '7 days'
        AND ($1::uuid IS NULL OR linkedin_status_by = $1::uuid)`,
    [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Today's list: contacts not yet invited, skipped or connected, best first. */
export async function dailyQueue(db: Db, opts: { silo: string; userId: string | null; limit?: number }) {
  const daily = Math.max(1, Math.min(25, Math.floor(Number(opts.limit) || DEFAULT_DAILY)));
  const week = await invitesThisWeek(db, opts.userId);
  const left = Math.max(0, WEEKLY_INVITE_LIMIT - week);
  const today = (await db.query(
    `SELECT count(*)::int AS n FROM contacts
      WHERE linkedin_status = 'invited' AND linkedin_status_at >= date_trunc('day', now())
        AND ($1::uuid IS NULL OR linkedin_status_by = $1::uuid)`,
    [opts.userId],
  )).rows[0]?.n ?? 0;
  const take = Math.max(0, Math.min(daily - Number(today), left));
  const remaining = (await db.query(
    `SELECT count(*)::int AS n FROM contacts c
      WHERE c.silo = $1 AND c.merged_into_id IS NULL AND c.linkedin_status IS NULL
        AND coalesce(nullif(btrim(c.name), ''), nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), '')) IS NOT NULL`,
    [opts.silo],
  )).rows[0]?.n ?? 0;
  if (take === 0) return { items: [], invitedToday: Number(today), invitedThisWeek: week, weeklyLimit: WEEKLY_INVITE_LIMIT, daily, remaining: Number(remaining) };
  const { rows } = await db.query(
    `SELECT c.id, coalesce(nullif(btrim(c.name), ''), btrim(concat_ws(' ', c.first_name, c.last_name))) AS name,
            c.first_name, c.last_name, c.company_name, c.job_title, c.email, c.linkedin_url,
            CASE
              WHEN EXISTS (SELECT 1 FROM applications a WHERE a.contact_id = c.id AND coalesce(a.status, '') <> 'DECLINED') THEN 0
              WHEN c.role = 'partner' OR c.tags && ARRAY['lender', 'partner', 'referrer', 'broker']::text[] THEN 1
              WHEN c.lifecycle_stage IN ('customer', 'opportunity') THEN 2
              ELSE 3
            END AS rank
       FROM contacts c
      WHERE c.silo = $1 AND c.merged_into_id IS NULL AND c.linkedin_status IS NULL
        AND coalesce(nullif(btrim(c.name), ''), nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), '')) IS NOT NULL
      ORDER BY rank, (c.linkedin_url IS NULL), c.updated_at DESC NULLS LAST
      LIMIT $2`,
    [opts.silo, take],
  );
  const items = rows.map((r) => ({
    id: r.id, name: r.name, company_name: r.company_name ?? null, job_title: r.job_title ?? null, email: r.email ?? null,
    linkedin_url: normalizeLinkedInUrl(r.linkedin_url), open_url: openUrlFor(r), reason: REASONS[Number(r.rank)] ?? "Contact",
  }));
  return { items, invitedToday: Number(today), invitedThisWeek: week, weeklyLimit: WEEKLY_INVITE_LIMIT, daily, remaining: Number(remaining) };
}

/** Record where a contact stands. status null puts the contact back on the list. */
export async function setLinkedInStatus(db: Db, id: string, status: LinkedInStatus | null, userId: string | null, linkedinUrl?: string | null) {
  const { rows } = await db.query(
    `UPDATE contacts
        SET linkedin_status = $2, linkedin_status_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
            linkedin_status_by = CASE WHEN $2::text IS NULL THEN NULL ELSE $3::uuid END,
            linkedin_url = coalesce($4, linkedin_url), updated_at = now()
      WHERE id = $1
      RETURNING id, linkedin_status, linkedin_status_at, linkedin_url`,
    [id, status, userId, linkedinUrl ?? null],
  );
  return rows[0] ?? null;
}
