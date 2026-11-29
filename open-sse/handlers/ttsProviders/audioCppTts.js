import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AUDIO_CPP_FORMATS, OPENAI_PCM } from "../../config/audioCppTts.js";

function transcode(body, args, requestSignal) {
  const cancel = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, cancel.signal]) : cancel.signal;
  const ffmpeg = spawn("ffmpeg", ["-v", "error", "-nostdin", ...args], {
    stdio: ["pipe", "pipe", "ignore"], signal,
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
      const { done, value } = await reader.read();
      if (!done) return controller.enqueue(value);
      await complete;
      controller.close();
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
    first = await reader.read();
    if (first.done || !first.value.byteLength) throw new Error("audio.cpp returned no speech audio");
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

export async function synthesizeAudioCpp(url, headers, payload, format, config, options) {
  const stream = options?.stream_format;
  if (!Object.hasOwn(AUDIO_CPP_FORMATS, format) ||
      (stream !== undefined && (stream !== "audio" || format !== "pcm"))) {
    throw Object.assign(new Error('audio.cpp supports wav, pcm and mp3; streaming requires response_format="pcm" and stream_format="audio"'), { status: 400 });
  }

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
    const error = await upstream.json().catch(() => ({}));
    throw Object.assign(new Error(error?.error?.message || `audio.cpp TTS failed: ${upstream.status}`), { status: upstream.status });
  }

  const contentType = upstream.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!upstream.body || !(stream ? ["application/octet-stream", "audio/pcm"] : ["audio/wav", "audio/x-wav"]).includes(contentType)) {
    await upstream.body?.cancel();
    throw new Error(`Unexpected audio.cpp speech content type: ${contentType || "missing"}`);
  }

  const pcm = ["-ac", String(OPENAI_PCM.channels), "-ar", String(OPENAI_PCM.sampleRate), "-f", "s16le"];
  const nativePcm = stream ? ["-f", "s16le", "-ar", String(native.sampleRate), "-ac", String(native.channels)] : ["-f", "wav"];
  const passthrough = format === "wav" || (stream && native.sampleRate === OPENAI_PCM.sampleRate && native.channels === OPENAI_PCM.channels);
  const output = format === "mp3" ? ["-codec:a", "libmp3lame", "-f", "mp3"] : pcm;
  const audio = passthrough ? upstream.body : transcode(upstream.body, [...nativePcm, "-i", "pipe:0", ...output, "pipe:1"], signal);
  const responseHeaders = { "Content-Type": AUDIO_CPP_FORMATS[format], "Access-Control-Allow-Origin": "*" };
  if (stream) return { success: true, response: new Response(await requireFirstAudio(audio), { headers: responseHeaders }) };
  const bytes = await new Response(audio).arrayBuffer();
  if (!bytes.byteLength) throw new Error("audio.cpp returned no speech audio");
  return { success: true, response: new Response(bytes, { headers: responseHeaders }) };
}
