// BF_SERVER_STALLED_DEALS_v1
import { describe, expect, it, vi } from "vitest";
import { albertaNow, digestEmail, runStalledDigest } from "../stalledDealsDigest.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const ADMIN = "22222222-2222-4222-8222-222222222222";
const item = (id: string, owner: string | null, action = "Chase the lender - no reply in 2 days") =>
  ({ applicationId: id, businessName: "Acme " + id, contactId: null, action, reason: "Sent to 2 lender(s), no answer yet", priority: 85, ownerUserId: owner, stage: "Off to Lender" });

function pool(already = false) {
  return {
    query: vi.fn(async (sql: string, p: unknown[] = []) => {
      if (sql.includes("role = 'Admin'")) return { rows: [{ id: ADMIN }] };
      if (sql.includes("INSERT INTO stalled_deals_digest_log")) return { rows: already ? [] : [{ user_id: p[1] }] };
      if (sql.includes("FROM users WHERE id")) return { rows: [{ email: p[0] === OWNER ? "o@x.com" : "a@x.com", first_name: "Sam" }] };
      return { rows: [] };
    }),
  };
}

describe("stalled deals morning list", () => {
  it("reads Alberta time", () => {
    expect(albertaNow(new Date("2026-12-28T15:00:00Z"))).toEqual({ day: "2026-12-28", hour: 9, weekday: 1 });
  });
  it("sends each owner their own files, and unowned files to the admins", async () => {
    const email = vi.fn(async () => ({})), push = vi.fn(async () => 1);
    const n = await runStalledDigest(pool() as any, new Date("2026-12-28T15:00:00Z"), { build: async () => [item("a", OWNER), item("b", null)], email, push });
    expect(n).toBe(2);
    expect(email).toHaveBeenCalledWith("o@x.com", "1 deal needs a nudge today", expect.stringContaining("Acme a"), expect.any(String));
    expect((email.mock.calls[1] as any)[2]).toContain("Acme b");
  });
  it("sends nothing at the weekend, before 8 am, or twice in a day", async () => {
    const email = vi.fn(async () => ({})), push = vi.fn(async () => 1);
    const build = async () => [item("a", OWNER)];
    expect(await runStalledDigest(pool() as any, new Date("2026-12-26T16:00:00Z"), { build, email, push })).toBe(0);
    expect(await runStalledDigest(pool() as any, new Date("2026-12-28T13:00:00Z"), { build, email, push })).toBe(0);
    expect(await runStalledDigest(pool(true) as any, new Date("2026-12-28T15:00:00Z"), { build, email, push })).toBe(0);
    expect(email).not.toHaveBeenCalled();
  });
  it("escapes business names in the email", () => {
    expect(digestEmail("Sam", [{ ...item("x", OWNER), businessName: "<b>Bad</b>" }], "https://p").html).toContain("&lt;b&gt;Bad");
  });
});
