// BF_SERVER_LINKEDIN_MORE_v1 (5) - Maya drafts social posts for staff to review, change and post.
// Kinds: "funded" (a recently funded deal, never the client's name), "rates" (a news article, read from its link),
// "pgi" (a personal guarantee insurance explainer), "custom" (from the person's own notes).
// Brand rules: the BI silo is "Boreal Risk Management" - never "Boreal Insurance" or "insure"; no premium figures,
// no promise that the policy pays a loan or prevents default; nothing is ever posted without a person choosing to.
import { askAI } from "../modules/ai/openai.service.js";
import { fetchLinkPreview } from "./linkPreview.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
export const DRAFT_KINDS = ["funded", "rates", "pgi", "custom"] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

export function brandOf(silo: string): { name: string; about: string; rules: string } {
  if (silo === "BI") return {
    name: "Boreal Risk Management",
    about: "Boreal Risk Management works with banks, lenders and brokers in Canada and the US so they can offer personal guarantee insurance to their business borrowers (insurance through PGicover).",
    rules: "Never write 'Boreal Insurance' or the word 'insure'. Never quote a premium or rate. Never say the policy pays the loan, repays the lender or prevents default or business failure; coverage is set only by the policy. Speak to lenders, banks and brokers, not to individual borrowers.",
  };
  return {
    name: "Boreal Financial",
    about: "Boreal Financial is a commercial finance broker in Canada and the US: equipment financing, working capital, lines of credit, term loans and more, through a network of lenders.",
    rules: "Never name a client or anything that identifies them. Never promise approval, a rate or a timeline.",
  };
}

async function fundedFacts(db: Q, silo: string): Promise<string> {
  const { rows } = await db.query(
    `SELECT product_category, funded_amount, funded_currency, funded_at FROM applications
      WHERE silo = $1 AND funded_at IS NOT NULL AND funded_at > now() - interval '60 days'
      ORDER BY funded_at DESC LIMIT 5`, [silo]);
  if (!rows.length) return "No deal funded in the last 60 days was found; write a general post about recent funding wins without figures.";
  return rows.map((r) => {
    const amt = Number(r.funded_amount);
    const rounded = amt >= 1_000_000 ? `about ${(amt / 1_000_000).toFixed(1)} million` : amt >= 10_000 ? `about ${Math.round(amt / 10_000) * 10} thousand` : "";
    return `- ${String(r.product_category ?? "financing").replace(/_/g, " ")}${rounded ? `, ${rounded} ${r.funded_currency ?? "CAD"}` : ""}`;
  }).join("\n");
}

/** Up to three drafts. Throws a 400-style error for bad input. */
export async function draftPosts(db: Q, silo: string, input: { kind?: unknown; notes?: unknown; link?: unknown }, ai: typeof askAI = askAI): Promise<string[]> {
  const kind = (DRAFT_KINDS as readonly string[]).includes(String(input.kind)) ? String(input.kind) as DraftKind : null;
  if (!kind) throw Object.assign(new Error("Choose what the post is about."), { status: 400 });
  const notes = String(input.notes ?? "").trim().slice(0, 2000);
  const link = String(input.link ?? "").trim();
  const b = brandOf(silo);
  let facts = "";
  if (kind === "funded") facts = `Recently funded deals (rounded; do not invent a client or a location):\n${await fundedFacts(db, silo)}`;
  if (kind === "rates") {
    if (!/^https:\/\//i.test(link) && !notes) throw Object.assign(new Error("Paste the news article's link, or write what happened."), { status: 400 });
    if (/^https:\/\//i.test(link)) {
      try { const p = await fetchLinkPreview(link); facts = `News article: ${p.title ?? ""}\n${p.description ?? ""}\n${link}`; }
      catch (err) { facts = `News article link: ${link} (its headline could not be read)`; console.warn("[social] draft link preview failed", { message: (err as Error)?.message }); }
    }
    facts += "\nExplain briefly what this news means for business owners who need financing (or, for lenders, for their borrowers).";
  }
  if (kind === "pgi") facts = "Explain personal guarantee insurance simply: business owners often must personally guarantee a business loan; this insurance can cover part of what they would owe under that guarantee, which helps hesitant owners say yes and lenders close more deals. Optional, never a condition of a loan.";
  if (kind === "custom" && !notes) throw Object.assign(new Error("Write a few words about what the post should say."), { status: 400 });
  const prompt = [
    `Write 3 different LinkedIn posts for ${b.name}. ${b.about}`,
    `Rules: ${b.rules} Plain, warm, professional Canadian English. 40 to 120 words each. At most 3 hashtags. No emojis unless they fit naturally. End with a light call to action (message us, or visit the website).`,
    facts,
    notes ? `Notes from the staff member: ${notes}` : "",
    "Return only the three posts, separated by a line containing exactly ---",
  ].filter(Boolean).join("\n\n");
  const out = await ai([{ role: "system", content: "You write short social posts for a commercial finance company. Follow the rules exactly." }, { role: "user", content: prompt }]);
  const drafts = out.split(/\n\s*---+\s*\n/).map((d) => d.trim().replace(/^\d+[.)]\s*/, "")).filter((d) => d.length > 20).slice(0, 3);
  const banned = silo === "BI" ? /boreal insurance|\binsure\b/i : null;
  return drafts.map((d) => (banned ? d.replace(/Boreal Insurance/gi, "Boreal Risk Management").replace(/\binsure\b/gi, "cover") : d)).map((d) => d.slice(0, 2900));
}
