// BF_SERVER_BLOCK_47_v1 -- timeline union uses only real columns on
// communications_messages. Pre-fix: deployed Block 32 union
// referenced a non-existent sender column on this table.
// communications_messages columns that exist: direction, status,
// body, staff_name, phone_number, from_number, to_number,
// twilio_sid, cta_label, cta_action, created_at.
import express from "express";
import { pool } from "../../db.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { respondOk } from "../../utils/respondOk.js";
import { resolveSiloFromRequest } from "../../middleware/silo.js"; // BF_SERVER_BLOCK_v735

const router = express.Router({ mergeParams: true });

// BF_SERVER_BLOCK_v534 - shared by the Timeline tab and the CRM AI brief.
export async function loadCrmTimeline(isContact: boolean, id: string, silo: string): Promise<any[]> {
  const col = isContact ? "contact_id" : "company_id";
  // Notes / tasks / calls / emails / meetings come from CRM tables;
  // SMS and inbound/outbound messages come from communications_messages
  // (filtered by contact_id when isContact, ignored for companies
  // since that table has no company_id column).
  const sql = isContact
    ? `
        SELECT 'note' AS kind, id::text, created_at AS ts,
               NULL::text AS title, body AS body, NULL::text AS extra
          FROM crm_notes WHERE ${col} = $1 AND silo = $2
        UNION ALL
        -- BF_SERVER_RETIRE_CRM_TASKS_v1 - crm_tasks retired; timeline reads unified tasks only.
        -- BF_SERVER_TIMELINE_UNIFIED_TASKS_v1 - the HubSpot-style TaskPopup now
        -- writes to the unified tasks table (via /api/tasks), not crm_tasks.
        -- Without this branch a task created from a contact (BF or BI) never
        -- appeared on that contact's timeline. Same kind/shape so no UI change;
        -- body maps from tasks.body, status from tasks.status. Excludes
        -- soft-deleted rows.
        SELECT 'task' AS kind, id::text, created_at AS ts,
               title, body AS body, status AS extra
          FROM tasks WHERE ${col} = $1 AND silo = $2 AND deleted_at IS NULL
        UNION ALL
        SELECT 'call_logged' AS kind, id::text, created_at AS ts, -- BF_SERVER_TIMELINE_EVERY_CHANNEL_v358
               direction AS title, notes AS body, twilio_call_sid AS extra
          FROM crm_call_log WHERE ${col} = $1 AND silo = $2
        UNION ALL
        SELECT 'email' AS kind, id::text, created_at AS ts,
               subject AS title, NULL::text AS body, from_address AS extra
          FROM crm_email_log WHERE ${col} = $1 AND silo = $2
        UNION ALL
        -- BF_SERVER_BLOCK_v706_READ_RECEIPTS — read receipts as a separate
        -- "Opened:" entry (reuses the 'email' kind, so no UI change).
        SELECT 'email' AS kind, ('opened-' || e.id::text) AS id, e.opened_at AS ts,
               -- BF_SERVER_OPEN_TRUTH_v52 - people and machines counted apart.
               ('Opened: ' || e.subject ||
                 CASE
                   WHEN oc.unverified > 0 AND oc.human = 0 AND oc.machine = 0
                     THEN ' (' || oc.unverified || ' opens, unverified)'
                   WHEN oc.machine > 0
                     THEN ' (' || oc.human || ' opens, ' || oc.machine || ' machine)'
                   WHEN oc.human > 1 THEN ' (' || oc.human || ' opens)'
                   ELSE ''
                 END) AS title,
               NULL::text AS body, e.from_address AS extra
          FROM crm_email_log e
          LEFT JOIN LATERAL (
            SELECT
              count(*) FILTER (WHERE ev.source IN ('human_likely', 'unknown'))::int AS human,
              count(*) FILTER (WHERE ev.source IN ('proxy_gmail', 'proxy_apple', 'scanner', 'bot'))::int AS machine,
              count(*) FILTER (WHERE ev.source = 'unverified')::int AS unverified
              FROM email_open_events ev WHERE ev.email_log_id = e.id
          ) oc ON true
         WHERE e.${col} = $1 AND e.silo = $2 AND e.opened_at IS NOT NULL
        UNION ALL
        -- BF_SERVER_MEETING_TS_STARTAT_v1 - order by the meeting's actual time (start_at),
        -- not when the booking row was created, so a meeting booked yesterday for today
        -- shows at today's meeting time instead of yesterday's booking time.
        SELECT 'meeting' AS kind, m.id::text, m.start_at AS ts,
               m.title, m.attendee_description AS body, m.location AS extra
          FROM crm_meetings m WHERE m.${col} = $1 AND m.silo = $2
           -- BF_SERVER_TIMELINE_ONE_MEETING_CARD_v1 (Todd 2026-11-30) - one card per meeting: once the Teams copy has a
           -- summary, transcript or recording it replaces the booking.
           AND NOT EXISTS (SELECT 1 FROM teams_meetings t WHERE (t.crm_meeting_id = m.id OR (t.join_url IS NOT NULL AND t.join_url = m.location))
                            AND (t.maya_summary IS NOT NULL OR t.transcript_text IS NOT NULL OR t.recording_url IS NOT NULL))
        UNION ALL
        -- BF_SERVER_BLOCK_v733 — dialer calls live in call_events (contact
        -- resolved by phone at call time). Surface them as 'call' so calls
        -- placed anywhere (dialer or CRM) appear on the timeline.
        SELECT 'call' AS kind, id::text, occurred_at AS ts,
               direction AS title,
               ('Call ' || coalesce(event_type, '')) AS body,
               coalesce(to_number, from_number) AS extra
          FROM call_events
         WHERE contact_id = $1 AND (silo = $2 OR silo IS NULL)
           AND event_type IN ('call.ended','call.missed','call.failed','call.declined')
        UNION ALL
        -- BF_SERVER_BLOCK_v762_RECORDING_TIMELINE — recorded calls + Voice
        -- Intelligence transcripts (both keyed by conference) surfaced on the
        -- contact timeline. body carries the transcript (or VI summary) and may
        -- be null until transcription finishes; extra carries the recording URL.
        SELECT 'recording' AS kind, cr.id::text, cr.created_at AS ts,
               'Call recording' AS title,
               COALESCE(ct.full_text, ct.voice_intelligence_summary) AS body,
               cr.url AS extra
          FROM call_recordings cr
          JOIN conferences cf ON cf.id = cr.conference_id
          LEFT JOIN call_transcripts ct ON ct.conference_id = cr.conference_id
         -- BF_SERVER_v786_ROOM_RECORDINGS - a conference room recording belongs to every participant
         -- and attendee contact (call_recording_contacts), not only the conference's own contact.
         WHERE (cf.contact_id = $1::text
                OR EXISTS (SELECT 1 FROM call_recording_contacts rc WHERE rc.recording_id = cr.id AND rc.contact_id::text = $1::text))
           AND cf.silo = $2 AND cr.url IS NOT NULL
        UNION ALL
        -- BF_SERVER_VOICEMAIL_TIMELINE_v1 — saved voicemails on the contact
        -- timeline. kind 'call' so the existing UI renders it; title "Voicemail".
        -- BF_SERVER_TIMELINE_KINDS_v1 - was kind 'call'. The portal's UnifiedTimeline
        -- only maps note/task/meeting from this endpoint and pulls calls from a
        -- separate /calls endpoint (conferences), so every voicemail emitted as
        -- 'call' was silently DISCARDED client-side and never reached a contact
        -- record. Give voicemails their own kind so the client can render them
        -- without duplicating dialer calls.
        SELECT 'voicemail' AS kind, id::text, created_at AS ts,
               'Voicemail' AS title,
               NULL::text AS body,
               from_number AS extra
          FROM voicemails WHERE contact_id = $1 AND (silo = $2 OR silo IS NULL)
        UNION ALL
        -- BF_SERVER_BLOCK_47_v1 -- SMS / chat messages from
        -- communications_messages. Title = "SMS in" / "SMS out".
        -- staff_name surfaces who sent outbound (NULL on inbound).
        -- BF_SERVER_TIMELINE_EVERY_CHANNEL_v358 - label by channel/type, not all "SMS".
        SELECT (CASE WHEN COALESCE(type, 'sms') IN ('sms', 'mms') THEN 'sms' ELSE 'message' END) AS kind,
               id::text, created_at AS ts,
               CASE WHEN channel = 'messenger' THEN 'Talk to a human'
                    WHEN type = 'email' THEN (CASE WHEN direction = 'inbound' THEN 'Email reply in' ELSE 'Email out' END)
                    WHEN COALESCE(type, 'sms') IN ('sms', 'mms') THEN (CASE WHEN direction = 'inbound' THEN 'SMS in' ELSE 'SMS out' END)
                    ELSE (CASE WHEN direction = 'inbound' THEN 'Message in' ELSE 'Message out' END) END AS title,
               body AS body,
               COALESCE(staff_name, from_number, phone_number) AS extra
          FROM communications_messages m
         -- BF_SERVER_TIMELINE_ORPHANS_v383 - also messages with no contact whose
         -- number matches this contact's phone or secondary phone (last 10 digits),
         -- the same recovery calls got in v770.
         WHERE (m.contact_id = $1 OR (m.contact_id IS NULL AND EXISTS (
                 SELECT 1 FROM contacts c
                   CROSS JOIN LATERAL (VALUES (c.phone), (c.secondary_phone)) AS cp(v)
                  WHERE c.id::text = $1::text
                    AND length(regexp_replace(coalesce(cp.v, ''), '[^0-9]', '', 'g')) >= 10
                    AND right(regexp_replace(cp.v, '[^0-9]', '', 'g'), 10) IN (
                          right(regexp_replace(coalesce(m.phone_number, ''), '[^0-9]', '', 'g'), 10),
                          right(regexp_replace(coalesce(m.from_number, ''), '[^0-9]', '', 'g'), 10),
                          right(regexp_replace(coalesce(m.to_number, ''), '[^0-9]', '', 'g'), 10)))))
           AND (m.silo = $2 OR m.silo IS NULL)
        UNION ALL
        -- BF_SERVER_BLOCK_v790 — sequence + engagement events on the contact record.
        -- BF_SERVER_MARKETING_ON_TIMELINE_v1 - marketing blasts wrote
        -- email_marketing_sent / sms_marketing_sent / email_cascade_sent here from day one,
        -- but the allowlist below excluded them, so a contact showed "Email opened" with no
        -- email above it. 2,257 sends on 2026-07-14 were invisible on every timeline.
        SELECT (CASE WHEN event_type LIKE 'sms_%' THEN 'sms'
                     WHEN event_type = 'sequence_step_sent' AND payload->>'channel' = 'sms' THEN 'sms'
                     WHEN event_type = 'attribution' THEN 'system'
                     -- BF_SERVER_v786_AUTOMATION_TIMELINE - workflow steps render as plain system rows.
                     WHEN event_type = 'automation' THEN 'system'
                     -- BF_SERVER_v864_ACTIVE_CONTRACTS - contract activity; extra carries the contract id so the row opens it.
                     WHEN event_type = 'contract_activity' THEN 'contract'
                     ELSE 'email_activity' END) AS kind,
               id::text, created_at AS ts,
               (CASE event_type
                  WHEN 'sequence_step_sent' THEN 'Sequence ' || COALESCE(payload->>'channel','') || ' sent'
                  WHEN 'email_open' THEN 'Email opened'
                  WHEN 'email_click' THEN 'Email link clicked'
                  WHEN 'email_bounce' THEN 'Email bounced'
                  WHEN 'email_dropped' THEN 'Email dropped'
                  WHEN 'email_spamreport' THEN 'Marked as spam'
                  WHEN 'email_unsubscribe' THEN 'Unsubscribed'
                  WHEN 'email_group_unsubscribe' THEN 'Unsubscribed'
                  WHEN 'sms_link_clicked' THEN 'SMS link clicked'
                  WHEN 'email_marketing_sent' THEN 'Marketing email sent'
                  WHEN 'sms_marketing_sent' THEN 'Marketing SMS sent'
                  WHEN 'email_cascade_sent' THEN 'Marketing email sent (no mobile)'
                  WHEN 'email_notice_sent' THEN 'Email sent'
                  WHEN 'client_notice_sent' THEN ('Notice sent' || CASE payload->>'channel' WHEN 'app' THEN ' - Boreal app' WHEN 'sms' THEN ' - SMS (app not reachable)' WHEN 'bi' THEN ' - Boreal Risk app / SMS' ELSE ' - NOT delivered' END) -- BF_SERVER_NOTIFY_CONTACT_v626
                  -- BF_SERVER_ATTRIBUTION_ON_TIMELINE_v1 - render the ad click
                  -- readably; the portal shows kind='system' rows as-is.
                  WHEN 'attribution' THEN 'Ad click attribution'
                  WHEN 'automation' THEN ('Automation: ' || COALESCE(NULLIF(payload->>'rule_name', '') || ' - ', '') || COALESCE(payload->>'step', 'step')
                                          || CASE WHEN COALESCE(payload->>'outcome', 'done') <> 'done' THEN ' (' || (payload->>'outcome') || ')' ELSE '' END)
                  WHEN 'contract_activity' THEN COALESCE(NULLIF(payload->>'title', ''), 'Contract activity') -- BF_SERVER_v864_ACTIVE_CONTRACTS
                  WHEN 'call_script' THEN COALESCE(NULLIF(payload->>'title', ''), 'Call script') -- BF_SERVER_v871_CALL_SCRIPTS
                  WHEN 'payment_link_sent' THEN COALESCE(NULLIF(payload->>'title', ''), 'Payment link') -- BF_SERVER_v872_PAYMENTS
                  WHEN 'payment_link_cancelled' THEN COALESCE(NULLIF(payload->>'title', ''), 'Payment link cancelled')
                  WHEN 'payment_received' THEN COALESCE(NULLIF(payload->>'title', ''), 'Payment received')
                  WHEN 'payment_processing' THEN COALESCE(NULLIF(payload->>'title', ''), 'Bank debit authorized')
                  WHEN 'payment_failed' THEN COALESCE(NULLIF(payload->>'title', ''), 'Payment failed')
                  ELSE event_type END) AS title,
               (CASE WHEN event_type = 'attribution' THEN
                  NULLIF(concat_ws(' | ',
                    NULLIF('source: ' || COALESCE(payload->>'utm_source',''), 'source: '),
                    NULLIF('medium: ' || COALESCE(payload->>'utm_medium',''), 'medium: '),
                    NULLIF('campaign: ' || COALESCE(payload->>'utm_campaign',''), 'campaign: '),
                    NULLIF('term: ' || COALESCE(payload->>'utm_term',''), 'term: '),
                    NULLIF('ad: ' || COALESCE(payload->>'utm_content',''), 'ad: '),
                    NULLIF('gclid: ' || COALESCE(payload->>'gclid',''), 'gclid: ')
                  ), '')
                     WHEN event_type IN ('email_marketing_sent','email_cascade_sent','email_notice_sent') THEN
                       NULLIF(COALESCE(payload->>'subject',''), '')
                     WHEN event_type = 'client_notice_sent' THEN
                       NULLIF(concat_ws(': ', NULLIF(payload->>'title',''), NULLIF(payload->>'body','')), '')
                     WHEN event_type = 'sms_marketing_sent' THEN
                       NULLIF(COALESCE(payload->>'body',''), '')
                     WHEN event_type = 'automation' THEN
                       NULLIF(COALESCE(payload->>'detail',''), '')
                     WHEN event_type = 'contract_activity' THEN
                       NULLIF(COALESCE(payload->>'detail',''), '')
                     WHEN event_type IN ('call_script','payment_link_sent','payment_link_cancelled','payment_received','payment_processing','payment_failed') THEN -- BF_SERVER_v872_PAYMENTS
                       NULLIF(COALESCE(payload->>'detail',''), '')
                ELSE NULLIF(payload->>'url','') END) AS body,
               (CASE WHEN event_type = 'contract_activity' THEN payload->>'contract_id' ELSE NULL END) AS extra -- BF_SERVER_v864_ACTIVE_CONTRACTS
          FROM crm_timeline_events
         WHERE contact_id = $1
           AND event_type IN ('call_script','payment_link_sent','payment_link_cancelled','payment_received','payment_processing','payment_failed','contract_activity','sequence_step_sent','email_open','email_click','email_bounce','email_dropped','email_spamreport','email_unsubscribe','email_group_unsubscribe','sms_link_clicked','attribution','email_marketing_sent','client_notice_sent','sms_marketing_sent','email_cascade_sent','email_notice_sent','automation')
        UNION ALL
        -- BF_SERVER_TEAMS_TRANSCRIPT_POLLER_v1 - Teams meetings with their
        -- recording link + transcript. Reuses kind 'recording', which the portal
        -- already renders with body + a URL in extra, so no new UI plumbing.
        -- body prefers the Maya summary once that layer lands, falling back to
        -- the raw VTT (truncated - the full text stays in teams_meetings).
        -- BF_SERVER_TIMELINE_KINDS_v1 - was 'recording', which the portal does not
        -- render at all (blank card). 'meeting' already renders title/body/extra.
        SELECT 'meeting' AS kind, tm.id::text, COALESCE(tm.ended_at, tm.scheduled_end_at, tm.created_at) AS ts,
               ('Teams meeting: ' || COALESCE(tm.subject, '(no subject)')) AS title,
               COALESCE(tm.maya_summary, left(tm.transcript_text, 2000)) AS body,
               COALESCE(tm.recording_url, tm.join_url) AS extra
          FROM teams_meetings tm
         WHERE tm.contact_id = $1 AND tm.silo = $2
           AND (tm.maya_summary IS NOT NULL OR tm.transcript_text IS NOT NULL OR tm.recording_url IS NOT NULL -- BF_SERVER_TIMELINE_ONE_MEETING_CARD_v1
                OR NOT EXISTS (SELECT 1 FROM crm_meetings m WHERE m.id = tm.crm_meeting_id OR (tm.join_url IS NOT NULL AND m.location = tm.join_url)))
        ORDER BY ts DESC LIMIT 500`
    : `
        SELECT 'note' AS kind, id::text, created_at AS ts,
               NULL::text AS title, body AS body, NULL::text AS extra
          FROM crm_notes WHERE ${col} = $1 AND silo = $2
        UNION ALL
        -- BF_SERVER_RETIRE_CRM_TASKS_v1 - crm_tasks retired; timeline reads unified tasks only.
        -- BF_SERVER_TIMELINE_UNIFIED_TASKS_v1 - the HubSpot-style TaskPopup now
        -- writes to the unified tasks table (via /api/tasks), not crm_tasks.
        -- Without this branch a task created from a contact (BF or BI) never
        -- appeared on that contact's timeline. Same kind/shape so no UI change;
        -- body maps from tasks.body, status from tasks.status. Excludes
        -- soft-deleted rows.
        SELECT 'task' AS kind, id::text, created_at AS ts,
               title, body AS body, status AS extra
          FROM tasks WHERE ${col} = $1 AND silo = $2 AND deleted_at IS NULL
        UNION ALL
        SELECT 'call_logged' AS kind, id::text, created_at AS ts, -- BF_SERVER_TIMELINE_EVERY_CHANNEL_v358
               direction AS title, notes AS body, twilio_call_sid AS extra
          FROM crm_call_log WHERE ${col} = $1 AND silo = $2
        UNION ALL
        SELECT 'email' AS kind, id::text, created_at AS ts,
               subject AS title, NULL::text AS body, from_address AS extra
          FROM crm_email_log WHERE ${col} = $1 AND silo = $2
        UNION ALL
        -- BF_SERVER_BLOCK_v706_READ_RECEIPTS — read receipts as a separate
        -- "Opened:" entry (reuses the 'email' kind, so no UI change).
        SELECT 'email' AS kind, ('opened-' || e.id::text) AS id, e.opened_at AS ts,
               -- BF_SERVER_OPEN_TRUTH_v52 - people and machines counted apart.
               ('Opened: ' || e.subject ||
                 CASE
                   WHEN oc.unverified > 0 AND oc.human = 0 AND oc.machine = 0
                     THEN ' (' || oc.unverified || ' opens, unverified)'
                   WHEN oc.machine > 0
                     THEN ' (' || oc.human || ' opens, ' || oc.machine || ' machine)'
                   WHEN oc.human > 1 THEN ' (' || oc.human || ' opens)'
                   ELSE ''
                 END) AS title,
               NULL::text AS body, e.from_address AS extra
          FROM crm_email_log e
          LEFT JOIN LATERAL (
            SELECT
              count(*) FILTER (WHERE ev.source IN ('human_likely', 'unknown'))::int AS human,
              count(*) FILTER (WHERE ev.source IN ('proxy_gmail', 'proxy_apple', 'scanner', 'bot'))::int AS machine,
              count(*) FILTER (WHERE ev.source = 'unverified')::int AS unverified
              FROM email_open_events ev WHERE ev.email_log_id = e.id
          ) oc ON true
         WHERE e.${col} = $1 AND e.silo = $2 AND e.opened_at IS NOT NULL
        UNION ALL
        -- BF_SERVER_MEETING_TS_STARTAT_v1 - order by the meeting's actual time (start_at),
        -- not when the booking row was created, so a meeting booked yesterday for today
        -- shows at today's meeting time instead of yesterday's booking time.
        SELECT 'meeting' AS kind, m.id::text, m.start_at AS ts,
               m.title, m.attendee_description AS body, m.location AS extra
          FROM crm_meetings m WHERE m.${col} = $1 AND m.silo = $2
           -- BF_SERVER_TIMELINE_ONE_MEETING_CARD_v1 (Todd 2026-11-30) - one card per meeting: once the Teams copy has a
           -- summary, transcript or recording it replaces the booking.
           AND NOT EXISTS (SELECT 1 FROM teams_meetings t WHERE (t.crm_meeting_id = m.id OR (t.join_url IS NOT NULL AND t.join_url = m.location))
                            AND (t.maya_summary IS NOT NULL OR t.transcript_text IS NOT NULL OR t.recording_url IS NOT NULL))
        UNION ALL
        -- BF_SERVER_TEAMS_TRANSCRIPT_POLLER_v1 - Teams meetings with their
        -- recording link + transcript. Reuses kind 'recording', which the portal
        -- already renders with body + a URL in extra, so no new UI plumbing.
        -- body prefers the Maya summary once that layer lands, falling back to
        -- the raw VTT (truncated - the full text stays in teams_meetings).
        -- BF_SERVER_TIMELINE_KINDS_v1 - was 'recording', which the portal does not
        -- render at all (blank card). 'meeting' already renders title/body/extra.
        SELECT 'meeting' AS kind, tm.id::text, COALESCE(tm.ended_at, tm.scheduled_end_at, tm.created_at) AS ts,
               ('Teams meeting: ' || COALESCE(tm.subject, '(no subject)')) AS title,
               COALESCE(tm.maya_summary, left(tm.transcript_text, 2000)) AS body,
               COALESCE(tm.recording_url, tm.join_url) AS extra
          FROM teams_meetings tm
         WHERE tm.company_id = $1 AND tm.silo = $2
           AND (tm.maya_summary IS NOT NULL OR tm.transcript_text IS NOT NULL OR tm.recording_url IS NOT NULL -- BF_SERVER_TIMELINE_ONE_MEETING_CARD_v1
                OR NOT EXISTS (SELECT 1 FROM crm_meetings m WHERE m.id = tm.crm_meeting_id OR (tm.join_url IS NOT NULL AND m.location = tm.join_url)))
        ORDER BY ts DESC LIMIT 500`;

  const { rows } = await pool.query(sql, [id, silo]);
  if (isContact) return rows;
  return withCompanyPeopleActivity(rows, id, silo);
}

// BF_SERVER_v856_CRM_UNIFY - a company's timeline also shows the activity of its people (calls, emails, meetings, SMS,
// notes and tasks on their contact records, labelled with whose they are) and its applications' stage moves, so a
// company whose contacts are busy no longer says "No activity yet".
async function withCompanyPeopleActivity(companyRows: any[], companyId: string, silo: string): Promise<any[]> {
  const people = await pool.query(
    `SELECT c.id::text AS id, coalesce(nullif(btrim(c.name), ''), c.email, 'Contact') AS name
       FROM contacts c
      WHERE c.silo = $2 AND c.merged_into_id IS NULL
        AND (c.company_id::text = $1
             OR c.id IN (SELECT contact_id FROM crm_company_people WHERE company_id::text = $1)
             OR c.id IN (SELECT contact_id FROM applications WHERE company_id::text = $1 AND contact_id IS NOT NULL))
      ORDER BY c.created_at ASC
      LIMIT 25`,
    [companyId, silo],
  );
  const out: any[] = [...companyRows];
  const seen = new Set(companyRows.map((r: any) => `${r.kind}|${r.id}`));
  for (const p of people.rows as Array<{ id: string; name: string }>) {
    const items = await loadCrmTimeline(true, p.id, silo);
    for (const it of items) {
      const k = `${it.kind}|${it.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ ...it, contact_id: p.id, contact_name: p.name, title: it.title ?? null, via: p.name });
    }
  }
  const apps = await pool.query(
    `SELECT 'system' AS kind, ('stage-' || e.id::text) AS id, e.created_at AS ts,
            ('Application ' || replace(coalesce(e.to_stage, ''), '_', ' ')) AS title,
            coalesce(nullif(btrim(a.business_legal_name), ''), a.name) AS body, a.id::text AS extra
       FROM application_stage_events e
       JOIN applications a ON a.id = e.application_id
      WHERE a.silo = $2 AND a.submitted_at IS NOT NULL
        AND (a.company_id::text = $1
             OR a.contact_id IN (SELECT id FROM contacts WHERE company_id::text = $1 AND silo = $2))
      ORDER BY e.created_at DESC
      LIMIT 100`,
    [companyId, silo],
  );
  for (const it of apps.rows as any[]) {
    const k = `${it.kind}|${it.id}`;
    if (!seen.has(k)) { seen.add(k); out.push(it); }
  }
  out.sort((a: any, b: any) => new Date(b.ts ?? 0).getTime() - new Date(a.ts ?? 0).getTime());
  return out.slice(0, 500);
}

router.get("/", safeHandler(async (req: any, res: any) => {
  const isContact = req.baseUrl?.includes("/contacts/");
  // BF_SERVER_BLOCK_v735 - read the SELECTED silo (X-Silo), not the user's primary.
  respondOk(res, await loadCrmTimeline(isContact, req.params.id, resolveSiloFromRequest(req)));
}));

export default router;
