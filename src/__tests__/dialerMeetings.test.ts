// BF_SERVER_DIALER_MEETINGS_v1 - book or log a meeting from the dialler after a call.
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerBySql } from "./helpers/answerBySql.js";

const h = vi.hoisted(() => ({ query: vi.fn(), create: vi.fn(), find: vi.fn() }));
vi.mock("../db.js", async () => ({ ...(await vi.importActual<any>("../db.js")), pool: { query: h.query }, dbQuery: h.query, runQuery: h.query }));
vi.mock("../services/crmMeetings/create.js", () => ({ createCrmMeeting: (...a: unknown[]) => h.create(...a) }));
vi.mock("../modules/calls/callAttribution.js", () => ({ findCallForStaff: (...a: unknown[]) => h.find(...a) }));

import { callMeetingHandler, parseMeetingRequest } from "../modules/calls/callMeeting.js";

const STAFF = "22222222-2222-4222-8222-222222222222";
const CONTACT = "33333333-3333-4333-8333-333333333333";
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.user = { userId: STAFF }; next(); });
app.post("/calls/:id/meeting", callMeetingHandler);

beforeEach(() => {
  h.query.mockReset(); h.create.mockReset(); h.find.mockReset();
  h.query.mockImplementation(answerBySql([
    [/FROM contacts WHERE id/, { rows: [{ name: "Jane Doe", email: "jane@acme.com", company_id: null }] }],
    [/INSERT INTO crm_notes/, { rows: [] }],
  ]));
  h.find.mockResolvedValue({ id: "11111111-1111-4111-8111-111111111111", contactId: CONTACT, silo: "KS" });
  h.create.mockResolvedValue({ id: "m1", graph_id: "g1", location: "https://teams.microsoft.com/l/meetup-join/x" });
});

describe("meeting from a call", () => {
  it("books a Teams meeting with the contact invited and notes the timeline", async () => {
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const r = await request(app).post("/calls/CA0123456789abcdef0123456789abcdef/meeting").send({ mode: "book", start_at: start, duration_min: 45 });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ mode: "book", title: "Meeting with Jane Doe", calendarAdded: true, invited: "jane@acme.com" });
    expect(r.body.data.joinUrl).toContain("teams.microsoft.com");
    const input = h.create.mock.calls[0][0];
    expect(input).toMatchObject({ silo: "KS", contactId: CONTACT, logOnly: false });
    expect(input.body.attendees).toEqual([{ address: "jane@acme.com", name: "Jane Doe" }]);
    expect(new Date(input.body.end_at).getTime() - new Date(input.body.start_at).getTime()).toBe(45 * 60_000);
    const note = h.query.mock.calls.find((c) => String(c[0]).includes("INSERT INTO crm_notes"))!;
    expect(String(note[1][0])).toContain("Meeting booked after a call");
  });

  it("logs a meeting that just happened, with no calendar event", async () => {
    const r = await request(app).post("/calls/CA0123456789abcdef0123456789abcdef/meeting").send({ mode: "log", notes: "Walked through the term sheet" });
    expect(r.status).toBe(201);
    expect(h.create.mock.calls[0][0]).toMatchObject({ logOnly: true });
    expect(h.create.mock.calls[0][0].body.attendees).toEqual([]);
    const note = h.query.mock.calls.find((c) => String(c[0]).includes("INSERT INTO crm_notes"))!;
    expect(String(note[1][0])).toContain("Walked through the term sheet");
  });

  it("needs a contact on the call", async () => {
    h.find.mockResolvedValue({ id: "x", contactId: null, silo: "BF" });
    const r = await request(app).post("/calls/CA0123456789abcdef0123456789abcdef/meeting").send({ mode: "log" });
    expect(r.status).toBe(409);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("refuses booking a time that has passed", () => {
    const p = parseMeetingRequest({ mode: "book", start_at: "2020-01-01T10:00:00Z" });
    expect("problem" in p && p.problem).toContain("Log");
  });
});
