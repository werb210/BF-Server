// BF_SERVER_PGI_CROSS_SELL_v1 (Todd 2026-12-27) - a BF deal whose lender wants a personal guarantee is a Boreal Risk
// Management (PGI) opportunity. When a file has an offer from a lender that requires a guarantee (lender directory), or
// the offer or the lender's email mentions one, and the client has not opted in to PGI, the owner gets one task to offer
// it. Once they opt in, the existing BF to BI handoff pre-fills the PGI application from this file. Once per file.
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export const PG_TEXT = "(personal guarantee|personally guarantee|guarantor|\\mPG\\M|\\mPGs\\M)";

export const CROSS_SELL_SQL = `
  SELECT DISTINCT ON (a.id) a.id::text AS id, a.owner_user_id::text AS owner, a.contact_id::text AS contact_id,
         COALESCE(a.business_legal_name, a.name, 'A BF file') AS business, o.lender_name, o.amount
    FROM applications a
    JOIN offers o ON o.application_id = a.id::text AND (COALESCE(o.is_archived, false) = false OR o.maya_draft = true)
    LEFT JOIN lender_directory d ON d.bf_portal_lender_id = o.lender_id::text
   WHERE a.silo = 'BF' AND a.bi_application_id IS NULL AND a.funded_at IS NULL
     AND lower(COALESCE(a.metadata->'formData'->>'pgi_opt_in', a.metadata->>'pgi_opt_in', '')) <> 'yes'
     AND a.metadata->>'pgi_cross_sell_at' IS NULL
     AND COALESCE(a.pipeline_state, '') NOT IN ('Declined', 'Rejected', 'Fraud', 'Archived', 'Withdrawn')
     AND (o.notes ~* '${PG_TEXT}'
          OR EXISTS (SELECT 1 FROM lender_directory_products p WHERE p.lender_id = d.lender_id AND p.personal_guarantee_required ~* '^(yes|y|true|required|always)')
          OR EXISTS (SELECT 1 FROM lender_reply_reads r WHERE r.application_id = a.id::text AND r.summary ~* '${PG_TEXT}'))
   ORDER BY a.id, o.created_at DESC`;

export async function runPgiCrossSell(db: Q, limit = 20): Promise<number> {
  const rows = (await db.query(`${CROSS_SELL_SQL} LIMIT ${Math.max(1, Math.min(100, limit))}`)).rows;
  let n = 0;
  for (const r of rows) {
    const claim = await db.query(
      `UPDATE applications SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{pgi_cross_sell_at}', to_jsonb(now()::text))
        WHERE id::text = $1 AND metadata->>'pgi_cross_sell_at' IS NULL RETURNING id`, [r.id]);
    if (!claim.rows.length) continue;
    await db.query(
      `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, contact_id, created_by, source)
       SELECT 'BF', $1, $2, 'CALL', 'MEDIUM', now() + interval '1 day', u, $3::uuid, u, 'WORKFLOW'
         FROM (SELECT coalesce($4::uuid, (SELECT id FROM users WHERE active = true AND role = 'Admin' ORDER BY created_at LIMIT 1)) AS u) x WHERE u IS NOT NULL`,
      [`Offer PGI to ${r.business}`.slice(0, 200),
       `${r.lender_name ?? "The lender"} wants a personal guarantee on this deal. Offer Boreal Risk Management's personal guarantee insurance. If the client says yes, turn on PGI on the application and their PGI application is filled in from this file.`,
       r.contact_id, r.owner]);
    n += 1;
  }
  return n;
}
