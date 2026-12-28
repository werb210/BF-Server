// BF_SERVER_LENDER_REPLY_READER_v1 - every 10 minutes, read new mail in the send-as mailbox (where lender package
// emails go out from, so lenders reply there) and let Maya move the deal on. One instance at a time.
import type { Pool } from "pg";
import { graphAppToken, graphSendAsMailbox } from "../services/email/graphSendService.js";
import { readLenderMail } from "../services/lenders/lenderReplyReader.js";
import { claimedTick } from "./claim.js";

const TICK_MS = 10 * 60 * 1000;
type GraphMsg = { id: string; internetMessageId?: string; subject?: string; receivedDateTime: string; from?: { emailAddress?: { address?: string } }; body?: { content?: string } };

export async function readLenderRepliesOnce(pool: Pool): Promise<number> {
  const mailbox = graphSendAsMailbox();
  if (!mailbox) return 0;
  const last = await pool.query<{ t: string | null }>(`SELECT MAX(received_at)::text AS t FROM lender_reply_reads`);
  const floor = Date.now() - 3 * 86_400_000;
  const since = new Date(Math.max(floor, last.rows[0]?.t ? new Date(last.rows[0].t).getTime() - 3_600_000 : floor));
  const token = await graphAppToken();
  const url = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/mailFolders/inbox/messages`
    + `?$filter=${encodeURIComponent(`receivedDateTime ge ${since.toISOString()}`)}&$orderby=receivedDateTime%20asc&$top=50&$select=id,internetMessageId,subject,from,receivedDateTime,body`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' } });
  if (!resp.ok) throw new Error(`graph_inbox_read_failed status=${resp.status}`);
  const json = await resp.json() as { value?: GraphMsg[] };
  let n = 0;
  for (const m of json.value ?? []) {
    const from = String(m.from?.emailAddress?.address ?? "").toLowerCase();
    if (!from || from === mailbox.toLowerCase()) continue;
    try {
      const kind = await readLenderMail(pool as any, { id: m.internetMessageId || m.id, from, subject: m.subject ?? "", body: m.body?.content ?? "", receivedAt: m.receivedDateTime });
      if (kind && kind !== "other") n += 1;
    } catch (err) { console.error("[lender-replies] message failed", err instanceof Error ? err.message : err); }
  }
  return n;
}

export function startLenderReplyWorker(pool: Pool): { stop: () => void } {
  const tick = claimedTick("lender_replies", async () => {
    try { const n = await readLenderRepliesOnce(pool); if (n) console.log("[lender-replies] read", { n }); }
    catch (e) { console.error("[lender-replies]", e instanceof Error ? e.message : e); }
  });
  const timer = setInterval(() => { void tick(); }, TICK_MS);
  return { stop: () => clearInterval(timer) };
}
