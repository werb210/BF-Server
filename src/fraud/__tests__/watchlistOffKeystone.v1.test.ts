// BF_SERVER_WATCHLIST_OFF_KEYSTONE_v1 - the live server has no Keystone watchlist link unless it's switched on on purpose.
import { afterEach, describe, expect, it } from "vitest";
import { opsConfig, postToOps, startWatchlistPepperLoader } from "../opsLink.js";

const saved = { ...process.env };
afterEach(() => { process.env = saved; });

describe("watchlist link to Keystone", () => {
  it("is off on the live server even with Keystone keys present", async () => {
    process.env.KS_OPS_CRM_KEY = "c";
    delete process.env.KS_WATCHLIST_LINK;
    expect(opsConfig()).toBeNull();
    expect(await postToOps("watchlist/check", { entries: [] })).toMatchObject({ ok: false, error: "ops_not_configured" });
    startWatchlistPepperLoader().stop(); // starts nothing
  });
  it("comes back only with KS_WATCHLIST_LINK=on", () => {
    process.env.KS_OPS_CRM_KEY = "c";
    process.env.KS_WATCHLIST_LINK = "on";
    expect(opsConfig()).toMatchObject({ mode: "house" });
  });
});
