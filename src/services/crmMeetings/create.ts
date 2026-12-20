// BF_SERVER_DIALER_MEETINGS_v1 (Todd 2026-12-07) - one place that makes a CRM meeting, used by the contact and company
// screens (routes/crm/meetings.ts) and by the dialler after a call (POST /api/telephony/calls/:id/meeting).
// A booked meeting goes into the staff member's Outlook (and Teams when online); a logged meeting already happened, so
// it is only recorded (logOnly: no calendar, no Teams).
import { pool } from "../../db.js";
import { getGraphForUser } from "../../modules/o365/graphClient.js";
import { bumpBiOutreachToDemoBooked } from "../biOutreach.js"; // BF_SERVER_BLOCK_v744
import { enableAutoRecording } from "../teams/autoRecord.js"; // BF_SERVER_TEAMS_AUTO_RECORD_v1

export type CreateCrmMeetingInput = {
  userId: string;
  silo: string;
  contactId: string | null;
  companyId: string | null;
  title: string;
  body: any;
  /** The meeting already happened: record it, no Outlook event. */
  logOnly?: boolean;
  /** The call it came from (call_logs.id), when made from the dialler. */
  callLogId?: string | null;
  /** BF_SERVER_MEETING_INVITE_REQUIRED_v1 - fail (nothing saved) when the Outlook invite cannot be sent. */
  requireInvite?: boolean;
};

/** BF_SERVER_MEETING_INVITE_REQUIRED_v1 (Todd 2026-12-20) - the meeting popup said "booked" while no invite went out
 *  because the Microsoft connection had lapsed. Now the booking stops with this error instead. */
export class MeetingInviteError extends Error {
  constructor(message = "Your Microsoft connection has lapsed, so no invite was sent. Reconnect Microsoft in Settings > Profile and book it again.") {
    super(message);
    this.name = "MeetingInviteError";
  }
}

export async function createCrmMeeting(input: CreateCrmMeetingInput): Promise<any> {
  const { userId, silo, contactId, companyId, title, logOnly } = input;
  const b = input.body ?? {};
  let graphId: string | null = null;
  // BF_SERVER_BLOCK_v336_TEAMS_MEETING_v1 — create a real Teams online meeting + capture link
  let joinUrl: string | null = null;
  let organizerUpn: string | null = null; // BF_SERVER_TEAMS_MEETING_LINK_v1
  const wantsOnline = b.online === true || b.meeting_type === "teams";
  const graph = logOnly ? null : await getGraphForUser(pool, userId);
  // BF_SERVER_TEAMS_MEETING_GRAPH_DIAG_v1 - a null graph client means the user
  // has no usable o365 delegated token. Previously this silently produced a
  // local-only meeting with no Teams link and no teams_meetings row.
  if (!graph && wantsOnline) {
    console.error("teams_meeting_no_graph_client", { user_id: userId });
  }
  if (graph) {
    try {
      const create = await graph.fetch("/me/events", {
        method: "POST",
        body: JSON.stringify({
          subject: title,
          body: { contentType: "HTML", content: b.attendee_description ?? "" },
          start: { dateTime: new Date(b.start_at).toISOString(), timeZone: "UTC" },
          end: { dateTime: new Date(b.end_at).toISOString(), timeZone: "UTC" },
          location: b.location ? { displayName: b.location } : undefined,
          attendees: (b.attendees ?? []).map((a: any) => ({
            emailAddress: { address: a.address, name: a.name ?? a.address },
            type: a.optional ? "optional" : "required",
          })),
          reminderMinutesBeforeStart: b.reminder_minutes ?? 60,
          ...(wantsOnline ? { isOnlineMeeting: true, onlineMeetingProvider: "teamsForBusiness" } : {}),
        }),
      });
      if (create.ok) {
        const j: any = await create.json();
        graphId = j.id ?? null;
        joinUrl = j.onlineMeeting?.joinUrl ?? null;
        // BF_SERVER_TEAMS_MEETING_GRAPH_DIAG_v1 - the event can be created while
        // Teams declines to attach an online meeting (licensing / policy). The
        // event id alone is useless without a joinWebUrl to resolve later.
        if (wantsOnline && !joinUrl) {
          console.error("teams_meeting_no_join_url", { graph_event_id: graphId });
        }
      } else {
        // BF_SERVER_TEAMS_MEETING_GRAPH_DIAG_v1 - there was no else branch here.
        // A 4xx from Graph left graphId null and the request carried on as if
        // nothing had happened, so nothing was registered in teams_meetings and
        // no trace was left in the logs.
        const detail = await create.text().catch(() => "");
        console.error("teams_meeting_event_create_failed", {
          status: create.status,
          detail: detail.slice(0, 600),
        });
      }
    } catch (e: any) {
      // BF_SERVER_TEAMS_MEETING_GRAPH_DIAG_v1 - was a bare `catch {}`.
      console.error("teams_meeting_event_create_threw", { message: e?.message });
      graphId = null;
    }
    // BF_SERVER_TEAMS_MEETING_LINK_v1 - the Graph transcript + recording
    // endpoints are addressed as /users/{organizerId}/onlineMeetings/... , so
    // knowing the event id alone is not enough: we must also know WHO organised
    // it. crm_meetings stores neither pairing, so capture the organiser's UPN
    // here while we still hold their delegated Graph client.
    if (wantsOnline && graphId) {
      try {
        const meRes = await graph.fetch("/me?$select=userPrincipalName");
        if (meRes.ok) {
          const meJson: any = await meRes.json();
          organizerUpn = meJson?.userPrincipalName ?? null;
        }
      } catch {
        organizerUpn = null;
      }
    }
  }

  // BF_SERVER_MEETING_INVITE_REQUIRED_v1 - no Outlook event means nobody was invited: say so, save nothing.
  if (!logOnly && input.requireInvite && !graphId) {
    throw new MeetingInviteError(graph ? "Outlook would not create the meeting, so no invite was sent. Try again, or reconnect Microsoft in Settings > Profile." : undefined);
  }

  const { rows } = await pool.query(
    `INSERT INTO crm_meetings
      (title,attendee_description,internal_note,start_at,end_at,location,
       attendees_json,reminder_minutes,owner_id,contact_id,company_id,graph_id,silo,logged,call_log_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15::uuid)
     RETURNING *`,
    [
      title,
      b.attendee_description ?? null,
      b.internal_note ?? null,
      b.start_at,
      b.end_at,
      joinUrl ?? b.location ?? null, // BF_SERVER_BLOCK_v336_TEAMS_MEETING_v1
      JSON.stringify(b.attendees ?? []),
      b.reminder_minutes ?? 60,
      userId,
      contactId,
      companyId,
      graphId,
      silo,
      logOnly === true,
      input.callLogId ?? null,
    ],
  );
  // BF_SERVER_TEAMS_MEETING_LINK_v1 - register the online meeting so the
  // transcript/recording poller can find it after it ends and attach the
  // artifacts (recording link, transcript, Maya summary) to this contact's CRM
  // timeline. Best-effort: a failure here must never break scheduling.
  if (wantsOnline && graphId) {
    try {
      await pool.query(
        `INSERT INTO teams_meetings
           (silo, contact_id, company_id, crm_meeting_id, organizer_user_id, organizer_upn,
            subject, graph_event_id, join_url, scheduled_at, scheduled_end_at, status)
         VALUES ($1, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, $8, $9, $10, $11, 'scheduled')
         ON CONFLICT (graph_event_id) DO UPDATE
           SET subject = EXCLUDED.subject,
               join_url = EXCLUDED.join_url,
               scheduled_at = EXCLUDED.scheduled_at,
               scheduled_end_at = EXCLUDED.scheduled_end_at,
               organizer_upn = COALESCE(EXCLUDED.organizer_upn, teams_meetings.organizer_upn),
               updated_at = now()`,
        [
          silo,
          contactId,
          companyId,
          rows[0]?.id ?? null,
          userId,
          organizerUpn,
          title,
          graphId,
          joinUrl,
          b.start_at,
          b.end_at,
        ],
      );
    } catch (e: any) {
      // BF_SERVER_TEAMS_MEETINGS_UPSERT_FIX_v1 - this used to be a bare
      // `catch {}`. The upsert was failing on every call (partial-index
      // inference) and the silent catch meant teams_meetings stayed empty with
      // no trace in the logs. Scheduling still must not break, but the failure
      // has to be VISIBLE.
      console.error("teams_meeting_register_failed", {
        message: e?.message,
        graph_event_id: graphId,
      });
    }
  }

  // BF_SERVER_TEAMS_AUTO_RECORD_v1 - turn on "record and transcribe automatically" on
  // the meeting itself, so a transcript exists without anyone remembering to press
  // Record. Fire-and-forget: Teams needs a moment to provision the onlineMeeting, and
  // scheduling must not wait on it or fail because of it.
  if (wantsOnline && graphId && organizerUpn && joinUrl) {
    void enableAutoRecording(pool, graphId, organizerUpn, joinUrl);
  }

  if (contactId && !logOnly) void bumpBiOutreachToDemoBooked(String(contactId)); // BF_SERVER_BLOCK_v744
  // BF_SERVER_ENGAGEMENT_v1 - a meeting booked with someone from the outreach moves them to Booked (here and in PGI).
  if (contactId && !logOnly) {
    void (async () => {
      const c = await pool.query(`SELECT email FROM contacts WHERE id = $1`, [contactId]).catch((err) => { console.warn("[engagement] meeting contact read failed", { message: (err as Error)?.message }); return { rows: [] as any[] }; });
      if (c.rows[0]?.email) {
        const { noteBooking } = await import("../../engagement/notify.js");
        await noteBooking(pool, String(c.rows[0].email), b.start_at ? String(b.start_at) : null, "meeting");
      }
    })().catch((err) => console.warn("[engagement] meeting booking note failed", { message: (err as Error)?.message }));
  }
  return rows[0];
}
