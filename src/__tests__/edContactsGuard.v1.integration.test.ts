// BF_SERVER_ED_CONTACTS_GUARD_v1 - the EllisDon / SLF contractor list never receives a campaign blast by accident (real Postgres).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { countEmailRecipients, emailRecipients } from "../services/marketingSendRunner.js";

const run = randomUUID().slice(0, 8);
const client = `edg-client-${run}`;
const EN = String.fromCharCode(8211);
const plain = randomUUID(), edDash = randomUUID(), edHyphen = randomUUID(), edLower = randomUUID(), edLargeGc = randomUUID();
const ids = [plain, edDash, edHyphen, edLower, edLargeGc];
const tagsFor: Record<string, string[]> = {
  [plain]: [client],
  [edDash]: [client, `Construction ${EN} SLF`, "ELECTRICAL"],
  [edHyphen]: [client, "Construction - SLF"],
  [edLower]: [client, `construction ${EN} slf`],
  [edLargeGc]: [client, `Construction ${EN} SLF ${EN} Large GC`],
};

describe("ED contacts guard on campaign blasts", () => {
  beforeAll(async () => {
    for (const id of ids) {
      await pool.query(`INSERT INTO contacts (id, name, email, silo, tags) VALUES ($1, $2, $3, 'BF', $4::text[])`, [id, `E ${id.slice(0, 4)}`, `${id}@example.com`, tagsFor[id]]);
    }
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM contacts WHERE id = ANY($1::uuid[])`, [ids]).catch((e) => console.warn("cleanup", String(e)));
  });

  it("an include on a normal tag reaches only the non-ED contact, with no exclude ticked", async () => {
    expect(await countEmailRecipients(pool as any, "BF", null, [client], null)).toBe(1);
    const rows = await emailRecipients(pool as any, { silo: "BF", tag: null, subject: "s", html: "h", tags: [client], excludeTags: null });
    expect(rows.map((r) => r.id)).toEqual([plain]);
  });

  it("an ED contact is left out whichever spelling the tag has", async () => {
    const rows = await emailRecipients(pool as any, { silo: "BF", tag: null, subject: "s", html: "h", tags: [client] });
    for (const id of [edDash, edHyphen, edLower, edLargeGc]) expect(rows.map((r) => r.id)).not.toContain(id);
  });

  it("naming a Construction - SLF tag on the send itself still works (a deliberate construction send)", async () => {
    expect(await countEmailRecipients(pool as any, "BF", null, [`Construction ${EN} SLF`], null)).toBeGreaterThanOrEqual(1);
    const rows = await emailRecipients(pool as any, { silo: "BF", tag: null, subject: "s", html: "h", tags: [`Construction ${EN} SLF`] });
    expect(rows.map((r) => r.id)).toContain(edDash);
    const single = await emailRecipients(pool as any, { silo: "BF", tag: "Construction - SLF", subject: "s", html: "h" });
    expect(single.map((r) => r.id)).toContain(edHyphen);
  });
});
