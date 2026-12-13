import express, { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { pool } from "../db.js";
import { bumpBiOutreachToContacted } from "../services/biOutreach.js"; // BF_SERVER_BLOCK_v344_BI_OUTREACH_AUTOADVANCE_v1
import { getGraphForUser } from "../modules/o365/graphClient.js";
import { SENT_LOGGED_HEADER } from "../modules/o365/sentItemsLog.js"; // BF_SERVER_SENT_ITEMS_v39
import { draftErrorResponse } from "../modules/o365/draftErrors.js"; // BF_SERVER_DRAFT_NOT_FOUND_v1
import { pullOutlookContactsForUser } from "../modules/o365/contactPull.js"; // BF_SERVER_CONTACTS_PULL_v1
import { planOutOfOffice, isPlanError, recordBorealOutOfOffice, readBorealOutOfOffice } from "../modules/o365/outOfOffice.js"; // BF_SERVER_v864_OOO_UNTIL
import { getStorage } from "../lib/storage/index.js"; // v693
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { personalSignatureHtml, savePersonalSignatureHtml } from "../services/email/personalSignature.js"; // BF_SERVER_SILO_SIGNATURES_v1
import { randomUUID } from "node:crypto";
import staffLibraryPlus from "./staffLibraryPlus.js"; // BF_SERVER_v810_LIBRARY_PLUS

// BF_SERVER_BLOCK_v513_LARGE_EMAIL_ATTACHMENTS - Graph sendMail takes at most ~3 MB
// of inline attachments per request. Bigger files go on a draft: small ones by
// POST /attachments, large ones through an upload session in 3.2 MB chunks
// (a multiple of 320 KiB, as Graph requires), then the draft is sent.
export const INLINE_ATTACHMENT_LIMIT = 3 * 1024 * 1024;
export const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const UPLOAD_CHUNK = 327680 * 10;
type GraphLike = { fetch: (path: string, init?: RequestInit) => Promise<Response> };
type FileAttachment = { name: string; contentType: string; contentBytes: string };
export function base64Size(b64: string): number {
  const clean = b64.replace(/\s/g, "");
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}
export function needsUploadPath(atts: FileAttachment[]): boolean {
  const encoded = atts.reduce((n, a) => n + a.contentBytes.length, 0);
  return atts.some((a) => base64Size(a.contentBytes) > INLINE_ATTACHMENT_LIMIT) || encoded > INLINE_ATTACHMENT_LIMIT;
}
async function attachToDraft(graph: GraphLike, messagePath: string, atts: FileAttachment[]): Promise<string | null> {
  for (const a of atts) {
    const size = base64Size(a.contentBytes);
    if (size <= INLINE_ATTACHMENT_LIMIT) {
      const r = await graph.fetch(`${messagePath}/attachments`, {
        method: "POST",
        body: JSON.stringify({ "@odata.type": "#microsoft.graph.fileAttachment", name: a.name, contentType: a.contentType, contentBytes: a.contentBytes }),
      });
      if (!r.ok) return `attach ${a.name}: ${(await r.text()).slice(0, 300)}`;
      continue;
    }
    const sr = await graph.fetch(`${messagePath}/attachments/createUploadSession`, {
      method: "POST",
      body: JSON.stringify({ AttachmentItem: { attachmentType: "file", name: a.name, size, contentType: a.contentType } }),
    });
    if (!sr.ok) return `upload session ${a.name}: ${(await sr.text()).slice(0, 300)}`;
    const uploadUrl = ((await sr.json()) as { uploadUrl?: string })?.uploadUrl;
    if (!uploadUrl) return `upload session ${a.name}: no uploadUrl`;
    const buf = Buffer.from(a.contentBytes, "base64");
    for (let start = 0; start < buf.length; start += UPLOAD_CHUNK) {
      const end = Math.min(start + UPLOAD_CHUNK, buf.length) - 1;
      const chunk = buf.subarray(start, end + 1);
      // The upload URL is pre-authorised; it must NOT carry the Graph bearer token.
      const pr = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Length": String(chunk.length), "Content-Range": `bytes ${start}-${end}/${buf.length}` },
        body: Uint8Array.from(chunk),
      });
      if (!pr.ok) return `upload ${a.name}: HTTP ${pr.status} ${(await pr.text()).slice(0, 200)}`;
    }
  }
  return null;
}

// BF_SERVER_BLOCK_v705_INBOX_MERGE_TOKENS_v1 — shared merge-token renderer.
// Replaces {{token}} occurrences with values from ctx; unrecognized tokens -> ""
// so a literal {{first_name}} can never reach a recipient.
function renderMergeTokens(template: string, ctx: Record<string, string>): string {
  return String(template ?? "").replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m: string, key: string) => {
    const v = ctx[key];
    return v != null ? String(v) : "";
  });
}

const router = Router();
router.use(requireAuth);

// BF_SERVER_TEAMS_MEETING_SCHEDULE_v1 - book a Teams meeting against a CRM
// contact. The signed-in staff member is the ORGANIZER: we create the event on
// their calendar with their delegated token (the same o365 connection the
// mailbox uses, which already carries Calendars.ReadWrite). That matters for
// two reasons: the Teams transcript API only exposes artifacts for meetings
// tied to a real calendar event, and the tenant's application access policy is
// granted per-organizer. We persist the Graph event id + the onlineMeeting id
// against contact_id + silo so the transcript/recording poller knows whose
// timeline to write to when the artifacts land.
router.post("/meetings/schedule", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });

  const body = (req.body ?? {}) as Record<string, unknown>;
  const contactId = typeof body.contact_id === "string" ? body.contact_id : null;
  const subject = typeof body.subject === "string" && body.subject.trim() ? body.subject.trim() : "Boreal meeting";
  const startIso = typeof body.start === "string" ? body.start : null;
  const endIso = typeof body.end === "string" ? body.end : null;
  const attendees = Array.isArray(body.attendees)
    ? (body.attendees as unknown[]).map((a) => String(a)).filter((a) => a.includes("@"))
    : [];

  if (!contactId) return res.status(400).json({ error: "contact_id_required" });
  if (!startIso || !endIso) return res.status(400).json({ error: "start_and_end_required" });

  const silo = resolveSiloFromRequest(req);

  // The event MUST be a real calendar event with isOnlineMeeting=true. A bare
  // onlineMeeting object is not addressable by the transcript API.
  const eventBody = {
    subject,
    start: { dateTime: startIso, timeZone: "UTC" },
    end: { dateTime: endIso, timeZone: "UTC" },
    isOnlineMeeting: true,
    onlineMeetingProvider: "teamsForBusiness",
    attendees: attendees.map((address) => ({
      emailAddress: { address },
      type: "required",
    })),
  };

  const created = await graph.fetch("/me/events", {
    method: "POST",
    body: JSON.stringify(eventBody),
  });
  if (!created.ok) {
    return res.status(502).json({
      error: "graph_event_create_failed",
      detail: (await created.text()).slice(0, 500),
    });
  }
  const ev: any = await created.json().catch(() => ({}));

  // Graph returns the join url on the event; the onlineMeeting id is derived
  // from it and is what the transcript endpoints key on.
  const joinUrl: string | null = ev?.onlineMeeting?.joinUrl ?? null;
  const graphEventId: string | null = ev?.id ?? null;

  const me = await graph.fetch("/me?$select=userPrincipalName");
  const meJson: any = me.ok ? await me.json().catch(() => ({})) : {};
  const organizerUpn: string | null = meJson?.userPrincipalName ?? null;

  const row = await pool.query(
    `INSERT INTO teams_meetings
       (silo, contact_id, organizer_user_id, organizer_upn, subject,
        graph_event_id, join_url, scheduled_at, scheduled_end_at, status)
     VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, 'scheduled')
     ON CONFLICT (graph_event_id) WHERE graph_event_id IS NOT NULL DO UPDATE
       SET subject = EXCLUDED.subject,
           scheduled_at = EXCLUDED.scheduled_at,
           scheduled_end_at = EXCLUDED.scheduled_end_at,
           updated_at = now()
     RETURNING id::text AS id`,
    [silo, contactId, userId, organizerUpn, subject, graphEventId, joinUrl, startIso, endIso],
  );

  res.json({
    success: true,
    data: {
      id: row.rows[0]?.id ?? null,
      graph_event_id: graphEventId,
      join_url: joinUrl,
      organizer: organizerUpn,
    },
  });
}));

// List the Teams meetings booked against a contact (for the CRM record panel).
router.get("/meetings/by-contact/:contactId", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const r = await pool.query(
    `SELECT id::text AS id, subject, join_url, scheduled_at, scheduled_end_at,
            recording_url, transcript_fetched_at, maya_summary, status
       FROM teams_meetings
      WHERE contact_id = $1::uuid AND silo = $2
      ORDER BY scheduled_at DESC NULLS LAST
      LIMIT 100`,
    [req.params.contactId, silo],
  );
  res.json({ success: true, data: r.rows });
}));

router.post("/mail/send", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });

  // v634: accept BOTH shapes — flat {to[], cc[], bcc[], subject, body_html}
  // AND Microsoft Graph {message:{subject, body:{contentType,content}, toRecipients:[{emailAddress:{address}}]}}
  let raw = req.body ?? {};
  if (raw?.message && Array.isArray(raw.message?.toRecipients)) {
    const m = raw.message;
    const pick = (xs: any[]) => (xs ?? []).map((x: any) => x?.emailAddress?.address).filter(Boolean);
    raw = {
      from: m.from?.emailAddress?.address ?? raw.from,
      to: pick(m.toRecipients),
      cc: pick(m.ccRecipients),
      bcc: pick(m.bccRecipients),
      subject: m.subject ?? "",
      body_html: m.body?.contentType === "HTML" ? (m.body?.content ?? "") : (m.body?.content ?? ""),
    };
  }
  const { from, to = [], cc = [], bcc = [], subject = "", body_html = "", attachments = [], collateralIds = [] } = raw;
  // BF_SERVER_BLOCK_v737_EMAIL_TIMELINE — explicit timeline target from the composer.
  const logContactId = raw?.log_contact_id ? String(raw.log_contact_id) : null;
  const logCompanyId = raw?.log_company_id ? String(raw.log_company_id) : null;
  const isReadReceiptRequested = raw?.isReadReceiptRequested === true;
  const isDeliveryReceiptRequested = raw?.isDeliveryReceiptRequested === true;
  const importance = ["low", "normal", "high"].includes(String(raw?.importance)) ? String(raw.importance) : "normal";
  const scheduleAt = raw?.scheduleAt ? String(raw.scheduleAt) : null;
  if (!Array.isArray(to) || !to.length) return res.status(400).json({ error: "to required" });

  // BF_SERVER_BLOCK_v705_INBOX_MERGE_TOKENS_v1 — substitute {{first_name}} (and
  // other tokens) BEFORE sending, so message_templates authored with merge
  // fields never reach the client raw. Recipient name is resolved from the
  // contacts table by the primary recipient email (silo-scoped). first_name
  // falls back to "there" so we never emit a bare leading comma.
  const mergeCtx: Record<string, string> = { first_name: "there", last_name: "", full_name: "", name: "", email: String(to[0] ?? ""), meeting_link: "" };

  // BF_SERVER_MEETING_LINK_v70 - the sender's own booking link, as a button.
  // Same markup the composer's "Insert booking button" produces, so a template
  // and a hand-inserted button look identical in the recipient's inbox.
  // Navy is the brand ink (#0B1F3A); the composer still hardcodes the old
  // indigo and should be brought into line separately.
  try {
    const bk = await pool.query<{ booking_url: string | null }>(
      `SELECT booking_url FROM user_settings WHERE user_id = $1 LIMIT 1`,
      [(req as any).user?.id ?? null],
    );
    const url = (bk.rows[0]?.booking_url ?? "").trim();
    if (url) {
      mergeCtx.meeting_link =
        `<a href="${url}" style="display:inline-block;margin:4px 0;padding:10px 18px;`
        + `background:#0B1F3A;color:#ffffff;text-decoration:none;border-radius:6px;`
        + `font-weight:600;font-family:Segoe UI,Arial,sans-serif">Book a meeting</a>`;
    }
  } catch {
    // No booking link set, or the lookup failed. The token resolves to empty
    // rather than leaving braces in an email that is about to reach a client.
  }
  try {
    const mergeSilo = resolveSiloFromRequest(req);
    const cr = await pool.query<{ first_name: string | null; last_name: string | null; name: string | null; email: string | null }>(
      `SELECT first_name, last_name, name, email FROM contacts
        WHERE lower(email) = lower($1) AND silo = $2
        ORDER BY updated_at DESC LIMIT 1`,
      [String(to[0] ?? ""), mergeSilo]
    );
    const crow = cr.rows[0];
    if (crow) {
      const fn = (crow.first_name ?? "").trim() || (crow.name ?? "").trim().split(/\s+/)[0] || "";
      if (fn) mergeCtx.first_name = fn;
      mergeCtx.last_name = (crow.last_name ?? "").trim();
      mergeCtx.name = (crow.name ?? "").trim();
      mergeCtx.full_name = (crow.name ?? "").trim() || `${fn} ${(crow.last_name ?? "").trim()}`.trim();
      if (crow.email) mergeCtx.email = crow.email;
    }
  } catch { /* contact lookup is best-effort — fall back to "there" */ }
  const mergedSubject = renderMergeTokens(subject, mergeCtx);
  const mergedBody = renderMergeTokens(body_html ?? "", mergeCtx);

  // v635_signature + v663 fix: only stamp the individual's personal signature
  // on a personal send. Never apply it to a shared/team mailbox send
  // (submissions@, info@). Signature is applied below, after the from-address
  // is resolved.
  let bodyWithSig = mergedBody;
  let sendingAsSelf = true;
  let sharedSig: string | null = null; // BF_SERVER_BLOCK_v731 — per-mailbox team signature

  let endpoint = "/me/sendMail";
  if (from) {
    const me = await graph.fetch("/me?$select=mail,userPrincipalName");
    const meJson = await me.json();
    const userEmail = (meJson.mail ?? meJson.userPrincipalName ?? "").toLowerCase();
    const fromLower = String(from).toLowerCase();
    if (fromLower !== userEmail) {
      const role = (req.user?.role ?? "").toString();
      // BF_SERVER_BLOCK_BI_ROUND5_B_v1 -- silo source moved to
      // resolveSiloFromRequest so a BF-primary admin / multi-silo
      // staff temporarily in the BI silo can still send-as the
      // BI-scoped shared mailboxes seeded under silo='BI' in
      // shared_mailbox_settings (info@/submissions@ for BI).
      const silo = resolveSiloFromRequest(req);
      const { rows } = await pool.query<{ signature_html: string | null }>(
        `SELECT signature_html FROM shared_mailbox_settings
         WHERE LOWER(address)=LOWER($1) AND silo = $2 AND $3 = ANY(allowed_roles) LIMIT 1`,
        [fromLower, silo, role],
      );
      if (!rows.length) return res.status(403).json({ error: "from_not_allowed" });
      // BF_SERVER_BLOCK_v731 — each team mailbox carries its OWN signature.
      sharedSig = rows[0]?.signature_html ?? null;
      endpoint = `/users/${encodeURIComponent(from)}/sendMail`;
      sendingAsSelf = false;
    }
  }

  if (sendingAsSelf) {
    try {
      const sig = await personalSignatureHtml(userId, resolveSiloFromRequest(req)); // BF_SERVER_SILO_SIGNATURES_v1
      if (sig && typeof sig === "string" && sig.trim()) {
        bodyWithSig = `${bodyWithSig}<br/><br/>${sig}`;
      }
    } catch { /* user_settings may be missing — non-fatal */ }
  }

  // BF_SERVER_BLOCK_v731 — shared/team mailbox (info@/accounting@/submissions@)
  // sends use the mailbox's OWN signature, not the sending user's.
  if (!sendingAsSelf && sharedSig && sharedSig.trim()) {
    bodyWithSig = `${bodyWithSig}<br/><br/>${sharedSig}`;
  }

  // BF_SERVER_BLOCK_v645_INBOX_AND_SCREENSHOT_v1 — attachments passthrough.
  // Client sends [{ name, contentType, contentBytes }] where contentBytes is
  // raw base64 (no data: prefix). Graph wants @odata.type=fileAttachment.
  // Limited to ~3MB per attachment via Graph's inline-send limit; larger
  // files would need uploadSession (out of scope V1).
  const graphAttachments = (Array.isArray(attachments) ? attachments : [])
    .filter((a: any) => a && typeof a.name === "string" && typeof a.contentBytes === "string")
    .slice(0, 10)
    .map((a: any) => ({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: a.name,
      contentType: a.contentType || "application/octet-stream",
      contentBytes: a.contentBytes,
    }));

  // v693: attach collateral-library PDFs by id (server-fetched from blob storage).
  const collateralAttachments: any[] = [];
  if (Array.isArray(collateralIds) && collateralIds.length) {
    try {
      const silo = resolveSiloFromRequest(req);
      const store = getStorage();
      const cr = await pool.query(
        `SELECT id, name, content_type, blob_name FROM collateral_assets WHERE id = ANY($1::uuid[]) AND silo IN ('BF', $2)` /* BF_SERVER_BLOCK_v847_BI_COLLATERAL_ATTACH — match the list endpoint (silo IN ('BF',silo)); send was silo=$2 only, so BF-library collateral selected from the BI composer never attached */,
        [collateralIds.map(String).slice(0, 10), silo]
      );
      for (const row of cr.rows) {
        const obj = await store.get(row.blob_name);
        if (!obj) continue;
        // BF_SERVER_BLOCK_v851 — mail clients pick the open program by filename
        // extension. Collateral names are label-only ("BI - Lender - One pager")
        // with no extension, so Outlook prompts for a program. Append the blob's
        // extension to the attachment filename so it opens as a PDF.
        const blobName = String(row.blob_name || "");
        const blobExtMatch = blobName.match(/\.([a-zA-Z0-9]{1,5})$/);
        const blobExt = blobExtMatch ? blobExtMatch[1].toLowerCase() : "pdf";
        let fname = String(row.name || "attachment").trim();
        if (!/\.[a-zA-Z0-9]{1,5}$/.test(fname)) fname = `${fname}.${blobExt}`;
        collateralAttachments.push({ "@odata.type": "#microsoft.graph.fileAttachment", name: fname, contentType: row.content_type || "application/pdf", contentBytes: obj.buffer.toString("base64") });
      }
    } catch { /* collateral fetch is best-effort — never block the send */ }
  }
  const allAttachments = [...graphAttachments, ...collateralAttachments];
  // BF_SERVER_BLOCK_v513 - size check, then choose inline send or draft + upload.
  const totalAttachmentBytes = allAttachments.reduce((n: number, a: any) => n + base64Size(String(a.contentBytes ?? "")), 0);
  if (totalAttachmentBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
    return res.status(413).json({ error: "attachments_too_large", detail: "Attachments can total at most 25 MB per email." });
  }
  const useUploadPath = needsUploadPath(allAttachments as FileAttachment[]);

  // BF_SERVER_EMAIL_PIXEL_O365_v1 - open tracking for composer-sent 1:1 email. The
  // CRM-card send path already injects a pixel + pixel_token; this main composer route
  // did not, so opens never reached the timeline. Inject the same 1x1 pixel and thread
  // pixel_token through every crm_email_log insert so the v706 "Opened:" timeline entry
  // fires for composer-sent mail too.
  const pixelToken = randomUUID();
  const _pxBase = (process.env.SERVER_PUBLIC_URL ?? process.env.PUBLIC_SERVER_URL ?? "https://server.boreal.financial").replace(/\/+$/, "");
  bodyWithSig = `${bodyWithSig}<img src="${_pxBase}/api/track/email/${pixelToken}.gif" width="1" height="1" alt="" style="display:none;width:1px;height:1px;" />`;
  // BF_SERVER_SCHEDULED_EMAIL_STATUS_v1 - a scheduled email is logged with its scheduled send, so the contact shows
  // "Scheduled for ..." (with Cancel) instead of "Sent" until it actually goes.
  let schedLink: { id: string; at: Date } | null = null;
  const logEmail = (cid: string | null, coid: string | null, siloVal: string) =>
    pool.query(
      `INSERT INTO crm_email_log
         (from_address,to_addresses,cc_addresses,bcc_addresses,subject,body_html,
          owner_id,contact_id,company_id,silo,pixel_token,scheduled_email_id,scheduled_for)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [from || "", Array.isArray(to) ? to : [], Array.isArray(cc) ? cc : [], Array.isArray(bcc) ? bcc : [], mergedSubject, bodyWithSig, userId, cid, coid, siloVal, pixelToken,
       schedLink?.id ?? null, schedLink?.at ?? null],
    );
  const message: any = {
    internetMessageHeaders: [{ name: SENT_LOGGED_HEADER, value: "1" }],
    subject: mergedSubject,
    body: { contentType: "HTML", content: bodyWithSig },
    importance,
    ...(isReadReceiptRequested ? { isReadReceiptRequested: true } : {}),
    ...(isDeliveryReceiptRequested ? { isDeliveryReceiptRequested: true } : {}),
    toRecipients: to.map((a: string) => ({ emailAddress: { address: a } })),
    ccRecipients: cc.map((a: string) => ({ emailAddress: { address: a } })),
    bccRecipients: bcc.map((a: string) => ({ emailAddress: { address: a } })),
    ...(allAttachments.length && !useUploadPath ? { attachments: allAttachments } : {}), // BF_SERVER_BLOCK_v513
    ...(from ? { from: { emailAddress: { address: from } } } : {}),
  };

  // BF_SERVER_BLOCK_v705_SCHEDULED_SEND — park the fully-built message as a draft.
  if (scheduleAt) {
    if (!sendingAsSelf) return res.status(400).json({ error: "schedule_self_only", detail: "Scheduled send is only available from your own mailbox." });
    const when = new Date(scheduleAt);
    if (isNaN(when.getTime()) || when.getTime() <= Date.now()) return res.status(400).json({ error: "schedule_time_invalid" });
    const dr = await graph.fetch(`/me/messages`, { method: "POST", body: JSON.stringify(message) });
    if (!dr.ok) return res.status(502).json({ error: "schedule_draft_failed", detail: (await dr.text()).slice(0, 500) });
    const dj = await dr.json();
    if (useUploadPath) {
      // BF_SERVER_BLOCK_v513 - large attachments go on the scheduled draft too.
      const attErr = await attachToDraft(graph as GraphLike, `/me/messages/${encodeURIComponent(dj.id)}`, allAttachments as FileAttachment[]);
      if (attErr) {
        await graph.fetch(`/me/messages/${encodeURIComponent(dj.id)}`, { method: "DELETE" }).catch(() => undefined);
        return res.status(502).json({ error: "attachment_upload_failed", detail: attErr });
      }
    }
    const _scheduleSilo = resolveSiloFromRequest(req);
    const _se = await pool.query(
      `INSERT INTO scheduled_emails (user_id, draft_id, silo, subject, to_preview, send_at, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending') RETURNING id::text AS id`,
      [userId, dj.id, _scheduleSilo, mergedSubject, to.join(", "), when],
    );
    schedLink = { id: _se.rows[0].id, at: when };
    try {
      if (logContactId || logCompanyId) {
        await logEmail(logContactId, logCompanyId, _scheduleSilo);
      } else {
        const _recips = Array.from(new Set([...(Array.isArray(to) ? to : []), ...(Array.isArray(cc) ? cc : [])]
          .map((a: any) => String(a || "").trim().toLowerCase()).filter(Boolean)));
        if (_recips.length) {
          const _m = await pool.query(
            `SELECT id FROM contacts WHERE silo = $1 AND (lower(email) = ANY($2::text[]) OR lower(secondary_email) = ANY($2::text[]))`, // BF_SERVER_SECONDARY_MATCH_v1
            [_scheduleSilo, _recips],
          );
          for (const _row of _m.rows) {
            await logEmail(_row.id, null, _scheduleSilo);
          }
        }
      }
    } catch (_e) { console.error("[crm_email_log] scheduled-send logging failed:", _e); }
    return res.json({ ok: true, scheduled: true, sendAt: when.toISOString() });
  }

  // BF_SERVER_SENDMAIL_ITEMNOTFOUND_RETRY_v1
  // A mailbox converted from a licensed user mailbox to a shared mailbox can end
  // up with a Sent Items folder Graph cannot write to, even though the mailbox is
  // otherwise healthy and sends fine from OWA. Graph then fails the whole
  // sendMail with ErrorItemNotFound ("The specified object was not found in the
  // store.") because of the saveToSentItems copy, not the delivery itself.
  // Retry once without the Sent Items copy so the mail still goes out.
  // BF_SERVER_BLOCK_v513 - large attachments: draft in the sending mailbox, attach,
  // then send the draft (Graph files it in Sent Items).
  if (useUploadPath) {
    const base = endpoint.replace(/\/sendMail$/, "");
    const draftRes = await graph.fetch(`${base}/messages`, { method: "POST", body: JSON.stringify(message) });
    if (!draftRes.ok) {
      const d = (await draftRes.text()).slice(0, 500);
      return res.status(502).json({
        error: "graph_draft_failed",
        detail: base === "/me" ? d : `Large attachments could not be staged in ${from}. Send from your own mailbox or use files under 3 MB. ${d}`,
      });
    }
    const draftId = String(((await draftRes.json()) as { id?: string })?.id ?? "");
    const msgPath = `${base}/messages/${encodeURIComponent(draftId)}`;
    const attErr = await attachToDraft(graph as GraphLike, msgPath, allAttachments as FileAttachment[]);
    if (attErr) {
      await graph.fetch(msgPath, { method: "DELETE" }).catch(() => undefined);
      return res.status(502).json({ error: "attachment_upload_failed", detail: attErr });
    }
    const sendRes = await graph.fetch(`${msgPath}/send`, { method: "POST" });
    if (!sendRes.ok) return res.status(502).json({ error: "graph_send_failed", detail: (await sendRes.text()).slice(0, 500) });
  }

  let send: Response | null = useUploadPath ? null : await graph.fetch(endpoint, {
    method: "POST",
    body: JSON.stringify({ message, saveToSentItems: true }),
  });

  if (send && !send.ok) {
    const firstDetail = (await send.text()).slice(0, 500);
    if (firstDetail.includes("ErrorItemNotFound")) {
      send = await graph.fetch(endpoint, {
        method: "POST",
        body: JSON.stringify({ message, saveToSentItems: false }),
      });
      if (!send.ok) {
        return res.status(502).json({ error: "graph_send_failed", detail: (await send.text()).slice(0, 500) });
      }
    } else {
      return res.status(502).json({ error: "graph_send_failed", detail: firstDetail });
    }
  }

  // BF_SERVER_BLOCK_v733 — channel-level email logging. Resolve the CRM
  // contact(s) by recipient email and write crm_email_log, so a sent email
  // lands on the contact timeline regardless of where it was composed
  // (Inbox or a CRM card). No UI hint required.
  try {
    const _silo = resolveSiloFromRequest(req);
    // BF_SERVER_BLOCK_v848_EMAIL_LOG_FK_GUARD — logContactId/logCompanyId may be a
    // bi_contacts/bi id (BI card sends through this BF route). crm_email_log has a
    // FK to BF's contacts/companies, so a BI id throws crm_email_log_contact_id_fkey
    // and aborts logging. Null any id that doesn't exist in BF before inserting.
    let _safeContactId: string | null = logContactId;
    let _safeCompanyId: string | null = logCompanyId;
    if (_safeContactId) {
      const _c = await pool.query(`SELECT 1 FROM contacts WHERE id = $1 LIMIT 1`, [_safeContactId]).catch((err: any) => { console.warn("[silent-query] routes/o365.ts", { message: err?.message }); return { rows: [] as any[] }; });
      if (!_c.rows[0]) _safeContactId = null;
    }
    if (_safeCompanyId) {
      const _co = await pool.query(`SELECT 1 FROM companies WHERE id = $1 LIMIT 1`, [_safeCompanyId]).catch((err: any) => { console.warn("[silent-query] routes/o365.ts", { message: err?.message }); return { rows: [] as any[] }; });
      if (!_co.rows[0]) _safeCompanyId = null;
    }
    if (_safeContactId || _safeCompanyId) {
      await logEmail(_safeContactId, _safeCompanyId, _silo);
      if (logContactId) void bumpBiOutreachToContacted(logContactId); // BF_SERVER_BLOCK_v344_BI_OUTREACH_AUTOADVANCE_v1
    } else if (logContactId || logCompanyId) {
      if (logContactId) void bumpBiOutreachToContacted(logContactId);
    } else {
      const _recips = Array.from(new Set([...(Array.isArray(to) ? to : []), ...(Array.isArray(cc) ? cc : [])]
        .map((a: any) => String(a || "").trim().toLowerCase()).filter(Boolean)));
      if (_recips.length) {
        const _m = await pool.query(
          // BF_SERVER_SECONDARY_MATCH_v1 - match secondary_email too, and treat both addresses as
          // "matched" so a secondary-address recipient does not get auto-created as a duplicate.
          `SELECT id, lower(email) AS email, lower(secondary_email) AS secondary_email FROM contacts WHERE silo = $1 AND (lower(email) = ANY($2::text[]) OR lower(secondary_email) = ANY($2::text[]))`,
          [_silo, _recips],
        );
        const _matched = new Set(_m.rows.flatMap((r: any) => [String(r.email ?? ""), String(r.secondary_email ?? "")]).filter(Boolean));
        for (const _row of _m.rows) {
          await logEmail(_row.id, null, _silo);
        }
        // BF_SERVER_EMAIL_AUTOCREATE_CONTACT_v1 - emailing someone from the
        // Inbox who has no CRM contact previously logged NOTHING and created
        // NOTHING, so the exchange was invisible in CRM. Create a lead contact
        // for each unknown external recipient, then log the email to it.
        // Internal boreal addresses are skipped.
        for (const _addr of _recips) {
          if (_matched.has(_addr)) continue;
          if (/@boreal\.(financial|insure)$/i.test(_addr)) continue;
          const _local = String(_addr.split("@")[0] ?? _addr);
          const _guessName =
            _local.replace(/[._-]+/g, " ").replace(/[0-9]+/g, " ").trim().replace(/\s+/g, " ")
              .split(" ").map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ").trim() || _addr;
          try {
            const _created = await pool.query(
              `INSERT INTO contacts (id, company_id, name, email, phone, status, silo, lead_status, tags, lifecycle_stage, created_at, updated_at)
               VALUES (gen_random_uuid(), NULL, $1, $2, NULL, 'active', $3, 'New', ARRAY['email']::text[], 'lead', now(), now())
               RETURNING id`,
              [_guessName, _addr, _silo],
            );
            if (_created.rows[0]?.id) await logEmail(_created.rows[0].id, null, _silo);
          } catch (_ce) { console.warn("[crm_email_log] auto-create contact failed", _addr, _ce); }
        }
      }
    }
  } catch (_e) { console.error("[crm_email_log] immediate-send logging failed:", _e); }

  res.json({ ok: true });
}));

// BF_SERVER_BLOCK_v703_O365_DRAFTS — real Outlook drafts via Graph /me/messages.
// Create/update, list, fetch one, delete. Merge tokens + signature are NOT
// applied here on purpose: a draft holds the raw work-in-progress, and tokens
// resolve when it is finally sent through /mail/send.
function buildDraftMessage(raw: any) {
  const norm = (xs: any) => (Array.isArray(xs) ? xs : []).map((a: string) => ({ emailAddress: { address: String(a) } }));
  const importance = ["low", "normal", "high"].includes(String(raw?.importance)) ? String(raw.importance) : "normal";
  const msg: any = {
    subject: String(raw?.subject ?? ""),
    body: { contentType: "HTML", content: String(raw?.body_html ?? "") },
    toRecipients: norm(raw?.to),
    ccRecipients: norm(raw?.cc),
    bccRecipients: norm(raw?.bcc),
    importance,
  };
  if (raw?.isReadReceiptRequested === true) msg.isReadReceiptRequested = true;
  if (raw?.isDeliveryReceiptRequested === true) msg.isDeliveryReceiptRequested = true;
  return msg;
}

router.post("/mail/draft", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const draftId = req.body?.draftId ? String(req.body.draftId) : null;
  const msg = buildDraftMessage(req.body ?? {});
  const r = draftId
    ? await graph.fetch(`/me/messages/${encodeURIComponent(draftId)}`, { method: "PATCH", body: JSON.stringify(msg) })
    : await graph.fetch(`/me/messages`, { method: "POST", body: JSON.stringify(msg) });
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 500);
    // eslint-disable-next-line no-console
    console.error("o365_draft_failed", { status: r.status, detail });
    const mapped = draftErrorResponse(r.status, detail); // BF_SERVER_DRAFT_NOT_FOUND_v1
    return res.status(mapped.httpStatus).json(mapped.body);
  }
  const j = await r.json();
  res.json({ id: j.id ?? draftId });
}));

router.get("/mail/drafts", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const r = await graph.fetch(`/me/mailFolders/drafts/messages?$top=25&$select=id,subject,bodyPreview,toRecipients,lastModifiedDateTime&$orderby=lastModifiedDateTime desc`);
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 500);
    // eslint-disable-next-line no-console
    console.error("o365_drafts_failed", { status: r.status, detail });
    if (r.status === 401 || r.status === 403) return res.status(412).json({ error: "o365_insufficient_scope", detail });
    return res.status(502).json({ error: "graph_drafts_failed", detail });
  }
  const j = await r.json();
  const items = (j.value ?? []).map((m: any) => ({
    id: m.id,
    subject: m.subject ?? "(no subject)",
    preview: m.bodyPreview ?? "",
    to: (m.toRecipients ?? []).map((x: any) => x?.emailAddress?.address).filter(Boolean),
    lastModified: m.lastModifiedDateTime ?? null,
  }));
  res.json({ items });
}));

router.get("/mail/draft/:id", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const r = await graph.fetch(`/me/messages/${encodeURIComponent(req.params.id)}?$select=id,subject,body,toRecipients,ccRecipients,bccRecipients,importance`);
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 500);
    // eslint-disable-next-line no-console
    console.error("o365_draft_failed", { status: r.status, detail });
    const mapped = draftErrorResponse(r.status, detail); // BF_SERVER_DRAFT_NOT_FOUND_v1
    return res.status(mapped.httpStatus).json(mapped.body);
  }
  const m = await r.json();
  const addrs = (xs: any) => (xs ?? []).map((x: any) => x?.emailAddress?.address).filter(Boolean);
  res.json({
    id: m.id,
    subject: m.subject ?? "",
    body_html: m.body?.content ?? "",
    to: addrs(m.toRecipients),
    cc: addrs(m.ccRecipients),
    bcc: addrs(m.bccRecipients),
    importance: m.importance ?? "normal",
  });
}));

router.delete("/mail/draft/:id", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const r = await graph.fetch(`/me/messages/${encodeURIComponent(req.params.id)}`, { method: "DELETE" });
  if (!r.ok && r.status !== 404) return res.status(502).json({ error: "graph_draft_delete_failed", detail: (await r.text()).slice(0, 500) });
  res.json({ ok: true });
}));

// BF_SERVER_BLOCK_v705_SCHEDULED_SEND — list + cancel a user's pending scheduled sends.
router.get("/mail/scheduled", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const { rows } = await pool.query(
    `SELECT id, subject, to_preview, send_at, status, silo FROM scheduled_emails WHERE user_id = $1 AND status = 'pending' ORDER BY send_at ASC`,
    [userId],
  );
  res.json({ items: rows });
}));

router.delete("/mail/scheduled/:id", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const cur = await pool.query(`SELECT draft_id FROM scheduled_emails WHERE id = $1 AND user_id = $2 AND status = 'pending' LIMIT 1`, [req.params.id, userId]);
  if (!cur.rows.length) return res.status(404).json({ error: "not_found" });
  await pool.query(`UPDATE scheduled_emails SET status = 'canceled' WHERE id = $1 AND user_id = $2`, [req.params.id, userId]);
  // BF_SERVER_SCHEDULED_EMAIL_STATUS_v1 - it never went out, so it leaves the contact's timeline.
  await pool.query(`DELETE FROM crm_email_log WHERE scheduled_email_id = $1`, [req.params.id]);
  try { const graph = await getGraphForUser(pool, userId); if (graph) await graph.fetch(`/me/messages/${encodeURIComponent(cur.rows[0].draft_id)}`, { method: "DELETE" }); } catch { /* non-fatal */ }
  res.json({ ok: true });
}));

// v635_signature_route: GET/PUT for the saved HTML signature.
router.get("/me/signature", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  // BF_SERVER_SILO_SIGNATURES_v1 - the signature for the business the request is in (X-Silo).
  const silo = resolveSiloFromRequest(req);
  const html = await personalSignatureHtml(userId, silo).catch((err: any) => { console.warn("[silent-query] routes/o365.ts", { message: err?.message }); return ""; });
  res.json({ signatureHtml: html, silo });
}));
router.put("/me/signature", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const html = String(req.body?.signatureHtml ?? "").slice(0, 20000); // cap at 20KB
  await savePersonalSignatureHtml(userId, resolveSiloFromRequest(req), html); // BF_SERVER_SILO_SIGNATURES_v1
  res.json({ ok: true });
}));

// v693: per-user booking/meeting link (used by template meeting button).
router.get("/me/booking-url", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const r = await pool.query<{ booking_url: string | null }>(
    `SELECT booking_url FROM user_settings WHERE user_id = $1 LIMIT 1`, [userId]
  ).catch((err: any) => { console.warn("[silent-query] routes/o365.ts", { message: err?.message }); return { rows: [] as any[] }; });
  res.json({ bookingUrl: r.rows[0]?.booking_url ?? "" });
}));
router.put("/me/booking-url", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const url = String(req.body?.bookingUrl ?? "").slice(0, 1000);
  await pool.query(
    `INSERT INTO user_settings (user_id, booking_url, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET booking_url = EXCLUDED.booking_url, updated_at = now()`,
    [userId, url]
  );
  res.json({ ok: true, bookingUrl: url });
}));

// BF_SERVER_BLOCK_v731 — manage per-team-mailbox signatures (Admin only).
router.get("/shared-mailbox-signatures", safeHandler(async (req: any, res: any) => {
  const role = String(req.user?.role ?? "").toLowerCase();
  if (role !== "admin") return res.status(403).json({ error: "admin_only" });
  const silo = resolveSiloFromRequest(req);
  const { rows } = await pool.query(
    `SELECT address, display_name, signature_html
       FROM shared_mailbox_settings WHERE silo = $1 ORDER BY address ASC`,
    [silo],
  );
  res.json({ items: rows });
}));

router.put("/shared-mailbox-signatures", safeHandler(async (req: any, res: any) => {
  const role = String(req.user?.role ?? "").toLowerCase();
  if (role !== "admin") return res.status(403).json({ error: "admin_only" });
  const silo = resolveSiloFromRequest(req);
  const address = String(req.body?.address ?? "").trim();
  const signatureHtml = String(req.body?.signatureHtml ?? "").slice(0, 20000);
  if (!address) return res.status(400).json({ error: "address_required" });
  const r = await pool.query(
    `UPDATE shared_mailbox_settings SET signature_html = $3
      WHERE LOWER(address) = LOWER($1) AND silo = $2`,
    [address, silo, signatureHtml],
  );
  if (!r.rowCount) return res.status(404).json({ error: "mailbox_not_found" });
  res.json({ ok: true });
}));

// BF_SERVER_BLOCK_v_MAIL_CATEGORIES_v1 - Outlook category (color-label) support.
// Setting a message's categories needs Mail.ReadWrite (already granted). Listing
// the mailbox master categories needs MailboxSettings.Read; when that scope is not
// present we fall back to the standard Outlook preset colours so tagging still works.
const PRESET_MAIL_CATEGORIES = [
  { displayName: "Red category", color: "preset0" },
  { displayName: "Orange category", color: "preset1" },
  { displayName: "Yellow category", color: "preset3" },
  { displayName: "Green category", color: "preset4" },
  { displayName: "Blue category", color: "preset7" },
  { displayName: "Purple category", color: "preset9" },
];

router.get("/mail/categories", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const mb = typeof req.query.mailbox === "string" && req.query.mailbox
    ? `/users/${encodeURIComponent(req.query.mailbox)}` : "/me";
  try {
    const r = await graph.fetch(`${mb}/outlook/masterCategories`);
    if (r.ok) {
      const j = await r.json();
      const cats = (j.value ?? []).map((c: any) => ({ displayName: c.displayName, color: c.color }));
      return res.json({ categories: cats.length ? cats : PRESET_MAIL_CATEGORIES, source: "graph" });
    }
  } catch { /* fall through to presets */ }
  res.json({ categories: PRESET_MAIL_CATEGORIES, source: "preset" });
}));

router.patch("/mail/messages/:id/categories", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const cats: string[] = Array.isArray(req.body?.categories)
    ? req.body.categories.filter((c: any) => typeof c === "string").slice(0, 25) : [];
  const mb = typeof req.body?.mailbox === "string" && req.body.mailbox
    ? `/users/${encodeURIComponent(req.body.mailbox)}` : "/me";
  const r = await graph.fetch(`${mb}/messages/${encodeURIComponent(req.params.id)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ categories: cats }),
  });
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 500);
    if (r.status === 401 || r.status === 403) return res.status(412).json({ error: "o365_insufficient_scope", detail });
    return res.status(502).json({ error: "graph_set_categories_failed", detail });
  }
  res.json({ ok: true, categories: cats });
}));

// BF_SERVER_BLOCK_v_MAILBOX_SETTINGS_v1 - read mailbox settings + set out-of-office
// auto-reply (needs MailboxSettings.ReadWrite).
router.get("/mail/mailbox-settings", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const r = await graph.fetch("/me/mailboxSettings");
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 500);
    if (r.status === 401 || r.status === 403) return res.status(412).json({ error: "o365_insufficient_scope", detail });
    return res.status(502).json({ error: "graph_mailbox_settings_failed", detail });
  }
  // BF_SERVER_v864_OOO_UNTIL - also return Boreal's own out-of-office window, so the portal can show "Active until".
  const settings: any = await r.json();
  res.json({ ...(settings && typeof settings === "object" ? settings : {}), borealOutOfOffice: await readBorealOutOfOffice(String(userId)) });
}));

router.patch("/mail/out-of-office", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  // BF_SERVER_v864_OOO_UNTIL - "Active until" a day: on now, off at the end of that day in the user's zone.
  const b = req.body ?? {};
  const plan = planOutOfOffice(b);
  if (isPlanError(plan)) return res.status(400).json(plan);
  const { status, auto } = plan;
  const r = await graph.fetch("/me/mailboxSettings", {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ automaticRepliesSetting: auto }),
  });
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 500);
    if (r.status === 401 || r.status === 403) return res.status(412).json({ error: "o365_insufficient_scope", detail });
    return res.status(502).json({ error: "graph_set_oof_failed", detail });
  }
  await recordBorealOutOfOffice(String(userId), plan, b.timeZone);
  res.json({ ok: true, status, from: plan.from ? plan.from.toISOString() : null, until: plan.until ? plan.until.toISOString() : null });
}));

// BF_SERVER_BLOCK_v_PRESENCE_v1 - the signed-in user's Teams presence (needs Presence.Read).
router.get("/presence", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(200).json({ connected: false });
  try {
    const r = await graph.fetch("/me/presence");
    if (!r.ok) {
      return res.status(200).json({ connected: true, error: r.status === 401 || r.status === 403 ? "insufficient_scope" : "graph_failed" });
    }
    const j: any = await r.json();
    res.status(200).json({ connected: true, availability: j.availability ?? null, activity: j.activity ?? null });
  } catch {
    res.status(200).json({ connected: true, error: "graph_failed" });
  }
}));

// BF_SERVER_BLOCK_v_FILES_v1 - OneDrive/SharePoint files (needs Files.ReadWrite).
function mapDriveItem(i: any) {
  return { id: i.id, name: i.name, webUrl: i.webUrl, size: i.size ?? null,
    lastModified: i.lastModifiedDateTime ?? null, isFolder: !!i.folder };
}
router.get("/files/recent", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const r = await graph.fetch("/me/drive/recent?$top=25");
  if (!r.ok) { const d=(await r.text()).slice(0,400); if(r.status===401||r.status===403) return res.status(412).json({error:"o365_insufficient_scope",detail:d}); return res.status(502).json({error:"graph_files_failed",detail:d}); }
  const j: any = await r.json();
  res.json({ files: (j.value ?? []).map(mapDriveItem) });
}));
router.get("/files/search", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const q = String(req.query.q ?? "").trim();
  if (!q) return res.status(400).json({ error: "q required" });
  const r = await graph.fetch(`/me/drive/root/search(q='${encodeURIComponent(q)}')?$top=25`);
  if (!r.ok) { const d=(await r.text()).slice(0,400); if(r.status===401||r.status===403) return res.status(412).json({error:"o365_insufficient_scope",detail:d}); return res.status(502).json({error:"graph_files_failed",detail:d}); }
  const j: any = await r.json();
  res.json({ files: (j.value ?? []).map(mapDriveItem) });
}));
router.post("/files/:id/link", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const r = await graph.fetch(`/me/drive/items/${encodeURIComponent(req.params.id)}/createLink`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "view", scope: "organization" }),
  });
  if (!r.ok) { const d=(await r.text()).slice(0,400); if(r.status===401||r.status===403) return res.status(412).json({error:"o365_insufficient_scope",detail:d}); return res.status(502).json({error:"graph_link_failed",detail:d}); }
  const j: any = await r.json();
  res.json({ link: j.link?.webUrl ?? null });
}));

// BF_SERVER_CONTACT_ONEDRIVE_v1 - create/open a per-contact OneDrive folder (BF only) and list
// its files. The folder lives in the acting user's OneDrive under "Boreal CRM"; an organization
// edit link is stored so any staff member (e.g. Andrew) can open it and list its files.
router.post("/contacts/:id/folder", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const contactId = String(req.params.id ?? "").trim();
  const cr = await pool.query(
    `SELECT id, name, onedrive_folder_url FROM contacts WHERE id = $1::uuid AND silo = 'BF'`,
    [contactId],
  );
  if (cr.rowCount === 0) return res.status(404).json({ error: "contact_not_found" });
  const contact: any = cr.rows[0];
  if (contact.onedrive_folder_url) return res.json({ ok: true, url: contact.onedrive_folder_url, created: false });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const safeName = String(contact.name || "Contact").replace(/[<>:"/\\|?*]/g, "-").slice(0, 80);
  const folderName = `${safeName} (${contactId.slice(0, 8)})`;
  await graph.fetch("/me/drive/root/children", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Boreal CRM", folder: {}, "@microsoft.graph.conflictBehavior": "fail" }),
  }).catch(() => undefined);
  const r = await graph.fetch("/me/drive/root:/Boreal CRM:/children", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: folderName, folder: {}, "@microsoft.graph.conflictBehavior": "rename" }),
  });
  if (!r.ok) { const d = (await r.text()).slice(0, 400); if (r.status === 401 || r.status === 403) return res.status(412).json({ error: "o365_insufficient_scope", detail: d }); return res.status(502).json({ error: "graph_folder_failed", detail: d }); }
  const item: any = await r.json();
  const lr = await graph.fetch(`/me/drive/items/${encodeURIComponent(item.id)}/createLink`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "edit", scope: "organization" }),
  });
  const linkJson: any = lr.ok ? await lr.json() : {};
  const shareUrl = linkJson?.link?.webUrl ?? item.webUrl ?? null;
  await pool.query(
    `UPDATE contacts SET onedrive_folder_id = $2, onedrive_drive_id = $3, onedrive_folder_url = $4 WHERE id = $1::uuid`,
    [contactId, item.id, item.parentReference?.driveId ?? null, shareUrl],
  );
  res.json({ ok: true, url: shareUrl, created: true });
}));

router.get("/contacts/:id/folder/files", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const contactId = String(req.params.id ?? "").trim();
  const cr = await pool.query(
    `SELECT onedrive_folder_url FROM contacts WHERE id = $1::uuid AND silo = 'BF'`,
    [contactId],
  );
  const shareUrl: string | null = cr.rows[0]?.onedrive_folder_url ?? null;
  if (!shareUrl) return res.json({ hasFolder: false, files: [] });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const b64 = Buffer.from(shareUrl).toString("base64").replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
  const r = await graph.fetch(`/shares/u!${b64}/driveItem/children?$top=100`);
  if (!r.ok) { const d = (await r.text()).slice(0, 400); if (r.status === 401 || r.status === 403) return res.status(412).json({ error: "o365_insufficient_scope", detail: d }); return res.status(502).json({ error: "graph_files_failed", detail: d }); }
  const j: any = await r.json();
  res.json({ hasFolder: true, url: shareUrl, files: (j.value ?? []).map(mapDriveItem) });
}));

// BF_SERVER_STAFF_LIBRARY_v776 - one company-wide "Boreal Staff Library" OneDrive folder (with
// "Lender Forms" and "Read This"), shared with everyone in the organization. It lives in the
// OneDrive of whoever creates it; any staff member can browse it and share its files in Team chat.
const LIBRARY_NAME = "Boreal Staff Library";
const LIBRARY_SUBFOLDERS = ["Lender Forms", "Read This"];
function shareId(url: string): string {
  return "u!" + Buffer.from(url).toString("base64").replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
}
async function libraryRow(): Promise<{ drive_id: string | null; item_id: string; share_url: string } | null> {
  const r = await pool.query("SELECT drive_id, item_id, share_url FROM staff_library WHERE id = 1");
  return r.rows[0] ?? null;
}
router.post("/library/ensure", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const existing = await libraryRow();
  if (existing) return res.json({ ok: true, created: false, url: existing.share_url });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const json = { "Content-Type": "application/json" };
  let r = await graph.fetch("/me/drive/root/children", { method: "POST", headers: json, body: JSON.stringify({ name: LIBRARY_NAME, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }) });
  if (r.status === 409) r = await graph.fetch("/me/drive/root:/" + encodeURIComponent(LIBRARY_NAME));
  if (!r.ok) { const d = (await r.text()).slice(0, 400); return res.status(r.status === 401 || r.status === 403 ? 412 : 502).json({ error: "library_create_failed", detail: d }); }
  const folder: any = await r.json();
  for (const name of LIBRARY_SUBFOLDERS) {
    const s = await graph.fetch("/me/drive/items/" + encodeURIComponent(folder.id) + "/children", { method: "POST", headers: json, body: JSON.stringify({ name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }) });
    if (!s.ok && s.status !== 409) console.warn("[staff-library] subfolder failed", { name, status: s.status });
  }
  const lr = await graph.fetch("/me/drive/items/" + encodeURIComponent(folder.id) + "/createLink", { method: "POST", headers: json, body: JSON.stringify({ type: "edit", scope: "organization" }) });
  if (!lr.ok) { const d = (await lr.text()).slice(0, 400); return res.status(502).json({ error: "library_link_failed", detail: d }); }
  const url: string = ((await lr.json()) as any)?.link?.webUrl;
  await pool.query(
    "INSERT INTO staff_library (id, drive_id, item_id, share_url, created_by) VALUES (1, $1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET drive_id = EXCLUDED.drive_id, item_id = EXCLUDED.item_id, share_url = EXCLUDED.share_url, created_by = EXCLUDED.created_by",
    [folder.parentReference?.driveId ?? null, folder.id, url, String(userId)],
  );
  res.json({ ok: true, created: true, url });
}));
// GET /api/o365/library?item=<folder id>  - the library's files (or a sub-folder's).
router.get("/library", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const lib = await libraryRow();
  if (!lib) return res.json({ configured: false, items: [] });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected", url: lib.share_url });
  const item = typeof req.query?.item === "string" && /^[A-Za-z0-9!_.-]{1,200}$/.test(req.query.item) ? req.query.item : null;
  const sid = shareId(lib.share_url);
  // BF_SERVER_v810_LIBRARY_PLUS - thumbnails, file type, size and who changed it last; the recycle bin folder is hidden.
  const q = "/children?$top=200&$expand=thumbnails";
  let r = await graph.fetch(item ? "/shares/" + sid + "/items/" + encodeURIComponent(item) + q : "/shares/" + sid + "/driveItem" + q);
  if (!r.ok && item && lib.drive_id) r = await graph.fetch("/drives/" + encodeURIComponent(lib.drive_id) + "/items/" + encodeURIComponent(item) + q);
  if (!r.ok) { const d = (await r.text()).slice(0, 400); return res.status(r.status === 401 || r.status === 403 ? 412 : 502).json({ error: "library_list_failed", detail: d, url: lib.share_url }); }
  const j: any = await r.json();
  const { mapLibraryItem, sortItems } = await import("../modules/library/libraryGraph.js");
  const { TRASH_FOLDER_NAME } = await import("../modules/library/library.repo.js");
  const items = (j.value ?? []).filter((i: any) => !(i?.folder && i?.name === TRASH_FOLDER_NAME && !item)).map(mapLibraryItem);
  res.json({ configured: true, url: lib.share_url, rootId: lib.item_id, items: sortItems(items) });
}));

// BF_SERVER_LIBRARY_UPLOAD_v777 - upload files and make folders in the Staff Library from the portal's Library page.
// The caller's own Microsoft sign-in is used. Redeeming the organization link first gives a staff member who is not
// the library's owner lasting access, so they can write into it.
export const LIBRARY_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export function cleanLibraryName(raw: unknown): string {
  return String(raw ?? "").replace(/[\\/:*?"<>|#%]/g, " ").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/g, "").slice(0, 150);
}
async function libraryTarget(graph: any, lib: { drive_id: string | null; item_id: string; share_url: string }, folderId: string | null) {
  await graph.fetch("/shares/" + shareId(lib.share_url) + "/driveItem?$select=id", { headers: { Prefer: "redeemSharingLink" } }).catch((err: unknown) => console.warn("[staff-library] redeem failed", err instanceof Error ? err.message : String(err)));
  return { driveId: lib.drive_id, parentId: folderId && /^[A-Za-z0-9!_.-]{1,200}$/.test(folderId) ? folderId : lib.item_id };
}
// BF_SERVER_v810_LIBRARY_PLUS - uploads and new folders show in the library's Activity and Recent.
async function logLibraryAdd(req: any, item: any, action: "uploaded" | "created_folder"): Promise<void> {
  const { logActivity } = await import("../modules/library/library.repo.js");
  const { actorOf } = await import("./staffLibraryPlus.js");
  const a = actorOf(req);
  if (item?.id) await logActivity({ itemId: String(item.id), itemName: String(item.name ?? ""), isFolder: action === "created_folder", action, actorId: a.id, actorName: a.name });
}
router.post("/library/upload", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const lib = await libraryRow();
  if (!lib || !lib.drive_id) return res.status(409).json({ error: "library_missing", message: "Create the Staff Library first." });
  const name = cleanLibraryName(req.body?.name);
  if (!name) return res.status(400).json({ error: "name_required", message: "The file needs a name." });
  const b64 = String(req.body?.contentBase64 ?? "").replace(/^data:[^,]*,/, "");
  const content = Buffer.from(b64, "base64");
  if (!content.length) return res.status(400).json({ error: "empty_file", message: "The file is empty." });
  if (content.length > LIBRARY_MAX_UPLOAD_BYTES) return res.status(413).json({ error: "too_large", message: "Files up to 25 MB. Upload bigger files in OneDrive." });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const t = await libraryTarget(graph, lib, typeof req.body?.folderId === "string" ? req.body.folderId : null);
  const base = "/drives/" + encodeURIComponent(t.driveId as string) + "/items/" + encodeURIComponent(t.parentId) + ":/" + encodeURIComponent(name) + ":";
  const s = await graph.fetch(base + "/createUploadSession", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "rename" } }) });
  if (!s.ok) { const d = (await s.text()).slice(0, 400); return res.status(s.status === 401 || s.status === 403 ? 412 : 502).json({ error: "upload_failed", detail: d }); }
  const uploadUrl: string = ((await s.json()) as any)?.uploadUrl;
  const put = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Length": String(content.length), "Content-Range": "bytes 0-" + (content.length - 1) + "/" + content.length }, body: content });
  if (!put.ok) { const d = (await put.text()).slice(0, 400); return res.status(502).json({ error: "upload_failed", detail: d }); }
  const item: any = await put.json();
  await logLibraryAdd(req, item, "uploaded");
  res.json({ ok: true, item: mapDriveItem(item) });
}));
// BF_SERVER_LIBRARY_BIG_UPLOAD_v790 - files up to 200 MB. The portal asks for a OneDrive upload session, then sends
// the file in 5 MB pieces; each piece is passed straight on to OneDrive, so nothing large is ever held in memory.
export const LIBRARY_MAX_BIG_UPLOAD_BYTES = 200 * 1024 * 1024;
export const LIBRARY_CHUNK_BYTES = 16 * 320 * 1024; // 5 MiB - OneDrive wants pieces in multiples of 320 KiB
export function isOneDriveUploadUrl(raw: unknown): boolean {
  try {
    const u = new URL(String(raw ?? ""));
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return [".sharepoint.com", ".1drv.com", ".onedrive.com", ".live.com", ".microsoft.com"].some((s) => h.endsWith(s));
  } catch { return false; }
}
router.post("/library/upload-session", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const lib = await libraryRow();
  if (!lib || !lib.drive_id) return res.status(409).json({ error: "library_missing", message: "Create the Staff Library first." });
  const name = cleanLibraryName(req.body?.name);
  if (!name) return res.status(400).json({ error: "name_required", message: "The file needs a name." });
  const size = Number(req.body?.size);
  if (!Number.isFinite(size) || size <= 0) return res.status(400).json({ error: "empty_file", message: "The file is empty." });
  if (size > LIBRARY_MAX_BIG_UPLOAD_BYTES) return res.status(413).json({ error: "too_large", message: "Files up to 200 MB. Upload bigger files in OneDrive." });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const t = await libraryTarget(graph, lib, typeof req.body?.folderId === "string" ? req.body.folderId : null);
  const base = "/drives/" + encodeURIComponent(t.driveId as string) + "/items/" + encodeURIComponent(t.parentId) + ":/" + encodeURIComponent(name) + ":";
  const s = await graph.fetch(base + "/createUploadSession", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "rename" } }) });
  if (!s.ok) { const d = (await s.text()).slice(0, 400); return res.status(s.status === 401 || s.status === 403 ? 412 : 502).json({ error: "upload_failed", detail: d }); }
  const uploadUrl: string = ((await s.json()) as any)?.uploadUrl;
  if (!isOneDriveUploadUrl(uploadUrl)) return res.status(502).json({ error: "upload_failed", detail: "OneDrive did not return an upload address." });
  res.json({ ok: true, uploadUrl, chunkBytes: LIBRARY_CHUNK_BYTES, maxBytes: LIBRARY_MAX_BIG_UPLOAD_BYTES });
}));
router.post("/library/upload-chunk", express.raw({ type: "application/octet-stream", limit: "12mb" }), safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const uploadUrl = String(req.headers["x-upload-url"] ?? "");
  if (!isOneDriveUploadUrl(uploadUrl)) return res.status(400).json({ error: "bad_upload_url" });
  const start = Number(req.headers["x-chunk-start"]);
  const total = Number(req.headers["x-total-size"]);
  const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!body.length || !Number.isInteger(start) || start < 0 || !Number.isInteger(total) || total > LIBRARY_MAX_BIG_UPLOAD_BYTES || start + body.length > total) {
    return res.status(400).json({ error: "bad_chunk" });
  }
  const end = start + body.length - 1;
  const put = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Length": String(body.length), "Content-Range": "bytes " + start + "-" + end + "/" + total }, body: new Uint8Array(body) });
  if (put.status === 202) return res.json({ ok: true, done: false, next: end + 1 });
  if (put.status === 200 || put.status === 201) { const done: any = await put.json(); await logLibraryAdd(req, done, "uploaded"); return res.json({ ok: true, done: true, item: mapDriveItem(done) }); }
  const d = (await put.text()).slice(0, 400);
  console.warn("[staff-library] chunk upload failed", { status: put.status, start, total });
  return res.status(502).json({ error: "upload_failed", detail: d });
}));
router.post("/library/folder", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const lib = await libraryRow();
  if (!lib || !lib.drive_id) return res.status(409).json({ error: "library_missing", message: "Create the Staff Library first." });
  const name = cleanLibraryName(req.body?.name);
  if (!name) return res.status(400).json({ error: "name_required", message: "Give the folder a name." });
  const graph = await getGraphForUser(pool, userId);
  if (!graph) return res.status(412).json({ error: "o365_not_connected" });
  const t = await libraryTarget(graph, lib, typeof req.body?.folderId === "string" ? req.body.folderId : null);
  const r = await graph.fetch("/drives/" + encodeURIComponent(t.driveId as string) + "/items/" + encodeURIComponent(t.parentId) + "/children", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, folder: {}, "@microsoft.graph.conflictBehavior": "rename" }) });
  if (!r.ok) { const d = (await r.text()).slice(0, 400); return res.status(r.status === 401 || r.status === 403 ? 412 : 502).json({ error: "folder_failed", detail: d }); }
  const made: any = await r.json();
  await logLibraryAdd(req, made, "created_folder");
  res.json({ ok: true, item: mapDriveItem(made) });
}));

// BF_SERVER_v810_LIBRARY_PLUS - search, preview, rename / move / delete, recycle bin, stars, recent, activity,
// versions, share links, upload links and zip downloads (src/routes/staffLibraryPlus.ts).
router.use("/library", staffLibraryPlus);

router.post("/contacts/pull", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.id ?? req.user?.userId;
  if (!userId) return res.status(401).json({ error: "unauthenticated" });
  const result = await pullOutlookContactsForUser(pool, userId);
  // BF_SERVER_v864_CONTACTS_PULL_FIX - say when it could not run instead of reporting "linked 0".
  if (!result.connected) return res.status(412).json({ ok: false, error: "o365_not_connected", message: "Connect Microsoft 365 in Settings > My Profile first." });
  if (result.error === "missing_permission") return res.status(412).json({ ok: false, ...result, message: "Microsoft 365 did not allow reading your Outlook contacts. Reconnect Microsoft 365 (Stay connected) and accept the Contacts permission." });
  if (result.error) return res.status(502).json({ ok: false, ...result, message: "Outlook did not answer. Try again in a minute." });
  res.json({ ok: true, ...result });
})); // BF_SERVER_CONTACTS_PULL_v1

export default router;
