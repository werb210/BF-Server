// BF_SERVER_LINKEDIN_MORE_v1 (2, 3) - the company pages' numbers and the comments on their posts, with replies.
// Uses the shared LinkedIn sign-in (Community Management permissions: r_organization_social, rw_organization_admin,
// w_organization_social). LinkedIn does not give an app the names of members who comment on a page post, so a
// comment shows its text, time and post; a page's own comments show the page name.
import { defaultHttp, liRest, type Http, type Q } from "./adsAuth.js";

export type PageStats = {
  id: string; name: string | null; followers: number | null;
  totals: { impressions: number; clicks: number; likes: number; comments: number; shares: number; engagement: number } | null;
  posts: Array<{ urn: string; text: string; published_at: string | null; url: string; impressions: number | null; clicks: number | null; likes: number | null; comments: number | null; shares: number | null }>;
  error?: string;
};

const enc = encodeURIComponent;
const orgUrn = (id: string) => `urn:li:organization:${id}`;
export const postUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

async function organizations(db: Q): Promise<Array<{ id: string; name: string | null }>> {
  const { rows } = await db.query(`SELECT organizations FROM linkedin_ads_connection WHERE id = 1`);
  const list = Array.isArray(rows[0]?.organizations) ? rows[0].organizations : [];
  return list.filter((o: any) => /^\d+$/.test(String(o?.id ?? ""))).map((o: any) => ({ id: String(o.id), name: o.name ? String(o.name) : null }));
}

function shareStats(s: any) {
  return {
    impressions: Number(s?.impressionCount ?? 0), clicks: Number(s?.clickCount ?? 0), likes: Number(s?.likeCount ?? 0),
    comments: Number(s?.commentCount ?? 0), shares: Number(s?.shareCount ?? 0), engagement: Number(s?.engagement ?? 0),
  };
}

/** The page's latest posts (urn + text + time). */
export async function recentPosts(orgId: string, count = 10, http: Http = defaultHttp) {
  const { body } = await liRest(`/posts?q=author&author=${enc(orgUrn(orgId))}&count=${count}&sortBy=LAST_MODIFIED`, { restliMethod: "FINDER" }, http);
  return (body?.elements ?? []).map((p: any) => ({
    urn: String(p?.id ?? ""),
    text: String(p?.commentary ?? "").slice(0, 400),
    published_at: Number(p?.publishedAt ?? p?.createdAt) > 0 ? new Date(Number(p.publishedAt ?? p.createdAt)).toISOString() : null,
  })).filter((p: any) => p.urn);
}

let cache: { at: number; data: PageStats[] } | null = null;
export function resetPageCacheForTests() { cache = null; }

export async function pageStats(db: Q, http: Http = defaultHttp, fresh = false): Promise<PageStats[]> {
  if (!fresh && cache && Date.now() - cache.at < 15 * 60_000) return cache.data;
  const out: PageStats[] = [];
  for (const org of await organizations(db)) {
    const page: PageStats = { id: org.id, name: org.name, followers: null, totals: null, posts: [] };
    try {
      const { body: ns } = await liRest(`/networkSizes/${enc(orgUrn(org.id))}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`, {}, http);
      page.followers = Number.isFinite(Number(ns?.firstDegreeSize)) ? Number(ns.firstDegreeSize) : null;
    } catch (err) { console.warn("[linkedin_pages] followers not readable", { org: org.id, message: (err as Error)?.message }); }
    try {
      const { body: st } = await liRest(`/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${enc(orgUrn(org.id))}`, {}, http);
      const t = st?.elements?.[0]?.totalShareStatistics;
      page.totals = t ? shareStats(t) : null;
    } catch (err) { console.warn("[linkedin_pages] page totals not readable", { org: org.id, message: (err as Error)?.message }); }
    try {
      const posts = await recentPosts(org.id, 10, http);
      const shares = posts.filter((p: any) => p.urn.startsWith("urn:li:share:")).map((p: any) => enc(p.urn));
      const ugc = posts.filter((p: any) => p.urn.startsWith("urn:li:ugcPost:")).map((p: any) => enc(p.urn));
      const per = new Map<string, ReturnType<typeof shareStats>>();
      if (shares.length || ugc.length) {
        const q = [`q=organizationalEntity`, `organizationalEntity=${enc(orgUrn(org.id))}`,
          ...(shares.length ? [`shares=List(${shares.join(",")})`] : []), ...(ugc.length ? [`ugcPosts=List(${ugc.join(",")})`] : [])].join("&");
        try {
          const { body: ps } = await liRest(`/organizationalEntityShareStatistics?${q}`, {}, http);
          for (const el of ps?.elements ?? []) {
            const key = String(el?.share ?? el?.ugcPost ?? "");
            if (key) per.set(key, shareStats(el?.totalShareStatistics));
          }
        } catch (err) { console.warn("[linkedin_pages] post numbers not readable", { org: org.id, message: (err as Error)?.message }); }
      }
      page.posts = posts.map((p: any) => {
        const s = per.get(p.urn);
        return { ...p, url: postUrl(p.urn), impressions: s?.impressions ?? null, clicks: s?.clicks ?? null, likes: s?.likes ?? null, comments: s?.comments ?? null, shares: s?.shares ?? null };
      });
    } catch (err) {
      page.error = (err as Error)?.message ?? "LinkedIn did not return the page's posts.";
      console.warn("[linkedin_pages] posts not readable", { org: org.id, message: page.error });
    }
    out.push(page);
  }
  cache = { at: Date.now(), data: out };
  return out;
}

export type PageComment = {
  urn: string; post_urn: string; post_text: string; post_url: string; organization_id: string; organization_name: string | null;
  text: string; at: string | null; from_page: boolean; author: string; replied: boolean; parent_urn: string | null;
};

/** Comments on the latest posts of each page, newest first; "replied" when the page has answered one. */
export async function pageComments(db: Q, http: Http = defaultHttp): Promise<PageComment[]> {
  const out: PageComment[] = [];
  for (const org of await organizations(db)) {
    let posts: Array<{ urn: string; text: string }> = [];
    try { posts = await recentPosts(org.id, 10, http); }
    catch (err) { console.warn("[linkedin_pages] posts not readable for comments", { org: org.id, message: (err as Error)?.message }); continue; }
    for (const p of posts) {
      let els: any[] = [];
      try {
        const { body } = await liRest(`/socialActions/${enc(p.urn)}/comments?count=50`, {}, http);
        els = body?.elements ?? [];
      } catch (err) { console.warn("[linkedin_pages] comments not readable", { post: p.urn, message: (err as Error)?.message }); continue; }
      const pageReplies = new Set(els.filter((c) => String(c?.actor ?? "") === orgUrn(org.id) && c?.parentComment).map((c) => String(c.parentComment)));
      for (const c of els) {
        const urn = String(c?.$URN ?? c?.commentUrn ?? (c?.id ? `urn:li:comment:(${p.urn},${c.id})` : ""));
        if (!urn) continue;
        const actor = String(c?.actor ?? "");
        const fromPage = actor === orgUrn(org.id);
        out.push({
          urn, post_urn: p.urn, post_text: p.text.slice(0, 140), post_url: postUrl(p.urn), organization_id: org.id, organization_name: org.name,
          text: String(c?.message?.text ?? "").slice(0, 2000), at: Number(c?.created?.time) > 0 ? new Date(Number(c.created.time)).toISOString() : null,
          from_page: fromPage, author: fromPage ? (org.name ?? "Your page") : actor.startsWith("urn:li:organization:") ? "A company page" : "LinkedIn member",
          replied: pageReplies.has(urn), parent_urn: c?.parentComment ? String(c.parentComment) : null,
        });
      }
    }
  }
  return out.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
}

/** Replies as the page. */
export async function replyToComment(db: Q, input: { organization_id: string; post_urn: string; comment_urn: string; text: string }, http: Http = defaultHttp) {
  const text = String(input.text ?? "").trim();
  if (!text) throw Object.assign(new Error("Write a reply first."), { status: 400 });
  const orgs = await organizations(db);
  if (!orgs.some((o) => o.id === String(input.organization_id))) throw Object.assign(new Error("That page is not connected."), { status: 400 });
  const { body } = await liRest(`/socialActions/${enc(input.post_urn)}/comments`, {
    method: "POST",
    body: JSON.stringify({ actor: orgUrn(String(input.organization_id)), object: input.post_urn, parentComment: input.comment_urn, message: { text: text.slice(0, 1250) } }),
  }, http);
  return { ok: true, id: body?.id ?? null };
}
