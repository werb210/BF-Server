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


/** LINKEDIN_SEARCH_SHORT_COMPANY_v1 - LinkedIn matches every search word, so a full legal name
 *  ("Kentucky Farmers Bank Corporation") finds nobody when the profile says "Kentucky Farmers Bank".
 *  The search uses the first two words of the company with legal endings dropped. */
export function searchCompanyWords(company: string | null): string | null {
  if (!company) return null;
  const words = company.replace(/[(),.]/g, " ").split(/\s+/).filter(Boolean);
  const drop = /^(inc|incorporated|corp|corporation|co|company|llc|llp|lp|ltd|limited|plc|na|n\.a|bancorp|bancshares|holdings?|group|the|of|and|&)$/i;
  while (words.length && drop.test(words[words.length - 1]!)) words.pop();
  while (words.length && /^the$/i.test(words[0]!)) words.shift();
  const out = words.slice(0, 2).join(" ");
  return out || null;
}

export function openUrlFor(c: { linkedin_url?: string | null; name?: string | null; first_name?: string | null; last_name?: string | null; company_name?: string | null; email?: string | null }): string {
  const saved = normalizeLinkedInUrl(c.linkedin_url);
  if (saved) return saved;
  const name = String(c.name ?? "").trim() || [c.first_name, c.last_name].filter(Boolean).join(" ").trim();
  const keywords = [name, searchCompanyWords(searchableCompany(c.company_name, c.email))].filter(Boolean).join(" ");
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
export async function dailyQueue(db: Db, opts: { silo: string; userId: string | null; limit?: number; noEmail?: boolean }) {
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
        AND coalesce(nullif(btrim(c.name), ''), nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), '')) IS NOT NULL
        AND ($2::boolean = false OR coalesce(btrim(c.email), '') = '') -- BF_SERVER_LINKEDIN_COMPANY_AUDIENCE_v1: "no email only"`,
    [opts.silo, opts.noEmail === true],
  )).rows[0]?.n ?? 0;
  if (take === 0) return { items: [], invitedToday: Number(today), invitedThisWeek: week, weeklyLimit: WEEKLY_INVITE_LIMIT, daily, remaining: Number(remaining), noEmail: opts.noEmail === true };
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
        AND ($3::boolean = false OR coalesce(btrim(c.email), '') = '') -- BF_SERVER_LINKEDIN_COMPANY_AUDIENCE_v1: "no email only"
      ORDER BY rank, (c.linkedin_url IS NULL), c.updated_at DESC NULLS LAST
      LIMIT $2`,
    [opts.silo, take, opts.noEmail === true],
  );
  const wording = await connectWording(db, opts.silo);
  const me = await myName(db, opts.userId);
  const items = rows.map((r) => ({
    note: fillWording(wording.note, { first_name: r.first_name, name: r.name, company: searchableCompany(r.company_name, r.email), my_name: me }).slice(0, NOTE_MAX),
    id: r.id, name: r.name, company_name: r.company_name ?? null, job_title: r.job_title ?? null, email: r.email ?? null,
    linkedin_url: normalizeLinkedInUrl(r.linkedin_url), open_url: openUrlFor(r), reason: REASONS[Number(r.rank)] ?? "Contact",
  }));
  return { items, invitedToday: Number(today), invitedThisWeek: week, weeklyLimit: WEEKLY_INVITE_LIMIT, daily, remaining: Number(remaining), noEmail: opts.noEmail === true };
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

// ---- BF_SERVER_LINKEDIN_MORE_v1 (1) - the connection note and the first message after they accept --------------
// LinkedIn caps a connection note at 200 characters on a free account. {first_name}, {company} and {my_name} are filled in.
export const NOTE_MAX = 200; // LINKEDIN_COPY_NOTE_v1 - a free LinkedIn account allows 200 characters (Premium 300).
export const DEFAULT_WORDING: Record<string, { note: string; message: string }> = {
  BF: {
    note: "Hi {first_name}, I'm with Boreal Financial. We help Canadian and US businesses find equipment, working capital and growth financing. I'd be glad to connect.",
    message: "Thanks for connecting, {first_name}. If {company} ever needs financing for equipment, working capital or growth, I can usually find options quickly across our lender network. Happy to talk whenever it's useful.\n\n{my_name}",
  },
  BI: {
    note: "Hi {first_name}, I'm with Boreal Risk Management. We work with lenders and brokers on personal guarantee insurance for their business borrowers. I'd be glad to connect.",
    message: "Thanks for connecting, {first_name}. Personal guarantee insurance helps hesitant business owners say yes, so lenders and brokers close more deals. Happy to show how it works if that's useful.\n\n{my_name}",
  },
};
DEFAULT_WORDING.SLF = DEFAULT_WORDING.BF!;

export async function connectWording(db: Db, silo: string): Promise<{ note: string; message: string; custom: boolean }> {
  const def = DEFAULT_WORDING[silo] ?? DEFAULT_WORDING.BF!;
  const { rows } = await db.query(`SELECT note, message FROM linkedin_connect_settings WHERE silo = $1`, [silo]);
  const r = rows[0];
  return { note: r?.note || def.note, message: r?.message || def.message, custom: Boolean(r?.note || r?.message) };
}

export async function saveConnectWording(db: Db, silo: string, w: { note?: unknown; message?: unknown }, userId: string | null) {
  const note = typeof w.note === "string" ? w.note.trim() : null;
  const message = typeof w.message === "string" ? w.message.trim() : null;
  if (note && note.length > NOTE_MAX) throw Object.assign(new Error(`LinkedIn allows ${NOTE_MAX} characters in a connection note (this one has ${note.length}).`), { status: 400 });
  if (message && message.length > 3000) throw Object.assign(new Error("The message is too long."), { status: 400 });
  await db.query(
    `INSERT INTO linkedin_connect_settings (silo, note, message, updated_by, updated_at) VALUES ($1, $2, $3, $4::uuid, now())
     ON CONFLICT (silo) DO UPDATE SET note = EXCLUDED.note, message = EXCLUDED.message, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [silo, note || null, message || null, userId],
  );
  return connectWording(db, silo);
}

export function fillWording(text: string, v: { first_name?: string | null; name?: string | null; company?: string | null; my_name?: string | null }): string {
  const first = String(v.first_name ?? "").trim() || String(v.name ?? "").trim().split(/\s+/)[0] || "there";
  const company = String(v.company ?? "").trim() || "your business";
  return text.replace(/\{first_name\}/g, first).replace(/\{company\}/g, company).replace(/\{my_name\}/g, String(v.my_name ?? "").trim()).trim();
}

async function myName(db: Db, userId: string | null): Promise<string> {
  if (!userId) return "";
  const { rows } = await db.query(`SELECT btrim(concat_ws(' ', first_name, last_name)) AS n FROM users WHERE id = $1::uuid`, [userId]);
  return String(rows[0]?.n ?? "");
}

/** The note for one contact, filled in, cut to LinkedIn's limit. */
export async function noteFor(db: Db, contactId: string, userId: string | null): Promise<{ note: string; open_url: string } | null> {
  const { rows } = await db.query(
    `SELECT id, silo, name, first_name, last_name, company_name, email, linkedin_url FROM contacts WHERE id = $1::uuid`, [contactId]);
  const c = rows[0];
  if (!c) return null;
  const w = await connectWording(db, String(c.silo ?? "BF"));
  const note = fillWording(w.note, { first_name: c.first_name, name: c.name, company: searchableCompany(c.company_name, c.email), my_name: await myName(db, userId) }).slice(0, NOTE_MAX);
  return { note, open_url: openUrlFor(c) };
}

/** When a contact is marked Connected: a task to send the first message, with the message written and the person's
 *  LinkedIn link to open. One open task per contact. */
export async function messageTaskFor(db: Db, contactId: string, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const { rows } = await db.query(
    `SELECT id, silo, name, first_name, last_name, company_name, email, linkedin_url, owner_id FROM contacts WHERE id = $1::uuid`, [contactId]);
  const c = rows[0];
  if (!c) return null;
  const silo = ["BF", "BI", "SLF"].includes(String(c.silo)) ? String(c.silo) : "BF";
  const open = await db.query(
    `SELECT id FROM tasks WHERE contact_id = $1::uuid AND deleted_at IS NULL AND status <> 'COMPLETED' AND title LIKE 'Send LinkedIn message%' LIMIT 1`, [contactId]);
  if (open.rows.length) return String(open.rows[0].id);
  const w = await connectWording(db, silo);
  const message = fillWording(w.message, { first_name: c.first_name, name: c.name, company: searchableCompany(c.company_name, c.email), my_name: await myName(db, userId) });
  const who = String(c.name ?? "").trim() || [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || "this contact";
  const ins = await db.query(
    `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, contact_id, source, action_url, created_by)
     VALUES ($1, $2, $3, 'TODO', 'MEDIUM', now(), $4::uuid, $5::uuid, 'WORKFLOW', $6, $4::uuid) RETURNING id::text AS id`,
    [silo, `Send LinkedIn message: ${who}`.slice(0, 200), message.slice(0, 4000), userId, contactId, openUrlFor(c)],
  );
  return ins.rows[0]?.id ? String(ins.rows[0].id) : null;
}
