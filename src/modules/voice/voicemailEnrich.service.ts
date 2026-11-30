// BF_SERVER_BLOCK_v720_VOICEMAIL_FULL_v1
import OpenAI from "openai";
import { pool } from "../../db.js";
import { config } from "../../config/index.js";
import { findCallLogByTwilioSid } from "../calls/calls.repo.js";
import { createContact } from "../../services/contacts.js";
import { logCrmEvent } from "../crm/crmTimeline.service.js";
import { sendSms } from "../notifications/sms.service.js";
import { AzureBlobBackend } from "../../lib/storage/azureBlob.js";
import { isTwilioApiUrl } from "../../lib/twilioUrl.js"; // SECURITY_SWEEP_2026_11_19
import { sharedOpenAI } from "../../lib/sharedClients.js"; // BF_SERVER_SNAT_REUSE_v784

const VM_CONTAINER = process.env.VOICEMAIL_BLOB_CONTAINER || "voicemails";
let blob: AzureBlobBackend | null = null;

function blobBackend(): AzureBlobBackend | null {
  if (blob) return blob;
  const conn = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!conn) return null;
  blob = new AzureBlobBackend(VM_CONTAINER, conn);
  return blob;
}

async function downloadRecording(recordingUrl: string): Promise<Buffer | null> {
  try {
    const url = recordingUrl.endsWith(".mp3") ? recordingUrl : `${recordingUrl}.mp3`;
    if (!isTwilioApiUrl(url)) return null; // SECURITY_SWEEP_2026_11_19
    const sid = config.twilio.accountSid;
    const tok = config.twilio.authToken;
    const headers: Record<string, string> = {};
    if (sid && tok) {
      headers.Authorization = `Basic ${Buffer.from(`${sid}:${tok}`).toString("base64")}`;
    }
    const r = await fetch(url, { headers });
    if (!r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  } catch {
    return null;
  }
}

async function transcribe(buffer: Buffer): Promise<string> {
  try {
    if (!config.openai.apiKey) return "";
    const client = sharedOpenAI(config.openai.apiKey);
    const file = await OpenAI.toFile(buffer, "voicemail.mp3");
    // BF_SERVER_v817_AUDIO_MODELS - model from OPENAI_TRANSCRIBE_MODEL, falling back to whisper-1.
    const { transcribeModel, LEGACY_TRANSCRIBE_MODEL, withAudioModelFallback } = await import("../../lib/openaiAudioModels.js");
    const res = await withAudioModelFallback(transcribeModel(), LEGACY_TRANSCRIBE_MODEL,
      (model) => client.audio.transcriptions.create({ file, model }), "voicemail_transcribe");
    const text = (res as { text?: string })?.text;
    return typeof text === "string" ? text.trim() : "";
  } catch {
    return "";
  }
}

async function resolveContactByPhone(from: string, silo: string): Promise<string | null> {
  const digits = (from || "").replace(/[^0-9]/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  try {
    if (last10) {
      const r = await pool.query<{ id: string }>(
        `SELECT id FROM contacts
           WHERE silo = $2 AND phone IS NOT NULL
             AND length(regexp_replace(phone, '[^0-9]', '', 'g')) >= 10
             AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
           ORDER BY created_at ASC LIMIT 1`,
        [last10, silo],
      );
      if (r.rows[0]) return r.rows[0].id;
    }
    // BF_SERVER_VM_UNKNOWN_CALLER_v13
    // first_name was the raw caller ID, so an unrecognised number produced a
    // CRM contact literally named "4164632028" - one of those is in the live
    // contacts table now. The number is already stored in `phone`; putting it
    // in the name as well makes the CRM unsearchable and looks like a data
    // error to staff. Name it for what it is and let whoever works the
    // voicemail rename it.
    const created = await createContact(pool, {
      first_name: "Unknown caller",
      last_name: "",
      phone: from || null,
      role: "other",
      is_primary_applicant: false,
      silo,
    });
    return created.id;
  } catch {
    return null;
  }
}

// BF_SERVER_v817_DIALER_MESSAGING - a call from a Twilio client arrives with From = "client:<identity>".
// That raw identity ("client:client-6f1c...") was stored as the conversation name and shown to staff.
//   client:client-<applicationId>  -> the applicant (mini-portal "Call us"): their contact / business name
//   client:<staff user id>         -> that staff member's name, else "Boreal staff"
// Returns null for an ordinary phone number. contactId is set for an applicant call.
export async function resolveClientIdentityCaller(from: string): Promise<{ label: string; contactId: string | null; applicationId: string | null } | null> {
  const m = /^client:(.+)$/i.exec(String(from ?? "").trim());
  if (!m) return null;
  const ident = m[1].trim();
  const appId = /^client-([0-9a-f-]{36})$/i.exec(ident)?.[1] ?? null;
  try {
    if (appId) {
      const r = await pool.query<{ contact_id: string | null; contact_name: string | null; business_name: string | null }>(
        `SELECT a.contact_id::text AS contact_id,
                NULLIF(TRIM(COALESCE(NULLIF(TRIM(c.name), ''), TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')))), '') AS contact_name,
                COALESCE(NULLIF(TRIM(a.business_legal_name), ''), NULLIF(TRIM(a.name), '')) AS business_name
           FROM applications a LEFT JOIN contacts c ON c.id = a.contact_id
          WHERE a.id::text = $1 LIMIT 1`,
        [appId],
      );
      const row = r.rows[0];
      return { label: row?.contact_name || row?.business_name || "Client app caller", contactId: row?.contact_id ?? null, applicationId: row ? appId : null };
    }
    if (/^client-anon-/i.test(ident)) return { label: "Website caller", contactId: null, applicationId: null };
    const u = await pool.query<{ name: string | null }>(
      `SELECT NULLIF(TRIM(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')), '') AS name
         FROM users WHERE id::text = $1 LIMIT 1`,
      [ident],
    );
    return { label: u.rows[0]?.name || "Boreal staff", contactId: null, applicationId: null };
  } catch (err: unknown) {
    console.warn("[voicemail] client identity lookup failed", { from, message: err instanceof Error ? err.message : String(err) });
    return { label: appId ? "Client app caller" : "Boreal staff", contactId: null, applicationId: null };
  }
}

export async function enrichAndDistributeVoicemail(params: {
  callSid: string;
  recordingSid: string;
  recordingUrl: string;
  durationSeconds?: number | null;
  clientId?: string | null;
  // BF_SERVER_VOICEMAIL_UNIFY_v9 - IVR calls have no call_logs row, so these
  // values must be carried over from the reception webhook.
  fromNumber?: string | null;
  staffUserId?: string | null;
  // BF_SERVER_LINE_LABELS_v1 - the business whose line was called; IVR calls have no call_logs row to say so.
  silo?: string | null;
}): Promise<void> {
  const { callSid, recordingSid, recordingUrl } = params;
  const initialClientId = params.clientId ?? null;
  const callLog = await findCallLogByTwilioSid(callSid).catch(() => null);
  const silo = params.silo || callLog?.silo || "BF";
  const fromNumber = params.fromNumber || callLog?.from_number || callLog?.phone_number || "";
  // BF_SERVER_v817_DIALER_MESSAGING - name "client:..." callers instead of showing the raw identity.
  const clientCaller = await resolveClientIdentityCaller(fromNumber);
  const callerLabel = clientCaller?.label ?? fromNumber;
  const applicationId = callLog?.application_id ?? clientCaller?.applicationId ?? null;
  const durationSeconds = params.durationSeconds ?? callLog?.recording_duration_seconds ?? null;
  const staffUserId = params.staffUserId ?? callLog?.staff_user_id ?? null;

  let mediaUrl = recordingUrl;
  const buf = await downloadRecording(recordingUrl);
  if (buf) {
    const backend = blobBackend();
    if (backend) {
      try {
        const put = await backend.put({
          buffer: buf,
          filename: `vm-${recordingSid}.mp3`,
          contentType: "audio/mpeg",
          pathPrefix: callSid,
        });
        mediaUrl = put.url;
      } catch {
        // Keep the Twilio recording URL when durable blob storage is unavailable.
      }
    }
  }
  const transcript = buf ? await transcribe(buf) : "";

  let contactId: string | null = callLog?.crm_contact_id ?? initialClientId ?? clientCaller?.contactId ?? null;
  // BF_SERVER_v817_DIALER_MESSAGING - a client identity is not a phone number: never create an
  // "Unknown caller" contact whose phone is "client:...".
  if (!contactId && !clientCaller) contactId = await resolveContactByPhone(fromNumber, silo);

  const preview = transcript ? transcript.slice(0, 200) : "📞 New voicemail";

  let convId: string | null = null;
  try {
    const conv = await pool.query<{ id: string }>(
      `SELECT id FROM communications_conversations
        WHERE contact_phone = $1 AND channel IN ('voice','sms')
        ORDER BY created_at DESC LIMIT 1`,
      [fromNumber],
    );
    if (conv.rowCount === 0) {
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO communications_conversations
           (contact_id, contact_phone, contact_name, channel, last_message_preview, last_message_at, unread, silo)
         VALUES ($1, $2, $5, 'voice', $3, NOW(), 1, $4) RETURNING id`,
        [contactId, fromNumber, preview, silo, callerLabel], // BF_SERVER_v817_DIALER_MESSAGING - contact_name is the label
      );
      convId = ins.rows[0].id;
    } else {
      convId = conv.rows[0].id;
      await pool.query(
        `UPDATE communications_conversations
            SET last_message_preview = $2, last_message_at = NOW(), unread = unread + 1, updated_at = NOW()
          WHERE id = $1`,
        [convId, preview],
      );
    }
  } catch {
    // Voicemail enrichment is best effort; do not fail the Twilio callback.
  }

  let messageId: string | null = null;
  try {
    const m = await pool.query<{ id: string }>(
      `INSERT INTO communications_messages
        (id, conversation_id, contact_id, channel, type, direction, body, from_number, silo, media_url, media_duration_seconds, application_id, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'voice', 'voicemail', 'inbound', $3, $4, $5, $6, $7, $8, NOW()) RETURNING id`,
      [convId, contactId, transcript || "📞 Voicemail", fromNumber, silo, mediaUrl, durationSeconds, applicationId],
    );
    messageId = m.rows[0]?.id ?? null;
  } catch {
    // Voicemail enrichment is best effort; do not fail the Twilio callback.
  }

  let voicemailId: string | null = null; // BF_SERVER_v821_DIALER - for the app/Watch alert
  try {
    const vm = await pool.query(
      `INSERT INTO voicemails
        (id, client_id, call_sid, recording_sid, recording_url, blob_url, transcript, duration_seconds, contact_id, application_id, silo, from_number, conversation_id, message_id, staff_user_id, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())
       ON CONFLICT (recording_sid) DO UPDATE SET
         client_id        = COALESCE(voicemails.client_id, EXCLUDED.client_id),
         call_sid         = COALESCE(voicemails.call_sid, EXCLUDED.call_sid),
         recording_url    = COALESCE(voicemails.recording_url, EXCLUDED.recording_url),
         blob_url         = COALESCE(EXCLUDED.blob_url, voicemails.blob_url),
         transcript       = COALESCE(EXCLUDED.transcript, voicemails.transcript),
         duration_seconds = COALESCE(EXCLUDED.duration_seconds, voicemails.duration_seconds),
         contact_id       = COALESCE(EXCLUDED.contact_id, voicemails.contact_id),
         application_id   = COALESCE(EXCLUDED.application_id, voicemails.application_id),
         silo             = COALESCE(EXCLUDED.silo, voicemails.silo),
         from_number      = COALESCE(EXCLUDED.from_number, voicemails.from_number),
         conversation_id  = COALESCE(EXCLUDED.conversation_id, voicemails.conversation_id),
         message_id       = COALESCE(EXCLUDED.message_id, voicemails.message_id),
         staff_user_id    = COALESCE(EXCLUDED.staff_user_id, voicemails.staff_user_id)
       RETURNING id::text AS id`,
      [initialClientId ?? contactId, callSid, recordingSid, recordingUrl, mediaUrl, transcript || null, durationSeconds, contactId, applicationId, silo, fromNumber, convId, messageId, staffUserId],
    );
    voicemailId = (vm as { rows?: Array<{ id?: string }> } | undefined)?.rows?.[0]?.id ?? null;
  } catch (e: any) {
    console.error("voicemail_row_upsert_failed", {
      call_sid: callSid,
      recording_sid: recordingSid,
      error: e?.message ?? String(e),
    });
  }

  if (contactId) {
    await logCrmEvent({
      contactId,
      applicationId,
      eventType: "call_received",
      payload: { voicemail: true, recording_url: mediaUrl, duration_seconds: durationSeconds, transcript, call_sid: callSid },
    }).catch(() => {});
  }

  try {
    let notify = process.env.VOICEMAIL_NOTIFY_NUMBER || "";
    if (staffUserId) {
      const u = await pool.query<{ phone: string | null }>(
        `SELECT COALESCE(phone, phone_number) AS phone FROM users WHERE id = $1`,
        [staffUserId],
      );
      if (u.rows[0]?.phone) notify = u.rows[0].phone;
    }
    if (notify) {
      const who = callerLabel || "an unknown caller"; // BF_SERVER_v817_DIALER_MESSAGING
      const tail = transcript ? `: "${transcript.slice(0, 140)}"` : "";
      await sendSms({ to: notify, message: `New Boreal voicemail from ${who}${tail}` });
    }
  } catch {
    // Voicemail enrichment is best effort; do not fail the Twilio callback.
  }

  // BF_SERVER_v820_WATCH_CALLS - bell + iPhone dialler + Watch alert for the voicemail (to the person it was left
  // for, else all staff). alertVoicemail never throws.
  const { alertVoicemail } = await import("../../services/notifications/staffAlertEvents.js");
  await alertVoicemail({
    from: fromNumber || null, callerLabel: clientCaller?.label ?? null, contactId, staffUserId,
    transcript, silo, recordingSid, voicemailId,
  });
}
