// BF_SERVER_CONVERSATION_CHECKS_v1
import { describe, expect, it } from "vitest";
import { checkConversation, flattenFacts, parseFlags } from "../conversationChecks.js";

const transcript = "Staff: How long have you been operating? Client: We've been in business about three years now. " +
  "Staff: And monthly sales? Client: We do around eighty thousand a month, sometimes more. Staff: Any other loans? Client: No, nothing else. ".repeat(2);

describe("conversation checks", () => {
  it("keeps a flag whose quote is in the transcript and drops one that is not", () => {
    const raw = JSON.stringify({ flags: [
      { topic: "Time in business", said: "We've been in business about three years now", on_file: "18 months", source: "application", severity: "check" },
      { topic: "Revenue", said: "We make two million a year", on_file: "$41,000 a month deposits", source: "bank statements" },
      { topic: "Bad source", said: "No, nothing else", on_file: "x", source: "gossip" },
    ] });
    const flags = parseFlags(raw, transcript);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ topic: "Time in business", source: "application", severity: "check" });
  });

  it("returns nothing for malformed replies", () => {
    expect(parseFlags("not json", transcript)).toEqual([]);
    expect(parseFlags("```json\n{\"flags\":[]}\n```", transcript)).toEqual([]);
  });

  it("never sends identifiers to the model", () => {
    const lines = flattenFacts({ applicant: { sin: "123", dob: "1980-01-01", name: "A" }, banking: { accountNumber: "999", transit: "1" }, yearsInBusiness: 1.5 });
    expect(lines.join("\n")).not.toMatch(/123|1980|999/);
    expect(lines).toContain("yearsInBusiness: 1.5");
  });

  it("checks a call once against the contact's application and saves the flags", async () => {
    const calls: string[] = [];
    let saved: any[] = [];
    const db = { query: async (sql: string, params: unknown[] = []) => {
      calls.push(sql);
      if (sql.includes("FROM conversation_checks WHERE source")) return { rows: [] };
      if (sql.includes("FROM applications") && sql.includes("contact_id::text = $1")) return { rows: [{ id: "app-1" }] };
      if (sql.includes("FROM applications a LEFT JOIN companies")) return { rows: [{ metadata: { yearsInBusiness: 1.5 }, requested_amount: 100000, business_legal_name: "Acme" }] };
      if (sql.includes("INSERT INTO conversation_checks")) { saved = params; return { rows: [], rowCount: 1 }; }
      return { rows: [] };
    } };
    const ask = async () => JSON.stringify({ flags: [{ topic: "Time in business", said: "about three years now", on_file: "1.5 years", source: "application", severity: "check" }] });
    const n = await checkConversation(db, { source: "call", sourceId: "t-1", contactId: "11111111-1111-1111-1111-111111111111", silo: "BF", transcript }, { ask });
    expect(n).toBe(1);
    expect(saved[0]).toBe("app-1");
    expect(JSON.parse(String(saved[6]))[0].on_file).toBe("1.5 years");
  });

  it("skips a contact with no application and never throws", async () => {
    const db = { query: async () => ({ rows: [] }) };
    expect(await checkConversation(db, { source: "call", sourceId: "t-2", contactId: null, silo: "BF", transcript }, { ask: async () => "{}" })).toBeNull();
    const bad = { query: async () => { throw new Error("db down"); } };
    expect(await checkConversation(bad, { source: "call", sourceId: "t-3", contactId: "x", silo: "BF", transcript })).toBeNull();
  });
});

import { vi } from "vitest";
describe("Boreal Risk Management calls", () => {
  it("compares with the PGI application on BI-Server and saves the flags there", async () => {
    const posted: any[] = [];
    vi.doMock("../../../engagement/notify.js", () => ({
      getBi: async () => ({ data: { application_id: "22222222-2222-2222-2222-222222222222", facts: "PGI APPLICATION\nloan amount: $250,000" } }),
      postBi: async (_p: string, b: any) => { posted.push(b); return { ok: true }; },
    }));
    const { checkConversation: check } = await import("../conversationChecks.js");
    const db = { query: async (sql: string) => {
      if (sql.includes("FROM conversation_checks WHERE source")) return { rows: [] };
      if (sql.includes("SELECT phone, email FROM contacts")) return { rows: [{ phone: "4035550100", email: "a@b.com" }] };
      return { rows: [], rowCount: 1 };
    } };
    const n = await check(db, { source: "call", sourceId: "t-bi", contactId: "11111111-1111-1111-1111-111111111111", silo: "BI", transcript },
      { ask: async () => JSON.stringify({ flags: [{ topic: "Revenue", said: "around eighty thousand a month", on_file: "$500,000 a year", source: "application" }] }) });
    expect(n).toBe(1);
    expect(posted[0]).toMatchObject({ application_id: "22222222-2222-2222-2222-222222222222", source: "call", source_id: "t-bi" });
    vi.doUnmock("../../../engagement/notify.js");
  });
});
