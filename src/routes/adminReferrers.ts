// BF_SERVER_ADMIN_REFERRERS_v1
// Staff view of the BF referrer system: all referrers (users role 'Referrer')
// with referral + matched rollups, and a per-referrer detail drill-down.
// A referral is a contacts row tagged referrer_id; "matched" means it has a
// linked BF application (stage = applications.pipeline_state). Commissions are
// not modelled yet, so accrued/paid return null (rendered as "-").
import { Router } from "express";
import { pool } from "../db.js";
import { auth, requireAuthorization } from "../middleware/auth.js";
import { ROLES } from "../auth/roles.js";
import { logWarnSwallowed } from "../lib/logWarnSwallowed.js";
import { safeHandler } from "../middleware/safeHandler.js"; // BF_SERVER_v789_SAFE_HANDLERS // BF_SERVER_SILENT_QUERIES_v678

const router = Router();
// Staff-only: referrers/clients must not see the referrer roster.
router.use(auth, requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] }));

// GET /api/admin/referrers - list with rollups.
router.get("/", safeHandler(async (_req, res) => {
  const r = await pool
    .query(
      `SELECT u.id::text AS id,
              u.first_name, u.last_name, u.company_name,
              u.email,
              u.phone_number AS phone_e164,
              u.etransfer_email,
              (u.referrer_status = 'active') AS is_active,
              u.profile_complete AS profile_completed,
              u.created_at,
              COALESCE(rc.referrals_count, 0) AS referrals_count,
              COALESCE(rc.matched_count, 0)   AS matched_count,
              -- BF_SERVER_REFERRER_ROLLUP_v1 - commission rollup from referral_conversions.
              COALESCE(conv.total_accrued, 0) AS total_accrued,
              COALESCE(conv.total_paid, 0)    AS total_paid
         FROM users u
         LEFT JOIN LATERAL (
           SELECT count(*)::int      AS referrals_count,
                  count(a.id)::int   AS matched_count
             FROM contacts c
             LEFT JOIN applications a ON a.contact_id = c.id AND a.silo = 'BF'
            WHERE c.referrer_id = u.id AND c.silo = 'BF'
         ) rc ON true
         LEFT JOIN LATERAL (
           -- accrued = credited but unpaid; paid = paid out. Flat 20% credit_amount.
           SELECT COALESCE(SUM(rcv.credit_amount) FILTER (WHERE rcv.status = 'credited'), 0) AS total_accrued,
                  COALESCE(SUM(rcv.credit_amount) FILTER (WHERE rcv.status = 'paid'), 0)     AS total_paid
             FROM referral_conversions rcv
            WHERE rcv.referrer_id = u.id
         ) conv ON true
        WHERE u.role = 'Referrer'
          -- BF_SERVER_REFERRER_CRM_CONTACT_v1 - exclude the canonical client-submission system user.
          AND u.id <> '00000000-0000-0000-0000-000000000001'::uuid
          AND COALESCE(u.referrer_status, '') <> 'archived' -- BF_SERVER_REFERRER_ARCHIVE_v1
        ORDER BY u.created_at DESC NULLS LAST`,
    )
    .catch((err: any) => { console.warn("[silent-query] routes/adminReferrers.ts", { message: err?.message }); return { rows: [] as any[] }; });
  res.json({ referrers: r.rows ?? [] });
}));

// BF_SERVER_REFERRER_ARCHIVE_v1 (Todd 2026-12-23) - ADMIN ONLY. Removes a test referrer ("Gloria - test") from the list and
// stops its sign-in. Nothing is deleted: its referrals and history stay, so the records are kept.
router.post("/:id/archive", requireAuthorization({ roles: [ROLES.ADMIN] }), safeHandler(async (req, res) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ ok: false, error: "not_found" });
  const r = await pool.query(`UPDATE users SET referrer_status = 'archived', updated_at = now() WHERE id = $1::uuid AND role = 'Referrer' RETURNING id`, [id]);
  if (!r.rowCount) return res.status(404).json({ ok: false, error: "not_found" });
  res.json({ ok: true, archived: true });
}));

// BF_SERVER_REFERRER_PAYOUT_v1
// POST /api/admin/referrers/:id/pay - ADMIN ONLY. Flip this referrer's credited
// conversions to paid and stamp paid_at; returns count + total paid. Idempotent
// (a second call finds nothing still 'credited' and pays 0).
router.post("/:id/pay", requireAuthorization({ roles: [ROLES.ADMIN] }), safeHandler(async (req, res) => {
  const referrerId = String(req.params.id ?? "").trim();
  if (!referrerId) {
    res.status(400).json({ error: "referrer_id_required" });
    return;
  }
  const r = await pool
    .query<{ paid_count: number; paid_amount: string | number | null }>(
      `WITH upd AS (
         UPDATE referral_conversions
            SET status = 'paid', paid_at = now(), updated_at = now()
          WHERE referrer_id::text = $1 AND status = 'credited'
          RETURNING credit_amount
       )
       SELECT count(*)::int AS paid_count, COALESCE(SUM(credit_amount), 0) AS paid_amount FROM upd`,
      [referrerId],
    )
    .catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/adminReferrers.ts:67", ({ rows: [{ paid_count: 0, paid_amount: 0 }] as any[] })));
  const row = r.rows[0] ?? { paid_count: 0, paid_amount: 0 };
  res.json({ status: "ok", paidCount: Number(row.paid_count ?? 0), paidAmount: Number(row.paid_amount ?? 0) });
}));

// BF_SERVER_REFERRAL_PARTNER_v1 (Todd 2026-12-02) - a referral partner Boreal adds itself, for a side deal with no
// agreement or portal login (e.g. Site Level Financial, whose contractor list is credited to it). The account can't
// sign in (active = false); contacts imported for it carry it as their referrer, so funded deals are credited.
router.post("/", requireAuthorization({ roles: [ROLES.ADMIN] }), safeHandler(async (req, res) => {
  const company = String(req.body?.company_name ?? "").trim().slice(0, 200);
  if (!company) { res.status(400).json({ error: "company_name_required" }); return; }
  const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "partner";
  const email = String(req.body?.email ?? "").trim().toLowerCase() || `partner+${slug}@boreal.financial`;
  const existing = await pool.query(`SELECT id::text AS id FROM users WHERE role = 'Referrer' AND (lower(company_name) = lower($1) OR lower(email) = $2) LIMIT 1`, [company, email]);
  if (existing.rows[0]) { res.json({ status: "ok", id: existing.rows[0].id, existing: true }); return; }
  const r = await pool.query(
    `INSERT INTO users (id, first_name, last_name, email, company_name, role, referrer_status, partner_kind, active, status, profile_complete, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'partner', 'referrer', false, 'ACTIVE', true, now(), now()) RETURNING id::text AS id`,
    [String(req.body?.first_name ?? "").trim() || company, String(req.body?.last_name ?? "").trim(), email, company, ROLES.REFERRER],
  );
  res.status(201).json({ status: "ok", id: r.rows[0].id, existing: false });
}));

// GET /api/admin/referrers/:id/detail - one referrer's referrals + matched apps.
router.get("/:id/detail", safeHandler(async (req, res) => {
  const id = String(req.params.id || "");
  const ref = await pool
    .query(
      `SELECT u.id::text AS id, u.first_name, u.last_name, u.company_name,
              u.email, u.phone_number AS phone_e164, u.etransfer_email,
              (u.referrer_status = 'active') AS is_active, u.created_at
         FROM users u WHERE u.id::text = $1 AND u.role = 'Referrer' LIMIT 1`,
      [id],
    )
    .catch((err: any) => { console.warn("[silent-query] routes/adminReferrers.ts", { message: err?.message }); return { rows: [] as any[] }; });
  if (!ref.rows[0]) return res.status(404).json({ error: "not_found" });

  const referrals = await pool
    .query(
      `SELECT c.id::text AS id, c.name AS full_name, c.company_name, c.email,
              c.phone AS phone_e164, a.id::text AS application_id,
              a.pipeline_state AS status, c.created_at
         FROM contacts c
         LEFT JOIN applications a ON a.contact_id = c.id AND a.silo = 'BF'
        WHERE c.referrer_id::text = $1 AND c.silo = 'BF'
        ORDER BY c.created_at DESC LIMIT 500`,
      [id],
    )
    .catch((err: any) => { console.warn("[silent-query] routes/adminReferrers.ts", { message: err?.message }); return { rows: [] as any[] }; });

  const applications = await pool
    .query(
      `SELECT a.id::text AS id, a.pipeline_state AS stage, a.name AS business_name,
              a.updated_at
         FROM applications a
         JOIN contacts c ON c.id = a.contact_id
        WHERE c.referrer_id::text = $1 AND a.silo = 'BF'
        ORDER BY a.updated_at DESC NULLS LAST LIMIT 500`,
      [id],
    )
    .catch((err: any) => { console.warn("[silent-query] routes/adminReferrers.ts", { message: err?.message }); return { rows: [] as any[] }; });

  res.json({
    detail: {
      referrer: ref.rows[0],
      referrals: referrals.rows ?? [],
      applications: applications.rows ?? [],
      commissions: [],
    },
  });
}));

export default router;
