// BF_SERVER_QBO_CLIENT_INVOICE_v1 - closing a deal whose lender has no signed broker agreement needs the client's fee (the
// client pays Boreal directly, suggested at 2%), and "Mark received" on a client fee line records the wire in QuickBooks
// first. The database is faked by SQL content; the QuickBooks payment call is mocked.
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerBySql, callsMatching, type SqlRule } from "./helpers/answerBySql.js";

const { queryMock, wireMock } = vi.hoisted(() => ({ queryMock: vi.fn(), wireMock: vi.fn() }));
vi.mock("../db", async () => {
  const actual = await vi.importActual<typeof import("../db.js")>("../db");
  return { ...actual, pool: { query: queryMock }, runQuery: queryMock, dbQuery: queryMock, query: queryMock };
});
vi.mock("../activeContracts/repo.js", () => ({ createContractFromApplication: vi.fn(async () => null) }));
vi.mock("../services/quickbooks/feeInvoices.js", async () => {
  const actual = await vi.importActual<typeof import("../services/quickbooks/feeInvoices.js")>("../services/quickbooks/feeInvoices.js");
  return { ...actual, recordWirePayment: wireMock };
});

const APP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const BROKER = "00000000-0000-4000-8000-0000000000b1";
const sign = (sub: string, role: string) => jwt.sign({ sub, id: sub, role, tokenVersion: 0, tv: 0 }, process.env.JWT_SECRET as string);
const auth = () => `Bearer ${sign(BROKER, "Staff")}`;
async function app() {
  const deals = (await import("../routes/deals.js")).default;
  const { errorHandler } = await import("../middleware/errors.js");
  const a = express(); a.use(express.json()); a.use("/api/deals", deals); a.use(errorHandler);
  return a;
}
function db(lender: { has_broker_agreement: boolean; name: string } | null, extra: SqlRule[] = []) {
  queryMock.mockImplementation(answerBySql([
    ...extra,
    [/SELECT silo, owner_user_id/, { rows: [{ silo: "BF", owner: BROKER }] }],
    [/FROM lenders l/, { rows: lender ? [lender] : [] }],
    [/INSERT INTO deal_closes/, { rows: [{ id: "c1" }] }],
    [/FROM deal_closes WHERE application_id/, { rows: [{ id: "c1", application_id: APP, closed_on: "2027-01-15", funded_amount: 1040000 }] }],
    [/FROM deal_revenue_lines WHERE close_id/, { rows: [] }],
  ]));
}
const close = (lines: unknown[]) => ({ closed_on: "2027-01-15", funded_amount: 1040000, currency: "CAD", lender_name: "Bondit Media", lines });

beforeEach(() => { queryMock.mockReset(); wireMock.mockReset(); });

describe("closing without a broker agreement", () => {
  it("cannot be saved without the client's fee, and says which lender", async () => {
    db({ has_broker_agreement: false, name: "Bondit Media" });
    const res = await request(await app()).put(`/api/deals/applications/${APP}/close`).set("Authorization", auth())
      .send(close([{ kind: "lender_commission", basis: "flat", expected_amount: 5000 }]));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Bondit Media has no signed broker agreement/);
    expect(callsMatching(queryMock, /INSERT INTO deal_closes/)).toHaveLength(0);
  });

  it("saves with a client fee; with a broker agreement no client fee is needed", async () => {
    db({ has_broker_agreement: false, name: "Bondit Media" });
    let res = await request(await app()).put(`/api/deals/applications/${APP}/close`).set("Authorization", auth())
      .send(close([{ kind: "client_fee", basis: "percent", percent: 2 }]));
    expect(res.status).toBe(200);
    expect(callsMatching(queryMock, /INSERT INTO deal_revenue_lines/)[0]![1]).toEqual(["c1", APP, "client_fee", null, "percent", 2, 20800, null, null]);

    db({ has_broker_agreement: true, name: "Bondit Media" });
    res = await request(await app()).put(`/api/deals/applications/${APP}/close`).set("Authorization", auth())
      .send(close([{ kind: "lender_commission", basis: "flat", expected_amount: 5000 }]));
    expect(res.status).toBe(200);
  });

  it("the suggested close starts the client's fee at 2% of the funded amount", async () => {
    const { suggestClose } = await import("../deals/close.js");
    db({ has_broker_agreement: false, name: "Bondit Media" }, [
      [/FROM applications a WHERE a.id::text = \$1/, { rows: [{ id: APP, owner_user_id: BROKER, requested_amount: "500000", lender_id: null, lender_product_id: null }] }],
      [/FROM offers o WHERE o.application_id::text = \$1 AND COALESCE/, { rows: [{ id: "o1", lender_name: "Bondit Media", amount: "1040000", status: "accepted" }] }],
    ]);
    const s = await suggestClose({ query: queryMock } as any, APP);
    expect(s.lines.find((l) => l.kind === "client_fee")).toMatchObject({ description: "Broker fee (2% of funding)", basis: "percent", percent: 2, expected_amount: 20800 });
  });
});

describe("Mark received on the client's fee", () => {
  const lineRows = (kind: string): SqlRule[] => [
    [/SELECT application_id FROM deal_revenue_lines/, { rows: [{ application_id: APP }] }],
    [/SELECT kind FROM deal_revenue_lines/, { rows: [{ kind }] }],
    [/UPDATE deal_revenue_lines SET received_amount = \$2/, { rows: [{ id: "l1", kind, status: "received", received_amount: 20800 }] }],
  ];

  it("records the wire in QuickBooks, then marks the line received", async () => {
    db(null, lineRows("client_fee"));
    wireMock.mockResolvedValue({ paymentId: "200", balance: 0 });
    const res = await request(await app()).post(`/api/deals/lines/l1/received`).set("Authorization", auth())
      .send({ amount: 20800, on: "2027-01-20", reference: "WIRE 889120" });
    expect(res.status).toBe(200);
    expect(wireMock).toHaveBeenCalledWith(APP, 20800, "2027-01-20", "WIRE 889120");
    expect(res.body.quickbooks).toEqual({ paymentId: "200", balance: 0 });
    expect(callsMatching(queryMock, /UPDATE deal_revenue_lines SET received_amount = \$2/)).toHaveLength(1);
  });

  it("when QuickBooks refuses, nothing is marked received and staff are told", async () => {
    db(null, lineRows("client_fee"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    wireMock.mockRejectedValue(new Error("QuickBooks POST payment failed (400): Invalid account"));
    const res = await request(await app()).post(`/api/deals/lines/l1/received`).set("Authorization", auth()).send({ amount: 20800, on: "2027-01-20" });
    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/nothing was marked received/);
    expect(callsMatching(queryMock, /UPDATE deal_revenue_lines SET received_amount = \$2/)).toHaveLength(0);
  });

  it("a lender's commission is not a client payment: QuickBooks is not called", async () => {
    db(null, lineRows("lender_commission"));
    const res = await request(await app()).post(`/api/deals/lines/l1/received`).set("Authorization", auth()).send({ amount: 5000, on: "2027-01-20" });
    expect(res.status).toBe(200);
    expect(wireMock).not.toHaveBeenCalled();
  });
});
