import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { handleSttCore } from "open-sse/handlers/sttCore.js";

const form = (bytes, name) => {
  const data = new FormData();
  data.set("file", new File([bytes], name));
  data.set("language", "ru");
  return data;
};
const convert = (formData, model = "gigaam-e2e-rnnt") => handleSttCore({
  provider: "audio-cpp", model, formData,
  credentials: { providerSpecificData: { baseUrl: "http://fixture.test/v1/" } },
  sttConfig: { authType: "apikey", format: "audio-cpp" },
  signal: AbortSignal.timeout(5000),
});

describe("audio.cpp transcription upload normalization", () => {
  it("converts MP3 to canonical WAV and preserves transcription fields", async () => {
    const mp3 = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=48000:duration=0.1", "-f", "mp3", "pipe:1"]);
    const fetch = vi.fn(async () => Response.json({ text: "fixture" }));
    vi.stubGlobal("fetch", fetch);
    try {
      const result = await convert(form(mp3, "speech.mp3"));
      expect(result.success).toBe(true);
      expect(await result.response.json()).toEqual({ text: "fixture" });
      const [url, { body, headers }] = fetch.mock.calls[0];
      expect(url).toBe("http://fixture.test/v1/audio/transcriptions");
      expect(headers).toEqual({});
      expect(body.get("model")).toBe("gigaam-e2e-rnnt");
      expect(body.get("language")).toBe("ru");
      expect(body.get("file").name).toBe("audio.wav");
      const wav = Buffer.from(await body.get("file").arrayBuffer());
      expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
      expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
      expect(wav.readUInt32LE(24)).toBe(24000);
      expect(wav.readUInt16LE(22)).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("leaves an existing WAV unchanged and rejects invalid uploads", async () => {
    const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=16000:duration=0.1", "-f", "wav", "pipe:1"]);
    const fetch = vi.fn(async () => Response.json({ text: "fixture" }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect((await convert(form(wav, "speech.wav"))).success).toBe(true);
      expect(Buffer.from(await fetch.mock.calls[0][1].body.get("file").arrayBuffer())).toEqual(wav);
      expect((await convert(form(Buffer.from("not audio"), "speech.mp3"))).status).toBe(400);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects an empty model ID before normalizing or contacting upstream", async () => {
    const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=16000:duration=0.1", "-f", "wav", "pipe:1"]);
    const fetch = vi.fn(async () => Response.json({ text: "unexpected" }));
    vi.stubGlobal("fetch", fetch);
    try {
      for (const model of ["", "   "]) {
        const res = await convert(form(wav, "speech.wav"), model);
        expect(res.status).toBe(400);
        expect(res.error).toMatch(/model/i);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("times out a stalled audio.cpp transcription at the attempt deadline", async () => {
    const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=16000:duration=0.1", "-f", "wav", "pipe:1"]);
    const deadline = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      deadline.abort(new DOMException("deadline", "TimeoutError"));
    }));
    vi.stubGlobal("fetch", fetch);
    try {
      const res = await handleSttCore({
        provider: "audio-cpp", model: "gigaam-e2e-rnnt", formData: form(wav, "speech.wav"),
        credentials: { providerSpecificData: { baseUrl: "http://fixture.test/v1/" } },
        sttConfig: { authType: "apikey", format: "audio-cpp" },
      });
      expect(res.status).toBe(504);
      expect(res.error).toMatch(/timed out/i);
    } finally {
      timeoutSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not misclassify client cancellation as an audio.cpp STT deadline timeout", async () => {
    const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=16000:duration=0.1", "-f", "wav", "pipe:1"]);
    const client = new AbortController();
    const fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      client.abort(new DOMException("client closed", "AbortError"));
    }));
    vi.stubGlobal("fetch", fetch);
    try {
      const res = await handleSttCore({
        provider: "audio-cpp", model: "gigaam-e2e-rnnt", formData: form(wav, "speech.wav"),
        credentials: { providerSpecificData: { baseUrl: "http://fixture.test/v1/" } },
        sttConfig: { authType: "apikey", format: "audio-cpp" },
        signal: client.signal,
      });
      expect(res.status).not.toBe(504);
    } finally { vi.unstubAllGlobals(); }
  });
});
