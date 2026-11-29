// BF_SERVER_CRM_REACH_FILTER_v1
import { describe, expect, it } from "vitest";
import { reachFilterSql } from "../crm/reachFilter.js";

describe("reach filter", () => {
  it("builds a clause per choice and nothing for an unknown one", () => {
    expect(reachFilterSql("no_email", "c.email", "c.phone")).toMatch(/^NOT \(c\.email IS NOT NULL/);
    expect(reachFilterSql("neither", "c.email", "c.phone")).toContain("AND NOT");
    expect(reachFilterSql("missing_either", "c.email", "c.phone")).toContain(" OR NOT ");
    expect(reachFilterSql("phone_only", "c.email", "c.phone")).toContain("c.phone");
    expect(reachFilterSql("'; drop table x", "c.email", "c.phone")).toBeNull();
    expect(reachFilterSql("", "c.email", "c.phone")).toBeNull();
  });
});
