// BF_SERVER_LENDER_TRACK_RECORD_v1
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerBySql } from "../../__tests__/helpers/answerBySql.js";

const h = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../../db.js", async () => ({ ...(await vi.importActual<any>("../../db.js")), pool: { query: h.query }, runQuery: h.query, dbQuery: h.query }));

const product = (id: string, lender: string) => ({ product_id: id, lender_id: lender, lender_name: lender, product_name: "Term", product_category: "TERM",
  country: "BOTH", active: true, min_amount: 50000, max_amount: 500000, submission_method: "EMAIL" });

beforeEach(() => { h.query.mockReset(); });

describe("lender track record in the ranking", () => {
  it("a lender that offers on files like this ranks above an equal lender that never does, and says why", async () => {
    h.query.mockImplementation(answerBySql([
      [/from lender_products lp/i, { rows: [product("p1", "never"), product("p2", "often")] }],
      [/WITH sent AS/, { rows: [{ lender_id: "never", sent: 6, offered: 0 }, { lender_id: "often", sent: 6, offered: 5 }] }],
    ]));
    const { matchLenders } = await import("../lenderMatchEngine.js");
    const out = await matchLenders({ requestedAmount: 100_000, timeInBusiness: 36, revenue: 400_000, productCategory: "TERM" });
    expect(out[0]!.lenderId).toBe("often");
    expect(out[0]!.reasoning).toContain("offered on 5 of 6 similar files we sent");
    expect(out[1]!.trackRecord).toEqual({ sent: 6, offered: 0 });
  });
  it("fewer than 3 files sent does not move the score", async () => {
    h.query.mockImplementation(answerBySql([
      [/from lender_products lp/i, { rows: [product("p1", "a"), product("p2", "b")] }],
      [/WITH sent AS/, { rows: [{ lender_id: "a", sent: 2, offered: 2 }] }],
    ]));
    const { matchLenders } = await import("../lenderMatchEngine.js");
    const out = await matchLenders({ requestedAmount: 100_000, timeInBusiness: 36, revenue: 400_000, productCategory: "TERM" });
    expect(out[0]!.matchPercent).toBe(out[1]!.matchPercent);
  });
});
