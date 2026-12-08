// BF_SERVER_TTS_RETIREMENT_v1 (Todd 2026-12-08) - one place that turns text into speech. OpenAI retires every
// /v1/audio/speech model on Jan 6 2027 (its replacement is realtime-only), so Azure AI Speech goes first when
// AZURE_SPEECH_KEY and AZURE_SPEECH_REGION are set, then OpenAI while it still answers. Returns null when nothing
// can speak; callers then fall back (Twilio's own voice on the phone, the browser's voice in the portal).
import { createHash } from "node:crypto";
import { sharedOpenAI } from "./sharedClients.js";

export type Speech = { audio: Buffer; contentType: string; provider: "azure" | "openai" };

/** Maya's voice names (OpenAI's) mapped to the closest Azure neural voice. */
export const AZURE_VOICES: Record<string, string> = {
  nova: "en-US-AvaMultilingualNeural",
  shimmer: "en-US-EmmaMultilingualNeural",
  alloy: "en-US-AriaNeural",
  fable: "en-GB-SoniaNeural",
  echo: "en-US-AndrewMultilingualNeural",
  onyx: "en-US-BrianMultilingualNeural",
};

export function azureVoice(voice: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env.AZURE_SPEECH_VOICE ?? "").trim();
  if (override) return override;
  return AZURE_VOICES[String(voice || "nova").toLowerCase()] ?? AZURE_VOICES.nova;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export function ssml(text: string, voiceName: string): string {
  const lang = voiceName.split("-").slice(0, 2).join("-") || "en-US";
  return `<speak version="1.0" xml:lang="${xml(lang)}"><voice name="${xml(voiceName)}">${xml(text)}</voice></speak>`;
}

export function textHash(text: string, voice: string): string {
  return createHash("sha256").update(`${voice}\n${text}`).digest("hex").slice(0, 32);
}

type FetchLike = (url: string, init: any) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export async function azureSpeech(text: string, voice: string, env: NodeJS.ProcessEnv = process.env, fetcher: FetchLike = fetch as any): Promise<Speech | null> {
  const key = String(env.AZURE_SPEECH_KEY ?? "").trim();
  const region = String(env.AZURE_SPEECH_REGION ?? "").trim();
  if (!key || !region) return null;
  const r = await fetcher(`https://${encodeURIComponent(region)}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": key,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
      "User-Agent": "boreal-server",
    },
    body: ssml(text, azureVoice(voice, env)),
  });
  if (!r.ok) throw new Error(`azure_speech_${r.status}`);
  return { audio: Buffer.from(await r.arrayBuffer()), contentType: "audio/mpeg", provider: "azure" };
}

export async function openaiSpeech(text: string, voice: string, env: NodeJS.ProcessEnv = process.env): Promise<Speech | null> {
  const apiKey = String(env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) return null;
  const client = sharedOpenAI(apiKey);
  const { ttsModel, LEGACY_TTS_MODEL, withAudioModelFallback } = await import("./openaiAudioModels.js");
  const speech = await withAudioModelFallback(ttsModel(env), LEGACY_TTS_MODEL,
    (model) => client.audio.speech.create({ model, voice: voice as any, input: text }), "speech");
  return { audio: Buffer.from(await speech.arrayBuffer()), contentType: "audio/mpeg", provider: "openai" };
}

/** Azure first (when set up), then OpenAI, with why each one did not answer (for the caller to log). */
export async function speakWithReasons(text: string, voice = "nova", label = "speech"): Promise<{ speech: Speech | null; reasons: string[] }> {
  const reasons: string[] = [];
  for (const provider of [azureSpeech, openaiSpeech]) {
    try {
      const out = await provider(text, voice);
      if (out) return { speech: out, reasons };
    } catch (err) {
      const reason = String((err as Error)?.message ?? err).slice(0, 200);
      reasons.push(reason);
      console.warn("speech_provider_failed", { label, provider: provider.name, reason });
    }
  }
  if (!reasons.length) reasons.push(String(process.env.OPENAI_API_KEY ?? "").trim() ? "no_speech_provider_answered" : "no_openai_api_key");
  return { speech: null, reasons };
}

/** Azure first (when set up), then OpenAI. Returns null when neither can speak. */
export async function synthesizeSpeech(text: string, voice = "nova", label = "speech"): Promise<Speech | null> {
  return (await speakWithReasons(text, voice, label)).speech;
}
