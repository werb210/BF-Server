// BF_SERVER_TIMELINE_ONE_MEETING_CARD_v1 - a booked Teams meeting shows once on the timeline.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../db.js";
import { loadCrmTimeline } from "../routes/crm/timeline.js";

const tag = "otm" + Math.floor(Math.random() * 1e9);
let contact = "", meeting = "", teams = "";
const url = `https://teams.microsoft.com/l/meetup-join/${tag}`;

describe("one card per meeting", () => {
  beforeAll(async () => {
    contact = (await pool.query(`INSERT INTO contacts (name, silo) VALUES ($1, 'BF') RETURNING id`, [`C ${tag}`])).rows[0].id;
    meeting = (await pool.query(`INSERT INTO crm_meetings (title, start_at, end_at, location, contact_id, silo) VALUES ('Plan', now(), now() + interval '30 minutes', $1, $2, 'BF') RETURNING id`, [url, contact])).rows[0].id;
    teams = (await pool.query(`INSERT INTO teams_meetings (silo, contact_id, subject, join_url, crm_meeting_id, scheduled_end_at) VALUES ('BF', $1, 'Plan', $2, $3, now() + interval '30 minutes') RETURNING id`, [contact, url, meeting])).rows[0].id;
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM teams_meetings WHERE id = $1`, [teams]);
    await pool.query(`DELETE FROM crm_meetings WHERE id = $1`, [meeting]);
    await pool.query(`DELETE FROM contacts WHERE id = $1`, [contact]);
  });

  it("shows the booking until the Teams copy has a summary, then the Teams copy", async () => {
    const meetings = async () => ((await loadCrmTimeline(true, contact, "BF")) as any[]).filter((r) => r.kind === "meeting");
    let m = await meetings();
    expect(m.map((r) => r.id)).toEqual([meeting]);
    await pool.query(`UPDATE teams_meetings SET maya_summary = 'Agreed next steps' WHERE id = $1`, [teams]);
    m = await meetings();
    expect(m.map((r) => r.id)).toEqual([teams]);
  });
});
