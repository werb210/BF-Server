// BF_SERVER_v925_COMPANY_FROM_EMAIL - a contact with a work email but no company gets one: the company whose
// domain/website matches the email domain, else a new company named from the contact's own company name or from
// the domain (kathrina@signnow.com -> "Signnow", domain signnow.com). The contact is linked, so the Company column and
// the contact card show it. Free mail (gmail, outlook, shaw.ca, ...) and disposable domains are never used.
// Runs every 10 minutes for contacts created any way (forms, imports, inbox, Maya), and once at start-up.
import type { Pool } from "pg";
import { FREE_EMAIL_DOMAINS } from "../modules/crmUnify/webSource.js";
import { DISPOSABLE_DOMAINS } from "../fraud/checks/disposableDomains.js";
import { claimedTick } from "../workers/claim.js";

type Q = Pick<Pool, "query">;

const SKIP = [...new Set([...FREE_EMAIL_DOMAINS, ...DISPOSABLE_DOMAINS].map((d) => d.toLowerCase()))];
const STOP = new Set(["example.com", "example.org", "test.com", "localhost"]);

import { prettyCompany, nameFromAddress, isGuessedName } from "../lib/guessNames.js";

export function emailDomain(email: unknown): string | null {
  const m = /@([a-z0-9.-]+\.[a-z]{2,})\s*$/i.exec(String(email ?? "").trim());
  if (!m) return null;
  const d = m[1]!.toLowerCase().replace(/^(mail|email|www)\./, "");
  return SKIP.includes(d) || STOP.has(d) ? null : d;
}

/** "signnow.com" -> "Signnow"; "allen-capital.co.uk" -> "Allen Capital"; "armadafinancial.com" -> "Armada Financial". */
export function companyNameFromDomain(domain: string): string {
  const parts = domain.toLowerCase().split(".");
  // drop the TLD, and a second-level like co / com / org / gc in co.uk, com.au, gc.ca
  let core = parts.length > 2 && /^(co|com|org|net|gov|gc|ac)$/.test(parts[parts.length - 2]!) ? parts[parts.length - 3]! : parts[parts.length - 2] ?? parts[0]!;
  return prettyCompany(core);
}

const HOST_SQL = (col: string) => `lower(regexp_replace(regexp_replace(coalesce(${col}, ''), '^https?://(www\\.)?', ''), '[/:?#].*$', ''))`;

// BF_SERVER_COMPANY_NAME_MATCH_v2 (2026-11-24) - "Merchant Growth" and "Merchant Growth Ltd." are one company: names
// match with case, punctuation, spaces and legal suffixes (Ltd, Inc, Corp, LLC...) ignored.
export const NORM_NAME_SQL = (expr: string) =>
  `regexp_replace(regexp_replace(regexp_replace(lower(coalesce(${expr}, '')), '[^a-z0-9 ]+', ' ', 'g'), '\\m(inc|incorporated|ltd|limited|llc|llp|lp|corp|corporation|co|company|ltee|plc|ulc|the)\\M', ' ', 'g'), '\\s+', '', 'g')`;
export function normCompanyName(name: unknown): string {
  return String(name ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\b(inc|incorporated|ltd|limited|llc|llp|lp|corp|corporation|co|company|ltee|plc|ulc|the)\b/g, " ").replace(/\s+/g, "");
}

export async function linkCompaniesFromEmail(db: Q, limit = 500): Promise<{ linked: number; created: number }> {
  const r = await db.query(
    `SELECT c.id::text AS id, c.silo, c.email, nullif(btrim(c.company_name), '') AS company_name
       FROM contacts c
      WHERE c.company_id IS NULL AND c.email LIKE '%_@_%.__%'
        AND c.merged_into_id IS NULL AND coalesce(c.status, 'active') <> 'archived'
        AND lower(split_part(c.email, '@', 2)) <> ALL($1::text[])
      ORDER BY c.created_at DESC
      LIMIT $2`,
    [SKIP, limit],
  );
  let linked = 0; let created = 0;
  for (const c of r.rows as Array<{ id: string; silo: string; email: string; company_name: string | null }>) {
    const domain = emailDomain(c.email);
    if (!domain) continue;
    const found = await db.query(
      `SELECT id::text AS id, coalesce(name, legal_name) AS name FROM companies
        WHERE silo = $1 AND (lower(coalesce(domain, '')) = $2 OR ${HOST_SQL("website")} = $2
              OR ($3::text IS NOT NULL AND $3::text <> '' AND (${NORM_NAME_SQL("name")} = $3::text OR ${NORM_NAME_SQL("legal_name")} = $3::text)))
        ORDER BY (lower(coalesce(domain, '')) = $2 OR ${HOST_SQL("website")} = $2) DESC, created_at ASC
        LIMIT 1`,
      [c.silo, domain, c.company_name ? normCompanyName(c.company_name) : null],
    );
    let company = found.rows[0] as { id: string; name: string } | undefined;
    if (!company) {
      const name = c.company_name ?? companyNameFromDomain(domain);
      const ins = await db.query(
        `INSERT INTO companies (id, name, domain, website, silo, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, now(), now()) RETURNING id::text AS id, name`,
        [name, domain, `https://${domain}`, c.silo],
      );
      company = ins.rows[0];
      created += 1;
    }
    if (!company) continue;
    const up = await db.query(
      `UPDATE contacts SET company_id = $2::uuid, company_name = coalesce(nullif(btrim(company_name), ''), $3), updated_at = now()
        WHERE id = $1::uuid AND company_id IS NULL`,
      [c.id, company.id, company.name],
    );
    linked += up.rowCount ?? 0;
  }
  return { linked, created };
}

/** BF_SERVER_GUESS_NAMES_v1 - re-name companies and contacts that were named from an email address the old way
 *  ("Armadafinancial", "Ddoyle") with the better guess ("Armada Financial", "D Doyle"). Names typed by staff are left. */
export async function fixGuessedNames(db: Q, limit = 500): Promise<{ companies: number; contacts: number }> {
  let companies = 0, contacts = 0;
  const co = await db.query(
    `SELECT id::text AS id, name, domain FROM companies WHERE domain IS NOT NULL AND name ~ '^[A-Z][a-z]+$' LIMIT $1`, [limit]);
  for (const r of co.rows as Array<{ id: string; name: string; domain: string }>) {
    const core = r.domain.toLowerCase().split(".").find((x) => !/^(www|mail|email)$/.test(x)) ?? "";
    const old = core ? core.charAt(0).toUpperCase() + core.slice(1) : "";
    const next = companyNameFromDomain(r.domain);
    if (r.name !== old || next === old) continue;
    const u = await db.query(`UPDATE companies SET name = $2, updated_at = now() WHERE id = $1::uuid AND name = $3`, [r.id, next, old]);
    if (u.rowCount) {
      companies += 1;
      await db.query(`UPDATE contacts SET company_name = $2, updated_at = now() WHERE company_id = $1::uuid AND company_name = $3`, [r.id, next, old]);
    }
  }
  const ct = await db.query(
    `SELECT id::text AS id, name, email FROM contacts
      WHERE merged_into_id IS NULL AND email LIKE '%@%' AND coalesce(name, '') !~ ' ' LIMIT $1`, [limit * 2]);
  for (const r of ct.rows as Array<{ id: string; name: string | null; email: string }>) {
    if (!isGuessedName(r.name, r.email)) continue;
    const next = nameFromAddress(r.email);
    if (!next || next === r.name || next.includes("@")) continue;
    const [first, ...rest] = next.split(/\s+/);
    const u = await db.query(`UPDATE contacts SET name = $2, first_name = $3, last_name = $4, updated_at = now() WHERE id = $1::uuid AND name IS NOT DISTINCT FROM $5`,
      [r.id, next, first, rest.join(" "), r.name]);
    contacts += u.rowCount ?? 0;
  }
  return { companies, contacts };
}

export function startCompanyFromEmailWorker(pool: Pool): { stop: () => void } {
  const tick = claimedTick("company_from_email", async () => {
    try {
      const out = await linkCompaniesFromEmail(pool);
      if (out.linked || out.created) console.log(JSON.stringify({ event: "company_from_email", ...out }));
      const fixed = await fixGuessedNames(pool);
      if (fixed.companies || fixed.contacts) console.log(JSON.stringify({ event: "guessed_names_fixed", ...fixed }));
    } catch (e) {
      console.error("[company-from-email] tick failed", e instanceof Error ? e.message : e);
    }
  });
  const timer = setInterval(() => { void tick(); }, 10 * 60 * 1000);
  void tick();
  return { stop: () => clearInterval(timer) };
}
