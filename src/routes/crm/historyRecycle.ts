// BF_SERVER_CRM_HISTORY_RECYCLE_v1 (Todd 2026-12-01, HubSpot parity)
//   GET  /api/crm/contacts/:id/history     every field change on a contact: field, old -> new, who, when, how
//   GET  /api/crm/companies/:id/history    the same for a company
//   GET  /api/crm/recycle-bin?entity=contact|company&q=   deleted in the last 30 days, this silo
//   POST /api/crm/recycle-bin/:id/restore  put it back (record, rows deleted with it, links that were cleared)
// The database does the recording (triggers in migrations/2027_01_02_crm_history_recycle_dedupe.sql).
import { Router } from "express";
import { pool } from "../../db.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { resolveSiloFromRequest } from "../../middleware/silo.js";
import { requireCapability } from "../../middleware/auth.js";
import { CAPABILITIES } from "../../auth/capabilities.js";
import { crmActorId } from "../../lib/crmActor.js";

const router = Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Plain-language names for the columns staff see. Anything else is shown with underscores turned into spaces. */
export const FIELD_LABELS: Record<string, string> = {
  first_name: "First name", last_name: "Last name", name: "Name", email: "Email", phone: "Phone",
  secondary_email: "Secondary email", secondary_phone: "Mobile", phone_extension: "Extension", job_title: "Job title",
  company_id: "Company", company_name: "Company name", owner_id: "Owner", lead_status: "Lead status",
  lifecycle_stage: "Lifecycle stage", status: "Status", tags: "Tags", notes: "Notes", marketing_contact: "Marketing contact",
  marketing_opt_out: "Unsubscribed from marketing", sms_opt_out: "Do not text", sms_consent: "SMS consent",
  address_street: "Street", address_city: "City", address_state: "Province / state", address_zip: "Postal / ZIP code",
  address_country: "Country", custom_fields: "Custom fields", merged_into_id: "Merged into", role: "Role",
  website: "Website", domain: "Website domain", industry: "Industry", city: "City", province: "Province", country: "Country",
  region: "Region", types_of_financing: "Types of financing", legal_name: "Legal name", dba_name: "Operating name",
  annual_revenue: "Annual revenue", number_of_employees: "Employees", employee_count: "Employees", ks_stage: "Keystone stage",
};

export function fieldLabel(field: string): string {
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  const t = field.replace(/_/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : field;
}

export const SOURCE_LABELS: Record<string, string> = {
  staff: "Portal", import: "Import", merge: "Merge", email: "Email", restore: "Restore", system: "Automatic",
  api: "API", mobile: "Mobile app",
};

async function history(req: any, res: any, entity: "contact" | "company") {
  const id = String(req.params.id ?? "");
  if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_id" });
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const field = typeof req.query.field === "string" && /^[a-z_]{1,60}$/.test(req.query.field) ? req.query.field : null;
  const r = await pool.query(
    `SELECT h.id::text, h.field, h.old_value, h.new_value, h.source, h.changed_at, h.changed_by::text,
            NULLIF(btrim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS changed_by_name
       FROM crm_field_history h
       LEFT JOIN users u ON u.id = h.changed_by
      WHERE h.entity = $1 AND h.record_id = $2 AND ($3::text IS NULL OR h.field = $3::text)
      ORDER BY h.changed_at DESC, h.id DESC
      LIMIT $4`,
    [entity, id, field, limit],
  );
  // Owner and company ids read as names.
  const ownerIds = new Set<string>();
  const companyIds = new Set<string>();
  for (const row of r.rows as any[]) {
    for (const v of [row.old_value, row.new_value]) {
      if (!v || !UUID_RE.test(v)) continue;
      if (row.field === "owner_id") ownerIds.add(v);
      if (row.field === "company_id") companyIds.add(v);
    }
  }
  const names = new Map<string, string>();
  if (ownerIds.size) {
    const u = await pool.query(`SELECT id::text, NULLIF(btrim(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')), '') AS n FROM users WHERE id = ANY($1::uuid[])`, [[...ownerIds]]);
    for (const x of u.rows as any[]) if (x.n) names.set(x.id, x.n);
  }
  if (companyIds.size) {
    const c = await pool.query(`SELECT id::text, name AS n FROM companies WHERE id = ANY($1::uuid[])`, [[...companyIds]]);
    for (const x of c.rows as any[]) if (x.n) names.set(x.id, x.n);
  }
  const show = (v: string | null) => (v && names.has(v) ? names.get(v)! : v);
  res.json({
    data: (r.rows as any[]).map((row) => ({
      id: row.id,
      field: row.field,
      label: fieldLabel(row.field),
      old_value: show(row.old_value),
      new_value: show(row.new_value),
      source: row.source,
      source_label: SOURCE_LABELS[row.source] ?? row.source,
      changed_at: row.changed_at,
      changed_by: row.changed_by,
      changed_by_name: row.changed_by_name ?? (row.source === "system" ? "Automatic" : null),
    })),
  });
}

router.get("/contacts/:id/history", safeHandler((req: any, res: any) => history(req, res, "contact")));
router.get("/companies/:id/history", safeHandler((req: any, res: any) => history(req, res, "company")));

router.get("/recycle-bin", safeHandler(async (req: any, res: any) => {
  const silo = resolveSiloFromRequest(req);
  const entity = req.query.entity === "company" ? "company" : req.query.entity === "contact" ? "contact" : null;
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  const r = await pool.query(
    `SELECT d.id::text, d.entity, d.record_id::text, d.label, d.source, d.deleted_at,
            d.data ->> 'email' AS email, COALESCE(d.data ->> 'company_name', d.data ->> 'domain') AS detail,
            NULLIF(btrim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS deleted_by_name,
            jsonb_array_length(d.children) AS linked_tables,
            d.deleted_at + interval '30 days' AS purge_at
       FROM crm_deleted_records d
       LEFT JOIN users u ON u.id = d.deleted_by
      WHERE d.restored_at IS NULL AND d.silo = $1 AND d.deleted_at > now() - interval '30 days'
        AND ($2::text IS NULL OR d.entity = $2::text)
        AND ($3::text = '' OR d.label ILIKE '%' || $3::text || '%' OR COALESCE(d.data ->> 'email', '') ILIKE '%' || $3::text || '%')
      ORDER BY d.deleted_at DESC
      LIMIT 500`,
    [silo, entity, q],
  );
  res.json({ data: r.rows });
}));

router.post("/recycle-bin/:id/restore", requireCapability([CAPABILITIES.CRM_WRITE]), safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id ?? "");
  if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_id" });
  const silo = resolveSiloFromRequest(req);
  const own = await pool.query(`SELECT entity, record_id::text FROM crm_deleted_records WHERE id = $1 AND silo = $2`, [id, silo]);
  if (!own.rows[0]) return res.status(404).json({ error: "not_found" });
  const r = await pool.query(`SELECT bf_crm_restore($1::uuid, $2::uuid) AS result`, [id, crmActorId(req)]);
  const result = String(r.rows[0]?.result ?? "not_found");
  if (result === "restored") return res.json({ ok: true, entity: own.rows[0].entity, record_id: own.rows[0].record_id });
  if (result === "exists" || result === "already_restored") {
    return res.status(409).json({ error: result, message: "That record is already back in the CRM." });
  }
  return res.status(404).json({ error: "not_found" });
}));

export default router;
