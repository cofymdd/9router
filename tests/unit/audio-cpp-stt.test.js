import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { handleSttCore } from "open-sse/handlers/sttCore.js";

const form = (bytes, name, fields = {}) => {
  const data = new FormData();
  data.set("file", new File([bytes], name, fields.type ? { type: fields.type } : undefined));
  data.set("language", "ru");
  for (const [key, value] of Object.entries(fields)) {
    if (key !== "type") data.set(key, value);
  }
  return data;
};
const convert = (formData, model = "gigaam-e2e-rnnt", providerSpecificData = {}) => handleSttCore({
  provider: "audio-cpp", model, formData,
  credentials: { providerSpecificData: { baseUrl: "http://fixture.test/v1/", ...providerSpecificData } },
  sttConfig: { authType: "apikey", format: "audio-cpp" },
  signal: AbortSignal.timeout(5000),
});
const tone = (duration, sampleRate, channels = 1, frequency = 440) => {
  const frames = Math.round(duration * sampleRate);
  const pcm = Buffer.alloc(frames * channels * 2);
  for (let frame = 0; frame < frames; frame++) {
    const sample = Math.round(Math.sin((2 * Math.PI * frequency * frame) / sampleRate) * 12000);
    for (let channel = 0; channel < channels; channel++) pcm.writeInt16LE(sample, (frame * channels + channel) * 2);
  }
  return pcm;
};
const pcm16Wav = (pcm, sampleRate, channels = 1) => {
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
};
const ffmpegWav = (args) => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", String(args), "-f", "wav", "pipe:1"]);
const wavFields = (wav) => ({
  riff: wav.toString("ascii", 0, 4),
  wave: wav.toString("ascii", 8, 12),
  channels: wav.readUInt16LE(22),
  sampleRate: wav.readUInt32LE(24),
  bits: wav.readUInt16LE(34),
});

describe("audio.cpp transcription upload normalization", () => {
  it("converts MP3 to a 16 kHz mono PCM16 WAV and preserves transcription fields", async () => {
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
      expect(body.get("stream")).toBe(null);
      expect(body.get("file").name).toBe("audio.wav");
      const wav = Buffer.from(await body.get("file").arrayBuffer());
      expect(wavFields(wav)).toMatchObject({ riff: "RIFF", wave: "WAVE", channels: 1, sampleRate: 16000, bits: 16 });
      expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    } finally { vi.unstubAllGlobals(); }
  });

  it("passes a canonical 16 kHz mono PCM16 WAV through byte for byte", async () => {
    const wav = pcm16Wav(tone(0.1, 16000), 16000);
    const fetch = vi.fn(async () => Response.json({ text: "fixture" }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect((await convert(form(wav, "speech.wav"))).success).toBe(true);
      expect(Buffer.from(await fetch.mock.calls[0][1].body.get("file").arrayBuffer())).toEqual(wav);
    } finally { vi.unstubAllGlobals(); }
  });

  it("seals a piped WAV with placeholder lengths instead of transcoding it", async () => {
    const wav = ffmpegWav("sine=frequency=440:sample_rate=16000:duration=0.1");
    expect(wav.readUInt32LE(4)).toBe(0xffffffff);
    const fetch = vi.fn(async () => Response.json({ text: "fixture" }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect((await convert(form(wav, "speech.wav"))).success).toBe(true);
      const seen = Buffer.from(await fetch.mock.calls[0][1].body.get("file").arrayBuffer());
      expect(wavFields(seen)).toMatchObject({ channels: 1, sampleRate: 16000, bits: 16 });
      expect(seen.readUInt32LE(4)).toBe(seen.length - 8);
      expect(seen.subarray(seen.length - 3200)).toEqual(wav.subarray(wav.length - 3200));
    } finally { vi.unstubAllGlobals(); }
  });

  it("resamples a 44.1 kHz stereo WAV to mono 16 kHz", async () => {
    const wav = pcm16Wav(tone(0.2, 44100, 2), 44100, 2);
    const fetch = vi.fn(async () => Response.json({ text: "fixture" }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect((await convert(form(wav, "speech.wav"))).success).toBe(true);
      const seen = Buffer.from(await fetch.mock.calls[0][1].body.get("file").arrayBuffer());
      expect(wavFields(seen)).toMatchObject({ channels: 1, sampleRate: 16000, bits: 16 });
      const data = seen.readUInt32LE(40);
      expect(Math.abs(data - 0.2 * 16000 * 2)).toBeLessThanOrEqual(0.2 * 16000 * 2 * 0.15);
    } finally { vi.unstubAllGlobals(); }
  });

  it("honors providerSpecificData.sttInputRate without touching the default", async () => {
    const wav = pcm16Wav(tone(0.1, 24000), 24000);
    const fetch = vi.fn(async () => Response.json({ text: "fixture" }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect((await convert(form(wav, "speech.wav"), "gigaam-e2e-rnnt", { sttInputRate: 24000 })).success).toBe(true);
      expect(Buffer.from(await fetch.mock.calls[0][1].body.get("file").arrayBuffer())).toEqual(wav);
      expect((await convert(form(wav, "speech.wav"))).success).toBe(true);
      expect(wavFields(Buffer.from(await fetch.mock.calls[1][1].body.get("file").arrayBuffer())).sampleRate).toBe(16000);
      expect((await convert(form(wav, "speech.wav"), "gigaam-e2e-rnnt", { sttInputRate: 12345 })).status).toBe(400);
    } finally { vi.unstubAllGlobals(); }
  });

  it("wraps a declared raw PCM part at its own rate without resampling", async () => {
    const pcm = tone(0.1, 16000);
    const fetch = vi.fn(async () => Response.json({ text: "fixture" }));
    vi.stubGlobal("fetch", fetch);
    try {
      const data = form(pcm, "audio.pcm", { type: "audio/pcm", sample_rate: "16000", channels: "1" });
      const result = await convert(data);
      expect(result.success).toBe(true);
      const wav = Buffer.from(await fetch.mock.calls[0][1].body.get("file").arrayBuffer());
      expect(wavFields(wav)).toMatchObject({ channels: 1, sampleRate: 16000, bits: 16 });
      expect(wav.subarray(44)).toEqual(pcm);
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects invalid and truncated uploads", async () => {
    const fetch = vi.fn(async () => Response.json({ text: "unexpected" }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect((await convert(form(Buffer.from("not audio"), "speech.mp3"))).status).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("passes stream=true SSE through without buffering it", async () => {
    const wav = pcm16Wav(tone(0.1, 16000), 16000);
    const encoder = new TextEncoder();
    let upstream;
    const fetch = vi.fn(async () => {
      const body = new ReadableStream({
        start(controller) {
          upstream = controller;
          controller.enqueue(encoder.encode('data: {"type":"transcript.text.delta","delta":"Приве"}\n\n'));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const pending = convert(form(wav, "speech.wav", { stream: "true" }));
      // The handler must answer as soon as upstream headers arrive, not at SSE EOF.
      const result = await Promise.race([pending, new Promise((_, reject) => {
        setTimeout(() => reject(new Error("buffered until the SSE closed")), 2000);
      })]);
      expect(result.success).toBe(true);
      expect(fetch.mock.calls[0][1].body.get("stream")).toBe("true");
      expect(result.response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      const reader = result.response.body.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("Приве");
      upstream.close();
      await reader.cancel();
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects JSON when the client requested SSE", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ text: "not SSE" })));
    try {
      const wav = pcm16Wav(Buffer.alloc(3200), 16000);
      expect((await convert(form(wav, "speech.wav", { stream: "true" }))).status).toBe(502);
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects audio/L16 rather than reading network byte order as PCM16LE", async () => {
    const fetch = vi.fn(async () => Response.json({ text: "unexpected" }));
    vi.stubGlobal("fetch", fetch);
    try {
      const data = form(Buffer.alloc(3200), "audio.pcm", { type: "audio/L16", sample_rate: "16000" });
      expect((await convert(data)).status).toBe(415);
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([16000, 44100])("rejects a 121-second WAV at %i Hz without contacting upstream", async (rate) => {
    const fetch = vi.fn(async () => Response.json({ text: "unexpected" }));
    vi.stubGlobal("fetch", fetch);
    try {
      const wav = pcm16Wav(Buffer.alloc(121 * rate * 2), rate);
      expect((await convert(form(wav, "speech.wav"))).status).toBe(413);
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects an empty model ID before normalizing or contacting upstream", async () => {
    const wav = pcm16Wav(tone(0.1, 16000), 16000);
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
    const wav = pcm16Wav(tone(0.1, 16000), 16000);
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

  it("does not apply the buffered deadline to a streaming request", async () => {
    const wav = pcm16Wav(tone(0.1, 16000), 16000);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const fetch = vi.fn(async (_url, { signal }) => {
      expect(signal).toBeUndefined();
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const res = await handleSttCore({
        provider: "audio-cpp", model: "gigaam-e2e-rnnt", formData: form(wav, "speech.wav", { stream: "true" }),
        credentials: { providerSpecificData: { baseUrl: "http://fixture.test/v1/" } },
        sttConfig: { authType: "apikey", format: "audio-cpp" },
      });
      expect(res.success).toBe(true);
      expect(await res.response.text()).toContain("[DONE]");
      expect(timeoutSpy).not.toHaveBeenCalled();
    } finally {
      timeoutSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not misclassify client cancellation as an audio.cpp STT deadline timeout", async () => {
    const wav = pcm16Wav(tone(0.1, 16000), 16000);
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
