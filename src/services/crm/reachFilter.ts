// BF_SERVER_CRM_REACH_FILTER_v1 - the contact list's "Reach" filter: who can be emailed, phoned, or neither.
export const REACH_VALUES = ["email", "no_email", "phone_only", "no_phone", "missing_either", "neither"] as const;
export type Reach = (typeof REACH_VALUES)[number];

/** A WHERE clause for ?reach=..., or null for no filter. Columns are trusted identifiers, never user input. */
export function reachFilterSql(raw: string, emailCol: string, phoneCol: string): string | null {
  const reach = raw.trim().toLowerCase() as Reach;
  const hasEmail = `(${emailCol} IS NOT NULL AND position('@' in ${emailCol}) > 1)`;
  const hasPhone = `(nullif(regexp_replace(coalesce(${phoneCol}, ''), '[^0-9]', '', 'g'), '') IS NOT NULL)`;
  switch (reach) {
    case "email": return hasEmail;
    case "no_email": return `NOT ${hasEmail}`;
    case "phone_only": return `(NOT ${hasEmail} AND ${hasPhone})`;
    case "no_phone": return `NOT ${hasPhone}`;
    case "missing_either": return `(NOT ${hasEmail} OR NOT ${hasPhone})`;
    case "neither": return `(NOT ${hasEmail} AND NOT ${hasPhone})`;
    default: return null;
  }
}
