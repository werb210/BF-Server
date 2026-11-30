// BF_SERVER_PLAY_DOWNLOADS_v1
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { decodeReport, googleStoreEntry, parseInstallsOverview, playConfig, setPlayFetchForTests } from "../playDownloads.js";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SA = JSON.stringify({ client_email: "reports@x.iam.gserviceaccount.com", private_key: key });
const today = new Date().toISOString().slice(0, 10);
const month = today.slice(0, 7).replace("-", "");
const CSV = `Date,Package Name,Daily Device Installs,Daily User Installs\n${today},com.boreal.client,4,3\n2001-01-01,com.boreal.client,9,9\n`;
afterEach(() => setPlayFetchForTests(null));

describe("Google Play downloads", () => {
  it("reads UTF-16 reports and daily user installs", () => {
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(CSV, "utf16le")]);
    expect(Object.fromEntries(parseInstallsOverview(decodeReport(buf)))).toEqual({ [today]: 3, "2001-01-01": 9 });
  });
  it("needs the key and the bucket", () => {
    expect(playConfig({ GOOGLE_PLAY_SA_JSON: SA })).toBeNull();
    expect(playConfig({ GOOGLE_PLAY_SA_JSON: SA, PLAY_REPORTS_BUCKET: "gs://pubsite_prod_rev_1/" })!.bucket).toBe("pubsite_prod_rev_1");
  });
  it("sums recent installs per app", async () => {
    setPlayFetchForTests(async (url) => {
      const u = String(url);
      if (u.includes("oauth2")) return new Response(JSON.stringify({ access_token: "t" }));
      if (u.includes("alt=media")) return new Response(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(CSV, "utf16le")]));
      return new Response(JSON.stringify({ items: [{ name: `stats/installs/installs_com.boreal.client_${month}_overview.csv` }, { name: "stats/installs/installs_com.boreal.client_199901_country.csv" }] }));
    });
    const r: any = await googleStoreEntry(30, { GOOGLE_PLAY_SA_JSON: SA, PLAY_REPORTS_BUCKET: "pubsite_prod_rev_1" });
    expect(r.connected).toBe(true);
    expect(r.downloads.total).toBe(3);
    expect(r.note).toContain("com.boreal.client 3");
  });
});
