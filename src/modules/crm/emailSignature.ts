// BF_SERVER_EMAIL_CONTACTS_v1 (Todd 2026-12-01, HubSpot parity) - read the details people put under their name at
// the bottom of an email: job title, company, office phone, mobile, website. Used to fill BLANK fields on the
// sender's CRM contact; it never overwrites what staff typed. Deliberately conservative: a title or company is only
// taken from the lines right under the sender's own name, and a phone only from the signature block, never from the
// quoted thread underneath.

export type Signature = {
  title: string | null;
  company: string | null;
  phone: string | null;
  mobile: string | null;
  website: string | null;
};

const EMPTY: Signature = { title: null, company: null, phone: null, mobile: null, website: null };

/** Email HTML to plain lines (block tags become line breaks). */
export function emailHtmlToText(html: string): string {
  return String(html ?? "")
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/&#39;|&apos;|&rsquo;/gi, "'").replace(/&quot;/gi, "\"")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&#43;/g, "+")
    .replace(/[ \t ]+/g, " ")
    .split("\n").map((l) => l.trim()).join("\n");
}

// Where the quoted earlier message begins.
const QUOTE_START = [
  /^On .{4,120}wrote:?$/i,
  /^Le .{4,120}a écrit ?:?$/i,
  /^-{2,}\s*Original Message\s*-{2,}$/i,
  /^_{8,}$/,
  /^From:\s.+/i,
  /^De\s?:\s.+/i,
  /^Sent from my (iPhone|iPad|Android|mobile)/i,
  /^>/,
];

const SIGN_OFF = /^(thanks|thank you|many thanks|cheers|regards|best|best regards|kind regards|warm regards|sincerely|respectfully|all the best|merci|cordialement|talk soon)[,.!]?$/i;

const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?:\s*(?:x|ext\.?|extension)\s*\d{1,6})?/i;
const MOBILE_LABEL = /\b(m|mob|mobile|cell|c)\b\s*[:.]?\s*$/i;
const OFFICE_LABEL = /\b(t|tel|telephone|phone|p|o|office|direct|d|main|w|work)\b\s*[:.]?\s*$/i;
const FAX_LABEL = /\b(f|fax)\b\s*[:.]?\s*$/i;
const URL_RE = /\b((?:https?:\/\/)?(?:www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?|https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?)/i;
const COMPANY_HINT = /\b(inc|ltd|llc|llp|corp|corporation|limited|bank|capital|financial|finance|funding|leasing|lending|credit union|group|partners|holdings|ventures|advisors|solutions|insurance|trust|co\.)\b/i;
const TITLE_HINT = /\b(president|ceo|cfo|coo|cto|owner|founder|director|manager|officer|vp|vice president|partner|principal|advisor|adviser|analyst|associate|specialist|underwriter|broker|consultant|controller|accountant|lender|coordinator|administrator|executive|head|lead|chief|svp|evp|avp|representative|agent)\b/i;
const CORP_SUFFIX = /\b(inc|ltd|llc|llp|corp|corporation|limited|co\.)(\.|\b)/i;
/** "VP Commercial Lending" is a title although "lending" is also a company word: the title word comes first and there
 *  is no corporate suffix. "Northbank Capital" and "ABC Lending Inc." are companies. */
export function looksLikeTitle(p: string): boolean {
  const t = TITLE_HINT.exec(p);
  if (!t) return false;
  const c = COMPANY_HINT.exec(p);
  return !c || (t.index < c.index && !CORP_SUFFIX.test(p));
}
const NOISE = /(confidential|privileged|disclaimer|unsubscribe|this e-?mail|intended recipient|please consider the environment|linkedin|twitter|facebook|instagram|@)/i;

/** The message the sender just wrote: everything above the quoted thread. */
export function topMessage(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (QUOTE_START.some((re) => re.test(line))) break;
    out.push(line);
  }
  return out;
}

function cleanPhone(raw: string): string | null {
  const m = PHONE_RE.exec(raw);
  if (!m) return null;
  const digits = m[0].replace(/\D/g, "");
  if (digits.length < 10) return null;
  return m[0].replace(/\s+/g, " ").trim();
}

function nameParts(name: string): string[] {
  return name.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z\s'-]/g, " ").split(/\s+/).filter((p) => p.length >= 2);
}

/** The signature block: from the sender's name line (or a sign-off, or "--") to the end of the new message. */
export function signatureBlock(lines: string[], senderName: string): { block: string[]; nameLine: number } {
  const nonEmpty = lines.map((l, i) => ({ l, i })).filter((x) => x.l);
  const parts = nameParts(senderName);
  // The sender's name on a line of its own (or with credentials after it), searched from the bottom.
  let nameIdx = -1;
  if (parts.length) {
    for (let k = nonEmpty.length - 1; k >= 0; k--) {
      const lower = nonEmpty[k]!.l.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
      if (nonEmpty[k]!.l.length <= 60 && parts.every((p) => lower.includes(p))) { nameIdx = k; break; }
    }
  }
  let start = nameIdx;
  if (start < 0) {
    for (let k = nonEmpty.length - 1; k >= 0; k--) {
      if (nonEmpty[k]!.l === "--" || nonEmpty[k]!.l === "-- " || SIGN_OFF.test(nonEmpty[k]!.l)) { start = k + 1; break; }
    }
  }
  if (start < 0) start = Math.max(0, nonEmpty.length - 8);
  const block = nonEmpty.slice(start, start + 12).map((x) => x.l);
  return { block, nameLine: nameIdx >= 0 ? 0 : -1 };
}

export function parseSignature(htmlOrText: string, senderName: string): Signature {
  const text = /<[a-z][\s\S]*>/i.test(htmlOrText) ? emailHtmlToText(htmlOrText) : String(htmlOrText ?? "");
  const lines = topMessage(text);
  if (!lines.some(Boolean)) return { ...EMPTY };
  const { block, nameLine } = signatureBlock(lines, senderName);
  const sig: Signature = { ...EMPTY };

  for (const raw of block) {
    // A line can hold several labelled numbers: "T: 403 555 0100 | M: 403 555 0101".
    for (const seg of raw.split(/\s[|•·]\s|\s{2,}/)) {
      const m = PHONE_RE.exec(seg);
      if (!m) continue;
      const before = seg.slice(0, m.index);
      const phone = cleanPhone(seg);
      if (!phone || FAX_LABEL.test(before)) continue;
      if (MOBILE_LABEL.test(before)) { if (!sig.mobile) sig.mobile = phone; }
      else if (OFFICE_LABEL.test(before) || !before.trim()) { if (!sig.phone) sig.phone = phone; }
    }
    if (!sig.website) {
      const u = URL_RE.exec(raw);
      if (u && !/linkedin|twitter|facebook|instagram|calendly|teams\.microsoft|zoom\.us|aka\.ms/i.test(u[1]!)) {
        sig.website = u[1]!.replace(/[),.;]+$/, "");
      }
    }
  }

  // Title and company only from the lines right under the sender's own name.
  if (nameLine === 0) {
    const under = block.slice(1, 4).filter((l) => l && !PHONE_RE.test(l) && !URL_RE.test(l) && !NOISE.test(l) && l.length <= 80);
    for (const l of under) {
      const parts = l.split(/\s[|,–—-]\s/).map((p) => p.trim()).filter(Boolean);
      for (const p of parts) {
        if (!sig.title && looksLikeTitle(p)) sig.title = p;
        else if (!sig.company && COMPANY_HINT.test(p)) sig.company = p;
      }
    }
    // "Name / Title / Company": a second line with no hint after a title is the company.
    if (sig.title && !sig.company) {
      const after = under[under.indexOf(under.find((l) => l.includes(sig.title!)) ?? "") + 1];
      if (after && !TITLE_HINT.test(after) && /^[A-Z0-9]/.test(after) && after.split(/\s+/).length <= 6) sig.company = after;
    }
  }
  return sig;
}
