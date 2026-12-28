// BF_SERVER_REPLY_DRAFTS_v1 - POST /api/reply-drafts { channel: email|sms|message|teams, incoming, contactId?, subject?, thread?, instructions? }
//   -> { ok, draft }. Admin and Staff. Drafts only; nothing is sent.
import { Router } from "express";
import { pool } from "../db.js";
import { auth, requireAuthorization } from "../middleware/auth.js";
import { ROLES } from "../auth/roles.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { draftReply, type DraftChannel } from "../services/replyDrafts.js";

const router = Router();
const CHANNELS = new Set<DraftChannel>(["email", "sms", "message", "teams"]);

router.post("/", auth, requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF] }), safeHandler(async (req: any, res) => {
  const b = req.body ?? {};
  const channel = String(b.channel ?? "") as DraftChannel;
  const incoming = String(b.incoming ?? "").trim();
  const contactId = typeof b.contactId === "string" && /^[0-9a-f-]{36}$/i.test(b.contactId) ? b.contactId : null;
  if (!CHANNELS.has(channel) || !incoming) return res.status(400).json({ ok: false, error: "channel and incoming are required" });
  const userId = String(req.user?.userId ?? req.user?.id ?? req.user?.sub ?? "");
  const draft = await draftReply(pool as any, userId, { channel, incoming, contactId, subject: b.subject ?? null, thread: Array.isArray(b.thread) ? b.thread.slice(-10) : [], instructions: b.instructions ?? null });
  res.json({ ok: true, draft });
}));

export default router;
