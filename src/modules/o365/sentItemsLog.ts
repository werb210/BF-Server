// BF_SERVER_SENT_ITEMS_v39
// Mail sent from Apple Mail, Outlook desktop or a phone never reached the CRM.
// crm_email_log is written inside POST /api/o365/mail/send, so anything sent
// outside the portal was invisible on the contact timeline - which broke the
// standing rule that all staff activity lands on the timeline wherever it
// happens. A Graph subscription on Sent Items closes that.
//
// Two deliberate limits:
//   - BF_SERVER_EMAIL_CONTACTS_v1 (Todd 2026-12-01): unknown recipients are now
//     created as contacts too, governed by a setting whose default skips free
//     mail (gmail, outlook...) so personal email stays out of the CRM.
//   - Portal-sent mail is skipped via a header stamped at send time, so the
//     same message is never logged twice by two different paths.
import type { Pool } from "pg";
import { logWarnSwallowed } from "../../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678

export const SENT_LOGGED_HEADER = "X-Boreal-Logged";

export type GraphHeader = { name?: string; value?: string };

export type SentMessage = {
  id?: string;
  subject?: string;
  body?: { content?: string };
  from?: { emailAddress?: { address?: string } };
  toRecipients?: { emailAddress?: { address?: string; name?: string } }[];
  ccRecipients?: { emailAddress?: { address?: string; name?: string } }[];
  internetMessageHeaders?: GraphHeader[];
};

export function wasLoggedAtSendTime(message: SentMessage): boolean {
  return (message.internetMessageHeaders ?? []).some(
    (header) => String(header?.name ?? "").toLowerCase() === SENT_LOGGED_HEADER.toLowerCase(),
  );
}

export function addressesOf(list: { emailAddress?: { address?: string } }[] | undefined): string[] {
  return (list ?? [])
    .map((entry) => String(entry?.emailAddress?.address ?? "").trim().toLowerCase())
    .filter(Boolean);
}

export function externalRecipients(message: SentMessage): string[] {
  const all = [...addressesOf(message.toRecipients), ...addressesOf(message.ccRecipients)];
  return [...new Set(all)].filter((address) => !/@boreal\.(financial|insure)$/i.test(address));
}

export async function logSentMessage(pool: Pool, userId: string, message: SentMessage): Promise<number> {
  if (!message?.id) return 0;
  if (wasLoggedAtSendTime(message)) return 0;
  // BF_SERVER_v869_NEVER_LOG - addresses and domains on the never-log list (Settings > Never log) are left out.
  const { neverLogMatcher } = await import("../../neverLog/neverLog.js");
  const never = await neverLogMatcher(pool as any);
  const recipients = externalRecipients(message).filter((a) => !never(a));
  if (!recipients.length) return 0;

  const owner = await pool.query<{ silo: string | null }>(
    `SELECT silo FROM users WHERE id = $1 LIMIT 1`,
    [userId],
  );
  const silo = owner.rows[0]?.silo || "BF";
  // BF_SERVER_EMAIL_CONTACTS_v1 - someone not in the CRM yet becomes a contact first (Settings: New contacts from
  // logged email), so the email below is logged to them. The never-log list and the setting decide who.
  try {
    const { createContactsFromSent } = await import("../crm/emailContacts.js");
    const named = [...(message.toRecipients ?? []), ...(message.ccRecipients ?? [])]
      .map((e) => ({ address: String(e?.emailAddress?.address ?? "").trim().toLowerCase(), name: e?.emailAddress?.name ?? null }))
      .filter((r) => recipients.includes(r.address));
    await createContactsFromSent(pool, userId, silo, named, never);
  } catch (err) {
    console.warn("[sent-items] creating contacts from sent mail failed; logging to existing contacts only", { message: err instanceof Error ? err.message : String(err) });
  }
  // BF_SERVER_BI_EMAIL_CONTACTS_v1 - BI contacts live in BI-Server: a BI staff member's sent mail goes there, which
  // creates new contacts by the same setting and logs the email on their BI timeline.
  if (silo === "BI") await sendToBi(pool, userId, message, recipients);
  // BF_SERVER_v850_KS_CRM - Keystone (KS) contacts are matched too; each row is logged in the contact's own silo.
  const matched = await pool.query<{ id: string; silo?: string | null }>(
    `SELECT id, silo FROM contacts
      WHERE (silo = $1 OR silo = 'KS')
        AND (lower(email) = ANY($2::text[]) OR lower(secondary_email) = ANY($2::text[]))`,
    [silo, recipients],
  );
  if (!matched.rows.length) return 0;

  const from = String(message.from?.emailAddress?.address ?? "").toLowerCase();
  let written = 0;
  for (const contact of matched.rows) {
    const result = await pool.query(
      `INSERT INTO crm_email_log
         (from_address,to_addresses,cc_addresses,bcc_addresses,subject,body_html,
          owner_id,contact_id,company_id,silo,graph_message_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10)
       ON CONFLICT (graph_message_id, contact_id) WHERE graph_message_id IS NOT NULL
       DO NOTHING`,
      [from, addressesOf(message.toRecipients), addressesOf(message.ccRecipients), [], String(message.subject ?? ""), String(message.body?.content ?? ""), userId, contact.id, contact.silo || silo, message.id],
    ).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "modules/o365/sentItemsLog.ts:69", ({ rowCount: 0 })));
    written += result.rowCount ?? 0;
  }
  return written;
}

async function sendToBi(pool: Pool, userId: string, message: SentMessage, recipients: string[]): Promise<void> {
  try {
    const [{ getEmailContactSettings }, { postBi }] = await Promise.all([import("../crm/emailContacts.js"), import("../../engagement/notify.js")]);
    const settings = await getEmailContactSettings(pool);
    const who = await pool.query<{ name: string | null }>(
      `SELECT NULLIF(btrim(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')), '') AS name FROM users WHERE id::text = $1 LIMIT 1`, [userId]);
    const named = [...(message.toRecipients ?? []), ...(message.ccRecipients ?? [])]
      .map((e) => ({ address: String(e?.emailAddress?.address ?? "").trim().toLowerCase(), name: e?.emailAddress?.name ?? null }))
      .filter((r) => recipients.includes(r.address));
    await postBi("/email/sent", {
      mode: settings.create_from_sent, recipients: named, subject: message.subject ?? null, body: message.body?.content ?? null,
      at: new Date().toISOString(), message_id: message.id ?? null, staff_user_id: userId, staff_name: who.rows[0]?.name ?? null,
    });
  } catch (err) {
    console.warn("[sent-items] BI email log failed", { message: err instanceof Error ? err.message : String(err) });
  }
}
