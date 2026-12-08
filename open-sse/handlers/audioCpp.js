import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { AUDIO_CPP_SAMPLE_RATES, AUDIO_CPP_TTS_TIMEOUT_MS } from "../config/audioCppTts.js";
import { MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS, wrapPcm16Wav } from "./codexSttAudio.js";

// audio.cpp ASR models expect mono PCM16. Connections may raise this through
// providerSpecificData.sttInputRate; the default matches the streaming models.
export const AUDIO_CPP_STT_INPUT_RATE = 16000;

const WAV_HEADER_BYTES = 64 * 1024;
const CONVERT_TIMEOUT_MS = 30_000;
const WAV_FORMAT_PCM = 1;
const WAV_FORMAT_EXTENSIBLE = 0xfffe;
// Demuxers accepted for uploads. Everything else is rejected before decoding.
const CONTAINER_FORMATS = ["wav", "mp3", "mov", "matroska", "webm", "ogg", "flac", "aac"];

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

export function audioCppAttemptSignal(signal) {
  const deadline = AbortSignal.timeout(AUDIO_CPP_TTS_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return {
    signal: combined,
    timedOut: () => deadline.aborted && combined.reason === deadline.reason,
  };
}

export function audioCppEndpoint(credentials, path) {
  const baseUrl = credentials?.providerSpecificData?.baseUrl;
  let url;
  try { url = new URL(baseUrl); } catch { /* missing or invalid connection URL */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Object.assign(new Error("Set audio.cpp Base URL to an HTTP(S) server root or /v1 URL"), { status: 400 });
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/audio/${path}`;
  return url.href;
}

/**
 * Target rate for audio.cpp transcription audio.
 * `sttInputRate` is an optional per-connection override; an invalid stored value
 * is a configuration error, not a reason to silently transcode at the wrong rate.
 */
export function audioCppSttInputRate(providerSpecificData) {
  const configured = providerSpecificData?.sttInputRate;
  if (configured === undefined || configured === null || configured === "") return AUDIO_CPP_STT_INPUT_RATE;
  const rate = typeof configured === "string" ? Number(configured.trim()) : configured;
  if (!Number.isInteger(rate) || !AUDIO_CPP_SAMPLE_RATES.includes(rate)) {
    throw failure(400, `audio.cpp sttInputRate must be one of: ${AUDIO_CPP_SAMPLE_RATES.join(", ")}`);
  }
  return rate;
}

/**
 * A part is raw PCM only when it declares itself as such. A container upload may
 * carry an unrelated sample_rate hint, so the declaration alone is not enough.
 */
export function isAudioCppRawPcmPart(file) {
  if (!file || typeof file !== "object") return false;
  const type = (file.type || "").split(";", 1)[0].trim().toLowerCase();
  if (type === "audio/l16") throw failure(415, "audio/L16 is big-endian; send PCM16LE as audio/pcm or use WAV");
  const name = typeof file.name === "string" ? file.name.toLowerCase() : "";
  return type === "audio/pcm" || /\.(pcm|raw)$/.test(name);
}

// Reads the RIFF chunk list until the data payload, so the fast path can prove
// the upload is already PCM16 mono at the target rate instead of trusting a name.
function readWavLayout(buffer) {
  if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") return null;
  let offset = 12;
  let format = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && size >= 16 && body + 16 <= buffer.length) {
      format = {
        codec: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
      // WAVE_FORMAT_EXTENSIBLE keeps the effective sample format in the tail.
      if (format.codec === WAV_FORMAT_EXTENSIBLE && size >= 40 && body + 40 <= buffer.length) {
        format.bits = buffer.readUInt16LE(body + 18);
        format.subFormat = buffer.readUInt16LE(body + 24);
      }
    } else if (id === "data") {
      data = { offset: body, size };
      break;
    }
    if (size === 0xffffffff) return null; // unbounded chunk list (streamed WAV)
    offset = body + size + (size % 2);
  }
  return format && data ? { ...format, data } : null;
}

function isTargetWav(layout, totalBytes, targetRate) {
  if (!layout || layout.channels !== 1 || layout.sampleRate !== targetRate || layout.bits !== 16) return false;
  const pcm = layout.codec === WAV_FORMAT_PCM || (layout.codec === WAV_FORMAT_EXTENSIBLE && layout.subFormat === WAV_FORMAT_PCM);
  if (!pcm || layout.data.size === 0) return false;
  // FFmpeg and other streaming writers leave 0xFFFFFFFF lengths in piped WAVs;
  // a completed upload knows the real end, so the payload is the rest of the file.
  const dataBytes = layout.data.size === 0xffffffff ? totalBytes - layout.data.offset : layout.data.size;
  if (dataBytes <= 0 || dataBytes % (layout.channels * 2) !== 0) return false;
  // A truncated payload must go through FFmpeg (and fail there) rather than
  // reach the provider as a WAV that lies about its own length.
  return layout.data.offset + dataBytes <= totalBytes;
}

// A piped WAV cannot backfill RIFF lengths, so seal the header once the upload
// is complete. The PCM payload is untouched and no FFmpeg run is needed.
async function sealStreamedWav(file, layout) {
  const bytes = Buffer.from(await file.arrayBuffer());
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.writeUInt32LE(bytes.length - layout.data.offset, layout.data.offset - 4);
  return new Blob([bytes], { type: "audio/wav" });
}

async function transcodeUploadToWav(file, targetRate, signal) {
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "9router-audio-cpp-"));
  try {
    const input = join(directory, "input");
    await writeFile(input, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
    const maxBytes = MAX_AUDIO_SECONDS * targetRate * 2;
    const pcm = await new Promise((resolve, reject) => {
      const child = spawn("ffmpeg", [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-protocol_whitelist", "file,pipe",
        "-format_whitelist", CONTAINER_FORMATS.join(","),
        "-i", input, "-map", "0:a:0", "-vn", "-t", String(MAX_AUDIO_SECONDS + 0.01),
        "-threads", "1", "-ac", "1", "-ar", String(targetRate), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
      ], { stdio: ["ignore", "pipe", "ignore"], killSignal: "SIGKILL" });
      const chunks = [];
      let size = 0;
      let exceeded = false;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, CONVERT_TIMEOUT_MS);
      const onAbort = () => child.kill("SIGKILL");
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { exceeded = true; child.kill("SIGKILL"); }
        else chunks.push(chunk);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) return reject(signal.reason ?? failure(499, "Audio normalization cancelled"));
        reject(failure(error.code === "ENOENT" ? 503 : 504,
          error.code === "ENOENT" ? "ffmpeg is required for transcription" : "Audio conversion timed out"));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) reject(signal.reason ?? failure(499, "Audio normalization cancelled"));
        else if (timedOut) reject(failure(504, "Audio conversion timed out"));
        else if (exceeded) reject(failure(413, `Audio exceeds ${MAX_AUDIO_SECONDS} seconds`));
        else if (code !== 0 || size === 0) reject(failure(400, "Invalid or unsupported audio"));
        else resolve(Buffer.concat(chunks, size));
      });
    });
    return wrapPcm16Wav(pcm, targetRate, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Normalize an uploaded audio part to a mono PCM16 WAV at `targetRate`.
 * A WAV that already is PCM16 mono at that rate passes through untouched;
 * every other container (WAV, OGG, MP3, ...) is decoded by a bounded FFmpeg run.
 * Passing `sampleRate` declares the part as raw PCM16LE at that rate/channels.
 */
export async function normalizeAudioCppUpload(file, { targetRate = AUDIO_CPP_STT_INPUT_RATE, sampleRate, channels = 1, signal } = {}) {
  const target = Number(targetRate);
  if (!Number.isInteger(target) || !AUDIO_CPP_SAMPLE_RATES.includes(target)) {
    throw failure(400, `audio.cpp transcription rate must be one of: ${AUDIO_CPP_SAMPLE_RATES.join(", ")}`);
  }
  if (!file || !file.size || typeof file.slice !== "function") {
    throw failure(400, "Missing transcription audio");
  }
  signal?.throwIfAborted();

  if (sampleRate !== undefined && sampleRate !== null && sampleRate !== "") {
    const rate = Number(sampleRate);
    const channelCount = Number(channels ?? 1);
    if (!AUDIO_CPP_SAMPLE_RATES.includes(rate)) {
      throw failure(400, `sample_rate must be one of: ${AUDIO_CPP_SAMPLE_RATES.join(", ")}`);
    }
    if (channelCount !== 1 && channelCount !== 2) throw failure(400, "PCM channels must be 1 or 2");
    if (file.size % (channelCount * 2) !== 0) throw failure(400, "Invalid PCM frame length");
    if (file.size > MAX_AUDIO_SECONDS * rate * channelCount * 2) {
      throw failure(413, `Audio exceeds ${MAX_AUDIO_SECONDS} seconds`);
    }
    const pcm = Buffer.from(await file.arrayBuffer());
    return normalizeAudioCppUpload(wrapPcm16Wav(pcm, rate, channelCount), { targetRate: target, signal });
  }

  if (file.size > MAX_AUDIO_BYTES) throw failure(413, "Transcription audio exceeds the upload limit");
  const header = Buffer.from(await file.slice(0, WAV_HEADER_BYTES).arrayBuffer());
  const layout = readWavLayout(header);
  if (isTargetWav(layout, file.size, target)) {
    const dataBytes = layout.data.size === 0xffffffff ? file.size - layout.data.offset : layout.data.size;
    if (dataBytes > MAX_AUDIO_SECONDS * target * 2) throw failure(413, `Audio exceeds ${MAX_AUDIO_SECONDS} seconds`);
    return layout.data.size === 0xffffffff ? sealStreamedWav(file, layout) : file;
  }
  return transcodeUploadToWav(file, target, signal);
}

function boundedCopy(source, maxBytes, signal) {
  const reader = source.getReader();
  let bytes = 0;
  let settled = false;
  const finish = (controller, error) => {
    if (settled) return;
    settled = true;
    try { error ? controller.error(error) : controller.close(); } catch { /* already closed */ }
  };
  return new ReadableStream({
    start(controller) {
      if (!signal) return;
      if (signal.aborted) finish(controller, signal.reason);
      else signal.addEventListener("abort", () => {
        reader.cancel(signal.reason).catch(() => {});
        finish(controller, signal.reason);
      }, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) return finish(controller);
        bytes += value.byteLength;
        if (bytes > maxBytes) throw failure(413, `Audio exceeds ${MAX_AUDIO_SECONDS} seconds`);
        controller.enqueue(value);
      } catch (error) {
        settled = true;
        reader.cancel(error).catch(() => {});
        throw error;
      }
    },
    async cancel(reason) {
      settled = true;
      await reader.cancel(reason).catch(() => {});
    },
  });
}

function resamplePcmStream(source, { sampleRate, channels, targetRate, signal }) {
  signal?.throwIfAborted();
  const gate = new AbortController();
  const maxInput = MAX_AUDIO_SECONDS * sampleRate * channels * 2;
  const maxOut = MAX_AUDIO_SECONDS * targetRate * 2;
  let failureReason = null;
  const fail = (error) => {
    if (!failureReason) failureReason = error;
    if (!gate.signal.aborted) gate.abort(error);
  };
  const onAbort = () => fail(signal.reason ?? failure(504, "Audio normalization aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });

  const child = spawn("ffmpeg", [
    "-v", "error", "-nostdin", "-threads", "1",
    "-f", "s16le", "-ar", String(sampleRate), "-ac", String(channels), "-i", "pipe:0",
    "-threads", "1", "-ac", "1", "-ar", String(targetRate), "-f", "s16le", "pipe:1",
  ], { stdio: ["pipe", "pipe", "ignore"], signal: gate.signal, killSignal: "SIGKILL" });

  const closed = new Promise((resolve, reject) => {
    child.once("close", (code) => resolve(code));
    child.once("error", reject);
  });
  closed.catch(() => {});

  const input = source.getReader();
  const pumped = (async () => {
    try {
      let bytes = 0;
      for (;;) {
        const { done, value } = await input.read();
        if (done) break;
        if (gate.signal.aborted) break;
        bytes += value.byteLength;
        if (bytes > maxInput) throw failure(413, `Audio exceeds ${MAX_AUDIO_SECONDS} seconds`);
        if (!child.stdin.write(value)) {
          await Promise.race([once(child.stdin, "drain").catch(() => {}), closed.catch(() => {})]);
          if (gate.signal.aborted || child.exitCode !== null) break;
        }
      }
      if (!gate.signal.aborted) child.stdin.end();
    } catch (error) {
      fail(error);
      await input.cancel(error).catch(() => {});
      throw error;
    }
  })();
  pumped.catch(() => {});

  const output = Readable.toWeb(child.stdout).getReader();
  let bytesOut = 0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", onAbort);
  };

  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await output.read();
        if (!done) {
          bytesOut += value.byteLength;
          if (bytesOut > maxOut) throw failure(413, `Audio exceeds ${MAX_AUDIO_SECONDS} seconds`);
          controller.enqueue(value);
          return;
        }
        const code = await closed.catch((error) => {
          throw failure(error?.code === "ENOENT" ? 503 : 502,
            error?.code === "ENOENT" ? "ffmpeg is required for transcription" : "Audio normalization failed");
        });
        if (failureReason) throw failureReason;
        if (code !== 0) throw failure(400, "Invalid or unsupported PCM audio");
        release();
        controller.close();
      } catch (error) {
        fail(error);
        release();
        throw error;
      }
    },
    async cancel(reason) {
      fail(reason instanceof Error ? reason : failure(499, "Audio normalization cancelled"));
      release();
      await output.cancel(reason).catch(() => {});
      await input.cancel(reason).catch(() => {});
      await closed.catch(() => {});
      await pumped.catch(() => {});
    },
  });
}

/**
 * Copy a raw PCM16LE stream as mono PCM16LE at `targetRate`.
 * Matching rate/channels pass through byte for byte (still size-bounded);
 * anything else goes through a bounded FFmpeg resample that is killed on cancel.
 * @returns {ReadableStream<Uint8Array>}
 */
export function normalizeAudioCppPcmStream(stream, { sampleRate, channels = 1, targetRate = AUDIO_CPP_STT_INPUT_RATE, signal } = {}) {
  if (!stream || typeof stream.getReader !== "function") {
    throw failure(400, "PCM audio must be a ReadableStream");
  }
  const rate = Number(sampleRate);
  const channelCount = Number(channels ?? 1);
  const target = Number(targetRate);
  if (!Number.isInteger(rate) || rate < 1000 || rate > 384000) {
    throw failure(400, "sample_rate must be an integer between 1000 and 384000");
  }
  if (channelCount !== 1 && channelCount !== 2) throw failure(400, "PCM channels must be 1 or 2");
  if (!Number.isInteger(target) || target < 1000 || target > 384000) {
    throw failure(400, "targetRate must be an integer between 1000 and 384000");
  }
  signal?.throwIfAborted();
  if (rate === target && channelCount === 1) {
    return boundedCopy(stream, MAX_AUDIO_SECONDS * target * 2, signal);
  }
  return resamplePcmStream(stream, { sampleRate: rate, channels: channelCount, targetRate: target, signal });
}
