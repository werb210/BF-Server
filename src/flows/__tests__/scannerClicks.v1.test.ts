// BF_SERVER_SCANNER_CLICKS_v1 / BF_SERVER_ROBOT_CLICKS_v2
import { describe, expect, it } from "vitest";
import { isMicrosoftCloudIp, isScannerClick } from "../scannerClick.js";
import { isRobotClick, onClick } from "../flowEngine.js";

describe("mail-filter clicks", () => {
  it("Microsoft cloud addresses from the Dec 22 logs are scanners; ordinary addresses are not", () => {
    for (const ip of ["72.153.231.83", "74.179.70.60", "135.232.20.12", "128.85.97.37", "72.152.84.1", "20.42.1.9"]) expect(isMicrosoftCloudIp(ip)).toBe(true);
    for (const ip of ["24.64.10.2", "142.160.1.1", "8.8.8.8", "not an ip", undefined]) expect(isMicrosoftCloudIp(ip)).toBe(false);
  });
  it("a mail-filter browser name is a scanner too", () => {
    expect(isScannerClick({ ip: "24.64.10.2", useragent: "Mozilla/5.0 ... Mimecast" })).toBe(true);
    expect(isScannerClick({ ip: "24.64.10.2", useragent: "Mozilla/5.0 (Windows NT 10.0) Chrome/158.0 Safari/537.36" })).toBe(false);
  });
  it("a click within 5 minutes of sending, or within an hour with no open, does not count", () => {
    const sent = new Date("2026-12-22T15:00:00Z");
    const at = (m: number) => new Date(sent.getTime() + m * 60_000);
    expect(isRobotClick({ at: at(3), url: "u" }, sent, [], true)).toBe(true);
    expect(isRobotClick({ at: at(20), url: "u" }, sent, [], false)).toBe(true);
    expect(isRobotClick({ at: at(20), url: "u" }, sent, [], true)).toBe(false);
    expect(isRobotClick({ at: at(90), url: "u" }, sent, [], false)).toBe(false);
    expect(onClick({ track: "none", sentKeys: ["e1"], lastSentAt: sent }, { at: at(20), url: "u" })).toBeNull();
    expect(onClick({ track: "opened", sentKeys: ["e1"], lastSentAt: sent }, { at: at(20), url: "u" })).not.toBeNull();
  });
});
