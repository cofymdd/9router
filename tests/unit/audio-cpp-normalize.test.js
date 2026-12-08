import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  AUDIO_CPP_STT_INPUT_RATE, audioCppSttInputRate,
  normalizeAudioCppPcmStream, normalizeAudioCppUpload,
} from "open-sse/handlers/audioCpp.js";

const tone = (duration, sampleRate, channels = 1, frequency = 440) => {
  const frames = Math.round(duration * sampleRate);
  const pcm = Buffer.alloc(frames * channels * 2);
  for (let frame = 0; frame < frames; frame++) {
    const sample = Math.round(Math.sin((2 * Math.PI * frequency * frame) / sampleRate) * 12000);
    for (let channel = 0; channel < channels; channel++) pcm.writeInt16LE(sample, (frame * channels + channel) * 2);
  }
  return pcm;
};

const streamOf = (pcm, chunk = 8192) => {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= pcm.length) return controller.close();
      controller.enqueue(pcm.subarray(offset, offset + chunk));
      offset += chunk;
    },
  });
};

const collect = async (stream) => {
  const reader = stream.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
};

describe("normalizeAudioCppPcmStream", () => {
  it("passes matching mono PCM through byte for byte", async () => {
    const pcm = tone(0.05, 16000);
    const source = streamOf(pcm);
    const output = normalizeAudioCppPcmStream(source, { sampleRate: 16000, channels: 1, targetRate: 16000 });
    expect(output).not.toBe(source);
    expect(await collect(output)).toEqual(pcm);
  });

  it("resamples 44.1 kHz stereo to mono 16 kHz", async () => {
    const pcm = tone(0.2, 44100, 2);
    const output = await collect(normalizeAudioCppPcmStream(streamOf(pcm), {
      sampleRate: 44100, channels: 2, targetRate: 16000,
    }));
    const expected = 0.2 * 16000 * 2;
    expect(output.length % 2).toBe(0);
    expect(Math.abs(output.length - expected)).toBeLessThanOrEqual(expected * 0.15);
    expect(output.some((byte) => byte !== 0)).toBe(true);
  });

  it("validates rate, channels and target before touching the stream", () => {
    const source = streamOf(tone(0.01, 16000));
    for (const options of [
      { sampleRate: 0, channels: 1 },
      { sampleRate: 16000, channels: 3 },
      { sampleRate: 16000, channels: 1, targetRate: 0 },
      { sampleRate: "44100abc", channels: 1 },
    ]) {
      let error;
      try { normalizeAudioCppPcmStream(source, options); } catch (caught) { error = caught; }
      expect(error?.message).toMatch(/rate|channels/i);
      expect(error?.status).toBe(400);
    }
    expect(() => normalizeAudioCppPcmStream(null, { sampleRate: 16000 })).toThrow(/ReadableStream/);
  });

  it("cancels the FFmpeg pipe without hanging", async () => {
    let closed = false;
    const pcm = tone(0.5, 44100, 2);
    const source = new ReadableStream({
      pull(controller) { controller.enqueue(pcm); },
      cancel() { closed = true; },
    });
    const output = normalizeAudioCppPcmStream(source, { sampleRate: 44100, channels: 2, targetRate: 16000 });
    const reader = output.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await Promise.race([
      reader.cancel("client closed"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("cancel hung")), 5000)),
    ]);
    expect(closed).toBe(true);
  });

  it("rejects PCM longer than the bounded window", async () => {
    const pcm = Buffer.alloc(AUDIO_CPP_STT_INPUT_RATE * 2 * 121, 1);
    const output = normalizeAudioCppPcmStream(streamOf(pcm), {
      sampleRate: AUDIO_CPP_STT_INPUT_RATE, channels: 1, targetRate: AUDIO_CPP_STT_INPUT_RATE,
    });
    await expect(collect(output)).rejects.toThrow(/120/);
  });
});

describe("audioCppSttInputRate", () => {
  it("defaults to 16 kHz, honors a valid override, and rejects a bad one", () => {
    expect(audioCppSttInputRate(undefined)).toBe(16000);
    expect(audioCppSttInputRate({})).toBe(16000);
    expect(audioCppSttInputRate({ sttInputRate: 24000 })).toBe(24000);
    expect(audioCppSttInputRate({ sttInputRate: "44100" })).toBe(44100);
    expect(() => audioCppSttInputRate({ sttInputRate: 48001 })).toThrow(/sttInputRate/);
  });
});

describe("normalizeAudioCppUpload validation", () => {
  it("re-encodes a 24-bit WAV instead of claiming it is already normalized", async () => {
    const frames = Math.round(0.05 * 16000);
    const pcm = Buffer.alloc(frames * 3);
    for (let frame = 0; frame < frames; frame++) pcm.writeIntLE(Math.round(Math.sin(frame / 8) * 12000), frame * 3, 3);
    const header = Buffer.alloc(44);
    header.write("RIFF"); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24); header.writeUInt32LE(48000, 28);
    header.writeUInt16LE(3, 32); header.writeUInt16LE(24, 34);
    header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
    const wav = new File([Buffer.concat([header, pcm])], "speech24.wav");
    const out = await normalizeAudioCppUpload(wav, { targetRate: 16000 });
    expect(out).not.toBe(wav);
    const bytes = Buffer.from(await out.arrayBuffer());
    expect(bytes.readUInt16LE(34)).toBe(16);
    expect(bytes.readUInt16LE(22)).toBe(1);
    expect(bytes.readUInt32LE(24)).toBe(16000);
  });

  it("rejects raw PCM with a bad frame length", async () => {
    const file = new File([Buffer.alloc(3)], "audio.pcm", { type: "audio/pcm" });
    await expect(normalizeAudioCppUpload(file, { targetRate: 16000, sampleRate: 16000, channels: 2 }))
      .rejects.toThrow(/PCM frame length/);
  });
});
