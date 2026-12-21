// OPENAI_MODEL_MIGRATION_v1 (Todd 2026-12-20) - OpenAI shuts down gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini on
// January 14, 2027; the replacement is gpt-6-luna. Rather than trust every call site and every Azure setting to have
// been changed, every request to api.openai.com passes through here: a retired model name becomes its replacement, and
// parameters the newer models refuse are adjusted. If the replacement is refused (not enabled on the account), the
// request is sent once more exactly as it was, so nothing breaks before the shutdown date.
export const RETIRED_TEXT_MODELS: Record<string, string> = {
  "gpt-4o": "gpt-6-luna", "gpt-4o-2024-08-06": "gpt-6-luna", "gpt-4o-2024-11-20": "gpt-6-luna",
  "gpt-4o-mini": "gpt-6-luna", "gpt-4o-mini-2024-07-18": "gpt-6-luna",
  "gpt-4.1": "gpt-6-luna", "gpt-4.1-2025-04-14": "gpt-6-luna",
  "gpt-4.1-mini": "gpt-6-luna", "gpt-4.1-mini-2025-04-14": "gpt-6-luna",
};

export function liveModel(model: string): string {
  const m = String(model ?? "").trim();
  return RETIRED_TEXT_MODELS[m] ?? m;
}

const NEW_FAMILY = /^(gpt-5|gpt-6|o\d)/i;

/** The request body as the newer model needs it, or null when nothing changes. */
export function rewriteBody(body: Record<string, any>): Record<string, any> | null {
  if (!body || typeof body.model !== "string") return null;
  const model = liveModel(body.model);
  if (model === body.model) return null;
  const out: Record<string, any> = { ...body, model };
  if (NEW_FAMILY.test(model)) {
    if ("temperature" in out && out.temperature !== 1) delete out.temperature;
    if ("top_p" in out && out.top_p !== 1) delete out.top_p;
    if ("max_tokens" in out) { if (!("max_completion_tokens" in out)) out.max_completion_tokens = out.max_tokens; delete out.max_tokens; }
    // Function calling on gpt-6-luna needs reasoning_effort "none" (OpenAI's migration note).
    const hasTools = Array.isArray(out.tools) && out.tools.length > 0 || Array.isArray(out.functions) && out.functions.length > 0;
    if (hasTools && out.reasoning_effort === undefined && out.reasoning === undefined) {
      if (Array.isArray(out.input)) out.reasoning = { effort: "none" }; else out.reasoning_effort = "none";
    }
  }
  return out;
}

let installed = false;
/** Install once at start-up, before any OpenAI client is made. */
export function installOpenAIModelMigration(log: (msg: string, meta: Record<string, unknown>) => void = (m, x) => console.warn(m, x)): void {
  if (installed || typeof globalThis.fetch !== "function") return;
  installed = true;
  const original = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: any, init?: any) => {
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
      if (!/^https:\/\/api\.openai\.com\//.test(url) || !init || typeof init.body !== "string") return original(input, init);
      let parsed: any;
      try { parsed = JSON.parse(init.body); } catch { return original(input, init); }
      const next = rewriteBody(parsed);
      if (!next) return original(input, init);
      const res = await original(input, { ...init, body: JSON.stringify(next) });
      if (res.status === 400 || res.status === 403 || res.status === 404) {
        log("openai_model_migration_fallback", { from: parsed.model, to: next.model, status: res.status });
        return original(input, init);
      }
      return res;
    } catch (err) {
      return original(input, init);
    }
  }) as typeof fetch;
}
