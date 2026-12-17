import { createHash } from "node:crypto";
import type { Q } from "../services/linkedin/adsAuth.js";
import { parseBooking } from "../services/bookings/parseBooking.js";
import { enabled, enqueue } from "./events.js";

export type CalendarBooking = {
  id: string;
  iCalUId?: string;
  isCancelled?: boolean;
  lastModifiedDateTime?: string;
  body?: { content?: string };
  start?: { dateTime?: string };
  end?: { dateTime?: string };
  organizer?: { emailAddress?: { address?: string } };
};

const lower = (v?: string) => v?.trim().toLowerCase() ?? "";
function utc(value?: string): string | null {
  if (!value) return null;
  const t = Date.parse(/(Z|[+-]\d\d:\d\d)$/i.test(value) ? value : value + "Z");
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// A dedicated Bookings business mailbox is reserved even while processing is paused.
// Only the provider's explicit cancellation flag counts as a cancellation.
export async function consumePgiBooking(db: Q, upn: string, ev: CalendarBooking): Promise<boolean> {
  const account = lower(process.env.PGI_BOOKINGS_ORGANIZER);
  const service = lower(process.env.PGI_BOOKINGS_SERVICE);
  const parsed = parseBooking(ev.body?.content);
  const matchesService = !!service && lower(parsed?.serviceName) === service;
  if (!account || lower(ev.organizer?.emailAddress?.address) !== account) return matchesService;
  const staff = (process.env.PGI_BOOKINGS_STAFF ?? "").split(",").map(lower);
  if (!enabled() || !staff.includes(lower(upn)) || !ev.iCalUId || !ev.lastModifiedDateTime || !service) return true;
  const prior = (
    await db.query(
      `SELECT kind,occurred_at,evidence FROM pgi_events
     WHERE source='microsoft_bookings' AND account=$1 AND external_id=$2
     ORDER BY occurred_at DESC,received_at DESC LIMIT 1`,
      [account, ev.iCalUId],
    )
  ).rows[0];
  if (!matchesService && !(ev.isCancelled && prior)) return true;
  const at = new Date(ev.lastModifiedDateTime);
  if (prior && (+new Date(prior.occurred_at) >= +at || prior.kind === "cancelled")) return true;
  const email = lower(parsed?.customerEmail) || prior?.evidence.email || null;
  const start = utc(ev.start?.dateTime) ?? prior?.evidence.start ?? null;
  const end = utc(ev.end?.dateTime) ?? prior?.evidence.end ?? null;
  const evidence = { email, start, end };
  if (
    prior &&
    !ev.isCancelled &&
    prior.evidence.start === start &&
    prior.evidence.end === end &&
    prior.evidence.email === email
  )
    return true;
  const kind = ev.isCancelled ? "cancelled" : prior ? "updated" : "created";
  const revision = createHash("sha256")
    .update(JSON.stringify([ev.lastModifiedDateTime, kind === "cancelled", evidence]))
    .digest("hex");
  const review =
    !start || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !!(prior && prior.evidence.email !== email);
  await enqueue(db, { source: "microsoft_bookings", account, id: ev.iCalUId, revision, at, kind, review, evidence });
  return true;
}
