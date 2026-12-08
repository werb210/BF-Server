// BF_SERVER_LINKEDIN_LEAD_SYNC_v1 - LinkedIn on a timer: new lead-form leads every 15 minutes, funded-deal
// conversions every hour. Both are inert until LinkedIn Ads is connected (and, for conversions, a conversion rule set).
import type { Pool } from "pg";
import { claimedTick } from "./claim.js";
import { syncLinkedInLeads } from "../services/linkedin/leadSync.js";
import { uploadFundedLinkedInConversions } from "../services/linkedInAdsConversions.js";

const TICK_MS = 15 * 60_000;

export function startLinkedInWorker(pool: Pool): { stop: () => void } {
  let stopped = false, running = false, ticks = 0;
  const tickUnclaimed = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const leads = await syncLinkedInLeads({ db: pool as any });
      const conversions = ticks % 4 === 0 ? await uploadFundedLinkedInConversions() : null;
      ticks++;
      if (leads.configured || conversions?.configured) console.log("[linkedin] tick", JSON.stringify({ leads, conversions }));
    } catch (e) {
      console.warn("[linkedin] tick failed", e instanceof Error ? e.message : String(e));
    } finally { running = false; }
  };
  const tick = claimedTick("linkedin", tickUnclaimed);
  const timer = setInterval(() => { void tick(); }, TICK_MS);
  timer.unref?.();
  void tick();
  return { stop: () => { stopped = true; clearInterval(timer); } };
}
