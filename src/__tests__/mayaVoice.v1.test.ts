// BF_SERVER_MAYA_VOICE_v1 - stage moves and SMS by a spoken yes: preview first, a one-use row for the same
// staff member, and BI files through BI-Server.
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerBySql, callsMatching } from "./helpers/answerBySql.js";

const { queryMock, transitionMock, smsMock } = vi.hoisted(() => ({ queryMock: vi.fn(), transitionMock: vi.fn(), smsMock: vi.fn() }));
vi.mock("../db", async () => {
  const actual = await vi.importActual<typeof import("../db.js")>("../db");
  return { ...actual, pool: { query: queryMock } };
});
vi.mock("../modules/applications/applications.service.js", () => ({ transitionPipelineState: transitionMock }));
vi.mock("../modules/notifications/sms.service.js", () => ({ sendSms: smsMock }));

const SECRET = "test-secret-maya-voice";
const APP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STAFF = "00000000-0000-0000-0000-0000000000d1";
const PENDING = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const svc = () => "Bearer " + jwt.sign({ kind: "service", source: "agent" }, SECRET, { algorithm: "HS256" });
const STAFF_ROW: [RegExp, unknown] = [/FROM users WHERE id::text = \$1/, { rows: [{ id: STAFF, name: "Todd W", role: "Admin" }] }];

async function buildApp() {
  const mod = await import("../routes/mayaVoice.js");
  const app = express();
  app.use(express.json());
  app.use("/api/maya", mod.default);
  return { app, mod };
}

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  queryMock.mockReset(); transitionMock.mockReset(); smsMock.mockReset();
  queryMock.mockImplementation(answerBySql([]));
});

describe("BF_SERVER_MAYA_VOICE_v1", () => {
  it("understands spoken stage names", async () => {
    const { mod } = await buildApp();
    expect(mod.resolveBfStage("in review")).toBe("In Review");
    expect(mod.resolveBfStage("off to the lender")).toBe("Off to Lender");
    expect(mod.resolveBfStage("funded")).toBeNull();
    expect(mod.resolveBiStage("under review")).toBe("under_review");
  });

  it("needs the service token and a real staff member", async () => {
    const { app } = await buildApp();
    expect((await request(app).post("/api/maya/staff/move-stage").send({})).status).toBe(401);
    expect((await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ staff_user_id: STAFF, application_id: APP, stage: "In Review" })).status).toBe(403);
  });

  it("a BF preview changes nothing and stores a one-use row", async () => {
    queryMock.mockImplementation(answerBySql([
      STAFF_ROW,
      [/FROM applications a WHERE a.id::text = \$1/, { rows: [{ pipeline_state: "Received", silo: "BF", label: "Rivera Ltd" }] }],
      [/INSERT INTO maya_pending_actions/, { rows: [{ id: PENDING }] }],
    ]));
    const { app } = await buildApp();
    const res = await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ staff_user_id: STAFF, application_id: APP, stage: "in review" });
    expect(res.body).toMatchObject({ ok: true, preview: true, pending_action_id: PENDING });
    expect(res.body.summary).toContain("Rivera Ltd");
    expect(transitionMock).not.toHaveBeenCalled();
  });

  it("refuses stages Maya may not set, and Received straight to Off to Lender", async () => {
    queryMock.mockImplementation(answerBySql([
      STAFF_ROW,
      [/FROM applications a WHERE a.id::text = \$1/, { rows: [{ pipeline_state: "Received", silo: "BF", label: "Rivera Ltd" }] }],
    ]));
    const { app } = await buildApp();
    expect((await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ staff_user_id: STAFF, application_id: APP, stage: "Funded" })).body.error).toBe("invalid_stage");
    expect((await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ staff_user_id: STAFF, application_id: APP, stage: "Off to Lender" })).body.error).toBe("invalid_transition");
  });

  it("confirm moves the file only with a valid row, and only once", async () => {
    queryMock.mockImplementation(answerBySql([
      STAFF_ROW,
      [/UPDATE maya_pending_actions SET status = 'sending'/, { rows: [{ payload: { silo: "BF", application_id: APP, label: "Rivera Ltd", from: "Received", to: "In Review" } }] }],
      [/SELECT pipeline_state FROM applications/, { rows: [{ pipeline_state: "Received" }] }],
    ]));
    const { app } = await buildApp();
    const res = await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ staff_user_id: STAFF, confirm: true, pending_action_id: PENDING });
    expect(res.body).toMatchObject({ ok: true, moved: true, to: "In Review" });
    expect(transitionMock).toHaveBeenCalledWith(expect.objectContaining({ applicationId: APP, nextState: "In Review", actorUserId: STAFF, trigger: "maya_voice" }));
    expect(callsMatching(queryMock, /SET status = 'sending'/)[0][1]).toEqual([PENDING, "stage_move", STAFF]);

    queryMock.mockImplementation(answerBySql([STAFF_ROW, [/SET status = 'sending'/, { rows: [] }]]));
    const again = await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ staff_user_id: STAFF, confirm: true, pending_action_id: PENDING });
    expect(again.status).toBe(409);
    expect(transitionMock).toHaveBeenCalledTimes(1);
  });

  it("a BI preview and confirm go through BI-Server", async () => {
    const { app, mod } = await buildApp();
    const bi = vi.fn(async (path: string) => path === "/maya/staff/application-brief"
      ? { status: 200, json: { ok: true, application: { id: APP, label: "Acme PGI", stage: "new_application" }, stages: ["new_application", "under_review"] } }
      : { status: 200, json: { ok: true } });
    mod._setBiCaller(bi);
    queryMock.mockImplementation(answerBySql([STAFF_ROW, [/INSERT INTO maya_pending_actions/, { rows: [{ id: PENDING }] }]]));
    const prev = await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ silo: "BI", staff_user_id: STAFF, application_id: APP, stage: "under review" });
    expect(prev.body).toMatchObject({ preview: true, pending_action_id: PENDING });
    queryMock.mockImplementation(answerBySql([STAFF_ROW, [/SET status = 'sending'/, { rows: [{ payload: { silo: "BI", application_id: APP, label: "Acme PGI", from: "new_application", to: "under_review" } }] }]]));
    const ok = await request(app).post("/api/maya/staff/move-stage").set("Authorization", svc()).send({ silo: "BI", staff_user_id: STAFF, confirm: true, pending_action_id: PENDING });
    expect(ok.body).toMatchObject({ ok: true, moved: true });
    expect(bi).toHaveBeenCalledWith("/maya/staff/move-stage", { application_id: APP, stage: "under_review", staff_name: "Todd W" });
  });

  it("a spoken yes sends the SMS draft once", async () => {
    queryMock.mockImplementation(answerBySql([STAFF_ROW, [/SET status = 'sending'/, { rows: [{ payload: { to: "+15875550100", body: "Hi" } }] }]]));
    smsMock.mockResolvedValue({ sid: "SM1" });
    const { app } = await buildApp();
    const res = await request(app).post("/api/maya/staff/sms-confirm").set("Authorization", svc()).send({ staff_user_id: STAFF, pending_action_id: PENDING });
    expect(res.body).toMatchObject({ ok: true, sent: true });
    expect(smsMock).toHaveBeenCalledWith({ to: "+15875550100", message: "Hi" });
    expect(callsMatching(queryMock, /SET status = 'sending'/)[0][1]).toEqual([PENDING, "sms", STAFF]);
  });
});
