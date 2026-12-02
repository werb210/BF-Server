// BF_SERVER_LENDER_DIRECTORY_v1 - US states and Canadian provinces as two-letter codes, from a code or a name.
export const US_STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
  VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", PR: "Puerto Rico",
};
export const CA_PROVINCES: Record<string, string> = {
  AB: "Alberta", BC: "British Columbia", MB: "Manitoba", NB: "New Brunswick", NL: "Newfoundland and Labrador",
  NS: "Nova Scotia", NT: "Northwest Territories", NU: "Nunavut", ON: "Ontario", PE: "Prince Edward Island",
  QC: "Quebec", SK: "Saskatchewan", YT: "Yukon",
};
// CA is both California and Canada; as a region it always means California.
const BY_NAME = new Map<string, { code: string; country: "US" | "CA" }>();
for (const [c, n] of Object.entries(US_STATES)) BY_NAME.set(n.toLowerCase(), { code: c, country: "US" });
for (const [c, n] of Object.entries(CA_PROVINCES)) BY_NAME.set(n.toLowerCase(), { code: c, country: "CA" });
BY_NAME.set("québec", { code: "QC", country: "CA" });
BY_NAME.set("newfoundland", { code: "NL", country: "CA" });
BY_NAME.set("pei", { code: "PE", country: "CA" });

export function regionCountry(code: string): "US" | "CA" | null {
  if (US_STATES[code]) return "US";
  if (CA_PROVINCES[code]) return "CA";
  return null;
}

/** "Montana", "MT", " mt " -> { code: "MT", country: "US" }; anything else -> null. */
export function normalizeRegion(raw: unknown): { code: string; country: "US" | "CA" } | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const up = s.toUpperCase();
  if (up.length === 2) {
    const country = regionCountry(up);
    return country ? { code: up, country } : null;
  }
  return BY_NAME.get(s.toLowerCase().replace(/\s+/g, " ")) ?? null;
}

export const NATIONAL = ["NATIONAL_US", "NATIONAL_CA", "NATIONAL_BOTH"] as const;

/** A lends_in cell ("MT, WY", "NATIONAL_US", "Alberta; BC") as clean codes. */
export function parseLendsIn(raw: unknown): string[] {
  if (Array.isArray(raw)) return [...new Set(raw.flatMap((x) => parseLendsIn(x)))];
  const out = new Set<string>();
  for (const part of String(raw ?? "").split(/[,;|/]+/)) {
    const p = part.trim();
    if (!p) continue;
    const up = p.toUpperCase().replace(/\s+/g, "_");
    if ((NATIONAL as readonly string[]).includes(up)) { out.add(up); continue; }
    if (/^(ALL|NATIONWIDE|USA|US|UNITED_STATES)$/.test(up)) { out.add("NATIONAL_US"); continue; }
    if (/^(CANADA|ALL_CANADA)$/.test(up)) { out.add("NATIONAL_CA"); continue; }
    const r = normalizeRegion(p);
    if (r) out.add(r.code);
  }
  return [...out];
}
