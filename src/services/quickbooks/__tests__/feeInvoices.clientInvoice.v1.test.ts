// BF_SERVER_QBO_CLIENT_INVOICE_v1 - the client fee invoice: nothing before Funded, at funding one invoice from the close's
// client fee lines (or a signed media fee agreement) emailed by QuickBooks with the wire instructions, the balance read
// back, a wire recorded as a payment, the 7-day resend and the 14-day task, failures and backoff, token renewal, the
// worker. The database is faked by SQL content (answerBySql) and Intuit by a fake fetch: nothing reaches the real Intuit.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerBySql, callsMatching, type SqlRule } from "../../../__tests__/helpers/answerBySql.js";
import { APP_ID, QBO_ENV, connectionRow, fakeIntuit } from "./qboFixtures.js";
import { decryptToken, encryptToken } from "../qboCrypto.js";
import {
  backoffMs, enqueueFeeInvoiceSync, feeAmountFor, feeLineDescription, invoiceView, isFundedApp, recordWirePayment, runFeeInvoiceTick, syncFeeInvoice,
} from "../feeInvoices.js";
import { qboApiBase, qboConfigured, qboMissingSettings, qboRedirectUri, qboReturnUrl } from "../qboConfig.js";

const query = vi.fn();
const CLOSE_ID = "9a9a9a9a-1111-4222-8333-000000000001";
const DAY = 86_400_000;

type World = {
  agreement?: Record<string, unknown> | null;
  app?: Record<string, unknown> | null;
  invoice?: Record<string, unknown> | null;
  connection?: Record<string, unknown> | null;
  close?: Record<string, unknown> | null;
  lines?: Array<Record<string, unknown>>;
  settings?: Record<string, string>;
};

const FUNDED_APP = {
  id: APP_ID, name: "Voss Events", business_legal_name: "Voss Events, Inc.", requested_amount: "500000", funded_amount: "1040000",
  funded_at: "2027-01-15T18:00:00Z", pipeline_state: "Funded", metadata: {}, owner_user_id: "00000000-0000-4000-8000-0000000000b2", silo: "BF",
  contact_email: "brandon@voss.example",
};
const OPEN = {
  application_id: APP_ID, qbo_invoice_id: "130", doc_number: "1042", qbo_customer_id: "58", amount: "21300.00", status: "open", qbo_payment_id: null,
  sync_state: "queued", attempts: 0, last_error: null, synced_at: null, balance: "21300.00", sent_at: new Date(Date.now() - DAY).toISOString(),
  sent_to: "brandon@voss.example", reminded_at: null, overdue_task_at: null, due_date: "2027-01-30", paid_at: null, checked_at: null,
};

function world(w: World, extra: SqlRule[] = []) {
  const agreement = w.agreement === undefined ? null : w.agreement;
  const app = w.app === undefined ? FUNDED_APP : w.app;
  const connection = w.connection === undefined ? connectionRow() : w.connection;
  const close = w.close === undefined ? { id: CLOSE_ID, currency: "CAD", funded_amount: "1040000" } : w.close;
  const lines = w.lines ?? [
    { id: "l-1", kind: "client_fee", description: "Broker fee (2% of funding)", expected_amount: "20800.00" },
    { id: "l-2", kind: "setup_fee", description: null, expected_amount: "500" },
  ];
  const settings = w.settings ?? { "quickbooks.wire_instructions": "Wire to Boreal Financial, account on the invoice.", "quickbooks.due_days": "15", "quickbooks.deposit_account": "35" };
  query.mockImplementation(answerBySql([
    ...extra,
    [/FROM media_fee_agreements WHERE application_id/, { rows: agreement ? [agreement] : [] }],
    [/FROM applications a LEFT JOIN contacts ct/, { rows: app ? [app] : [] }],
    [/FROM qbo_fee_invoices WHERE application_id/, { rows: w.invoice ? [w.invoice] : [] }],
    [/FROM qbo_connections WHERE id/, { rows: connection ? [connection] : [] }],
    [/FROM deal_closes WHERE application_id/, { rows: close ? [close] : [] }],
    [/FROM deal_revenue_lines\s+WHERE close_id/, { rows: lines }],
    [/SELECT value FROM settings WHERE key/, (_s: string, p?: unknown[]) => ({ rows: settings[String(p?.[0])] ? [{ value: settings[String(p?.[0])] }] : [] })],
    [/INSERT INTO qbo_fee_invoices \(application_id, sync_state, lease_until/, { rows: [{ application_id: APP_ID }] }],
  ]));
}

const deps = (fetchImpl: any) => ({ db: { query }, fetchImpl, env: QBO_ENV });
const posts = (intuit: ReturnType<typeof fakeIntuit>, re: RegExp) => intuit.calls.filter((c) => c.method === "POST" && re.test(c.path));

beforeEach(() => {
  query.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("settings and fee maths", () => {
  it("is off until all three required settings are set, and names what is missing", () => {
    expect(qboConfigured({})).toBe(false);
    expect(qboMissingSettings({ QBO_CLIENT_ID: "x", QBO_TOKEN_ENCRYPTION_KEY: "short" })).toEqual(["QBO_CLIENT_SECRET", "QBO_TOKEN_ENCRYPTION_KEY"]);
    expect(qboConfigured(QBO_ENV)).toBe(true);
  });

  it("uses the Intuit sandbox unless QBO_ENVIRONMENT=production, and the default callback", () => {
    expect(qboApiBase({})).toBe("https://sandbox-quickbooks.api.intuit.com");
    expect(qboApiBase({ QBO_ENVIRONMENT: "production" })).toBe("https://quickbooks.api.intuit.com");
    expect(qboRedirectUri({})).toBe("https://server.boreal.financial/api/quickbooks/oauth/callback");
    expect(qboReturnUrl("connected", {})).toBe("https://staff.boreal.financial/settings/quickbooks?quickbooks=connected");
  });

  it("encrypts tokens and refuses another key", () => {
    const enc = encryptToken("secret-refresh", QBO_ENV);
    expect(enc).not.toContain("secret-refresh");
    expect(decryptToken(enc, QBO_ENV)).toBe("secret-refresh");
    expect(() => decryptToken(enc, { QBO_TOKEN_ENCRYPTION_KEY: "z".repeat(40) })).toThrow();
  });

  it("2% by default, the agreed percent or fixed fee otherwise; funded means the Funded stage only", () => {
    expect(feeAmountFor({ percent: null, fixed: null }, 250000)).toBe(5000);
    expect(feeAmountFor({ percent: 1.5, fixed: null }, 123456.78)).toBe(1851.85);
    expect(feeAmountFor({ percent: null, fixed: 7500 }, 250000)).toBe(7500);
    expect(feeAmountFor({ percent: null, fixed: null }, null)).toBeNull();
    expect(feeLineDescription({ percent: null, fixed: null })).toBe("Broker fee (2% of funding)");
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(20)).toBe(360 * 60_000);
    expect(isFundedApp({ pipeline_state: "Funded" })).toBe(true);
    expect(isFundedApp({ pipeline_state: "Accepted" })).toBe(false);
    expect(isFundedApp({ pipeline_state: "Offer" })).toBe(false);
  });
});

describe("at funding: one invoice, emailed with the wire instructions", () => {
  it("nothing reaches QuickBooks before the file is Funded", async () => {
    world({ app: { ...FUNDED_APP, pipeline_state: "Accepted" } });
    const intuit = fakeIntuit();
    expect((await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl))).action).toBe("not_funded");
    expect(intuit.calls).toHaveLength(0);
  });

  it("invoices the close's client fee lines, due in 15 days, and QuickBooks emails it to the CRM contact", async () => {
    world({});
    const intuit = fakeIntuit();
    const out = await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl));
    expect(out).toEqual({ ok: true, action: "invoice_sent" });

    const customer = posts(intuit, /\/customer$/)[0]!;
    expect(customer.body).toMatchObject({ DisplayName: "Voss Events, Inc.", PrimaryEmailAddr: { Address: "brandon@voss.example" } });
    const invoice = posts(intuit, /\/invoice$/)[0]!;
    expect(invoice.query.get("requestid")).toBe("bf-fee-inv-" + APP_ID);
    expect(invoice.body.Line.map((l: any) => [l.Description, l.Amount])).toEqual([["Broker fee (2% of funding)", 20800], ["Set-up fee", 500]]);
    expect(invoice.body.BillEmail).toEqual({ Address: "brandon@voss.example" });
    expect(invoice.body.CustomerMemo).toEqual({ value: "Wire to Boreal Financial, account on the invoice." });
    expect(invoice.body.DueDate).toBe(new Date(Date.now() + 15 * DAY).toISOString().slice(0, 10));
    expect(invoice.body.CurrencyRef).toBeUndefined();

    const send = posts(intuit, /\/invoice\/130\/send$/)[0]!;
    expect(send.query.get("sendTo")).toBe("brandon@voss.example");
    const saved = callsMatching(query, /SET qbo_invoice_id = \$2/)[0]![1] as unknown[];
    expect(saved.slice(0, 5)).toEqual([APP_ID, "130", "1042", "58", 20800]);
    expect(callsMatching(query, /SET sent_at = now\(\), sent_to = \$2/)[0]![1]).toEqual([APP_ID, "brandon@voss.example"]);
    // not paid: nothing is recorded as a payment at funding any more
    expect(posts(intuit, /\/payment$/)).toHaveLength(0);
    expect(callsMatching(query, /SET status = 'paid'/)).toHaveLength(0);
  });

  it("a USD close is invoiced in USD", async () => {
    world({ close: { id: CLOSE_ID, currency: "USD", funded_amount: "1040000" } });
    const intuit = fakeIntuit();
    await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl));
    expect(posts(intuit, /\/invoice$/)[0]!.body.CurrencyRef).toEqual({ value: "USD" });
  });

  it("with no fee on the close, a signed media fee agreement invoices its terms on the funded amount", async () => {
    world({ close: null, agreement: { status: "signed", fee_percent: null, fee_amount: null, signer_name: "Brandon Voss", signer_email: "signer@voss.example" } });
    const intuit = fakeIntuit();
    await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl));
    expect(posts(intuit, /\/invoice$/)[0]!.body.Line.map((l: any) => [l.Description, l.Amount])).toEqual([["Broker fee (2% of funding)", 20800]]);
  });

  it("no client fee (the lender pays Boreal): no invoice", async () => {
    world({ lines: [] });
    const intuit = fakeIntuit();
    expect((await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl))).action).toBe("no_client_fee");
    expect(intuit.calls).toHaveLength(0);
  });

  it("no client email: the invoice is made, not sent, and the file says why", async () => {
    world({ app: { ...FUNDED_APP, contact_email: null } });
    const intuit = fakeIntuit();
    const out = await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl));
    expect(out.ok).toBe(true);
    expect(out.error).toMatch(/no client email/);
    expect(posts(intuit, /\/send$/)).toHaveLength(0);
    const ok = callsMatching(query, /SET sync_state = 'ok', attempts = 0, last_error = \$2/)[0]![1] as unknown[];
    expect(ok[1]).toMatch(/was not emailed/);
  });
});

describe("paid, reminders and the wire button", () => {
  it("a payment made in QuickBooks is read back: paid, and the close's fee lines are received", async () => {
    world({ invoice: OPEN });
    const intuit = fakeIntuit([(c) => (c.method === "GET" && /\/invoice\/130$/.test(c.path) ? { body: { Invoice: { Id: "130", Balance: 0, TotalAmt: 21300 } } } : undefined)]);
    expect((await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl))).action).toBe("paid");
    expect(posts(intuit, /./)).toHaveLength(0);
    expect(callsMatching(query, /SET status = 'paid', balance = 0/)).toHaveLength(1);
    const lines = callsMatching(query, /UPDATE deal_revenue_lines SET received_amount = expected_amount/)[0]!;
    expect(lines[1]).toEqual([APP_ID, ["client_fee", "setup_fee"]]);
  });

  it("still unpaid a week after sending: QuickBooks sends it again, once", async () => {
    world({ invoice: { ...OPEN, sent_at: new Date(Date.now() - 8 * DAY).toISOString() } });
    const intuit = fakeIntuit([(c) => (c.method === "GET" && /\/invoice\/130$/.test(c.path) ? { body: { Invoice: { Id: "130", Balance: 21300 } } } : undefined)]);
    expect((await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl))).action).toBe("reminded");
    expect(posts(intuit, /\/invoice\/130\/send$/)).toHaveLength(1);
    expect(callsMatching(query, /SET reminded_at = now\(\)/)).toHaveLength(1);
    expect(callsMatching(query, /INSERT INTO tasks/)).toHaveLength(0);
  });

  it("two weeks unpaid: the file's owner gets a task to call about the wire", async () => {
    world({ invoice: { ...OPEN, sent_at: new Date(Date.now() - 15 * DAY).toISOString(), reminded_at: new Date(Date.now() - 7 * DAY).toISOString() } });
    const intuit = fakeIntuit([(c) => (c.method === "GET" && /\/invoice\/130$/.test(c.path) ? { body: { Invoice: { Id: "130", Balance: 21300 } } } : undefined)]);
    expect((await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl))).action).toBe("overdue_task");
    const task = callsMatching(query, /INSERT INTO tasks/)[0]![1] as unknown[];
    expect(task[0]).toBe("BF");
    expect(task[1]).toBe("Unpaid broker fee: Voss Events, Inc.");
    expect(task[2]).toMatch(/\$21300\.00 unpaid/);
    expect(task[3]).toBe(FUNDED_APP.owner_user_id);
    expect(posts(intuit, /\/send$/)).toHaveLength(0);
  });

  it("a wire recorded from the portal is a QuickBooks payment deposited to the chosen account", async () => {
    world({ invoice: OPEN });
    const intuit = fakeIntuit([(c) => (c.method === "GET" && /\/invoice\/130$/.test(c.path) ? { body: { Invoice: { Id: "130", Balance: 0 } } } : undefined)]);
    const out = await recordWirePayment(APP_ID, 21300, "2027-01-20", "WIRE 889120", deps(intuit.fetchImpl));
    expect(out).toEqual({ paymentId: "200", balance: 0 });
    const pay = posts(intuit, /\/payment$/)[0]!;
    expect(pay.query.get("requestid")).toMatch(/^bf-wire-[0-9a-f]{38}$/);
    expect(pay.body).toMatchObject({
      CustomerRef: { value: "58" }, TotalAmt: 21300, TxnDate: "2027-01-20", PaymentRefNum: "WIRE 889120", DepositToAccountRef: { value: "35" },
      Line: [{ Amount: 21300, LinkedTxn: [{ TxnId: "130", TxnType: "Invoice" }] }],
    });
    expect(callsMatching(query, /SET status = 'paid', balance = 0/)).toHaveLength(1);
  });

  it("a part payment leaves the invoice open with the balance; no open invoice means nothing to record", async () => {
    world({ invoice: OPEN });
    let intuit = fakeIntuit([(c) => (c.method === "GET" && /\/invoice\/130$/.test(c.path) ? { body: { Invoice: { Id: "130", Balance: 11300 } } } : undefined)]);
    expect(await recordWirePayment(APP_ID, 10000, "2027-01-20", null, deps(intuit.fetchImpl))).toEqual({ paymentId: "200", balance: 11300 });
    expect(callsMatching(query, /SET status = 'paid'/)).toHaveLength(0);

    world({ invoice: null });
    intuit = fakeIntuit();
    expect(await recordWirePayment(APP_ID, 10000, "2027-01-20", null, deps(intuit.fetchImpl))).toBeNull();
    expect(intuit.calls).toHaveLength(0);
  });

  it("the portal view says when it was sent, to whom, when it is due and whether it is overdue", () => {
    const v = invoiceView({ ...OPEN, due_date: "2020-01-01" } as any, QBO_ENV)!;
    expect(v).toMatchObject({ status: "open", amount: 21300, balance: 21300, sentTo: "brandon@voss.example", dueDate: "2020-01-01", overdue: true });
    expect(v.url).toBe("https://app.sandbox.qbo.intuit.com/app/invoice?txnId=130");
  });
});

describe("failures, retries and tokens", () => {
  it("a QuickBooks error is logged, counted and retried later with backoff", async () => {
    world({});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const intuit = fakeIntuit([(c) => (c.method === "POST" && c.path.endsWith("/invoice") ? { status: 400, body: { Fault: { Error: [{ Message: "Business Validation Error", Detail: "Make sure all your transactions have a GST/HST rate", code: "6000" }] } } } : undefined)]);
    const out = await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl));
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/GST\/HST/);
    const failed = callsMatching(query, /SET sync_state = 'failed', attempts = attempts \+ 1/);
    expect(failed).toHaveLength(1);
    expect(String(failed[0]![0])).toMatch(/make_interval\(mins => LEAST\(360/);
    expect(err).toHaveBeenCalledWith(expect.objectContaining({ event: "qbo_fee_invoice_sync_failed", applicationId: APP_ID, code: "6000" }));
  });

  it("not connected is a failure to retry, without calling Intuit", async () => {
    world({ connection: null });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const intuit = fakeIntuit();
    expect(await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl))).toMatchObject({ ok: false, action: "failed" });
    expect(intuit.calls).toHaveLength(0);
  });

  it("renews an access token about to expire and stores the rotated refresh token, encrypted", async () => {
    world({ connection: connectionRow({ access_expires_at: new Date(Date.now() + 60_000).toISOString() }) });
    const intuit = fakeIntuit();
    await syncFeeInvoice(APP_ID, deps(intuit.fetchImpl));
    const token = intuit.calls.find((c) => c.url.startsWith("https://oauth.platform.intuit.com/"))!;
    expect(token.body).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1" });
    const saved = callsMatching(query, /UPDATE qbo_connections SET access_token_enc/)[0]![1] as string[];
    expect(decryptToken(saved[1]!, QBO_ENV)).toBe("access-2");
    expect(decryptToken(saved[2]!, QBO_ENV)).toBe("refresh-2");
  });

  it("with QuickBooks not configured nothing is queued, synced or paid", async () => {
    world({});
    await enqueueFeeInvoiceSync(APP_ID, "funded", { db: { query }, env: {} });
    expect((await syncFeeInvoice(APP_ID, { db: { query }, env: {} })).action).toBe("not_configured");
    expect(await runFeeInvoiceTick({ db: { query }, env: {} })).toEqual({ queued: 0, synced: 0, failed: 0 });
    expect(await recordWirePayment(APP_ID, 1, "2027-01-20", null, { db: { query }, env: {} })).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});

describe("worker tick", () => {
  it("queues files funded since QuickBooks was connected and open invoices due a check, then syncs what is due", async () => {
    world({}, [
      [/SELECT application_id FROM qbo_fee_invoices\s+WHERE sync_state IN/, { rows: [{ application_id: APP_ID }] }],
      [/INSERT INTO qbo_fee_invoices \(application_id, sync_state, next_attempt_at, created_at, updated_at\)\s+SELECT/, { rows: [{ application_id: APP_ID }] }],
    ]);
    const intuit = fakeIntuit();
    expect(await runFeeInvoiceTick(deps(intuit.fetchImpl))).toEqual({ queued: 1, synced: 1, failed: 0 });
    const discover = callsMatching(query, /FROM applications a\s+JOIN qbo_connections c/)[0]!;
    expect(String(discover[0])).toMatch(/a.pipeline_state = 'Funded'/);
    expect(String(discover[0])).toMatch(/>= COALESCE\(c.first_connected_at, c.connected_at\)/);
    expect(callsMatching(query, /WHERE status = 'open' AND sync_state = 'ok' AND \(checked_at IS NULL/)[0]![1]).toEqual([60]);
  });

  it("does nothing while QuickBooks is not connected", async () => {
    world({ connection: null });
    const intuit = fakeIntuit();
    expect(await runFeeInvoiceTick(deps(intuit.fetchImpl))).toEqual({ queued: 0, synced: 0, failed: 0 });
    expect(callsMatching(query, /JOIN qbo_connections c/)).toHaveLength(0);
  });
});
