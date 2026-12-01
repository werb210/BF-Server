// BF_SERVER_BOARD_ORDER_v1 / BF_SERVER_TASK_BULK_REMINDERS_v1 / BF_SERVER_COPY_ACCESS_v1 - on the real schema.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { bearer, STAFF_USER_ID } from "./helpers/staffToken.js";

vi.mock("../modules/automation/automationEngine.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitAutomationEvent: vi.fn(async () => undefined),
}));
vi.mock("../modules/o365/todoSync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mirrorTaskToTodo: vi.fn(async () => null),
}));

const tag = "bot" + Math.floor(Math.random() * 1e9);
const apps = [randomUUID(), randomUUID(), randomUUID()];
const otherUser = randomUUID();
const newUser = randomUUID();
const teamId = randomUUID();

async function app() {
  const { default: portal } = await import("../routes/portal.js");
  const { default: tasks } = await import("../routes/tasks.js");
  const { default: users } = await import("../routes/users.js");
  const a = express(); a.use(express.json());
  a.use("/api/portal", portal); a.use("/api/tasks", tasks); a.use("/api/users", users);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message ?? err) }));
  return a;
}

describe("board order, bulk task tools and copy access", () => {
  beforeAll(async () => {
    await pool.query(`INSERT INTO users (id, email, role, active) VALUES ($1, $2, 'Admin', true) ON CONFLICT (id) DO NOTHING`, [STAFF_USER_ID, `staff-${tag}@example.com`]);
    await pool.query(`INSERT INTO users (id, email, role, active, silo, silos, record_visibility, first_name) VALUES ($1, $2, 'Staff', true, 'BF', ARRAY['BF','BI'], 'team', $3)`, [otherUser, `other-${tag}@example.com`, `Other ${tag}`]);
    await pool.query(`INSERT INTO users (id, email, role, active, silo, silos, first_name) VALUES ($1, $2, 'Marketing', true, 'SLF', ARRAY['SLF'], $3)`, [newUser, `new-${tag}@example.com`, `New ${tag}`]);
    await pool.query(`INSERT INTO sales_teams (id, name) VALUES ($1, $2)`, [teamId, `Team ${tag}`]);
    await pool.query(`INSERT INTO sales_team_members (team_id, user_id) VALUES ($1, $2)`, [teamId, otherUser]);
    for (const [i, id] of apps.entries()) {
      await pool.query(
        `INSERT INTO applications (id, name, created_at, updated_at, pipeline_state, status, source, silo) VALUES ($1, $2, now(), now() - make_interval(mins => $3::int), 'In Review', 'RECEIVED', 'test', 'BF')`,
        [id, `App ${i} ${tag}`, i],
      );
    }
  });
  afterAll(async () => {
    const warn = (e: unknown) => console.warn("cleanup", String(e));
    await pool.query(`DELETE FROM tasks WHERE title LIKE $1`, [`%${tag}`]).catch(warn);
    await pool.query(`DELETE FROM applications WHERE id::text = ANY($1::text[])`, [apps]).catch(warn);
    await pool.query(`DELETE FROM sales_team_members WHERE team_id = $1`, [teamId]).catch(warn);
    await pool.query(`DELETE FROM sales_teams WHERE id = $1`, [teamId]).catch(warn);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[otherUser, newUser]]).catch(warn);
  });

  it("keeps the order staff dragged cards into, and clears it when a card changes stage", async () => {
    const a = await app();
    const order = [apps[2], apps[0], apps[1]];
    const r = await request(a).post("/api/portal/applications/board-order").set("Authorization", bearer("Admin"))
      .send({ stage: "In Review", ids: order });
    expect(r.status).toBe(200);
    expect(r.body.updated).toBe(3);
    const pos = await pool.query(`SELECT id::text, board_position FROM applications WHERE id::text = ANY($1::text[]) ORDER BY board_position`, [apps]);
    expect(pos.rows.map((x: any) => x.id)).toEqual(order);
    await pool.query(`UPDATE applications SET pipeline_state = 'Documents Required' WHERE id = $1`, [apps[2]]);
    const moved = await pool.query(`SELECT board_position FROM applications WHERE id = $1`, [apps[2]]);
    expect(moved.rows[0].board_position).toBeNull();
  });

  it("reassigns, re-prioritises, pushes due dates and adds reminders in bulk; the worker sends the extra reminder once", async () => {
    const a = await app();
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const t = await pool.query(`INSERT INTO tasks (silo, title, assignee_user_id, due_at) VALUES ('BF', $1, $2, '2027-01-10T15:00:00Z') RETURNING id::text`, [`Task ${n} ${tag}`, STAFF_USER_ID]);
      ids.push(t.rows[0].id);
    }
    const post = (body: any) => request(a).post("/api/tasks/bulk").set("Authorization", bearer("Admin")).set("X-Silo", "BF").send({ ids, ...body });
    expect((await post({ action: "reassign", assignee_user_id: otherUser })).body.data).toMatchObject({ updated: 2 });
    expect((await post({ action: "set_priority", priority: "HIGH" })).body.data).toMatchObject({ updated: 2 });
    expect((await post({ action: "set_due", shift_days: 2 })).body.data).toMatchObject({ updated: 2 });
    expect((await post({ action: "add_reminder", remind_at: "2020-01-01T00:00:00Z" })).body.data).toMatchObject({ updated: 2 });
    const rows = await pool.query(`SELECT assignee_user_id::text, priority, due_at FROM tasks WHERE id = ANY($1::uuid[])`, [ids]);
    for (const row of rows.rows as any[]) {
      expect(row).toMatchObject({ assignee_user_id: otherUser, priority: "HIGH" });
      expect(new Date(row.due_at).toISOString()).toBe("2027-01-12T15:00:00.000Z");
    }
    const { runExtraReminders } = await import("../workers/taskRemindersWorker.js");
    await runExtraReminders(pool as any);
    await runExtraReminders(pool as any);
    const n = await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE ref_id = ANY($1) AND type = 'task_reminder'`, [ids]);
    expect(n.rows[0].n).toBe(2);
  });

  it("saves extra reminders on a task and lists them", async () => {
    const a = await app();
    const c = await request(a).post("/api/tasks").set("Authorization", bearer("Admin")).set("X-Silo", "BF")
      .send({ title: `Remind me ${tag}`, due_at: "2027-02-01T15:00:00Z", extra_reminders: ["2027-01-30T15:00:00Z", "2027-01-31T15:00:00Z", "junk"] });
    expect(c.status).toBe(200);
    const list = await request(a).get("/api/tasks?view=all").set("Authorization", bearer("Admin")).set("X-Silo", "BF");
    const task = (list.body.data?.tasks ?? list.body.tasks).find((t: any) => t.title === `Remind me ${tag}`);
    expect(task.extra_reminders).toHaveLength(2);
  });

  it("copies one person's access onto another", async () => {
    const a = await app();
    const r = await request(a).post(`/api/users/${newUser}/copy-access`).set("Authorization", bearer("Admin")).send({ from_user_id: otherUser });
    expect(r.status).toBe(200);
    const u = await pool.query(`SELECT role, silo, silos, record_visibility, token_version FROM users WHERE id = $1`, [newUser]);
    expect(u.rows[0]).toMatchObject({ role: "Staff", silo: "BF", silos: ["BF", "BI"], record_visibility: "team" });
    expect(u.rows[0].token_version).toBe(1);
    const team = await pool.query(`SELECT 1 FROM sales_team_members WHERE user_id = $1 AND team_id = $2`, [newUser, teamId]);
    expect(team.rowCount).toBe(1);
  });

  it("won't let someone change their own access", async () => {
    const r = await request(await app()).post(`/api/users/${STAFF_USER_ID}/copy-access`).set("Authorization", bearer("Admin")).send({ from_user_id: otherUser });
    expect(r.status).toBe(403);
  });
});
