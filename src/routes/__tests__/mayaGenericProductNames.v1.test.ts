// BF_SERVER_MAYA_GENERIC_PRODUCT_NAMES_v1
import { describe, expect, it } from "vitest";
import { genericProductName } from "../mayaStaff.js";

describe("genericProductName", () => {
  it("names by type and country, never the brand", () => {
    expect(genericProductName("LOC", "CA")).toBe("Line of credit (Canada)");
    expect(genericProductName("term", "US")).toBe("Term loan (United States)");
    expect(genericProductName("", null)).toBe("Financing");
  });
});
