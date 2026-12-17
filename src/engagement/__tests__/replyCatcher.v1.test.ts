// BF_SERVER_ENGAGEMENT_v1
import { describe, expect, it } from "vitest";
import { isKbReply, isOutsideSender, sentTo } from "../replyCatcher.js";
import { digestDue } from "../engagementWorker.js";
import { classifyReply } from "../classifyReply.js";

describe("reply catcher and digest timing", () => {
  it("files only outside senders", () => {
    expect(isOutsideSender("danny@armada.test")).toBe(true);
    expect(isOutsideSender("andrew.p@boreal.financial")).toBe(false);
    expect(isOutsideSender("sales@keystonecrm.online")).toBe(false);
    expect(isOutsideSender("no-reply@vendor.test")).toBe(false);
  });
  it("sends the digest once on weekday mornings in Edmonton", () => {
    const tueMorning = new Date("2026-12-01T14:30:00Z"); // 7:30 Edmonton
    expect(digestDue(tueMorning, null)).toEqual({ due: true, day: "2026-12-01" });
    expect(digestDue(tueMorning, "2026-12-01").due).toBe(false);
    expect(digestDue(new Date("2026-12-01T12:00:00Z"), null).due).toBe(false); // 5am
    expect(digestDue(new Date("2026-12-05T15:00:00Z"), null).due).toBe(false); // Saturday
  });
  it("labels replies the same way as BI", () => {
    expect(classifyReply("RE: x", "What does it cost?")).toBe("question");
  });
  // BF_SERVER_SENT_ITEMS_RESPONDED_v1
  it("a sent message counts as answering its outside recipients only", () => {
    const m = { toRecipients: [{ emailAddress: { address: "Pat@Bank.test" } }, { emailAddress: { address: "andrew.p@boreal.financial" } }],
      ccRecipients: [{ emailAddress: { address: "pat@bank.test" } }, { emailAddress: { address: "ops@lender.test" } }] };
    expect(sentTo(m)).toEqual(["pat@bank.test", "ops@lender.test"]);
  });
});

describe("BF_SERVER_REPLY_STOP_UNSUBSCRIBE_v1", () => {
  it("a reply that is just STOP is an unsubscribe", () => {
    expect(classifyReply("Re: Where the details come from", "STOP\n\nBest Regards\nEdward DeAngelis")).toBe("unsubscribe");
    expect(classifyReply("Re: hi", "Remove me.")).toBe("unsubscribe");
    expect(classifyReply("Re: hi", "Stop by our office next week")).not.toBe("unsubscribe");
  });
});

describe("BF_SERVER_PGI_KB_REPLY_v1", () => {
  it("recognises a reply to a knowledge-base questions email", () => {
    expect(isKbReply("RE: 2 new PGI questions from boreal.insure [PGI-Q A1B2C3]")).toBe(true);
    expect(isKbReply("Re: PGI Outreach")).toBe(false);
  });
});
