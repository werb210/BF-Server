// BF_SERVER_REPEAT_FUNDING_v1 (Todd 2026-12-27) - funded clients who are likely to want more money soon, lined up as a
// call for the file's owner. Signals (any one): back on our website in the last 14 days, texted or called in the last
// 14 days, or about a year since funding. Skipped when they already have a newer application or the renewal engine
// already opened a renewal for them. Each funded file is flagged once (repeat_funding_signals).
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export const REPEAT_SQL = `
  SELECT a.id::text AS id, a.contact_id::text AS contact_id, a.owner_user_id::text AS owner, COALESCE(a.business_legal_name, a.name, 'A funded client') AS business,
         CASE
           WHEN EXISTS (SELECT 1 FROM visitor_sessions v WHERE v.contact_id = a.contact_id::text AND v.last_seen_at > now() - interval '14 days')
             THEN 'was back on the Boreal website this fortnight'
           WHEN EXISTS (SELECT 1 FROM communications_messages m WHERE m.contact_id = a.contact_id AND m.direction = 'inbound' AND m.created_at > now() - interval '14 days')
             THEN 'got in touch with us in the last two weeks'
           WHEN a.funded_at BETWEEN now() - interval '13 months' AND now() - interval '11 months'
             THEN 'was funded about a year ago'
         END AS reason
    FROM applications a
   WHERE a.silo = 'BF' AND a.funded_at IS NOT NULL AND a.funded_at < now() - interval '120 days' AND a.contact_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM repeat_funding_signals s WHERE s.application_id = a.id::text)
     AND NOT EXISTS (SELECT 1 FROM applications b WHERE b.contact_id = a.contact_id AND b.id <> a.id AND b.created_at > a.funded_at)
     AND NOT EXISTS (SELECT 1 FROM active_contracts k WHERE k.application_id = a.id::text AND k.status ILIKE 'renewal%')`;

export async function runRepeatFunding(db: Q, limit = 20): Promise<number> {
  const rows = (await db.query(`SELECT * FROM (${REPEAT_SQL}) x WHERE reason IS NOT NULL LIMIT ${Math.max(1, Math.min(100, limit))}`)).rows;
  let n = 0;
  for (const r of rows) {
    const claim = await db.query(`INSERT INTO repeat_funding_signals (application_id, reason) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING application_id`, [r.id, r.reason]);
    if (!claim.rows.length) continue;
    const t = await db.query(
      `INSERT INTO tasks (silo, title, body, type, priority, due_at, assignee_user_id, contact_id, created_by, source)
       SELECT 'BF', $1, $2, 'CALL', 'MEDIUM', now() + interval '1 day', u, $3::uuid, u, 'WORKFLOW'
         FROM (SELECT coalesce($4::uuid, (SELECT id FROM users WHERE active = true AND role = 'Admin' ORDER BY created_at LIMIT 1)) AS u) x
        WHERE u IS NOT NULL
       RETURNING id::text`,
      [`${r.business} may need more funding`.slice(0, 200), `Maya: this funded client ${r.reason}. A good moment to ask about more equipment, a top-up or a line of credit.`, r.contact_id, r.owner]);
    if (t.rows[0]) await db.query(`UPDATE repeat_funding_signals SET task_id = $2::uuid WHERE application_id = $1`, [r.id, t.rows[0].id]);
    n += 1;
  }
  return n;
}
