// BF_SERVER_APP_STORE_DOWNLOADS_v1
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import jwt from "jsonwebtoken";
import { appleStoreEntry, ascConfig, ascToken, parseSalesSummary, setAscFetchForTests } from "../appStoreDownloads.js";

const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const TSV = ["Provider\tTitle\tUnits\tProduct Type Identifier", "APPLE\tBoreal Financial\t3\t1F", "APPLE\tBoreal Financial\t5\t7F", "APPLE\tKeystone Demo\t2\t1"].join("\n");
afterEach(() => setAscFetchForTests(null));

describe("App Store downloads", () => {
  it("counts first-time downloads only", () => {
    expect(Object.fromEntries(parseSalesSummary(TSV))).toEqual({ "Boreal Financial": 3, "Keystone Demo": 2 });
  });
  it("needs only the key; other values default", () => {
    expect(ascConfig({})).toBeNull();
    const c = ascConfig({ ASC_KEY_P8: pem.replace(/\n/g, "\\n") })!;
    expect(c.keyId).toBe("KR95VK6VH4");
    const t = jwt.decode(ascToken(c), { complete: true }) as any;
    expect(t.header).toMatchObject({ alg: "ES256", kid: "KR95VK6VH4" });
    expect(t.payload.aud).toBe("appstoreconnect-v1");
  });
  it("sums days and treats 404 as no sales", async () => {
    let n = 0;
    setAscFetchForTests(async () => (++n % 2 ? new Response(gzipSync(TSV), { status: 200 }) : new Response("", { status: 404 })));
    const r: any = await appleStoreEntry(4, { ASC_KEY_P8: pem });
    expect(r.connected).toBe(true);
    expect(r.downloads.total).toBe(10);
    expect(r.note).toContain("10 first-time downloads in the last 4 days");
  });
  it("says not connected without the key", async () => {
    expect((await appleStoreEntry(30, {})).connected).toBe(false);
  });
});
