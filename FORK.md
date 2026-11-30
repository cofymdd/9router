# cofymdd/9router fork

Upstream: [decolua/9router](https://github.com/decolua/9router). Current base: `v0.5.123` (`5ae63d22847e07042e235b40e1d926b65e509013`). `origin` is this fork; `upstream` is the original repository. Build from this source checkout, not from a deployment directory or the upstream `latest` image.

[Compare the fork to its upstream base](https://github.com/cofymdd/9router/compare/5ae63d22847e07042e235b40e1d926b65e509013...master)

```sh
git log --oneline v0.5.123..HEAD
git diff --stat v0.5.123..HEAD
git diff v0.5.123..HEAD
```

## Fork changes

| Area | Behavior | Guide |
| --- | --- | --- |
| Self-hosted TTS | Audio.cpp can return native WAV, encode MP3, and normalize PCM to 24 kHz mono. Explicit PCM streaming preserves progressive output and cancellation. Drama 3 can use the server-side default voice without breaking explicit named voices. | [audio.cpp configuration and tests](docs/audio-cpp.md) |
| Self-hosted STT | Opt-in conversion of supported non-WAV uploads to WAV; existing WAV uploads and the transcript response contract are retained. | [audio.cpp configuration and tests](docs/audio-cpp.md#enable-per-connection) |
| Paseo | Read Aloud uses the existing OpenAI TTS settings, and dictation uses GigaAM. Neither needs an external converter. | [Paseo setup](docs/audio-cpp.md#paseo-direct-tts-setup) |

The fork history records the audio.cpp TTS transport and conversion, STT upload conversion, and Drama 3 server-side voice separately. Commit bodies record behavior, implementation and verification. This fork does not contain live Compose data, keys, passwords, voice references, database backups, or build output.

## Build and test

```sh
docker build --build-arg APP_VERSION=0.5.123-fork -t 9router:0.5.123-fork .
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
```

## Upgrade without overwriting the fork

1. Fetch a specific upstream release: `git fetch upstream tag <new-tag>`.
2. In a clean checkout create a candidate branch from the fork: `git switch -c upgrade/<new-tag> master`. Merge the tag with `git merge <new-tag>`. Resolve conflicts on this branch and avoid keeping a local patch that upstream already implements.
3. Review `git diff <new-tag>..HEAD`, update the base and compare link above, and run the focused tests. Build a new Docker image and verify the speech paths on a candidate with isolated state before switching production.
4. After verification, fast-forward `master` from the tested candidate and `git push origin master`. Do not use GitHub **Sync fork** as a substitute for this check, force-push, or push to `upstream`.
