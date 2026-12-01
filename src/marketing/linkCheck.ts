// BF_SERVER_CAMPAIGN_LINK_CHECK_v1 (Todd 2026-12-01) - the Dec 1 client email went to 2,389 people with a button to
// boreal.financial/equipment-tax-2026, which answered "Not Found" (GoDaddy forwarded only the home page). Before any
// email or text campaign is queued, every link in it is opened; if one does not load, the send is refused and the
// screen says which link and why. A test send gets the same check as a warning.
type FetchLike = (url: string, init?: any) => Promise<{ status: number; ok: boolean; url?: string }>;

export type LinkProblem = { url: string; status: number | null; error: string };

const MAX_LINKS = 40;
const TIMEOUT_MS = 10_000;
const CONCURRENCY = 5;

/** Every link a reader can click: href values in HTML, and bare https:// URLs in plain text. Merge tags, mailto:,
 *  tel:, sms:, anchors and unsubscribe placeholders are skipped. */
export function extractLinks(content: string): string[] {
  const s = String(content ?? "");
  const out = new Set<string>();
  const add = (raw: string) => {
    const u = raw.trim().replace(/&amp;/g, "&").replace(/[),.;!?'"]+$/, "");
    if (!/^https?:\/\//i.test(u)) return;
    if (/\{\{|\}\}|%7B%7B|\[unsubscribe|<%|\*\|/i.test(u)) return;
    out.add(u);
  };
  for (const m of s.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) add(m[1]!);
  const text = s.replace(/<[^>]+>/g, " ");
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) add(m[0]);
  return [...out].slice(0, MAX_LINKS);
}

async function checkOne(url: string, fetchFn: FetchLike): Promise<LinkProblem | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const r = await fetchFn(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": "Mozilla/5.0 (BorealLinkCheck/1.0; +https://www.boreal.financial)", accept: "text/html,*/*" },
    });
    if (r.status >= 400) return { url, status: r.status, error: r.status === 404 ? "Page not found (404)" : `The page answered ${r.status}` };
    return null;
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return { url, status: null, error: name === "AbortError" ? "The page did not answer within 10 seconds" : "The page could not be reached" };
  } finally {
    clearTimeout(timer);
  }
}

/** The links that do not load. Empty means every link works. */
export async function findBrokenLinks(content: string, fetchFn?: FetchLike): Promise<LinkProblem[]> {
  // Unit tests never reach the internet: the real check runs only with a fetch passed in, or outside the test runner.
  if (!fetchFn && process.env.VITEST && !process.env.LINK_CHECK_IN_TESTS) return [];
  const doFetch = fetchFn ?? (fetch as unknown as FetchLike);
  const links = extractLinks(content);
  const problems: LinkProblem[] = [];
  for (let i = 0; i < links.length; i += CONCURRENCY) {
    const batch = await Promise.all(links.slice(i, i + CONCURRENCY).map((u) => checkOne(u, doFetch)));
    for (const p of batch) if (p) problems.push(p);
  }
  return problems;
}

export function brokenLinksMessage(problems: LinkProblem[]): string {
  const list = problems.slice(0, 5).map((p) => `${p.url} - ${p.error}`).join("; ");
  return `Not sent: ${problems.length === 1 ? "a link in this message does not work" : `${problems.length} links in this message do not work`}. Fix ${problems.length === 1 ? "it" : "them"} and send again. ${list}`;
}
