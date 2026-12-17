import type { Q } from "../services/linkedin/adsAuth.js";
import jwt from "jsonwebtoken";
import { BF_SERVER_AUDIENCE } from "../auth/serviceTokens.js";

export const enabled = () => process.env.PGI_EVENTS_ENABLED === "true";

export function authorized(token: string): boolean {
  // A lease credential must not authenticate against general staff/service routes.
  const secret = process.env.PGI_EVENTS_JWT_SECRET?.trim();
  const otherKeys = [
    process.env.JWT_SECRET,
    process.env.BI_SERVICE_JWT_SECRET,
    process.env.AGENT_SERVICE_JWT_SECRET,
    process.env.BACKEND_SERVICE_TOKEN,
  ];
  if (!secret || secret.length < 32 || otherKeys.some((k) => k?.trim() === secret)) return false;
  try {
    const c = jwt.verify(token, secret, {
      algorithms: ["HS256"],
      issuer: "bi-server",
      audience: BF_SERVER_AUDIENCE,
      maxAge: "5m",
    });
    const now = Date.now() / 1000;
    return (
      typeof c !== "string" &&
      c.aud === BF_SERVER_AUDIENCE &&
      c.kind === "service" &&
      c.silo === "BI" &&
      c.scope === "pgi:events" &&
      typeof c.iat === "number" &&
      typeof c.exp === "number" &&
      c.iat <= now &&
      c.exp > now &&
      c.exp - c.iat <= 300
    );
  } catch {
    return false;
  }
}

type Event = {
  source: "linkedin_mail" | "linkedin_form" | "microsoft_bookings";
  account: string;
  id: string;
  revision: string;
  at: Date;
  kind: "acceptance_notice" | "message_notice" | "lead" | "created" | "updated" | "cancelled";
  review?: boolean;
  evidence: Record<string, string | number | null>;
};

export async function enqueue(db: Q, e: Event): Promise<boolean> {
  if (!enabled() || !e.account || !e.id || !e.revision || !Number.isFinite(+e.at)) return false;
  const r = await db.query(
    `INSERT INTO pgi_events(source,account,external_id,revision,kind,occurred_at,evidence,state)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
     ON CONFLICT DO NOTHING RETURNING id`,
    [
      e.source,
      e.account,
      e.id,
      e.revision,
      e.kind,
      e.at.toISOString(),
      JSON.stringify(e.evidence),
      e.review ? "review" : "ready",
    ],
  );
  return r.rows.length === 1;
}

// Pull delivery. A consumer crash redelivers the same event ID with a new lease.
// Earlier unacknowledged changes block later revisions for the same appointment.
export async function claim(db: Q) {
  await db.query(`UPDATE pgi_events SET state='dead' WHERE state='leased' AND attempts>=6 AND available_at<=now()`);
  const r = await db.query(
    `WITH due AS (
       SELECT e.id FROM pgi_events e
       WHERE e.silo='BI' AND e.state IN ('ready','leased') AND e.available_at<=now() AND e.attempts<6
         AND NOT EXISTS (SELECT 1 FROM pgi_events p
           WHERE (p.source,p.account,p.external_id)=(e.source,e.account,e.external_id)
             AND (p.occurred_at,p.received_at,p.id)<(e.occurred_at,e.received_at,e.id)
             AND p.state NOT IN ('delivered','dismissed'))
         AND NOT EXISTS (SELECT 1 FROM pgi_events previous
           WHERE e.source='pgi_page' AND previous.source='pgi_page'
             AND previous.external_id=e.evidence->>'previous' AND previous.state NOT IN ('delivered','dismissed'))
       ORDER BY e.received_at,e.id LIMIT 25 FOR UPDATE SKIP LOCKED
     )
     UPDATE pgi_events e SET state='leased',lease=gen_random_uuid(),attempts=attempts+1,
       available_at=now()+interval '2 minutes' * (1 << attempts)
     FROM due WHERE e.id=due.id
     RETURNING e.id,e.lease,e.silo,e.source,e.account,e.external_id,e.revision,e.kind,
       e.occurred_at,e.received_at,e.evidence,e.resolution,e.available_at AS lease_until`,
  );
  return r.rows;
}

export async function acknowledge(db: Q, id: string, lease: string) {
  const r = await db.query(
    `UPDATE pgi_events SET state='delivered',delivered_at=coalesce(delivered_at,now())
     WHERE silo='BI' AND id::text=$1 AND lease::text=$2
       AND (state='delivered' OR (state='leased' AND available_at>now())) RETURNING id`,
    [id, lease],
  );
  return r.rows.length === 1;
}
