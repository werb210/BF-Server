// BF_SERVER_REPLY_DRAFTS_v1
import { describe, expect, it } from "vitest";
import { draftReply } from "../replyDrafts.js";

describe("reply drafts", () => {
  it("uses the person's own messages for voice and the file for facts", async () => {
    let seen = "";
    const db = { query: async (sql: string) => {
      if (sql.includes("SELECT first_name, last_name FROM users")) return { rows: [{ first_name: "Todd", last_name: "W" }] };
      if (sql.includes("SELECT first_name FROM users")) return { rows: [{ first_name: "Todd" }] };
      if (sql.includes("staff_name ILIKE")) return { rows: [{ body: "Hey Sam, quick one - can you send the Nov statement?" }] };
      if (sql.includes("FROM contacts WHERE id")) return { rows: [{ name: "Sam Lee" }] };
      if (sql.includes("FROM applications a WHERE a.contact_id")) return { rows: [{ id: "app-1", business: "Acme", pipeline_state: "Off to Lender" }] };
      return { rows: [] };
    } };
    const draft = await draftReply(db, "u1", { channel: "sms", incoming: "Any news?", contactId: "11111111-1111-1111-1111-111111111111" }, async (_s, u) => { seen = u; return "Hi Sam, it's with the lender now."; });
    expect(draft).toBe("Hi Sam, it's with the lender now.");
    expect(seen).toMatch(/can you send the Nov statement/);
    expect(seen).toMatch(/stage Off to Lender/);
    expect(seen).toMatch(/Any news\?/);
  });
});
