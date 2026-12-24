// BF_SERVER_AUTOMATIONS_BI_v1
import { describe, expect, it, vi } from "vitest";
import { catalogStatic, libraryItems, offeredIn, biLibraryItems } from "../library.js";
import { normalizeSettings, validateGraph, isBiSubject } from "../graph.js";
import { runGraphAction } from "../graphActions.js";
import { buildContext } from "../automationContext.js";

describe("catalog per silo", () => {
  it("BI offers PGI triggers and actions and none of the BF-record ones", () => {
    const bi = catalogStatic("BI", { email: ["Lender intro"], linkedin: ["Banks"] });
    const triggers = bi.triggers.map((t) => t.type);
    const actions = bi.actions.map((a) => a.action);
    expect(triggers).toContain("bi.application.stage_changed");
    expect(triggers).toContain("bi.contact.replied");
    expect(triggers).not.toContain("application.stage_changed");
    expect(actions).toEqual(expect.arrayContaining(["bi_set_stage", "bi_send_email", "create_task", "notify_staff", "webhook"]));
    expect(actions).not.toContain("send_email");
    expect(bi.actions.find((a) => a.action === "bi_add_to_email_sequence")!.params[0]!.options).toEqual(["Lender intro"]);
    expect(bi.actions.find((a) => a.action === "bi_add_to_linkedin_sequence")!.params[0]!.options).toEqual(["Banks"]);
  });
  it("BF keeps its own triggers and gets the new generic actions, not the PGI ones", () => {
    const bf = catalogStatic("BF");
    expect(bf.triggers.map((t) => t.type)).not.toContain("bi.quote.ready");
    expect(bf.actions.map((a) => a.action)).toEqual(expect.arrayContaining(["send_simple_email", "unenroll_workflow", "send_email"]));
    expect(bf.actions.map((a) => a.action)).not.toContain("bi_set_stage");
    expect(offeredIn("create_task", "BI")).toBe(true);
  });
  it("every ready-made PGI workflow is valid and BI only", () => {
    for (const item of biLibraryItems()) {
      expect(validateGraph(item.graph, normalizeSettings(item.settings), item.goal, {})).toEqual([]);
      expect(offeredIn(item.graph.triggers[0]!.type, "BI")).toBe(true);
      expect(offeredIn(item.graph.triggers[0]!.type, "BF")).toBe(false);
    }
    expect(libraryItems().length).toBeGreaterThan(biLibraryItems().length);
  });
});

describe("BI records", () => {
  it("recognises BI subjects and does not look them up in BF tables", async () => {
    expect(isBiSubject("bi-app:11111111-1111-4111-8111-111111111111")).toBe(true);
    expect(isBiSubject("11111111-1111-4111-8111-111111111111")).toBe(false);
    const q = vi.fn(async () => ({ rows: [] }));
    const ctx = await buildContext(q as any, { trigger: "bi.quote.ready", silo: "BI", applicationId: "bi-app:11111111-1111-4111-8111-111111111111", data: { first_name: "Sam", business_name: "Acme" } });
    expect(q).not.toHaveBeenCalled();
    expect(ctx).toMatchObject({ silo: "BI", first_name: "Sam", business_name: "Acme", application_id: "bi-app:11111111-1111-4111-8111-111111111111" });
  });

  it("sends PGI actions to BI-Server with the rendered text", async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-long-enough";
    const biFetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: "email sent" }) }));
    const deps: any = { query: vi.fn(async () => ({ rows: [] })), now: () => new Date(), sendSms: vi.fn(), notifyClient: vi.fn(), biFetch };
    const e = { id: "e1", rule_id: "r1", silo: "BI", contact_id: null, application_id: "bi-app:11111111-1111-4111-8111-111111111111", context: { first_name: "Sam" } };
    const out = await runGraphAction(deps, e, { id: "n", kind: "action", action: "bi_send_email", params: { subject: "Hi {{first_name}}", body: "Body" }, next: null });
    expect(out).toBe("email sent");
    const [url, init] = biFetch.mock.calls[0] as any;
    expect(url).toMatch(/\/api\/v1\/bi\/internal\/automation\/action$/);
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ action: "bi_send_email", subject: { type: "application", id: "11111111-1111-4111-8111-111111111111" }, params: { subject: "Hi Sam" } });
  });

  it("a PGI action outside the BI silo is skipped, and a failure throws so the engine retries", async () => {
    const biFetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) }));
    const deps: any = { query: vi.fn(async () => ({ rows: [] })), now: () => new Date(), sendSms: vi.fn(), notifyClient: vi.fn(), biFetch };
    const node: any = { id: "n", kind: "action", action: "bi_set_stage", params: { stage: "quoted" }, next: null };
    expect(await runGraphAction(deps, { silo: "BF", application_id: "x", context: {} }, node)).toMatch(/^skip:/);
    await expect(runGraphAction(deps, { silo: "BI", application_id: "bi-contact:11111111-1111-4111-8111-111111111111", context: {} }, node)).rejects.toThrow(/500/);
  });

  it("unenroll_workflow closes the other workflow's active enrollment for the same record", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const deps: any = { query, now: () => new Date(), sendSms: vi.fn(), notifyClient: vi.fn() };
    const out = await runGraphAction(deps, { id: "e1", silo: "BI", contact_id: null, application_id: "bi-app:x", context: {} }, { id: "n", kind: "action", action: "unenroll_workflow", params: { workflowId: "w2" }, next: null } as any);
    expect(out).toContain("left workflow w2");
    expect((query.mock.calls[0] as any)[0]).toContain("application_id = $2");
  });
});
