# cofymdd/9router fork

Upstream: [decolua/9router](https://github.com/decolua/9router). Current base: `v0.5.128` (`1f3117cd4102fa576654301a7d7f7b207361492b`). `origin` is this fork; `upstream` is the original repository. Build from this source checkout, not from a deployment directory or the upstream `latest` image.

[Compare the fork to its upstream base](https://github.com/cofymdd/9router/compare/1f3117cd4102fa576654301a7d7f7b207361492b...master)

```sh
git log --oneline v0.5.128..HEAD
git diff --stat v0.5.128..HEAD
git diff v0.5.128..HEAD
```

## Fork changes

| Area | Behavior | Guide |
| --- | --- | --- |
| `audio-cpp` | One built-in connection for TTS and STT. Voice in the request, a named preset from the model ID, or the server default. Batch and live STT share one multipart route; Smart Turn has a separate route. PCM defaults to 24 kHz mono; PCM and buffered WAV accept `sample_rate`. Native WAV and MP3 remain available. | [API, configuration, and migration](docs/audio-cpp.md) |

### Audio request flow

- [Provider registry](open-sse/providers/registry/audio-cpp.js) declares both capabilities. [TTS dispatch](src/sse/handlers/tts.js) validates request types and passes the cancellation signal to the registered adapter; [STT dispatch](open-sse/handlers/sttCore.js) shares batch multipart construction with OpenAI-compatible providers. The [live handler](src/sse/handlers/audioCppLive.js) and [Turn route](src/app/api/v1/audio/turn/route.js) keep their transports separate and reuse the connection and audio normalizer. There is no separate proxy or database migration.
- [TTS adapter](open-sse/handlers/ttsProviders/audioCppTts.js): ordinary requests fetch WAV; native WAV is returned unchanged unless a rate is requested. FFmpeg decodes, resamples, or encodes MP3 as needed. For a resampled WAV, the adapter writes the RIFF header after it knows the PCM length. Streaming requests fetch raw PCM, use the configured upstream rate and channels, and bypass FFmpeg when they match the requested output. The response starts only after the first non-empty chunk; timeout or client disconnect cancels the work.
- [TTS limits](open-sse/config/audioCppTts.js): 120 seconds per TTS or STT attempt, plus TTS caps of 16 MiB for buffered audio and 16 KiB for collected upstream error bodies. Raw PCM streams are not collected into a full response buffer. The FFmpeg input is restricted to pipes.
- [STT adapter](open-sse/handlers/audioCpp.js): matching PCM16 mono WAV passes through within the size and duration limits. Other supported files use bounded FFmpeg conversion to the configured mono input rate. GigaAM, not 9Router, recognizes speech.

Keep audio.cpp-specific rules out of the generic `selfhosted-*` providers. This fork does not contain live Compose data, credentials, voice references, database backups, or build output.

## Build and test

```sh
docker build --build-arg APP_VERSION=0.5.128-fork-2.0 \
  --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
  -t 9router:0.5.128-fork-2.0 .
```

Use a **new versioned tag** for a candidate if the existing one serves production. The deployment Compose file and persistent `data/` directory belong outside the source checkout. Keep the working image and a consistent data backup before switching versions.

With Node, npm and FFmpeg (including `libmp3lame`) on `PATH`:

```sh
npm install --no-package-lock
npm --prefix tests install --no-package-lock
node --test tests/audio-cpp-tts.test.mjs
npm --prefix tests test -- unit/audio-cpp-stt.test.js unit/stt-multipart-undici.test.js unit/ollama-local-tts.test.js
npm run build
node tests/audio-cpp-router-smoke.mjs
node tests/audio-cpp-multipart-smoke.mjs
node tests/audio-cpp-legacy-smoke.mjs
AUDIO_CPP_TEST_MODEL=drama3 node tests/audio-cpp-router-smoke.mjs
```

The loopback fixtures check format bytes, authentication, both model catalogs, 24/48 kHz PCM before upstream EOF, and cancellation. The TTS tests also cover invalid formats, deadlines and oversized buffered output. See [live smoke test and cutover prerequisites](docs/audio-cpp.md#build-verify-update) before deploying; passing these checks does not prove that Paseo has switched or played audio.

## Upgrade without overwriting the fork

1. Fetch a specific upstream release: `git fetch upstream tag <new-tag>`.
2. In a clean checkout create a candidate branch from the fork: `git switch -c upgrade/<new-tag> master`. Merge the tag with `git merge <new-tag>`. Resolve conflicts on this branch and avoid keeping a local patch that upstream already implements.
3. Review `git diff <new-tag>..HEAD`, including the registry entry and the dispatch hooks above. Update the base and compare link, then run the focused tests and both smoke profiles. Build a new Docker image and verify the speech paths on a candidate with isolated state before switching production. These checks detect contract changes; they do not guarantee conflict-free merges.
4. After verification, fast-forward `master` from the tested candidate and `git push origin master`. Do not use GitHub **Sync fork** as a substitute for this check, force-push, or push to `upstream`.
