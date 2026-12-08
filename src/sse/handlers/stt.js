import {
  extractApiKey, isValidApiKey,
  getProviderCredentials, markAccountUnavailable, clearAccountError,
} from "../services/auth.js";
import { getSettings, getCustomModels } from "@/lib/localDb";
import { getModelInfo } from "../services/model.js";
import { getKeyAccessContext, enforceKeyAccessResolved } from "../services/keyAccess.js";
import { handleSttCore } from "open-sse/handlers/sttCore.js";
import { MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS, readBounded, wrapPcm16Wav } from "open-sse/handlers/codexSttAudio.js";
import { AUDIO_CPP_SAMPLE_RATES, AUDIO_CPP_TTS_TIMEOUT_MS } from "open-sse/config/audioCppTts.js";
import { MultipartError, MultipartParser, parseMultipartBoundary } from "../utils/multipart.js";
import { handleAudioCppLive } from "./audioCppLive.js";
import { canAccessPublicLlmApi } from "@/dashboardGuard";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import * as log from "../utils/logger.js";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";

// Providers requiring credentials for STT
const CREDENTIALED_PROVIDERS = new Set(
  Object.entries(AI_PROVIDERS)
    .filter(([, p]) => p.serviceKinds?.includes("stt") && !p.noAuth && p.sttConfig?.authType !== "none")
    .map(([id]) => id)
);

const TRUE_VALUES = new Set(["true", "1"]);

function flag(value) {
  return typeof value === "string" && TRUE_VALUES.has(value.trim().toLowerCase());
}

// Custom-model transport marker: models registered through
// /api/models/custom may pin a specialized STT transport (e.g.
// "gemini-live"). The engine dispatches on the marker itself, so the app
// layer only resolves it — same getModelInfo-style provider+model pairing,
// restricted to type "stt" records.
async function resolveCustomModelTransport(provider, model) {
  try {
    const customModels = await getCustomModels();
    const hit = customModels.find((c) => c && c.type === "stt"
      && c.providerAlias === provider && c.id === model
      && typeof c.transport === "string" && c.transport.trim());
    return hit ? hit.transport.trim() : null;
  } catch {
    return null; // DB unreadable → built-in registry marker still applies
  }
}

// Incremental multipart reader for /v1/audio/transcriptions.
//
// Batch uploads keep the standard multipart contract: fields and the file may
// arrive in any order, so every part is buffered/read to the end before
// dispatch. Live PCM is only selected by an explicit live=true + stream=true
// pair from metadata that precedes the final file part; transport framing is
// deliberately not used as a signal. The file part is then handed to the live
// handler as a pull stream, so the upload is never buffered in full.
async function readTranscriptionMultipart(request) {
  let boundary;
  try {
    boundary = parseMultipartBoundary(request.headers.get("content-type"));
  } catch (error) {
    return { response: errorResponse(error.status || HTTP_STATUS.BAD_REQUEST, error.message) };
  }
  if (!boundary) return { response: errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid multipart form data") };

  const formData = new FormData();
  let fileBytes = 0;
  let parser;

  try {
    parser = new MultipartParser(request.body, boundary);
    for (;;) {
      const part = await parser.nextPart();
      if (!part) break;

      const type = part.contentType?.split(";", 1)[0].trim().toLowerCase();
      const audioFile = part.name === "file";
      if (audioFile && flag(formData.get("live"))) {
        if (formData.has("file")) throw new MultipartError("Live ingestion metadata must precede the file part");
        if (!flag(formData.get("stream"))) throw new MultipartError("live=true requires stream=true");
        if (type !== "audio/pcm") throw new MultipartError("Live STT requires an audio/pcm file part", 415);
        const modelStr = formData.get("model");
        if (typeof modelStr !== "string" || !modelStr.trim()) throw new MultipartError("Missing model");
        if (!modelStr.trim().startsWith("audio-cpp/")) {
          throw new MultipartError("Live STT is only supported by audio-cpp", 415);
        }
        const response = await handleAudioCppLive(request, {
          stream: parser.bodyStream(),
          modelId: modelStr.trim(),
          sampleRate: formData.get("sample_rate"),
          channels: formData.get("channels"),
          sampleFormat: formData.get("sample_format"),
          language: formData.get("language"),
          prompt: formData.get("prompt"),
        });
        if (!response.ok) await parser.cancel();
        return { response };
      }

      if (part.filename === null && type !== "application/octet-stream") {
        formData.append(part.name, await parser.readBodyText());
      } else {
        const bytes = await parser.readBodyBytes(MAX_AUDIO_BYTES - fileBytes);
        fileBytes += bytes.length;
        formData.append(part.name, new File([bytes], part.filename ?? part.name, { type }));
      }
    }
  } catch (error) {
    if (parser) await parser.cancel(error).catch(() => {});
    if (error instanceof MultipartError) {
      return { response: errorResponse(error.status || HTTP_STATUS.BAD_REQUEST, error.message) };
    }
    if (request.signal.aborted) return { response: errorResponse(504, "Transcription cancelled") };
    return { response: errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid multipart form data") };
  }

  if (flag(formData.get("live"))) {
    return { response: errorResponse(400, "Live ingestion metadata must precede the file part") };
  }
  return { formData };
}

export async function handleStt(request) {
  const settings = await getSettings();
  // The matcher skips this route to avoid draining live request bodies.
  if (!(await canAccessPublicLlmApi(request))) {
    return errorResponse(401, "API key required for remote API access");
  }
  if (settings.requireApiKey) {
    const apiKey = extractApiKey(request);
    if (!apiKey) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    const valid = await isValidApiKey(apiKey);
    if (!valid) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }

  const pcm = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "audio/pcm";
  let formData;
  let modelStr;

  if (pcm) {
    formData = new FormData();
    const query = new URL(request.url).searchParams;
    modelStr = query.get("model");
  } else {
    const parsed = await readTranscriptionMultipart(request);
    if (parsed.response) return parsed.response;
    formData = parsed.formData;
    modelStr = formData.get("model");
  }

  if (typeof modelStr !== "string" || !modelStr.trim()) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  if (!pcm && !formData.get("file")) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: file");
  log.request("POST", `/v1/audio/transcriptions | ${modelStr}`);

  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");

  const { provider, model } = modelInfo;
  if (provider === "codex" && model !== "transcribe") return errorResponse(400, "Use model cx/transcribe for Codex STT");

  // Per-key access control: checked before any credential lookup.
  const keyAccessDenied = await enforceKeyAccessResolved(await getKeyAccessContext(request), modelStr, provider, model);
  if (keyAccessDenied) return keyAccessDenied;

  if (pcm) {
    const query = new URL(request.url).searchParams;
    if (provider !== "audio-cpp") return errorResponse(415, "Raw PCM is only supported by audio-cpp");
    if (!model?.trim()) return errorResponse(400, "Missing audio.cpp model ID");
    const sampleRate = Number(query.get("sample_rate"));
    const channels = Number(query.get("channels") ?? "1");
    if (!AUDIO_CPP_SAMPLE_RATES.includes(sampleRate) || ![1, 2].includes(channels)) {
      return errorResponse(400, "Invalid PCM sample_rate or channels");
    }
    const deadline = AbortSignal.timeout(AUDIO_CPP_TTS_TIMEOUT_MS);
    const signal = AbortSignal.any([request.signal, deadline]);
    try {
      const bytes = await readBounded(request.body, MAX_AUDIO_SECONDS * sampleRate * channels * 2, signal);
      if (!bytes.length || bytes.length % (channels * 2)) return errorResponse(400, "Invalid PCM frame length");
      formData.set("file", wrapPcm16Wav(bytes, sampleRate, channels), "audio.wav");
      const language = query.get("language");
      if (language) formData.set("language", language);
      formData.set("response_format", "json");
    } catch (error) {
      return errorResponse(signal.aborted ? 504 : error.status || 400, signal.aborted ? "PCM upload interrupted" : "Invalid or oversized PCM upload");
    }
  }

  log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);

  const modelTransport = await resolveCustomModelTransport(provider, model);

  // noAuth providers
  if (!CREDENTIALED_PROVIDERS.has(provider)) {
    const result = await handleSttCore({ provider, model, formData, sttConfig: AI_PROVIDERS[provider]?.sttConfig, transport: modelTransport });
    if (result.success) return result.response;
    return errorResponse(result.status || HTTP_STATUS.BAD_GATEWAY, result.error || "STT failed");
  }

  // Credentialed — fallback loop
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  while (true) {
    let credentials = await getProviderCredentials(provider, excludeConnectionIds, model);

    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const msg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        return unavailableResponse(status, `[${provider}/${model}] ${msg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    let result;
    try {
      const isCodex = provider === "codex";
      if (isCodex) credentials = await checkAndRefreshToken(provider, credentials);
      const proxyOptions = isCodex
        ? await resolveConnectionProxyConfig(credentials._connection?.providerSpecificData || credentials.providerSpecificData)
        : undefined;
      const args = { provider, model, formData, credentials, sttConfig: AI_PROVIDERS[provider]?.sttConfig, transport: modelTransport, signal: request.signal, proxyOptions };
      result = await handleSttCore(args);
      if (isCodex && result.status === 401 && credentials.refreshToken && !request.signal.aborted) {
        const previous = credentials.accessToken;
        credentials = await checkAndRefreshToken(provider, credentials, { force: true });
        if (credentials.accessToken !== previous) result = await handleSttCore({ ...args, credentials });
      }
      if (result.success) {
        if (isCodex) await clearAccountError(credentials.connectionId, credentials, model);
        return result.response;
      }
    } catch {
      return errorResponse(HTTP_STATUS.BAD_GATEWAY, "STT credential or transport failure");
    }

    if (request.signal.aborted) return errorResponse(504, "Transcription cancelled");
    // Bad audio / unsupported parameters are client errors, not broken accounts.
    if (provider === "codex" && [400, 413, 504].includes(result.status)) {
      return result.response || errorResponse(result.status, result.error);
    }

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);
    if (shouldFallback) {
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }
    return result.response || errorResponse(result.status, result.error);
  }
}
