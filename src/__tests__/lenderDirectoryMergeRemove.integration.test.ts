// BF_SERVER_LENDER_DIRECTORY_MERGE_REMOVE_v1 - merging a duplicate keeps the best of both rows; removing keeps a copy.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";

const tag = "ldm" + Math.floor(Math.random() * 1e9);
const KEEP = `${tag}-keep`, DUP = `${tag}-dup`, GONE = `${tag}-gone`;

async function app() {
  const { default: dir } = await import("../routes/lenderDirectory.js");
  const a = express(); a.use(express.json());
  a.use("/api/lender-directory", dir);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));
  return a;
}

describe("lender directory merge and remove", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active) VALUES ($1, $2, 'Admin', true) ON CONFLICT (id) DO NOTHING`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
    const r = await request(await app()).post("/api/lender-directory/import").set("Authorization", bearer("Admin")).send({
      lenders: [
        { lender_id: KEEP, company: `S&T Bank ${tag}`, country: "US", type: "bank", hq_state: "PA", notes: "kept row" },
        { lender_id: DUP, company: `SandT Bank ${tag}`, country: "US", type: "bank", website: "https://www.stbank.com", main_contact_name: "Pat Lender", notes: "dup row" },
        { lender_id: GONE, company: `Consumer Car Loans ${tag}`, country: "US", type: "consumer_lender" },
      ],
      products: [
        { lender_id: KEEP, product: "TERM_LOAN", max_amount: 100 },
        { lender_id: DUP, product: "TERM_LOAN", max_amount: 999 },
        { lender_id: DUP, product: "SBA_7A" },
        { lender_id: GONE, product: "TERM_LOAN" },
      ],
    });
    expect(r.status).toBe(200);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM lender_directory_removed WHERE lender_id LIKE $1`, [`${tag}%`]).catch(() => undefined);
    await pool.query(`DELETE FROM lender_directory WHERE lender_id LIKE $1`, [`${tag}%`]).catch(() => undefined);
  });

  it("needs ids or pairs", async () => {
    const a = await app();
    const m = await request(a).post("/api/lender-directory/lenders/merge").set("Authorization", bearer("Admin")).send({ pairs: [] });
    expect(m.status).toBe(400);
    const bad = await request(a).post("/api/lender-directory/lenders/remove").set("Authorization", bearer("Admin")).send({ ids: [] });
    expect(bad.status).toBe(400);
  });

  it("merges a duplicate: blanks are filled, the kept row's values and products win, the duplicate is archived", async () => {
    const r = await request(await app()).post("/api/lender-directory/lenders/merge").set("Authorization", bearer("Admin")).send({ pairs: [{ keep: KEEP, remove: DUP }] });
    expect(r.status).toBe(200);
    expect(r.body.results).toEqual([{ id: DUP, ok: true }]);
    const k = (await pool.query(`SELECT * FROM lender_directory WHERE lender_id = $1`, [KEEP])).rows[0];
    expect(k.hq_state).toBe("PA");
    expect(k.website).toBe("https://www.stbank.com");
    expect(k.main_contact_name).toBe("Pat Lender");
    expect(k.notes).toContain("kept row");
    expect(k.notes).toContain(`Merged duplicate SandT Bank ${tag}`);
    const p = (await pool.query(`SELECT product, max_amount FROM lender_directory_products WHERE lender_id = $1 ORDER BY product`, [KEEP])).rows;
    expect(p.map((x: any) => x.product)).toEqual(["SBA_7A", "TERM_LOAN"]);
    expect(Number(p[1].max_amount)).toBe(100);
    expect((await pool.query(`SELECT 1 FROM lender_directory WHERE lender_id = $1`, [DUP])).rowCount).toBe(0);
    const arc = (await pool.query(`SELECT action, merged_into, row_data, products FROM lender_directory_removed WHERE lender_id = $1`, [DUP])).rows[0];
    expect(arc).toMatchObject({ action: "merged", merged_into: KEEP });
    expect(arc.row_data.company).toBe(`SandT Bank ${tag}`);
  });

  it("removes a row and keeps a copy with the reason", async () => {
    const r = await request(await app()).post("/api/lender-directory/lenders/remove").set("Authorization", bearer("Admin"))
      .send({ ids: [GONE, `${tag}-missing`], reason: "consumer only; not a capital source; cannot sell PGI" });
    expect(r.status).toBe(200);
    expect(r.body.removed).toBe(1);
    expect(r.body.results.find((x: any) => x.id === `${tag}-missing`)).toMatchObject({ ok: false, error: "not_found" });
    expect((await pool.query(`SELECT 1 FROM lender_directory WHERE lender_id = $1`, [GONE])).rowCount).toBe(0);
    const arc = (await pool.query(`SELECT action, reason, products FROM lender_directory_removed WHERE lender_id = $1`, [GONE])).rows[0];
    expect(arc.action).toBe("removed");
    expect(arc.reason).toContain("consumer only");
    expect(arc.products).toHaveLength(1);
  });
});
