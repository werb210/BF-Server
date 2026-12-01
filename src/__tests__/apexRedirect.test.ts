// BF_SERVER_APEX_REDIRECT_v1
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";

describe("boreal.financial without www", () => {
  it("sends every path and query string to the same page on www", async () => {
    const r = await request(createApp()).get("/equipment-tax-2026?utm_source=email&utm_campaign=weekly_clients_wk4").set("Host", "boreal.financial");
    expect(r.status).toBe(301);
    expect(r.headers.location).toBe("https://www.boreal.financial/equipment-tax-2026?utm_source=email&utm_campaign=weekly_clients_wk4");
  });
  it("leaves the API host alone", async () => {
    const r = await request(createApp()).get("/api/health").set("Host", "server.boreal.financial");
    expect(r.status).not.toBe(301);
  });
});
