// BF_SERVER_CAMPAIGN_LINK_CHECK_v1
import { describe, expect, it, vi } from "vitest";
import { brokenLinksMessage, extractLinks, findBrokenLinks } from "../marketing/linkCheck.js";

const HTML = `<a href="https://boreal.financial/equipment-tax-2026?utm_source=email&amp;utm_campaign=wk4">Check</a>
  <a href="mailto:info@boreal.financial">mail</a> <a href="{{unsubscribe_url}}">unsub</a> <a href="#top">top</a>
  <p>Or visit https://www.boreal.financial/apply.</p>`;

describe("campaign link check", () => {
  it("finds the links a reader can click and skips mail, merge tags and anchors", () => {
    expect(extractLinks(HTML)).toEqual([
      "https://boreal.financial/equipment-tax-2026?utm_source=email&utm_campaign=wk4",
      "https://www.boreal.financial/apply",
    ]);
  });

  it("reports the link that answers Not Found, as the Dec 1 email's did", async () => {
    const fetchFn = vi.fn(async (url: string) => ({ status: url.includes("equipment-tax") ? 404 : 200, ok: !url.includes("equipment-tax") }));
    const problems = await findBrokenLinks(HTML, fetchFn);
    expect(problems).toEqual([{ url: "https://boreal.financial/equipment-tax-2026?utm_source=email&utm_campaign=wk4", status: 404, error: "Page not found (404)" }]);
    expect(brokenLinksMessage(problems)).toContain("Not sent: a link in this message does not work");
  });

  it("treats a page that cannot be reached as broken, and passes when every link loads", async () => {
    const down = vi.fn(async () => { throw new Error("ENOTFOUND"); });
    expect((await findBrokenLinks(HTML, down))[0]?.error).toBe("The page could not be reached");
    const up = vi.fn(async () => ({ status: 200, ok: true }));
    expect(await findBrokenLinks(HTML, up)).toEqual([]);
  });
});
