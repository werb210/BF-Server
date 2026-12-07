// BF_SERVER_v951_LINKEDIN_PROFILE_SCOPE / BF_SERVER_LINKEDIN_PAGES_v1
import { describe, expect, it } from "vitest";
import { linkedinScopes, linkedinVersion } from "../social/networks.js";

describe("LinkedIn sign-in permissions", () => {
  it("asks only for profile posting unless company pages are switched on", () => {
    expect(linkedinScopes({})).toBe("openid profile w_member_social");
    expect(linkedinScopes({ LINKEDIN_COMPANY_PAGES: "off" })).toBe("openid profile w_member_social");
  });
  it("uses the Community Management permissions (no openid) when LINKEDIN_COMPANY_PAGES is on", () => {
    const s = linkedinScopes({ LINKEDIN_COMPANY_PAGES: "on" });
    expect(s).toContain("w_organization_social");
    expect(s).toContain("r_basicprofile");
    expect(s).toContain("w_member_social");
    expect(s).not.toContain("openid");
    expect(linkedinScopes({ LINKEDIN_COMPANY_PAGES: " TRUE " })).toContain("w_organization_social");
  });
  it("uses a current LinkedIn API version, overridable by env", () => {
    expect(linkedinVersion({})).toBe("202605");
    expect(linkedinVersion({ LINKEDIN_API_VERSION: "202611" })).toBe("202611");
  });
});
