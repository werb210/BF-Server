// BF_SERVER_LENDER_FILE_STATUS_v1 (Todd 2026-12-24, feature 4) - in the lender portal, each file Boreal sent the lender:
// where it is, and "Need more info": the lender picks documents (they go on the client's upload list and the client is
// told) and/or writes a note (a task for the file's owner). Lenders see only files sent to them, and only the business
// name, product, amount and stage - no client contact details.
import { Router, type Request, type Response } from "express";
import { pool } from "../db.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { requireLender } from "./lenderSelf.js";
import { logWarnSwallowed } from "../lib/logWarnSwallowed.js";

type LenderReq = Request & { lenderId?: string };
const router = Router();

export const REQUESTABLE_DOCS: Record<string, string> = {
  bank_statements: "Bank statements", financial_statements: "Financial statements", interim_financials: "Interim financials",
  tax_returns: "Tax returns", ar_aging: "Accounts receivable aging", ap_aging: "Accounts payable aging", void_cheque: "Void cheque",
};
/** Our stages, as a lender sees them. */
export function lenderStage(pipelineState: string | null, offered: boolean, declined: boolean): string {
  if (declined) return "You passed";
  if (offered) return "Offer made";
  const s = String(pipelineState ?? "");
  if (/accepted|funded/i.test(s)) return "Client accepted";
  if (/rejected|declined|closed/i.test(s)) return "Closed";
  return "With you";
}

router.get("/mine", requireLender, safeHandler(async (req: LenderReq, res: Response) => {
  const lenderId = String(req.lenderId ?? "");
  const { rows } = await pool.query(
    `SELECT a.id AS application_id, a.name AS business_name, a.requested_amount, a.product_category, a.pipeline_state,
            min(coalesce(s.submitted_at, s.created_at)) AS sent_at,
            EXISTS (SELECT 1 FROM offers o WHERE o.application_id = a.id AND o.lender_id::text = $1) AS offered,
            EXISTS (SELECT 1 FROM application_lender_responses r WHERE r.application_id = a.id AND r.lender_id = $1 AND r.outcome = 'declined') AS declined,
            (SELECT count(*)::int FROM lender_info_requests q WHERE q.application_id = a.id AND q.lender_id = $1 AND q.status = 'open') AS open_requests
       FROM lender_submissions s JOIN applications a ON a.id = s.application_id
      WHERE s.lender_id = $1
      GROUP BY a.id ORDER BY min(coalesce(s.submitted_at, s.created_at)) DESC LIMIT 300`, [lenderId]);
  res.json({ ok: true, documents: REQUESTABLE_DOCS, files: rows.map((r: any) => ({
    applicationId: r.application_id, businessName: r.business_name, requestedAmount: r.requested_amount != null ? Number(r.requested_amount) : null,
    productCategory: r.product_category, sentAt: r.sent_at, stage: lenderStage(r.pipeline_state, r.offered, r.declined), openRequests: r.open_requests,
  })) });
}));

router.post("/:applicationId/request-info", requireLender, safeHandler(async (req: LenderReq, res: Response) => {
  const lenderId = String(req.lenderId ?? "");
  const appId = String(req.params.applicationId);
  const docs = (Array.isArray(req.body?.documents) ? req.body.documents : []).map(String).filter((d: string) => d in REQUESTABLE_DOCS).slice(0, 10);
  const note = String(req.body?.note ?? "").trim().slice(0, 2000);
  if (!docs.length && !note) return res.status(400).json({ ok: false, error: "pick a document or write a note" });
  const sent = await pool.query(
    `SELECT a.id, a.name, a.owner_user_id::text AS owner, a.silo, c.phone, l.name AS lender_name
       FROM lender_submissions s JOIN applications a ON a.id = s.application_id
       LEFT JOIN contacts c ON c.id::text = a.contact_id::text LEFT JOIN lenders l ON l.id::text = $2
      WHERE s.application_id = $1 AND s.lender_id = $2 LIMIT 1`, [appId, lenderId]);
  const app = sent.rows[0];
  if (!app) return res.status(404).json({ ok: false, error: "not_found" });
  await pool.query(`INSERT INTO lender_info_requests (application_id, lender_id, documents, note) VALUES ($1, $2, $3::text[], $4)`, [appId, lenderId, docs, note || null]);
  const lender = String(app.lender_name ?? "A lender");
  for (const d of docs) {
    await pool.query(
      `INSERT INTO application_required_documents (id, application_id, document_category, is_required, status, created_at)
       VALUES (gen_random_uuid(), $1, $2, true, 'missing', now())
       ON CONFLICT (application_id, document_category) DO UPDATE SET is_required = true,
         status = CASE WHEN application_required_documents.status = 'accepted' THEN 'missing' ELSE application_required_documents.status END`, [appId, d]);
  }
  let clientTold = false;
  if (docs.length && app.phone) {
    try {
      const { notifyClient } = await import("../services/notifications/notifyClient.js");
      const list = docs.map((d: string) => REQUESTABLE_DOCS[d]).join(", ");
      const r = await notifyClient({ phone: String(app.phone), applicationId: appId, kind: "documents_requested",
        title: "The lender needs a little more", body: `Please upload: ${list}. Open the Boreal app to add them.`,
        sms: `Boreal Financial: the lender reviewing your application needs: ${list}. Upload them in the Boreal app.` });
      clientTold = r.channel !== "none";
    } catch (err) { logWarnSwallowed(err, "lenderFiles.notifyClient"); }
  }
  // The owner hears about every request, with the note.
  await pool.query(
    `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, source)
     VALUES (coalesce($1, 'BF'), $2, $3, 'TODO', 'HIGH', now() + interval '4 hours',
             coalesce($4::uuid, (SELECT id FROM users WHERE active = true AND role = 'Admin' ORDER BY created_at LIMIT 1)), 'API')`,
    [app.silo, `${lender} needs more on ${app.name ?? "a file"}`.slice(0, 200),
     [docs.length ? `Documents asked for: ${docs.map((d: string) => REQUESTABLE_DOCS[d]).join(", ")}${clientTold ? " (client told)" : " (client NOT told - no phone)"}` : null, note ? `Note: ${note}` : null].filter(Boolean).join("\n"),
     app.owner]);
  res.json({ ok: true, clientTold });
}));

export default router;
