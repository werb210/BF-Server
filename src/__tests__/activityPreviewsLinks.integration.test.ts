// BF_SERVER_ACTIVITY_PREVIEWS_v1 + BF_SERVER_LINKS_FILTER_v1 - on the real schema.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";
import { getPreviews } from "../modules/crm/activityPreviews.js";

vi.mock("../modules/automation/automationEngine.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitAutomationEvent: vi.fn(async () => undefined),
}));

const tag = "prev" + Math.floor(Math.random() * 1e9);
let contactLinked = ""; let contactAlone = ""; let companyEmpty = ""; let noteLong = ""; let noteShort = "";

async function app() {
  const { default: crm } = await import("../routes/crm.js");
  const a = express(); a.use(express.json()); a.use("/api/crm", crm);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));
  return a;
}

describe("timeline previews and missing-link filters", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active) VALUES ($1, $2, 'Admin', true) ON CONFLICT (id) DO NOTHING`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
    const co = await pool.query(`INSERT INTO companies (id, name, silo) VALUES (gen_random_uuid(), $1, 'BF') RETURNING id`, [`Linked Co ${tag}`]);
    const co2 = await pool.query(`INSERT INTO companies (id, name, silo) VALUES (gen_random_uuid(), $1, 'BF') RETURNING id`, [`Empty Co ${tag}`]);
    companyEmpty = co2.rows[0].id;
    contactLinked = (await pool.query(`INSERT INTO contacts (name, silo, company_id) VALUES ($1, 'BF', $2) RETURNING id`, [`Linked ${tag}`, co.rows[0].id])).rows[0].id;
    contactAlone = (await pool.query(`INSERT INTO contacts (name, silo) VALUES ($1, 'BF') RETURNING id`, [`Alone ${tag}`])).rows[0].id;
    noteLong = (await pool.query(`INSERT INTO crm_notes (contact_id, body, silo) VALUES ($1, $2, 'BF') RETURNING id`, [contactLinked, "Spoke with the owner about a $250k equipment line. ".repeat(6)])).rows[0].id;
    noteShort = (await pool.query(`INSERT INTO crm_notes (contact_id, body, silo) VALUES ($1, 'Left a voicemail.', 'BF') RETURNING id`, [contactLinked])).rows[0].id;
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM contacts WHERE name LIKE $1`, [`%${tag}`]).catch((e) => console.warn("cleanup", String(e)));
    await pool.query(`DELETE FROM companies WHERE name LIKE $1`, [`%${tag}`]).catch((e) => console.warn("cleanup", String(e)));
  });

  it("shows short notes as they are, summarises long ones once, and keeps the summary", async () => {
    const summarize = vi.fn(async () => "Discussed a $250k equipment line with the owner.");
    const first = await getPreviews(pool, "BF", [{ kind: "note", id: noteLong }, { kind: "note", id: noteShort }], summarize);
    expect(first[`note:${noteShort}`]).toBe("Left a voicemail.");
    expect(first[`note:${noteLong}`]).toBe("Discussed a $250k equipment line with the owner.");
    const again = await getPreviews(pool, "BF", [{ kind: "note", id: noteLong }], summarize);
    expect(again[`note:${noteLong}`]).toBe("Discussed a $250k equipment line with the owner.");
    expect(summarize).toHaveBeenCalledTimes(1);
    const otherSilo = await getPreviews(pool, "SLF", [{ kind: "note", id: noteLong }], summarize);
    expect(otherSilo).toEqual({});
  });

  it("filters contacts with no company and companies with no people", async () => {
    const a = await app();
    const c = await request(a).get(`/api/crm/contacts?links=no_company&q=${tag}`).set("Authorization", bearer("Admin")).set("X-Silo", "BF");
    expect(c.status).toBe(200);
    const ids = (c.body.data ?? c.body.items ?? c.body.contacts ?? []).map((r: any) => r.id);
    expect(ids).toContain(contactAlone);
    expect(ids).not.toContain(contactLinked);
    const co = await request(a).get(`/api/crm/companies?links=no_people&q=${tag}`).set("Authorization", bearer("Admin")).set("X-Silo", "BF");
    expect(co.status).toBe(200);
    const coIds = (co.body.data ?? co.body.items ?? co.body.companies ?? []).map((r: any) => r.id);
    expect(coIds).toEqual([companyEmpty]);
  });
});
