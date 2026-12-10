// BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1
import { describe, expect, it } from "vitest";
import { dailyQueue, fillWording, messageTaskFor, normalizeLinkedInUrl, noteFor, openUrlFor, saveConnectWording, setLinkedInStatus, DEFAULT_WORDING, NOTE_MAX } from "../connectQueue.js";

function fakeDb(opts: { week?: number; today?: number; remaining?: number; rows?: any[] }) {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("interval '7 days'")) return { rows: [{ n: opts.week ?? 0 }] };
      if (sql.includes("date_trunc('day'")) return { rows: [{ n: opts.today ?? 0 }] };
      if (sql.includes("SELECT count(*)::int AS n FROM contacts c")) return { rows: [{ n: opts.remaining ?? 0 }] };
      if (sql.includes("ORDER BY rank")) return { rows: (opts.rows ?? []).slice(0, Number(params[1])) };
      if (sql.includes("UPDATE contacts")) return { rows: [{ id: params[0], linkedin_status: params[1], linkedin_url: params[3] }] };
      if (sql.includes("FROM linkedin_connect_settings")) return { rows: [] };
      if (sql.includes("FROM users")) return { rows: [{ n: "Todd Werboweski" }] };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

describe("LinkedIn profile links", () => {
  it("keeps only linkedin.com/in/ links, in one form", () => {
    expect(normalizeLinkedInUrl("linkedin.com/in/todd-werboweski-cbf")).toBe("https://www.linkedin.com/in/todd-werboweski-cbf/");
    expect(normalizeLinkedInUrl("https://ca.linkedin.com/in/jane-doe-123/?trk=x")).toBe("https://www.linkedin.com/in/jane-doe-123/");
    expect(normalizeLinkedInUrl("https://www.linkedin.com/company/boreal")).toBeNull();
    expect(normalizeLinkedInUrl("https://evil.com/in/jane")).toBeNull();
    expect(normalizeLinkedInUrl("")).toBeNull();
  });
  it("opens the profile, or a people search for the name and company", () => {
    expect(openUrlFor({ linkedin_url: "linkedin.com/in/jane" })).toBe("https://www.linkedin.com/in/jane/");
    expect(openUrlFor({ name: "Jane Doe", company_name: "Acme Paving" })).toBe("https://www.linkedin.com/search/results/people/?keywords=Jane%20Doe%20Acme%20Paving");
    // BF_SERVER_LINKEDIN_SEARCH_NAME_v1 - a company made from the email domain is left out of the search
    expect(openUrlFor({ name: "Dan Lanchoney", company_name: "Drladvisory", email: "dlanchoney@drladvisory.com" })).toBe("https://www.linkedin.com/search/results/people/?keywords=Dan%20Lanchoney");
    expect(openUrlFor({ name: "Dan Lanchoney", company_name: "drladvisory.com" })).toBe("https://www.linkedin.com/search/results/people/?keywords=Dan%20Lanchoney");
    // LINKEDIN_SEARCH_SHORT_COMPANY_v1 - legal endings dropped, first two words only
    expect(openUrlFor({ name: "Samantha McDavid", company_name: "Kentucky Farmers Bank Corporation" })).toBe("https://www.linkedin.com/search/results/people/?keywords=Samantha%20McDavid%20Kentucky%20Farmers");
    expect(openUrlFor({ name: "Rob Evans", company_name: "The Business Development Corporation of South Carolina" })).toBe("https://www.linkedin.com/search/results/people/?keywords=Rob%20Evans%20Business%20Development");
    expect(openUrlFor({ name: "OC Isaac", company_name: "TruFund Financial Services, Inc." })).toBe("https://www.linkedin.com/search/results/people/?keywords=OC%20Isaac%20TruFund%20Financial");
  });
});

describe("daily invite list", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: `id${i}`, name: `P ${i}`, company_name: "Co", rank: i < 2 ? 0 : 3, linkedin_url: null }));
  it("gives 15 a day, best first, with a reason", async () => {
    const db = fakeDb({ rows, remaining: 30 });
    const q = await dailyQueue(db, { silo: "BF", userId: null });
    expect(q.items).toHaveLength(15);
    expect(q.items[0].reason).toBe("Open deal");
    expect(q.items[5].reason).toBe("Contact");
    expect(q.items[0].open_url).toMatch(/search\/results\/people/);
    expect(q.remaining).toBe(30);
  });
  it("counts what was already sent today", async () => {
    const q = await dailyQueue(fakeDb({ rows, today: 10 }), { silo: "BF", userId: null });
    expect(q.items).toHaveLength(5);
  });
  it("never goes past about 100 a week", async () => {
    const q = await dailyQueue(fakeDb({ rows, week: 95 }), { silo: "BF", userId: null });
    expect(q.items).toHaveLength(5);
    const none = await dailyQueue(fakeDb({ rows, week: 100 }), { silo: "BF", userId: null });
    expect(none.items).toHaveLength(0);
  });
  it("records a status and a profile link", async () => {
    const db = fakeDb({});
    const r = await setLinkedInStatus(db, "c1", "invited", null, "https://www.linkedin.com/in/jane/");
    expect(r).toMatchObject({ linkedin_status: "invited", linkedin_url: "https://www.linkedin.com/in/jane/" });
  });
});

// BF_SERVER_LINKEDIN_MORE_v1 (1)
describe("connection note and first message", () => {
  const contact = { id: "c1", silo: "BF", name: "Dan Lanchoney", first_name: "Dan", last_name: "Lanchoney", company_name: "Drladvisory", email: "dan@drladvisory.com", linkedin_url: null, owner_id: null };
  function db(extra: (sql: string, p: unknown[]) => any = () => null) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    return { calls, query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const x = extra(sql, params); if (x) return x;
      if (sql.includes("FROM contacts")) return { rows: [contact] };
      if (sql.includes("FROM linkedin_connect_settings")) return { rows: [] };
      if (sql.includes("FROM users")) return { rows: [{ n: "Todd Werboweski" }] };
      if (sql.includes("FROM tasks")) return { rows: [] };
      if (sql.includes("INSERT INTO tasks")) return { rows: [{ id: "t1" }] };
      throw new Error("unexpected " + sql);
    } };
  }
  it("fills in the first name, a real company and the sender", () => {
    expect(fillWording("Hi {first_name} at {company}, {my_name}", { first_name: "Dan", company: null, my_name: "Todd" })).toBe("Hi Dan at your business, Todd");
    expect(fillWording("Hi {first_name}", { name: "Jane Doe" })).toBe("Hi Jane");
  });
  it("gives the note for a contact, within LinkedIn's 300 characters, and the place to open", async () => {
    const n = await noteFor(db(), "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002");
    expect(n?.note.startsWith("Hi Dan, I'm with Boreal Financial")).toBe(true);
    expect(n!.note.length).toBeLessThanOrEqual(NOTE_MAX);
    expect(n?.open_url).toBe("https://www.linkedin.com/search/results/people/?keywords=Dan%20Lanchoney");
    expect(DEFAULT_WORDING.BI!.note).toContain("Boreal Risk Management");
    expect(DEFAULT_WORDING.BI!.note.toLowerCase()).not.toContain("insure ");
  });
  it("refuses a note longer than LinkedIn allows", async () => {
    await expect(saveConnectWording(db(), "BF", { note: "x".repeat(301) }, null)).rejects.toThrow(/300 characters/);
  });
  it("makes one task with the message written and their LinkedIn to open", async () => {
    const d = db();
    expect(await messageTaskFor(d, "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002")).toBe("t1");
    const ins = d.calls.find((c) => c.sql.includes("INSERT INTO tasks"))!;
    expect(ins.params[1]).toBe("Send LinkedIn message: Dan Lanchoney");
    expect(String(ins.params[2])).toContain("Thanks for connecting, Dan");
    expect(String(ins.params[2])).toContain("Todd Werboweski");
    expect(ins.params[5]).toMatch(/linkedin\.com\/search/);
    const again = db((sql) => (sql.includes("FROM tasks") ? { rows: [{ id: "t0" }] } : null));
    expect(await messageTaskFor(again, "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002")).toBe("t0");
  });
});
