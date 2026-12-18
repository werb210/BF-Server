import type { Request } from "express";
import { pool } from "../db.js";
import { principalFromRequest } from "../auth/principal.js";
import { resolveSiloFromRequest } from "../middleware/silo.js";
import { safeHandler } from "../middleware/safeHandler.js";

export function restricted(value: unknown): boolean {
  return /^(bi|brm|pgi|bi-server|boreal (insurance|risk management)|personal guarantee insurance)$/i.test(
    String(value ?? "").trim(),
  );
}

export function pgiContext(req: Request): boolean {
  // A site can only add a denial. It can never grant access.
  for (const url of [req.headers.origin, req.headers.referer]) {
    if (url && /^https?:\/\/(?:[\w-]+\.)*boreal\.insure(?:[:/]|$)/i.test(url)) return true;
  }
  const p = principalFromRequest(req);
  const b = req.body ?? {};
  return (
    p?.kind === "applicant" ||
    [
      p?.claims.silo,
      p?.claims.iss,
      p?.serviceName,
      resolveSiloFromRequest(req),
      req.headers["x-silo"],
      req.query?.silo,
      b.silo,
      b.brand,
      b.product,
      b.team,
      b.kind,
      b.source,
      b.attribution?.silo,
      b.attribution?.product,
      b.context?.product,
      b.channel,
      b.surface,
      b.context?.silo,
      b.payload?.silo,
    ].some(restricted)
  );
}

// Do not trust a BF request header to override the persisted target of a staff tool.
export async function restrictedTarget(b: Record<string, unknown>): Promise<boolean> {
  const contacts = [b.contact_id, b.contactId, b.crmContactId].filter(Boolean).map(String);
  const applications = [b.application_id, b.applicationId].filter(Boolean).map(String);
  const to = typeof b.to === "string" ? b.to.trim() : "";
  if (!contacts.length && !applications.length && !to) return false;
  const r = await pool.query(
    `SELECT 1 FROM contacts WHERE (silo='BI' OR 'pgi_booking'=ANY(tags))
        AND (id::text=ANY($1::text[]) OR ($3<>'' AND lower(email)=lower($3))
         OR (length($4)>=10 AND right(regexp_replace(phone,'[^0-9]','','g'),10)=right($4,10)))
     UNION ALL SELECT 1 FROM applications WHERE id::text=ANY($2::text[]) AND silo='BI' LIMIT 1`,
    [contacts, applications, to, to.replace(/\D/g, "")],
  );
  return !!r.rows.length;
}

export const denyPgiAi = safeHandler(async (req, res, next) => {
  if (pgiContext(req) || (await restrictedTarget(req.body ?? {}))) {
    return res.status(403).json({ error: "human_communication_required" });
  }
  next();
});
