// BF_SERVER_AUTO_REPLY_REFERRALS_v1 - an out-of-office or "I have left" auto-reply often names who to contact instead
// ("please contact Tyler Wright at Tyler.Wright@shoreunitedbank.com"). This reads those people out of the reply so the
// email flow can add them, and says whether the sender has left the company. Only addresses at the sender's own company
// (same domain) are taken; nothing else from the message leaves this server.
export type Referral = { email: string; name: string | null; phone: string | null };
/** BF_SERVER_AUTO_REPLY_PHONE_ONLY_v1 (Todd 2026-12-17) - a colleague named with a phone number but no email address
 *  ("please contact Lina Roberge 514-286-4555"): added as a contact to call. */
export type PhoneReferral = { name: string; phone: string };
export type AutoReplyInfo = { autoReply: boolean; left: boolean; referrals: Referral[]; phoneOnly?: PhoneReferral[] };

const AUTO_SUBJECT = /^\s*(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|ooo\b|autoreply|away from (the )?office|réponse automatique)/i;
// BF_SERVER_AUTO_REPLY_DETECTION_v2 (Todd 2026-11-30) - out-of-office notes and help-desk acknowledgements ("Thank you for
// contacting ... Support. We have received your inquiry") were counted as real replies and stopped the email flow. Look at
// the mail headers, more subjects, and the opening lines of the message too.
const AUTO_SUBJECT_MORE = /(thank you for (contacting|your (e-?mail|message|inquiry|enquiry|request))|we('ve| have) received your|\b(ticket|case|request|incident) (#|number|no\.?|id)\s*:?\s*[a-z0-9-]*\d|\[(ticket|case)\b|^\s*(on leave|on vacation|away until|currently away|out of office))/i;
const AUTO_BODY = /(\b(i am|i'm|i will be|i'll be)\s+(currently\s+)?(out of (the )?office|away from (the |my )?(office|desk|e-?mail)|on (vacation|holiday|leave|parental leave|maternity leave|paternity leave|medical leave|pto)|travel(l)?ing (with|and)|out (until|through))|\bout of (the )?office (until|through|from|on|and)\b|\b(limited|no) access to (my )?e-?mail\b|\bthis is an? auto(mated|matic)(ally generated)? (reply|response|message|e-?mail)\b|\bwe('ve| have) received your (e-?mail|message|inquiry|enquiry|request)\b|\bthank you for (contacting|reaching out to|your (e-?mail|message|inquiry) to)\b.{0,60}\b(support|team|service|desk|department|customer care)\b|\bplease do not reply to this (e-?mail|message)\b)/i;
export type MailHeader = { name?: string; value?: string };
/** True when the message is an automatic one: by its headers, its subject, or its opening lines. */
export function isAutoReply(subject: string, body: string, headers: MailHeader[] = []): boolean {
  for (const h of headers) {
    const n = String(h?.name ?? "").toLowerCase(), v = String(h?.value ?? "").toLowerCase().trim();
    if (n === "auto-submitted" && v && v !== "no") return true;
    if ((n === "x-autoreply" || n === "x-autorespond" || n === "x-auto-response-suppress" && v === "all") && v) return true;
    if (n === "precedence" && /auto_reply|auto-reply/.test(v)) return true;
  }
  const subj = String(subject ?? "");
  if (AUTO_SUBJECT.test(subj) || AUTO_SUBJECT_MORE.test(subj)) return true;
  const opening = String(body ?? "").replace(/\r/g, "").replace(/\s+/g, " ").trim().slice(0, 600);
  return AUTO_BODY.test(opening);
}
const LEFT = /\b(no longer (with|employed|at|working|associated|affiliated|part of)|(have|has) (retired|left)|transitioned into retirement|last day (of employment )?(with|at|is|was)|is retired|left the (company|bank|firm))\b/i;
const EMAIL = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const GENERIC = /^(no-?reply|do-?not-?reply|postmaster|mailer-daemon|unsubscribe|privacy|compliance|webmaster)@/i;
const PHONE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/;

const domainOf = (e: string) => e.split("@")[1]?.toLowerCase() ?? "";
const sameCompany = (a: string, b: string) => {
  const x = domainOf(a), y = domainOf(b);
  return !!x && !!y && (x === y || x.endsWith("." + y) || y.endsWith("." + x));
};

/** A person's name written just before their address ("contact Tyler Wright at tyler@..." / "Emily Schroeder (emily@...)"). */
function nameBefore(text: string, at: number): string | null {
  const before = text.slice(Math.max(0, at - 80), at).replace(/\s+/g, " ");
  // BF_SERVER_AUTO_REPLY_NAME_DASH_v1 - "contact: Atiya Ward —award@..." (em dash, comma) names the person too.
  const m = /([A-Z][a-zA-Z'’-]+(?: [A-Z]\.)?(?: [A-Z][a-zA-Z'’-]+){1,2})\s*(?:at|@|:|,|-|–|—|\(|<)?\s*$/.exec(before);
  if (!m) return null;
  const name = m[1]!.trim();
  return /^(Please|Contact|For|Thank|Email|Office|Mobile|Phone|New|Minnesota|North|South|Dakota)\b/.test(name) ? null : name;
}

export function parseAutoReply(subject: string, body: string, from: string, headers: MailHeader[] = []): AutoReplyInfo {
  const text = String(body ?? "").replace(/\r/g, "");
  const autoReply = isAutoReply(subject, body, headers);
  if (!autoReply) return { autoReply: false, left: false, referrals: [] };
  // Stop before the sender's own signature block and legal footer where possible.
  const cut = text.search(/\n\s*(this (e-?mail|message) (and any|contains|is intended)|confidentiality notice|connect with us)/i);
  const main = cut > 0 ? text.slice(0, cut) : text;
  const seen = new Set<string>([String(from).toLowerCase()]);
  const referrals: Referral[] = [];
  for (const m of main.matchAll(EMAIL)) {
    const email = m[0].replace(/[.,;:)]+$/, "");
    const key = email.toLowerCase();
    if (seen.has(key) || GENERIC.test(key) || !sameCompany(key, from)) continue;
    seen.add(key);
    const at = m.index ?? 0;
    const after = main.slice(at + m[0].length, at + m[0].length + 30);
    // BF_SERVER_AUTO_REPLY_PHONE_BEFORE_v1 (Todd 2026-12-13) - "Susan Ferguson, 602-508-3729, sferguson@..." and
    // "Ally Toal at 818-312-8350 or ally@..." give the phone (and the name) before the address, not after it.
    const beforeText = main.slice(Math.max(0, at - 45), at);
    const phoneBefore = [...beforeText.matchAll(new RegExp(PHONE.source, "g"))].pop();
    const phone = (PHONE.exec(after)?.[0] ?? phoneBefore?.[0] ?? null)?.replace(/^[\s(]+/, "").trim() ?? null;
    let name = nameBefore(main, at);
    if (!name && phoneBefore) {
      const p = Math.max(0, at - 45) + (phoneBefore.index ?? 0);
      name = nameBefore(main.slice(0, p).replace(/\s*(at|on|or|,|:|-|–|—)?\s*(phone|tel|cell|mobile|direct)?[\s.:]*$/i, ""), p);
    }
    referrals.push({ email: key, name, phone });
    if (referrals.length >= 5) break;
  }
  // BF_SERVER_AUTO_REPLY_PHONE_ONLY_v1 - a full name followed by a phone number, with no address of their own.
  const phoneOnly: PhoneReferral[] = [];
  const digits = (x: string | null) => String(x ?? "").replace(/\D/g, "").slice(-10);
  const known = new Set(referrals.flatMap((x) => [x.name?.toLowerCase() ?? "", digits(x.phone)]).filter(Boolean));
  const NAMED_PHONE = new RegExp(`([A-Z][a-zA-Z'’-]+(?: [A-Z][a-zA-Z'’-]+){1,2})[ \t]*(?:at|on|:|,|-|–|—|\\()?[ \t]*(${PHONE.source})`, "g");
  for (const m of main.matchAll(NAMED_PHONE)) {
    const name = m[1]!.trim();
    if (/^(Please|Contact|For|Thank|Email|Office|Mobile|Phone|Cell|Direct|Toll|Fax|Main|Support|Customer|Dealer)\b/.test(name)) continue;
    const phone = m[2]!.replace(/^[\s(]+/, "").trim();
    if (known.has(name.toLowerCase()) || known.has(digits(phone))) continue;
    known.add(name.toLowerCase()); known.add(digits(phone));
    phoneOnly.push({ name, phone });
    if (phoneOnly.length >= 3) break;
  }
  return { autoReply: true, left: LEFT.test(main), referrals, ...(phoneOnly.length ? { phoneOnly } : {}) };
}
