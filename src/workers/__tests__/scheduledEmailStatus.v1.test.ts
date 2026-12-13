// BF_SERVER_SCHEDULED_EMAIL_STATUS_v1 - a scheduled email moves to "sent" on the contact only when it goes out.
import { describe, expect, it, vi } from "vitest";

const send = vi.fn(async () => ({ ok: true, text: async () => "" }));
vi.mock("../../modules/o365/graphClient.js", () => ({ getGraphForUser: async () => ({ fetch: send }) }));
import { startScheduledEmailWorker } from "../scheduledEmailWorker";

describe("scheduled email worker", () => {
  it("sends the draft, then marks the logged email as sent now", async () => {
    vi.useFakeTimers();
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool: any = { query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("SET status = 'sending'")) return { rows: [{ id: "s1", user_id: "u1", draft_id: "d1" }] };
      return { rows: [], rowCount: 1 };
    } };
    const w = startScheduledEmailWorker(pool);
    await vi.advanceTimersByTimeAsync(5_100);
    w.stop(); vi.useRealTimers();
    expect(send).toHaveBeenCalledWith("/me/messages/d1/send", { method: "POST" });
    const log = calls.find((c) => c.sql.includes("UPDATE crm_email_log SET scheduled_for = NULL"));
    expect(log?.params).toEqual(["s1"]);
  });
});
