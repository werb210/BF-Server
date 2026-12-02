// BF_SERVER_IMPORT_REFERRAL_PARTNER_v1 - a contact list credited to a referral partner (the SLF contractor list).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";
import { fixCaps } from "../routes/crm.js";

vi.mock("../modules/automation/automationEngine.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitAutomationEvent: vi.fn(async () => undefined),
}));

const tag = "refimp-" + Math.floor(Math.random() * 1e9);
const staffId = randomUUID();
async function app() {
  const { default: crm } = await import("../routes/crm.js");
  const { default: refs } = await import("../routes/adminReferrers.js");
  const a = express(); a.use(express.json()); a.use("/api/crm", crm); a.use("/api/admin/referrers", refs);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));
  return a;
}

describe("import credited to a referral partner", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active) VALUES ($1, $2, 'Admin', true) ON CONFLICT (id) DO NOTHING`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
    await pool.query(`INSERT INTO users (id, email, role, active, silo) VALUES ($1, $2, 'Staff', true, 'BF')`, [staffId, `plain-${tag}@example.com`]);
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM contacts WHERE company_name LIKE $1`, [`%${tag}%`]).catch((e) => console.warn("cleanup", String(e)));
    await pool.query(`DELETE FROM companies WHERE name LIKE $1`, [`%${tag}%`]).catch((e) => console.warn("cleanup", String(e)));
    await pool.query(`DELETE FROM users WHERE company_name LIKE $1 OR id = $2`, [`%${tag}%`, staffId]).catch((e) => console.warn("cleanup", String(e)));
  });

  it("fixes all-capital names only", () => {
    expect(fixCaps("MICHAEL KISER")).toBe("Michael Kiser");
    expect(fixCaps("SANDRA V. CASTELLANOS")).toBe("Sandra V. Castellanos");
    expect(fixCaps("O'NEIL-SMITH")).toBe("O'Neil-Smith");
    expect(fixCaps("McDonald")).toBe("McDonald");
  });

  it("adds a partner without a login, and credits every imported contact to it with its own code", async () => {
    const a = await app();
    const p = await request(a).post("/api/admin/referrers").set("Authorization", bearer("Admin")).send({ company_name: `Site Level Financial ${tag}` });
    expect(p.status).toBe(201);
    const again = await request(a).post("/api/admin/referrers").set("Authorization", bearer("Admin")).send({ company_name: `Site Level Financial ${tag}` });
    expect(again.body).toMatchObject({ id: p.body.id, existing: true });
    const u = await pool.query(`SELECT role, active FROM users WHERE id = $1`, [p.body.id]);
    expect(u.rows[0]).toEqual({ role: "Referrer", active: false });

    const rows = [
      { name: "MICHAEL KISER", company_name: `1 Contractor Projects ${tag}`, email: `permits-${tag}@contractor.test`, phone: "(941) 303-9178", tags: "PLUMBING", address_city: "WORTHPORT", address_state: "FL" },
      { name: "ADRIAN PEREIRA", company_name: `120 Electric ${tag}`, email: `adrian-${tag}@electric.test`, tags: "ELECTRICAL", address_state: "FL" },
    ];
    // Staff can't credit an import to a partner.
    const denied = await request(a).post("/api/crm/contacts/import").set("Authorization", bearer("Staff", { sub: staffId })).send({ rows, referrerId: p.body.id });
    expect(denied.status).toBe(403);
    const r = await request(a).post("/api/crm/contacts/import").set("Authorization", bearer("Admin"))
      .send({ rows, referrerId: p.body.id, fileTags: ["Construction – SLF"], marketingContacts: true });
    expect(r.body).toMatchObject({ created: 2, referred: 2 });
    const c = await pool.query(`SELECT first_name, last_name, tags, referrer_id::text AS referrer_id, ref_code, address_city FROM contacts WHERE company_name LIKE $1 ORDER BY first_name`, [`%${tag}%`]);
    expect(c.rows.map((x: any) => [x.first_name, x.last_name])).toEqual([["Adrian", "Pereira"], ["Michael", "Kiser"]]);
    expect(c.rows[1].tags.sort()).toEqual(["Construction – SLF", "PLUMBING"]);
    expect(c.rows.every((x: any) => x.referrer_id === p.body.id && /^BF-[0-9A-F]{10}$/.test(x.ref_code))).toBe(true);
    // A re-import keeps the codes.
    const codes = c.rows.map((x: any) => x.ref_code);
    await request(a).post("/api/crm/contacts/import").set("Authorization", bearer("Admin")).send({ rows, referrerId: p.body.id, fileTags: ["Construction – SLF"] });
    const c2 = await pool.query(`SELECT ref_code FROM contacts WHERE company_name LIKE $1 ORDER BY first_name`, [`%${tag}%`]);
    expect(c2.rows.map((x: any) => x.ref_code)).toEqual(codes);
  });
});
