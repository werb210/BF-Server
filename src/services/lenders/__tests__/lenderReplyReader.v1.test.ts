// BF_SERVER_LENDER_REPLY_READER_v1
import { describe, expect, it } from "vitest";
import { parseReading, readLenderMail } from "../lenderReplyReader.js";

const mail = { id: "<m1@lender.com>", from: "rep@lender.com", subject: "RE: Acme Paving Ltd - approval", body: "Happy to approve Acme Paving at $50,000, factor 1.32, 9 months, daily.", receivedAt: "2026-12-28T16:00:00Z" };
const file = { submission_id: "s1", application_id: "app-1", lender_id: "11111111-1111-1111-1111-111111111111", lender_name: "Lender Co", owner: null, contact_id: null, business: "Acme Paving Ltd" };

function db(rows: any[] = [file]) {
  const calls: Array<[string, unknown[]]> = [];
  return { calls, query: async (sql: string, params: unknown[] = []) => {
    calls.push([sql, params]);
    if (sql.includes("FROM lender_reply_reads WHERE message_id")) return { rows: [] };
    if (sql.includes("FROM lender_submissions s")) return { rows };
    if (sql.includes("INSERT INTO lender_reply_reads")) return { rows: [{ message_id: "m" }] };
    if (sql.includes("INSERT INTO offers")) return { rows: [{ id: "o1" }] };
    return { rows: [] };
  } };
}

describe("lender reply reader", () => {
  it("parses strictly", () => {
    expect(parseReading("nonsense")).toBeNull();
    expect(parseReading({ kind: "maybe" })).toBeNull();
    expect(parseReading('{"kind":"offer","summary":"ok","amount":"50000"}')).toMatchObject({ kind: "offer", amount: 50000 });
  });

  it("turns an offer into a hidden draft offer and a task", async () => {
    const d = db();
    const ask = async () => JSON.stringify({ kind: "offer", summary: "Approved $50k", amount: 50000, rate: "1.32", term: "9 months", frequency: "daily", conditions: [] });
    expect(await readLenderMail(d, mail, ask)).toBe("offer");
    const ins = d.calls.find(([s]) => s.includes("INSERT INTO offers"))!;
    expect(ins[0]).toMatch(/true, true, now\(\), now\(\)/);
    expect(ins[1][3]).toBe(50000);
    expect(d.calls.some(([s, p]) => s.includes("INSERT INTO tasks") && String(p[0]).startsWith("Offer from Lender Co"))).toBe(true);
  });

  it("ignores mail that does not name one of our files", async () => {
    const d = db([{ ...file, business: "Zeta Holdings" }]);
    expect(await readLenderMail(d, mail, async () => '{"kind":"offer"}')).toBeNull();
    expect(d.calls.some(([s]) => s.includes("INSERT INTO offers"))).toBe(false);
  });

  it("records a decline as a task with the reason", async () => {
    const d = db();
    expect(await readLenderMail(d, mail, async () => JSON.stringify({ kind: "decline", summary: "No", reason: "Time in business under 2 years" }))).toBe("decline");
    expect(d.calls.some(([s, p]) => s.includes("INSERT INTO tasks") && String(p[1]).includes("Time in business under 2 years"))).toBe(true);
  });
});
