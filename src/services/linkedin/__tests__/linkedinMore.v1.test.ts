// BF_SERVER_LINKEDIN_MORE_v1 - page numbers and comments, lead follow-up, event emails, post drafts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetLinkedInTokenCacheForTests } from "../adsAuth.js";
import { pageComments, pageStats, replyToComment, resetPageCacheForTests } from "../pages.js";
import { runLeadFollowUp, rotateFormOwner, type FormFollowUp } from "../leadFollowUp.js";
import { dueKind, emailFor, sendEventEmails } from "../eventReminders.js";
import { draftPosts, brandOf } from "../../../social/drafts.js";
import { resetVendorKeysForTests } from "../../../integrations/vendorKeys.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => {
  resetVendorKeysForTests(); resetLinkedInTokenCacheForTests(); resetPageCacheForTests();
  process.env.LINKEDIN_ADS_CLIENT_ID = "cid"; process.env.LINKEDIN_ADS_CLIENT_SECRET = "sec"; process.env.LINKEDIN_ADS_REFRESH_TOKEN = "rt";
});
afterEach(() => { for (const k of ["LINKEDIN_ADS_CLIENT_ID", "LINKEDIN_ADS_CLIENT_SECRET", "LINKEDIN_ADS_REFRESH_TOKEN"]) delete process.env[k]; });

const orgDb = { query: async (sql: string) => (sql.includes("linkedin_ads_connection") ? { rows: [{ organizations: [{ id: "144243903", name: "Boreal Financial" }] }] } : { rows: [] }) };

describe("company page numbers and comments", () => {
  it("reads followers, totals and each recent post's numbers", async () => {
    const urls: string[] = [];
    const http = async (url: string) => {
      urls.push(url);
      if (url.includes("accessToken")) return json({ access_token: "at", expires_in: 3600 });
      if (url.includes("/networkSizes/")) return json({ firstDegreeSize: 412 });
      if (url.includes("shares=List")) return json({ elements: [{ share: "urn:li:share:9", totalShareStatistics: { impressionCount: 300, likeCount: 7, commentCount: 2, shareCount: 1, clickCount: 12, engagement: 0.07 } }] });
      if (url.includes("organizationalEntityShareStatistics")) return json({ elements: [{ totalShareStatistics: { impressionCount: 5000, likeCount: 80, commentCount: 9, shareCount: 4, clickCount: 150, engagement: 0.05 } }] });
      if (url.includes("/posts?q=author")) return json({ elements: [{ id: "urn:li:share:9", commentary: "Rates update", publishedAt: 1765200000000 }] });
      return json({}, 404);
    };
    const [p] = await pageStats(orgDb, http as any, true);
    expect(p).toMatchObject({ id: "144243903", followers: 412, totals: { impressions: 5000, likes: 80 } });
    expect(p!.posts[0]).toMatchObject({ urn: "urn:li:share:9", likes: 7, comments: 2, url: "https://www.linkedin.com/feed/update/urn:li:share:9/" });
    expect(urls.some((u) => u.includes("shares=List(urn%3Ali%3Ashare%3A9)"))).toBe(true);
  });

  it("lists comments, marks the ones the page answered, and replies as the page", async () => {
    const sent: any[] = [];
    const http = async (url: string, init?: RequestInit) => {
      if (url.includes("accessToken")) return json({ access_token: "at", expires_in: 3600 });
      if (url.includes("/posts?q=author")) return json({ elements: [{ id: "urn:li:share:9", commentary: "Rates update" }] });
      if (url.includes("/socialActions/") && init?.method === "POST") { sent.push(JSON.parse(String(init.body))); return json({ id: "c3" }, 201); }
      if (url.includes("/socialActions/")) return json({ elements: [
        { $URN: "urn:li:comment:(urn:li:share:9,1)", actor: "urn:li:person:abc", message: { text: "Great post" }, created: { time: 1765200000000 } },
        { $URN: "urn:li:comment:(urn:li:share:9,2)", actor: "urn:li:organization:144243903", message: { text: "Thanks!" }, parentComment: "urn:li:comment:(urn:li:share:9,1)", created: { time: 1765200100000 } },
      ] });
      return json({}, 404);
    };
    const list = await pageComments(orgDb, http as any);
    const theirs = list.find((c) => !c.from_page)!;
    expect(theirs).toMatchObject({ text: "Great post", author: "LinkedIn member", replied: true });
    await replyToComment(orgDb, { organization_id: "144243903", post_urn: "urn:li:share:9", comment_urn: theirs.urn, text: "Glad it helped" }, http as any);
    expect(sent[0]).toMatchObject({ actor: "urn:li:organization:144243903", parentComment: theirs.urn, message: { text: "Glad it helped" } });
    await expect(replyToComment(orgDb, { organization_id: "1", post_urn: "x", comment_urn: "y", text: "hi" }, http as any)).rejects.toThrow(/not connected/);
  });
});

describe("instant follow-up on a LinkedIn lead", () => {
  const form = (o: Partial<FormFollowUp> = {}): FormFollowUp => ({ auto_email_on: true, auto_email_subject: null, auto_email_body: null, sms_on: true, sms_consent_on_form: true, sms_body: null, flow_id: "11111111-1111-1111-1111-111111111111", owner_user_ids: [], rr_index: 0, ...o });
  const db = () => { const calls: string[] = []; return { calls, query: async (sql: string) => { calls.push(sql); if (sql.includes("sms_opt_out")) return { rows: [{ out: false }] }; if (sql.includes("INSERT INTO crm_flow_members")) return { rows: [{ id: "m1" }] }; return { rows: [] }; } }; };
  const lead = (consent: boolean) => ({ id: "L1", silo: "BI", contactId: "22222222-2222-2222-2222-222222222222", formName: "PGI for lenders", fields: { first_name: "Jane", email: "jane@bank.com", phone: "+14035550101" }, textConsent: consent });

  it("emails at once from the silo's name, texts only someone who ticked the form's permission box, and adds them to the flow", async () => {
    const emails: any[] = []; const texts: any[] = [];
    const d = db();
    const done = await runLeadFollowUp(d, form(), lead(true), { email: async (o: any) => { emails.push(o); return { ok: true, status: 202 }; }, sms: async (...a: any[]) => { texts.push(a); return { success: true }; } });
    expect(done).toEqual(["email", "sms", "flow"]);
    expect(emails[0]).toMatchObject({ to: "jane@bank.com", fromName: "Boreal Risk Management" });
    expect(emails[0].html).toContain("Hi Jane");
    expect(texts[0][1]).toContain("Reply STOP");
    const none: any[] = [];
    const d2 = db();
    expect(await runLeadFollowUp(d2, form(), lead(false), { email: async () => ({ ok: true, status: 202 }), sms: async (...a: any[]) => { none.push(a); } })).toEqual(["email", "flow"]);
    expect(none).toHaveLength(0);
    expect(await runLeadFollowUp(db(), form({ sms_consent_on_form: false }), lead(true), { email: async () => ({ ok: true, status: 202 }), sms: async (...a: any[]) => { none.push(a); } })).not.toContain("sms");
  });

  it("gives new leads to the form's chosen people in turn", async () => {
    const calls: Array<{ sql: string; p: unknown[] }> = [];
    const d = { query: async (sql: string, p: unknown[] = []) => { calls.push({ sql, p }); return { rows: [] }; } };
    const owner = await rotateFormOwner(d, "F1", form({ owner_user_ids: ["a", "b"], rr_index: 3 }), "c1");
    expect(owner).toBe("b");
    expect(calls.find((c) => c.sql.includes("UPDATE contacts"))?.p).toEqual(["c1", "b"]);
    expect(await rotateFormOwner(d, "F1", form(), "c1")).toBeNull();
  });
});

describe("LinkedIn event emails", () => {
  const start = new Date("2026-12-10T21:00:00Z");
  it("is due the day before, about an hour before, and after", () => {
    expect(dueKind(start, null, new Date("2026-12-09T22:00:00Z"))).toBe("day");
    expect(dueKind(start, null, new Date("2026-12-10T20:00:00Z"))).toBe("hour");
    expect(dueKind(start, null, new Date("2026-12-10T19:30:00Z"))).toBeNull();
    expect(dueKind(start, new Date("2026-12-10T22:00:00Z"), new Date("2026-12-11T00:00:00Z"))).toBe("after");
    expect(dueKind(start, new Date("2026-12-10T22:00:00Z"), new Date("2026-12-15T00:00:00Z"))).toBeNull();
  });
  it("sends each person each email once, from the silo's name", async () => {
    const sentTo: any[] = []; const claimed = new Set<string>();
    const db = { query: async (sql: string, p: unknown[] = []) => {
      if (sql.includes("FROM linkedin_events")) return { rows: [{ event_id: "77", silo: "BI", name: "PGI for lenders", url: "https://www.linkedin.com/events/77/", join_url: "https://zoom.us/j/1", starts_at: start.toISOString(), ends_at: null, followup_text: null }] };
      if (sql.includes("FROM linkedin_leads")) return { rows: [{ id: "L1", email: "jane@bank.com", first_name: "Jane", contact_id: null }] };
      if (sql.includes("INSERT INTO linkedin_event_mail")) { const k = p.join("|"); if (claimed.has(k)) return { rows: [] }; claimed.add(k); return { rows: [{ lead_id: "L1" }] }; }
      return { rows: [] };
    } };
    const send = async (o: any) => { sentTo.push(o); return { ok: true, status: 202 }; };
    expect(await sendEventEmails(db, new Date("2026-12-10T20:10:00Z"), send as any)).toEqual({ sent: 1, failed: 0 });
    expect(await sendEventEmails(db, new Date("2026-12-10T20:20:00Z"), send as any)).toEqual({ sent: 0, failed: 0 });
    expect(sentTo[0]).toMatchObject({ to: "jane@bank.com", fromName: "Boreal Risk Management", subject: "Starting soon: PGI for lenders" });
    expect(sentTo[0].html).toContain("https://zoom.us/j/1");
    expect(emailFor("after", { name: "X", starts_at: start, join_url: null, url: null, followup_text: "Book a call: https://b.test", silo: "BF" }, "Dan").html).toContain("Book a call");
  });
});

describe("Maya post drafts", () => {
  it("writes three drafts with the silo's brand rules and never says Boreal Insurance", async () => {
    let prompt = "";
    const ai = async (m: any[]) => { prompt = m[1].content; return "Boreal Insurance helps lenders.\n---\nDraft two is about personal guarantees for owners.\n---\nDraft three explains the product simply."; };
    const out = await draftPosts({ query: async () => ({ rows: [] }) }, "BI", { kind: "pgi" }, ai as any);
    expect(out).toHaveLength(3);
    expect(out[0]).toContain("Boreal Risk Management");
    expect(prompt).toContain("Never write 'Boreal Insurance'");
    expect(brandOf("BF").name).toBe("Boreal Financial");
    await expect(draftPosts({ query: async () => ({ rows: [] }) }, "BF", { kind: "custom" }, ai as any)).rejects.toThrow(/Write a few words/);
  });
  it("uses funded deals without client names, rounded", async () => {
    let prompt = "";
    const ai = async (m: any[]) => { prompt = m[1].content; return "One draft about funding wins for businesses.\n---\nTwo"; };
    const db = { query: async () => ({ rows: [{ product_category: "equipment_finance", funded_amount: "487500", funded_currency: "CAD", funded_at: new Date().toISOString() }] }) };
    await draftPosts(db, "BF", { kind: "funded" }, ai as any);
    expect(prompt).toContain("equipment finance, about 490 thousand CAD");
  });
});
