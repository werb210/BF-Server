// BF_SERVER_TTS_RETIREMENT_v1 - Azure AI Speech first, OpenAI second, and no speech at all is a null (callers fall back).
import { describe, expect, it, vi } from "vitest";
import { azureSpeech, azureVoice, ssml, textHash } from "../speech.js";

describe("speech", () => {
  it("maps Maya's voices to Azure voices, with an override", () => {
    expect(azureVoice("nova", {} as any)).toBe("en-US-AvaMultilingualNeural");
    expect(azureVoice("unknown", {} as any)).toBe("en-US-AvaMultilingualNeural");
    expect(azureVoice("nova", { AZURE_SPEECH_VOICE: "en-CA-ClaraNeural" } as any)).toBe("en-CA-ClaraNeural");
  });

  it("escapes the words inside SSML", () => {
    const s = ssml(`Tom & Jerry <say> "hi"`, "en-US-AvaMultilingualNeural");
    expect(s).toContain("Tom &amp; Jerry &lt;say&gt; &quot;hi&quot;");
    expect(s).toContain('xml:lang="en-US"');
  });

  it("skips Azure when it is not set up", async () => {
    const f = vi.fn();
    expect(await azureSpeech("hi", "nova", {} as any, f)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("calls Azure's REST endpoint for the region with mp3 output", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(3) }));
    const out = await azureSpeech("Hello", "nova", { AZURE_SPEECH_KEY: "k", AZURE_SPEECH_REGION: "canadacentral" } as any, f as any);
    expect(out?.provider).toBe("azure");
    expect(out?.audio.length).toBe(3);
    const [url, init] = (f.mock.calls[0] as unknown) as [string, any];
    expect(url).toBe("https://canadacentral.tts.speech.microsoft.com/cognitiveservices/v1");
    expect(init.headers["Ocp-Apim-Subscription-Key"]).toBe("k");
    expect(init.headers["X-Microsoft-OutputFormat"]).toContain("mp3");
    expect(init.body).toContain("Hello");
  });

  it("throws on an Azure error so the next provider is tried", async () => {
    const f = vi.fn(async () => ({ ok: false, status: 401, arrayBuffer: async () => new ArrayBuffer(0) }));
    await expect(azureSpeech("Hello", "nova", { AZURE_SPEECH_KEY: "k", AZURE_SPEECH_REGION: "eastus" } as any, f as any)).rejects.toThrow("azure_speech_401");
  });

  it("keys a kept line by its words and voice", () => {
    expect(textHash("Hi", "nova")).toBe(textHash("Hi", "nova"));
    expect(textHash("Hi", "nova")).not.toBe(textHash("Hi there", "nova"));
  });
});
