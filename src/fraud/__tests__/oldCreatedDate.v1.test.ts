// BF_SERVER_TAMPER_OLD_CREATED_DATE_v1 - an old template creation date is information, not "changed 7 years later".
import { describe, expect, it } from "vitest";
import { evaluateDocumentTamper } from "../checks/documentTamper.js";

const meta = (createdAt: number, modifiedAt: number) => ({ parsed: true, producer: "Sage 50", creator: null, incrementalSaves: 1, createdAt, modifiedAt } as any);
const run = (m: any) => evaluateDocumentTamper({ kind: "financial_statement" as any, fileType: "pdf", meta: m, structure: null, jpeg: null, pngSoftware: null });

describe("PDF creation date far older than the last save", () => {
  it("says it is an old template date, with both dates", () => {
    const r = run(meta(Date.parse("2019-01-01"), Date.parse("2026-08-03")));
    const x = r.reasons.find((y) => y.code === "old_created_date")!;
    expect(x.severity).toBe("info");
    expect(x.text).toContain("2019-01-01");
    expect(r.reasons.some((y) => y.code === "modified_after_create")).toBe(false);
  });
  it("still flags a change within the year", () => {
    const r = run(meta(Date.parse("2026-08-01"), Date.parse("2026-08-03")));
    expect(r.reasons.some((y) => y.code === "modified_after_create")).toBe(true);
  });
});
