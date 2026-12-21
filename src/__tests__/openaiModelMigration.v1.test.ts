// OPENAI_MODEL_MIGRATION_v1
import { describe, expect, it } from "vitest";
import { liveModel, rewriteBody } from "../lib/openaiModels.js";

describe("retired OpenAI models are replaced", () => {
  it("maps the Jan 14 2027 models to gpt-6-luna and leaves others alone", () => {
    expect(liveModel("gpt-4o-mini")).toBe("gpt-6-luna");
    expect(liveModel("gpt-4.1-mini")).toBe("gpt-6-luna");
    expect(liveModel("gpt-4o")).toBe("gpt-6-luna");
    expect(liveModel("gpt-5.4-mini")).toBe("gpt-5.4-mini");
    expect(rewriteBody({ model: "gpt-5.4-mini", temperature: 0.2 })).toBeNull();
  });
  it("drops what the newer model refuses and sets reasoning_effort none for tools", () => {
    const b = rewriteBody({ model: "gpt-4o-mini", temperature: 0.4, max_tokens: 300, tools: [{ type: "function" }], messages: [] })!;
    expect(b.model).toBe("gpt-6-luna");
    expect(b.temperature).toBeUndefined();
    expect(b.max_tokens).toBeUndefined();
    expect(b.max_completion_tokens).toBe(300);
    expect(b.reasoning_effort).toBe("none");
  });
});
