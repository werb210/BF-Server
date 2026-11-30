// BF_SERVER_CRM_MARKETING_REASON_v1 - the CRM says why a contact cannot get campaign email.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";

const tag = "mr" + Math.floor(Math.random() * 1e9);
const em = (k: string) => `${k}.${tag}@example.com`;
async function app() {
  const { default: crm } = await import("../routes/crm.js");
  const a = express(); a.use(express.json()); a.use("/api/crm", crm);
  return a;
}

describe("marketing reason", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active) VALUES ($1, $2, 'Admin', true) ON CONFLICT (id) DO NOTHING`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
    await pool.query(`INSERT INTO email_suppressions (email, reason, source, brands) VALUES
      ($1, 'bounce', 'sendgrid_brm', NULL), ($2, 'unsubscribe', 'sendgrid', ARRAY['SLF']), ($3, 'unsubscribe', 'sendgrid', NULL)`, [em("b"), em("u"), em("g")]);
    for (const [k, out] of [["b", false], ["u", true], ["g", false], ["m", true]] as const) {
      await pool.query(`INSERT INTO contacts (name, silo, email, marketing_opt_out) VALUES ($1, 'SLF', $2, $3)`, [`${k} ${tag}`, em(k), out]);
    }
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM contacts WHERE name LIKE $1`, [`% ${tag}`]);
    await pool.query(`DELETE FROM email_suppressions WHERE email LIKE $1`, [`%.${tag}@example.com`]);
  });

  it("labels bounces, unsubscribes and staff opt-outs separately", async () => {
    const r = await request(await app()).get(`/api/crm/contacts?q=${tag}&pageSize=50`).set("Authorization", bearer("Admin")).set("X-Silo", "SLF");
    expect(r.status).toBe(200);
    const by = Object.fromEntries((r.body.data as any[]).map((c) => [String(c.name).split(" ")[0], c.marketing_block]));
    expect(by).toEqual({ b: "bounced", u: "unsubscribed", g: "unsubscribed_all", m: "opted_out" });
    const s = await request(await app()).get("/api/crm/contacts/marketing-summary").set("Authorization", bearer("Admin")).set("X-Silo", "SLF");
    expect(s.body.blocked.bounced).toBeGreaterThanOrEqual(1);
    expect(s.body.blocked.opted_out).toBeGreaterThanOrEqual(1);
  });
});
