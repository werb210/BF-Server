// BF_SERVER_CALL_TASKS_AUTO_v1
import { describe, expect, it } from "vitest";
import { createCallTasks } from "../services/calls/autoCallSummary.js";

const T = "11111111-1111-4111-8111-111111111111";
const STAFF = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const C = "44444444-4444-4444-8444-444444444444";

describe("call follow-up tasks are created", () => {
  it("for the staff member on the call", async () => {
    const calls: any[] = [];
    const n = await createCallTasks(async (sql, params) => { calls.push([sql, params]); return { rows: sql.includes("INSERT INTO tasks") ? [{ id: "x" }] : [] }; },
      { transcript_id: T, contact_id: C, silo: "BI", staff_user_id: STAFF }, [{ title: "Send the term sheet", type: "EMAIL", dueInDays: 1 }]);
    expect(n).toBe(1);
    expect(calls[0][1][4]).toBe(STAFF);
  });
  it("falls back to the contact's owner, and does nothing with no owner", async () => {
    const q = (owner: string | null) => async (sql: string) => ({ rows: sql.includes("FROM contacts") ? (owner ? [{ owner_id: owner }] : []) : sql.includes("INSERT") ? [{ id: "x" }] : [] });
    expect(await createCallTasks(q(OWNER), { transcript_id: T, contact_id: C, silo: "BF", staff_user_id: null }, [{ title: "Call back", type: "CALL", dueInDays: 2 }])).toBe(1);
    expect(await createCallTasks(q(null), { transcript_id: T, contact_id: C, silo: "BF", staff_user_id: null }, [{ title: "Call back", type: "CALL", dueInDays: 2 }])).toBe(0);
  });
});
