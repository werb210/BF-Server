// BF_SERVER_TV_PAIRING_v1 - the Boreal Financial TV pairs with this server directly: start, claim (Settings > Screens), collect.
import { describe, it, expect } from "vitest";
import { collectPairing, localClaim, normalizeCode, pairScreen, startPairing } from "../scoreboard/screens.js";

function fakeDb() {
  const rows = new Map<string, any>();
  const screens: any[] = [];
  return {
    rows, screens,
    async query(sql: string, p: any[] = []) {
      if (sql.startsWith("DELETE FROM tv_pairings")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("INSERT INTO tv_pairings")) { if (rows.has(p[0])) return { rows: [], rowCount: 0 }; rows.set(p[0], { code: p[0], device_secret_hash: p[1], expires_at: p[2], claimed_at: null, screen_token: null, collected_at: null }); return { rows: [{ code: p[0] }], rowCount: 1 }; }
      if (sql.startsWith("UPDATE tv_pairings SET claimed_at")) { const r = rows.get(p[0]); if (!r || r.claimed_at || r.expires_at <= p[1]) return { rows: [], rowCount: 0 }; r.claimed_at = p[1]; r.screen_token = p[2]; return { rows: [{ code: p[0] }], rowCount: 1 }; }
      if (sql.startsWith("SELECT * FROM tv_pairings")) return { rows: rows.has(p[0]) ? [rows.get(p[0])] : [] };
      if (sql.startsWith("UPDATE tv_pairings SET collected_at")) { const r = rows.get(p[0]); r.collected_at = p[1]; r.screen_token = null; return { rows: [], rowCount: 1 }; }
      if (sql.startsWith("INSERT INTO tv_screens")) { screens.push({ id: "s1", name: p[0] }); return { rows: [{ id: "s1", name: p[0] }] }; }
      throw new Error("unexpected " + sql.slice(0, 40));
    },
  };
}

describe("TV pairing on BF-Server", () => {
  it("start -> waiting -> admin pairs -> TV collects its token once", async () => {
    const db = fakeDb();
    const { code, device_secret } = await startPairing(db as any);
    expect(normalizeCode(code)).toBe(code);
    expect((await collectPairing(db as any, code, device_secret, "https://server.boreal.financial/", "Boreal Financial")).state).toBe("waiting");
    const out = await pairScreen(db as any, { code: code.toLowerCase(), settings: { name: "Sales floor", team_ids: null, slides: ["leaderboard"], rotate_seconds: 20 }, createdBy: "u1", claim: localClaim(db as any) });
    expect(out).toMatchObject({ ok: true });
    expect(await collectPairing(db as any, code, "wrong", "https://server.boreal.financial", "Boreal Financial")).toEqual({ state: "expired" });
    const got = await collectPairing(db as any, code, device_secret, "https://server.boreal.financial/", "Boreal Financial");
    expect(got).toMatchObject({ state: "paired", server_url: "https://server.boreal.financial", company: { name: "Boreal Financial" } });
    expect((got as any).token.startsWith("tvs_")).toBe(true);
    expect((await collectPairing(db as any, code, device_secret, "x", "y")).state).toBe("expired");
  });
  it("an unknown code can't be paired", async () => {
    const db = fakeDb();
    const out = await pairScreen(db as any, { code: "ABCDEF", settings: { name: "TV", team_ids: null, slides: ["leaderboard"], rotate_seconds: 20 }, createdBy: null, claim: localClaim(db as any) });
    expect(out).toMatchObject({ ok: false, status: 404 });
  });
});
