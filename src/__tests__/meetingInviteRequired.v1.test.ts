// BF_SERVER_MEETING_INVITE_REQUIRED_v1 + BF_SERVER_BI_MEETING_INVITES_v1
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ query: vi.fn(), graph: vi.fn() }));
vi.mock("../db.js", async () => ({ ...(await vi.importActual<any>("../db.js")), pool: { query: h.query }, dbQuery: h.query, runQuery: h.query }));
vi.mock("../modules/o365/graphClient.js", () => ({ getGraphForUser: (...a: unknown[]) => h.graph(...a) }));
vi.mock("../services/biOutreach.js", () => ({ bumpBiOutreachToDemoBooked: vi.fn() }));
vi.mock("../services/teams/autoRecord.js", () => ({ enableAutoRecording: vi.fn() }));

import meetingsRoutes, { biMeetingsRouter } from "../routes/crm/meetings.js";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.user = { userId: "22222222-2222-4222-8222-222222222222" }; next(); });
app.use("/contacts/:id/meetings", meetingsRoutes);
app.use("/bi-meetings", biMeetingsRouter);
const body = { title: "Intro", start_at: "2027-01-05T16:00:00Z", end_at: "2027-01-05T16:30:00Z", meeting_type: "teams", online: true, attendees: [{ address: "jane@bank.com" }] };

beforeEach(() => {
  h.query.mockReset(); h.graph.mockReset();
  h.query.mockResolvedValue({ rows: [{ id: "m1", location: "https://teams.microsoft.com/l/x", graph_id: "g1" }] });
});

describe("meeting invites must really go out", () => {
  it("refuses with a clear error when Microsoft is not connected, and saves nothing", async () => {
    h.graph.mockResolvedValue(null);
    const r = await request(app).post("/contacts/33333333-3333-4333-8333-333333333333/meetings").send(body);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("meeting_invite_not_sent");
    expect(r.body.error).toMatch(/Microsoft connection has lapsed/);
    expect(h.query.mock.calls.some((c) => /INSERT INTO crm_meetings/.test(String(c[0])))).toBe(false);
  });
  it("BI meeting sends a real Outlook invite and returns the Teams link", async () => {
    const fetch = vi.fn(async (path: string) => path === "/me/events"
      ? { ok: true, json: async () => ({ id: "g1", onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/x" } }) }
      : { ok: true, json: async () => ({ userPrincipalName: "todd@boreal.financial" }) });
    h.graph.mockResolvedValue({ fetch });
    const r = await request(app).post("/bi-meetings").send(body);
    expect(r.status).toBe(201);
    expect(r.body.data.join_url).toContain("teams.microsoft.com");
    expect(fetch.mock.calls[0][0]).toBe("/me/events");
  });
  it("BI meeting needs an attendee", async () => {
    const r = await request(app).post("/bi-meetings").send({ ...body, attendees: [] });
    expect(r.status).toBe(400);
  });
});
