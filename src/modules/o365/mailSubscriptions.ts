import { isNotification } from "../../pgi/mailPolicy.js";
// BF_SERVER_GRAPH_WEBHOOKS_v1 - Microsoft Graph change-notification subscriptions for
// staff mailboxes so new mail fires an instant in-app + push notification. The inbox
// list still polls; this adds real-time alerts on top. Best-effort throughout.
import crypto from "node:crypto";
import type { Pool } from "pg";
import { getGraphForUser, type GraphClient } from "./graphClient.js";
import { createNotification } from "../notifications/notifications.repo.js";
import { logSentMessage, type SentMessage } from "./sentItemsLog.js"; // BF_SERVER_SENT_ITEMS_v39
// BF_SERVER_SHARED_MAILBOX_NOTIFY_v81
import { isNonPersonUser } from "../notifications/notifications.repo.js";
import { notifyAllStaff } from "../../services/notifications/notifyAllStaff.js";
import { pool as defaultPool } from "../../db.js";
import { logWarnSwallowed } from "../../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678

const RESOURCE = "me/mailFolders('inbox')/messages";
// BF_SERVER_SENT_ITEMS_v39
const SENT_RESOURCE = "me/mailFolders('sentitems')/messages";
// Graph caps message subscriptions near ~70h; use 60h and renew early.
const LIFETIME_MS = 60 * 60 * 60 * 1000;
const RENEW_BEFORE_MS = 12 * 60 * 60 * 1000;

function notificationUrl(): string {
  const base = process.env.PUBLIC_BASE_URL || "https://server.boreal.financial";
  return `${base.replace(/\/$/, "")}/api/webhooks/graph`;
}

async function graphJson(graph: GraphClient, path: string, init?: RequestInit): Promise<any> {
  const r = await graph.fetch(path, init);
  if (!r.ok) throw new Error(`graph_${r.status}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

export async function ensureMailSubscription(pool: Pool, userId: string, resource: string = RESOURCE): Promise<void> {
  try {
    const existing = await pool.query<{ expiration_datetime: string }>(
      `SELECT expiration_datetime FROM graph_mail_subscriptions WHERE user_id = $1 AND resource = $2 ORDER BY expiration_datetime DESC LIMIT 1`,
      [userId, resource]
    );
    const row = existing.rows[0];
    if (row && new Date(row.expiration_datetime).getTime() - Date.now() > RENEW_BEFORE_MS) return;
    const graph = await getGraphForUser(pool, userId);
    if (!graph) return;
    const clientState = crypto.randomBytes(24).toString("hex");
    const expiration = new Date(Date.now() + LIFETIME_MS).toISOString();
    const created = await graphJson(graph, "/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: notificationUrl(),
        resource,
        expirationDateTime: expiration,
        clientState,
      }),
    });
    const subId: string | undefined = created?.id;
    if (!subId) return;
    await pool.query(
      `INSERT INTO graph_mail_subscriptions (id, user_id, subscription_id, resource, client_state, expiration_datetime, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, now(), now())
       ON CONFLICT (subscription_id) DO UPDATE SET expiration_datetime = EXCLUDED.expiration_datetime, updated_at = now()`,
      [userId, subId, resource, clientState, created?.expirationDateTime ?? expiration]
    );
  } catch {
    /* best-effort */
  }
}

export async function renewDueSubscriptions(pool: Pool): Promise<void> {
  const due = await pool.query<{ user_id: string; subscription_id: string }>(
    `SELECT user_id, subscription_id FROM graph_mail_subscriptions WHERE expiration_datetime - now() < interval '12 hours'`
  );
  for (const s of due.rows) {
    try {
      const graph = await getGraphForUser(pool, s.user_id);
      if (!graph) continue;
      const expiration = new Date(Date.now() + LIFETIME_MS).toISOString();
      const r = await graph.fetch(`/subscriptions/${encodeURIComponent(s.subscription_id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expirationDateTime: expiration }),
      });
      if (r.ok) {
        await pool.query(`UPDATE graph_mail_subscriptions SET expiration_datetime = $1, updated_at = now() WHERE subscription_id = $2`, [expiration, s.subscription_id]).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "modules/o365/mailSubscriptions.ts:84");});
      } else if (r.status === 404 || r.status === 410) {
        await pool.query(`DELETE FROM graph_mail_subscriptions WHERE subscription_id = $1`, [s.subscription_id]).catch((swallowedErr: unknown) => { logWarnSwallowed(swallowedErr, "modules/o365/mailSubscriptions.ts:86");});
      }
    } catch {
      /* best-effort */
    }
  }
}

interface GraphNotification {
  subscriptionId?: string;
  clientState?: string;
  resourceData?: { id?: string };
}

const SENT_SELECT = "id,subject,body,from,toRecipients,ccRecipients,internetMessageHeaders";

async function fetchSentMessage(graph: GraphClient, messageId: string): Promise<SentMessage | null> {
  const r = await graph.fetch(`/me/messages/${encodeURIComponent(messageId)}?$select=${SENT_SELECT}`);
  if (!r.ok) return null;
  const text = await r.text();
  return text ? (JSON.parse(text) as SentMessage) : null;
}

// BF_SERVER_v784_GRAPH_CLIENT_STATE - a notification is trusted only when its
// clientState is present and exactly equals the secret stored for that
// subscription. Missing on either side, or any difference, means drop it: the
// webhook is anonymous, and subscription ids are not secret.
export function clientStateMatches(received: unknown, stored: unknown): boolean {
  if (typeof received !== "string" || typeof stored !== "string") return false;
  if (!received || !stored) return false;
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(stored, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function handleGraphNotifications(pool: Pool, values: GraphNotification[]): Promise<void> {
  for (const n of values) {
    try {
      if (!n.subscriptionId) continue;
      const r = await pool.query<{ user_id: string; client_state: string; resource: string }>(
        `SELECT user_id, client_state, resource FROM graph_mail_subscriptions WHERE subscription_id = $1 LIMIT 1`,
        [n.subscriptionId]
      );
      const sub = r.rows[0];
      if (!sub) continue;
      if (!clientStateMatches(n.clientState, sub.client_state)) {
        console.warn("[graph-webhook] notification dropped: clientState mismatch", { subscriptionId: n.subscriptionId });
        continue;
      }
      if (sub.resource === SENT_RESOURCE) {
        const messageId = n.resourceData?.id;
        if (!messageId) continue;
        const graph = await getGraphForUser(pool, sub.user_id);
        if (!graph) continue;
        const message = await fetchSentMessage(graph, messageId);
        if (message) await logSentMessage(pool, sub.user_id, message);
        continue;
      }
      // BF_SERVER_EMAIL_CONTACTS_v1 - a contact who emails in fills blank fields from their signature. Background.
      if (sub.resource === RESOURCE && n.resourceData?.id && process.env.PGI_MAIL_ENABLED === "true") {
        void import("../../pgi/mail.js").then(m => m.syncNotices(pool,sub.user_id))
          .catch(() => console.warn("[pgi] mail sync unavailable"));
      }
      void enrichFromInboundMessage(pool, sub.user_id, sub.resource, n.resourceData?.id ?? null);
      // BF_SERVER_SHARED_MAILBOX_NOTIFY_v81
      // The shared mailboxes (submissions@, accounting@, info@) have their Graph
      // subscriptions registered under the seeded admin accounts, which are not
      // people. Every inbound email therefore raised a notification addressed to a
      // ghost - 18 of them in six hours on one day, all unread by construction.
      // v80 stops those rows being written; on its own that would leave shared
      // mailbox mail notifying nobody at all, which is worse than noisy.
      //
      // A mailbox nobody owns is by definition everybody's, so it fans out to all
      // staff. skipSms is on: shared inboxes receive far too much volume to justify
      // a text message per email, and the in-app notification plus browser push is
      // the right weight for "something landed in a shared inbox".
      if (isNonPersonUser(sub.user_id)) {
        const mailbox = mailboxLabel(sub.resource);
        await notifyAllStaff({
          pool: pool ?? defaultPool,
          silo: "BF",
          skipSms: true,
          notificationType: "email_received",
          title: "New shared inbox email",
          body: mailbox
            ? `New message in the ${mailbox} shared inbox.`
            : "New message in a shared inbox.",
          contextUrl: "/communications",
        }).catch(() => { /* best-effort: never break the webhook */ });
        continue;
      }

      await notifyNewEmail(pool, sub.user_id, n.resourceData?.id ?? null);
    } catch {
      /* best-effort */
    }
  }
}

// BF_SERVER_EMAIL_CONTACTS_v1 - read the new message's sender and body and fill the sender's blank contact fields from
// their email signature. A shared mailbox's subscription is "users/<mailbox>/mailFolders('inbox')/messages", so the
// message is read from that mailbox; a person's is read from /me.
export function messagePathFor(resource: string | null | undefined, messageId: string): string {
  const m = /^\/?(users\/[^/]+)\//i.exec(String(resource ?? ""));
  return `/${m ? m[1] : "me"}/messages/${encodeURIComponent(messageId)}?$select=from,body`;
}

export async function enrichFromInboundMessage(pool: Pool, userId: string, resource: string | null | undefined, messageId: string | null): Promise<void> {
  if (!messageId) return;
  try {
    const graph = await getGraphForUser(pool, userId);
    if (!graph) return;
    const r = await graph.fetch(messagePathFor(resource, messageId));
    if (!r.ok) return;
    const text = await r.text();
    const msg = text ? JSON.parse(text) : null;
    const address = String(msg?.from?.emailAddress?.address ?? "");
    if (!address || isNotification(address)) return;
    const { enrichFromSignature } = await import("../crm/emailContacts.js");
    const { neverLogMatcher } = await import("../../neverLog/neverLog.js");
    const never = await neverLogMatcher(pool as any);
    const name = msg?.from?.emailAddress?.name ?? null;
    const body = String(msg?.body?.content ?? "");
    await enrichFromSignature(pool, { address, name }, body, never);
    // BF_SERVER_BI_EMAIL_CONTACTS_v1 - BI contacts (in BI-Server) get the same blank-field fill.
    const { getEmailContactSettings } = await import("../crm/emailContacts.js");
    if (!never(address.toLowerCase()) && (await getEmailContactSettings(pool)).enrich_from_signatures) {
      const { postBi } = await import("../../engagement/notify.js");
      void postBi("/email/signature", { address, name, body: body.slice(0, 200_000) });
    }
  } catch (err) {
    console.warn("[email-contacts] signature enrichment skipped", { message: err instanceof Error ? err.message : String(err) });
  }
}

// BF_SERVER_v877_EMAIL_ALERT_COALESCE
// Every inbound email raised its own "New email" notification and browser push: 101
// pushes to one person in one Sunday evening, often two per email (Graph delivers a
// notification more than once when a subscription overlaps its renewal or a webhook
// reply is slow). Now:
// - the same message never notifies twice (remembered here for an hour, and in the
//   notification's metadata for a day);
// - while an unread "New email" notification from the last 15 minutes exists, a new
//   email updates that one ("3 new emails") instead of raising another push.
// Notifications for one person are handled one at a time so two copies arriving
// together cannot both get through.
export const EMAIL_COALESCE_MINUTES = 15;
const SEEN_TTL_MS = 60 * 60 * 1000;
const seenMessages = new Map<string, number>();
const userChains = new Map<string, Promise<void>>();

function alreadySeen(key: string): boolean {
  const now = Date.now();
  if (seenMessages.size > 5000) {
    for (const [k, t] of seenMessages) if (now - t > SEEN_TTL_MS) seenMessages.delete(k);
  }
  const t = seenMessages.get(key);
  if (t !== undefined && now - t < SEEN_TTL_MS) return true;
  seenMessages.set(key, now);
  return false;
}

export function __resetEmailAlertStateForTests(): void {
  seenMessages.clear();
  userChains.clear();
}

export function notifyNewEmail(pool: Pool, userId: string, messageId: string | null): Promise<void> {
  if (messageId && alreadySeen(`${userId}:${messageId}`)) return Promise.resolve();
  const prev = userChains.get(userId) ?? Promise.resolve();
  const next = prev.then(() => notifyNewEmailNow(pool, userId, messageId)).catch((err: unknown) => {
    logWarnSwallowed(err, "modules/o365/mailSubscriptions.ts:notifyNewEmail");
  });
  userChains.set(userId, next);
  void next.then(() => { if (userChains.get(userId) === next) userChains.delete(userId); });
  return next;
}

async function notifyNewEmailNow(pool: Pool, userId: string, messageId: string | null): Promise<void> {
  if (messageId) {
    const dup = await pool.query(
      `SELECT 1 FROM notifications
        WHERE user_id = $1 AND type = 'email_received'
          AND created_at > now() - interval '1 day'
          AND coalesce(metadata->'messageIds', '[]'::jsonb) ? $2
        LIMIT 1`,
      [userId, messageId]
    );
    if (dup.rows?.length) return;
  }
  const merged = await pool.query<{ id: string; count: number }>(
    `UPDATE notifications n
        SET metadata = jsonb_build_object(
              'source', 'graph_subscription',
              'count', coalesce((n.metadata->>'count')::int, 1) + 1,
              'messageIds', coalesce(n.metadata->'messageIds', '[]'::jsonb)
                || CASE WHEN $2::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array($2::text) END),
            title = (coalesce((n.metadata->>'count')::int, 1) + 1) || ' new emails',
            body = 'You have ' || (coalesce((n.metadata->>'count')::int, 1) + 1) || ' new messages in your inbox.'
      WHERE n.id = (
        SELECT id FROM notifications
         WHERE user_id = $1 AND type = 'email_received'
           AND read_at IS NULL AND is_read = false
           AND created_at > now() - make_interval(mins => $3::int)
         ORDER BY created_at DESC LIMIT 1)
      RETURNING n.id, (n.metadata->>'count')::int AS count`,
    [userId, messageId, EMAIL_COALESCE_MINUTES]
  );
  if (merged.rows?.length) return; // folded into the unread alert - no second push
  await createNotification({
    notificationId: crypto.randomUUID(),
    userId,
    applicationId: null,
    type: "email_received",
    title: "New email",
    body: "You have a new message in your inbox.",
    metadata: { source: "graph_subscription", count: 1, messageIds: messageId ? [messageId] : [] },
  });
}

export async function ensureSubscriptionsForConnectedUsers(pool: Pool): Promise<void> {
  const users = await pool.query<{ id: string }>(`SELECT id FROM users WHERE o365_refresh_token IS NOT NULL`);
  for (const u of users.rows) {
    await ensureMailSubscription(pool, u.id);
    await ensureMailSubscription(pool, u.id, SENT_RESOURCE); // BF_SERVER_SENT_ITEMS_v39
  }
}

// BF_SERVER_SHARED_MAILBOX_NOTIFY_v81
// Graph resources are usually "me/mailFolders('inbox')/messages", which names no
// mailbox. Delegated/shared registrations can carry "users/<upn>/..." instead.
// Return the local part when there is one, else null - a generic message is fine,
// a wrong mailbox name is not.
function mailboxLabel(resource: string | null | undefined): string | null {
  const r = String(resource ?? "");
  const m = r.match(/users\/([^/]+)/i);
  if (!m) return null;
  const upn = decodeURIComponent(m[1] ?? "");
  if (!upn.includes("@")) return null;
  return upn.split("@")[0] ?? null;
}
