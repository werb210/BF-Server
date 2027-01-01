// BF_SERVER_v852_CALC_QBO / BF_SERVER_QBO_CLIENT_INVOICE_v1 - QuickBooks client fee invoices against real Postgres (baseline +
// the migrations), with Intuit faked: tokens stored encrypted and renewed with rotation; the broker agreement read from the
// lender; nothing before Funded; at funding one invoice from the close's client fee lines, emailed; a failure with backoff;
// the hourly balance check; a wire recorded as a payment marks the invoice and the fee lines paid.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { rerunMigration } from "./helpers/rerunMigration.js"; // BF_SERVER_v886_MIGRATION_RERUN
import { getInvoiceRow, lenderHasBrokerAgreement, recordWirePayment, runFeeInvoiceTick, syncFeeInvoice } from "../services/quickbooks/feeInvoices.js";
import { exchangeCodeAndConnect, accessToken, getConnection } from "../services/quickbooks/qboClient.js";
import { decryptToken } from "../services/quickbooks/qboCrypto.js";
import { QBO_ENV, fakeIntuit } from "../services/quickbooks/__tests__/qboFixtures.js";

const MIGRATIONS = ["migrations/2026_10_23_v852_calc_qbo.sql", "migrations/2027_01_01_qbo_client_invoice.sql"];
const APP = randomUUID();
const OTHER = randomUUID();
const LENDER = randomUUID();
const db = { query: (sql: string, params?: unknown[]) => pool.query(sql, params as any[]) };
const deps = (intuit: ReturnType<typeof fakeIntuit>) => ({ db, fetchImpl: intuit.fetchImpl as any, env: QBO_ENV });

describe("QuickBooks client fee invoices (real Postgres)", () => {
  beforeAll(async () => {
    for (const m of MIGRATIONS) {
      await rerunMigration(pool, readFileSync(m, "utf8"));
      await rerunMigration(pool, readFileSync(m, "utf8")); // safe to run again
    }
    await pool.query(`DELETE FROM qbo_connections`);
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await pool.query(
      `INSERT INTO lenders (id, name, country, active, status, has_broker_agreement) VALUES ($1, 'Bondit Media QBO Test', 'US', true, 'ACTIVE', false)`, [LENDER]);
    for (const id of [APP, OTHER]) {
      await pool.query(
        `INSERT INTO applications (id, name, created_at, updated_at, pipeline_state, status, source, silo, requested_amount, lender_id, metadata)
         VALUES ($1, 'Voss Events', now(), now(), 'Offer', 'RECEIVED', 'test', 'BF', 500000, $2, $3::jsonb)`,
        [id, LENDER, JSON.stringify({ business: { legalName: "Voss Events, Inc." }, applicant: { email: "brandon@voss.example" } })],
      );
    }
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM deal_revenue_lines WHERE application_id = ANY($1::text[])`, [[APP, OTHER]]);
    await pool.query(`DELETE FROM deal_closes WHERE application_id = ANY($1::text[])`, [[APP, OTHER]]);
    await pool.query(`DELETE FROM qbo_fee_invoices WHERE application_id = ANY($1::text[])`, [[APP, OTHER]]);
    await pool.query(`DELETE FROM applications WHERE id = ANY($1::text[])`, [[APP, OTHER]]);
    await pool.query(`DELETE FROM lenders WHERE id = $1`, [LENDER]);
    await pool.query(`DELETE FROM qbo_connections`);
    await pool.query(`DELETE FROM settings WHERE key LIKE 'quickbooks.%'`);
    vi.restoreAllMocks();
  });

  it("connects: tokens stored encrypted, renewed with the rotated refresh token", async () => {
    const intuit = fakeIntuit([(c) => (c.url.startsWith("https://oauth.platform.intuit.com/") && c.body?.grant_type === "authorization_code"
      ? { body: { access_token: "acc-1", refresh_token: "ref-1", expires_in: 3600, x_refresh_token_expires_in: 8640000 } } : undefined)]);
    await exchangeCodeAndConnect("code-1", "9341452", "00000000-0000-4000-8000-0000000000a1", deps(intuit));
    const conn = (await getConnection({ db }))!;
    expect(conn.realm_id).toBe("9341452");
    expect(conn.refresh_token_enc).not.toContain("ref-1");
    expect(decryptToken(conn.refresh_token_enc, QBO_ENV)).toBe("ref-1");
    // about to expire: the next use renews it and stores Intuit's new (rotated) refresh token
    await pool.query(`UPDATE qbo_connections SET access_expires_at = now() + interval '1 minute'`);
    const tok = await accessToken(deps(fakeIntuit()));
    expect(tok.token).toBe("access-2");
    expect(decryptToken((await getConnection({ db }))!.refresh_token_enc, QBO_ENV)).toBe("refresh-2");
  });

  it("reads the broker agreement from the file's lender, or by the lender's name", async () => {
    expect(await lenderHasBrokerAgreement(db as any, APP)).toEqual({ has: false, lenderName: "Bondit Media QBO Test" });
    await pool.query(`UPDATE applications SET lender_id = NULL WHERE id = $1`, [OTHER]);
    expect((await lenderHasBrokerAgreement(db as any, OTHER)).has).toBeNull();
    expect(await lenderHasBrokerAgreement(db as any, OTHER, { lenderName: "  bondit media qbo test " })).toEqual({ has: false, lenderName: "Bondit Media QBO Test" });
  });

  it("nothing is invoiced before the file is Funded; at funding the worker invoices and emails the close's client fee", async () => {
    await pool.query(`INSERT INTO settings (key, value, updated_at) VALUES ('quickbooks.wire_instructions', 'Wire to Boreal Financial.', now()), ('quickbooks.due_days', '10', now())`);
    const close = (await pool.query(
      `INSERT INTO deal_closes (application_id, closed_on, currency, funded_amount, lender_id, lender_name) VALUES ($1, '2027-01-15', 'CAD', 1040000, $2, 'Bondit Media QBO Test') RETURNING id`,
      [APP, LENDER])).rows[0].id;
    await pool.query(
      `INSERT INTO deal_revenue_lines (close_id, application_id, kind, description, basis, percent, expected_amount) VALUES
         ($1, $2, 'client_fee', 'Broker fee (2% of funding)', 'percent', 2, 20800), ($1, $2, 'lender_commission', 'Lender commission', 'flat', null, 5000)`,
      [close, APP]);

    let intuit = fakeIntuit();
    expect(await runFeeInvoiceTick(deps(intuit))).toEqual({ queued: 0, synced: 0, failed: 0 });
    expect(await getInvoiceRow(APP, { db })).toBeNull();

    // QuickBooks is down the first time: recorded with backoff.
    await pool.query(`UPDATE applications SET pipeline_state = 'Funded', funded_at = now() + interval '1 second' WHERE id = $1`, [APP]);
    await new Promise((r) => setTimeout(r, 1100));
    intuit = fakeIntuit([(c) => (c.method === "POST" && c.path.endsWith("/invoice") ? { status: 503, body: { Fault: { Error: [{ Message: "Service unavailable", code: "503" }] } } } : undefined)]);
    expect(await runFeeInvoiceTick(deps(intuit))).toMatchObject({ queued: 1, failed: 1 });
    const failed = (await pool.query(`SELECT sync_state, attempts, next_attempt_at > now() AS later, last_error FROM qbo_fee_invoices WHERE application_id = $1`, [APP])).rows[0];
    expect(failed).toMatchObject({ sync_state: "failed", attempts: 1, later: true });

    intuit = fakeIntuit();
    expect(await syncFeeInvoice(APP, deps(intuit))).toEqual({ ok: true, action: "invoice_sent" });
    const invoice = intuit.calls.find((c) => c.method === "POST" && c.path.endsWith("/invoice"))!;
    expect(invoice.body.Line.map((l: any) => [l.Description, l.Amount])).toEqual([["Broker fee (2% of funding)", 20800]]);
    expect(invoice.body.CustomerMemo).toEqual({ value: "Wire to Boreal Financial." });
    const row = (await getInvoiceRow(APP, { db }))!;
    expect(row).toMatchObject({ qbo_invoice_id: "130", status: "open", sync_state: "ok", sent_to: "brandon@voss.example" });
    expect(Number(row.amount)).toBe(20800);
    expect(row.sent_at).toBeTruthy();

    // Checked just now: the next tick leaves it alone and calls nobody.
    const again = fakeIntuit();
    expect(await runFeeInvoiceTick(deps(again))).toEqual({ queued: 0, synced: 0, failed: 0 });
    expect(again.calls).toHaveLength(0);
  });

  it("an hour later a part payment made in QuickBooks reads back as the balance; a wire from the portal pays it off", async () => {
    await pool.query(`UPDATE qbo_fee_invoices SET checked_at = now() - interval '2 hours' WHERE application_id = $1`, [APP]);
    let intuit = fakeIntuit([(c) => (c.method === "GET" && /\/invoice\/130$/.test(c.path) ? { body: { Invoice: { Id: "130", Balance: 800 } } } : undefined)]);
    expect(await runFeeInvoiceTick(deps(intuit))).toMatchObject({ queued: 1, synced: 1 });
    expect(Number((await getInvoiceRow(APP, { db }))!.balance)).toBe(800);

    intuit = fakeIntuit([(c) => (c.method === "GET" && /\/invoice\/130$/.test(c.path) ? { body: { Invoice: { Id: "130", Balance: 0 } } } : undefined)]);
    expect(await recordWirePayment(APP, 800, "2027-01-20", "WIRE 1", deps(intuit))).toEqual({ paymentId: "200", balance: 0 });
    const row = (await getInvoiceRow(APP, { db }))!;
    expect(row.status).toBe("paid");
    expect(row.paid_at).toBeTruthy();
    const lines = (await pool.query(`SELECT kind, status, received_amount::float8 AS received FROM deal_revenue_lines WHERE application_id = $1 ORDER BY kind`, [APP])).rows;
    expect(lines).toEqual([{ kind: "client_fee", status: "received", received: 20800 }, { kind: "lender_commission", status: "expected", received: null }]);
    expect(await recordWirePayment(APP, 1, "2027-01-21", null, deps(fakeIntuit()))).toBeNull();
  });
});
