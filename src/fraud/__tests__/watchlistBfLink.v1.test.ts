// BF_SERVER_WATCHLIST_BF_LINK_v1
import { describe, expect, it } from "vitest";
import { loadWatchlistPepper, opsConfig, postToOps } from "../opsLink.js";

describe("Boreal's watchlist link through the Keystone CRM key", () => {
  it("uses the licensee key when set, else the CRM key as house member", () => {
    expect(opsConfig({ KS_LICENSEE_ID: "L", KS_OPS_KEY: "k", KS_OPS_CRM_KEY: "c" } as any)!.mode).toBe("licensee");
    expect(opsConfig({ KS_OPS_CRM_KEY: "c" } as any)).toMatchObject({ mode: "house", base: "https://ops.keystonecrm.online/api/bf/watchlist", key: "c" });
    expect(opsConfig({} as any)).toBeNull();
  });
  it("posts house calls to /api/bf/watchlist/<action>", async () => {
    const seen: string[] = [];
    const r = await postToOps("watchlist/check", { entries: [] }, { env: { KS_OPS_CRM_KEY: "c", KS_OPS_URL: "https://ops.test" } as any,
      fetchImpl: async (url, init) => { seen.push(`${url} ${init.headers["X-KS-Ops-Key"]}`); return { ok: true, status: 200, json: async () => ({ matches: [] }), text: async () => "" }; } });
    expect(r.ok).toBe(true);
    expect(seen).toEqual(["https://ops.test/api/bf/watchlist/check c"]);
  });
  it("fetches the network key once and keeps it", async () => {
    const env: any = { KS_OPS_CRM_KEY: "c" };
    let calls = 0;
    const f = async () => { calls += 1; return { ok: true, status: 200, json: async () => ({ pepper: "a".repeat(64) }) }; };
    expect(await loadWatchlistPepper(env, f)).toBe(true);
    expect(env.KS_WATCHLIST_PEPPER).toBe("a".repeat(64));
    expect(await loadWatchlistPepper(env, f)).toBe(true);
    expect(calls).toBe(1);
  });
});
