// BF_SERVER_EMAIL_CONTACTS_v1 - signature reading, which blank fields it fills, and contacts from sent mail.
import { describe, expect, it, vi } from "vitest";
import { parseSignature, topMessage, emailHtmlToText } from "../modules/crm/emailSignature.js";
import { createContactsFromSent, enrichFromSignature, normalizeEmailContactSettings, signatureFills, nameFromAddress } from "../modules/crm/emailContacts.js";
import { answerBySql } from "./helpers/answerBySql.js";
import { messagePathFor } from "../modules/o365/mailSubscriptions.js";

const HTML_SIG = `<div>Hi Todd,</div><div>Sounds good, send the file over.</div><br>
<div>Thanks,</div><div>Mark Fucinato</div><div>EVP &amp; Chief Credit Officer</div><div>Byline Bank</div>
<div>T: (773) 244-7000 | M: 312.555.0199</div><div>www.bylinebank.com</div>
<div>CONFIDENTIALITY NOTICE: this e-mail is intended only for the recipient.</div>
<div>From: Todd W &lt;todd.w@boreal.financial&gt;</div><div>Sent: Monday</div><div>Call me at 403-555-0100</div>`;

describe("reading an email signature", () => {
  it("finds title, company, office phone, mobile and website under the sender's name", () => {
    expect(parseSignature(HTML_SIG, "Mark Fucinato")).toEqual({
      title: "EVP & Chief Credit Officer", company: "Byline Bank", phone: "(773) 244-7000", mobile: "312.555.0199", website: "www.bylinebank.com",
    });
  });

  it("never reads the quoted thread underneath", () => {
    const text = emailHtmlToText("<p>Thanks</p><p>On Mon, Dec 1, 2026 at 9:00 AM Todd W wrote:</p><p>Todd W</p><p>Director</p><p>403-555-0100</p>");
    expect(topMessage(text).join(" ")).not.toContain("403");
    expect(parseSignature(text, "Todd W").phone).toBeNull();
  });

  it("takes no title or company when the sender's name is not in the signature", () => {
    const sig = parseSignature("Thanks,\nThe Team\nAcme Capital Inc.\nCell: 403 555 0101", "Jane Doe");
    expect(sig.title).toBeNull();
    expect(sig.company).toBeNull();
    expect(sig.mobile).toBe("403 555 0101");
  });

  it("skips fax numbers", () => {
    expect(parseSignature("Jane Doe\nBroker\nFax: 403 555 0109\nOffice: 403 555 0100", "Jane Doe").phone).toBe("403 555 0100");
  });
});

describe("which fields a signature fills", () => {
  const sig = { title: "CFO", company: "Acme Ltd", phone: "403 555 0100", mobile: "403 555 0101", website: null };
  it("fills only blanks", () => {
    expect(signatureFills({ job_title: "", phone: null, secondary_phone: null, company_name: null, company_id: null }, sig))
      .toEqual({ job_title: "CFO", company_name: "Acme Ltd", phone: "403 555 0100", secondary_phone: "403 555 0101" });
    expect(signatureFills({ job_title: "Owner", phone: "1", secondary_phone: "2", company_name: "X", company_id: null }, sig)).toEqual({});
  });
  it("does not add the company name to a contact already linked to a company, nor a mobile equal to the phone", () => {
    expect(signatureFills({ company_id: "co-1", phone: "(403) 555-0101" }, sig)).toEqual({ job_title: "CFO" });
  });
});

describe("settings", () => {
  it("defaults to work addresses only and signature filling on", () => {
    expect(normalizeEmailContactSettings(undefined)).toEqual({ create_from_sent: "work", enrich_from_signatures: true });
    expect(normalizeEmailContactSettings({ create_from_sent: "all", enrich_from_signatures: false })).toEqual({ create_from_sent: "all", enrich_from_signatures: false });
    expect(normalizeEmailContactSettings({ create_from_sent: "bogus" }).create_from_sent).toBe("work");
  });
  it("names a contact from the address when Outlook gave no name", () => {
    expect(nameFromAddress("jane.doe2@acme.com")).toBe("Jane Doe");
  });
  it("reads a shared mailbox's message from that mailbox", () => {
    expect(messagePathFor("users/info@boreal.financial/mailFolders('inbox')/messages", "abc")).toBe("/users/info@boreal.financial/messages/abc?$select=from,body");
    expect(messagePathFor("me/mailFolders('inbox')/messages", "abc")).toBe("/me/messages/abc?$select=from,body");
  });
});

describe("contacts from sent mail", () => {
  const db = (settings: unknown, existing: string[] = []) => {
    const query = vi.fn(answerBySql([
      [/FROM boreal_settings/, { rows: settings === undefined ? [] : [{ value: settings }] }],
      [/SELECT lower\(email\) AS e FROM contacts/, { rows: existing.map((e) => ({ e })) }],
      [/INSERT INTO contacts/, { rows: [{ id: "new" }], rowCount: 1 }],
    ]));
    return { pool: { query } as any, query };
  };
  const recips = [
    { address: "jane@acme.com", name: "Jane Doe" }, { address: "pal@gmail.com", name: "Pal" },
    { address: "andrew@boreal.financial" }, { address: "noreply@vendor.com" }, { address: "known@acme.com" }, { address: "blocked@law.com" },
  ];
  it("creates work-address recipients who are not in the CRM, and skips free mail, staff, robots and the never-log list", async () => {
    const { pool, query } = db(undefined, ["known@acme.com"]);
    const n = await createContactsFromSent(pool, "11111111-1111-4111-8111-111111111111", "BF", recips, (a) => a === "blocked@law.com");
    expect(n).toBe(1);
    const inserts = query.mock.calls.filter(([sql]) => /INSERT INTO contacts/.test(String(sql)));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]).toEqual(["Jane Doe", "Jane", "Doe", "jane@acme.com", "BF", "11111111-1111-4111-8111-111111111111"]);
  });
  it("includes free mail when set to everyone, and creates nobody when off", async () => {
    expect(await createContactsFromSent(db({ create_from_sent: "all" }).pool, "u", "BF", recips, () => false)).toBe(4); // jane, pal, known, blocked
    const off = db({ create_from_sent: "off" });
    expect(await createContactsFromSent(off.pool, "u", "BF", recips, () => false)).toBe(0);
    expect(off.query.mock.calls.some(([sql]) => /INSERT/.test(String(sql)))).toBe(false);
  });
});

describe("filling a contact from a signature", () => {
  it("updates only blank columns, attributed to email", async () => {
    const query = vi.fn(answerBySql([
      [/FROM boreal_settings/, { rows: [] }],
      [/SELECT id, name, phone/, { rows: [{ id: "c1", name: "Mark Fucinato", phone: null, secondary_phone: null, job_title: null, company_name: "Byline", company_id: null }] }],
      [/UPDATE contacts SET/, { rows: [], rowCount: 1 }],
    ]));
    const n = await enrichFromSignature({ query } as any, { address: "MFucinato@bylinebank.com", name: "Mark Fucinato" }, HTML_SIG);
    expect(n).toBe(1);
    const [sql, params] = query.mock.calls.find(([s]) => /UPDATE contacts SET/.test(String(s)))! as [string, unknown[]];
    expect(sql).toContain("job_title = CASE WHEN COALESCE(btrim(job_title::text), '') = ''");
    expect(sql).not.toContain("company_name =");
    expect(params.slice(-2)).toEqual([null, "email"]);
  });
  it("ignores staff and robots", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    expect(await enrichFromSignature({ query } as any, { address: "andrew@boreal.financial" }, HTML_SIG)).toBe(0);
    expect(await enrichFromSignature({ query } as any, { address: "no-reply@x.com" }, HTML_SIG)).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});
