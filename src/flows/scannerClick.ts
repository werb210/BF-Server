// BF_SERVER_SCANNER_CLICKS_v1 (2026-12-22) - a click made by a mail filter, not a person. Outlook / Microsoft 365 Safe Links
// opens every link in an email from Microsoft's own servers, minutes after delivery, with an ordinary Chrome-on-Windows
// browser name; the Dec 22 logs showed a run of these on the construction emails. A click from Microsoft's cloud
// addresses, or with a mail-filter browser name, is kept on the timeline but does not move anyone along a flow.
import { classifyOpenSource } from "../routes/openTruth.js";

// Microsoft cloud (Azure / Microsoft 365) address blocks.
const MICROSOFT_CIDRS = [
  "13.64.0.0/11", "20.0.0.0/8", "40.64.0.0/10", "52.96.0.0/12", "52.224.0.0/11", "104.40.0.0/13", "104.208.0.0/13",
  "72.152.0.0/14", "74.176.0.0/14", "128.85.0.0/16", "135.224.0.0/12", "4.144.0.0/12", "4.192.0.0/10",
];

function v4(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim().replace(/^::ffff:/i, ""));
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0]! << 24) >>> 0) + (p[1]! << 16) + (p[2]! << 8) + p[3]!;
}
const RANGES = MICROSOFT_CIDRS.map((c) => {
  const [base, bits] = c.split("/");
  const n = v4(base!)!;
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return { start: (n & mask) >>> 0, mask };
});

export function isMicrosoftCloudIp(ip: unknown): boolean {
  const n = typeof ip === "string" ? v4(ip) : null;
  if (n === null) return false;
  return RANGES.some((r) => ((n & r.mask) >>> 0) === r.start);
}

/** True when a SendGrid click event was made by a mail filter. */
export function isScannerClick(ev: { ip?: unknown; useragent?: unknown } | null | undefined): boolean {
  if (!ev) return false;
  const src = classifyOpenSource(typeof ev.useragent === "string" ? ev.useragent : "");
  return src === "scanner" || src === "bot" || isMicrosoftCloudIp(ev.ip);
}
