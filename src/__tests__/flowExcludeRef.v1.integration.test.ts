// BF_SERVER_FLOW_EXCLUDE_REF_v1 - a flow leaves out people with its exclude_tags, and {{ref}} in its link becomes the
// contact's referral code.
import { afterAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "../db.js";
import flowRoutes from "../flows/flowRoutes.js";
import { dailyNewCap, flowLink } from "../flows/flowEngine.js";

const tag = `exref-${Date.now()}`;
const flowIds: string[] = [];
const contactIds: string[] = [];
function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { (req as any).user = { role: "admin" }; req.headers["x-silo"] = "BF"; next(); });
  a.use("/api/crm/flows", flowRoutes);
  return a;
}
async function contact(name: string, tags: string[]) {
  const r = await pool.query(
    `INSERT INTO contacts (name, first_name, email, silo, tags) VALUES ($1, $1, $2, 'BF', $3::text[]) RETURNING id`,
    [name, `${name.toLowerCase()}-${tag}@example.com`, tags]);
  contactIds.push(r.rows[0].id);
}

describe("flow exclude tags and ref links", () => {
  afterAll(async () => {
    await pool.query(`DELETE FROM crm_flows WHERE id = ANY($1::uuid[])`, [flowIds]);
    await pool.query(`DELETE FROM contacts WHERE id = ANY($1::uuid[])`, [contactIds]);
  });

  it("adds only people without an excluded tag", async () => {
    await contact("Keep", [tag, "Electrical"]);
    await contact("Held", [tag, "Large GC"]);
    const created = await request(app()).post("/api/crm/flows").send({ name: `ex ${tag}`, audience_tags: [tag], exclude_tags: ["large gc"],
      link_url: "https://boreal.financial/construction/electrical?ref={{ref}}" }).expect(201);
    flowIds.push(created.body.id);
    const got = await request(app()).get(`/api/crm/flows/${created.body.id}`).expect(200);
    expect(got.body.flow.exclude_tags).toEqual(["large gc"]);
    const added = await request(app()).post(`/api/crm/flows/${created.body.id}/audience`).expect(200);
    expect(added.body.added).toBe(1);
    const m = await pool.query(`SELECT email FROM crm_flow_members WHERE flow_id = $1`, [created.body.id]);
    expect(m.rows.map((r: any) => r.email)).toEqual([`keep-${tag}@example.com`]);
    await request(app()).patch(`/api/crm/flows/${created.body.id}`).send({ exclude_tags: [] }).expect(200);
    expect((await request(app()).post(`/api/crm/flows/${created.body.id}/audience`).expect(200)).body.added).toBe(1);
  });

  it("fills {{ref}} and drops an empty ref", () => {
    expect(flowLink("https://x.test/c/hvac?ref={{ref}}", { ref: "BF-ABC" })).toBe("https://x.test/c/hvac?ref=BF-ABC");
    expect(flowLink("https://x.test/c/hvac?ref={{ref}}", { ref: "" })).toBe("https://x.test/c/hvac");
    expect(flowLink("https://x.test/c?ref={{ref}}&utm=1", { ref: null })).toBe("https://x.test/c?utm=1");
    expect(flowLink("https://x.test/plain", { ref: "BF-1" })).toBe("https://x.test/plain");
  });

  it("a flow with ramp_weekly off stays at its daily number (BF_SERVER_FLOW_STEADY_RATE_v1)", async () => {
    const start = new Date("2026-01-01T00:00:00Z"); const later = new Date("2026-01-22T00:00:00Z");
    expect(dailyNewCap(100, start, later)).toBe(800);
    expect(dailyNewCap(100, start, later, false)).toBe(100);
    const id = flowIds[0];
    await request(app()).patch(`/api/crm/flows/${id}`).send({ ramp_weekly: false }).expect(200);
    expect((await request(app()).get(`/api/crm/flows/${id}`).expect(200)).body.flow.ramp_weekly).toBe(false);
  });
});
