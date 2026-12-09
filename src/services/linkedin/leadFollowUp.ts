// BF_SERVER_LINKEDIN_MORE_v1 (6) - instant follow-up on a LinkedIn lead, set per lead form (Marketing > Ads > LinkedIn):
//   - the lead goes to the next person in the form's own rotation (when people are chosen), else the usual rotation;
//   - an email right away (replying to their inquiry, so it is sent as a direct reply, not a marketing blast);
//   - a text only when turned on, the form has a permission-to-text checkbox, and this person ticked it;
//   - added to an email flow (unless they unsubscribed from marketing).
// Each step is recorded on the lead and never retried twice; a failure is logged and the lead still counts as done.
import { sendTransactional } from "../sendgridService.js";
import { sendSMS } from "../smsService.js";
import type { Q } from "./adsAuth.js";

export type FormFollowUp = {
  auto_email_on: boolean; auto_email_subject: string | null; auto_email_body: string | null;
  sms_on: boolean; sms_consent_on_form: boolean; sms_body: string | null;
  flow_id: string | null; owner_user_ids: string[]; rr_index: number;
};

export const brandName = (silo: string) => (silo === "BI" ? "Boreal Risk Management" : "Boreal Financial");
export const DEFAULT_SUBJECT = "Thanks for reaching out to {brand}";
export const DEFAULT_EMAIL = "Hi {first_name},\n\nThanks for your interest through LinkedIn. Someone from our team will be in touch shortly. If it helps, reply to this email with a good time to talk.\n\n{brand}";
export const DEFAULT_SMS = "Hi {first_name}, thanks for reaching out to {brand} on LinkedIn. We'll be in touch shortly. Reply STOP to opt out.";

export function fill(text: string, v: { first_name?: string | null; company?: string | null; brand: string; form?: string | null }): string {
  return text.replace(/\{first_name\}/g, String(v.first_name ?? "").trim() || "there").replace(/\{company\}/g, String(v.company ?? "").trim() || "your business")
    .replace(/\{brand\}/g, v.brand).replace(/\{form\}/g, String(v.form ?? "")).trim();
}
const html = (text: string) => text.split(/\n{2,}/).map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")}</p>`).join("");

export async function formFollowUp(db: Q, formId: string | null): Promise<FormFollowUp | null> {
  if (!formId) return null;
  const { rows } = await db.query(
    `SELECT auto_email_on, auto_email_subject, auto_email_body, sms_on, sms_consent_on_form, sms_body, flow_id::text AS flow_id,
            coalesce(owner_user_ids::text[], '{}') AS owner_user_ids, rr_index FROM linkedin_lead_forms WHERE form_id = $1`, [formId]);
  return rows[0] ? { ...rows[0], owner_user_ids: rows[0].owner_user_ids ?? [] } as FormFollowUp : null;
}

/** The form's own rotation: the next chosen person becomes the new contact's owner. */
export async function rotateFormOwner(db: Q, formId: string, f: FormFollowUp, contactId: string): Promise<string | null> {
  const owners = (f.owner_user_ids ?? []).filter(Boolean);
  if (!owners.length) return null;
  const owner = owners[Math.abs(Number(f.rr_index) || 0) % owners.length]!;
  await db.query(`UPDATE linkedin_lead_forms SET rr_index = rr_index + 1 WHERE form_id = $1`, [formId]);
  await db.query(`UPDATE contacts SET owner_id = $2::uuid, updated_at = now() WHERE id = $1::uuid`, [contactId, owner]);
  return owner;
}

export type FollowUpDeps = { email?: typeof sendTransactional; sms?: typeof sendSMS };

export async function runLeadFollowUp(db: Q, f: FormFollowUp, lead: { id: string; silo: string; contactId: string; formName: string; fields: { first_name?: string; company?: string; email?: string; phone?: string }; textConsent?: boolean }, deps: FollowUpDeps = {}) {
  const brand = brandName(lead.silo);
  const v = { first_name: lead.fields.first_name, company: lead.fields.company, brand, form: lead.formName };
  const done: string[] = [];
  if (f.auto_email_on && lead.fields.email) {
    try {
      const r = await (deps.email ?? sendTransactional)({
        to: lead.fields.email, contactId: lead.contactId, fromName: brand,
        subject: fill(f.auto_email_subject || DEFAULT_SUBJECT, v).slice(0, 200),
        html: html(fill(f.auto_email_body || DEFAULT_EMAIL, v)),
      } as any);
      if (r?.ok) { await db.query(`UPDATE linkedin_leads SET auto_email_sent_at = now() WHERE id = $1`, [lead.id]); done.push("email"); }
      else console.warn("[linkedin_leads] follow-up email not sent", { leadId: lead.id, status: r?.status });
    } catch (err) { console.warn("[linkedin_leads] follow-up email failed", { leadId: lead.id, message: (err as Error)?.message }); }
  }
  if (f.sms_on && f.sms_consent_on_form && lead.textConsent === true && lead.fields.phone) {
    try {
      const optOut = (await db.query(`SELECT coalesce(sms_opt_out, false) AS out FROM contacts WHERE id = $1::uuid`, [lead.contactId])).rows[0]?.out === true;
      if (!optOut) {
        await (deps.sms ?? sendSMS)(lead.fields.phone, fill(f.sms_body || DEFAULT_SMS, v).slice(0, 480), { silo: lead.silo });
        await db.query(`UPDATE linkedin_leads SET auto_sms_sent_at = now() WHERE id = $1`, [lead.id]);
        await db.query(`UPDATE contacts SET sms_consent = true, consent_basis = 'linkedin_lead_form', consent_at = now(), consent_source = $2 WHERE id = $1::uuid AND sms_consent IS NULL`, [lead.contactId, `LinkedIn form: ${lead.formName}`.slice(0, 200)]);
        done.push("sms");
      }
    } catch (err) { console.warn("[linkedin_leads] follow-up text failed", { leadId: lead.id, message: (err as Error)?.message }); }
  }
  if (f.flow_id && lead.fields.email) {
    try {
      const ok = await db.query(
        `INSERT INTO crm_flow_members (flow_id, contact_id, email)
         SELECT $1::uuid, c.id, lower(btrim($3)) FROM contacts c
          WHERE c.id = $2::uuid AND coalesce(c.marketing_opt_out, false) = false
            AND EXISTS (SELECT 1 FROM crm_flows f WHERE f.id = $1::uuid AND f.status <> 'archived')
         ON CONFLICT (flow_id, contact_id) DO NOTHING RETURNING id`, [f.flow_id, lead.contactId, lead.fields.email]);
      await db.query(`UPDATE linkedin_leads SET flow_added_at = now() WHERE id = $1`, [lead.id]);
      if (ok.rows.length) done.push("flow");
    } catch (err) { console.warn("[linkedin_leads] add to flow failed", { leadId: lead.id, message: (err as Error)?.message }); }
  }
  return done;
}
