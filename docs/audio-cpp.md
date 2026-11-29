# audio.cpp through 9Router

This local patch is based on `v0.5.123` (`5ae63d22847e07042e235b40e1d926b65e509013`). It adds no service, provider ID, dependency, or database migration. Audio normalization is opt-in on each existing connection. The official Dockerfile already installs FFmpeg with `libmp3lame`.

## Client contract

Use the same 9Router `/v1` base URL and its existing API key in each client.

| Client | Request | Result |
| --- | --- | --- |
| Paseo Voice Mode | `POST /v1/audio/speech`, `response_format: "pcm"` | Mono 24 kHz signed PCM16 little-endian; no WAV header |
| Read Aloud | `POST /v1/audio/speech`, `response_format: "mp3"` or omit the format | Real MP3, `audio/mpeg` |
| WAV client | `POST /v1/audio/speech`, `response_format: "wav"` | Native WAV bytes and their original rate/channels |
| Mastra → LiveKit | `POST /v1/audio/speech`, `response_format: "pcm"`, `stream_format: "audio"` | The same 24 kHz mono PCM16, before synthesis finishes |
| Dictation / STT | `POST /v1/audio/transcriptions`, multipart `model` and `file` | WAV passes through; other supported containers are decoded to WAV; transcript comes back as before |

Example streaming body:

```json
{"model":"selfhosted-tts/voxcpm2/dasha","input":"Test phrase","response_format":"pcm","stream_format":"audio"}
```

The current Mastra client needs the router key and model ID in place of the bare `voxcpm2` ID and LiveKit must frame at 24 kHz, not 48 kHz. No client-side transcoder is needed. Paseo Voice Mode and Read Aloud still buffer their own replies; changing the gateway does not change that. Speech SSE, streamed MP3/WAV, and live STT are not implemented. An unsupported `stream_format` returns an error rather than a buffered success. Fallback can happen before the first audio, not after playback starts.

## Enable per connection

Use the authenticated 9Router admin API. Do not edit SQLite or send the client API key as the upstream credential. On `PUT /api/providers/<id>`, retain the connection's existing `name` and `baseUrl`; set only the new `providerSpecificData.audioCpp` object. Read the exact connection back and verify that the object persisted.

- **TTS (`selfhosted-tts`)**: set `audioCpp` to `{"pcm":{"voxcpm2":{"sampleRate":48000,"channels":1}}}`. The `pcm` map describes the *upstream* raw S16LE format by upstream model ID; add an entry only for a streaming model with a verified native rate and channel count. For format conversion without streaming, set `audioCpp` to `{}`. Retain the existing model/voice ID, e.g. `selfhosted-tts/voxcpm2/dasha`. The upstream target is the audio.cpp server root. audio.cpp must run that model in streaming mode; for VoxCPM2, disable `retry_badcase` and use a build that accepts native PCM streaming.
- **STT (`selfhosted-stt`)**: set `audioCpp` to `{"normalizeUploads":true}` if clients upload non-WAV files. Retain the full upstream `/v1/audio/transcriptions` URL and the existing model ID, e.g. `selfhosted-stt/gigaam-e2e-rnnt`. Conversion reuses 9Router's bounded speech decoder: 25 MiB per upload, 120 s for converted input, WAV/MP3/MOV family/WebM/Ogg/FLAC/AAC demuxers. It emits mono 24 kHz PCM16 WAV for converted inputs; existing WAV files keep their original rate/channels. This is not a promise to normalize every model's STT requirements.

### Drama 3 with a server-side voice preset

For audio.cpp model `drama3` with a configured `default_voice_preset`, publish `selfhosted-tts/drama3` (no `/voice` suffix). On the TTS connection set:

```json
{"useDefaultVoice":["drama3"],"pcm":{"drama3":{"sampleRate":44100,"channels":1}}}
```

`useDefaultVoice` is an opt-in list of upstream model IDs. It omits `voice` only for a bare model ID on that list, so audio.cpp can use its own default reference. An explicit `/voice` suffix still wins. Paseo may send OpenAI's `voice` field in the request body; the self-hosted adapter selects the voice from the model ID, not that field. Do not send server-local reference paths to clients.

Drama 3 returns mono 44.1 kHz S16LE in WAV or raw streaming PCM. For a regular TTS request FFmpeg reads the input rate from the WAV header; the `pcm` map is needed only for raw streaming input because it has no header. The response remains native WAV, real MP3, or mono 24 kHz S16LE PCM, as requested. To verify Drama 3 instead of VoxCPM2, run the live smoke test with `AUDIO_CPP_TEST_MODEL=drama3`.

Disable just the patch behavior by setting the relevant connection's `audioCpp` to `null`. An unpatched router ignores the extra metadata.

## Build, verify, update

From a clean checkout of the patch commit, build a versioned candidate image:

```sh
docker build --build-arg APP_VERSION=0.5.123-audio-cpp.1 -t 9router-audio:0.5.123-audio-cpp.1 .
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

The smoke test starts the production standalone server on a temporary loopback port with its own storage and disposable key. A fixture releases EOF **only after** the client has read the first PCM; it also verifies cancellation, format bytes, API-key enforcement and STT multipart conversion. For an additional live check use `AUDIO_CPP_TEST_URL` pointing to the server root; this generates a synthetic Russian phrase with `voxcpm2/dasha` and transcribes it with `gigaam-e2e-rnnt`.

For the next release, keep the working branch/image intact:

1. `git fetch origin tag <new-tag>`, create a candidate branch from that exact tag, and cherry-pick the local patch commit. Resolve conflicts on the candidate branch, not the running checkout; review upstream speech changes before reapplying hooks.
2. Run the tests above, then build a new versioned image from the candidate. Start it separately with disposable data; validate the real audio.cpp route and all client formats before migration. Do not publish a mutable replacement tag or allow automatic pulls from `decolua/9router:latest` to replace the patched image.
3. On approved cutover, back up the active data and Compose config, pin the exact validated image, and test both speech routes and ordinary chat. Keep the previous image/config/data backup for rollback; an upstream database migration may require restoring its matching data backup too. Move Paseo off the old loopback converter only after its playback and Read Aloud pass.

An upstream update can still conflict or change behavior. Pinning prevents silent replacement; the candidate branch and smoke test catch incompatibility before deployment.
