// BF_SERVER_LEFT_ASSOCIATED_v1 (Todd 2026-12-29)
import { describe, expect, it } from "vitest";
import { parseAutoReply } from "../autoReplyReferrals.js";

describe("has left", () => {
  it("reads 'no longer associated with' as having left", () => {
    const r = parseAutoReply("Automatic reply: Getting paid faster", "This is to inform you that Craig Peterson is no longer associated with PBI. For all future sales and estimating communications, you can reach out to sales@pbisteel.com", "craig@pbisteel.com");
    expect(r.autoReply).toBe(true);
    expect(r.left).toBe(true);
  });
});
