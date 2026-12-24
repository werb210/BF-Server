// BF_SERVER_LENDER_FILE_STATUS_v1
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

const h = vi.hoisted(() => ({ query: vi.fn(), notify: vi.fn(async () => ({ channel: "push" })) }));
vi.mock("../../db.js", async () => ({ ...(await vi.importActual<any>("../../db.js")), pool: { query: h.query } }));
vi.mock("../../services/notifications/notifyClient.js", () => ({ notifyClient: h.notify }));

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-long-enough";
const token = () => jwt.sign({ role: "Lender", lenderId: "L1" }, process.env.JWT_SECRET!, { algorithm: "HS256" });
async function app() {
  const { default: r } = await import("../lenderFiles.js");
  const a = express(); a.use(express.json()); a.use("/api/lender-files", r); return a;
}

beforeEach(() => { h.query.mockReset(); h.notify.mockClear(); });

describe("lender file status", () => {
  it("lists only files sent to this lender, with a plain stage", async () => {
    h.query.mockResolvedValue({ rows: [{ application_id: "a1", business_name: "Acme", requested_amount: "250000", product_category: "TERM", pipeline_state: "Off to Lender", sent_at: "2026-12-20", offered: false, declined: false, open_requests: 0 }] });
    const res = await request(await app()).get("/api/lender-files/mine").set("Authorization", `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body.files[0]).toMatchObject({ applicationId: "a1", businessName: "Acme", requestedAmount: 250000, stage: "With you" });
    expect(h.query.mock.calls[0]![1]).toEqual(["L1"]);
    expect(JSON.stringify(res.body)).not.toMatch(/phone|email/i);
  });
  it("a request adds the documents to the client's list, tells the client and gives the owner a task", async () => {
    h.query.mockImplementation(async (sql: string) => sql.includes("FROM lender_submissions s JOIN applications a ON a.id = s.application_id\n       LEFT JOIN")
      ? { rows: [{ id: "a1", name: "Acme", owner: null, silo: "BF", phone: "+15875550100", lender_name: "Northwind" }] } : { rows: [] });
    const res = await request(await app()).post("/api/lender-files/a1/request-info").set("Authorization", `Bearer ${token()}`)
      .send({ documents: ["bank_statements", "bogus"], note: "Need Q3 too" });
    expect(res.body).toEqual({ ok: true, clientTold: true });
    const sqls = h.query.mock.calls.map((c) => String(c[0]));
    expect(sqls.filter((s) => s.includes("INSERT INTO application_required_documents"))).toHaveLength(1);
    expect(sqls.some((s) => s.includes("INSERT INTO tasks"))).toBe(true);
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("Bank statements") }));
  });
  it("refuses a file that was not sent to this lender, and an empty request", async () => {
    h.query.mockResolvedValue({ rows: [] });
    const a = await app();
    expect((await request(a).post("/api/lender-files/zz/request-info").set("Authorization", `Bearer ${token()}`).send({ note: "x" })).status).toBe(404);
    expect((await request(a).post("/api/lender-files/zz/request-info").set("Authorization", `Bearer ${token()}`).send({})).status).toBe(400);
    expect((await request(a).get("/api/lender-files/mine")).status).toBe(401);
  });
});
