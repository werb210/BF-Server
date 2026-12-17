// BF_SERVER_GUESS_NAMES_v1 (Todd 2026-12-17) - contacts made from an email address alone were named "Ddoyle" and
// "Pmazzei" at "Armadafinancial". Better guesses: "D Doyle", "P Mazzei", "Armada Financial", "First US Finance".
// A real name from the person's own email replaces the guess later (see enrichFromSignature).

const WORDS = [
  "financial", "finance", "funding", "fund", "funds", "capital", "lending", "lender", "lenders", "loans", "loan", "leasing",
  "lease", "credit", "bank", "banc", "bancorp", "bankers", "group", "partners", "partner", "advisors", "advisory", "holdings",
  "valley", "first", "us", "usa", "national", "commercial", "business", "equipment", "solutions", "services", "trust",
  "mortgage", "investments", "invest", "ventures", "alberta", "canada", "canadian", "american", "america", "west", "western",
  "east", "eastern", "north", "northern", "south", "southern", "cf", "union", "federal", "savings", "community", "global",
  "insurance", "risk", "management", "consulting", "corp", "inc", "llc", "co", "home", "city", "state", "united", "pacific",
  "atlantic", "mountain", "river", "rock", "point", "bridge", "peak", "summit", "prime", "first", "one", "direct", "express",
  "factor", "factoring", "growth", "merchant", "asset", "assets", "property", "realty", "real", "estate", "money", "cash",
  "wealth", "advance", "lend", "street", "main", "line", "path", "way", "star", "royal", "new", "day", "sba", "plus",
];
const DICT = new Set(WORDS);
const UPPER = new Set(["us", "usa", "cf", "sba", "llc"]);
const cap = (w: string) => (UPPER.has(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1));

/** Split a run-together word into known words where that explains most of it: "armadafinancial" -> ["armada",
 *  "financial"], "firstusfinance" -> ["first", "us", "finance"]. Returns [word] when no good split exists. */
export function splitWords(word: string): string[] {
  const s = word.toLowerCase();
  if (s.length < 6 || !/^[a-z]+$/.test(s)) return [s];
  const n = s.length;
  const best: Array<{ cost: number; parts: Array<{ t: string; known: boolean }> } | null> = new Array(n + 1).fill(null);
  best[n] = { cost: 0, parts: [] };
  for (let i = n - 1; i >= 0; i--) {
    let pick: { cost: number; parts: Array<{ t: string; known: boolean }> } | null = null;
    for (let j = i + 2; j <= n; j++) {
      const t = s.slice(i, j);
      if (DICT.has(t) && best[j]) {
        const c = best[j]!.cost + 1;
        if (!pick || c < pick.cost) pick = { cost: c, parts: [{ t, known: true }, ...best[j]!.parts] };
      }
    }
    if (best[i + 1]) {
      const c = best[i + 1]!.cost + 3;
      if (!pick || c < pick.cost) pick = { cost: c, parts: [{ t: s[i]!, known: false }, ...best[i + 1]!.parts] };
    }
    best[i] = pick;
  }
  const merged: Array<{ t: string; known: boolean }> = [];
  for (const p of best[0]!.parts) {
    const last = merged[merged.length - 1];
    if (last && !last.known && !p.known) last.t += p.t; else merged.push({ ...p });
  }
  const known = merged.filter((p) => p.known).reduce((a, p) => a + p.t.length, 0);
  // Use the split only when known words cover at least 40% and no unknown piece is a lone letter.
  if (merged.length < 2 || known / n < 0.4 || merged.some((p) => !p.known && p.t.length < 3)) return [s];
  return merged.map((p) => p.t);
}

/** "armadafinancial" -> "Armada Financial"; "acme-steel" -> "Acme Steel". */
export function prettyCompany(core: string): string {
  return core.replace(/[_-]+/g, " ").trim().split(/\s+/).filter(Boolean).flatMap(splitWords).map(cap).join(" ");
}

const FIRST_NAMES = new Set(`aaron adam alan albert alex alexander alice allan allison amanda amy andrea andrew angela anna anne anthony april arthur ashley barbara barry ben benjamin beth betty bill bob bonnie brad bradley brandon brenda brett brian bruce bryan carl carol caroline carrie catherine chad charles charlie chris christian christina christine christopher chuck cindy claire colin connie craig cynthia dale dan dana daniel darren dave david dawn dean debbie deborah denise dennis derek diana diane don donald donna doug douglas drew dustin dylan ed eddie edward elaine elizabeth ellen emily emma eric erica erik eugene evan frank fred gary gavin george gerald glenn gloria grace graham grant greg gregory hannah harold harry heather helen henry holly howard ian jack jacob jake james jamie jane janet janice jason jay jean jeff jeffrey jen jennifer jeremy jerry jesse jessica jill jim jimmy joan joe joel john johnny jon jonathan jordan joseph josh joshua joyce juan judy julia julie justin karen kate katherine kathleen kathy keith kelly ken kenneth kevin kim kimberly kirk kris kristen kurt kyle larry laura lauren lawrence lee leo leslie lester linda lisa lori louis lucas luke lynn marc marcus margaret maria marie mark martin mary matt matthew megan melissa michael michelle mike mitch monica nancy nathan neil nicholas nick nicole noah norman oliver pam pamela pat patricia patrick paul peter phil philip rachel ralph randy ray raymond rebecca richard rick rob robert robin rod roger ron ronald rose russell ruth ryan sam samantha sandra sara sarah scott sean seth shane shannon sharon shawn sheila sherry shirley stacy stan stephanie stephen steve steven stuart sue susan tammy tanya ted terry theresa thomas tim timothy tina todd tom tony tracy travis troy tyler valerie vanessa victor victoria vincent walter wayne wendy william zach`.split(/\s+/));

/** A readable name for an address when Outlook gave none: "jane.doe@x.com" -> "Jane Doe", "ddoyle@x.com" -> "D Doyle". */
export function nameFromAddress(address: string): string {
  const local = String(address.split("@")[0] ?? address);
  const words = local.replace(/[._-]+/g, " ").replace(/[0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return address;
  if (words.length === 1) {
    const w = words[0]!.toLowerCase();
    // initial + surname: "ddoyle", "pmazzei", "btsiobanos" (not a first name like "craig" or "chad")
    if (w.length >= 5 && !FIRST_NAMES.has(w) && /^[bcdfghjklmnpqrstvwxz][bcdfghjklmnpqrstvwxz]/.test(w) && !/^(ch|sh|th|ph|wh|st|sc|sp|tr|br|cr|dr|fr|gr|pr|bl|cl|fl|gl|pl|sl|sm|sn|sw|kr|kl)[aeiouy]/.test(w)) {
      return `${w[0]!.toUpperCase()} ${cap(w.slice(1))}`;
    }
    return cap(w);
  }
  return words.map((w) => cap(w.toLowerCase())).join(" ");
}

/** True when a contact's name is only a guess made from its email address. */
export function isGuessedName(name: unknown, address: unknown): boolean {
  const letters = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const n = letters(name);
  const local = letters(String(address ?? "").split("@")[0]);
  return !String(name ?? "").trim() || String(name).includes("@") || (n.length > 0 && n === local);
}

/** A display name that looks like a real person: two or more words, letters only. */
export function looksLikePersonName(v: unknown): boolean {
  const s = String(v ?? "").trim();
  return !s.includes("@") && /^[A-Za-zÀ-ÿ'’.-]+(\s+[A-Za-zÀ-ÿ'’.-]+){1,3}$/.test(s) && !/\b(team|support|info|sales|admin|office|desk)\b/i.test(s);
}
