// BF_SERVER_INTEGRATION_ERRORS_v1
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { answerBySql, callsMatching } from "./helpers/answerBySql.js";

const h = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../db.js", async (orig) => ({ ...(await orig() as any), pool: { query: (s: unknown, p?: unknown[]) => h.query(s, p) }, runQuery: (s: unknown, p?: unknown[]) => h.query(s, p) }));

import router from "../integrationErrors/routes.js";
import { recordIntegrationError } from "../integrationErrors/record.js";

const app = express();
app.use(express.json());
app.use("/api/integration-errors", router);
const as = (role: string) => "Bearer " + jwt.sign({ sub: "76767676-7676-4676-8676-767676767676", role, tokenVersion: 0, tv: 0 }, process.env.JWT_SECRET as string);

describe("integration errors", () => {
  beforeEach(() => {
    h.query.mockReset();
    h.query.mockImplementation(answerBySql([
      [/FROM integration_errors WHERE resolved_at IS NULL .*GROUP BY service/s, { rows: [{ service: "twilio", open: 2, last_at: "2026-12-07T20:00:00Z" }] }],
      [/SELECT id::text, silo, service/, { rows: [{ id: "e1", service: "twilio", kind: "sms_undelivered", message: "Text undelivered (Twilio error 30007)" }] }],
      [/UPDATE integration_errors SET resolved_at/, { rows: [], rowCount: 1 }],
    ]));
  });

  it("lists open errors with a count per service", async () => {
    const r = await request(app).get("/api/integration-errors?service=twilio").set("Authorization", as("Staff"));
    expect(r.status).toBe(200);
    expect(r.body.errors[0].kind).toBe("sms_undelivered");
    expect(r.body.services.twilio.open).toBe(2);
    expect(r.body.services.sendgrid.open).toBe(0);
    const list = callsMatching(h.query, /SELECT id::text, silo, service/)[0];
    expect(String(list[0])).toMatch(/resolved_at IS NULL/);
    expect(list[1]).toEqual(["twilio", 200]);
  });

  it("needs a signed-in staff member", async () => {
    const r = await request(app).get("/api/integration-errors");
    expect([401, 403]).toContain(r.status);
  });

  it("resolves one error, or all for a service", async () => {
    expect((await request(app).post("/api/integration-errors/e1/resolve").set("Authorization", as("Admin"))).body.resolved).toBe(1);
    const all = await request(app).post("/api/integration-errors/resolve-all").set("Authorization", as("Admin")).send({ service: "sendgrid" });
    expect(all.body.ok).toBe(true);
    expect(String(callsMatching(h.query, /UPDATE integration_errors SET resolved_at/).pop()![0])).toMatch(/service = \$2/);
  });

  it("recording never throws, even when the insert fails", async () => {
    process.env.INTEGRATION_ERRORS_IN_TESTS = "1";
    try {
      h.query.mockImplementation(answerBySql([[/INSERT INTO integration_errors/, new Error("db down")]]));
      await expect(recordIntegrationError({ service: "signnow", kind: "api_error", message: "x" })).resolves.toBeUndefined();
      h.query.mockImplementation(answerBySql([]));
      await recordIntegrationError({ service: "microsoft", kind: "send_failed", message: "graph 403", target: "a@b.com" });
      expect(callsMatching(h.query, /INSERT INTO integration_errors/).pop()![1]).toEqual(["BF", "microsoft", "send_failed", "graph 403", "a@b.com", "{}"]);
    } finally { delete process.env.INTEGRATION_ERRORS_IN_TESTS; }
  });
});
