import { tryVerifyServiceToken } from "../auth/serviceTokens.js";
import { approvedMailbox } from "../pgi/mailPolicy.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import express from "express";
import request from "supertest";
import { parseNotice, pollMailbox, syncNotices } from "../pgi/mail.js";
import { authorized } from "../pgi/events.js";
import { conversionTotals, permitted, targetCampaign } from "../pgi/ads.js";
import { resetLinkedInTokenCacheForTests } from "../services/linkedin/adsAuth.js";
import { syncLinkedInLeads } from "../services/linkedin/leadSync.js";
import pgiRoutes from "../routes/pgi.js";
import { createCallTasks } from "../flows/flowWorker.js";

const secret = "bi-test-secret-dedicated-to-shared-events";
const binding = {
  user_id: "a",
  mailbox: "staff@example.test",
  account: "urn:li:person:staff",
  granted_at: new Date("2025-12-01"),
};
const address = (address: string) => ({ emailAddress: { address } });
const sender = address("messages-noreply@linkedin.com");
const notice = {
  internetMessageId: "<123@example.test>",
  receivedDateTime: "2025-12-02T09:00:00Z",
  subject: "Test User sent you a message: confidential",
  from: sender,
  sender,
  toRecipients: [address(binding.mailbox)],
  internetMessageHeaders: [
    {
      name: "Authentication-Results",
      value: "dkim=pass header.d=linkedin.com; dmarc=pass action=none header.from=linkedin.com;",
    },
  ],
};
const token = (extra: Record<string, unknown> = {}, key = secret) =>
  jwt.sign({ iss: "bi-server", aud: "bf-server", kind: "service", scope: "pgi:events", silo: "BI", ...extra }, key, {
    expiresIn: 120,
  });
beforeEach(() => {
  vi.stubEnv("PGI_EVENTS_JWT_SECRET", secret);
  vi.stubEnv("PGI_EVENTS_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetLinkedInTokenCacheForTests();
});

describe("PGI service boundary", () => {
  it("rejects missing scope, wrong silo, audience, issuer and fallback signatures", async () => {
    expect(authorized(token())).toBe(true);
    expect(tryVerifyServiceToken(token())).toBeNull();
    for (const claims of [{ scope: "" }, { silo: "BF" }, { aud: "agent" }, { iss: "agent" }, { kind: "staff" }])
      expect(authorized(token(claims))).toBe(false);
    expect(authorized(token({}, "other-key"))).toBe(false);
    const app = express().use(pgiRoutes);
    expect(
      (
        await request(app)
          .post("/events/claim")
          .set("Authorization", "Bearer " + token())
          .set("X-Silo", "BF")
      ).status,
    ).toBe(403);
    expect((await request(app).post("/events/claim").set("x-backend-token", secret)).status).toBe(403);
    vi.stubEnv("PGI_EVENTS_ENABLED", "false");
    expect(
      (
        await request(app)
          .post("/events/claim")
          .set("Authorization", "Bearer " + token())
      ).status,
    ).toBe(404);
  });
  it("does not create a click-triggered call even for a stale BI worker result", async () => {
    const query = vi.fn(async () => ({ rows: [{ silo: "BI", owner_id: "staff" }] }));
    expect(await createCallTasks({ query } as any)).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("authorized Microsoft 365 notifications", () => {
  it("revokes missing, duplicate and malformed mailbox assignments", () => {
    vi.stubEnv("PGI_MAIL_ACCOUNTS", JSON.stringify({ [binding.account]: binding.mailbox }));
    expect(approvedMailbox(binding.account)).toBe(binding.mailbox);
    expect(approvedMailbox("urn:li:person:another")).toBeNull();
    vi.stubEnv(
      "PGI_MAIL_ACCOUNTS",
      JSON.stringify({ [binding.account]: binding.mailbox, "urn:li:person:other": binding.mailbox.toUpperCase() }),
    );
    expect(approvedMailbox(binding.account)).toBeNull();
    vi.stubEnv("PGI_MAIL_ACCOUNTS", "{}");
    expect(approvedMailbox(binding.account)).toBeNull();
  });
  it("ignores spoofing, forwarding, mismatched recipients, old notices and ambiguous activity", () => {
    expect(parseNotice(notice, binding)).toMatchObject({ name: "Test User", kind: "message_notice" });
    expect(parseNotice({ ...notice, subject: "Test User accepted your invitation" }, binding)?.kind).toBe(
      "acceptance_notice",
    );
    for (const changes of [
      { from: address("messages-noreply@linkedin.com.example.test") },
      { sender: address("forwarder@example.test") },
      { toRecipients: [address("other@example.test")] },
      { toRecipients: [address(binding.mailbox), sender] },
      { receivedDateTime: "2025-11-30" },
      { subject: "Invitation no longer pending" },
      { subject: "Fwd: Test User sent you a message" },
      { internetMessageHeaders: [] },
      {
        internetMessageHeaders: [
          { name: "authentication-results", value: "dkim=fail; dmarc=fail" },
          ...notice.internetMessageHeaders,
        ],
      },
    ])
      expect(parseNotice({ ...notice, ...changes }, binding)).toBeNull();
  });
  it("requests sender-filtered metadata only, sends name-only evidence to review", async () => {
    const query = vi.fn(async () => ({ rows: [{ id: "a" }] }));
    const fetch = vi.fn(async () => Response.json({ value: [notice] }));
    await pollMailbox({ query } as any, binding, { fetch } as any);
    const url = decodeURIComponent(String(fetch.mock.calls[0]![0]));
    expect(url).toContain("from/emailAddress/address eq");
    expect(url).not.toContain("body");
    const args = query.mock.calls[0]![1] as any[];
    expect(args[1]).toBe(binding.account);
    expect(args.at(-1)).toBe("review");
    expect(JSON.stringify(args)).not.toMatch(/confidential|staff@example|dkim/i);
    query.mockClear();
    vi.stubEnv("PGI_MAIL_ENABLED", "false");
    await syncNotices({ query } as any);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("approved LinkedIn operations", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries({
      LINKEDIN_ADS_ACCOUNT_ID: "42",
      LINKEDIN_ADS_CLIENT_ID: "test",
      LINKEDIN_ADS_CLIENT_SECRET: "test",
      LINKEDIN_ADS_REFRESH_TOKEN: "test",
      PGI_AD_ACCOUNT_ID: "42",
      PGI_ADS_ENABLED: "true",
      PGI_CAMPAIGN_IDS: "12",
      PGI_JOB_TITLE_IDS: "9",
      PGI_COMPANY_AD_SEGMENT: "101",
      PGI_EXCLUSION_AD_SEGMENT: "102",
      PGI_FORM_IDS: "13",
    }))
      vi.stubEnv(k, v);
  });
  const account = {
    accounts: [{ id: "42" }],
    scopes: "r_ads rw_ads rw_dmp_segments r_ads_reporting r_marketing_leadgen_automation",
  };
  const db = { query: async () => ({ rows: [account] }) };
  it("fails closed on a wrong account, missing grant or disabled integration", async () => {
    expect(await permitted(db, "rw_ads")).toBe(true);
    expect(await permitted(db, "private_messages")).toBe(false);
    vi.stubEnv("PGI_AD_ACCOUNT_ID", "99");
    expect(await permitted(db, "rw_ads")).toBe(false);
    vi.stubEnv("PGI_AD_ACCOUNT_ID", "42");
    vi.stubEnv("PGI_ADS_ENABLED", "false");
    expect(await permitted(db, "rw_ads")).toBe(false);
  });
  it("preserves geography and exclusions, only targets an approved paused campaign and reports scoped totals", async () => {
    const http = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("accessToken")) return Response.json({ access_token: "access", expires_in: 5000 });
      if (url.includes("adAnalytics"))
        return Response.json({
          elements: [
            { pivotValues: ["urn:li:sponsoredCampaign:12"], clicks: 7, externalWebsiteConversions: 2 },
            { pivotValues: ["urn:li:sponsoredCampaign:111"], clicks: 45, externalWebsiteConversions: 14 },
          ],
        });
      if (init?.method === "POST") return Response.json({});
      return Response.json({
        status: "PAUSED",
        account: "urn:li:sponsoredAccount:42",
        targetingCriteria: {
          include: { and: [{ or: { "urn:li:adTargetingFacet:locations": ["urn:li:geo:7"] } }] },
          exclude: { or: { "urn:li:adTargetingFacet:audienceSegments": ["urn:li:adSegment:2"] } },
        },
      });
    });
    expect(await targetCampaign(db, "99", http)).toBe(false);
    expect(http).not.toHaveBeenCalled();
    expect(await targetCampaign(db, "12", http)).toBe(true);
    const post = String(http.mock.calls.at(-1)?.[1]?.body);
    for (const urn of ["geo:7", "title:9", "adSegment:101", "adSegment:102", "adSegment:2"])
      expect(post).toContain(urn);
    expect(post).not.toMatch(/ACTIVE|budget/i);
    expect(await conversionTotals(db, http)).toEqual({ days: 30, impressions: 0, clicks: 7, conversions: 2 });
  });
  it("keeps reserved leads out of BF even when permissions are missing and never copies free text", async () => {
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes("SELECT scopes")) return { rows: [account] };
      if (sql.includes("FROM linkedin_lead_forms"))
        return { rows: [{ silo: "BI", version: "1", questions: [{ id: "2", field: "email" }] }] };
      if (sql.includes("INSERT INTO pgi_events")) return { rows: [{ id: "e" }] };
      return { rows: [] };
    });
    const http = async (url: string) =>
      url.includes("accessToken")
        ? Response.json({ access_token: "access", expires_in: 5000 })
        : Response.json({
            elements: [
              {
                id: "lead1",
                submittedAt: Date.now(),
                versionedLeadGenFormUrn: "urn:li:versionedLeadGenForm:(urn:li:leadGenForm:13,1)",
                formResponse: {
                  answers: [
                    { questionId: 2, answerDetails: { textQuestionAnswer: { answer: "test@example.test" } } },
                    { questionId: 3, answerDetails: { textQuestionAnswer: { answer: "private" } } },
                  ],
                },
              },
            ],
          });
    expect((await syncLinkedInLeads({ db: { query }, http })).added).toBe(1);
    const event = query.mock.calls.find(([s]) => s.includes("INSERT INTO pgi_events"))!;
    expect(event[1]?.[1]).toBe("urn:li:sponsoredAccount:42");
    expect(JSON.stringify(event)).toContain("test@example.test");
    vi.stubEnv("PGI_ADS_ENABLED", "false");
    expect((await syncLinkedInLeads({ db: { query }, http })).skipped).toBe(1);
    expect(JSON.stringify(query.mock.calls)).not.toMatch(/private|INSERT INTO (contacts|tasks|linkedin_leads)/);
  });
});
