// BF_SERVER_MAYA_PRODUCTIVITY_v1 - document chaser, client status texts, pre-call brief, repeat funding, Monday briefing.
import { describe, expect, it } from "vitest";
import { chaserMessage, runDocumentChaser } from "../documents/documentChaser.js";
import { looksLikeStatusQuestion, statusAnswer } from "../clientStatusText.js";
import { preCallBrief } from "../calls/preCallBrief.js";
import { runRepeatFunding } from "../repeatFunding.js";
import { briefingEmail, runWeeklyBriefing } from "../weeklyBriefing.js";

// Alberta is UTC-6: 2026-12-29 is a Tuesday, 2026-12-28 a Monday.
const TUE_10AM = new Date("2026-12-29T16:00:00Z");
const MON_8AM = new Date("2026-12-28T14:05:00Z");

function db(handler: (sql: string, params: unknown[]) => any) {
  const calls: Array<[string, unknown[]]> = [];
  return { calls, query: async (sql: string, params: unknown[] = []) => { calls.push([sql, params]); return handler(sql, params) ?? { rows: [] }; } };
}

describe("document chaser", () => {
  it("writes one plain message listing what is wrong or missing", () => {
    const m = chaserMessage("Sam", { unreadable: ["scan.jpg"], misfiled: ["cheque.pdf looks like a void cheque, not bank statements."], missingMonths: ["Nov 2026"], stillNeeded: ["Government ID"] })!;
    expect(m.sms).toMatch(/^Boreal Financial: Hi Sam/);
    expect(m.body).toMatch(/couldn't read scan\.jpg/);
    expect(m.body).toMatch(/Nov 2026/);
    expect(m.body).toMatch(/Government ID/);
    expect(chaserMessage("Sam", { unreadable: [], misfiled: [], missingMonths: [], stillNeeded: [] })).toBeNull();
  });

  it("sends nothing on Sunday or at night", async () => {
    const d = db(() => ({ rows: [] }));
    expect(await runDocumentChaser(d, new Date("2026-12-27T18:00:00Z"))).toBe(0);
    expect(await runDocumentChaser(d, new Date("2026-12-29T04:00:00Z"))).toBe(0);
    expect(d.calls).toHaveLength(0);
  });

  it("tells the client once and logs it, and skips an unchanged list", async () => {
    let lastHash: string | null = null;
    const sent: string[] = [];
    const d = db((sql, params) => {
      if (sql.includes("FROM documents d JOIN applications a")) return { rows: [{ id: "app-1", phone: "4035550100", first_name: "Sam" }] };
      if (sql.includes("FROM application_required_documents")) return { rows: [{ document_category: "government_id" }] };
      if (sql.includes("SELECT content_hash FROM document_chaser_log")) return { rows: lastHash ? [{ content_hash: lastHash }] : [] };
      if (sql.includes("INSERT INTO document_chaser_log")) { lastHash = String(params[1]); return { rows: [] }; }
      return { rows: [] };
    });
    const notify = async (n: any) => { sent.push(n.sms); return { channel: "sms" }; };
    expect(await runDocumentChaser(d, TUE_10AM, notify)).toBe(1);
    expect(sent[0]).toMatch(/Still needed/);
    expect(await runDocumentChaser(d, TUE_10AM, notify)).toBe(0);
  });
});

describe("client status texts", () => {
  it("recognises status questions and leaves other texts alone", () => {
    for (const s of ["Any update?", "where's my file", "How is my application going?", "any news", "Have you heard back?"]) expect(looksLikeStatusQuestion(s)).toBe(true);
    for (const s of ["Sure, call me at 3", "Here are the statements", "thanks!"]) expect(looksLikeStatusQuestion(s)).toBe(false);
  });

  it("answers from the file", async () => {
    const d = db((sql) => {
      if (sql.includes("staff_name = 'Maya (auto)'")) return { rows: [] };
      if (sql.includes("FROM applications a JOIN contacts c")) return { rows: [{ id: "app-1", pipeline_state: "Off to Lender", funded_at: null, first_name: "Sam", offers: 0 }] };
      return { rows: [] };
    });
    const a = await statusAnswer(d, "11111111-1111-1111-1111-111111111111", "any update?");
    expect(a).toMatch(/Hi Sam, your file is with the lender/);
  });

  it("stays quiet without an application or after a recent answer", async () => {
    expect(await statusAnswer(db(() => ({ rows: [] })), "11111111-1111-1111-1111-111111111111", "any update?")).toBeNull();
    expect(await statusAnswer(db((sql) => (sql.includes("Maya (auto)") ? { rows: [{}] } : { rows: [] })), "11111111-1111-1111-1111-111111111111", "any update?")).toBeNull();
  });
});

describe("pre-call brief", () => {
  it("lists what the file cannot answer yet", async () => {
    const d = db((sql) => {
      if (sql.includes("FROM contacts c LEFT JOIN companies")) return { rows: [{ id: "c-1", name: "Sam Lee", company: "Acme" }] };
      if (sql.includes("FROM applications WHERE contact_id")) return { rows: [{ id: "app-1", business: "Acme", pipeline_state: "In Review", requested_amount: 50000, metadata: { annualRevenue: "500k" }, updated_at: new Date() }] };
      return { rows: [] };
    });
    const b = await preCallBrief(d, { contactId: "c-1" });
    expect(b.lines[0]).toBe("Sam Lee, Acme");
    expect(b.questions).toContain("How long have you been in business?");
    expect(b.questions).not.toContain("What are your monthly sales, roughly?");
  });
});

describe("repeat-funding spotter", () => {
  it("creates one call task per funded client", async () => {
    const d = db((sql) => {
      if (sql.includes("SELECT * FROM (")) return { rows: [{ id: "app-1", contact_id: "c-1", owner: null, business: "Acme", reason: "was funded about a year ago" }] };
      if (sql.includes("INSERT INTO repeat_funding_signals")) return { rows: [{ application_id: "app-1" }] };
      if (sql.includes("INSERT INTO tasks")) return { rows: [{ id: "t-1" }] };
      return { rows: [] };
    });
    expect(await runRepeatFunding(d)).toBe(1);
    expect(d.calls.find(([s]) => s.includes("INSERT INTO tasks"))![1][0]).toBe("Acme may need more funding");
  });
});

describe("Monday briefing", () => {
  it("only runs Monday morning and sends once per person", async () => {
    expect(await runWeeklyBriefing(db(() => ({ rows: [] })), TUE_10AM)).toBe(0);
    const sent: string[] = [];
    const d = db((sql) => {
      if (sql.includes("FROM users WHERE active = true")) return { rows: [{ id: "u-1", email: "todd@example.com", first_name: "Todd" }] };
      if (sql.includes("INSERT INTO weekly_briefing_log")) return { rows: [{ user_id: "u-1" }] };
      return { rows: [{}] };
    });
    expect(await runWeeklyBriefing(d, MON_8AM, { send: async (to) => { sent.push(to); }, build: async () => [] })).toBe(1);
    expect(sent).toEqual(["todd@example.com"]);
  });

  it("writes the numbers it was given", () => {
    const m = briefingEmail("Todd", { newApps: 3, submitted: 2, funded: { n: 1, amount: 50000 }, offersWaiting: { n: 0, amount: 0 }, openPipeline: { n: 9, amount: 900000 }, stuck: [],
      maya: { tasks: 4, callSummaries: 5, docMessages: 2, callFlags: 1, repeatLeads: 0 }, bi: { policies_bound: 2 } }, "https://x");
    expect(m.subject).toBe("Your Monday briefing: 1 funded, 9 open files");
    expect(m.html).toMatch(/Policies bound: <strong>2/);
    expect(m.html).toMatch(/\$900,000/);
  });
});

import { runPgiCrossSell, CROSS_SELL_SQL } from "../pgiCrossSell.js";
describe("PGI cross-sell", () => {
  it("creates one task per file and marks the file", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const d = { query: async (sql: string, params: unknown[] = []) => {
      calls.push([sql, params]);
      if (sql.includes("SELECT DISTINCT ON (a.id)")) return { rows: [{ id: "app-1", owner: null, contact_id: null, business: "Acme", lender_name: "Lender Co" }] };
      if (sql.includes("UPDATE applications SET metadata")) return { rows: [{ id: "app-1" }] };
      return { rows: [] };
    } };
    expect(await runPgiCrossSell(d)).toBe(1);
    expect(calls.find(([s]) => s.includes("INSERT INTO tasks"))![1][0]).toBe("Offer PGI to Acme");
    expect(CROSS_SELL_SQL).toMatch(/pgi_opt_in/);
  });
});
