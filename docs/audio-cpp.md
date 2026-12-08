# audio.cpp through 9Router

`audio-cpp` is a built-in TTS and STT provider in this fork. It uses one connection and the existing OpenAI-compatible endpoints; it adds no service, dependency, or database migration. The Dockerfile already installs FFmpeg with `libmp3lame`.

## Client contract

Use the same 9Router `/v1` base URL and its existing API key in each client. `/api/v1` reaches the same handlers.

| Client | Request | Result |
| --- | --- | --- |
| Paseo Voice Mode | `POST /v1/audio/speech`, `response_format: "pcm"` | Mono 24 kHz signed PCM16 little-endian; no WAV header |
| Read Aloud | `POST /v1/audio/speech`, `response_format: "mp3"` or omit the format | Real MP3, `audio/mpeg` |
| WAV client | `POST /v1/audio/speech`, `response_format: "wav"` | Native WAV bytes and their original rate/channels |
| Mastra → LiveKit | `POST /v1/audio/speech`, `response_format: "pcm"`, `stream_format: "audio"`, `sample_rate: 48000` | Mono 48 kHz PCM16, before synthesis finishes |
| Dictation | `POST /v1/audio/transcriptions`, multipart `model` and `file` | Audio normalized to the connection's `sttInputRate` (16 kHz by default), mono PCM16 WAV; JSON transcript |
| Live dictation | `POST /v1/audio/transcriptions`, multipart `model`, `live=true`, `stream=true`, `sample_rate`, `channels`, then the PCM `file` part | SSE while the upload is still open |
| Smart Turn | `POST /v1/audio/turn`, multipart `model` and `file` | `{ "complete": boolean }` |

### Speech

The body is the existing OpenAI-shaped JSON. `voice` in the body takes precedence over the `audio-cpp/<model>/<preset>` suffix; a suffix without a body voice selects that preset, and neither delegates to audio.cpp's configured default. `sample_rate` is an optional JSON number in Hz: `8000`, `16000`, `22050`, `24000`, `32000`, `44100`, or `48000`. It applies to buffered or streamed `pcm` and buffered `wav`, not MP3. The output is mono signed PCM16 little-endian, raw for `pcm` and inside a complete RIFF/WAV for `wav`; without the field, PCM remains 24 kHz mono and WAV passes through unchanged. For streaming PCM, matching native audio skips FFmpeg.

Example streaming body:

```json
{"model":"audio-cpp/drama3","input":"Test phrase","response_format":"pcm","stream_format":"audio","sample_rate":48000}
```

Clients must consume PCM progressively and frame it at the requested rate (24 kHz by default). Speech SSE and streamed MP3/WAV are not implemented. Invalid rates and unsupported format combinations return HTTP 400. Fallback can happen before the first audio, not after playback starts.

### Batch transcription

`POST /v1/audio/transcriptions` takes multipart `model` and `file`; fields and the file may arrive in any order. Supported containers are decoded with FFmpeg and normalized to the connection's `sttInputRate` (default `16000`, one of the rates above), mono PCM16 WAV. A WAV already at that layout passes unchanged. Limits are 25 MiB upload and 120 seconds of decoded audio. Send raw PCM as little-endian `audio/pcm`; `audio/L16` is big-endian and is not accepted.

`stream=true` is forwarded to audio.cpp and its SSE is passed through unchanged (`transcript.text.delta`, `transcript.text.done`). A successful non-SSE upstream response is rejected with HTTP 502. A completed stream is not cut by the buffered-attempt deadline.

Retained compatibility: clients that already have PCM may send one utterance as the binary body with `Content-Type: audio/pcm` and query parameters `model`, `sample_rate` (required), `channels` (1 or 2, default 1), and optional `language`. The router wraps the bytes in WAV and applies the same `sttInputRate` normalization, then returns JSON. This is a fork extension, not OpenAI API syntax.

### Live dictation

Live ingestion uses the same URL and requires **both** `live=true` and `stream=true` as multipart fields, before the final `file` part:

```text
model=audio-cpp/gigaam-e2e-rnnt
live=true
stream=true
sample_rate=44100
channels=2
file=<raw PCM16LE, Content-Type: audio/pcm>
```

The router validates authentication, model access, rate and channels before contacting upstream, converts the file part once to the connection's `sttInputRate` (default 16000) mono s16le — matching PCM bypasses FFmpeg — and calls the connection's `/v1/audio/transcriptions/live` with the bare model, `sample_rate=<target>`, `channels=1`, `sample_format=s16le`. Optional `language` and `prompt` are forwarded. The `live` and `stream` fields must precede the final file part; `live=true` without `stream=true` is rejected. A part after the live file terminates the stream rather than returning a successful final transcript.

SSE starts before the upload ends; close the upload at the utterance boundary to receive the authoritative `transcript.text.done`. Client cancellation aborts the upstream request. One live attempt is capped at 120 seconds. Only `audio-cpp` models are accepted.

### Smart Turn

`POST /v1/audio/turn` takes multipart `model` and `file`; raw PCM also declares `sample_rate` and `channels`. The entire upload is limited to 400,000 bytes. The router normalizes to 16 kHz mono PCM16 WAV, calls the provider's fixed `/v1/tasks/run` with `{ "model": "<model>", "request": { "audio_base64": "<WAV>" } }`, and returns one stable shape: `{"complete": true}` or `{"complete": false}`. The legacy JSON body `{"model":"audio-cpp/smart-turn","audio_base64":"<base64 WAV>"}` is retained and normalized the same way; its response is also `{ "complete": boolean }`, not the raw upstream envelope.

Live transcription uses `liveSttBaseUrl` or `baseUrl`. Smart Turn uses `smartTurnBaseUrl`, then `liveSttBaseUrl`, then `baseUrl`. Neither changes batch STT or TTS routing. The CPU endpoints belong in router configuration, not in the worker.

Each buffered audio.cpp attempt has a 120-second deadline, including body reads and transcoding. Buffered TTS audio is capped at 16 MiB and TTS upstream error bodies are read at most up to 16 KiB plus one chunk for overflow detection. PCM streaming is not buffered to apply the size cap; it still observes the deadline and client cancellation. Before the response starts, a deadline or oversized audio response surfaces as HTTP 504 or 502 respectively; after PCM has started, a deadline terminates the stream.

## Connect and register models

Use the authenticated admin API, not SQLite. `POST /api/providers`:

```json
{"provider":"audio-cpp","name":"audio.cpp","providerSpecificData":{"baseUrl":"http://audio-host:8080","liveSttBaseUrl":"http://audio-cpu:8081","smartTurnBaseUrl":"http://turn-cpu:8082","sttInputRate":16000,"pcm":{"drama3":{"sampleRate":44100,"channels":1}}}}
```

The base URL may end in `/v1`; the provider appends the modality path. Supply an upstream `apiKey` only if audio.cpp requires it; never reuse the client's router key. `pcm` is needed only for raw TTS streaming; set each streaming model's **measured native** sample rate and channel count. `sttInputRate` is optional and must be one of the supported rates; omit it for 16 kHz. `liveSttBaseUrl` and `smartTurnBaseUrl` accept the same URL shape as `baseUrl`.

Register only the models served by this connection via `POST /api/models/custom`, for example `{"providerAlias":"audio-cpp","id":"drama3","type":"tts"}`, `{"providerAlias":"audio-cpp","id":"gigaam-e2e-rnnt","type":"stt"}`, and `{"providerAlias":"audio-cpp","id":"smart-turn","type":"stt"}`. Verify them in `/v1/models/tts` and `/v1/models/stt`. Model discovery from audio.cpp is not automatic. The built-in dashboard recognizes the provider, but its connection form does not configure the audio.cpp URL; use the admin API.

## Migration and rollback

1. Keep the current image and back up router data. Start the new image with isolated state first; create the single `audio-cpp` connection and register only the models in the active profile.
2. Verify formats, streaming and cancellation, live dictation, Smart Turn, and batch dictation before cutover. At cutover update only model IDs in clients, for example `audio-cpp/drama3` and `audio-cpp/gigaam-e2e-rnnt`. Keep the router URL, key, and dictation language. Read Aloud uses Paseo's configured TTS provider even with Voice Mode off.
3. Keep the previous image and client model IDs as a rollback pair. Old `selfhosted-*` records are not auto-migrated. This build no longer applies audio.cpp-specific conversion/default handling to them, so an unchanged client is not a valid rollback on the new image.

## Build, verify, update

From a clean checkout of the patch commit, build a versioned candidate image:

```sh
docker build --build-arg APP_VERSION=0.5.128-fork-2.0 \
  --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
  -t 9router:0.5.128-fork-2.0 .
```

Run the tests from the checkout with Node, npm and FFmpeg (with the MP3 encoder) on `PATH`:

```sh
npm install --no-package-lock
npm --prefix tests install --no-package-lock
node --test tests/audio-cpp-tts.test.mjs
npm --prefix tests test -- unit/audio-cpp-stt.test.js unit/audio-cpp-normalize.test.js unit/audio-cpp-turn.test.js unit/multipart.test.js unit/stt-multipart-undici.test.js unit/ollama-local-tts.test.js
npm run build
node tests/audio-cpp-router-smoke.mjs
node tests/audio-cpp-multipart-smoke.mjs
node tests/audio-cpp-legacy-smoke.mjs
```

The smokes create one connection in a temporary standalone build and never touch production. `audio-cpp-router-smoke.mjs` covers catalog discovery, authentication, speech formats, streamed PCM and dictation; `audio-cpp-multipart-smoke.mjs` covers batch file/PCM, batch SSE, live multipart ingest (upstream receipt and first SSE before upload EOF, cancellation), 44.1 kHz stereo to 16 kHz mono, Smart Turn and voice precedence; `audio-cpp-legacy-smoke.mjs` covers the retained raw-PCM batch body and legacy Smart Turn JSON. Set `AUDIO_CPP_TEST_MODEL=drama3` for the server-default-voice case. With `AUDIO_CPP_TEST_URL` the router smoke runs against an authorized audio.cpp instance with the matching TTS model and GigaAM profile active. Set `ROUTER_TEST_DEV=1` to run a smoke against source without a build.

For upstream upgrades and Docker rollback, follow the [fork maintenance guide](../FORK.md#upgrade-without-overwriting-the-fork).
