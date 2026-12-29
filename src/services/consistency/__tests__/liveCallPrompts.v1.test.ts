// BF_SERVER_LIVE_CALL_PROMPTS_v1 - live prompts: client words only, enough new speech, word-for-word quotes, once per topic.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onLiveLine, _resetLiveCalls, promptText, LIVE_MIN_GAP_MS } from "../liveCallPrompts.js";

const FACTS_DB = {
  query: vi.fn(async (sql: string) => {
    if (sql.includes("FROM applications\n") || sql.includes("SELECT id::text AS id FROM applications")) return { rows: [{ id: "app-1" }] };
    if (sql.includes("FROM applications a LEFT JOIN companies")) return { rows: [{ metadata: { yearsInBusiness: 2 }, business_legal_name: "Rivera Ltd" }] };
    return { rows: [] };
  }),
};
const CONF = { id: "conf-1", contact_id: "11111111-1111-4111-8111-111111111111", silo: "BF" };
const LONG = "we have been in business for five years now and revenue is about two million a year so it is steady and growing every single year";
const FLAG = JSON.stringify({ flags: [{ topic: "Time in business", said: "in business for five years", on_file: "2 years", source: "application", severity: "major" }] });

beforeEach(() => { _resetLiveCalls(); FACTS_DB.query.mockClear(); });

describe("BF_SERVER_LIVE_CALL_PROMPTS_v1", () => {
  it("ignores staff speech, partial lines and calls with no contact", async () => {
    const ask = vi.fn(async () => FLAG);
    const publish = vi.fn();
    await onLiveLine(CONF, { text: LONG, final: true, clientSide: false }, { db: FACTS_DB, ask, publish });
    await onLiveLine(CONF, { text: LONG, final: false, clientSide: true }, { db: FACTS_DB, ask, publish });
    await onLiveLine({ ...CONF, contact_id: null }, { text: LONG, final: true, clientSide: true }, { db: FACTS_DB, ask, publish });
    expect(ask).not.toHaveBeenCalled();
  });

  it("waits for enough new speech, then raises a word-for-word prompt once", async () => {
    let now = 1_000_000;
    const ask = vi.fn(async () => FLAG);
    const publish = vi.fn();
    const deps = { db: FACTS_DB, ask, publish, now: () => now };
    expect(await onLiveLine(CONF, { text: "yes hello", final: true, clientSide: true }, deps)).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
    const first = await onLiveLine(CONF, { text: LONG, final: true, clientSide: true }, deps);
    expect(first).toHaveLength(1);
    expect(publish).toHaveBeenCalledWith("conf-1", "call.prompt", expect.objectContaining({ prompts: [expect.objectContaining({ text: 'They said "in business for five years" - the application says 2 years.' })] }));
    now += LIVE_MIN_GAP_MS + 1;
    const again = await onLiveLine(CONF, { text: LONG, final: true, clientSide: true }, deps);
    expect(again).toEqual([]);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("drops a quote that was not said", async () => {
    const ask = vi.fn(async () => JSON.stringify({ flags: [{ topic: "Revenue", said: "we make ten million", on_file: "$2,000,000", source: "application", severity: "major" }] }));
    const publish = vi.fn();
    expect(await onLiveLine(CONF, { text: LONG, final: true, clientSide: true }, { db: FACTS_DB, ask, publish })).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("never throws", async () => {
    const ask = vi.fn(async () => { throw new Error("openai down"); });
    await expect(onLiveLine(CONF, { text: LONG, final: true, clientSide: true }, { db: FACTS_DB, ask, publish: vi.fn() })).resolves.toEqual([]);
  });

  it("reads plainly", () => {
    expect(promptText({ topic: "t", said: "x", on_file: "y", source: "bank statements", severity: "check" })).toBe('They said "x" - the bank statements says y.');
  });
});

import { rememberPrompts, promptsFor } from "../liveCallPrompts.js";
describe("BF_SERVER_DIALER_LIVE_PROMPTS_v1", () => {
  it("keeps prompts per staff member for the dialer to poll", () => {
    rememberPrompts(["u1", "u2"], { prompts: [{ text: "ask about revenue" }] }, 1_000_000);
    expect(promptsFor("u1", 0, 1_000_100)).toHaveLength(1);
    expect(promptsFor("u1", 1_000_000, 1_000_100)).toHaveLength(0);
    expect(promptsFor("u3", 0, 1_000_100)).toHaveLength(0);
    expect(promptsFor("u2", 0, 1_000_000 + 16 * 60 * 1000)).toHaveLength(0);
  });
});
