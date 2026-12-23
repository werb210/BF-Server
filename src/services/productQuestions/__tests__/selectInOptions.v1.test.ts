// BF_SERVER_SELECT_ANSWER_IN_OPTIONS_v1
import { describe, expect, it } from "vitest";
import { questionsForApplication } from "../gaps.js";
describe("a select answer must be one of its choices", () => {
  it("does not show the general use of funds as the equipment purpose", () => {
    const q = (v: string) => questionsForApplication({ kyc: { purposeOfFunds: v } } as any, "equipment").find((x) => x.key === "purposeOfFunds")!;
    expect(q("Working Capital").value).toBe("");
    expect(q("Buy New Equipment").value).toBe("Buy New Equipment");
  });
});
