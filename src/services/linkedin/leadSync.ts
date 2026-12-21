// BF_SERVER_LINKEDIN_LEAD_SYNC_v1 - LinkedIn lead-form leads into the CRM (Lead Sync API).
//
// Every 15 minutes (workers/linkedInWorker.ts) and on "Sync now", the leads submitted on the ad account's lead forms
// since the last one seen (first run: the last 30 days) are read from /rest/leadFormResponses. Each new lead:
//   - is kept in linkedin_leads (the answers as given, so nothing is lost if a form has custom questions);
//   - becomes a CRM contact in the silo set for its form (BF unless changed on Marketing > Ads > LinkedIn), matched to
//     an existing contact by email or phone first, tagged "linkedin_lead";
//   - a new contact gets an owner by lead rotation (the "website" source) and fires contact.created;
//   - the owner gets a HIGH follow-up task due today, unless the contact already has an open task from the last day.
// A lead form submission is an inquiry, not consent to texts: no SMS consent is recorded.
// LinkedIn test leads are skipped. A lead is only marked done once its contact is saved, so a failure retries.
import { createContact } from "../contacts.js";
import { findOrCreateCompanyByNameAndSilo } from "../companies.js";
import { FALLBACK_USER_SQL } from "../../modules/automation/automationContext.js";
import { dueTodayAlberta } from "../../leads/mayaLeadFollowUp.js";
import { formFollowUp, rotateFormOwner, runLeadFollowUp, type FollowUpDeps } from "./leadFollowUp.js"; // BF_SERVER_LINKEDIN_MORE_v1
import { accountUrn, adsAccountId, adsConnected, defaultHttp, liRest, type Http, type Q } from "./adsAuth.js";

export type LeadField = "email" | "first_name" | "last_name" | "phone" | "company" | "job_title" | "city" | "state" | "country";

// LinkedIn's predefined lead-form fields we keep on the contact.
const FIELD_OF: Record<string, LeadField> = {
  EMAIL: "email", WORK_EMAIL: "email",
  FIRST_NAME: "first_name", LAST_NAME: "last_name",
  PHONE_NUMBER: "phone", WORK_PHONE: "phone", WORK_PHONE_NUMBER: "phone", MOBILE_PHONE_NUMBER: "phone",
  COMPANY_NAME: "company", COMPANY: "company",
  JOB_TITLE: "job_title", TITLE: "job_title",
  CITY: "city", STATE: "state", COUNTRY: "country",
};

export type FormQuestion = { id: string; label: string; field: LeadField | null; options: Record<string, string> };

/** "urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)" -> { formId: "3162", version: "1" } */
export function parseFormUrn(urn: unknown): { formId: string; version: string } | null {
  const m = /leadGenForm:(\d+)\s*,\s*(\d+)/.exec(String(urn ?? ""));
  return m ? { formId: m[1]!, version: m[2]! } : null;
}

export function questionsOf(form: any): FormQuestion[] {
  const out: FormQuestion[] = [];
  for (const q of form?.content?.questions ?? form?.questions ?? []) {
    const id = String(q?.questionId ?? "");
    if (!id) continue;
    const localized = q?.question?.localized ?? {};
    const label = String(localized.en_US ?? Object.values(localized)[0] ?? q?.name ?? `Question ${id}`);
    const predefined = String(q?.predefinedField ?? "").toUpperCase();
    const byName = String(q?.name ?? "").replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
    const options: Record<string, string> = {};
    for (const o of q?.questionDetails?.multipleChoiceQuestionDetails?.options ?? []) {
      const ol = o?.text?.localized ?? o?.localized ?? {};
      options[String(o?.id)] = String(ol.en_US ?? Object.values(ol)[0] ?? o?.id);
    }
    out.push({ id, label, field: FIELD_OF[predefined] ?? FIELD_OF[byName] ?? null, options });
  }
  return out;
}

export type ParsedLead = { fields: Partial<Record<LeadField, string>>; answers: Array<{ question: string; answer: string }> };

export function parseAnswers(response: any, questions: FormQuestion[]): ParsedLead {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const fields: Partial<Record<LeadField, string>> = {};
  const answers: Array<{ question: string; answer: string }> = [];
  for (const a of response?.formResponse?.answers ?? []) {
    const q = byId.get(String(a?.questionId ?? ""));
    const d = a?.answerDetails ?? {};
    let text = "";
    if (d.textQuestionAnswer) text = String(d.textQuestionAnswer.answer ?? "");
    else if (d.multipleChoiceAnswer) text = (d.multipleChoiceAnswer.options ?? []).map((o: unknown) => q?.options[String(o)] ?? String(o)).join(", ");
    text = text.trim();
    if (!text) continue;
    answers.push({ question: q?.label ?? `Question ${a?.questionId}`, answer: text.slice(0, 2000) });
    if (q?.field && !fields[q.field]) fields[q.field] = text.slice(0, 300);
  }
  return { fields, answers };
}

const SILOS = ["BF", "BI", "SLF"];
const normSilo = (v: unknown) => (SILOS.includes(String(v)) ? String(v) : "BF");

async function formFor(db: Q, http: Http, formId: string, version: string): Promise<{ name: string; silo: string; questions: FormQuestion[] }> {
  const cached = await db.query(`SELECT name, silo, questions, version FROM linkedin_lead_forms WHERE form_id = $1`, [formId]);
  const row = cached.rows[0];
  if (row && String(row.version ?? "") === version && Array.isArray(row.questions) && row.questions.length) {
    return { name: String(row.name ?? `Form ${formId}`), silo: normSilo(row.silo), questions: row.questions as FormQuestion[] };
  }
  const { body } = await liRest(`/leadForms/${encodeURIComponent(formId)}`, {}, http);
  const questions = questionsOf(body);
  const name = String(body?.name ?? row?.name ?? `Form ${formId}`).slice(0, 200);
  await db.query(
    `INSERT INTO linkedin_lead_forms (form_id, name, questions, version, updated_at) VALUES ($1, $2, $3::jsonb, $4, now())
     ON CONFLICT (form_id) DO UPDATE SET name = EXCLUDED.name, questions = EXCLUDED.questions, version = EXCLUDED.version, updated_at = now()`,
    [formId, name, JSON.stringify(questions), version],
  );
  return { name, silo: normSilo(row?.silo), questions };
}

/** Finds the contact by email or phone in the silo, else creates it. Fills job title and company when empty. */
export async function upsertLeadContact(db: Q, silo: string, f: Partial<Record<LeadField, string>>): Promise<{ id: string; created: boolean } | null> {
  const email = String(f.email ?? "").trim().toLowerCase();
  const phone10 = String(f.phone ?? "").replace(/\D/g, "").slice(-10);
  if (!email && phone10.length < 7) return null;
  const found = await db.query(
    `SELECT id::text AS id FROM contacts
      WHERE silo = $1 AND merged_into_id IS NULL
        AND ( ($2 <> '' AND lower(email) = $2)
           OR ($3 <> '' AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = $3) )
      ORDER BY CASE WHEN $2 <> '' AND lower(email) = $2 THEN 0 ELSE 1 END, created_at
      LIMIT 1`,
    [silo, email, phone10.length >= 7 ? phone10 : ""],
  );
  let id = found.rows[0]?.id ? String(found.rows[0].id) : "";
  let created = false;
  if (!id) {
    let companyId: string | null = null;
    if (f.company) {
      const { row } = await findOrCreateCompanyByNameAndSilo(db as any, f.company, silo, { name: f.company, silo } as any);
      companyId = (row as any)?.id ?? null;
    }
    const first = f.first_name || (email ? email.split("@")[0]! : "LinkedIn lead");
    const row = await createContact(db as any, {
      first_name: first, last_name: f.last_name ?? "", email: email || null, phone: f.phone ?? null,
      address_city: f.city ?? null, address_state: f.state ?? null, address_country: f.country ?? null,
      company_id: companyId, silo,
    });
    id = String(row.id);
    created = true;
  }
  await db.query(
    `UPDATE contacts
        SET tags = (SELECT ARRAY(SELECT DISTINCT unnest(COALESCE(tags,'{}') || ARRAY['linkedin_lead']))),
            job_title = COALESCE(NULLIF(job_title, ''), $2),
            company_name = COALESCE(NULLIF(company_name, ''), $3),
            updated_at = now()
      WHERE id = $1::uuid`,
    [id, f.job_title ?? null, f.company ?? null],
  );
  return { id, created };
}

async function followUpTask(db: Q, silo: string, contactId: string, rotated: string | null, name: string, formName: string, answers: ParsedLead["answers"], now: Date): Promise<string | null> {
  const open = await db.query(
    `SELECT id FROM tasks WHERE contact_id::text = $1 AND deleted_at IS NULL AND status NOT IN ('COMPLETED','DEFERRED')
        AND created_at > now() - interval '24 hours' LIMIT 1`,
    [contactId],
  );
  if (open.rows.length) return null;
  const owner = await db.query(`SELECT COALESCE($2::uuid, (SELECT owner_id FROM contacts WHERE id::text = $1), ${FALLBACK_USER_SQL}) AS user_id`, [contactId, rotated]);
  const assignee = owner.rows[0]?.user_id ? String(owner.rows[0].user_id) : null;
  if (!assignee) return null;
  const body = [`They filled in the LinkedIn lead form "${formName}". Follow up today.`, "", ...answers.map((a) => `${a.question}: ${a.answer}`)].join("\n").slice(0, 4000);
  const ins = await db.query(
    `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, contact_id, source)
     VALUES ($1, $2, $3, 'TODO', 'HIGH', $4, $5::uuid, $6::uuid, 'API') RETURNING id::text AS id`,
    [silo, `Follow up ${name || "LinkedIn lead"}: LinkedIn lead form`.slice(0, 200), body, dueTodayAlberta(now).toISOString(), assignee, contactId],
  );
  return ins.rows[0]?.id ? String(ins.rows[0].id) : null;
}

export type LeadSyncResult = { configured: boolean; fetched: number; added: number; contactsCreated: number; skipped: number; failed: number; error?: string };

export type LeadSyncDeps = {
  db: Q;
  http?: Http;
  now?: Date;
  rotate?: (contactId: string, silo: string) => Promise<string | null>;
  emitCreated?: (contactId: string, silo: string) => void;
  forwardToBi?: (db: Q, leadId: string, eventId: string, person: Record<string, string | null>) => Promise<void>;
  forwardLeadToBi?: (db: Q, leadId: string, person: Record<string, unknown>) => Promise<void>; // BF_SERVER_LINKEDIN_AD_LEADS_TO_BI_v1
  followUp?: FollowUpDeps; // BF_SERVER_LINKEDIN_MORE_v1
};

/** BF_SERVER_LINKEDIN_EVENTS_v1 - a registrant for an event published from a BI marketing event joins that event. */
async function forwardRegistrationToBi(db: Q, leadId: string, eventId: string, person: Record<string, string | null>): Promise<void> {
  try {
    const { signServiceToken } = await import("../../auth/serviceTokens.js");
    const base = String(process.env.BI_SERVER_URL || "https://bi-server-cse0apamgkheb9d5.canadacentral-01.azurewebsites.net").replace(/\/+$/, "");
    const r = await fetch(`${base}/api/v1/bi/marketing-events/linkedin-registrations/from-bf`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${signServiceToken("bi-server", { source: "bf-server" })}` },
      body: JSON.stringify({ linkedin_event_id: eventId, person }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) { console.warn("[linkedin_leads] BI did not take the registration", { status: r.status, leadId }); return; }
    await db.query(`UPDATE linkedin_leads SET bi_forwarded_at = now() WHERE id = $1`, [leadId]);
  } catch (err) {
    console.warn("[linkedin_leads] BI registration forward failed", { leadId, message: (err as Error)?.message });
  }
}

/** BF_SERVER_LINKEDIN_AD_LEADS_TO_BI_v1 (Todd 2026-12-21) - a lead from a Boreal Risk Management (BI) ad form also
 *  goes to BI-Server, which adds them to the BI CRM tagged lender (or broker), so the lender email flow takes them. */
async function forwardAdLeadToBi(db: Q, leadId: string, person: Record<string, unknown>): Promise<void> {
  try {
    const { signServiceToken } = await import("../../auth/serviceTokens.js");
    const base = String(process.env.BI_SERVER_URL || "https://bi-server-cse0apamgkheb9d5.canadacentral-01.azurewebsites.net").replace(/\/+$/, "");
    const r = await fetch(`${base}/api/v1/bi/linkedin-leads/from-bf`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${signServiceToken("bi-server", { source: "bf-server" })}` },
      body: JSON.stringify({ person }),
      signal: AbortSignal.timeout(20_000),
    });
    // 400 = no email: BI cannot use them, so stop retrying (the lead and its task stay here).
    if (!r.ok && r.status !== 400) { console.warn("[linkedin_leads] BI did not take the ad lead", { status: r.status, leadId }); return; }
    await db.query(`UPDATE linkedin_leads SET bi_forwarded_at = now() WHERE id = $1`, [leadId]);
  } catch (err) {
    console.warn("[linkedin_leads] BI ad lead forward failed", { leadId, message: (err as Error)?.message });
  }
}

async function defaultRotate(db: Q, contactId: string, silo: string): Promise<string | null> {
  const { assignRotatingOwner, rotationSilo } = await import("../../leads/leadRotation.js");
  return assignRotatingOwner(db as any, contactId, "website", { silo: rotationSilo(silo) });
}
function defaultEmit(contactId: string, silo: string): void {
  void import("../../modules/automation/automationEngine.js")
    .then((m) => m.emitAutomationEvent({ trigger: "contact.created", silo, contactId, data: { source: "linkedin_lead_form" } } as any))
    .catch((err: any) => console.warn("[linkedin_leads] automation emit failed", err?.message ?? String(err)));
}

const PAGE = 100;
const MAX_PAGES = 20;

// BF_SERVER_LINKEDIN_EVENTS_v1 - where leads come from: the ad account's lead forms, and each company page's event
// registrations and page lead forms. Each source is read on its own, so one refusal does not stop the others.
export type LeadSource = { owner: string; leadType: "SPONSORED" | "EVENT" | "COMPANY" };
export function leadSources(accountId: string, organizationIds: string[]): LeadSource[] {
  const out: LeadSource[] = [];
  if (accountId) out.push({ owner: `(sponsoredAccount:${encodeURIComponent(accountUrn(accountId))})`, leadType: "SPONSORED" });
  for (const id of organizationIds) {
    const owner = `(organization:${encodeURIComponent(`urn:li:organization:${id}`)})`;
    out.push({ owner, leadType: "EVENT" }, { owner, leadType: "COMPANY" });
  }
  return out;
}

export async function syncLinkedInLeads(deps: LeadSyncDeps): Promise<LeadSyncResult> {
  const { db } = deps;
  const http = deps.http ?? defaultHttp;
  const now = deps.now ?? new Date();
  const result: LeadSyncResult = { configured: false, fetched: 0, added: 0, contactsCreated: 0, skipped: 0, failed: 0 };
  if (!adsConnected()) return result;
  const account = adsAccountId();
  const conn = await db.query(`SELECT organizations FROM linkedin_ads_connection WHERE id = 1`);
  const orgIds = (Array.isArray(conn.rows[0]?.organizations) ? conn.rows[0].organizations : []).map((o: any) => String(o?.id ?? "")).filter((x: string) => /^\d+$/.test(x));
  const sources = leadSources(account, orgIds);
  if (!sources.length) return result;
  result.configured = true;
  const errors: string[] = [];
  const last = await db.query(`SELECT max(submitted_at) AS at FROM linkedin_leads`);
  const lastAt = last.rows[0]?.at ? new Date(last.rows[0].at).getTime() : 0;
  // Overlap an hour so a lead LinkedIn files a little late is not missed; known ids are skipped.
  const start = lastAt ? lastAt - 3_600_000 : now.getTime() - 30 * 86_400_000;
  for (const src of sources) {
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const path = `/leadFormResponses?q=owner&owner=${src.owner}&leadType=(leadType:${src.leadType})&limitedToTestLeads=false`
          + `&submittedAtTimeRange=(start:${start},end:${now.getTime()})&start=${page * PAGE}&count=${PAGE}`;
        const { body } = await liRest(path, {}, http);
        const elements: any[] = Array.isArray(body?.elements) ? body.elements : [];
        result.fetched += elements.length;
        for (const el of elements) {
          try {
            if (await handleLead(deps, http, now, el, result, src.leadType)) result.added++;
          } catch (err) {
            result.failed++;
            console.warn("[linkedin_leads] lead failed", { id: String(el?.id ?? ""), message: (err as Error)?.message });
          }
        }
        if (elements.length < PAGE) break;
      }
    } catch (err) {
      const msg = `${src.leadType}: ${String((err as Error)?.message ?? err)}`.slice(0, 200);
      errors.push(msg);
      console.warn("[linkedin_leads] source failed", { leadType: src.leadType, message: msg });
    }
  }
  if (errors.length) result.error = errors.join("; ").slice(0, 300);
  await db.query(
    `INSERT INTO linkedin_ads_connection (id, last_lead_sync_at, last_lead_sync_error, updated_at) VALUES (1, now(), $1, now())
     ON CONFLICT (id) DO UPDATE SET last_lead_sync_at = now(), last_lead_sync_error = $1, updated_at = now()`,
    [result.error ?? null],
  ).catch((e: unknown) => console.warn("[linkedin_leads] could not record the sync", { message: (e as Error)?.message }));
  return result;
}

/** The LinkedIn event a registration belongs to, from the response's associated entity. */
export function eventIdOf(el: any): string | null {
  const m = /urn:li:event:(\d+)/.exec(JSON.stringify(el?.associatedEntity ?? el?.associatedEntityUrn ?? ""));
  return m ? m[1]! : null;
}

async function handleLead(deps: LeadSyncDeps, http: Http, now: Date, el: any, result: LeadSyncResult, leadType: string = "SPONSORED"): Promise<boolean> {
  const { db } = deps;
  const id = String(el?.id ?? "");
  if (!id || el?.testLead === true) { result.skipped++; return false; }
  const done = await db.query(`SELECT contact_id, silo, lead_type, bi_forwarded_at, form_name, name, email, phone, company, job_title, answers FROM linkedin_leads WHERE id = $1`, [id]);
  if (done.rows[0]?.contact_id) {
    const d = done.rows[0];
    // BF_SERVER_LINKEDIN_AD_LEADS_TO_BI_v1 - a BI ad lead whose forward failed earlier is sent again.
    if (d.silo === "BI" && d.lead_type !== "EVENT" && !d.bi_forwarded_at) {
      await (deps.forwardLeadToBi ?? forwardAdLeadToBi)(db, id, { full_name: d.name, email: d.email, phone: d.phone, company: d.company, title: d.job_title, form_name: d.form_name, answers: d.answers ?? [] });
    }
    result.skipped++; return false;
  }
  const urn = parseFormUrn(el?.versionedLeadGenFormUrn);
  const form = urn ? await formFor(db, http, urn.formId, urn.version) : { name: "LinkedIn lead form", silo: "BF", questions: [] };
  // BF_SERVER_LINKEDIN_EVENTS_v1 - a registration for an event created from the portal takes that event's silo.
  const eventId = leadType === "EVENT" ? eventIdOf(el) : null;
  let biEventId: string | null = null;
  if (eventId) {
    const ev = await db.query(`SELECT silo, bi_event_id::text AS bi_event_id, name FROM linkedin_events WHERE event_id = $1`, [eventId]);
    if (ev.rows[0]) { form.silo = normSilo(ev.rows[0].silo); form.name = `LinkedIn event: ${ev.rows[0].name}`; biEventId = ev.rows[0].bi_event_id ?? null; }
  }
  const { fields, answers } = parseAnswers(el, form.questions);
  const name = [fields.first_name, fields.last_name].filter(Boolean).join(" ").trim();
  const submittedAt = Number(el?.submittedAt) > 0 ? new Date(Number(el.submittedAt)) : now;
  await db.query(
    `INSERT INTO linkedin_leads (id, form_id, form_name, submitted_at, silo, name, email, phone, company, job_title, answers, lead_type, event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
     ON CONFLICT (id) DO NOTHING`,
    [id, urn?.formId ?? null, form.name, submittedAt.toISOString(), form.silo, name || null, fields.email ?? null, fields.phone ?? null, fields.company ?? null, fields.job_title ?? null, JSON.stringify(answers), leadType, eventId],
  );
  if (biEventId && eventId) await (deps.forwardToBi ?? forwardRegistrationToBi)(db, id, eventId, { full_name: name || null, email: fields.email ?? null, phone: fields.phone ?? null, company: fields.company ?? null, title: fields.job_title ?? null });
  const contact = await upsertLeadContact(db, form.silo, fields);
  if (!contact) {
    // No email or phone came back (a form without either): keep the lead for the portal list, no contact.
    await db.query(`UPDATE linkedin_leads SET note = 'no email or phone on the form' WHERE id = $1`, [id]);
    return true;
  }
  let rotated: string | null = null;
  // BF_SERVER_LINKEDIN_MORE_v1 (6) - the form's own follow-up settings (people to rotate, email, text, flow).
  const follow = await formFollowUp(db, urn?.formId ?? null);
  if (contact.created) {
    result.contactsCreated++;
    rotated = follow && urn ? await rotateFormOwner(db, urn.formId, follow, contact.id) : null;
    if (!rotated) rotated = await (deps.rotate ? deps.rotate(contact.id, form.silo) : defaultRotate(db, contact.id, form.silo));
    (deps.emitCreated ?? defaultEmit)(contact.id, form.silo);
  }
  const taskId = await followUpTask(db, form.silo, contact.id, rotated, name, form.name, answers, now);
  await db.query(`UPDATE linkedin_leads SET contact_id = $2::uuid, task_id = $3::uuid WHERE id = $1`, [id, contact.id, taskId]);
  if (form.silo === "BI" && !eventId) {
    await (deps.forwardLeadToBi ?? forwardAdLeadToBi)(db, id, { full_name: name || null, first_name: fields.first_name ?? null, last_name: fields.last_name ?? null,
      email: fields.email ?? null, phone: fields.phone ?? null, company: fields.company ?? null, title: fields.job_title ?? null,
      city: fields.city ?? null, state: fields.state ?? null, country: fields.country ?? null, form_name: form.name, answers });
  }
  // A text only goes to someone who ticked the form's own permission box (LinkedIn's consent checkbox).
  const consented = (el?.formResponse?.consentResponses ?? el?.consentResponses ?? []).some((c: any) => c?.accepted === true);
  if (follow) await runLeadFollowUp(db, follow, { id, silo: form.silo, contactId: contact.id, formName: form.name, fields, textConsent: consented }, deps.followUp ?? {});
  return true;
}
