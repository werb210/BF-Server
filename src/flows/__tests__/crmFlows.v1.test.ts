// BF_SERVER_CRM_FLOWS_v1 - flow rules, job ids, footers and the worker's send step (database answered by SQL content).
import { describe, expect, it, vi } from "vitest";
vi.mock("../../db.js", () => ({ pool: { query: vi.fn() } }));
import { flowJobId, parseFlowJobId, withFooter, nextAfterSend, onOpen, onClick } from "../flowEngine.js";
import { isBiEvent } from "../../routes/sendgridWebhook.js";
import { sendDue, isSuppressed } from "../flowWorker.js";
import { starterEmails } from "../flowStarters.js";

const FLOW = "11111111-2222-3333-4444-555555555555";
const CONTACT = "99999999-8888-7777-6666-555555555555";

describe("CRM flows", () => {
  it("uses its own job id so the webhook never forwards these events to BI", () => {
    const id = flowJobId(FLOW, "e1");
    expect(id).toBe(`crmflow:${FLOW}:e1`);
    expect(parseFlowJobId(id)).toEqual({ flowId: FLOW, key: "e1" });
    expect(parseFlowJobId(`flow:${FLOW}:e1`)).toBeNull();
    expect(isBiEvent({ job_id: id })).toBe(false);
  });

  it("signs each business's emails with its own name, postal address and an unsubscribe link", () => {
    const ks = withFooter("<p>Hi</p>", "Keystone", "KS");
    expect(ks).toContain("Keystone (2630108 Alberta Ltd.), 450 Sparling Crt SW");
    expect(ks).toContain("Unsubscribe");
    expect(withFooter("<p>Hi</p>", "Boreal Financial", "BF")).toContain("Boreal Financial, 450 Sparling Crt SW");
  });

  it("keeps the BI rules: no open -> weekly follow-ups; open -> more details; click -> let's talk", () => {
    const now = new Date("2026-11-24T17:00:00Z");
    expect(nextAfterSend("e1", "none", now)?.key).toBe("n2");
    expect(onOpen({ track: "none", sentKeys: ["e1"], lastSentAt: now }, now)?.next?.key).toBe("o1");
    expect(onClick({ track: "none", sentKeys: ["e1"], lastSentAt: new Date(now.getTime() - 3_600_000) }, { at: now, url: "https://keystonecrm.online" })?.next?.key).toBe("c1");
  });

  it("has starter wording for all seven emails in each business", () => {
    for (const silo of ["BF", "KS"]) expect(Object.keys(starterEmails(silo)).sort()).toEqual(["c1", "e1", "n2", "n3", "n4", "o1", "o2"]);
  });

  it("never emails a suppressed address, from any business", async () => {
    const db = { query: vi.fn(async (sql: string) => (sql.includes("email_suppressions") ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 })) };
    expect(await isSuppressed(db as any, CONTACT, "x@example.com")).toBe(true);
  });

  it("sends a due email with the flow's job id and moves the person on", async () => {
    const updates: any[] = [];
    const db = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes("FROM crm_flow_members m") && sql.includes("JOIN crm_flows f")) {
          return { rows: [{ id: "m1", flow_id: FLOW, contact_id: CONTACT, track: "none", next_key: "e1", failures: 0, silo: "KS", flow_name: "Brokers",
            emails: { e1: { subject: "Hi {{first_name}}", body: "<p>Hello {{company}}</p>" } }, from_name: "Todd at Keystone", from_email: "sales@keystonecrm.online",
            reply_to: "sales@keystonecrm.online", link_url: "https://keystonecrm.online", booking_url: "", first_name: "Ann", full_name: "Ann Lee", company_name: "Lee Capital", contact_email: "ann@example.com" }] };
        }
        if (sql.includes("email_suppressions")) return { rows: [], rowCount: 0 };
        if (sql.includes("UPDATE crm_flow_members")) updates.push(params);
        return { rows: [], rowCount: 0 };
      }),
    };
    const send = vi.fn(async () => ({ ok: true }));
    const out = await sendDue(db as any, { send }, new Date("2026-11-24T17:00:00Z")); // 11:00 in Alberta, a Tuesday
    expect(out.sent).toBe(1);
    const m = (send.mock.calls[0] as any[])[0];
    expect(m.subject).toBe("Hi Ann");
    expect(m.fromEmail).toBe("sales@keystonecrm.online");
    expect(m.customArgs.job_id).toBe(`crmflow:${FLOW}:e1`);
    expect(m.html).toContain("Keystone (2630108 Alberta Ltd.)");
    expect(updates[0]?.[3]).toBe("n2");
  });

  // BF_SERVER_FLOW_SECOND_ADDRESS_v1
  it("after the last unopened email, starts the flow again on the second address a week later", async () => {
    const updates: Array<{ sql: string; params: any[] }> = [];
    const db = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes("FROM crm_flow_members m") && sql.includes("JOIN crm_flows f")) {
          return { rows: [{ id: "m1", flow_id: FLOW, contact_id: CONTACT, track: "none", next_key: "n4", failures: 0, round: 1, member_email: "ann@example.com", silo: "KS", flow_name: "Brokers",
            emails: { n4: { subject: "Last note", body: "<p>Bye</p>" } }, from_name: "", from_email: null, reply_to: null, link_url: "", booking_url: "",
            first_name: "Ann", full_name: "Ann Lee", company_name: "Lee Capital", contact_email: "ann@example.com", secondary_email: "Ann.Lee@Other.com" }] };
        }
        if (sql.includes("email_suppressions")) return { rows: [], rowCount: 0 };
        if (sql.includes("lower(email) = $2 AND id <> $3")) return { rows: [], rowCount: 0 };
        if (sql.includes("UPDATE crm_flow_members")) updates.push({ sql, params });
        return { rows: [], rowCount: 0 };
      }),
    };
    const send = vi.fn(async () => ({ ok: true }));
    const now = new Date("2026-11-24T17:00:00Z");
    await sendDue(db as any, { send }, now);
    const restart = updates.find((u) => u.sql.includes("round = 2"));
    expect(restart?.params[1]).toBe("ann.lee@other.com");
    expect(new Date(restart?.params[2]).getTime() - now.getTime()).toBeGreaterThanOrEqual(7 * 86_400_000);
  });

  it("sends the second round to the second address and never restarts it again", async () => {
    const updates: string[] = [];
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM crm_flow_members m") && sql.includes("JOIN crm_flows f")) {
          return { rows: [{ id: "m1", flow_id: FLOW, contact_id: CONTACT, track: "none", next_key: "n4", failures: 0, round: 2, member_email: "ann.lee@other.com", silo: "KS", flow_name: "Brokers",
            emails: { n4: { subject: "Last note", body: "<p>Bye</p>" } }, from_name: "", from_email: null, reply_to: null, link_url: "", booking_url: "",
            first_name: "Ann", full_name: "Ann Lee", company_name: "Lee Capital", contact_email: "ann@example.com", secondary_email: "ann.lee@other.com" }] };
        }
        if (sql.includes("UPDATE crm_flow_members")) updates.push(sql);
        return { rows: [], rowCount: 0 };
      }),
    };
    const send = vi.fn(async () => ({ ok: true }));
    await sendDue(db as any, { send }, new Date("2026-11-24T17:00:00Z"));
    expect((send.mock.calls[0] as any[])[0].to).toBe("ann.lee@other.com");
    expect(updates.some((u) => u.includes("round = 2"))).toBe(false);
  });

  it("does nothing without a different second address", async () => {
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const { startSecondRound } = await import("../flowWorker.js");
    expect(await startSecondRound(db as any, { id: "m1", flow_id: FLOW, contact_id: CONTACT, secondary_email: "ANN@example.com" }, "ann@example.com", new Date())).toBe(false);
    expect(await startSecondRound(db as any, { id: "m1", flow_id: FLOW, contact_id: CONTACT, secondary_email: null }, "ann@example.com", new Date())).toBe(false);
  });

  // BF_SERVER_REPLIES_FROM_MAILBOX_v1
  it("reads the sending mailbox, keeps emailing someone who is only away, and adds the colleague they name", async () => {
    const { stopRepliedMembers } = await import("../flowWorker.js");
    const calls: Array<[string, any[]]> = [];
    const db = { query: vi.fn(async (sql: string, params: any[] = []) => {
      calls.push([sql, params]);
      if (/SELECT mailbox, min\(since\)/.test(sql)) return { rows: [{ mailbox: "info@boreal.financial", since: "2026-11-20T00:00:00Z" }], rowCount: 1 };
      if (/FROM contacts c JOIN crm_flow_members m/.test(sql)) return { rows: [{ id: "c1", silo: "KS", company_id: null, company_name: "Dakota", tags: ["broker"], address_country: "US", name: "Emily S" }], rowCount: 1 };
      if (/SET status = 'stopped'/.test(sql)) return { rows: [{ contact_id: "c2", name: "Brokers" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }) };
    const replies = vi.fn(async () => ({ connected: true, replies: [
      { from: "emily@dakota.com", at: "2026-11-25T18:49:00Z", auto_reply: true, left: false, referrals: [{ email: "roxi@dakota.com", name: "Roxi Pfliiger", phone: null }] },
      { from: "ann@bank.com", at: "2026-11-25T18:50:00Z" },
    ] }));
    const n = await stopRepliedMembers(db as any, { send: vi.fn(), replies } as any, new Date("2026-11-25T19:00:00Z"));
    expect(replies).toHaveBeenCalledWith("info@boreal.financial", expect.any(Date));
    expect(calls.filter(([s]) => /SET status = 'stopped'/.test(s)).map(([, p]) => p[1])).toEqual(["ann@bank.com"]);
    expect(n).toBe(1);
    const ins = calls.find(([s]) => /INSERT INTO contacts/.test(s))!;
    expect(ins[1].slice(0, 4)).toEqual(["Roxi Pfliiger", "Roxi", "Pfliiger", "roxi@dakota.com"]);
    expect(ins[1][7]).toEqual(["broker", "referred by auto-reply"]);
    expect(ins[1][8]).toBe("KS");
  });
});

describe("BF_SERVER_REPLIES_PAGED_v1 / RETURN_PAUSE / PHONE_ONLY_v2", () => {
  it("reads every page of the mailbox", async () => {
    vi.resetModules();
    const pages = [
      { value: [{ from: { emailAddress: { address: "a@x.com" } }, receivedDateTime: "2026-12-10T00:00:00Z", subject: "Hi", body: { content: "hello" } }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skip=500" },
      { value: [{ from: { emailAddress: { address: "rlynn@avadek.com" } }, receivedDateTime: "2026-12-23T15:03:51Z", subject: "Automatic reply: Getting paid faster", body: { content: "I will be out returning Monday January 4th. Please contact John Beller ( jbeller@avadek.com) with questions." } }] },
    ];
    const fetchCalls: string[] = [];
    vi.doMock("../../db.js", () => ({ pool: { query: vi.fn(async () => ({ rows: [{ id: "u1" }] })) } }));
    vi.doMock("../../modules/o365/graphClient.js", () => ({ getGraphForUser: vi.fn(async () => ({ fetch: vi.fn(async (u: string) => { fetchCalls.push(u); return { ok: true, json: async () => pages[fetchCalls.length - 1] }; }) })) }));
    const { mailboxReplies } = await import("../flowSend.js");
    const r = await mailboxReplies("todd.w@boreal.financial", new Date("2026-12-09T00:00:00Z"));
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]).toBe("/me/messages?$skip=500");
    expect(r.replies.map((x) => x.from)).toEqual(["a@x.com", "rlynn@avadek.com"]);
    expect(r.replies[1]!.auto_reply).toBe(true);
    expect(r.replies[1]!.referrals?.[0]?.email).toBe("jbeller@avadek.com");
    vi.doUnmock("../../db.js"); vi.doUnmock("../../modules/o365/graphClient.js"); vi.resetModules();
  });
  it("finds the return date and resumes the next weekday morning", async () => {
    const { returnDate, resumeAt } = await import("../flowWorker.js");
    const now = new Date("2026-12-23T16:00:00Z");
    expect(returnDate("I will be out starting after today Friday the 18th and returning Monday January 4th.", now)?.toISOString().slice(0, 10)).toBe("2027-01-04");
    expect(returnDate("I am currently out of the office December 23, 2026 through January 4, 2027.", now)?.toISOString().slice(0, 10)).toBe("2027-01-04");
    expect(resumeAt(new Date("2027-01-04T15:00:00Z")).toISOString()).toBe("2027-01-05T15:00:00.000Z");
    expect(resumeAt(new Date("2027-01-08T15:00:00Z")).toISOString()).toBe("2027-01-11T15:00:00.000Z"); // Friday -> Monday
  });
  it("pauses someone who is away, and adds a colleague named with only a phone number", async () => {
    const { stopRepliedMembers, _resetReplyCursor } = await import("../flowWorker.js");
    _resetReplyCursor();
    const calls: Array<[string, any[]]> = [];
    const db = { query: vi.fn(async (sql: string, params: any[] = []) => {
      calls.push([sql, params]);
      if (/SELECT mailbox, min\(since\)/.test(sql)) return { rows: [{ mailbox: "todd.w@boreal.financial", since: "2026-12-03T00:00:00Z" }], rowCount: 1 };
      if (/FROM contacts c JOIN crm_flow_members m/.test(sql)) return { rows: [{ id: "c1", silo: "BF", company_id: null, company_name: "AVAdek", tags: ["Construction – SLF"], address_country: "US", name: "Rob Lynn" }], rowCount: 1 };
      if (/UPDATE crm_flow_members SET next_at/.test(sql)) return { rows: [{ contact_id: "c1" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }) };
    const replies = vi.fn(async () => ({ connected: true, replies: [
      { from: "rlynn@avadek.com", at: "2026-12-23T15:03:51Z", subject: "Automatic reply: Getting paid faster", snippet: "I will be out returning Monday January 4th.",
        auto_reply: true, left: false, referrals: [], phone_only: [{ name: "Xipatli Ramirez", phone: "713-400-6927" }] },
    ] }));
    await stopRepliedMembers(db as any, { send: vi.fn(), replies } as any, new Date("2026-12-23T16:00:00Z"));
    const pause = calls.find(([s]) => /UPDATE crm_flow_members SET next_at/.test(s))!;
    expect(pause[1]).toEqual(["rlynn@avadek.com", new Date("2027-01-05T15:00:00.000Z")]);
    const ins = calls.find(([s]) => /INSERT INTO contacts/.test(s) && /phone/.test(s))!;
    expect(ins[1].slice(0, 4)).toEqual(["Xipatli Ramirez", "Xipatli", "Ramirez", "713-400-6927"]);
    expect(calls.some(([s]) => /SET status = 'stopped'/.test(s))).toBe(false);
    // the next pass reads only from about the last read
    await stopRepliedMembers(db as any, { send: vi.fn(), replies } as any, new Date("2026-12-23T16:01:00Z"));
    expect((replies.mock.calls[1] as any[])[1].toISOString()).toBe("2026-12-23T15:45:00.000Z");
  });
});
