// BF_SERVER_DOC_CHASER_v1 (Todd 2026-12-27) - every upload is checked on the server, never in the client app. Once a
// client has uploaded, Maya tells them exactly what is still wrong or missing in one message: documents that could not
// be read, files that look like something else, bank statement months still missing, and required documents not yet
// sent. At most one message a day per application, only when the list changed, 9 am to 7 pm Alberta, never Sunday.
import { createHash } from "node:crypto";
import { misfiledSignal, documentTypeLabel } from "./misfiledDocuments.js";
import { bankCoverageForApplication } from "./bankStatementCoverage.js";
import { prettyDocLabel } from "../../lib/docDisplay.js";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export const UNREADABLE_CHARS = 60;
const CLOSED = "('Funded', 'Declined', 'Fraud', 'Withdrawn', 'Closed', 'Lost')";

export type ChaserItems = { unreadable: string[]; misfiled: string[]; missingMonths: string[]; stillNeeded: string[] };

export function chaserMessage(firstName: string | null, it: ChaserItems): { sms: string; body: string } | null {
  const lines: string[] = [];
  if (it.unreadable.length) lines.push(`We couldn't read ${it.unreadable.join(", ")}. Please send a clearer copy (a PDF from your bank or a flat, well-lit photo).`);
  for (const m of it.misfiled) lines.push(m);
  if (it.missingMonths.length) lines.push(`Bank statements still needed for: ${it.missingMonths.join(", ")}.`);
  if (it.stillNeeded.length) lines.push(`Still needed: ${it.stillNeeded.join(", ")}.`);
  if (!lines.length) return null;
  const hi = `Hi${firstName ? ` ${firstName}` : ""}, thanks for your upload.`;
  const body = `${hi} To keep your file moving:\n${lines.map((l) => `- ${l}`).join("\n")}\nUpload in the Boreal app.`;
  const sms = `Boreal Financial: ${body}`.slice(0, 700);
  return { sms, body };
}

/** What is wrong or missing on an application right now. */
export async function chaserItems(db: Q, applicationId: string, now = new Date()): Promise<ChaserItems> {
  const docs = (await db.query(
    `SELECT d.id::text AS id, COALESCE(d.display_name, d.filename, 'your file') AS name, d.document_type, d.category, d.category_before_retag,
            d.detected_type, d.detected_confidence, d.ocr_status,
            (SELECT length(btrim(r.extracted_text)) FROM ocr_document_results r WHERE r.document_id = d.id::text ORDER BY r.updated_at DESC LIMIT 1) AS text_len
       FROM documents d
      WHERE d.application_id::text = $1 AND d.uploaded_by = 'client' AND COALESCE(d.status, '') NOT IN ('rejected', 'accepted')
        AND d.created_at > now() - interval '14 days'`, [applicationId])).rows;
  const unreadable: string[] = [];
  const misfiled: string[] = [];
  for (const d of docs) {
    if (d.text_len != null && Number(d.text_len) < UNREADABLE_CHARS && String(d.ocr_status ?? "").toLowerCase() !== "skipped") { unreadable.push(String(d.name)); continue; }
    const s = misfiledSignal(d);
    if (s.looksMisfiled && s.detectedLabel) {
      const filed = documentTypeLabel(String(d.category_before_retag ?? d.document_type ?? d.category ?? "")) ?? "the document we asked for";
      misfiled.push(`${d.name} looks like ${s.detectedLabel}, not ${filed}.`);
    }
  }
  const coverage = await bankCoverageForApplication(applicationId, now, (sql, params) => db.query(sql, params)).catch(() => null);
  const missingMonths = (coverage?.missingMonths ?? []).map((k) => {
    const [y, m] = k.split("-").map(Number);
    return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]} ${y}`;
  });
  const req = (await db.query(
    `SELECT DISTINCT document_category FROM application_required_documents
      WHERE application_id = $1 AND is_required = true AND status IN ('missing', 'rejected')`, [applicationId])).rows;
  const stillNeeded = req.map((r) => prettyDocLabel(String(r.document_category)))
    .filter((l) => !(missingMonths.length && /bank statement/i.test(l)));
  return { unreadable, misfiled, missingMonths, stillNeeded };
}

type Notify = (n: { phone: string; applicationId: string; kind: string; sms: string; title: string; body: string }) => Promise<{ channel: string }>;

/** One pass: applications with a client upload checked in the last 2 days. Returns how many clients were told. */
export async function runDocumentChaser(db: Q, now = new Date(), notify?: Notify): Promise<number> {
  const t = new Date(now.getTime() - 6 * 3_600_000);
  if (t.getUTCDay() === 0 || t.getUTCHours() < 9 || t.getUTCHours() >= 19) return 0;
  const apps = (await db.query(
    `SELECT DISTINCT a.id::text AS id, c.phone, c.first_name
       FROM documents d JOIN applications a ON a.id::text = d.application_id::text JOIN contacts c ON c.id = a.contact_id
      WHERE d.uploaded_by = 'client' AND d.created_at > now() - interval '2 days'
        AND (d.detected_at IS NOT NULL OR EXISTS (SELECT 1 FROM ocr_document_results r WHERE r.document_id = d.id::text))
        AND COALESCE(a.pipeline_state, '') NOT IN ${CLOSED} AND a.funded_at IS NULL
        AND COALESCE(btrim(c.phone), '') <> ''
        AND NOT EXISTS (SELECT 1 FROM document_chaser_log l WHERE l.application_id = a.id::text AND l.sent_at > now() - interval '20 hours')
      LIMIT 25`)).rows;
  const send: Notify = notify ?? (async (n) => (await import("../notifications/notifyClient.js")).notifyClient(n));
  let told = 0;
  for (const a of apps) {
    try {
      const items = await chaserItems(db, a.id, now);
      const msg = chaserMessage(a.first_name ?? null, items);
      if (!msg) continue;
      const hash = createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 32);
      const last = (await db.query(`SELECT content_hash FROM document_chaser_log WHERE application_id = $1 ORDER BY sent_at DESC LIMIT 1`, [a.id])).rows[0];
      if (last?.content_hash === hash) continue;
      const r = await send({ phone: String(a.phone), applicationId: a.id, kind: "documents_chaser", sms: msg.sms, title: "A few things on your documents", body: msg.body });
      await db.query(`INSERT INTO document_chaser_log (application_id, content_hash, channel, message) VALUES ($1, $2, $3, $4)`, [a.id, hash, r.channel, msg.body]);
      if (r.channel !== "none") told += 1;
    } catch (err) {
      console.error(JSON.stringify({ event: "document_chaser_failed", applicationId: a.id, message: err instanceof Error ? err.message : String(err) }));
    }
  }
  return told;
}
