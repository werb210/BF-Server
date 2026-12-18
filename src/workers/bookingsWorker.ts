import { consumePgiBooking, type CalendarBooking } from "../pgi/bookings.js";
// BF_SERVER_BOOKINGS_TO_CRM_v1
// Microsoft Bookings appointments landed in the Outlook calendar, the portal rendered
// them, and NOTHING else happened. A prospect who booked a call and handed over their
// name, email, phone, address and what they wanted ("WORKING CAPITAL LOANS") never became
// a CRM record - the lead evaporated. Nothing in the calendar path touched the CRM.
//
// This polls the staff calendar for Bookings appointments, parses the Customer Info block
// out of the event body, creates or links a contact, and puts a task in the queue.
// Idempotent on the Graph event id, so re-polling can never duplicate a lead.
import type { Pool } from "pg";
import { graphAppFetch, isAppGraphConfigured } from "../services/teams/graphAppClient.js";
import { parseBooking, isBookingBody, toE164 } from "../services/bookings/parseBooking.js";
import { logWarnSwallowed } from "../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678
import { claimedTick } from "./claim.js"; // BF_SERVER_v789_WORKER_CLAIM

const POLL_MS = 10 * 60 * 1000;
const LOOKBACK_DAYS = 30;
const LOOKAHEAD_DAYS = 60;

type GraphEvent = CalendarBooking & {
  id: string;
  subject?: string;
  start?: { dateTime?: string };
  end?: { dateTime?: string };
  body?: { content?: string };
  organizer?: { emailAddress?: { address?: string } };
};

async function staffUpns(pool: Pool): Promise<string[]> {
  // BF_SERVER_BOOKINGS_UPN_v2 - users.email is a LOGIN identifier, not a mailbox, and
  // filtering it by domain is not enough. Andrew logs in as andrew@boreal.financial - which
  // passes a domain filter but DOES NOT EXIST in the tenant (404 on every tick) - while his
  // real mailbox, andrew.p@boreal.financial, was never polled at all, so every booking he
  // took was missed. users.o365_user_email is the actual mailbox, and it is NULL for anyone
  // who has not connected O365 (Caden, the client-submission system user), which is exactly
  // the set that must never be polled.
  const { rows } = await pool.query<{ upn: string }>(
    `SELECT DISTINCT lower(o365_user_email) AS upn
       FROM users
      WHERE o365_user_email IS NOT NULL AND o365_user_email <> ''
        AND coalesce(active, true) = true
        AND role IN ('Admin','Staff','Ops','Marketing')`,
  );
  return rows.map((r) => r.upn).filter(Boolean);
}

async function fetchBookings(upn: string): Promise<GraphEvent[]> {
  const from = new Date(Date.now() - LOOKBACK_DAYS * 86400000).toISOString();
  const to = new Date(Date.now() + LOOKAHEAD_DAYS * 86400000).toISOString();
  const path =
    `/users/${encodeURIComponent(upn)}/calendarView` +
    `?startDateTime=${from}&endDateTime=${to}` +
    `&$select=id,iCalUId,isCancelled,lastModifiedDateTime,subject,start,end,body,organizer&$top=200`;

  const events: GraphEvent[] = [];
  let next = path;
  while (next) {
    const resp = await graphAppFetch(next);
    if (!resp.ok) { console.warn("[bookings] calendarView failed", { status:resp.status }); break; }
    const json = await resp.json() as { value?:GraphEvent[]; "@odata.nextLink"?:string };
    events.push(...(json.value ?? []).filter(e => e.isCancelled || isBookingBody(e.body?.content)));
    const link = json["@odata.nextLink"];
    const root = "https://graph.microsoft.com/v1.0";
    next = link?.startsWith(root+"/users/") ? link.slice(root.length) : "";
  }
  return events;
}

async function ingest(pool: Pool, upn: string, ev: GraphEvent): Promise<void> {
  const parsed = parseBooking(ev.body?.content);
  if (!parsed) return;

  const phone = toE164(parsed.customerPhone);
  const email = parsed.customerEmail.trim().toLowerCase();

  const claim = await pool.query<{ id: string }>(
    `INSERT INTO booking_events
       (graph_event_id, silo, organizer_upn, subject, service_name,
        customer_name, customer_email, customer_phone, customer_address, customer_notes,
        scheduled_at, scheduled_end_at, status)
     VALUES ($1, 'BF', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending')
     ON CONFLICT (graph_event_id) DO NOTHING
     RETURNING id`,
    [
      ev.id, upn, ev.subject ?? null, parsed.serviceName || null,
      parsed.customerName || null, email || null, phone || null,
      parsed.customerAddress || null, parsed.customerNotes || null,
      ev.start?.dateTime ?? null, ev.end?.dateTime ?? null,
    ],
  );
  if (claim.rowCount === 0) return;
  // BF_SERVER_ENGAGEMENT_v1 - a booking by someone from the PGI or Keystone outreach moves them to Booked.
  if (email) void import("../engagement/notify.js").then((m) => m.noteBooking(pool, email, ev.start?.dateTime ?? null, "microsoft_bookings", "BF"))
    .catch((err) => console.warn("[engagement] booking note failed", { message: (err as Error)?.message }));

  const bookingId = claim.rows[0]!.id;

  try {
    const found = await pool.query<{ id: string }>(
      `SELECT id FROM contacts
        WHERE silo = 'BF'
          AND (
            ($1 <> '' AND lower(email) = $1)
            OR ($2 <> '' AND right(regexp_replace(coalesce(phone,''), '[^0-9]', '', 'g'), 10)
                           = right(regexp_replace($2, '[^0-9]', '', 'g'), 10))
          )
        ORDER BY created_at ASC
        LIMIT 1`,
      [email, phone],
    );

    let contactId = found.rows[0]?.id ?? null;

    if (!contactId) {
      const parts = parsed.customerName.trim().split(/\s+/);
      const firstName = parts[0] ?? "";
      const lastName = parts.slice(1).join(" ");
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO contacts
           (id, name, first_name, last_name, email, phone, address_street, status, silo, tags, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, NULLIF($4,''), NULLIF($5,''), NULLIF($6,''),
                 'lead', 'BF', ARRAY['booking']::text[], now(), now())
         RETURNING id`,
        [parsed.customerName || email || phone, firstName, lastName, email, phone, parsed.customerAddress],
      );
      contactId = ins.rows[0]!.id;
    } else {
      await pool.query(
        `UPDATE contacts
            SET tags = coalesce(tags,'{}') || ARRAY['booking']::text[], updated_at = now()
          WHERE id = $1 AND NOT ('booking' = ANY(coalesce(tags,'{}')))`,
        [contactId],
      );
    }

    // BF_SERVER_BOOKINGS_UPN_v2 - resolve the owner by the SAME column we polled with, or
    // Andrew's bookings would create contacts and tasks assigned to nobody.
    const owner = await pool.query<{ id: string }>(
      `SELECT id FROM users
        WHERE lower(o365_user_email) = lower($1) OR lower(email) = lower($1)
        LIMIT 1`, [upn],
    );
    const ownerId = owner.rows[0]?.id ?? null;

    let taskId: string | null = null;
    if (ownerId) {
      const t = await pool.query<{ id: string }>(
        `INSERT INTO tasks
           (silo, title, body, type, priority, due_at, assignee_user_id,
            contact_id, created_by, source, source_ref_id)
         VALUES ('BF', $1, $2, 'CALL', 'HIGH', $3, $4::uuid, $5::uuid, $4::uuid, 'WORKFLOW', $6::uuid)
         RETURNING id`,
        [
          `Booked call: ${parsed.customerName || "prospect"}`,
          [parsed.serviceName, parsed.customerNotes].filter(Boolean).join(" - ") || null,
          ev.start?.dateTime ?? null,
          ownerId,
          contactId,
          bookingId,
        ],
      );
      taskId = t.rows[0]?.id ?? null;
    }

    await pool.query(
      `UPDATE booking_events
          SET contact_id = $2::uuid, task_id = $3::uuid, status = 'ingested', updated_at = now()
        WHERE id = $1`,
      [bookingId, contactId, taskId],
    );
    console.log("[bookings] ingested", {
      graph_event_id: ev.id, contact_id: contactId, task_id: taskId, name: parsed.customerName,
    });
  } catch (err) {
    const message = (err as { message?: string })?.message ?? String(err);
    await pool.query(
      `UPDATE booking_events SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`,
      [bookingId, message.slice(0, 500)],
    ).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "workers/bookingsWorker.ts:166", undefined));
    console.error("[bookings] ingest failed", { graph_event_id: ev.id, message });
  }
}

export function startBookingsWorker(pool: Pool): { stop: () => void } {
  let running = false;

  const tickUnclaimed = async (): Promise<void> => {
    if (running) return;
    if (!isAppGraphConfigured()) return;
    running = true;
    try {
      const upns = await staffUpns(pool);
      for (const upn of upns) {
        const events = await fetchBookings(upn);
        for (const ev of events) {
          try {
            if (await consumePgiBooking(pool,upn,ev) || ev.isCancelled) continue;
            await ingest(pool, upn, ev);
          } catch { console.warn("[bookings] event processing failed"); }
        }
      }
    } catch (err) {
      console.error("[bookings] tick failed:", (err as { message?: string })?.message ?? err);
    } finally {
      running = false;
    }
  };
  const tick = claimedTick("bookings", tickUnclaimed); // BF_SERVER_v789_WORKER_CLAIM - one instance per tick

  void tick();
  const handle = setInterval(() => void tick(), POLL_MS);
  return { stop: () => clearInterval(handle) };
}
