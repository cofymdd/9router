import { Buffer } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  valid: vi.fn(), credentials: vi.fn(), access: vi.fn(), context: vi.fn(),
}));

vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: (request) => {
    const header = request.headers.get("authorization");
    return header?.startsWith("Bearer ") ? header.slice(7) : null;
  },
  isValidApiKey: mocks.valid,
  getProviderCredentials: mocks.credentials,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: mocks.context,
  enforceKeyAccessResolved: mocks.access,
}));

import { POST } from "@/app/api/v1/audio/turn/route.js";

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
const request = (form, key = "test-key") => new Request("http://router.test/v1/audio/turn", {
  method: "POST",
  headers: key ? { authorization: `Bearer ${key}` } : {},
  body: form,
});
const wavOf = (bytes) => {
  const offset = bytes.indexOf(Buffer.from("data")) + 8;
  return {
    riff: bytes.toString("ascii", 0, 4),
    channels: bytes.readUInt16LE(22),
    sampleRate: bytes.readUInt32LE(24),
    bits: bytes.readUInt16LE(34),
    data: bytes.subarray(offset),
  };
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.valid.mockResolvedValue(true);
  mocks.context.mockResolvedValue({});
  mocks.access.mockResolvedValue(null);
  mocks.credentials.mockResolvedValue({
    apiKey: "provider-key",
    providerSpecificData: {
      baseUrl: "http://base.test",
      liveSttBaseUrl: "http://live.test",
      smartTurnBaseUrl: "http://turn.test/v1/",
    },
  });
});

describe("audio.cpp Smart Turn route", () => {
  it("requires a valid router API key before reading the upload", async () => {
    mocks.valid.mockResolvedValue(false);
    const res = await POST(request(new FormData(), "wrong"));
    expect(res.status).toBe(401);
  });

  it("normalizes a multipart 44.1 kHz stereo file to 16 kHz mono WAV at tasks/run", async () => {
    mocks.valid.mockResolvedValue(true);
    const fetch = vi.fn(async () => Response.json({ custom_schema_output: { data: { complete: true } } }));
    vi.stubGlobal("fetch", fetch);
    try {
      const form = new FormData();
      form.set("model", "audio-cpp/smart-turn");
      form.append("file", new Blob([pcm16Wav(tone(0.2, 44100, 2), 44100, 2)]), "utterance.wav");
      const res = await POST(request(form));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ complete: true });
      const [url, init] = fetch.mock.calls[0];
      expect(url.href).toBe("http://turn.test/v1/tasks/run");
      expect(init.headers.authorization).toBe("Bearer provider-key");
      const payload = JSON.parse(init.body);
      expect(payload.model).toBe("smart-turn");
      const wav = wavOf(Buffer.from(payload.request.audio_base64, "base64"));
      expect(wav).toMatchObject({ riff: "RIFF", channels: 1, sampleRate: 16000, bits: 16 });
      const expected = 0.2 * 16000 * 2;
      expect(Math.abs(wav.data.length - expected)).toBeLessThanOrEqual(expected * 0.15);
      expect(mocks.access).toHaveBeenCalledWith({}, "audio-cpp/smart-turn", "audio-cpp", "smart-turn");
    } finally { vi.unstubAllGlobals(); }
  });

  it("returns complete=false unchanged and wraps raw PCM metadata", async () => {
    const fetch = vi.fn(async () => Response.json({ complete: false }));
    vi.stubGlobal("fetch", fetch);
    try {
      mocks.credentials.mockResolvedValue({ providerSpecificData: { baseUrl: "http://turn.test" } });
      const form = new FormData();
      form.set("model", "audio-cpp/smart-turn");
      form.set("sample_rate", "16000");
      form.set("channels", "1");
      form.append("file", new Blob([tone(0.1, 16000)], { type: "audio/pcm" }), "audio.pcm");
      const res = await POST(request(form));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ complete: false });
      const payload = JSON.parse(fetch.mock.calls[0][1].body);
      const wav = wavOf(Buffer.from(payload.request.audio_base64, "base64"));
      expect(wav).toMatchObject({ channels: 1, sampleRate: 16000, bits: 16 });
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects a foreign model and an unrecognized upstream result", async () => {
    expect((await POST(request(Object.assign(new FormData(), {})))).status).toBe(400);
    const form = new FormData();
    form.set("model", "openai/whisper-1");
    form.append("file", new Blob([pcm16Wav(tone(0.05, 16000), 16000)]), "a.wav");
    expect((await POST(request(form))).status).toBe(400);

    const fetch = vi.fn(async () => Response.json({ unexpected: true }));
    vi.stubGlobal("fetch", fetch);
    try {
      const ok = new FormData();
      ok.set("model", "audio-cpp/smart-turn");
      ok.append("file", new Blob([pcm16Wav(tone(0.05, 16000), 16000)]), "a.wav");
      expect((await POST(request(ok))).status).toBe(502);
    } finally { vi.unstubAllGlobals(); }
  });

  it("surfaces an upstream error without inventing a completion", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    try {
      const form = new FormData();
      form.set("model", "audio-cpp/smart-turn");
      form.append("file", new Blob([pcm16Wav(tone(0.05, 16000), 16000)]), "a.wav");
      const res = await POST(request(form));
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toMatch(/bad request/);
    } finally { vi.unstubAllGlobals(); }
  });
});
