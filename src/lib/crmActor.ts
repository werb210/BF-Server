// BF_SERVER_CRM_HISTORY_RECYCLE_v1 - tell the database who is changing a contact or company, and how, so the field
// history (crm_field_history) and the recycle bin (crm_deleted_records) can say "Todd, from the portal" instead of
// "system". The setting is transaction-local, so it lasts exactly one statement when used as a FROM / USING source:
//
//   UPDATE contacts SET ... FROM ${crmActorSource(n)} WHERE id = $k      params: [..., actorId, source]
//   DELETE FROM contacts USING ${crmActorSource(n)} WHERE ...
//
// Inside an explicit transaction, call setCrmActor(client, ...) once after BEGIN instead.

export type CrmChangeSource = "staff" | "import" | "merge" | "email" | "restore" | "system" | "api" | "mobile";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The staff user behind a request, or null. */
export function crmActorId(req: any): string | null {
  const id = String(req?.user?.id ?? req?.user?.userId ?? "").trim();
  return UUID_RE.test(id) ? id : null;
}

/** A one-row source that sets the actor for the statement it appears in. Uses params $n (actor id) and $n+1 (source). */
export function crmActorSource(n: number): string {
  return `(SELECT set_config('bf.actor_id', coalesce($${n}::text, ''), true) AS _bf_a, set_config('bf.change_source', coalesce($${n + 1}::text, ''), true) AS _bf_s) _bf_actor`;
}

/** The two params crmActorSource expects, in order. */
export function crmActorParams(req: any, source: CrmChangeSource = "staff"): [string | null, string] {
  return [crmActorId(req), source];
}

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

/** For an open transaction: every later statement in it is attributed to this actor and source. */
export async function setCrmActor(client: Queryable, actorId: string | null, source: CrmChangeSource): Promise<void> {
  await client.query(
    `SELECT set_config('bf.actor_id', coalesce($1::text, ''), true), set_config('bf.change_source', $2::text, true)`,
    [actorId && UUID_RE.test(actorId) ? actorId : null, source],
  );
}
