import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  AUDIO_CPP_FORMATS, AUDIO_CPP_SAMPLE_RATES,
  AUDIO_CPP_TTS_MAX_BYTES, AUDIO_CPP_TTS_MAX_ERROR_BYTES, OPENAI_PCM,
} from "../../config/audioCppTts.js";
import { audioCppAttemptSignal, audioCppEndpoint } from "../audioCpp.js";
import { readBounded } from "../codexSttAudio.js";

export default {
  async synthesize(input, modelId, credentials, format = "mp3", { options } = {}) {
    const [rawModel = "", ...preset] = String(modelId ?? "").split("/");
    const model = rawModel.trim();
    // A request body voice wins; otherwise the model suffix selects a preset,
    // and with neither audio.cpp falls back to its configured default voice.
    const bodyVoice = typeof options?.voice === "string" ? options.voice.trim() : "";
    const voice = bodyVoice || preset.join("/").trim();
    if (!model) throw Object.assign(new Error("Missing audio.cpp model ID"), { status: 400 });
    const headers = { "Content-Type": "application/json" };
    if (credentials?.apiKey) headers.Authorization = `Bearer ${credentials.apiKey}`;
    const url = audioCppEndpoint(credentials, "speech");
    const attempt = audioCppAttemptSignal(options?.signal);
    try {
      return await synthesizeAudioCpp(url, headers, { model, input, ...(voice && { voice }) },
        format, credentials.providerSpecificData, { ...options, signal: attempt.signal });
    } catch (error) {
      if (attempt.timedOut()) {
        throw Object.assign(new Error("audio.cpp speech request timed out"), { status: 504 });
      }
      throw error;
    }
  },
};

function transcode(body, args, requestSignal) {
  const cancel = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, cancel.signal]) : cancel.signal;
  const ffmpeg = spawn("ffmpeg", ["-v", "error", "-nostdin", "-protocol_whitelist", "pipe", ...args], {
    stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL",
  });
  const complete = Promise.all([
    once(ffmpeg, "close").then(([code]) => {
      if (code !== 0) throw new Error(`FFmpeg exited with code ${code}`);
    }),
    pipeline(Readable.fromWeb(body), ffmpeg.stdin, { signal }),
  ]).catch((error) => {
    cancel.abort();
    throw error;
  });
  // Rejection can precede the next output read (e.g. missing FFmpeg or disconnect).
  complete.catch(() => {});
  const reader = Readable.toWeb(ffmpeg.stdout).getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        await complete;
        controller.close();
      } catch (error) {
        cancel.abort();
        throw error;
      }
    },
    async cancel() {
      cancel.abort();
      await reader.cancel().catch(() => {});
      await complete.catch(() => {});
    },
  });
}

async function requireFirstAudio(audio) {
  const reader = audio.getReader();
  let first;
  try {
    do { first = await reader.read(); } while (!first.done && !first.value?.byteLength);
    if (first.done) throw new Error("audio.cpp returned no speech audio");
  } catch (error) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    throw error;
  }
  // Do not commit HTTP 200 on an empty upstream stream or failed encoder.
  return new ReadableStream({
    start(controller) { controller.enqueue(first.value); },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (!next.done) return controller.enqueue(next.value);
        reader.releaseLock();
        controller.close();
      } catch (error) {
        if (audio.locked) reader.releaseLock();
        throw error;
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  });
}

function wrapPcmAsWav(pcm, sampleRate) {
  // FFmpeg cannot backfill RIFF lengths on a pipe. Wrap the completed PCM instead.
  const header = Buffer.alloc(44);
  const blockAlign = OPENAI_PCM.channels * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(OPENAI_PCM.channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm], 44 + pcm.byteLength);
}

async function synthesizeAudioCpp(url, headers, payload, format, config, options) {
  const stream = options?.stream_format;
  const requestedRate = options?.sample_rate;
  if (typeof format !== "string" || !Object.hasOwn(AUDIO_CPP_FORMATS, format) ||
      (stream !== undefined && (stream !== "audio" || format !== "pcm"))) {
    throw Object.assign(new Error('audio.cpp supports wav, pcm and mp3; streaming requires response_format="pcm" and stream_format="audio"'), { status: 400 });
  }
  if (requestedRate !== undefined && (format === "mp3" || !AUDIO_CPP_SAMPLE_RATES.includes(requestedRate))) {
    throw Object.assign(new Error(`sample_rate is only supported for pcm and wav and must be one of: ${AUDIO_CPP_SAMPLE_RATES.join(", ")}`), { status: 400 });
  }
  const sampleRate = requestedRate ?? OPENAI_PCM.sampleRate;

  const native = Object.hasOwn(config.pcm ?? {}, payload.model) ? config.pcm[payload.model] : undefined;
  if (stream && (!Number.isInteger(native?.sampleRate) || native.sampleRate < 1000 || native.sampleRate > 384000 ||
      !Number.isInteger(native?.channels) || native.channels < 1 || native.channels > 16)) {
    throw Object.assign(new Error("Configure the model's native PCM sample rate and channels before streaming"), { status: 400 });
  }

  const signal = options?.signal;
  const upstream = await fetch(url, {
    method: "POST", headers, signal,
    body: JSON.stringify({ ...payload, response_format: stream ? "pcm" : "wav", ...(stream && { stream_format: stream }) }),
  });
  if (!upstream.ok) {
    const raw = await readBounded(upstream.body, AUDIO_CPP_TTS_MAX_ERROR_BYTES, signal, 502)
      .then((bytes) => bytes.toString("utf8").trim())
      .catch(() => {
        signal.throwIfAborted();
        return "";
      });
    let message = raw;
    try {
      const parsed = raw ? JSON.parse(raw) : null;
      const candidate = [parsed?.error?.message, parsed?.error, parsed?.message]
        .find((v) => typeof v === "string" && v.trim());
      if (candidate) message = candidate.trim();
    } catch { /* non-JSON upstream error body */ }
    throw Object.assign(new Error(message.slice(0, 500) || `audio.cpp TTS failed: ${upstream.status}`), { status: upstream.status });
  }

  const contentType = upstream.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!upstream.body || !(stream ? ["application/octet-stream", "audio/pcm"] : ["audio/wav", "audio/x-wav"]).includes(contentType)) {
    await upstream.body?.cancel();
    throw new Error(`Unexpected audio.cpp speech content type: ${contentType || "missing"}`);
  }

  const pcm = ["-ac", String(OPENAI_PCM.channels), "-ar", String(sampleRate), "-f", "s16le"];
  const nativePcm = stream ? ["-f", "s16le", "-ar", String(native.sampleRate), "-ac", String(native.channels)] : ["-f", "wav"];
  const passthrough = (format === "wav" && requestedRate === undefined) ||
    (stream && native.sampleRate === sampleRate && native.channels === OPENAI_PCM.channels);
  const output = format === "mp3" ? ["-codec:a", "libmp3lame", "-f", "mp3"] : pcm;
  const audio = passthrough ? upstream.body : transcode(upstream.body, [...nativePcm, "-i", "pipe:0", ...output, "pipe:1"], signal);
  const responseHeaders = { "Content-Type": AUDIO_CPP_FORMATS[format], "Access-Control-Allow-Origin": "*" };
  if (stream) return { success: true, response: new Response(await requireFirstAudio(audio), { headers: responseHeaders }) };
  const wrapWav = format === "wav" && !passthrough;
  const bytes = await readBounded(audio, AUDIO_CPP_TTS_MAX_BYTES - (wrapWav ? 44 : 0), signal, 502);
  if (!bytes.byteLength) throw new Error("audio.cpp returned no speech audio");
  const body = wrapWav ? wrapPcmAsWav(bytes, sampleRate) : bytes;
  return { success: true, response: new Response(body, { headers: responseHeaders }) };
}
