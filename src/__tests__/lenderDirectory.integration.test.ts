// BF_SERVER_LENDER_DIRECTORY_v1 - import, search, proposed changes, the lender's own link and application matching,
// on the real schema.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";

const tag = "ld" + Math.floor(Math.random() * 1e9);
const L1 = `${tag}-mt-bank`, L2 = `${tag}-equip`, L3 = `${tag}-nobroker`;
const appId = randomUUID();
const staffId = randomUUID();

async function app() {
  const { default: dir } = await import("../routes/lenderDirectory.js");
  const a = express(); a.use(express.json());
  a.use("/api/lender-directory", dir);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));
  return a;
}

describe("lender directory", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active) VALUES ($1, $2, 'Admin', true) ON CONFLICT (id) DO NOTHING`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
    await pool.query(`INSERT INTO users (id, email, role, active, silo) VALUES ($1, $2, 'Staff', true, 'BF')`, [staffId, `plain-${tag}@example.com`]);
    const r = await request(await app()).post("/api/lender-directory/import").set("Authorization", bearer("Admin")).send({
      final: true, file_name: `test-${tag}.xlsx`,
      lenders: [
        { lender_id: L1, company: `Big Sky Bank ${tag}`, country: "US", type: "bank", hq_state: "MT", lends_in: "MT, WY", accepts_broker_deals: "referral_only", sba_7a_count_12m: 12, occ_1194_eligible: "Yes" },
        { lender_id: L2, company: `Prairie Equipment ${tag}`, country: "CA", type: "leasing_company", lends_in: "NATIONAL_CA", accepts_broker_deals: "yes", broker_submission: "email", broker_submission_contact: "deals@example.com" },
        { lender_id: L3, company: `No Broker Credit Union ${tag}`, country: "US", type: "credit_union", lends_in: "Montana", accepts_broker_deals: "no" },
        { lender_id: "", company: "no id" },
      ],
      products: [
        { lender_id: L1, product: "SBA_7A", min_amount: 50000, max_amount: 5000000, currency: "USD" },
        { lender_id: L1, product: "TERM_LOAN", max_amount: 1000000, currency: "USD" },
        { lender_id: L2, product: "EQUIPMENT_FINANCE", min_amount: 10000, max_amount: 500000, currency: "CAD", min_credit_score: 650 },
        { lender_id: L3, product: "TERM_LOAN" },
        { lender_id: `${tag}-ghost`, product: "TERM_LOAN" },
      ],
    });
    if (r.status !== 200) console.log("IMPORT", r.body);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, lenders: 3, products: 4 });
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM lender_directory_matches WHERE application_id = $1`, [appId]).catch(() => undefined);
    await pool.query(`DELETE FROM applications WHERE id = $1`, [appId]).catch(() => undefined);
    await pool.query(`DELETE FROM lender_directory_change_sets WHERE title LIKE $1`, [`%${tag}%`]).catch(() => undefined);
    await pool.query(`DELETE FROM lender_directory WHERE lender_id LIKE $1`, [`${tag}%`]).catch(() => undefined);
    await pool.query(`DELETE FROM users WHERE id = $1`, [staffId]).catch(() => undefined);
    await pool.query(`DELETE FROM lender_directory_imports WHERE file_name LIKE $1`, [`%${tag}%`]).catch(() => undefined);
  });

  it("finds every lender in a state, every SBA lender, and leaves out lenders that refuse brokers unless asked", async () => {
    const a = await app();
    const mt = await request(a).get(`/api/lender-directory/search?region=Montana&q=${tag}`).set("Authorization", bearer("Staff"));
    expect(mt.status).toBe(200);
    expect(mt.body.rows.map((r: any) => r.lender_id)).toEqual([L1]);
    const mtAll = await request(a).get(`/api/lender-directory/search?region=MT&q=${tag}&broker=yes,referral_only,unknown,no`).set("Authorization", bearer("Staff"));
    expect(mtAll.body.rows.map((r: any) => r.lender_id).sort()).toEqual([L1, L3].sort());
    const sba = await request(a).get(`/api/lender-directory/search?product=SBA_GOVERNMENT&q=${tag}`).set("Authorization", bearer("Staff"));
    expect(sba.body.rows.map((r: any) => r.lender_id)).toEqual([L1]);
    expect(sba.body.rows[0].reasons.map((x: any) => x.label)).toContain("SBA loans in the last 12 months: 12");
    // BF_SERVER_LENDER_DIRECTORY_PGI_v1 - "which lenders can offer PGI under OCC IL 1194".
    const pgi = await request(a).get(`/api/lender-directory/search?occ=yes&q=${tag}&broker=yes,referral_only,unknown,no`).set("Authorization", bearer("Staff"));
    expect(pgi.body.rows.map((r: any) => [r.lender_id, r.occ_1194_eligible])).toEqual([[L1, "yes"]]);
  });

  it("matches a deal on product, province, amount and credit, and explains why", async () => {
    const a = await app();
    const ok = await request(a).get(`/api/lender-directory/search?region=AB&product=EQUIPMENT_FINANCE&amount=150000&credit=700&q=${tag}`).set("Authorization", bearer("Staff"));
    expect(ok.body.rows.map((r: any) => r.lender_id)).toEqual([L2]);
    expect(ok.body.rows[0].reasons).toEqual(expect.arrayContaining([
      { label: "Takes broker deals", status: "pass" }, { label: "Lends nationally", status: "pass" },
      { label: "Amount $10,000–$500,000", status: "pass" }, { label: "Credit score 650+", status: "pass" },
    ]));
    for (const q of ["region=AB&amount=900000", "region=AB&credit=600", "region=MT"]) {
      const no = await request(a).get(`/api/lender-directory/search?product=EQUIPMENT_FINANCE&q=${tag}&${q}`).set("Authorization", bearer("Staff"));
      expect(no.body.rows.length, q).toBe(0);
    }
    const csv = await request(a).get(`/api/lender-directory/search?q=${tag}&format=csv`).set("Authorization", bearer("Staff"));
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text.split("\n")).toHaveLength(3); // header + 2 (the no-broker lender left out)
  });

  it("turns research into proposed changes and writes only what is accepted", async () => {
    const a = await app();
    const p = await request(a).post("/api/lender-directory/proposals").set("Authorization", bearer("Staff")).send({
      title: `Batch ${tag}`,
      lenders: [
        { lender_id: L1, company: `Big Sky Bank ${tag}`, accepts_broker_deals: "yes", main_contact_email: "", source_urls: "https://example.com/brokers" },
        { lender_id: `${tag}-new`, company: `New Funder ${tag}`, country: "US", lends_in: "NATIONAL_US", accepts_broker_deals: "yes" },
      ],
      products: [
        { lender_id: L1, product: "TERM_LOAN", max_amount: 2000000 },
        { lender_id: `${tag}-new`, product: "MERCHANT_CASH_ADVANCE", min_amount: 5000, max_amount: 250000 },
      ],
    });
    expect(p.body).toMatchObject({ ok: true, changes: 4 });
    const list = await request(a).get("/api/lender-directory/changes").set("Authorization", bearer("Staff"));
    const mine = list.body.rows.filter((r: any) => r.title === `Batch ${tag}`);
    const upd = mine.find((r: any) => r.kind === "update_lender");
    expect(upd.after).toEqual({ accepts_broker_deals: "yes", source_urls: "https://example.com/brokers" }); // a blank email does not erase
    expect(upd.before).toEqual({ accepts_broker_deals: "referral_only", source_urls: null });
    expect(mine.find((r: any) => r.kind === "update_product").after).toEqual({ max_amount: 2000000 });
    // Staff can't accept.
    expect((await request(a).post("/api/lender-directory/changes/apply").set("Authorization", bearer("Staff", { sub: staffId })).send({ ids: [upd.id] })).status).toBe(403);
    const reject = mine.find((r: any) => r.kind === "update_product");
    await request(a).post("/api/lender-directory/changes/reject").set("Authorization", bearer("Admin")).send({ ids: [reject.id] });
    const rest = mine.filter((r: any) => r.id !== reject.id).map((r: any) => r.id);
    const ap = await request(a).post("/api/lender-directory/changes/apply").set("Authorization", bearer("Admin")).send({ ids: rest });
    expect(ap.body).toMatchObject({ ok: true, applied: 3, failed: 0 });
    const l1 = await pool.query(`SELECT accepts_broker_deals FROM lender_directory WHERE lender_id = $1`, [L1]);
    expect(l1.rows[0].accepts_broker_deals).toBe("yes");
    const t = await pool.query(`SELECT max_amount::float8 AS m FROM lender_directory_products WHERE lender_id = $1 AND product = 'TERM_LOAN'`, [L1]);
    expect(t.rows[0].m).toBe(1000000); // rejected
    const n = await pool.query(`SELECT d.lends_in, p.max_amount::float8 AS m FROM lender_directory d JOIN lender_directory_products p USING (lender_id) WHERE d.lender_id = $1`, [`${tag}-new`]);
    expect(n.rows[0]).toEqual({ lends_in: ["NATIONAL_US"], m: 250000 });

    // BF_SERVER_LENDER_DIRECTORY_CHARTER_v1 / REMOVE_PRODUCT_v1 - charter class kept; a guessed product removed on accept.
    const cr = await request(a).post("/api/lender-directory/proposals").set("Authorization", bearer("Staff")).send({
      title: `Charter + cleanup ${tag}`, lenders: [{ lender_id: L1, company: `Big Sky Bank ${tag}`, charter_class: "N", occ_1194_eligible: "yes" }],
      products: [{ lender_id: L1, product: "SBA_7A", remove: true }, { lender_id: L1, product: "NOT_THERE", remove: "yes" }],
    });
    expect(cr.body).toMatchObject({ changes: 2 });
    const crRows = (await request(a).get(`/api/lender-directory/changes?set_id=${cr.body.set_id}`).set("Authorization", bearer("Staff"))).body.rows;
    expect(crRows.map((c: any) => c.kind).sort()).toEqual(["remove_product", "update_lender"]);
    await request(a).post("/api/lender-directory/changes/apply").set("Authorization", bearer("Admin")).send({ set_ids: [cr.body.set_id] });
    expect((await pool.query(`SELECT charter_class, occ_1194_eligible FROM lender_directory WHERE lender_id = $1`, [L1])).rows[0]).toEqual({ charter_class: "N", occ_1194_eligible: "yes" });
    expect((await pool.query(`SELECT count(*)::int AS n FROM lender_directory_products WHERE lender_id = $1 AND product = 'SBA_7A'`, [L1])).rows[0].n).toBe(0);

    // BF_SERVER_LENDER_DIRECTORY_BATCHES_v1 - a whole batch is listed with its size and accepted in one go.
    const big = await request(a).post("/api/lender-directory/proposals").set("Authorization", bearer("Staff")).send({
      title: `Big batch ${tag}`, lenders: [1, 2, 3].map((i) => ({ lender_id: `${tag}-b${i}`, company: `Batch Lender ${i} ${tag}`, country: "US" })),
    });
    const sets = await request(a).get("/api/lender-directory/change-sets").set("Authorization", bearer("Staff"));
    const set = sets.body.rows.find((x: any) => x.title === `Big batch ${tag}`);
    expect(set).toMatchObject({ set_id: big.body.set_id, pending: 3, new_lenders: 3 });
    expect((await request(a).get(`/api/lender-directory/changes?set_id=${set.set_id}&limit=2`).set("Authorization", bearer("Staff"))).body.rows).toHaveLength(2);
    const all = await request(a).post("/api/lender-directory/changes/apply").set("Authorization", bearer("Admin")).send({ set_ids: [set.set_id] });
    expect(all.body).toMatchObject({ ok: true, applied: 3, failed: 0 });
    expect((await pool.query(`SELECT count(*)::int AS n FROM lender_directory WHERE lender_id LIKE $1`, [`${tag}-b%`])).rows[0].n).toBe(3);
  });

  it("gives each lender a link to propose its own criteria", async () => {
    const a = await app();
    const d = await request(a).get(`/api/lender-directory/lenders/${L2}`).set("Authorization", bearer("Staff"));
    const token = new URL(d.body.update_url).searchParams.get("t")!;
    expect((await request(a).get(`/api/lender-directory/public/${token}x`)).status).toBe(404);
    const pub = await request(a).get(`/api/lender-directory/public/${token}`);
    expect(pub.body.lender.company).toBe(`Prairie Equipment ${tag}`);
    expect(pub.body.lender.notes).toBeUndefined();
    const sent = await request(a).post(`/api/lender-directory/public/${token}`).send({
      name: "Dana Fox", email: "dana@example.com",
      lender: { lends_in: ["AB", "BC", "SK"], notes: "should be ignored" },
      products: [{ product: "EQUIPMENT_FINANCE", max_amount: 750000, min_credit_score: 650 }],
    });
    expect(sent.body).toMatchObject({ ok: true, changes: 2 });
    const pend = await pool.query(`SELECT kind, after FROM lender_directory_changes c JOIN lender_directory_change_sets s ON s.id = c.set_id WHERE c.lender_id = $1 AND s.source = 'lender' ORDER BY kind`, [L2]);
    expect(pend.rows).toEqual([
      { kind: "update_lender", after: { lends_in: ["AB", "BC", "SK"] } },
      { kind: "update_product", after: { max_amount: 750000 } },
    ]);
    await pool.query(`UPDATE lender_directory_change_sets SET title = title || ' ${tag}' WHERE source = 'lender' AND id IN (SELECT set_id FROM lender_directory_changes WHERE lender_id = $1)`, [L2]);
  });

  it("matches an application and records what a lender did with it", async () => {
    const a = await app();
    await pool.query(
      `INSERT INTO applications (id, name, metadata, pipeline_state, status, source, created_at, updated_at, requested_amount, product_category, silo)
       VALUES ($1, $2, $3::jsonb, 'In Review', 'RECEIVED', 'test', now(), now(), 120000, 'EQUIPMENT', 'BF')`,
      [appId, `App ${tag}`, JSON.stringify({ business: { province: "Alberta", industry: "construction" }, kyc: { businessLocation: "Canada" } })]);
    const m = await request(a).get(`/api/lender-directory/applications/${appId}/matches`).set("Authorization", bearer("Staff"));
    expect(m.status).toBe(200);
    expect(m.body.inputs).toMatchObject({ country: "CA", region: "AB", amount: 120000, products: expect.arrayContaining(["EQUIPMENT_FINANCE"]) });
    expect(m.body.matches.map((x: any) => x.lender_id)).toContain(L2);
    // BF_SERVER_LENDER_DIRECTORY_REMATCH_v1 - the same file again comes from the stored match; a changed product re-matches.
    expect((await request(a).get(`/api/lender-directory/applications/${appId}/matches`).set("Authorization", bearer("Staff"))).body.cached).toBe(true);
    await pool.query(`UPDATE applications SET product_category = 'TERM_LOAN' WHERE id = $1`, [appId]);
    const changed = await request(a).get(`/api/lender-directory/applications/${appId}/matches`).set("Authorization", bearer("Staff"));
    expect(changed.body).toMatchObject({ cached: false, inputs: { products: ["TERM_LOAN"] } });
    await pool.query(`UPDATE applications SET product_category = 'EQUIPMENT' WHERE id = $1`, [appId]);
    const o = await request(a).post("/api/lender-directory/outcomes").set("Authorization", bearer("Staff"))
      .send({ lender_id: L2, application_id: appId, product: "EQUIPMENT_FINANCE", amount: 120000, region: "AB", outcome: "funded" });
    expect(o.body.ok).toBe(true);
    const again = await request(a).get(`/api/lender-directory/applications/${appId}/matches?refresh=1`).set("Authorization", bearer("Staff"));
    const row = again.body.matches.find((x: any) => x.lender_id === L2);
    expect(row.reasons).toEqual(expect.arrayContaining([{ label: "Funded 1 Boreal file", status: "pass" }]));
    const add = await request(a).post(`/api/lender-directory/lenders/${L2}/add-to-bf`).set("Authorization", bearer("Staff"));
    expect(add.body).toMatchObject({ ok: true, existed: false });
    const lender = await pool.query(`SELECT name, submission_email FROM lenders WHERE id = $1::uuid`, [add.body.lender_id]);
    expect(lender.rows[0]).toEqual({ name: `Prairie Equipment ${tag}`, submission_email: "deals@example.com" });
    // A decline on Boreal's side lands on the directory lender by itself.
    const subId = randomUUID();
    await pool.query(`INSERT INTO lender_submissions (id, application_id, status, created_at, updated_at, lender_id, failure_reason)
                      VALUES ($1, $2, 'declined', now(), now(), $3, 'Industry')`, [subId, appId, add.body.lender_id]);
    const { syncOutcomesFromSubmissions, matchStaleApplications } = await import("../modules/lenderDirectory/applications.js");
    expect(await syncOutcomesFromSubmissions(pool)).toBeGreaterThanOrEqual(1);
    const oc = await pool.query(`SELECT outcome, reason, product, region FROM lender_directory_outcomes WHERE submission_id = $1`, [subId]);
    expect(oc.rows[0]).toEqual({ outcome: "declined", reason: "Industry", product: "EQUIPMENT_FINANCE", region: "AB" });
    expect(await syncOutcomesFromSubmissions(pool)).toBe(0); // nothing new the second time
    await pool.query(`UPDATE applications SET updated_at = now() + interval '1 minute' WHERE id = $1`, [appId]);
    expect(await matchStaleApplications(pool, 500)).toBeGreaterThanOrEqual(1);
    await pool.query(`DELETE FROM lender_submissions WHERE id = $1`, [subId]);
    await pool.query(`DELETE FROM lenders WHERE id = $1::uuid`, [add.body.lender_id]);
  });
});
