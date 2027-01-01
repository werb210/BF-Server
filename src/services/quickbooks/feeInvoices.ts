// BF_SERVER_QBO_CLIENT_INVOICE_v1 (Todd 2027-01-01) - the client pays Boreal directly when the lender has no signed broker
// agreement. QuickBooks and wire transfers only (no Stripe). Nobody has to open QuickBooks:
//
//   CLOSE    staff enter the client's fee on the Offer tab's "Close the deal" step (deal_revenue_lines, kinds client_fee /
//            setup_fee). Without a broker agreement the close cannot be saved without it (routes/deals.ts).
//   FUNDED   (applications.pipeline_state = 'Funded') -> find or create the QuickBooks customer, one invoice with a line per
//            fee, due on receipt (no terms), the wire instructions in the customer message, and QuickBooks emails it to the client.
//            A signed media fee agreement with no fee on the close still invoices at its terms x the funded amount.
//   PAID     "Mark received" on the fee line records the wire in QuickBooks (recordWirePayment). A payment entered inside
//            QuickBooks is read back: open invoices are checked hourly and a zero balance marks the invoice and lines paid.
//   UNPAID   7 days after sending QuickBooks sends the invoice again; at 14 days the file's owner gets a task.
//
// qbo_fee_invoices holds one row per application and doubles as the outbox: sync_state queued/ok/failed, attempts,
// next_attempt_at (exponential backoff, at most MAX_ATTEMPTS automatic tries; Retry in the portal starts again). Every
// failure is logged. Creating the invoice and each payment send an Intuit requestid, so a retry after a lost answer
// cannot create a second one. Off entirely when QuickBooks is not configured.
import { createHash } from "node:crypto";
import { pool } from "../../db.js";
import { qboConfigured, qboInvoiceUrl } from "./qboConfig.js";
import { QboError, getConnection, qboQueryEntities, qboQuote, qboRequest, type QboDeps, type Q } from "./qboClient.js";

export const DEFAULT_FEE_PERCENT = 2;
export const MAX_ATTEMPTS = 8;
export const FEE_ITEM_NAME = "Broker fee";
export const TAX_CODE_SETTING = "quickbooks.tax_code";
export const ITEM_SETTING = "quickbooks.fee_item";
export const WIRE_SETTING = "quickbooks.wire_instructions";
export const DEPOSIT_SETTING = "quickbooks.deposit_account";
export const DUE_DAYS_SETTING = "quickbooks.due_days";
export const DEFAULT_DUE_DAYS = 0; // Todd 2027-01-01: due the day it is issued, no terms
export const REMIND_AFTER_DAYS = 7;
export const TASK_AFTER_DAYS = 14;
export const CHECK_EVERY_MINUTES = 60;
/** Close lines the client pays Boreal for (a fee taken from the proceeds is paid by the lender, not invoiced). */
export const CLIENT_KINDS = ["client_fee", "setup_fee"] as const;
const LEASE_SECONDS = 120;
const DAY = 86_400_000;

const dbOf = (d?: QboDeps): Q => d?.db ?? (pool as unknown as Q);
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : null;
};
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const s = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export type FeeTerms = { percent: number | null; fixed: number | null };

/** The fee for a basis amount: a fixed fee as agreed, otherwise percent (default 2) x basis. */
export function feeAmountFor(terms: FeeTerms, basis: number | null): number | null {
  if (terms.fixed !== null && terms.fixed >= 0) return round2(terms.fixed);
  if (basis === null || !(basis > 0)) return null;
  const pct = terms.percent !== null && terms.percent >= 0 ? terms.percent : DEFAULT_FEE_PERCENT;
  return round2((basis * pct) / 100);
}

export function feeLineDescription(terms: FeeTerms): string {
  if (terms.fixed !== null && terms.fixed >= 0) return "Broker fee (fixed fee)";
  const pct = terms.percent !== null && terms.percent >= 0 ? terms.percent : DEFAULT_FEE_PERCENT;
  return "Broker fee (" + String(Number(pct.toFixed(3))) + "% of funding)";
}

/** Retry delay after the given number of failed attempts: 1, 2, 4 ... minutes, at most 6 hours (the SQL in syncFeeInvoice). */
export function backoffMs(attempts: number): number {
  return Math.min(6 * 60, 2 ** Math.max(0, attempts - 1)) * 60 * 1000;
}

/** Funded means the lender has advanced the money: the Funded stage (Accepted is only the client taking the offer). */
export function isFundedApp(app: { pipeline_state?: unknown }): boolean {
  return /^funded$/i.test(String(app.pipeline_state ?? "").trim());
}

/**
 * Put an application on the QuickBooks queue (funding and the close call this). No-op when QuickBooks is not
 * configured. A paid invoice is left alone. Then tries it straight away in the background; the worker is the backstop.
 */
export async function enqueueFeeInvoiceSync(applicationId: string, reason: string, deps?: QboDeps): Promise<void> {
  if (!qboConfigured(deps?.env) || !applicationId) return;
  try {
    await dbOf(deps).query(
      `INSERT INTO qbo_fee_invoices (application_id, sync_state, next_attempt_at, attempts, created_at, updated_at)
       VALUES ($1, 'queued', now(), 0, now(), now())
       ON CONFLICT (application_id) DO UPDATE SET sync_state = 'queued', next_attempt_at = now(), attempts = 0, updated_at = now()
        WHERE qbo_fee_invoices.status <> 'paid'`,
      [applicationId],
    );
  } catch (err) {
    console.error("[quickbooks] enqueue failed", { applicationId, reason, message: (err as Error)?.message });
    return;
  }
  if (deps?.db) return; // tests drive the sync themselves
  setImmediate(() => {
    void syncFeeInvoice(applicationId).catch((err) => console.error("[quickbooks] immediate sync failed", { applicationId, reason, message: (err as Error)?.message }));
  });
}

type AgreementRow = { status: string; fee_percent: unknown; fee_amount: unknown; signer_name: string | null; signer_email: string | null };
type AppRow = {
  id: string; name: string | null; business_legal_name?: string | null; requested_amount: unknown; funded_amount: unknown; funded_at: unknown;
  pipeline_state: string | null; metadata: any; owner_user_id?: string | null; silo?: string | null; contact_email?: string | null;
};
export type InvoiceRow = {
  application_id: string; qbo_invoice_id: string | null; doc_number: string | null; qbo_customer_id: string | null; amount: unknown;
  status: string; qbo_payment_id: string | null; sync_state: string; attempts: number; last_error: string | null; synced_at: unknown;
  balance?: unknown; sent_at?: unknown; sent_to?: string | null; reminded_at?: unknown; overdue_task_at?: unknown; due_date?: unknown;
  paid_at?: unknown; checked_at?: unknown;
};
export type FeeLine = { id: string | null; description: string; amount: number };

function clientOf(app: AppRow, agreement: AgreementRow | null): { company: string | null; email: string | null; person: string | null } {
  const md = app.metadata && typeof app.metadata === "object" ? app.metadata : {};
  const business = md.business && typeof md.business === "object" ? md.business : {};
  const applicant = md.applicant && typeof md.applicant === "object" ? md.applicant : {};
  const person = [s(applicant.firstName) ?? s(applicant.first_name), s(applicant.lastName) ?? s(applicant.last_name)].filter(Boolean).join(" ") || null;
  return {
    company: s(app.business_legal_name) ?? s(business.legalName) ?? s(business.companyName) ?? s(business.businessName) ?? s(app.name),
    // The CRM contact's email wins (BF_SERVER_CRM_EMAIL_WINS_v756), then who signed the fee agreement, then the applicant.
    email: s(app.contact_email) ?? s(agreement?.signer_email) ?? s(applicant.email),
    person: s(agreement?.signer_name) ?? person,
  };
}

async function settingValue(key: string, deps?: QboDeps): Promise<string | null> {
  const r = await dbOf(deps).query(`SELECT value FROM settings WHERE key = $1 LIMIT 1`, [key]);
  const v = r.rows[0]?.value;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

async function saveSetting(key: string, value: string | null, deps?: QboDeps): Promise<void> {
  if (value === null || value === "") {
    await dbOf(deps).query(`DELETE FROM settings WHERE key = $1`, [key]);
    return;
  }
  await dbOf(deps).query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value],
  );
}

export async function getTaxCode(deps?: QboDeps): Promise<string | null> {
  return settingValue(TAX_CODE_SETTING, deps);
}

export async function setTaxCode(code: string | null, deps?: QboDeps): Promise<void> {
  await saveSetting(TAX_CODE_SETTING, code, deps);
}

export type InvoiceSettings = { taxCode: string | null; wireInstructions: string | null; depositAccountId: string | null; dueDays: number };

export async function getInvoiceSettings(deps?: QboDeps): Promise<InvoiceSettings> {
  const [taxCode, wire, deposit, due] = await Promise.all([
    settingValue(TAX_CODE_SETTING, deps), settingValue(WIRE_SETTING, deps), settingValue(DEPOSIT_SETTING, deps), settingValue(DUE_DAYS_SETTING, deps),
  ]);
  const days = num(due);
  return { taxCode, wireInstructions: wire, depositAccountId: deposit, dueDays: days !== null && days >= 0 && days <= 120 ? Math.round(days) : DEFAULT_DUE_DAYS };
}

export async function saveInvoiceSettings(input: Partial<InvoiceSettings>, deps?: QboDeps): Promise<InvoiceSettings> {
  if (input.taxCode !== undefined) await saveSetting(TAX_CODE_SETTING, input.taxCode, deps);
  if (input.wireInstructions !== undefined) await saveSetting(WIRE_SETTING, input.wireInstructions, deps);
  if (input.depositAccountId !== undefined) await saveSetting(DEPOSIT_SETTING, input.depositAccountId, deps);
  if (input.dueDays !== undefined) await saveSetting(DUE_DAYS_SETTING, String(input.dueDays), deps);
  return getInvoiceSettings(deps);
}

/** The bank accounts in the QuickBooks company, for the "wires are deposited to" choice in Settings. */
export async function listBankAccounts(deps?: QboDeps): Promise<Array<{ id: string; name: string; currency: string | null }>> {
  const rows = await qboQueryEntities("Account", "AccountType = 'Bank' AND Active = true", deps);
  return rows.map((a: any) => ({ id: String(a.Id), name: String(a.FullyQualifiedName ?? a.Name ?? a.Id), currency: a.CurrencyRef?.value ?? null }));
}

/** The QuickBooks customer for this file: matched by company name, then email; created when neither matches. */
export async function findOrCreateCustomer(company: string | null, email: string | null, person: string | null, applicationId: string, deps?: QboDeps): Promise<string> {
  if (company) {
    const byName = await qboQueryEntities("Customer", "DisplayName = " + qboQuote(company), deps);
    if (byName[0]?.Id) return String(byName[0].Id);
  }
  if (email) {
    const byEmail = await qboQueryEntities("Customer", "PrimaryEmailAddr = " + qboQuote(email), deps);
    if (byEmail[0]?.Id) return String(byEmail[0].Id);
  }
  const display = (company ?? person ?? email ?? "Boreal client " + applicationId.slice(-6)).slice(0, 100);
  const body: Record<string, unknown> = { DisplayName: display, ...(company ? { CompanyName: company.slice(0, 100) } : {}), ...(email ? { PrimaryEmailAddr: { Address: email } } : {}) };
  try {
    const out = await qboRequest("POST", "customer", body, deps);
    return String(out.Customer.Id);
  } catch (err) {
    // DisplayName must be unique across customers, vendors and employees: a vendor with the same name blocks it.
    if (!(err instanceof QboError) || !/duplicate/i.test(err.message)) throw err;
    const out = await qboRequest("POST", "customer", { ...body, DisplayName: (display.slice(0, 85) + " (Boreal " + applicationId.slice(-6) + ")") }, deps);
    return String(out.Customer.Id);
  }
}

/** The service item the fee lines use ("Broker fee"), created once against the first income account. */
export async function feeItemId(realmId: string, deps?: QboDeps): Promise<string> {
  const cached = await settingValue(ITEM_SETTING, deps);
  if (cached && cached.startsWith(realmId + ":")) return cached.slice(realmId.length + 1);
  const found = await qboQueryEntities("Item", "Name = " + qboQuote(FEE_ITEM_NAME), deps);
  let id = found[0]?.Id ? String(found[0].Id) : null;
  if (!id) {
    const accounts = await qboQueryEntities("Account", "AccountType = 'Income'", deps);
    if (!accounts[0]?.Id) throw new QboError("QuickBooks has no income account for the fee item", 0, "no_income_account");
    const out = await qboRequest("POST", "item", { Name: FEE_ITEM_NAME, Type: "Service", IncomeAccountRef: { value: String(accounts[0].Id) } }, deps);
    id = String(out.Item.Id);
  }
  await saveSetting(ITEM_SETTING, realmId + ":" + id, deps);
  return id;
}

function invoiceLine(amount: number, description: string, itemId: string, taxCode: string | null): Record<string, unknown> {
  return {
    DetailType: "SalesItemLineDetail",
    Amount: amount,
    Description: description,
    SalesItemLineDetail: { ItemRef: { value: itemId }, Qty: 1, UnitPrice: amount, ...(taxCode ? { TaxCodeRef: { value: taxCode } } : {}) },
  };
}

const KIND_LABEL: Record<string, string> = { client_fee: "Broker fee", setup_fee: "Set-up fee" };

/**
 * Whether the lender on this file has a signed broker agreement: true, false, or null when the lender is not known.
 * The close's lender wins, then the application's, then a lender whose name matches the close or the offer.
 */
export async function lenderHasBrokerAgreement(db: Q, applicationId: string, over?: { lenderId?: string | null; lenderName?: string | null }): Promise<{ has: boolean | null; lenderName: string | null }> {
  const r = await db.query(
    `SELECT l.has_broker_agreement, l.name
       FROM lenders l
      WHERE l.id::text = COALESCE($2::text,
              (SELECT c.lender_id::text FROM deal_closes c WHERE c.application_id = $1 LIMIT 1),
              (SELECT a.lender_id::text FROM applications a WHERE a.id::text = $1 LIMIT 1))
         OR (COALESCE($2::text,
              (SELECT c.lender_id::text FROM deal_closes c WHERE c.application_id = $1 LIMIT 1),
              (SELECT a.lender_id::text FROM applications a WHERE a.id::text = $1 LIMIT 1)) IS NULL
             AND lower(btrim(l.name)) = lower(btrim(COALESCE($3::text,
              (SELECT c.lender_name FROM deal_closes c WHERE c.application_id = $1 LIMIT 1),
              (SELECT o.lender_name FROM offers o WHERE o.application_id::text = $1 AND COALESCE(o.is_archived, false) = false
                ORDER BY (o.status = 'accepted') DESC, o.updated_at DESC LIMIT 1), ''))))
      LIMIT 1`,
    [applicationId, over?.lenderId ?? null, over?.lenderName ?? null],
  );
  const row = r.rows[0];
  if (!row) return { has: null, lenderName: over?.lenderName ?? null };
  return { has: row.has_broker_agreement === true, lenderName: row.name ?? null };
}

/** What the client owes Boreal on this file: the close's client fee lines, else a signed media fee agreement's terms. */
export async function clientFeeLines(db: Q, app: AppRow, agreement: AgreementRow | null): Promise<{ lines: FeeLine[]; source: "close" | "agreement" | null; currency: string | null }> {
  const close = (await db.query(`SELECT id::text AS id, currency, funded_amount FROM deal_closes WHERE application_id = $1 LIMIT 1`, [app.id])).rows[0] ?? null;
  if (close) {
    const rows = (await db.query(
      `SELECT id::text AS id, kind, description, expected_amount FROM deal_revenue_lines
        WHERE close_id = $1::uuid AND kind = ANY($2::text[]) AND status IN ('expected', 'received') ORDER BY created_at`,
      [close.id, [...CLIENT_KINDS]],
    )).rows;
    const lines = rows
      .map((l: any) => ({ id: String(l.id), description: s(l.description) ?? KIND_LABEL[l.kind] ?? "Broker fee", amount: round2(num(l.expected_amount) ?? 0) }))
      .filter((l: FeeLine) => l.amount > 0);
    if (lines.length) return { lines, source: "close", currency: s(close.currency) };
  }
  if (agreement?.status === "signed") {
    const terms: FeeTerms = { percent: num(agreement.fee_percent), fixed: num(agreement.fee_amount) };
    const amount = feeAmountFor(terms, num(close?.funded_amount) ?? num(app.funded_amount) ?? num(app.requested_amount));
    if (amount !== null && amount > 0) return { lines: [{ id: null, description: feeLineDescription(terms), amount }], source: "agreement", currency: s(close?.currency) };
  }
  return { lines: [], source: null, currency: null };
}

async function loadInputs(applicationId: string, deps?: QboDeps): Promise<{ agreement: AgreementRow | null; app: AppRow | null; row: InvoiceRow | null }> {
  const db = dbOf(deps);
  const [a, b, c] = await Promise.all([
    db.query(`SELECT status, fee_percent, fee_amount, signer_name, signer_email FROM media_fee_agreements WHERE application_id = $1 LIMIT 1`, [applicationId]),
    db.query(
      `SELECT a.id::text AS id, a.name, a.business_legal_name, a.requested_amount, a.funded_amount, a.funded_at, a.pipeline_state, a.metadata,
              a.owner_user_id::text AS owner_user_id, a.silo, ct.email AS contact_email
         FROM applications a LEFT JOIN contacts ct ON ct.id = a.contact_id
        WHERE a.id::text = ($1)::text LIMIT 1`, [applicationId]),
    db.query(`SELECT ${ROW_COLS} FROM qbo_fee_invoices WHERE application_id = $1 LIMIT 1`, [applicationId]),
  ]);
  return { agreement: (a.rows[0] as AgreementRow) ?? null, app: (b.rows[0] as AppRow) ?? null, row: (c.rows[0] as InvoiceRow) ?? null };
}

const ROW_COLS = `application_id, qbo_invoice_id, doc_number, qbo_customer_id, amount, status, qbo_payment_id, sync_state, attempts, last_error, synced_at,
  balance, sent_at, sent_to, reminded_at, overdue_task_at, due_date, paid_at, checked_at`;

export type SyncOutcome = { ok: boolean; action: string; error?: string };

/** Bring QuickBooks in line with the file. Safe to run any number of times. */
export async function syncFeeInvoice(applicationId: string, deps?: QboDeps): Promise<SyncOutcome> {
  if (!qboConfigured(deps?.env)) return { ok: false, action: "not_configured" };
  const db = dbOf(deps);
  // A short lease so the worker, a Retry and a funding hook never work on the same file at once.
  const lease = await db.query(
    `INSERT INTO qbo_fee_invoices (application_id, sync_state, lease_until, created_at, updated_at)
     VALUES ($1, 'queued', now() + make_interval(secs => $2::int), now(), now())
     ON CONFLICT (application_id) DO UPDATE SET lease_until = EXCLUDED.lease_until
      WHERE qbo_fee_invoices.lease_until IS NULL OR qbo_fee_invoices.lease_until < now()
     RETURNING application_id`,
    [applicationId, LEASE_SECONDS],
  );
  if (!lease.rows[0]) return { ok: false, action: "busy" };
  try {
    const outcome = await reconcile(applicationId, deps);
    await db.query(
      `UPDATE qbo_fee_invoices SET sync_state = 'ok', attempts = 0, last_error = $2, lease_until = NULL, updated_at = now() WHERE application_id = $1`,
      [applicationId, outcome.error ?? null],
    );
    return outcome;
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error({ event: "qbo_fee_invoice_sync_failed", applicationId, message, code: err instanceof QboError ? err.code : null });
    await db.query(
      `UPDATE qbo_fee_invoices SET sync_state = 'failed', attempts = attempts + 1, last_error = $2, last_attempt_at = now(), lease_until = NULL,
              next_attempt_at = now() + make_interval(mins => LEAST(360, power(2, LEAST(attempts, 9))::int)), updated_at = now()
        WHERE application_id = $1`,
      [applicationId, message],
    ).catch((e: unknown) => console.error("[quickbooks] could not record the failure", { applicationId, message: (e as Error)?.message }));
    return { ok: false, action: "failed", error: message };
  }
}

function addDays(date: Date, days: number): string {
  return new Date(date.getTime() + days * DAY).toISOString().slice(0, 10);
}

async function reconcile(applicationId: string, deps?: QboDeps): Promise<SyncOutcome> {
  const db = dbOf(deps);
  const { agreement, app, row } = await loadInputs(applicationId, deps);
  if (!app) return { ok: true, action: "application_not_found" };
  if (row?.status === "paid") return { ok: true, action: "already_paid" };
  if (!row?.qbo_invoice_id && !isFundedApp(app)) return { ok: true, action: "not_funded" };

  let invoiceId = row?.qbo_invoice_id ?? null;
  let action = "unchanged";
  const settings = await getInvoiceSettings(deps);
  const who = clientOf(app, agreement);

  if (!invoiceId) {
    const fee = await clientFeeLines(db, app, agreement);
    if (!fee.lines.length) return { ok: true, action: "no_client_fee" };
    const conn = await getConnection(deps);
    if (!conn) throw new QboError("QuickBooks is not connected", 0, "not_connected");
    const customerId = await findOrCreateCustomer(who.company, who.email, who.person, applicationId, deps);
    const itemId = await feeItemId(conn.realm_id, deps);
    const due = addDays(new Date(), settings.dueDays);
    const created = await qboRequest("POST", "invoice", {
      CustomerRef: { value: customerId },
      Line: fee.lines.map((l) => invoiceLine(l.amount, l.description, itemId, settings.taxCode)),
      ...(settings.taxCode ? { GlobalTaxCalculation: "TaxExcluded" } : {}),
      ...(who.email ? { BillEmail: { Address: who.email } } : {}),
      ...(fee.currency && fee.currency !== "CAD" ? { CurrencyRef: { value: fee.currency } } : {}),
      DueDate: due,
      ...(settings.wireInstructions ? { CustomerMemo: { value: settings.wireInstructions.slice(0, 1000) } } : {}),
      PrivateNote: "Boreal Financial application " + applicationId + " - client fee (" + (fee.source === "close" ? "from the close" : "media fee agreement") + ")",
    }, deps, { requestid: ("bf-fee-inv-" + applicationId).slice(0, 50) });
    invoiceId = String(created.Invoice.Id);
    const total = round2(num(created.Invoice.TotalAmt) ?? fee.lines.reduce((a, l) => a + l.amount, 0));
    await db.query(
      `UPDATE qbo_fee_invoices SET qbo_invoice_id = $2, doc_number = $3, qbo_customer_id = $4, amount = $5, balance = $5, status = 'open', due_date = $6::date,
              checked_at = now(), synced_at = now(), updated_at = now()
        WHERE application_id = $1`,
      [applicationId, invoiceId, created.Invoice.DocNumber ?? null, customerId, total, due],
    );
    console.info({ event: "qbo_fee_invoice_created", applicationId, invoiceId, amount: total, source: fee.source });
    action = "invoice_created";
  }

  // Send it (QuickBooks emails the client). No address: say so on the file instead of failing over and over.
  const current = (await db.query(`SELECT ${ROW_COLS} FROM qbo_fee_invoices WHERE application_id = $1 LIMIT 1`, [applicationId])).rows[0] as InvoiceRow;
  let note: string | undefined;
  if (!current?.sent_at) {
    if (!who.email) {
      note = "The invoice is in QuickBooks but was not emailed: the file has no client email address.";
    } else {
      await qboRequest("POST", "invoice/" + encodeURIComponent(invoiceId) + "/send", undefined, deps, { sendTo: who.email });
      await db.query(`UPDATE qbo_fee_invoices SET sent_at = now(), sent_to = $2, updated_at = now() WHERE application_id = $1`, [applicationId, who.email]);
      console.info({ event: "qbo_fee_invoice_sent", applicationId, invoiceId });
      action = action === "invoice_created" ? "invoice_sent" : "sent";
    }
  }

  // Read the balance back: a payment recorded in QuickBooks (or the wire button) closes it.
  const invoice = (await qboRequest("GET", "invoice/" + encodeURIComponent(invoiceId), undefined, deps)).Invoice;
  const balance = round2(num(invoice?.Balance) ?? num(current?.balance) ?? 0);
  if (balance <= 0) {
    await markPaid(db, applicationId);
    console.info({ event: "qbo_fee_invoice_paid", applicationId, invoiceId });
    return { ok: true, action: "paid" };
  }
  await db.query(`UPDATE qbo_fee_invoices SET balance = $2, checked_at = now(), synced_at = now(), updated_at = now() WHERE application_id = $1`, [applicationId, balance]);

  // Unpaid: send it again after a week; after two weeks the file's owner gets a task.
  const sentAt = current?.sent_at ? new Date(current.sent_at as string).getTime() : null;
  if (sentAt && !current?.reminded_at && Date.now() - sentAt >= REMIND_AFTER_DAYS * DAY && who.email) {
    await qboRequest("POST", "invoice/" + encodeURIComponent(invoiceId) + "/send", undefined, deps, { sendTo: who.email });
    await db.query(`UPDATE qbo_fee_invoices SET reminded_at = now(), updated_at = now() WHERE application_id = $1`, [applicationId]);
    console.info({ event: "qbo_fee_invoice_reminded", applicationId, invoiceId });
    action = "reminded";
  }
  if (sentAt && !current?.overdue_task_at && Date.now() - sentAt >= TASK_AFTER_DAYS * DAY) {
    await db.query(
      `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, source)
       VALUES ($1, $2, $3, 'CALL', 'HIGH', now(), COALESCE($4::uuid,
               (SELECT id FROM users WHERE active = true AND role = 'Admin' ORDER BY created_at ASC LIMIT 1)), 'WORKFLOW')`,
      [app.silo ?? "BF", ("Unpaid broker fee: " + (who.company ?? app.name ?? "client")).slice(0, 200),
        "QuickBooks invoice " + (current?.doc_number ?? invoiceId) + " has $" + balance.toFixed(2) + " unpaid, " + TASK_AFTER_DAYS + " days after it was emailed. Call the client about the wire.",
        app.owner_user_id ?? null],
    );
    await db.query(`UPDATE qbo_fee_invoices SET overdue_task_at = now(), updated_at = now() WHERE application_id = $1`, [applicationId]);
    action = "overdue_task";
  }
  return { ok: true, action, ...(note ? { error: note } : {}) };
}

/** The invoice is paid in full: the row and the close's client fee lines still expected. */
async function markPaid(db: Q, applicationId: string): Promise<void> {
  await db.query(
    `UPDATE qbo_fee_invoices SET status = 'paid', balance = 0, paid_at = COALESCE(paid_at, now()), checked_at = now(), synced_at = now(), updated_at = now()
      WHERE application_id = $1`, [applicationId]);
  await db.query(
    `UPDATE deal_revenue_lines SET received_amount = expected_amount, received_on = (now() AT TIME ZONE 'America/Regina')::date, status = 'received', updated_at = now()
      WHERE application_id = $1 AND kind = ANY($2::text[]) AND status = 'expected'`,
    [applicationId, [...CLIENT_KINDS]],
  );
}

/**
 * A wire received for this file's invoice: records a QuickBooks payment against it (deposited to the account chosen in
 * Settings, else Undeposited Funds), then reads the balance back. Returns null when there is no open invoice to pay.
 */
export async function recordWirePayment(applicationId: string, amount: number, on: string, reference: string | null, deps?: QboDeps): Promise<{ paymentId: string; balance: number } | null> {
  if (!qboConfigured(deps?.env)) return null;
  const db = dbOf(deps);
  const row = (await db.query(`SELECT ${ROW_COLS} FROM qbo_fee_invoices WHERE application_id = $1 LIMIT 1`, [applicationId])).rows[0] as InvoiceRow | undefined;
  if (!row?.qbo_invoice_id || row.status !== "open") return null;
  const settings = await getInvoiceSettings(deps);
  const key = createHash("sha256").update([applicationId, amount.toFixed(2), on, reference ?? ""].join("|")).digest("hex").slice(0, 38);
  const paid = await qboRequest("POST", "payment", {
    CustomerRef: { value: String(row.qbo_customer_id) },
    TotalAmt: round2(amount),
    TxnDate: on,
    ...(reference ? { PaymentRefNum: reference.slice(0, 21) } : {}),
    ...(settings.depositAccountId ? { DepositToAccountRef: { value: settings.depositAccountId } } : {}),
    Line: [{ Amount: round2(amount), LinkedTxn: [{ TxnId: row.qbo_invoice_id, TxnType: "Invoice" }] }],
    PrivateNote: "Boreal Financial: wire received for application " + applicationId,
  }, deps, { requestid: "bf-wire-" + key });
  const paymentId = String(paid.Payment.Id);
  const invoice = (await qboRequest("GET", "invoice/" + encodeURIComponent(row.qbo_invoice_id), undefined, deps)).Invoice;
  const balance = round2(num(invoice?.Balance) ?? Math.max(0, (num(row.balance) ?? num(row.amount) ?? 0) - amount));
  await db.query(
    `UPDATE qbo_fee_invoices SET qbo_payment_id = $2, balance = $3, checked_at = now(), synced_at = now(), updated_at = now() WHERE application_id = $1`,
    [applicationId, paymentId, balance]);
  if (balance <= 0) await markPaid(db, applicationId);
  console.info({ event: "qbo_fee_wire_recorded", applicationId, paymentId, amount, balance });
  return { paymentId, balance };
}

/** Worker step 1: queue newly funded files with a client fee, and open invoices due a balance check. */
export async function discoverWork(deps?: QboDeps): Promise<number> {
  const db = dbOf(deps);
  // Only files funded since QuickBooks was first connected: older fees were invoiced by hand.
  const funded = await db.query(
    `INSERT INTO qbo_fee_invoices (application_id, sync_state, next_attempt_at, created_at, updated_at)
     SELECT a.id::text, 'queued', now(), now(), now()
       FROM applications a
       JOIN qbo_connections c ON c.id = 'company'
      WHERE a.pipeline_state = 'Funded' AND COALESCE(a.funded_at, a.updated_at) >= COALESCE(c.first_connected_at, c.connected_at)
        AND (EXISTS (SELECT 1 FROM deal_revenue_lines l WHERE l.application_id = a.id::text AND l.kind = ANY($1::text[]) AND l.status IN ('expected', 'received') AND COALESCE(l.expected_amount, 0) > 0)
             OR EXISTS (SELECT 1 FROM media_fee_agreements m WHERE m.application_id = a.id::text AND m.status = 'signed'))
      LIMIT 50
     ON CONFLICT (application_id) DO UPDATE SET sync_state = 'queued', next_attempt_at = now(), updated_at = now()
      WHERE qbo_fee_invoices.qbo_invoice_id IS NULL AND qbo_fee_invoices.status = 'pending' AND qbo_fee_invoices.sync_state = 'ok'
     RETURNING application_id`,
    [[...CLIENT_KINDS]],
  );
  const open = await db.query(
    `UPDATE qbo_fee_invoices SET sync_state = 'queued', next_attempt_at = now(), updated_at = now()
      WHERE status = 'open' AND sync_state = 'ok' AND (checked_at IS NULL OR checked_at < now() - make_interval(mins => $1::int))
     RETURNING application_id`,
    [CHECK_EVERY_MINUTES],
  );
  return (funded.rows?.length ?? 0) + (open.rows?.length ?? 0);
}

/** One worker tick: discover, then sync what is due (a few at a time). */
export async function runFeeInvoiceTick(deps?: QboDeps, batch = 10): Promise<{ queued: number; synced: number; failed: number }> {
  const out = { queued: 0, synced: 0, failed: 0 };
  if (!qboConfigured(deps?.env)) return out;
  if (!(await getConnection(deps))) return out;
  out.queued = await discoverWork(deps);
  const due = await dbOf(deps).query(
    `SELECT application_id FROM qbo_fee_invoices
      WHERE sync_state IN ('queued', 'failed') AND attempts < $1 AND next_attempt_at <= now()
      ORDER BY next_attempt_at ASC LIMIT $2`,
    [MAX_ATTEMPTS, batch],
  );
  for (const r of due.rows) {
    const res = await syncFeeInvoice(String(r.application_id), deps);
    if (res.ok) out.synced++;
    else if (res.action === "failed") out.failed++;
  }
  return out;
}

export type InvoiceView = {
  qboInvoiceId: string | null; docNumber: string | null; amount: number | null; balance: number | null; status: "pending" | "open" | "paid";
  syncState: string; lastError: string | null; attempts: number; syncedAt: string | null; url: string | null;
  sentAt: string | null; sentTo: string | null; dueDate: string | null; paidAt: string | null; overdue: boolean;
};

const isoOf = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

export function invoiceView(row: InvoiceRow | null, env?: Record<string, string | undefined>): InvoiceView | null {
  if (!row) return null;
  const status = row.status === "paid" ? "paid" : row.status === "open" ? "open" : "pending";
  const due = row.due_date ? String(row.due_date instanceof Date ? (row.due_date as Date).toISOString() : row.due_date).slice(0, 10) : null;
  return {
    qboInvoiceId: row.qbo_invoice_id, docNumber: row.doc_number, amount: num(row.amount), balance: num(row.balance), status,
    syncState: row.sync_state, lastError: row.last_error, attempts: Number(row.attempts ?? 0),
    syncedAt: isoOf(row.synced_at), url: row.qbo_invoice_id ? qboInvoiceUrl(row.qbo_invoice_id, env) : null,
    sentAt: isoOf(row.sent_at), sentTo: row.sent_to ?? null, dueDate: due, paidAt: isoOf(row.paid_at),
    overdue: status === "open" && Boolean(due) && due! < new Date().toISOString().slice(0, 10),
  };
}

export async function getInvoiceRow(applicationId: string, deps?: QboDeps): Promise<InvoiceRow | null> {
  const r = await dbOf(deps).query(`SELECT ${ROW_COLS} FROM qbo_fee_invoices WHERE application_id = $1 LIMIT 1`, [applicationId]);
  return (r.rows[0] as InvoiceRow) ?? null;
}
