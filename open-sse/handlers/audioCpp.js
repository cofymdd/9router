import { Buffer } from "node:buffer";
import { AUDIO_CPP_TTS_TIMEOUT_MS } from "../config/audioCppTts.js";
import { convertAudio, MAX_AUDIO_BYTES } from "./codexSttAudio.js";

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

export async function normalizeAudioCppUpload(file, signal) {
  if (!file.size || typeof file.slice !== "function") {
    throw Object.assign(new Error("Missing transcription audio"), { status: 400 });
  }
  if (file.size > MAX_AUDIO_BYTES) {
    throw Object.assign(new Error("Transcription audio exceeds the upload limit"), { status: 413 });
  }
  const header = Buffer.from(await file.slice(0, 12).arrayBuffer());
  const isWav = header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WAVE";
  return isWav && /\.wav$/i.test(file.name) ? file : convertAudio(file, signal);
}
