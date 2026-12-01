// BF_SERVER_OUTLOOK_CARD_v1 - the Outlook sidebar card on the real schema.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";

vi.mock("../modules/automation/automationEngine.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitAutomationEvent: vi.fn(async () => undefined),
}));

vi.mock("../services/crm/contactContext.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchBiPerson: vi.fn(async (email: string) => email.startsWith("lender@")
    ? { ok: true, contact: { id: "bi-1", name: "Lena Lender", job_title: "VP Credit", company_name: "Northbank", lifecycle_stage: "lead" },
        applications: [{ id: "a1", business_name: "Widget Co", stage: "quoted", coverage_amount: 500000 }] }
    : null),
}));

const tag = "olk" + Math.floor(Math.random() * 1e9);
async function app() {
  const { default: crm } = await import("../routes/crm.js");
  const a = express(); a.use(express.json()); a.use("/api/crm", crm);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));
  return a;
}

describe("Outlook sidebar card", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active) VALUES ($1, $2, 'Admin', true) ON CONFLICT (id) DO NOTHING`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
    await pool.query(`INSERT INTO companies (id, name, silo, domain) VALUES (gen_random_uuid(), $1, 'BF', $2)`, [`Acme ${tag}`, `${tag}.test`]);
    await pool.query(`INSERT INTO contacts (name, email, silo, job_title) VALUES ($1, $2, 'BF', 'CFO')`, [`Jane ${tag}`, `jane@${tag}.test`]);
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM contacts WHERE name LIKE $1`, [`%${tag}`]).catch((e) => console.warn("cleanup", String(e)));
    await pool.query(`DELETE FROM companies WHERE name LIKE $1`, [`%${tag}`]).catch((e) => console.warn("cleanup", String(e)));
  });

  it("finds the sender's contact with a link into the portal", async () => {
    const r = await request(await app()).get(`/api/crm/outlook-card?email=JANE@${tag}.test`).set("Authorization", bearer("Admin"));
    expect(r.status).toBe(200);
    expect(r.body.contacts).toHaveLength(1);
    expect(r.body.contacts[0]).toMatchObject({ name: `Jane ${tag}`, job_title: "CFO", silo: "BF" });
    expect(r.body.contacts[0].path).toMatch(/^\/crm\/contacts\//);
  });

  it("offers the company on the same domain when the person is not in the CRM", async () => {
    const r = await request(await app()).get(`/api/crm/outlook-card?email=bob@${tag}.test`).set("Authorization", bearer("Admin"));
    expect(r.body.contacts).toHaveLength(0);
    expect(r.body.companies[0]).toMatchObject({ name: `Acme ${tag}` });
  });

  it("adds the BI contact from BI-Server for staff who use BI", async () => {
    const r = await request(await app()).get(`/api/crm/outlook-card?email=lender@${tag}.test`).set("Authorization", bearer("Admin"));
    expect(r.status).toBe(200);
    expect(r.body.contacts).toHaveLength(1);
    expect(r.body.contacts[0]).toMatchObject({ silo: "BI", name: "Lena Lender", job_title: "VP Credit", company: "Northbank", path: "/silo/bi/crm/contacts/bi-1" });
    expect(r.body.contacts[0].applications[0]).toMatchObject({ name: "Widget Co", pipeline_state: "quoted", requested_amount: 500000 });
    expect(r.body.companies).toHaveLength(0);
  });
});
