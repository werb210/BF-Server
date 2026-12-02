// BF_SERVER_LENDER_DIRECTORY_v1 - every 15 minutes: copy lender decisions from submissions onto the directory, then
// re-match open applications whose match is missing, a day old, or older than their last change.
import type { Pool } from "pg";
import { claimedTick } from "./claim.js";
import { matchStaleApplications, syncOutcomesFromSubmissions } from "../modules/lenderDirectory/applications.js";

const TICK_MS = 15 * 60 * 1000;

export function startLenderDirectoryWorker(pool: Pool): { stop: () => void } {
  const run = async () => {
    const has = await pool.query(`SELECT EXISTS (SELECT 1 FROM lender_directory LIMIT 1) AS x`);
    if (!has.rows[0]?.x) return; // nothing imported yet
    try { await syncOutcomesFromSubmissions(pool); } catch (e) { console.error("[lender-directory] outcomes", e instanceof Error ? e.message : e); }
    try { await matchStaleApplications(pool); } catch (e) { console.error("[lender-directory] matching", e instanceof Error ? e.message : e); }
  };
  const tick = claimedTick("lender_directory", run);
  const timer = setInterval(() => { void tick(); }, TICK_MS);
  return { stop: () => clearInterval(timer) };
}
