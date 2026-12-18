import jwt from "jsonwebtoken";
import express from "express";
import request from "supertest";
import pgiRoutes from "../routes/pgi.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pool } from "../db.js";
import { acknowledge, claim, enqueue } from "../pgi/events.js";
import { consumePgiBooking } from "../pgi/bookings.js";
import { audienceHashes, sha256 } from "../pgi/ads.js";

const key = randomUUID();
const customer = key + "@example.test";
const business = key + "-bookings@example.test";
const id = randomUUID();

afterEach(async () => {
  await pool.query("DELETE FROM pgi_events WHERE account=$1 OR external_id=$2", [business, id]);
  await pool.query("DELETE FROM client_bookings WHERE id=$1", [id]);
  await pool.query("DELETE FROM contacts WHERE email=$1", [customer]);
  vi.unstubAllEnvs();
});

describe("BI evidence on migrated Postgres", () => {
  it("authenticates the BF-owned feed and keeps ambiguous identities out until reviewed", async () => {
    vi.stubEnv("PGI_EVENTS_ENABLED", "true");
    const secret = randomUUID();
    vi.stubEnv("PGI_EVENTS_JWT_SECRET", secret);
    const auth =
      "Bearer " +
      jwt.sign({ iss: "bi-server", aud: "bf-server", scope: "pgi:events", silo: "BI", kind: "service" }, secret, {
        expiresIn: 120,
      });
    const app = express().use(express.json()).use("/api/pgi/v1", pgiRoutes);
    await enqueue(pool, {
      source: "linkedin_mail",
      account: business,
      id,
      kind: "acceptance_notice",
      revision: "1",
      at: new Date(),
      review: true,
      evidence: { name: "Test" },
    });
    const get = () => request(app).post("/api/pgi/v1/events/claim").set("Authorization", auth);
    expect((await get()).body.events).toEqual([]);
    const ready = await pool.query(
      "UPDATE pgi_events SET state='ready',resolution=$1 WHERE external_id=$2 RETURNING id",
      [JSON.stringify({ email: customer }), id],
    );
    const [row] = (await get()).body.events;
    expect(row.id).toBe(ready.rows[0].id);
    expect(row.resolution.email).toBe(customer);
    expect(
      (
        await request(app)
          .post("/api/pgi/v1/events/" + row.id + "/ack")
          .set("Authorization", auth)
          .send({ lease: row.lease })
      ).status,
    ).toBe(204);
    expect((await get()).body.events).toEqual([]);
  });
  it("leases once across concurrent claims, redelivers and refuses stale acks", async () => {
    vi.stubEnv("PGI_EVENTS_ENABLED", "true");
    const e = {
      source: "linkedin_form" as const,
      account: business,
      id,
      kind: "lead" as const,
      revision: "1",
      at: new Date(),
      evidence: { email: customer },
    };
    expect((await Promise.all([enqueue(pool, e), enqueue(pool, e)])).filter(Boolean)).toHaveLength(1);
    const leases = (await Promise.all([claim(pool), claim(pool)])).flat();
    expect(leases).toHaveLength(1);
    const old = leases[0];
    await pool.query("UPDATE pgi_events SET available_at=now() WHERE id=$1", [old.id]);
    const [again] = await claim(pool);
    expect(again.id).toBe(old.id);
    expect(await acknowledge(pool, old.id, old.lease)).toBe(false);
    expect(await acknowledge(pool, old.id, again.lease)).toBe(true);
    expect(await acknowledge(pool, old.id, again.lease)).toBe(true);
    expect(await claim(pool)).toEqual([]);
  });
  it("emits one meeting per iCalUId, updates and cancellation in order, never a BF lead", async () => {
    vi.stubEnv("PGI_EVENTS_ENABLED", "true");
    vi.stubEnv("PGI_BOOKINGS_ORGANIZER", business);
    vi.stubEnv("PGI_BOOKINGS_STAFF", "staff@example.test");
    vi.stubEnv("PGI_BOOKINGS_SERVICE", "PGI demo");
    const ev = {
      id: "a",
      iCalUId: id,
      organizer: { emailAddress: { address: business } },
      lastModifiedDateTime: "2026-12-01T00:00:00Z",
      start: { dateTime: "2026-12-04T19:00:00" },
      end: { dateTime: "2026-12-04T19:30:00" },
      body: {
        content: `Customer Info --- Name: Test Person Email: ${customer} Notes: private Booking Info --- Service name: PGI demo`,
      },
    };
    const staff = "staff@example.test";
    await consumePgiBooking(pool, "wrong@example.test", ev);
    await consumePgiBooking(pool, staff, { ...ev, organizer: { emailAddress: { address: customer } } });
    expect(await claim(pool)).toEqual([]);
    await consumePgiBooking(pool, staff, ev);
    await consumePgiBooking(pool, staff, { ...ev, id: "other-staff-copy" });
    await consumePgiBooking(pool, staff, {
      ...ev,
      lastModifiedDateTime: "2026-12-02T00:00:00Z",
      start: { dateTime: "2026-12-04T19:15:00" },
    });
    await consumePgiBooking(pool, staff, {
      ...ev,
      lastModifiedDateTime: "2026-12-03T00:00:00Z",
      body: undefined,
      isCancelled: true,
    });
    for (const kind of ["created", "updated", "cancelled"]) {
      const events = await claim(pool);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind, silo: "BI", evidence: { email: customer } });
      expect(JSON.stringify(events)).not.toContain("private");
      await acknowledge(pool, events[0].id, events[0].lease);
    }
    expect(await claim(pool)).toEqual([]);
    expect((await pool.query("SELECT id FROM contacts WHERE email=$1", [customer])).rows).toEqual([]);
  });
  it("publishes confirmed PGI page bookings with rep attribution and blocks concurrent duplicates", async () => {
    const insert = (bookingId: string) =>
      pool.query(
        `INSERT INTO client_bookings(id,staff_email,client_email,kind,client_name,starts_at,pgi)
      VALUES ($1,$2,$3,'teams','Test',date_trunc('day',now()),'{"publish":true,"rep":"abcd","campaign":"demo","company":"Test"}')`,
        [bookingId, business, customer],
      );
    await insert(id);
    await expect(insert(randomUUID())).rejects.toMatchObject({ code: "23505" });
    expect(await claim(pool)).toEqual([]);
    await pool.query("UPDATE client_bookings SET graph_event_id='confirmed' WHERE id=$1", [id]);
    await pool.query("UPDATE client_bookings SET status='cancelled' WHERE id=$1", [id]);
    const [first] = await claim(pool);
    expect(first).toMatchObject({
      kind: "created",
      evidence: { rep: "abcd", campaign: "demo", company: "Test", email: customer },
    });
    await acknowledge(pool, first.id, first.lease);
    expect((await claim(pool))[0]?.kind).toBe("cancelled");
  });
  it("requires BI matching approval, honors suppressions and never exports raw addresses", async () => {
    const hash = sha256(customer);
    for (const silo of ["BF", "BI"]) {
      await pool.query(
        `INSERT INTO contacts(id,name,email,silo,tags) VALUES(gen_random_uuid(),'Test',$1,$2,ARRAY['pgi_ads_approved'])`,
        [customer, silo],
      );
      expect((await audienceHashes(pool, "seed")).includes(hash)).toBe(silo === "BI");
    }
    await pool.query("UPDATE contacts SET tags=array_append(tags,'pgi_ads_exclude') WHERE email=$1", [customer]);
    expect(await audienceHashes(pool, "exclusion")).toContain(hash);
    expect(await audienceHashes(pool, "seed")).not.toContain(hash);
    await pool.query("UPDATE contacts SET marketing_opt_out=true WHERE email=$1", [customer]);
    expect(await audienceHashes(pool, "exclusion")).not.toContain(hash);
  });
});
