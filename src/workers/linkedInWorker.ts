// BF_SERVER_LINKEDIN_LEAD_SYNC_v1 - LinkedIn on a timer: new lead-form leads every 15 minutes, funded-deal
// conversions every hour. Both are inert until LinkedIn Ads is connected (and, for conversions, a conversion rule set).
import type { Pool } from "pg";
import { claimedTick } from "./claim.js";
import { syncLinkedInLeads } from "../services/linkedin/leadSync.js";
import { uploadFundedLinkedInConversions } from "../services/linkedInAdsConversions.js";
import { sendEventEmails } from "../services/linkedin/eventReminders.js"; // BF_SERVER_LINKEDIN_MORE_v1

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
      // BF_SERVER_LINKEDIN_MORE_v1 (7) - event reminders and thank-yous (needs no LinkedIn sign-in).
      let eventEmails: { sent: number; failed: number } | null = null;
      try { eventEmails = await sendEventEmails(pool as any); }
      catch (err) { console.warn("[linkedin] event emails failed", err instanceof Error ? err.message : String(err)); }
      if (leads.configured || conversions?.configured || eventEmails?.sent || eventEmails?.failed) console.log("[linkedin] tick", JSON.stringify({ leads, conversions, eventEmails }));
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
