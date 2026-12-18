import { permitted, audienceHashes } from "../../pgi/ads.js";
// BF_SERVER_LINKEDIN_AUDIENCE_PUSH_v1 - Matched Audiences sent straight to LinkedIn (no CSV download and upload).
//
// The same ideal-client list as the hashed CSV (googleAdsCustomerMatch: funded clients, SHA-256 of the lowercased,
// trimmed email; never phone numbers, never raw emails) goes to one DMP segment per silo and list type:
// "seed" (ideal clients, filtered) and "exclusion" (every funded client). The first send creates the segment on the ad
// account; later sends add the new people and remove the ones no longer on the list, so the audience tracks the CRM.
// LinkedIn needs at least 300 matched members before it will serve an audience.
import { buildLinkedInAudienceCsv, type IcpFilters } from "../googleAdsCustomerMatch.js";
import { accountUrn, adsAccountId, adsConnected, defaultHttp, liRest, type Http, type Q } from "./adsAuth.js";

export type AudienceKind = "seed" | "exclusion";
export type PushResult = { configured: boolean; segmentId?: string; name?: string; created?: boolean; total: number; added: number; removed: number; error?: string };

const BATCH = 5000; // LinkedIn's limit per BATCH_CREATE on /dmpSegments/{id}/users
const SHA256 = /^[0-9a-f]{64}$/;

export function audienceName(silo: string, kind: AudienceKind): string {
  if (silo==="BI") return "BRM PGI - "+kind;
  return kind === "seed" ? `Boreal ${silo} - ideal funded clients` : `Boreal ${silo} - all funded clients (exclude)`;
}

export async function hashedEmails(silo: string, filters: IcpFilters, kind: AudienceKind): Promise<string[]> {
  const { csv } = await buildLinkedInAudienceCsv(silo, filters, kind);
  return Array.from(new Set(csv.split("\n").slice(1).map((l) => l.trim().toLowerCase()).filter((h) => SHA256.test(h))));
}

async function sendUsers(http: Http, segmentId: string, action: "ADD" | "REMOVE", hashes: string[]): Promise<void> {
  for (let i = 0; i < hashes.length; i += BATCH) {
    const elements = hashes.slice(i, i + BATCH).map((h) => ({ action, userIds: [{ idType: "SHA256_EMAIL", idValue: h }] }));
    const {body} = await liRest(`/dmpSegments/${encodeURIComponent(segmentId)}/users`, { method: "POST", restliMethod: "BATCH_CREATE", body: JSON.stringify({ elements }) }, http);
    if (body.elements?.some((e:any)=>e.error || Number(e.status)>=400)) throw new Error("Audience batch refused");
  }
}

export type PushDeps = { db: Q; http?: Http; hashes?: (silo: string, filters: IcpFilters, kind: AudienceKind) => Promise<string[]>; sleep?: (ms: number) => Promise<void> };

export async function pushLinkedInAudience(deps: PushDeps, silo: string, kind: AudienceKind, filters: IcpFilters): Promise<PushResult> {
  const { db } = deps;
  const http = deps.http ?? defaultHttp;
  const account = adsAccountId();
  if (!adsConnected() || !account || (silo==="BI" && !await permitted(db,"rw_dmp_segments"))) return { configured: false, total: 0, added: 0, removed: 0 };
  const current = silo==="BI" ? await audienceHashes(db,kind) : await (deps.hashes ?? hashedEmails)(silo, filters, kind);
  const name = audienceName(silo, kind);
  // Keep PGI permissions and member diffs separate from legacy funded lists and other accounts.
  const segmentKind = silo==="BI" ? `pgi_${account}_${kind}` : kind;
  try {
    const existing = await db.query(`SELECT segment_id FROM linkedin_audiences WHERE silo = $1 AND kind = $2`, [silo, segmentKind]);
    let segmentId = existing.rows[0]?.segment_id ? String(existing.rows[0].segment_id) : "";
    let created = false;
    if (!segmentId) {
      const { res } = await liRest("/dmpSegments", {
        method: "POST",
        body: JSON.stringify({ name, sourcePlatform: "DIRECT_API", account: accountUrn(account), type: "USER", destinations: [{ destination: "LINKEDIN" }] }),
      }, http);
      segmentId = String(res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id") ?? "").replace(/^urn:li:dmpSegment:/, "");
      if (!segmentId) throw new Error("LinkedIn created the audience but did not say its id.");
      await db.query(
        `INSERT INTO linkedin_audiences (silo, kind, segment_id, name) VALUES ($1, $2, $3, $4)
         ON CONFLICT (silo, kind) DO UPDATE SET segment_id = EXCLUDED.segment_id, name = EXCLUDED.name`,
        [silo, segmentKind, segmentId, name],
      );
      created = true;
      await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(5000); // LinkedIn: wait 5 s before adding users
    }
    const prev = await db.query(`SELECT email_sha256 FROM linkedin_audience_members WHERE silo = $1 AND kind = $2`, [silo, segmentKind]);
    const before = new Set<string>(prev.rows.map((r: any) => String(r.email_sha256)));
    const now = new Set(current);
    const add = current.filter((h) => !before.has(h));
    const remove = [...before].filter((h) => !now.has(h));
    if (silo === "BI") await sendUsers(http, segmentId, "REMOVE", remove);
    await sendUsers(http, segmentId, "ADD", add);
    if (silo !== "BI") await sendUsers(http, segmentId, "REMOVE", remove);
    if (add.length) {
      await db.query(
        `INSERT INTO linkedin_audience_members (silo, kind, email_sha256) SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING`,
        [silo, segmentKind, add],
      );
    }
    if (remove.length) await db.query(`DELETE FROM linkedin_audience_members WHERE silo = $1 AND kind = $2 AND email_sha256 = ANY($3::text[])`, [silo, segmentKind, remove]);
    await db.query(`UPDATE linkedin_audiences SET last_pushed_at = now(), last_count = $3, last_error = NULL WHERE silo = $1 AND kind = $2`, [silo, segmentKind, current.length]);
    return { configured: true, segmentId, name, created, total: current.length, added: add.length, removed: remove.length };
  } catch (err) {
    const error = String((err as Error)?.message ?? err).slice(0, 300);
    console.warn("[linkedin_audiences] push failed", { silo, kind, message: error });
    await db.query(`UPDATE linkedin_audiences SET last_error = $3 WHERE silo = $1 AND kind = $2`, [silo, segmentKind, error])
      .catch((e: unknown) => console.warn("[linkedin_audiences] could not record the error", { message: (e as Error)?.message }));
    return { configured: true, name, total: current.length, added: 0, removed: 0, error };
  }
}

export async function listLinkedInAudiences(db: Q, silo: string): Promise<Array<{ kind: string; name: string; segment_id: string; last_pushed_at: string | null; last_count: number | null; last_error: string | null }>> {
  const r = await db.query(`SELECT kind, name, segment_id, last_pushed_at, last_count, last_error FROM linkedin_audiences WHERE silo = $1 ORDER BY kind`, [silo]);
  return r.rows as any;
}
