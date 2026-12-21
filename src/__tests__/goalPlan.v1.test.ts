// BF_SERVER_GOAL_PLAN_v1
import { describe, expect, it, vi } from "vitest";
vi.mock("../db.js", () => ({ pool: { query: vi.fn(async (sql: string) => {
  if (sql.includes("generate_series")) return { rows: [
    { user_id: "u1", name: "Todd", month: "2027-01", funding_target: "2000000", commission_target: null, funded: "0", commission: "0" },
    { user_id: "u1", name: "Todd", month: "2027-02", funding_target: null, commission_target: "40000", funded: "150000", commission: "3000" },
  ] };
  return { rows: [] };
}) } }));
import { goalPlan } from "../services/reports/data6.js";

describe("year goal plan", () => {
  it("groups twelve months per person with targets and actuals", async () => {
    const r = await goalPlan("2027", { role: "Admin", userId: "u1" } as any);
    expect(r.year).toBe(2027);
    expect(r.canEdit).toBe(true);
    expect(r.people[0].months[0]).toMatchObject({ month: "2027-01", fundingTarget: 2000000, commissionTarget: null });
    expect(r.people[0].months[1]).toMatchObject({ funded: 150000, commission: 3000, commissionTarget: 40000 });
  });
});
