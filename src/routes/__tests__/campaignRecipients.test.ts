// BF_SERVER_CAMPAIGN_RECIPIENTS_v1
import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { bearer } from "../../__tests__/helpers/staffToken.js";

const h = vi.hoisted(() => ({ q: vi.fn() }));
vi.mock("../../db.js", async (importOriginal) => {
  const real: any = await importOriginal();
  const query = (sql: unknown, params?: unknown[]) => h.q(sql, params);
  const pool = { query, connect: async () => ({ query, release: () => undefined }) };
  return { ...real, pool, db: pool, default: pool, query };
});

describe("campaign recipients", () => {
  it("lists only the people who clicked when asked", async () => {
    h.q.mockImplementation(async (sql: string) => (/FROM campaign_sends cs/.test(String(sql))
      ? { rows: [{ contact_id: "c1", name: "Ann", email: "ann@x.co", clicked_at: "2026-12-01T17:05:00Z" }] } : { rows: [] }));
    const { default: marketing } = await import("../marketing.js");
    const a = express(); a.use(express.json()); a.use("/api/marketing", marketing);
    const r = await request(a).get("/api/marketing/send-jobs/job-1/recipients?engaged=clicked").set("Authorization", bearer("Admin")).set("X-Silo", "BF");
    expect(r.status).toBe(200);
    const call = h.q.mock.calls.find(([s]) => /FROM campaign_sends cs/.test(String(s)))!;
    expect(call[1]).toEqual(["job-1", "BF", "clicked"]);
    expect(JSON.stringify(r.body)).toContain("ann@x.co");
  });
});
