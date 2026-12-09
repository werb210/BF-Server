// BF_SERVER_LINKEDIN_EVENTS_v1 (Todd 2026-12-08) - create a LinkedIn event for one of Boreal's company pages (Events
// Management API), with LinkedIn's registration form, and post it on the page so it can be found. People who register
// arrive through Lead Sync (event leads); for an event published from a BI marketing event they also join that event
// in BI-Server and, once marked lender or bank, reach the PGI register.
import { defaultHttp, liRest, type Http, type Q } from "./adsAuth.js";

export type EventInput = {
  organizationId: string; name: string; description?: string | null; startsAt: Date; endsAt: Date;
  format: "online" | "in_person"; url?: string | null;
  address?: { line1?: string | null; city?: string | null; region?: string | null; country?: string | null; postalCode?: string | null } | null;
  silo: string; biEventId?: string | null; userId?: string | null;
};

/** Registration forms on LinkedIn need a privacy policy; each silo's own. */
export function privacyUrlFor(silo: string): string {
  return silo === "BI" ? "https://www.boreal.insure/privacy" : "https://boreal.financial/privacy";
}
export const eventUrl = (id: string) => `https://www.linkedin.com/events/${id}/`;

export function eventBody(e: EventInput): Record<string, unknown> {
  const endsAt = e.endsAt.getTime();
  const url = e.url?.trim() || undefined;
  const addr = e.address ?? {};
  const address: Record<string, string> = {};
  if (addr.line1) address.line1 = addr.line1;
  if (addr.city) address.city = addr.city;
  if (addr.region) address.geographicArea = addr.region;
  if (addr.postalCode) address.postalCode = addr.postalCode;
  if (addr.country) address.country = addr.country.toUpperCase().slice(0, 2);
  const type = e.format === "in_person"
    ? { inPerson: { endsAt, ...(url ? { url } : {}), address } }
    : { online: { format: { external: { endsAt, ...(url ? { url } : {}) } } } };
  return {
    name: { localized: { en_US: e.name.slice(0, 255) } },
    ...(e.description ? { description: { localized: { en_US: e.description.slice(0, 5000) } } } : {}),
    organizer: `urn:li:organization:${e.organizationId}`,
    startsAt: e.startsAt.getTime(),
    type,
    leadGenFormSpec: { privacyPolicyUrl: privacyUrlFor(e.silo) },
  };
}

export type CreatedEvent = { event_id: string; url: string; posted: boolean; post_error?: string };

export async function createLinkedInEvent(db: Q, e: EventInput, http: Http = defaultHttp): Promise<CreatedEvent> {
  const { body, res } = await liRest("/events", { method: "POST", body: JSON.stringify(eventBody(e)) }, http);
  const id = String(body?.id ?? res.headers.get("x-restli-id") ?? "").replace(/^urn:li:event:/, "");
  if (!/^\d+$/.test(id)) throw new Error("LinkedIn created the event but did not say its id.");
  const url = eventUrl(id);
  // An event has to be posted before it is shown on the page and can be fetched or edited.
  let posted = false; let postError: string | undefined;
  try {
    await liRest("/posts", {
      method: "POST",
      body: JSON.stringify({
        author: `urn:li:organization:${e.organizationId}`,
        commentary: (e.description || e.name).slice(0, 2900),
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        content: { reference: { id: `urn:li:event:${id}` } },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      }),
    }, http);
    posted = true;
  } catch (err) {
    postError = String((err as Error)?.message ?? err).slice(0, 300);
    console.warn("[linkedin_events] event created but the page post failed", { id, message: postError });
  }
  await db.query(
    `INSERT INTO linkedin_events (event_id, organization_id, silo, bi_event_id, name, url, starts_at, posted, created_by, ends_at, join_url)
     VALUES ($1, $2, $3, $4::uuid, $5, $6, $7, $8, $9::uuid, $10, $11)
     ON CONFLICT (event_id) DO UPDATE SET posted = EXCLUDED.posted`,
    [id, e.organizationId, e.silo, e.biEventId ?? null, e.name, url, e.startsAt.toISOString(), posted, e.userId ?? null, e.endsAt.toISOString(), e.url?.trim() || null], // BF_SERVER_LINKEDIN_MORE_v1 - end time and join link for reminders
  );
  return { event_id: id, url, posted, ...(postError ? { post_error: postError } : {}) };
}
