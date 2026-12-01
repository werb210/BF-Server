// BF_SERVER_BI_EMAIL_CONTACTS_v1 - a BI staff member's sent mail is handed to BI-Server (new contacts + timeline).
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ postBi: vi.fn(async () => ({ ok: true, created: 1, logged: 1 })) }));
vi.mock("../../../engagement/notify.js", () => ({ postBi: h.postBi }));
vi.mock("../../../neverLog/neverLog.js", () => ({ neverLogMatcher: async () => (a: string) => a.endsWith("@never.test") }));

import { logSentMessage } from "../sentItemsLog.js";

function pool(silo: string) {
  return {
    query: vi.fn(async (sql: string) => {
      if (/SELECT silo FROM users/.test(sql)) return { rows: [{ silo }], rowCount: 1 };
      if (/AS name FROM users/.test(sql)) return { rows: [{ name: "Andrew P" }], rowCount: 1 };
      if (/boreal_settings|settings/i.test(sql)) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    }),
  } as any;
}
const msg = {
  id: "AAMk-1", subject: "PGI one-pager", body: { content: "<p>Here it is</p>" },
  from: { emailAddress: { address: "andrew@boreal.insure" } },
  toRecipients: [{ emailAddress: { address: "Sam@Northbank.test", name: "Sam Lee" } }, { emailAddress: { address: "x@never.test" } }],
};

describe("sent mail from BI staff", () => {
  it("goes to BI-Server with the recipients, the setting and the staff name", async () => {
    h.postBi.mockClear();
    await logSentMessage(pool("BI"), "u-1", msg);
    expect(h.postBi).toHaveBeenCalledTimes(1);
    const [path, body] = h.postBi.mock.calls[0] as any;
    expect(path).toBe("/email/sent");
    expect(body).toMatchObject({ mode: "work", subject: "PGI one-pager", message_id: "AAMk-1", staff_user_id: "u-1", staff_name: "Andrew P",
      recipients: [{ address: "sam@northbank.test", name: "Sam Lee" }] });
  });
  it("is not sent to BI-Server for BF staff", async () => {
    h.postBi.mockClear();
    await logSentMessage(pool("BF"), "u-2", msg);
    expect(h.postBi).not.toHaveBeenCalled();
  });
});
