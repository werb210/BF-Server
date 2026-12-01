// BF_SERVER_CRM_HISTORY_RECYCLE_v1 - field history, the recycle bin and smarter import matching on the real schema.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";

vi.mock("../modules/automation/automationEngine.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitAutomationEvent: vi.fn(async () => undefined),
}));
vi.mock("../modules/o365/contactSync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pushContactToOutlook: vi.fn(async () => undefined),
}));

const tag = "hist" + Math.floor(Math.random() * 1e9);
const company = `Harvest Lending ${tag} Inc.`;

async function app() {
  const { default: crm } = await import("../routes/crm.js");
  const a = express(); a.use(express.json()); a.use("/api/crm", crm);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));
  return a;
}
const asStaff = (r: request.Test) => r.set("Authorization", bearer("Admin")).set("X-Silo", "BF");

describe("CRM field history, recycle bin and import matching", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active, first_name, last_name) VALUES ($1, $2, 'Admin', true, 'Hist', 'Tester') ON CONFLICT (id) DO UPDATE SET first_name = 'Hist', last_name = 'Tester'`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM contacts WHERE company_name ILIKE $1`, [`%${tag}%`]).catch((e) => console.warn("cleanup", String(e)));
    await pool.query(`DELETE FROM companies WHERE name ILIKE $1`, [`%${tag}%`]).catch((e) => console.warn("cleanup", String(e)));
  });

  it("matches a person whose name is typed with a different apostrophe, instead of making a duplicate", async () => {
    const a = await app();
    const first = await asStaff(request(a).post("/api/crm/contacts/import")).send({ rows: [{ name: "Hugh O’Donnell", company_name: company, email: `hodonnell.${tag}@harvest.test` }] });
    expect(first.body).toMatchObject({ created: 1 });
    const again = await asStaff(request(a).post("/api/crm/contacts/import")).send({ rows: [{ name: "Hugh O'Donnell", company_name: `HARVEST LENDING ${tag}`, job_title: "EVP" }] });
    expect(again.body).toMatchObject({ created: 0, updated: 1, matched_by_name: 1 });
    const other = await asStaff(request(a).post("/api/crm/contacts/import")).send({ rows: [{ name: "Hugh ODonnell", company_name: company, email: `hugh.${tag}@harvest.test` }] });
    expect(other.body).toMatchObject({ created: 0, updated: 1 });
    const rows = await pool.query(`SELECT email, secondary_email, job_title FROM contacts WHERE company_name ILIKE $1`, [`%${tag}%`]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ email: `hodonnell.${tag}@harvest.test`, secondary_email: `hugh.${tag}@harvest.test`, job_title: "EVP" });
  });

  it("records who changed which field, and shows it on the contact", async () => {
    const a = await app();
    const c = await pool.query(`SELECT id FROM contacts WHERE company_name ILIKE $1 LIMIT 1`, [`%${tag}%`]);
    const id = c.rows[0].id;
    const p = await asStaff(request(a).patch(`/api/crm/contacts/${id}`)).send({ job_title: "Chief Credit Officer" });
    expect(p.status).toBe(200);
    expect(p.body.data.job_title).toBe("Chief Credit Officer");
    const h = await asStaff(request(a).get(`/api/crm/contacts/${id}/history`));
    expect(h.status).toBe(200);
    const change = h.body.data.find((x: any) => x.field === "job_title" && x.new_value === "Chief Credit Officer");
    expect(change).toMatchObject({ label: "Job title", old_value: "EVP", source: "staff", source_label: "Portal", changed_by: STAFF_USER_ID, changed_by_name: "Hist Tester" });
    const imported = h.body.data.find((x: any) => x.field === "job_title" && x.new_value === "EVP");
    expect(imported?.source).toBe("import");
  });

  it("puts a deleted contact in the recycle bin and restores it with its notes", async () => {
    const a = await app();
    const c = await pool.query(`SELECT id, silo FROM contacts WHERE company_name ILIKE $1 LIMIT 1`, [`%${tag}%`]);
    const id = c.rows[0].id;
    await pool.query(`INSERT INTO crm_notes (contact_id, body, silo) VALUES ($1, 'keep me', 'BF')`, [id]);
    const del = await asStaff(request(a).delete(`/api/crm/contacts/${id}`));
    expect(del.status).toBe(200);
    expect((await pool.query(`SELECT 1 FROM contacts WHERE id = $1`, [id])).rowCount).toBe(0);

    const bin = await asStaff(request(a).get(`/api/crm/recycle-bin?entity=contact&q=${encodeURIComponent("Donnell")}`));
    const entry = bin.body.data.find((x: any) => x.record_id === id);
    expect(entry).toMatchObject({ entity: "contact", label: "Hugh O’Donnell", deleted_by_name: "Hist Tester" });

    const res = await asStaff(request(a).post(`/api/crm/recycle-bin/${entry.id}/restore`));
    expect(res.body).toMatchObject({ ok: true, record_id: id });
    expect((await pool.query(`SELECT 1 FROM contacts WHERE id = $1`, [id])).rowCount).toBe(1);
    expect((await pool.query(`SELECT body FROM crm_notes WHERE contact_id = $1`, [id])).rows.map((r: any) => r.body)).toContain("keep me");
    const twice = await asStaff(request(a).post(`/api/crm/recycle-bin/${entry.id}/restore`));
    expect(twice.status).toBe(409);
  });

  it("keeps another silo's deleted records out of the bin", async () => {
    const a = await app();
    const bin = await request(a).get(`/api/crm/recycle-bin?q=${encodeURIComponent("Donnell")}`).set("Authorization", bearer("Admin")).set("X-Silo", "SLF");
    expect(bin.status).toBe(200);
    expect(bin.body.data.filter((x: any) => String(x.label).includes("Donnell") && x.deleted_at)).toHaveLength(0);
  });
});
