// BF_SERVER_LINKEDIN_ADS_CONNECT_v1 / BF_SERVER_LINKEDIN_LEAD_SYNC_v1 / BF_SERVER_LINKEDIN_AUDIENCE_PUSH_v1
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adsConnectUrl, adsScopes, finishAdsConnect, resetLinkedInTokenCacheForTests } from "../adsAuth.js";
import { parseAnswers, parseFormUrn, questionsOf, syncLinkedInLeads } from "../leadSync.js";
import { pushLinkedInAudience } from "../audiences.js";
import { resetVendorKeysForTests } from "../../../integrations/vendorKeys.js";

const ENV = ["LINKEDIN_ADS_CLIENT_ID", "LINKEDIN_ADS_CLIENT_SECRET", "LINKEDIN_ADS_REFRESH_TOKEN", "LINKEDIN_ADS_ACCOUNT_ID", "LINKEDIN_ADS_SCOPES"];
beforeEach(() => {
  resetVendorKeysForTests(); resetLinkedInTokenCacheForTests();
  for (const k of ENV) delete process.env[k];
  process.env.LINKEDIN_ADS_CLIENT_ID = "cid";
  process.env.LINKEDIN_ADS_CLIENT_SECRET = "csecret";
});
afterEach(() => { resetVendorKeysForTests(); for (const k of ENV) delete process.env[k]; });

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const FORM = {
  name: "Equipment financing",
  content: { questions: [
    { questionId: 11, name: "firstName", predefinedField: "FIRST_NAME", question: { localized: { en_US: "First name" } } },
    { questionId: 12, name: "lastName", predefinedField: "LAST_NAME", question: { localized: { en_US: "Last name" } } },
    { questionId: 13, name: "email", predefinedField: "EMAIL", question: { localized: { en_US: "Email" } } },
    { questionId: 14, name: "companyName", predefinedField: "COMPANY_NAME", question: { localized: { en_US: "Company" } } },
    { questionId: 15, question: { localized: { en_US: "How much do you need?" } },
      questionDetails: { multipleChoiceQuestionDetails: { options: [{ id: 1, text: { localized: { en_US: "Under $100k" } } }, { id: 2, text: { localized: { en_US: "$100k+" } } }] } } },
  ] },
};
const LEAD = (id: string, email = "Jane@Acme.com") => ({
  id, testLead: false, submittedAt: 1765200000000, versionedLeadGenFormUrn: "urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)",
  formResponse: { answers: [
    { questionId: 11, answerDetails: { textQuestionAnswer: { answer: "Jane" } } },
    { questionId: 12, answerDetails: { textQuestionAnswer: { answer: "Doe" } } },
    { questionId: 13, answerDetails: { textQuestionAnswer: { answer: email } } },
    { questionId: 14, answerDetails: { textQuestionAnswer: { answer: "Acme Paving" } } },
    { questionId: 15, answerDetails: { multipleChoiceAnswer: { options: [2] } } },
  ] },
});

describe("LinkedIn Ads connect", () => {
  it("asks for the approved products' scopes unless told otherwise", () => {
    expect(adsScopes()).toEqual(["r_marketing_leadgen_automation", "rw_conversions", "rw_dmp_segments", "r_ads", "r_ads_reporting", "rw_ads", "r_organization_admin", "rw_events", "r_events", "w_organization_social", "r_basicprofile", "w_member_social", "r_organization_social", "rw_organization_admin"]);
    process.env.LINKEDIN_ADS_SCOPES = "r_ads, rw_conversions";
    expect(adsScopes()).toEqual(["r_ads", "rw_conversions"]);
    const url = new URL(adsConnectUrl("st"));
    expect(url.searchParams.get("redirect_uri")).toMatch(/\/api\/linkedin-ads\/callback$/);
    expect(url.searchParams.get("client_id")).toBe("cid");
  });

  it("saves the refresh token and the only ad account it can see", async () => {
    const saved = new Map<string, { key: string; value_enc: string; key_name: string }>();
    let socialUpdated = false;
    const db = { async query(sql: string, p: unknown[] = []) {
      if (/INSERT INTO vendor_keys/.test(sql)) { saved.set(String(p[0]), { key: String(p[0]), value_enc: String(p[1]), key_name: String(p[2]) }); return { rows: [] }; }
      if (/FROM vendor_keys/.test(sql)) return { rows: [...saved.values()] };
      if (/linkedin_ads_connection/.test(sql)) return { rows: [] };
      if (/UPDATE social_accounts/.test(sql)) { socialUpdated = true; return { rows: [] }; } // BF_SERVER_LINKEDIN_ONE_TOKEN_v1
      throw new Error("unexpected sql " + sql);
    } };
    const http = async (url: string) => {
      if (url.includes("oauth/v2/accessToken")) return json({ access_token: "at", expires_in: 5000, refresh_token: "rt_1", refresh_token_expires_in: 31536000, scope: "rw_conversions" });
      if (url.includes("/adAccountUsers")) return json({ elements: [{ account: "urn:li:sponsoredAccount:5551234", role: "ACCOUNT_MANAGER" }] });
      throw new Error("unexpected " + url);
    };
    const out = await finishAdsConnect(db as any, "code", null, http as any);
    expect(out.accountId).toBe("5551234");
    expect(saved.has("LINKEDIN_ADS_REFRESH_TOKEN")).toBe(true);
    expect(saved.has("LINKEDIN_ADS_ACCOUNT_ID")).toBe(true);
    expect(socialUpdated).toBe(true); // the same sign-in replaces the social-posting one
  });
});

describe("LinkedIn Lead Sync parsing", () => {
  it("maps predefined fields and multiple-choice labels", () => {
    expect(parseFormUrn("urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)")).toEqual({ formId: "3162", version: "1" });
    const qs = questionsOf(FORM);
    const p = parseAnswers(LEAD("a"), qs);
    expect(p.fields).toMatchObject({ first_name: "Jane", last_name: "Doe", email: "Jane@Acme.com", company: "Acme Paving" });
    expect(p.answers.find((a) => a.question === "How much do you need?")?.answer).toBe("$100k+");
  });
});

function leadDb() {
  const state = { leads: new Map<string, any>(), contacts: [] as any[], tasks: [] as any[], forms: new Map<string, any>(), companies: [] as any[] };
  const db = {
    state,
    async query(sql: string, p: unknown[] = []) {
      const s = sql.replace(/\s+/g, " ").trim();
      if (/SELECT max\(submitted_at\)/.test(s)) return { rows: [{ at: null }] };
      if (/FROM linkedin_lead_forms WHERE form_id/.test(s)) { const f = state.forms.get(String(p[0])); return { rows: f ? [f] : [] }; }
      if (/INSERT INTO linkedin_lead_forms/.test(s)) { state.forms.set(String(p[0]), { name: p[1], silo: "BF", questions: JSON.parse(String(p[2])), version: p[3] }); return { rows: [] }; }
      if (/SELECT contact_id.* FROM linkedin_leads WHERE id/.test(s)) { const l = state.leads.get(String(p[0])); return { rows: l ? [l] : [] }; }
      if (/INSERT INTO linkedin_leads/.test(s)) { if (!state.leads.has(String(p[0]))) state.leads.set(String(p[0]), { id: p[0], contact_id: null, silo: p[4], lead_type: p[11], email: p[6], bi_forwarded_at: null }); return { rows: [] }; }
      if (/UPDATE linkedin_leads SET bi_forwarded_at/.test(s)) { state.leads.get(String(p[0])).bi_forwarded_at = "now"; return { rows: [] }; }
      if (/UPDATE linkedin_leads SET contact_id/.test(s)) { Object.assign(state.leads.get(String(p[0])), { contact_id: p[1], task_id: p[2] }); return { rows: [] }; }
      if (/FROM contacts WHERE silo = \$1 AND merged_into_id IS NULL/.test(s)) {
        const hit = state.contacts.find((c) => c.silo === p[0] && p[1] && String(c.email).toLowerCase() === p[1]);
        return { rows: hit ? [{ id: hit.id }] : [] };
      }
      if (/FROM companies WHERE lower\(name\)/.test(s)) return { rows: [] };
      if (/INSERT INTO companies/.test(s)) { const row = { id: "00000000-0000-4000-8000-0000000000c1", name: p[1] }; state.companies.push(row); return { rows: [row] }; }
      if (/INSERT INTO contacts/.test(s)) { const row = { id: String(p[0]), email: p[4], silo: p[17], name: p[1] }; state.contacts.push(row); return { rows: [row] }; }
      if (/UPDATE contacts SET tags/.test(s)) return { rows: [] };
      if (/FROM tasks WHERE contact_id/.test(s)) return { rows: state.tasks.filter((t) => t.contact_id === p[0]) };
      if (/AS user_id/.test(s)) return { rows: [{ user_id: "00000000-0000-4000-8000-0000000000aa" }] };
      if (/INSERT INTO tasks/.test(s)) { const t = { id: `t${state.tasks.length + 1}`, contact_id: p[5], title: p[1], type: "TODO" }; state.tasks.push(t); return { rows: [{ id: t.id }] }; }
      if (/linkedin_ads_connection/.test(s)) return { rows: [] };
      throw new Error("unexpected sql " + s);
    },
  };
  return db;
}

describe("LinkedIn Lead Sync", () => {
  it("is off until connected with an ad account", async () => {
    const out = await syncLinkedInLeads({ db: leadDb() as any, http: (async () => { throw new Error("no call"); }) as any });
    expect(out.configured).toBe(false);
  });

  it("turns each new lead into one contact and one task, and skips it the next time", async () => {
    process.env.LINKEDIN_ADS_REFRESH_TOKEN = "rt"; process.env.LINKEDIN_ADS_ACCOUNT_ID = "5551234";
    const db = leadDb();
    const calls: string[] = [];
    const http = async (url: string) => {
      calls.push(url);
      if (url.includes("oauth/v2/accessToken")) return json({ access_token: "at", expires_in: 5000 });
      if (url.includes("/leadForms/3162")) return json(FORM);
      if (url.includes("/leadFormResponses")) return json({ elements: [LEAD("lead-1"), { ...LEAD("lead-test"), testLead: true }] });
      throw new Error("unexpected " + url);
    };
    const emitted: string[] = [];
    const deps = { db: db as any, http: http as any, rotate: async () => null, emitCreated: (id: string) => { emitted.push(id); } };
    const first = await syncLinkedInLeads(deps);
    expect(first).toMatchObject({ configured: true, added: 1, contactsCreated: 1, skipped: 1, failed: 0 });
    expect(db.state.contacts[0]).toMatchObject({ email: "jane@acme.com", silo: "BF" });
    expect(db.state.tasks).toHaveLength(1);
    expect(db.state.tasks[0].title).toBe("Follow up Jane Doe: LinkedIn lead form");
    expect(emitted).toHaveLength(1);
    expect(calls.find((u) => u.includes("/leadFormResponses"))).toContain("owner=(sponsoredAccount:urn%3Ali%3AsponsoredAccount%3A5551234)");
    const again = await syncLinkedInLeads(deps);
    expect(again.added).toBe(0);
    expect(db.state.contacts).toHaveLength(1);
    expect(db.state.tasks).toHaveLength(1);
  });
});

describe("BF_SERVER_LINKEDIN_AD_LEADS_TO_BI_v1", () => {
  it("a Boreal Risk Management (BI) form's lead is sent to BI-Server once; a failed send is tried again next sync", async () => {
    process.env.LINKEDIN_ADS_REFRESH_TOKEN = "rt"; process.env.LINKEDIN_ADS_ACCOUNT_ID = "5551234";
    const db = leadDb();
    db.state.forms.set("3162", { name: "PGI one-pager", silo: "BI", questions: questionsOf(FORM), version: "1" });
    const http = async (url: string) => {
      if (url.includes("oauth/v2/accessToken")) return json({ access_token: "at", expires_in: 5000 });
      if (url.includes("/leadFormResponses")) return json({ elements: [LEAD("lead-bi")] });
      throw new Error("unexpected " + url);
    };
    const sent: any[] = [];
    let fail = true;
    const forwardLeadToBi = async (d: any, id: string, person: any) => {
      sent.push(person);
      if (fail) return;
      await d.query(`UPDATE linkedin_leads SET bi_forwarded_at = now() WHERE id = $1`, [id]);
    };
    const deps = { db: db as any, http: http as any, rotate: async () => null, emitCreated: () => undefined, forwardLeadToBi };
    await syncLinkedInLeads(deps);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ email: "Jane@Acme.com", first_name: "Jane", company: "Acme Paving", form_name: "PGI one-pager" });
    expect(db.state.contacts[0]).toMatchObject({ silo: "BI" });
    fail = false;
    await syncLinkedInLeads(deps); // the failed send goes again
    await syncLinkedInLeads(deps); // and then not any more
    expect(sent).toHaveLength(2);
    expect(db.state.tasks).toHaveLength(1);
  });
  it("a BF form's lead stays in BF", async () => {
    const db = leadDb();
    const http = async (url: string) => {
      if (url.includes("oauth/v2/accessToken")) return json({ access_token: "at", expires_in: 5000 });
      if (url.includes("/leadForms/3162")) return json(FORM);
      if (url.includes("/leadFormResponses")) return json({ elements: [LEAD("lead-bf")] });
      throw new Error("unexpected " + url);
    };
    const sent: any[] = [];
    await syncLinkedInLeads({ db: db as any, http: http as any, rotate: async () => null, emitCreated: () => undefined, forwardLeadToBi: async (_d: any, _i: string, p: any) => { sent.push(p); } });
    expect(sent).toHaveLength(0);
  });
});

describe("Matched Audiences push", () => {
  it("creates the segment once, then adds new people and removes the ones gone", async () => {
    process.env.LINKEDIN_ADS_REFRESH_TOKEN = "rt"; process.env.LINKEDIN_ADS_ACCOUNT_ID = "5551234";
    const members = new Set<string>();
    let segment: string | null = null;
    const db = { async query(sql: string, p: any[] = []) {
      const s = sql.replace(/\s+/g, " ");
      if (/SELECT segment_id FROM linkedin_audiences/.test(s)) return { rows: segment ? [{ segment_id: segment }] : [] };
      if (/INSERT INTO linkedin_audiences/.test(s)) { segment = p[2]; return { rows: [] }; }
      if (/SELECT email_sha256 FROM linkedin_audience_members/.test(s)) return { rows: [...members].map((h) => ({ email_sha256: h })) };
      if (/INSERT INTO linkedin_audience_members/.test(s)) { for (const h of p[2]) members.add(h); return { rows: [] }; }
      if (/DELETE FROM linkedin_audience_members/.test(s)) { for (const h of p[2]) members.delete(h); return { rows: [] }; }
      if (/UPDATE linkedin_audiences/.test(s)) return { rows: [] };
      throw new Error("unexpected sql " + s);
    } };
    const sent: Array<{ action: string; n: number }> = [];
    const http = async (url: string, init?: RequestInit) => {
      if (url.includes("oauth/v2/accessToken")) return json({ access_token: "at", expires_in: 5000 });
      if (url.endsWith("/dmpSegments")) return new Response(null, { status: 201, headers: { "x-restli-id": "10804" } });
      if (url.includes("/dmpSegments/10804/users")) {
        expect((init?.headers as any)["X-RestLi-Method"]).toBe("BATCH_CREATE");
        const els = JSON.parse(String(init?.body)).elements;
        sent.push({ action: els[0].action, n: els.length });
        expect(els[0].userIds[0].idType).toBe("SHA256_EMAIL");
        return json({ elements: els.map(() => ({ status: 201 })) });
      }
      throw new Error("unexpected " + url);
    };
    const h = (c: string) => c.repeat(64);
    const first = await pushLinkedInAudience({ db: db as any, http: http as any, sleep: async () => {}, hashes: async () => [h("a"), h("b")] }, "BF", "seed", {});
    expect(first).toMatchObject({ created: true, segmentId: "10804", added: 2, removed: 0 });
    const second = await pushLinkedInAudience({ db: db as any, http: http as any, sleep: async () => {}, hashes: async () => [h("b"), h("c")] }, "BF", "seed", {});
    expect(second).toMatchObject({ created: false, added: 1, removed: 1 });
    expect(sent).toEqual([{ action: "ADD", n: 2 }, { action: "ADD", n: 1 }, { action: "REMOVE", n: 1 }]);
  });
});

// BF_SERVER_LINKEDIN_EVENTS_v1
import { eventIdOf, leadSources } from "../leadSync.js";
import { createLinkedInEvent, eventBody, privacyUrlFor } from "../events.js";

describe("LinkedIn events and page leads", () => {
  it("reads ads, event registrations and page forms, one source each", () => {
    const s = leadSources("5551234", ["77"]);
    expect(s.map((x) => x.leadType)).toEqual(["SPONSORED", "EVENT", "COMPANY"]);
    expect(s[1]!.owner).toBe("(organization:urn%3Ali%3Aorganization%3A77)");
    expect(leadSources("", ["77"]).map((x) => x.leadType)).toEqual(["EVENT", "COMPANY"]);
    expect(eventIdOf({ associatedEntity: { event: "urn:li:event:7123" } })).toBe("7123");
  });

  it("builds an in-person event with the silo's privacy policy on the registration form", () => {
    const b = eventBody({ organizationId: "77", name: "PGI lunch", startsAt: new Date("2027-03-14T18:00:00Z"), endsAt: new Date("2027-03-14T20:00:00Z"), format: "in_person", address: { city: "Austin", country: "us" }, silo: "BI" }) as any;
    expect(b.organizer).toBe("urn:li:organization:77");
    expect(b.type.inPerson.address).toEqual({ city: "Austin", country: "US" });
    expect(b.leadGenFormSpec.privacyPolicyUrl).toBe(privacyUrlFor("BI"));
  });

  it("creates the event, posts it on the page and remembers it", async () => {
    process.env.LINKEDIN_ADS_REFRESH_TOKEN = "rt";
    const calls: string[] = [];
    const http = async (url: string) => {
      calls.push(url);
      if (url.includes("oauth/v2/accessToken")) return json({ access_token: "at", expires_in: 5000 });
      if (url.endsWith("/rest/events")) return json({ id: "7123456" }, 201);
      if (url.endsWith("/rest/posts")) return new Response(null, { status: 201 });
      throw new Error("unexpected " + url);
    };
    const saved: unknown[][] = [];
    const db = { async query(_sql: string, p: unknown[] = []) { saved.push(p); return { rows: [] }; } };
    const out = await createLinkedInEvent(db as any, { organizationId: "77", name: "PGI lunch", startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 90_000_000), format: "online", url: "https://zoom.us/j/1", silo: "BI", biEventId: "11111111-1111-4111-8111-111111111111" }, http as any);
    expect(out).toMatchObject({ event_id: "7123456", url: "https://www.linkedin.com/events/7123456/", posted: true });
    expect(calls.filter((u) => u.includes("/rest/")).map((u) => u.split("/rest")[1])).toEqual(["/events", "/posts"]);
    expect(saved[0]).toContain("11111111-1111-4111-8111-111111111111");
  });
});
