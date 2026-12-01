// BF_SERVER_OUTLOOK_CARD_v1 (Todd 2026-12-01, HubSpot parity) - the Outlook sidebar (the Boreal add-in in Outlook)
// asks for the CRM card of the person an email is from:
//   GET /api/crm/outlook-card?email=jane@acme.com&name=Jane%20Doe
//   -> { contacts: [{ id, silo, name, job_title, company, owner, last_activity_at, applications: [...], path }],
//        companies: [{ id, silo, name, path }] (same email domain, when no contact matches) }
// Every silo the signed-in staff member can use is searched, so a lender in BI and a client in BF both show.
import { Router } from "express";
import { pool } from "../../db.js";
import { safeHandler } from "../../middleware/safeHandler.js";
import { FREE_EMAIL_DOMAINS } from "../../modules/crmUnify/webSource.js";
import { fetchBiPerson } from "../../services/crm/contactContext.js";

const router = Router();

// BF_SERVER_OUTLOOK_CARD_BI_v1 - BI contacts live in BI-Server's database, so the card asks BI-Server for the
// sender (the same person summary Maya uses) and adds it as a BI card. A slow or failing BI-Server leaves the BF
// results as they are.

export function biCardFrom(bi: any): any | null {
  const c = bi?.contact;
  if (!c?.id) return null;
  return {
    id: String(c.id), silo: "BI", name: c.name || null, job_title: c.job_title || null,
    company: c.company_name || c.organization_name || null, lead_status: c.lifecycle_stage || null,
    outreach_status: c.outreach_status || null, owner: null, last_activity_at: null,
    applications: (Array.isArray(bi.applications) ? bi.applications : []).slice(0, 3).map((a: any) => ({
      id: String(a.id), name: a.business_name || a.public_id || "PGI application",
      pipeline_state: a.stage || "", requested_amount: a.coverage_amount ?? null,
    })),
    path: `${SILO_PATH.BI}/contacts/${c.id}`,
  };
}

const SILO_PATH: Record<string, string> = { BF: "/crm", SLF: "/crm", KS: "/silo/ks/crm", BI: "/silo/bi/crm" };

export function silosFor(user: any): string[] {
  const list = Array.isArray(user?.silos) && user.silos.length ? user.silos : [user?.silo ?? "BF"];
  const role = String(user?.role ?? "").toLowerCase();
  const all = role === "admin" ? ["BF", "BI", "SLF", "KS"] : list;
  return [...new Set<string>(all.map((s: unknown) => String(s).toUpperCase()))];
}

router.get("/outlook-card", safeHandler(async (req: any, res: any) => {
  const email = String(req.query.email ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "email_required" });
  const silos = silosFor(req.user);
  const c = await pool.query(
    `SELECT c.id::text, c.silo, COALESCE(NULLIF(c.name, ''), btrim(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))) AS name,
            c.job_title, COALESCE(co.name, c.company_name) AS company, c.phone, c.lead_status, c.tags,
            NULLIF(btrim(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS owner,
            GREATEST(
              (SELECT max(created_at) FROM crm_email_log e WHERE e.contact_id = c.id),
              (SELECT max(created_at) FROM crm_notes n WHERE n.contact_id = c.id),
              (SELECT max(created_at) FROM crm_call_log l WHERE l.contact_id = c.id),
              (SELECT max(start_at) FROM crm_meetings m WHERE m.contact_id = c.id)) AS last_activity_at
       FROM contacts c
       LEFT JOIN companies co ON co.id = c.company_id
       LEFT JOIN users u ON u.id = c.owner_id
      WHERE c.merged_into_id IS NULL AND c.silo = ANY($2::text[])
        AND (lower(c.email) = $1 OR lower(COALESCE(c.secondary_email, '')) = $1)
      ORDER BY c.created_at
      LIMIT 10`,
    [email, silos],
  );
  const ids = (c.rows as any[]).map((r) => r.id);
  const apps = ids.length ? await pool.query(
    `SELECT a.id::text, a.contact_id::text, a.name, a.pipeline_state, a.requested_amount, a.created_at
       FROM applications a WHERE a.contact_id::text = ANY($1::text[]) ORDER BY a.created_at DESC LIMIT 20`,
    [ids],
  ) : { rows: [] as any[] };
  let biCard: any = null;
  if (silos.includes("BI")) {
    try { biCard = biCardFrom(await fetchBiPerson(email, null)); }
    catch (error) { console.warn("[outlook-card] bi_lookup_failed", { message: (error as Error)?.message }); }
  }
  const contacts = (c.rows as any[]).filter((r) => !biCard || r.silo !== "BI").map((r) => ({
    ...r,
    applications: (apps.rows as any[]).filter((a) => a.contact_id === r.id).slice(0, 3),
    path: `${SILO_PATH[r.silo] ?? "/crm"}/contacts/${r.id}`,
  }));
  if (biCard) contacts.push(biCard);
  let companies: any[] = [];
  const domain = email.split("@")[1]!;
  if (!contacts.length && !FREE_EMAIL_DOMAINS.has(domain)) {
    const co = await pool.query(
      `SELECT id::text, silo, name FROM companies
        WHERE silo = ANY($2::text[]) AND (lower(COALESCE(domain, '')) = $1
              OR lower(regexp_replace(regexp_replace(COALESCE(website, ''), '^https?://(www\\.)?', ''), '[/:?#].*$', '')) = $1)
        LIMIT 5`,
      [domain, silos],
    );
    companies = (co.rows as any[]).map((r) => ({ ...r, path: `${SILO_PATH[r.silo] ?? "/crm"}/companies/${r.id}` }));
  }
  res.json({ email, silos, contacts, companies });
}));

export default router;
