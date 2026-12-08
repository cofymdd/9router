import { extractApiKey, getProviderCredentials, isValidApiKey } from "../services/auth.js";
import { enforceKeyAccessResolved, getKeyAccessContext } from "../services/keyAccess.js";
import {
  audioCppAttemptSignal, audioCppEndpoint, audioCppSttInputRate, normalizeAudioCppPcmStream,
} from "open-sse/handlers/audioCpp.js";
import { errorResponse } from "open-sse/utils/error.js";

const PROVIDER = "audio-cpp";
const MIN_RATE = 1000;
const MAX_RATE = 384000;
const SSE_TYPE = "text/event-stream";

// Next patches globalThis.fetch for caching; a live request body must keep
// flowing after the upstream response starts, so use the package's undici copy.
let liveFetch = globalThis.fetch;
try {
  const undici = await import("undici");
  if (undici?.fetch) liveFetch = undici.fetch;
} catch {
  // Bare test harness without undici: the global fetch is still usable.
}

function pcmRate(value) {
  const rate = Number(value);
  return Number.isInteger(rate) && rate >= MIN_RATE && rate <= MAX_RATE ? rate : null;
}

// Live ingestion: the multipart reader has already validated the public
// live=true + stream=true pair and supplies the file part as a pull stream.
// The stream is bounded and frame-checked here, then converted once to the
// connection's mono PCM input rate. Fetch consumes it directly, so no stage
// buffers the upload.
export async function handleAudioCppLive(request, options) {
  const key = extractApiKey(request);
  if (!key || !(await isValidApiKey(key))) return errorResponse(401, "Valid 9Router API key required");

  const { stream, modelId } = options;
  if (!stream || typeof stream.getReader !== "function") return errorResponse(400, "Missing live audio part");
  if (typeof modelId !== "string" || !/^audio-cpp\/[\w.-]+$/.test(modelId)) return errorResponse(400, "Use an audio-cpp/<model> ID");
  const model = modelId.slice(PROVIDER.length + 1);

  const sampleRate = pcmRate(options.sampleRate);
  if (!sampleRate) return errorResponse(400, "Live STT requires sample_rate in Hz");
  const channels = options.channels == null || options.channels === "" ? 1 : Number(options.channels);
  if (![1, 2].includes(channels)) return errorResponse(400, "Live STT channels must be 1 or 2");
  const sampleFormat = options.sampleFormat == null || options.sampleFormat === ""
    ? "s16le"
    : String(options.sampleFormat).trim().toLowerCase();
  if (sampleFormat !== "s16le") return errorResponse(400, "Live STT requires 16-bit signed little-endian PCM");

  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), modelId, PROVIDER, model);
  if (denied) return denied;
  const credentials = await getProviderCredentials(PROVIDER, new Set(), model);
  if (!credentials || credentials.allRateLimited) return errorResponse(503, "No available audio-cpp connection");

  let targetRate;
  try {
    targetRate = audioCppSttInputRate(credentials.providerSpecificData);
  } catch (error) {
    return errorResponse(error.status || 400, error.message || "Invalid audio.cpp transcription rate");
  }

  const attempt = audioCppAttemptSignal(request.signal);
  const frameBytes = channels * 2;
  let inputBytes = 0;
  let pcmBody;

  try {
    const framed = stream.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        inputBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        if (inputBytes % frameBytes !== 0) {
          throw Object.assign(new Error("Incomplete PCM frame"), { status: 400 });
        }
      },
    }));

    const pcm = normalizeAudioCppPcmStream(framed, { sampleRate, channels, targetRate, signal: attempt.signal });
    if (!pcm || typeof pcm.getReader !== "function") throw Object.assign(new Error("PCM conversion failed"), { status: 502 });
    // Pull exactly when fetch wants a chunk. A pipeThrough stage here lets the
    // fetch body writer fall behind the upstream SSE response and stop
    // forwarding later upload bytes; a direct reader keeps the request body and
    // response independent for the whole live session.
    const pcmReader = pcm.getReader();
    pcmBody = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await pcmReader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        await pcmReader.cancel(reason).catch(() => {});
      },
    });

    const data = credentials.providerSpecificData;
    const liveBase = data?.liveSttBaseUrl || data?.baseUrl;
    const scoped = { providerSpecificData: { baseUrl: liveBase } };
    const url = new URL(audioCppEndpoint(scoped, "transcriptions/live"));
    url.search = new URLSearchParams({
      model,
      sample_rate: String(targetRate),
      channels: "1",
      sample_format: "s16le",
    });
    for (const name of ["language", "prompt"]) {
      if (typeof options[name] === "string" && options[name]) url.searchParams.set(name, options[name]);
    }
    const headers = { "content-type": "application/octet-stream", accept: SSE_TYPE };
    if (credentials.apiKey) headers.Authorization = `Bearer ${credentials.apiKey}`;

    // A live request body cannot be replayed against a second account.
    const response = await liveFetch(url, { method: "POST", headers, body: pcmBody, duplex: "half", signal: attempt.signal, redirect: "error" });
    const contentType = response.headers.get("content-type");
    if (!response.ok || !response.body || !contentType?.startsWith(SSE_TYPE)) {
      await response.body?.cancel();
      await pcmBody.cancel().catch(() => {});
      return errorResponse(response.status === 503 ? 503 : 502, "audio.cpp did not return the expected response");
    }
    return new Response(response.body, {
      headers: { "content-type": contentType, "cache-control": "no-store, no-transform", "x-accel-buffering": "no", "access-control-allow-origin": "*" },
    });
  } catch (error) {
    const status = error?.status ?? error?.cause?.status;
    if (status === 413) return errorResponse(413, "Live STT PCM upload is too large");
    if (attempt.timedOut()) return errorResponse(504, "audio.cpp request timed out");
    if (request.signal.aborted) return errorResponse(499, "Live STT request cancelled");
    if (status) return errorResponse(status, error.message || "Invalid live STT PCM stream");
    return errorResponse(502, "audio.cpp request failed");
  }
}
