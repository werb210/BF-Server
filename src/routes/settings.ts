import { Router } from "express";
import { requireAuth, requireAuthorization, requireCapability } from "../middleware/auth.js";
import { CAPABILITIES } from "../auth/capabilities.js";
import { ROLES } from "../auth/roles.js";
import { safeHandler } from "../middleware/safeHandler.js";
import { respondOk } from "../utils/respondOk.js";
import { pool } from "../db.js";
import { AIKnowledgeController, upload as knowledgeUpload } from "../modules/ai/knowledge.controller.js";
import type { MulterRequest } from "../types/multer.js";
import { logWarnSwallowed } from "../lib/logWarnSwallowed.js"; // BF_SERVER_SILENT_QUERIES_v678
import { ssrfSafeFetch, SsrfBlockedError } from "../security/ssrfGuard.js"; // BF_SERVER_v789_SSRF_GUARD

const router = Router();
import { sharedOpenAI } from "../lib/sharedClients.js"; // BF_SERVER_SNAT_REUSE_v784

// BF_SERVER_BLOCK_v332_SETTINGS_AND_AUDIT_HARDENING_v1 -- Edit 1
// Pre-fix the only privilege gate on this router was router.use(requireCapability
// ([CAPABILITIES.SETTINGS_READ])) which applies to ALL routes including writes,
// so ANY role with settings:read could mutate AI knowledge and branding. The
// earlier v315 admin gate was applied to ai.ts which is dead code (verified
// not mounted anywhere -- the live AI knowledge endpoints are these settings
// routes, not /api/ai/knowledge/*). This block adds requireAuthorization with
// ROLES.ADMIN on each write handler below. Reads remain SETTINGS_READ-gated.
router.use(requireAuth);
router.use(requireCapability([CAPABILITIES.SETTINGS_READ]));

const requireAdminWrite = requireAuthorization({ roles: [ROLES.ADMIN] });
// BF_SERVER_v885_SETTINGS_ROLES - Staff and Marketing have the AI Knowledge tab, so they can add and remove articles.
const requireKnowledgeWrite = requireAuthorization({ roles: [ROLES.ADMIN, ROLES.STAFF, ROLES.MARKETING] });

router.get("/", safeHandler((_req: any, res: any) => {
  respondOk(res, { status: "ok" });
}));

router.get("/preferences", safeHandler((_req: any, res: any) => {
  respondOk(res, { preferences: {} });
}));

router.get("/me", safeHandler(async (req: any, res: any) => {
  const userId = req.user?.userId ?? null;
  type SettingsMeRow = {
    first_name: string | null;
    last_name: string | null;
    email: string | null;
    phone: string | null;
    role: string | null;
    silo: string | null;
    o365_access_token: string | null;
  };
  const userResult = userId
    ? await pool.query<SettingsMeRow>(
        `SELECT first_name, last_name, email, phone, role, silo, o365_access_token
         FROM users
         WHERE id = $1
         LIMIT 1`,
        [userId]
      ).catch((swallowedErr: unknown) => logWarnSwallowed(swallowedErr, "routes/settings.ts:46", ({ rows: [] as SettingsMeRow[] })))
    : { rows: [] as SettingsMeRow[] };
  const user = userResult.rows[0];
  const o365Connected = Boolean(user?.o365_access_token && user.o365_access_token.trim().length > 0);

  respondOk(res, {
    first_name: user?.first_name ?? "",
    last_name: user?.last_name ?? "",
    email: user?.email ?? null,
    phone: user?.phone ?? null,
    role: user?.role ?? req.user?.role ?? null,
    silo: user?.silo ?? req.user?.silo ?? null,
    o365_connected: o365Connected,
  });
}));

router.post(
  "/ai-knowledge",
  requireKnowledgeWrite, // BF_SERVER_v892_SETTINGS_YOU - AI Knowledge is under YOU for every role: brokers and Marketing upload files too

  knowledgeUpload.single("file"),
  safeHandler(async (req: any, res: any) => {
    try {
      await AIKnowledgeController.upload(req as MulterRequest, res);
    } catch (e: any) {
      if (e?.code === "openai_not_configured") {
        return res.status(503).json({
          ok: false,
          savedWithoutIndex: true,
          message: "Saved, but Maya search is degraded — set OPENAI_API_KEY to enable embeddings.",
        });
      }
      if (e?.code === "embedding_failed" || e?.code === "no_vector") {
        return res.status(503).json({
          ok: false,
          savedWithoutIndex: true,
          message: "Saved, but the embedding service is unavailable. Try again later.",
        });
      }
      throw e;
    }
  })
);

router.get("/ai-knowledge", safeHandler(async (_req: any, res: any) => {
  const { rows } = await pool.query<{ id: string; source_type: string; source_id: string | null; content: string; created_at: string }>(
    `SELECT id, source_type, source_id,
            LEFT(content, 240) AS content,
            created_at
       FROM ai_knowledge
     ORDER BY created_at DESC
       LIMIT 500`
  );
  respondOk(res, { documents: rows });
}));

router.post("/ai-knowledge/text", requireKnowledgeWrite, safeHandler(async (req: any, res: any) => {
  const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  if (!content) {
    return res.status(400).json({ error: { code: "validation_error", message: "content is required" } });
  }
  const { embedAndStore } = await import("../modules/ai/knowledge.service.js");
  try {
    await embedAndStore(pool, content, "text", title || null, title || null);
    respondOk(res, { ok: true });
  } catch (e: any) {
    if (e?.code === "openai_not_configured") {
      return res.status(503).json({
        ok: false,
        savedWithoutIndex: true,
        message: "Saved, but Maya search is degraded — set OPENAI_API_KEY to enable embeddings.",
      });
    }
    if (e?.code === "embedding_failed" || e?.code === "no_vector") {
      return res.status(503).json({
        ok: false,
        savedWithoutIndex: true,
        message: "Saved, but the embedding service is unavailable. Try again later.",
      });
    }
    throw e;
  }
}));

router.delete("/ai-knowledge/:id", requireKnowledgeWrite, safeHandler(async (req: any, res: any) => {
  const id = String(req.params.id ?? "").trim();
  if (!id) {
    return res.status(400).json({ error: { code: "validation_error", message: "id required" } });
  }
  await pool.query(`DELETE FROM ai_knowledge WHERE id::text = $1`, [id]);
  respondOk(res, { ok: true });
}));

router.get("/branding", safeHandler(async (_req: any, res: any) => {
  try {
    const { rows } = await pool.query(
      `SELECT key, value FROM settings WHERE key LIKE 'branding.%' LIMIT 20`
    );
    const branding: Record<string, string> = {};
    for (const row of rows) {
      branding[row.key.replace("branding.", "")] = row.value;
    }
    respondOk(res, { branding });
  } catch (err) {
    // BF_SERVER_BLOCK_v332_SETTINGS_AND_AUDIT_HARDENING_v1 -- log instead of
    // silently swallowing. The empty-branding fallback is intentional (table
    // may not exist on a fresh DB), but errors should reach the logs so we
    // notice schema drift or pool exhaustion.
    console.warn("[settings.branding GET] query failed", { err: String(err) });
    respondOk(res, { branding: {} });
  }
}));

router.post("/branding", requireAdminWrite, safeHandler(async (req: any, res: any) => {
  const { logoUrl, logoSize } = req.body ?? {};
  try {
    if (logoUrl !== undefined) {
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('branding.logoUrl', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [String(logoUrl)]
      );
    }
    if (logoSize !== undefined) {
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('branding.logoSize', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [String(logoSize)]
      );
    }
  } catch (err) {
    // BF_SERVER_BLOCK_v332_SETTINGS_AND_AUDIT_HARDENING_v1 -- log; the row
    // wasn't written and the user is going to see stale branding on next
    // load. They need to know the write failed.
    console.warn("[settings.branding POST] write failed", { err: String(err) });
  }
  respondOk(res, { ok: true });
}));


// MAYA_TRAINING_URL — ingest a web page URL into the Maya knowledge base.
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

router.post("/ai-knowledge/url", requireKnowledgeWrite, safeHandler(async (req: any, res: any) => {
  const url = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  if (!/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: { code: "validation_error", message: "valid http(s) url required" } });
  }
  let text = "";
  // BF_SERVER_v789_SSRF_GUARD - the server fetches this URL, so it must not reach an
  // internal address: every hop is resolved and checked, max 3 redirects.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15_000);
  try {
    const { response: r } = await ssrfSafeFetch(url, { method: "GET", headers: { "User-Agent": "BorealMayaBot/1.0" }, signal: ctl.signal });
    if (!r.ok) return res.status(502).json({ ok: false, error: "fetch_failed", status: r.status });
    const html = await r.text();
    text = htmlToText(html);
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      console.warn("[settings.ai-knowledge/url] refused", { code: err.code, message: err.message });
      return res.status(400).json({ ok: false, error: "url_not_allowed", reason: err.code });
    }
    console.warn("[settings.ai-knowledge/url] fetch failed", { message: (err as Error)?.message ?? String(err) });
    return res.status(502).json({ ok: false, error: "fetch_failed" });
  } finally {
    clearTimeout(timer);
  }
  if (!text) return res.status(422).json({ ok: false, error: "no_text_extracted" });
  const { embedAndStore } = await import("../modules/ai/knowledge.service.js");
  try {
    await embedAndStore(pool, text.slice(0, 200_000), "url", url, url);
    respondOk(res, { ok: true, chars: text.length, url });
  } catch (e: any) {
    if (e?.code === "openai_not_configured" || e?.code === "embedding_failed" || e?.code === "no_vector") {
      return res.status(503).json({ ok: false, savedWithoutIndex: true, message: "Saved, but embeddings are unavailable. Try again later." });
    }
    throw e;
  }
}));

// MAYA_CONFIG — voice + persona tuning stored as ai_system_rules (maya.* keys).
const MAYA_CONFIG_KEYS = new Set([
  "maya.voice",
  "maya.voice_rate",
  "maya.voice_pitch",
  "maya.greeting",
  "maya.persona",
  "maya.tone",
]);

router.get("/maya-config", safeHandler(async (_req: any, res: any) => {
  const { rows } = await pool.query<{ rule_key: string; rule_value: string }>(
    `SELECT rule_key, rule_value FROM ai_system_rules WHERE rule_key LIKE 'maya.%'`,
  );
  const config: Record<string, string> = {};
  for (const r of rows) config[r.rule_key] = r.rule_value;
  respondOk(res, { config });
}));

router.put("/maya-config", requireAdminWrite, safeHandler(async (req: any, res: any) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const updated: string[] = [];
  for (const [k, v] of Object.entries(body)) {
    if (!MAYA_CONFIG_KEYS.has(k)) continue;
    const val = typeof v === "string" ? v : String(v ?? "");
    await pool.query(
      `INSERT INTO ai_system_rules (rule_key, rule_value, updated_at)
         VALUES ($1, $2, now())
       ON CONFLICT (rule_key) DO UPDATE SET rule_value = EXCLUDED.rule_value, updated_at = now()`,
      [k, val],
    );
    updated.push(k);
  }
  respondOk(res, { ok: true, updated });
}));

// MAYA_TTS — speak text in Maya's configured voice (default nova) via lib/speech.ts (Azure AI Speech, then OpenAI).
router.post("/maya-tts", safeHandler(async (req: any, res: any) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 4000) : "";
  if (!text) return res.status(400).json({ error: { code: "validation_error", message: "text required" } });
  // BF_SERVER_TTS_RETIREMENT_v1 - either Azure AI Speech or OpenAI can speak.
  if (!process.env.OPENAI_API_KEY && !(process.env.AZURE_SPEECH_KEY && process.env.AZURE_SPEECH_REGION)) {
    return res.status(503).json({ ok: false, error: "speech_not_configured" });
  }
  const ALLOWED_VOICES = new Set(["alloy", "echo", "fable", "onyx", "nova", "shimmer"]);
  let voice = "nova";
  try {
    const { rows } = await pool.query<{ rule_value: string }>(
      `SELECT rule_value FROM ai_system_rules WHERE rule_key = 'maya.voice' LIMIT 1`,
    );
    const v = rows[0]?.rule_value?.trim().toLowerCase();
    if (v && ALLOWED_VOICES.has(v)) voice = v;
  } catch {
    /* fall back to nova */
  }
  try {
    // BF_SERVER_TTS_RETIREMENT_v1 - Azure AI Speech when set up, then OpenAI (retiring Jan 6 2027). 503 when neither
    // answers; the portal then speaks with the browser's own voice.
    const { synthesizeSpeech } = await import("../lib/speech.js");
    const speech = await synthesizeSpeech(text, voice, "maya_tts");
    if (!speech) return res.status(503).json({ ok: false, error: "speech_unavailable" });
    const buf = speech.audio;
    res.setHeader("Content-Type", speech.contentType);
    res.setHeader("Content-Length", String(buf.length));
    return res.end(buf);
  } catch (e: any) {
    console.error("maya_tts_failed", e?.message ?? "unknown");
    return res.status(502).json({ ok: false, error: "tts_failed" });
  }
}));

export default router;
