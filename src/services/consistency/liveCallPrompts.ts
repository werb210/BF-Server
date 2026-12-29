// BF_SERVER_LIVE_CALL_PROMPTS_v1 (Todd 2026-12-29) - the conversation check, live. While a client is on a call, what
// they say is compared with their file every ~20 seconds of new speech, and anything that doesn't match pops up for
// the staff member on that call ("They said 5 years in business - the application says 2"), while they can still ask
// about it. Same rules as the after-call check: only the client's words, a quote must be word for word, staff only,
// never shown to the client, a lender or the fraud score. Each topic is raised once per call. The after-call check
// still runs and is the record; live prompts are not saved.
import { CHECK_SYSTEM_PROMPT, defaultAsk, loadFacts, parseFlags, type ConsistencyFlag } from "./conversationChecks.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export const LIVE_MIN_NEW_WORDS = 25;
export const LIVE_MIN_GAP_MS = 20_000;
const MAX_LINES = 60;
const IDLE_DROP_MS = 2 * 60 * 60 * 1000;

type CallState = {
  lines: string[];
  newWords: number;
  lastCheck: number;
  running: boolean;
  raised: Set<string>;
  facts?: { appId: string | null; facts: string | null };
  touched: number;
};

export type LiveDeps = {
  db: Q;
  ask?: (system: string, user: string) => Promise<string>;
  publish: (conferenceId: string, event: string, data: Record<string, unknown>) => Promise<void> | void;
  now?: () => number;
};

const calls = new Map<string, CallState>();

/** Tests only. */
export function _resetLiveCalls(): void { calls.clear(); }

const LIVE_PROMPT =
  CHECK_SYSTEM_PROMPT +
  " The transcript is the APPLICANT's side of a call that is still going, so it may be cut mid-sentence: flag only what is clearly said.";

const topicKey = (f: ConsistencyFlag) => f.topic.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Short, plain text for the pop-up. */
export function promptText(f: ConsistencyFlag): string {
  return `They said "${f.said}" - the ${f.source} says ${f.on_file}.`;
}

/**
 * One final line of transcript. Only the client's track counts. Returns the prompts raised (also published), so
 * callers and tests can see them. Never throws.
 */
export async function onLiveLine(
  conf: { id: string; contact_id?: string | null; silo?: string | null },
  line: { text: string; final: boolean; clientSide: boolean },
  deps: LiveDeps,
): Promise<ConsistencyFlag[]> {
  try {
    const now = (deps.now ?? Date.now)();
    for (const [k, v] of calls) if (now - v.touched > IDLE_DROP_MS) calls.delete(k);
    const text = String(line.text ?? "").trim();
    if (!line.final || !line.clientSide || !text || !conf.contact_id) return [];
    let st = calls.get(conf.id);
    if (!st) { st = { lines: [], newWords: 0, lastCheck: 0, running: false, raised: new Set(), touched: now }; calls.set(conf.id, st); }
    st.touched = now;
    st.lines.push(text);
    if (st.lines.length > MAX_LINES) st.lines.splice(0, st.lines.length - MAX_LINES);
    st.newWords += text.split(/\s+/).length;
    if (st.running || st.newWords < LIVE_MIN_NEW_WORDS || now - st.lastCheck < LIVE_MIN_GAP_MS) return [];
    st.running = true;
    st.newWords = 0;
    st.lastCheck = now;
    try {
      if (!st.facts) st.facts = await loadFacts(deps.db, conf.contact_id, conf.silo ?? null);
      if (!st.facts.appId || !st.facts.facts) return [];
      const transcript = st.lines.map((l) => `Applicant: ${l}`).join("\n");
      const raw = await (deps.ask ?? defaultAsk)(LIVE_PROMPT, `FACTS ON FILE\n${st.facts.facts}\n\nTRANSCRIPT\n${transcript}`);
      const fresh = parseFlags(raw, transcript).filter((f) => !st!.raised.has(topicKey(f)));
      for (const f of fresh) st.raised.add(topicKey(f));
      if (fresh.length) {
        await deps.publish(conf.id, "call.prompt", {
          prompts: fresh.map((f) => ({ ...f, text: promptText(f) })),
          ts: new Date(now).toISOString(),
        });
      }
      return fresh;
    } finally {
      st.running = false;
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "live_call_prompt_failed", conference: conf.id, message: err instanceof Error ? err.message : String(err) }));
    return [];
  }
}

/** The call ended: forget it. */
export function endLiveCall(conferenceId: string): void {
  calls.delete(conferenceId);
}

// BF_SERVER_DIALER_LIVE_PROMPTS_v1 - the iPhone dialer has no live event stream, so it asks every few seconds during a
// call. Prompts are kept per staff member for 15 minutes (memory only, like the calls themselves).
const KEEP_MS = 15 * 60 * 1000;
type Kept = { at: number; prompt: Record<string, unknown> };
const byUser = new Map<string, Kept[]>();

export function rememberPrompts(userIds: string[], data: unknown, now = Date.now()): void {
  const prompts = Array.isArray((data as { prompts?: unknown })?.prompts) ? ((data as { prompts: Record<string, unknown>[] }).prompts) : [];
  if (!prompts.length) return;
  for (const id of new Set(userIds)) {
    const list = (byUser.get(id) ?? []).filter((k) => now - k.at < KEEP_MS);
    for (const p of prompts) list.push({ at: now, prompt: p });
    byUser.set(id, list.slice(-30));
  }
  if (byUser.size > 500) for (const [k, v] of byUser) if (!v.some((x) => now - x.at < KEEP_MS)) byUser.delete(k);
}

/** This staff member's prompts newer than `since` (ms), oldest first. */
export function promptsFor(userId: string, since: number, now = Date.now()): Array<Record<string, unknown> & { at: string }> {
  return (byUser.get(userId) ?? []).filter((k) => k.at > since && now - k.at < KEEP_MS).map((k) => ({ ...k.prompt, at: new Date(k.at).toISOString() }));
}
