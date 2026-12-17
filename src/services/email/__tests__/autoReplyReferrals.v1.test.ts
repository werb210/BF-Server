// BF_SERVER_AUTO_REPLY_REFERRALS_v1
import { describe, expect, it } from "vitest";
import { parseAutoReply } from "../autoReplyReferrals.js";

describe("people named in auto-replies", () => {
  it("reads the colleagues an out-of-office names, with phones, and not the sender", () => {
    const r = parseAutoReply("Automatic reply: An option your borrowers may not know about",
      "Thank you for reaching out. I will be out of the office indefinately.\n\nIf you need assistence please contact Tyler Wright at Tyler.Wright@shoreunitedbank.com (443 675 6196) or Megan Newcomb at Megan.Newcomb@shoreunitedbank.com (443 262 9318).\n\nThank you\nDave Kenney\nDavid.Kenney@shoreunitedbank.com | ShoreUnitedBank.com\nConnect with us: Facebook",
      "david.kenney@shoreunitedbank.com");
    expect(r.autoReply).toBe(true);
    expect(r.left).toBe(false);
    expect(r.referrals).toEqual([
      { email: "tyler.wright@shoreunitedbank.com", name: "Tyler Wright", phone: "443 675 6196" },
      { email: "megan.newcomb@shoreunitedbank.com", name: "Megan Newcomb", phone: "443 262 9318" },
    ]);
  });

  // BF_SERVER_AUTO_REPLY_PHONE_BEFORE_v1
  it("takes a phone (and name) written before the address", () => {
    const r = parseAutoReply("Automatic reply: PGI", "I am out of the office until Monday. For urgent matters please contact Susan Ferguson, 602-508-3729, sferguson@bncbank.com.", "jdoe@bncbank.com");
    expect(r.referrals).toEqual([{ email: "sferguson@bncbank.com", name: "Susan Ferguson", phone: "602-508-3729" }]);
    const r2 = parseAutoReply("Out of Office", "I am out of the office. Please reach Ally Toal at 818-312-8350 or ally@apexlf.com.", "bob@apexlf.com");
    expect(r2.referrals).toEqual([{ email: "ally@apexlf.com", name: "Ally Toal", phone: "818-312-8350" }]);
  });
  it("knows the sender has retired and keeps team inboxes", () => {
    const r = parseAutoReply("Automatic reply: Hello",
      "My last day of employment with Dakota Business Lending is April 15th. I have transitioned into retirement. For new loan projects in North Dakota please contact Emily Schroeder at eschroeder@dakotabusinesslending.com. For existing loan servicing questions contact servicing@dakotabusinesslending.com.",
      "sschake@dakotabusinesslending.com");
    expect(r.left).toBe(true);
    expect(r.referrals.map((x) => x.email)).toEqual(["eschroeder@dakotabusinesslending.com", "servicing@dakotabusinesslending.com"]);
    expect(r.referrals[0]!.name).toBe("Emily Schroeder");
  });

  it("ignores ordinary replies and other companies' addresses", () => {
    expect(parseAutoReply("Re: An option", "Call me at bob@other.com", "a@bank.com").referrals).toEqual([]);
    expect(parseAutoReply("Automatic reply: x", "Contact bob@gmail.com", "a@bank.com").referrals).toEqual([]);
  });
});

// BF_SERVER_AUTO_REPLY_DETECTION_v2
import { isAutoReply } from "../autoReplyReferrals";
describe("auto-reply detection v2", () => {
  it("catches help-desk acknowledgements, out-of-office openings and auto headers", () => {
    expect(isAutoReply("RE: Personal guarantees", "Thank you for contacting Bangor Savings Bank Support. We have received your inquiry and we'll be in touch within 2 business days.")).toBe(true);
    expect(isAutoReply("Re: quick question", "Hello, I am currently out of the office until December 2 with limited access to email.")).toBe(true);
    expect(isAutoReply("Your request [Case #48213]", "Someone will follow up.")).toBe(true);
    expect(isAutoReply("Re: hi", "ok", [{ name: "Auto-Submitted", value: "auto-replied" }])).toBe(true);
  });
  it("leaves real replies alone", () => {
    expect(isAutoReply("Re: Personal guarantees", "Hi Andrew, I hope you had a wonderful Thanksgiving! We should catch up soon. I passed this to our SBA team.")).toBe(false);
    expect(isAutoReply("Re: PGI", "Thanks, not interested at this time.")).toBe(false);
    expect(isAutoReply("Re: hi", "ok", [{ name: "Auto-Submitted", value: "no" }])).toBe(false);
  });
});

describe("BF_SERVER_AUTO_REPLY_NAME_DASH_v1", () => {
  it("reads the name before an em dash", () => {
    const r = parseAutoReply("Automatic reply: An option your borrowers may not know about",
      "Thank you for reaching out. Roxanne Reed is no longer with CCI. For assistance, please contact: Atiya Ward —award@ccifund.org. Your message has not been forwarded.",
      "rreed@ccifund.org");
    expect(r).toEqual({ autoReply: true, left: true, referrals: [{ email: "award@ccifund.org", name: "Atiya Ward", phone: null }] });
  });
});


describe("BF_SERVER_AUTO_REPLY_PHONE_ONLY_v1", () => {
  it("keeps a colleague named with only a phone number", () => {
    const body = "Hi,\n\nThank you for your message.\n\nPlease note I am away from the office.\n\nThis inbox is being monitored and someone will respond to you shortly. For urgent requests, please contact Lina Roberge 514-286-4555.\n\nThanks,\n\nStephen Cohen";
    const r = parseAutoReply("Automatic reply: Last note from me", body, "scohen@rcap.test");
    expect(r.referrals).toEqual([]);
    expect(r.phoneOnly).toEqual([{ name: "Lina Roberge", phone: "514-286-4555" }]);
  });
  it("does not repeat a colleague who also has an email, or a help-desk line", () => {
    const body = "I am out of the office today. If you require immediate assistance, please contact dealer support, lending or funding at 1-855-463-3577 or support@gm.test. You can also reach out to Stewart Dionne at 416-272-0309 or stewart.dionne@gm.test.";
    const r = parseAutoReply("Automatic reply: Last note from me", body, "angela@gm.test");
    expect(r.referrals.map((x) => x.name)).toContain("Stewart Dionne");
    expect(r.phoneOnly ?? []).toEqual([]);
  });
});
