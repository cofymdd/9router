# audio.cpp through 9Router

`audio-cpp` is a built-in TTS and STT provider in this fork. It uses one connection and the existing OpenAI-compatible endpoints; it adds no service, dependency, or database migration. The Dockerfile already installs FFmpeg with `libmp3lame`.

## Client contract

Use the same 9Router `/v1` base URL and its existing API key in each client.

| Client | Request | Result |
| --- | --- | --- |
| Paseo Voice Mode | `POST /v1/audio/speech`, `response_format: "pcm"` | Mono 24 kHz signed PCM16 little-endian; no WAV header |
| Read Aloud | `POST /v1/audio/speech`, `response_format: "mp3"` or omit the format | Real MP3, `audio/mpeg` |
| WAV client | `POST /v1/audio/speech`, `response_format: "wav"` | Native WAV bytes and their original rate/channels |
| Mastra → LiveKit | `POST /v1/audio/speech`, `response_format: "pcm"`, `stream_format: "audio"`, `sample_rate: 48000` | Mono 48 kHz PCM16, before synthesis finishes |
| Dictation / STT | `POST /v1/audio/transcriptions`, multipart `model` and `file` | WAV passes through; other supported containers are decoded to WAV; transcript comes back as before |

Example streaming body:

```json
{"model":"audio-cpp/drama3","input":"Test phrase","response_format":"pcm","stream_format":"audio","sample_rate":48000}
```

`sample_rate` is an optional JSON number in Hz, specific to this provider: `8000`, `16000`, `22050`, `24000`, `32000`, `44100`, or `48000`. It applies to buffered or streamed `pcm` and buffered `wav`, not MP3. The output is mono signed PCM16 little-endian, raw for `pcm` and inside a complete RIFF/WAV for `wav`. Without the field, PCM remains 24 kHz mono and WAV passes through unchanged. For streaming PCM, matching native audio skips FFmpeg.

Clients must consume PCM progressively and frame it at the requested rate (24 kHz by default). Speech SSE, streamed MP3/WAV, and live STT are not implemented. Invalid rates and unsupported format combinations return HTTP 400. Fallback can happen before the first audio, not after playback starts.

Each audio.cpp TTS or STT attempt has a 120-second deadline, including body reads and transcoding. Buffered TTS audio is capped at 16 MiB and TTS upstream error bodies are read at most up to 16 KiB plus one chunk for overflow detection. PCM streaming is not buffered to apply the size cap; it still observes the deadline and client cancellation. Before the response starts, a deadline or oversized audio response surfaces as HTTP 504 or 502 respectively; after PCM has started, a deadline terminates the stream.

## Connect and register models

Use the authenticated admin API, not SQLite. `POST /api/providers`:

```json
{"provider":"audio-cpp","name":"audio.cpp","providerSpecificData":{"baseUrl":"http://audio-host:8080","pcm":{"drama3":{"sampleRate":44100,"channels":1}}}}
```

The base URL may end in `/v1`; the provider appends the modality path. Supply an upstream `apiKey` only if audio.cpp requires it; never reuse the client's router key. `pcm` is needed only for raw streaming. Set each streaming model's **measured native** sample rate and channel count. A buffered request uses the upstream WAV header instead. STT reuses the bounded decoder (25 MiB upload, 120 s for converted input); valid WAV uploads with a `.wav` filename pass unchanged.

Register only the models served by this connection via `POST /api/models/custom`, for example `{"providerAlias":"audio-cpp","id":"drama3","type":"tts"}` and `{"providerAlias":"audio-cpp","id":"gigaam-e2e-rnnt","type":"stt"}`. Verify them in `/v1/models/tts` and `/v1/models/stt`. Model discovery from audio.cpp is not automatic. The built-in dashboard recognizes the provider, but its connection form does not configure the audio.cpp URL; use the admin API.

An unsuffixed ID delegates voice selection to audio.cpp's `default_voice_preset`. To select a named preset use `audio-cpp/drama3/llestock`. The adapter does not forward the OpenAI request body's `voice` field: existing clients may send a generic default that audio.cpp does not recognize. Keep reference files on audio.cpp.

## Migration and rollback

1. Keep the current image and back up router data. Start the new image with isolated state first; create the single `audio-cpp` connection and register only the models in the active profile.
2. Verify formats, streaming and cancellation, and dictation before cutover. At cutover update only model IDs in clients, for example `audio-cpp/drama3` and `audio-cpp/gigaam-e2e-rnnt`. Keep the router URL, key, and dictation language. Read Aloud uses Paseo's configured TTS provider even with Voice Mode off.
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
npm --prefix tests test -- unit/audio-cpp-stt.test.js unit/stt-multipart-undici.test.js unit/ollama-local-tts.test.js
npm run build
node tests/audio-cpp-router-smoke.mjs
```

The smoke test creates one connection in a temporary standalone build and checks catalog discovery, authentication, both speech routes, and response bytes. The local fixture releases EOF only after the client reads PCM and checks upstream disconnect on cancellation. Set `AUDIO_CPP_TEST_MODEL=drama3` for the server-default-voice case. With `AUDIO_CPP_TEST_URL` it runs against an authorized audio.cpp instance with the matching TTS model and GigaAM profile active.

For upstream upgrades and Docker rollback, follow the [fork maintenance guide](../FORK.md#upgrade-without-overwriting-the-fork).
