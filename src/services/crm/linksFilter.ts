// BF_SERVER_LINKS_FILTER_v1 (Todd 2026-12-01, HubSpot parity) - "records without associations": find contacts with no
// company, companies with no people, and either with no deals or no activity at all, to clean up imported lists.
//   contacts:  ?links=no_company | no_deals | no_activity
//   companies: ?links=no_people  | no_deals | no_activity
export type LinksFilter = "no_company" | "no_people" | "no_deals" | "no_activity";

export const CONTACT_LINK_FILTERS: ReadonlySet<string> = new Set(["no_company", "no_deals", "no_activity"]);
export const COMPANY_LINK_FILTERS: ReadonlySet<string> = new Set(["no_people", "no_deals", "no_activity"]);

const ACTIVITY_TABLES = ["crm_notes", "crm_call_log", "crm_email_log", "crm_meetings"];

/** A WHERE condition for the filter, or null for no / unknown filter. `a` is the list's table alias. */
export function linksFilterSql(entity: "contact" | "company", raw: unknown, a: string): string | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (entity === "contact") {
    if (!CONTACT_LINK_FILTERS.has(v)) return null;
    if (v === "no_company") return `${a}.company_id IS NULL`;
    if (v === "no_deals") {
      return `NOT EXISTS (SELECT 1 FROM applications ap WHERE ap.contact_id = ${a}.id)
              AND NOT EXISTS (SELECT 1 FROM application_contacts ac WHERE ac.contact_id = ${a}.id)`;
    }
    return ACTIVITY_TABLES.map((t) => `NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.contact_id = ${a}.id)`).join(" AND ");
  }
  if (!COMPANY_LINK_FILTERS.has(v)) return null;
  if (v === "no_people") return `NOT EXISTS (SELECT 1 FROM contacts p WHERE p.company_id = ${a}.id AND p.merged_into_id IS NULL)`;
  if (v === "no_deals") return `NOT EXISTS (SELECT 1 FROM applications ap WHERE ap.company_id = ${a}.id)`;
  return [
    ...ACTIVITY_TABLES.map((t) => `NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.company_id = ${a}.id)`),
    `NOT EXISTS (SELECT 1 FROM contacts p JOIN crm_email_log e ON e.contact_id = p.id WHERE p.company_id = ${a}.id)`,
  ].join(" AND ");
}
