import { createHash } from "node:crypto";
import { approvedMailbox, senders } from "./mailPolicy.js";
import type { Pool } from "pg";
import { getGraphForUser, type GraphClient } from "../modules/o365/graphClient.js";
import { enabled, enqueue } from "./events.js";

type Binding = { user_id: string; mailbox: string; account: string; granted_at: Date };
type Address = { emailAddress?: { address?: string } };
type Message = {
  internetMessageId?: string;
  from?: Address;
  sender?: Address;
  toRecipients?: Address[];
  subject?: string;
  receivedDateTime?: string;
  internetMessageHeaders?: Array<{ name: string; value: string }>;
};

const address = (a?: Address) => a?.emailAddress?.address?.trim().toLowerCase();

export function parseNotice(m: Message, binding: Binding) {
  const from = address(m.from);
  if (
    !from ||
    !senders.includes(from) ||
    address(m.sender) !== from ||
    m.toRecipients?.length !== 1 ||
    address(m.toRecipients[0]) !== binding.mailbox
  )
    return null;
  // Use only the first (receiving tenant) result, never a later forwarded header.
  const result = m.internetMessageHeaders?.find((h) => h.name.toLowerCase() === "authentication-results")?.value;
  if (
    !result ||
    !/\bdkim=pass\b[^;]*\bheader\.d=(?:[a-z0-9-]+\.)*linkedin\.com(?:[;\s]|$)/i.test(result) ||
    !/\bdmarc=pass\b[^;]*\bheader\.from=linkedin\.com(?:[;\s]|$)/i.test(result)
  )
    return null;
  const at = new Date(m.receivedDateTime ?? "");
  if (!m.internetMessageId || !(at >= binding.granted_at) || +at > Date.now() + 60_000) return null;
  const match =
    /^([^\r\n:]{1,100}) (accepted your invitation(?: to connect)?|sent you a message|sent you a new message)(?:[.!]|:.*)?$/iu.exec(
      m.subject?.trim() ?? "",
    );
  if (!match) return null;
  const kind = /^accepted/i.test(match[2]!) ? ("acceptance_notice" as const) : ("message_notice" as const);
  return { kind, name: match[1]!.trim(), at, id: m.internetMessageId };
}

// Triggered by validated Graph inbox changes and by the renewal worker for catch-up.
// The provider filters before returning metadata. No body, preview or unrelated sender.
export async function pollMailbox(db: Pool, b: Binding, graph: GraphClient) {
  const since = new Date(Math.max(+b.granted_at, Date.now() - 48 * 3600_000)).toISOString();
  const filter = `receivedDateTime ge ${since} and (${senders.map((s) => "from/emailAddress/address eq '" + s + "'").join(" or ")})`;
  let path =
    "/me/mailFolders/inbox/messages?$select=internetMessageId,receivedDateTime,from,sender,toRecipients,subject,internetMessageHeaders&$top=50&$filter=" +
    encodeURIComponent(filter);
  while (path) {
    const r = await graph.fetch(path);
    if (!r.ok) throw new Error("pgi_mail_read_failed");
    const page = (await r.json()) as { value: Message[]; "@odata.nextLink"?: string };
    for (const message of page.value) {
      const notice = parseNotice(message, b);
      if (!notice) continue;
      // A display name cannot establish the contact, a substantive reply or eligibility.
      await enqueue(db, {
        source: "linkedin_mail",
        account: b.account,
        id: createHash("sha256").update(notice.id).digest("hex"),
        revision: "1",
        kind: notice.kind,
        at: notice.at,
        review: true,
        evidence: { name: notice.name, confidence: "name_only" },
      });
    }
    const next = page["@odata.nextLink"];
    path = next?.startsWith("https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?")
      ? next.slice("https://graph.microsoft.com/v1.0".length)
      : "";
  }
}

const active = new Set<string>();
export async function syncNotices(db: Pool, userId?: string) {
  if (!enabled() || process.env.PGI_MAIL_ENABLED !== "true") return;
  const { rows } = await db.query<Binding>(
    `SELECT m.* FROM pgi_mail_consent m JOIN users u ON u.id=m.user_id
     WHERE ($1::uuid IS NULL OR m.user_id=$1) AND u.active IS TRUE AND lower(u.o365_user_email)=m.mailbox
       AND u.role IN ('Admin','Marketing','Staff','Ops')
       AND (u.role='Admin' OR u.silo='BI' OR 'BI'=ANY(u.silos))`,
    [userId ?? null],
  );
  for (const b of rows) {
    if (approvedMailbox(b.account) !== b.mailbox || active.has(b.user_id)) continue;
    active.add(b.user_id);
    try {
      const graph = await getGraphForUser(db, b.user_id);
      if (graph) await pollMailbox(db, b, graph);
    } catch {
      console.warn("[pgi] delegated notification sync failed");
    } finally {
      active.delete(b.user_id);
    }
  }
}
