import { recordIntegrationError } from "../integrationErrors/record.js"; // BF_SERVER_INTEGRATION_ERRORS_v1
// BF_SERVER_SENDGRID_SERVICE_v1 - bulk marketing email via SendGrid v3.
// Env-gated (SENDGRID_API_KEY + SENDGRID_FROM). Server-side merge of {{field}}
// tokens; per-recipient custom_args.contact_id so the Event Webhook can map
// delivered/open/click/bounce/unsubscribe back to the contact timeline.
const SEND_URL = "https://api.sendgrid.com/v3/mail/send";

export function sendgridConfigured(): boolean {
  return Boolean(process.env.SENDGRID_API_KEY && process.env.SENDGRID_FROM);
}

export function mergeFields(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_m, k) => (vars[String(k).toLowerCase()] ?? ""));
}

// BF_SERVER_TRANSACTIONAL_SENDER_v1 - operational email: no unsubscribe group,
// no link rewriting, no tracking pixel. Anything a recipient must be able to
// act on goes through here, not through sendOne.
export async function sendTransactional(opts: { to: string; subject: string; html: string; contactId?: string | null; customArgs?: Record<string, string>; fromName?: string }): Promise<{ ok: boolean; status: number; error?: string }> {
  const body = {
    personalizations: [{ to: [{ email: opts.to }], ...((opts.contactId || opts.customArgs) ? { custom_args: { ...(opts.contactId ? { contact_id: String(opts.contactId) } : {}), ...(opts.customArgs ?? {}) } } : {}) }],
    from: { email: String(process.env.SENDGRID_FROM), name: opts.fromName || process.env.SENDGRID_FROM_NAME || "Boreal Financial" }, // BF_SERVER_LINKEDIN_MORE_v1 - fromName per silo
    ...(process.env.SENDGRID_REPLY_TO ? { reply_to: { email: String(process.env.SENDGRID_REPLY_TO) } } : {}),
    subject: opts.subject,
    content: [{ type: "text/html", value: opts.html }],
    tracking_settings: { click_tracking: { enable: false, enable_text: false }, open_tracking: { enable: false }, subscription_tracking: { enable: false } },
    // BF_SERVER_TRANSACTIONAL_BYPASS_UNSUB_v761 - a marketing unsubscribe must not stop the emails a client needs to
    // act on (signing requests, fee agreements, document requests) or staff reports. SendGrid's global unsubscribe
    // list blocked all of them. Bounces, blocks and spam reports still suppress, so dead or hostile addresses stay
    // protected. Marketing (sendOne) is unchanged and still honours every unsubscribe.
    mail_settings: { bypass_unsubscribe_management: { enable: true } },
  };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30_000);
  try {
    const resp = await fetch(SEND_URL, { method: "POST", headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
    if (resp.status === 202) return { ok: true, status: 202 };
    const text = await resp.text().catch(() => "");
    void recordIntegrationError({ service: "sendgrid", kind: "send_failed", message: `SendGrid ${resp.status}: ${text.slice(0, 300)}`, target: opts.to, context: { subject: opts.subject } });
    return { ok: false, status: resp.status, error: text.slice(0, 200) };
  } catch (e) {
    void recordIntegrationError({ service: "sendgrid", kind: "send_failed", message: e instanceof Error ? e.message : String(e), target: opts.to, context: { subject: opts.subject } });
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  } finally { clearTimeout(timer); }
}

export async function sendOne(opts: { to: string; subject: string; html: string; contactId?: string | null; customArgs?: Record<string, string>; from?: string | null }): Promise<{ ok: boolean; status: number; error?: string }> { // BF_SERVER_v786_WORKFLOW_GRAPH - optional from mailbox
  const asm = process.env.SENDGRID_UNSUBSCRIBE_GROUP_ID ? { asm: { group_id: Number(process.env.SENDGRID_UNSUBSCRIBE_GROUP_ID) } } : {};
  const body = {
    personalizations: [{ to: [{ email: opts.to }], ...((opts.contactId || opts.customArgs) ? { custom_args: { ...(opts.contactId ? { contact_id: String(opts.contactId) } : {}), ...(opts.customArgs ?? {}) } } : {}) }],
    from: { email: opts.from || String(process.env.SENDGRID_FROM), name: process.env.SENDGRID_FROM_NAME || "Boreal Financial" },
    ...(process.env.SENDGRID_REPLY_TO ? { reply_to: { email: String(process.env.SENDGRID_REPLY_TO) } } : {}),
    subject: opts.subject,
    content: [{ type: "text/html", value: opts.html }],
    tracking_settings: { click_tracking: { enable: true }, open_tracking: { enable: true } },
    ...asm,
  };
  // BF_SERVER_EMAIL_HARDENING_v1 - hard 30s timeout. The send-queue worker
  // processes one job at a time behind an in-process "running" flag; a single
  // hung socket previously froze ALL email+SMS jobs until an App Service recycle.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30_000);
  try {
    const resp = await fetch(SEND_URL, { method: "POST", headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
    if (resp.status === 202) return { ok: true, status: 202 };
    const text = await resp.text().catch(() => "");
    void recordIntegrationError({ service: "sendgrid", kind: "send_failed", message: `SendGrid ${resp.status}: ${text.slice(0, 300)}`, target: opts.to, context: { subject: opts.subject } });
    return { ok: false, status: resp.status, error: text.slice(0, 200) };
  } catch (e) {
    void recordIntegrationError({ service: "sendgrid", kind: "send_failed", message: e instanceof Error ? e.message : String(e), target: opts.to, context: { subject: opts.subject } });
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  } finally { clearTimeout(timer); }
}
