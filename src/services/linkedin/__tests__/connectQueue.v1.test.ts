// BF_SERVER_LINKEDIN_CONNECT_QUEUE_v1
import { describe, expect, it } from "vitest";
import { dailyQueue, normalizeLinkedInUrl, openUrlFor, setLinkedInStatus } from "../connectQueue.js";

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
