// BF_SERVER_MAYA_PRODUCTIVITY_v1 - one 10-minute tick (one instance at a time) for: the document chaser, the
// repeat-funding spotter (weekdays 9-10 am Alberta), the PGI cross-sell (8 am - 6 pm) and the Monday 8 am briefing. Each part fails on its own.
import type { Pool } from "pg";
import { claimedTick } from "./claim.js";
import { runDocumentChaser } from "../services/documents/documentChaser.js";
import { runRepeatFunding } from "../services/repeatFunding.js";
import { runWeeklyBriefing } from "../services/weeklyBriefing.js";
import { runPgiCrossSell } from "../services/pgiCrossSell.js";

const TICK_MS = 10 * 60 * 1000;

export async function runMayaProductivity(pool: Pick<Pool, "query">, now = new Date()): Promise<void> {
  const part = async (name: string, f: () => Promise<number>) => {
    try { const n = await f(); if (n) console.log(`[maya-productivity] ${name}`, { n }); }
    catch (e) { console.error(`[maya-productivity] ${name} failed`, e instanceof Error ? e.message : e); }
  };
  await part("document_chaser", () => runDocumentChaser(pool as any, now));
  const t = new Date(now.getTime() - 6 * 3_600_000);
  if (t.getUTCDay() >= 1 && t.getUTCDay() <= 5 && t.getUTCHours() === 9) await part("repeat_funding", () => runRepeatFunding(pool as any));
  if (t.getUTCHours() >= 8 && t.getUTCHours() < 18) await part("pgi_cross_sell", () => runPgiCrossSell(pool as any));
  await part("weekly_briefing", () => runWeeklyBriefing(pool as any, now));
}

export function startMayaProductivity(pool: Pool): { stop: () => void } {
  const tick = claimedTick("maya_productivity", async () => { await runMayaProductivity(pool); });
  const timer = setInterval(() => { void tick(); }, TICK_MS);
  return { stop: () => clearInterval(timer) };
}
