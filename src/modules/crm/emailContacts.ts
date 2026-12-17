// BF_SERVER_EMAIL_CONTACTS_v1 (Todd 2026-12-01, HubSpot parity)
//   - New contacts from logged email: mail a staff member sends from Outlook or a phone (Sent Items) to someone who
//     is not in the CRM creates that contact in the staff member's silo, then the email is logged to it. The portal's
//     own send path already did this. A setting picks Off / Work addresses only (default: gmail, outlook, shaw... are
//     skipped, so personal mail stays out) / Everyone. The never-log list always wins.
//   - Details from email signatures: when a contact emails staff, the title, company, office phone and mobile under
//     their name fill the BLANK fields on their contact. Nothing staff typed is overwritten; each fill shows in the
//     contact's History as "Email".
// Settings live in boreal_settings under "crm_email_contacts".
import type { Pool } from "pg";
import { readSetting, writeSetting, type Q } from "../../settingsPack/common.js";
import { FREE_EMAIL_DOMAINS } from "../crmUnify/webSource.js";
import { crmActorSource } from "../../lib/crmActor.js";
import { parseSignature, type Signature } from "./emailSignature.js";
import { nameFromAddress, isGuessedName, looksLikePersonName } from "../../lib/guessNames.js";

export type CreateFromSent = "off" | "work" | "all";
export type EmailContactSettings = { create_from_sent: CreateFromSent; enrich_from_signatures: boolean };
export const EMAIL_CONTACT_SETTINGS_KEY = "crm_email_contacts";
export const DEFAULT_EMAIL_CONTACT_SETTINGS: EmailContactSettings = { create_from_sent: "work", enrich_from_signatures: true };

export function normalizeEmailContactSettings(raw: unknown): EmailContactSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const c = v.create_from_sent;
  return {
    create_from_sent: c === "off" || c === "all" || c === "work" ? c : DEFAULT_EMAIL_CONTACT_SETTINGS.create_from_sent,
    enrich_from_signatures: typeof v.enrich_from_signatures === "boolean" ? v.enrich_from_signatures : DEFAULT_EMAIL_CONTACT_SETTINGS.enrich_from_signatures,
  };
}

export async function getEmailContactSettings(db: Q): Promise<EmailContactSettings> {
  try {
    return await readSetting(db, EMAIL_CONTACT_SETTINGS_KEY, normalizeEmailContactSettings);
  } catch (err) {
    console.warn("[email-contacts] settings unreadable; defaults used", { message: err instanceof Error ? err.message : String(err) });
    return { ...DEFAULT_EMAIL_CONTACT_SETTINGS };
  }
}

export async function saveEmailContactSettings(db: Q, value: unknown, actor: string | null): Promise<EmailContactSettings> {
  const next = normalizeEmailContactSettings(value);
  await writeSetting(db, EMAIL_CONTACT_SETTINGS_KEY, next, actor);
  return next;
}

const INTERNAL_RE = /@(boreal\.(financial|insure)|keystonecrm\.online)$/i;
const ROBOT_RE = /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster|bounce[s]?|alerts?|automated|system)[@+.-]/i;

export function isFreeMail(address: string): boolean {
  const d = String(address.split("@")[1] ?? "").toLowerCase();
  return FREE_EMAIL_DOMAINS.has(d);
}

export { nameFromAddress } from "../../lib/guessNames.js";

export type Recipient = { address: string; name?: string | null };

/** Creates a contact for each external recipient who is not in the CRM yet (in this silo or as a secondary email).
 *  Returns how many were created. */
export async function createContactsFromSent(pool: Pool, userId: string, silo: string, recipients: Recipient[],
  isNever: (address: string) => boolean): Promise<number> {
  const settings = await getEmailContactSettings(pool);
  if (settings.create_from_sent === "off") return 0;
  const wanted = new Map<string, Recipient>();
  for (const r of recipients) {
    const address = String(r.address ?? "").trim().toLowerCase();
    if (!address.includes("@") || INTERNAL_RE.test(address) || ROBOT_RE.test(address) || isNever(address)) continue;
    if (settings.create_from_sent === "work" && isFreeMail(address)) continue;
    if (!wanted.has(address)) wanted.set(address, { address, name: r.name });
  }
  if (!wanted.size) return 0;
  const existing = await pool.query<{ e: string }>(
    `SELECT lower(email) AS e FROM contacts WHERE (silo = $1 OR silo = 'KS') AND lower(email) = ANY($2::text[])
     UNION SELECT lower(secondary_email) FROM contacts WHERE (silo = $1 OR silo = 'KS') AND lower(secondary_email) = ANY($2::text[])`,
    [silo, [...wanted.keys()]],
  );
  for (const row of existing.rows) wanted.delete(String(row.e));
  let created = 0;
  for (const r of wanted.values()) {
    const name = String(r.name ?? "").trim() && !String(r.name).includes("@") ? String(r.name).trim() : nameFromAddress(r.address);
    const [first, ...rest] = name.split(/\s+/);
    try {
      const ins = await pool.query(
        `INSERT INTO contacts (name, first_name, last_name, email, silo, owner_id, status, lead_status, lifecycle_stage, tags)
         VALUES ($1, $2, $3, $4, $5, $6::uuid, 'active', 'New', 'lead', ARRAY['email']::text[])
         ON CONFLICT DO NOTHING RETURNING id`,
        [name, first ?? "", rest.join(" "), r.address, silo, userId],
      );
      created += ins.rowCount ?? 0;
    } catch (err) {
      console.warn("[email-contacts] could not create a contact from sent mail", { address: r.address, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return created;
}

/** Which blank contact fields a signature fills. Pure, so the rules are easy to test. */
export function signatureFills(contact: Record<string, any>, sig: Signature): Record<string, string> {
  const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";
  const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
  const out: Record<string, string> = {};
  if (sig.title && blank(contact.job_title)) out.job_title = sig.title.slice(0, 200);
  if (sig.company && blank(contact.company_name) && blank(contact.company_id)) out.company_name = sig.company.slice(0, 200);
  const office = sig.phone ?? null;
  const mobile = sig.mobile ?? null;
  if (blank(contact.phone)) {
    const p = office ?? mobile;
    if (p) out.phone = p;
  }
  const phoneNow = out.phone ?? contact.phone;
  if (mobile && blank(contact.secondary_phone) && digits(mobile) !== digits(phoneNow)) out.secondary_phone = mobile;
  return out;
}

/** Fill blank fields on every contact with this email from the sender's signature. Returns how many contacts changed. */
export async function enrichFromSignature(pool: Pool, sender: { address: string; name?: string | null }, body: string,
  isNever: (address: string) => boolean = () => false): Promise<number> {
  const address = String(sender.address ?? "").trim().toLowerCase();
  if (!address.includes("@") || INTERNAL_RE.test(address) || ROBOT_RE.test(address) || isNever(address)) return 0;
  const settings = await getEmailContactSettings(pool);
  if (!settings.enrich_from_signatures) return 0;
  const contacts = await pool.query(
    `SELECT id, name, phone, secondary_phone, job_title, company_name, company_id FROM contacts
      WHERE merged_into_id IS NULL AND (lower(email) = $1 OR lower(secondary_email) = $1) LIMIT 5`,
    [address],
  );
  if (!contacts.rows.length) return 0;
  let changed = 0;
  // BF_SERVER_GUESS_NAMES_v1 - a name guessed from the address ("Ddoyle") is replaced by the name on their own email.
  const real = String(sender.name ?? "").trim();
  if (looksLikePersonName(real)) {
    for (const c of contacts.rows as any[]) {
      if (!isGuessedName(c.name, address)) continue;
      const [first, ...rest] = real.split(/\s+/);
      const r = await pool.query(`UPDATE contacts SET name = $2, first_name = $3, last_name = $4, updated_at = now() WHERE id = $1 AND name IS NOT DISTINCT FROM $5`,
        [c.id, real, first, rest.join(" "), c.name]);
      if (r.rowCount) { changed += r.rowCount; c.name = real; }
    }
  }
  for (const c of contacts.rows as any[]) {
    const sig = parseSignature(body, String(sender.name ?? "").trim() || String(c.name ?? ""));
    const fills = signatureFills(c, sig);
    const cols = Object.keys(fills);
    if (!cols.length) continue;
    // Each column is re-checked as blank in the UPDATE, so a value typed by staff a second ago still wins.
    const sets = cols.map((col, i) => `${col} = CASE WHEN COALESCE(btrim(${col}::text), '') = '' THEN $${i + 2} ELSE ${col} END`);
    const params: unknown[] = [c.id, ...cols.map((col) => fills[col])];
    const n = params.length + 1;
    params.push(null, "email");
    const r = await pool.query(
      `UPDATE contacts SET ${sets.join(", ")}, updated_at = now() FROM ${crmActorSource(n)} WHERE id = $1`,
      params,
    );
    changed += r.rowCount ?? 0;
  }
  return changed;
}
