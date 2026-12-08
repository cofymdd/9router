import { Buffer } from "node:buffer";
import { extractApiKey, getProviderCredentials, isValidApiKey } from "@/sse/services/auth.js";
import { enforceKeyAccessResolved, getKeyAccessContext } from "@/sse/services/keyAccess.js";
import {
  audioCppAttemptSignal, audioCppEndpoint, isAudioCppRawPcmPart, normalizeAudioCppUpload,
} from "open-sse/handlers/audioCpp.js";
import { readBounded } from "open-sse/handlers/codexSttAudio.js";
import { errorResponse } from "open-sse/utils/error.js";

export const runtime = "nodejs";

const PROVIDER = "audio-cpp";
// Smart Turn is trained on 16 kHz mono; the router owns that conversion so
// clients never have to know the provider's rate.
const TURN_RATE = 16000;
const MAX_TURN_BODY = 400_000;
const MAX_RESULT_BYTES = 64 * 1024;

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

// multipart model/file [+ sample_rate/channels for raw PCM16LE].
// The legacy JSON body ({ model, audio_base64 }) is decoded and normalized the
// same way instead of being forwarded verbatim.
async function readTurnUpload(request, signal) {
  const contentType = request.headers.get("content-type") ?? "";
  const bytes = await readBounded(request.body, MAX_TURN_BODY, signal);
  if (contentType.split(";")[0].trim().toLowerCase() === "multipart/form-data") {
    let form;
    try {
      form = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
    } catch {
      throw failure(400, "Invalid multipart form data");
    }
    const modelId = form.get("model");
    const file = form.get("file");
    if (typeof modelId !== "string" || !modelId.trim()) throw failure(400, "Missing Smart Turn model");
    if (!file || typeof file !== "object" || typeof file.arrayBuffer !== "function") {
      throw failure(400, "Missing Smart Turn audio file");
    }
    const rawPcm = isAudioCppRawPcmPart(file);
    return {
      modelId: modelId.trim(),
      file,
      sampleRate: rawPcm ? form.get("sample_rate") : undefined,
      channels: rawPcm ? form.get("channels") ?? 1 : undefined,
    };
  }

  let payload;
  try {
    payload = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw failure(400, "Invalid Smart Turn request body");
  }
  const modelId = payload?.model;
  if (typeof modelId !== "string" || !modelId.trim()) throw failure(400, "Missing Smart Turn model");
  if (typeof payload?.audio_base64 !== "string" || !payload.audio_base64) throw failure(400, "Missing audio_base64");
  const audio = Buffer.from(payload.audio_base64, "base64");
  if (!audio.length) throw failure(400, "Missing audio_base64");
  return {
    modelId: modelId.trim(),
    file: new Blob([audio], { type: "application/octet-stream" }),
    sampleRate: undefined,
    channels: undefined,
  };
}

function turnComplete(payload) {
  // audio.cpp answers a custom-schema task inside custom_schema_output.data;
  // older task handlers put `complete` at the top level. The router exposes one
  // stable shape either way.
  const raw = payload?.custom_schema_output?.data?.complete ?? payload?.complete;
  if (raw === true || raw === 1 || raw === "true") return true;
  if (raw === false || raw === 0 || raw === "false") return false;
  return null;
}

async function upstreamMessage(res, signal) {
  let text = "";
  try { text = (await readBounded(res.body, 16 * 1024, signal, 413)).toString("utf8").trim(); } catch { /* unreadable body */ }
  try {
    const parsed = JSON.parse(text);
    const message = [parsed?.error?.message, parsed?.error, parsed?.message].find((v) => typeof v === "string" && v.trim());
    if (message) text = message;
  } catch { /* non-JSON upstream error */ }
  return (text || `audio.cpp Smart Turn failed (${res.status})`).slice(0, 500);
}

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, x-api-key",
    },
  });
}

export async function POST(request) {
  // The proxy only gates the route; the handler re-authenticates like the live
  // STT route so a key is required regardless of how the request was rewritten.
  const key = extractApiKey(request);
  if (!key || !(await isValidApiKey(key))) return errorResponse(401, "Valid 9Router API key required");

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_TURN_BODY) return errorResponse(413, "Smart Turn audio exceeds the upload limit");

  const attempt = audioCppAttemptSignal(request.signal);
  try {
    const { modelId, file, sampleRate, channels } = await readTurnUpload(request, attempt.signal);
    if (!/^audio-cpp\/[\w.-]+$/.test(modelId)) return errorResponse(400, "Use an audio-cpp/<model> ID");
    const model = modelId.slice(PROVIDER.length + 1);

    const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), modelId, PROVIDER, model);
    if (denied) return denied;
    const credentials = await getProviderCredentials(PROVIDER, new Set(), model);
    if (!credentials || credentials.allRateLimited) return errorResponse(503, "No available audio-cpp connection");

    const wav = await normalizeAudioCppUpload(file, { targetRate: TURN_RATE, sampleRate, channels, signal: attempt.signal });
    if (!wav.size) throw failure(400, "Missing Smart Turn audio");

    const data = credentials.providerSpecificData;
    const turnBase = data?.smartTurnBaseUrl || data?.liveSttBaseUrl || data?.baseUrl;
    const url = new URL(audioCppEndpoint({ providerSpecificData: { baseUrl: turnBase } }, "transcriptions"));
    url.pathname = url.pathname.replace(/\/audio\/transcriptions$/, "/tasks/run");

    const headers = { "content-type": "application/json" };
    if (credentials.apiKey) headers.authorization = `Bearer ${credentials.apiKey}`;
    const audioBase64 = Buffer.from(await wav.arrayBuffer()).toString("base64");
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, request: { audio_base64: audioBase64 } }),
      signal: attempt.signal,
    });
    if (!res.ok) return errorResponse(res.status, await upstreamMessage(res, attempt.signal));

    let text;
    try {
      text = (await readBounded(res.body, MAX_RESULT_BYTES, attempt.signal)).toString("utf8");
    } catch (error) {
      if (attempt.signal.aborted) throw attempt.signal.reason ?? error;
      return errorResponse(502, "audio.cpp Smart Turn response is unreadable");
    }
    let payload;
    try { payload = JSON.parse(text); } catch { /* reported below */ }
    const complete = turnComplete(payload);
    if (complete === null) return errorResponse(502, "Unexpected audio.cpp Smart Turn result");
    return new Response(JSON.stringify({ complete }), {
      headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
    });
  } catch (error) {
    if (error?.name === "AbortError") return errorResponse(499, "Smart Turn request cancelled");
    if (attempt.timedOut()) return errorResponse(504, "audio.cpp Smart Turn request timed out");
    return errorResponse(error.status || 502, error.message || "audio.cpp Smart Turn request failed");
  }
}
