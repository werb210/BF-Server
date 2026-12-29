// BF_SERVER_BLOCK_v502_RECORDING_TRANSCRIPTION_v1
import { Router } from "express";
import { twilioWebhookValidation } from "../middleware/twilioWebhookValidation.js";
import { getConferenceByFriendly, notifyConferenceState } from "../voice/conferenceService.js";
import { safeHandler } from "../middleware/safeHandler.js"; // BF_SERVER_v789_SAFE_HANDLERS
import { pool } from "../db.js";
import { onLiveLine, endLiveCall } from "../services/consistency/liveCallPrompts.js"; // BF_SERVER_LIVE_CALL_PROMPTS_v1

// BF_SERVER_LIVE_CALL_PROMPTS_v1 - the contact on a call: the call record's, else the outside number's.
const contactCache = new Map<string, string | null>();
async function contactForCall(conf: any): Promise<string | null> {
  if (conf.contact_id) return String(conf.contact_id);
  if (contactCache.has(conf.id)) return contactCache.get(conf.id) ?? null;
  let id: string | null = null;
  try {
    const r = await pool.query(`SELECT phone_number FROM conference_participants WHERE conference_id = $1 AND kind = 'pstn' AND phone_number IS NOT NULL LIMIT 1`, [conf.id]);
    const phone = r.rows[0]?.phone_number;
    if (phone) {
      const { contactForPhone } = await import("../voice/watchCellFallback.js");
      id = (await contactForPhone(pool as any, String(phone)))?.id ?? null;
    }
  } catch (err) {
    console.warn("[live_prompts] contact lookup failed", { conf: conf.id, message: err instanceof Error ? err.message : String(err) });
  }
  if (contactCache.size > 500) contactCache.clear();
  contactCache.set(conf.id, id);
  return id;
}

const router = Router();

// Fired by Twilio for each transcription event:
//   transcription-started | transcription-content | transcription-stopped | transcription-error
router.post("/transcription/event", twilioWebhookValidation, safeHandler(async (req: any, res) => {
  const confFriendly = String(req.query.conf ?? "").trim();
  const pid = String(req.query.pid ?? "").trim();
  const event = String(req.body?.TranscriptionEvent ?? "").trim();
  const txSid = String(req.body?.TranscriptionSid ?? "").trim();
  const data = String(req.body?.TranscriptionData ?? "");
  const final = String(req.body?.Final ?? "false") === "true";
  if (!confFriendly) return res.status(200).send("");
  const conf = await getConferenceByFriendly(confFriendly);
  if (!conf) return res.status(200).send("");

  if (event === "transcription-content" && data) {
    let parsed: any = null;
    try {
      parsed = JSON.parse(data);
    } catch {
      parsed = { transcript: data };
    }
    const text = String(parsed?.transcript ?? "").trim();
    await notifyConferenceState(conf.id, "transcript.live", {
      pid,
      txSid,
      text,
      final,
      ts: new Date().toISOString(),
    });
    // BF_SERVER_LIVE_CALL_PROMPTS_v1 - ct names the track that carries the client (the staff leg of a conference hears
    // the client on its outbound track; an inbound call's own track is the caller).
    const clientTrack = String(req.query.ct ?? "outbound_track");
    const track = String(req.body?.Track ?? "").trim();
    if (final && track === clientTrack) {
      void (async () => {
        const contactId = await contactForCall(conf);
        await onLiveLine({ id: conf.id, contact_id: contactId, silo: (conf as any).silo ?? null }, { text, final, clientSide: true }, {
          db: pool as any,
          publish: (id, ev, d) => notifyConferenceState(id, ev, d),
        });
      })();
    }
  }
  if (event === "transcription-stopped" || event === "transcription-error") {
    endLiveCall(conf.id); // BF_SERVER_LIVE_CALL_PROMPTS_v1
    contactCache.delete(conf.id);
    await notifyConferenceState(conf.id, "transcript.live.ended", { pid, txSid, event });
  }
  return res.status(200).send("");
}));

router.post("/recording/pause", twilioWebhookValidation, safeHandler(async (req: any, res) => {
  void req;
  res.status(200).send("");
}));

export default router;
