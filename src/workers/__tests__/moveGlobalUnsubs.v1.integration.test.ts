// BF_SERVER_MOVE_GLOBAL_UNSUBS_TO_BRM_v1
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../../db.js";
import { moveGlobalUnsubscribesToBrm } from "../moveGlobalUnsubscribesToBrm.js";

const tag = "mg" + Math.floor(Math.random() * 1e9);
const em = (k: string) => `${k}.${tag}@example.com`;
const json = (b: unknown, status = 200) => ({ ok: status < 300, status, json: async () => b });

describe("move account-wide unsubscribes to BRM", () => {
  beforeAll(async () => {
    await pool.query(`DELETE FROM bf_one_time_jobs WHERE name = 'move_global_unsubs_to_brm_v1'`);
    await pool.query(`INSERT INTO email_suppressions (email, reason, source, brands) VALUES ($1, 'unsubscribe', 'sendgrid_list', NULL), ($2, 'bounce', 'sendgrid', NULL)`, [em("u"), em("b")]);
    await pool.query(`INSERT INTO contacts (name, silo, email, marketing_opt_out) VALUES ($1, 'BF', $2, true), ($3, 'BF', $4, false)`, [`u ${tag}`, em("u"), `b ${tag}`, em("b")]);
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM contacts WHERE name LIKE $1`, [`% ${tag}`]);
    await pool.query(`DELETE FROM email_suppressions WHERE email LIKE $1`, [`%.${tag}@example.com`]);
  });

  it("moves the unsubscribe, leaves the bounce, and runs once", async () => {
    const calls: string[] = [];
    const fetch = async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/asm/groups")) return json([{ id: 77, name: "Boreal Risk Management" }]);
      if (url.includes("/global/") && (init?.method ?? "GET") === "GET") return json(url.includes(encodeURIComponent(em("u"))) ? { recipient_email: em("u") } : {});
      return json({});
    };
    const r = await moveGlobalUnsubscribesToBrm(pool, { fetch: fetch as any, apiKey: "k" });
    expect(r.moved).toBeGreaterThanOrEqual(1);
    expect(calls).toContain(`POST https://api.sendgrid.com/v3/asm/groups/77/suppressions`);
    expect(calls).toContain(`DELETE https://api.sendgrid.com/v3/asm/suppressions/global/${encodeURIComponent(em("u"))}`);
    const s = await pool.query(`SELECT email, brands FROM email_suppressions WHERE email LIKE $1 ORDER BY email`, [`%.${tag}@example.com`]);
    expect(s.rows).toEqual([{ email: em("b"), brands: null }, { email: em("u"), brands: ["BI"] }]);
    const c = await pool.query(`SELECT marketing_opt_out FROM contacts WHERE email = $1`, [em("u")]);
    expect(c.rows[0].marketing_opt_out).toBe(false);
    expect((await moveGlobalUnsubscribesToBrm(pool, { fetch: fetch as any, apiKey: "k" })).skipped).toBe("already_done");
  });
});
