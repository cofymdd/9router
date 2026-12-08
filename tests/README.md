# 9Router Tests

Unit tests for the `/v1/embeddings` endpoint implementation, plus audio.cpp integration smokes.

## Audio.cpp integration smokes

No extra dependencies. The smoke scripts boot an isolated router (temporary `DATA_DIR`, fresh
admin password and API key), point one `audio-cpp` connection at a synthetic loopback
upstream, and never touch production.

| File | What it tests |
|------|--------------|
| `audio-cpp-router-smoke.mjs` | Buffered TTS/STT formats, streamed PCM and raw-PCM dictation |
| `audio-cpp-multipart-smoke.mjs` | Batch file/PCM, batch SSE, live multipart on `/v1/audio/transcriptions`, 44.1 kHz stereo → 16 kHz mono, Smart Turn multipart, TTS voice precedence |
| `audio-cpp-legacy-smoke.mjs` | Retained raw-PCM batch body and legacy Smart Turn JSON |
| `audio-cpp-upstream-fixture.mjs` | Synthetic audio.cpp upstream shared by the multipart and legacy smokes (records the exact wire shape) |

```bash
# after npm run build
node tests/audio-cpp-router-smoke.mjs
node tests/audio-cpp-multipart-smoke.mjs
node tests/audio-cpp-legacy-smoke.mjs

# against source without a build (compiles routes on demand in an isolated dist dir)
ROUTER_TEST_DEV=1 node tests/audio-cpp-multipart-smoke.mjs
```

Set `NEXT_DIST_DIR=<dir>` to run any smoke against an isolated standalone build instead of `.next`.

## Setup

Install test dependencies from the `tests/` directory:

```bash
cd tests/ && npm install
```

## Running Tests

From the `tests/` directory:

```bash
npm test
```

Or run vitest directly with npx:

```bash
npx vitest run --reporter=verbose --config ./vitest.config.js
```

## Test Files

| File | What it tests |
|------|--------------|
| `unit/embeddingsCore.test.js` | `open-sse/handlers/embeddingsCore.js` — core logic: body builder, URL router, headers, handler flow |
| `unit/embeddings.cloud.test.js` | `cloud/src/handlers/embeddings.js` — cloud worker handler: auth, validation, rate limits, CORS |

## Coverage Summary (59 tests)

### `embeddingsCore.test.js` (36 tests)
- `buildEmbeddingsBody`: single string, array, encoding_format, default float
- `buildEmbeddingsUrl`: openai, openrouter, openai-compatible-*, unsupported providers
- `buildEmbeddingsHeaders`: per-provider header sets, fallback to accessToken
- `handleEmbeddingsCore` input validation: missing, wrong type, null, empty
- `handleEmbeddingsCore` success: response format, CORS, Content-Type, callbacks
- `handleEmbeddingsCore` errors: 400/429/500, network error, invalid JSON
- `handleEmbeddingsCore` token refresh: 401 retry, graceful fallback

### `embeddings.cloud.test.js` (23 tests)
- CORS OPTIONS: 200 response, empty body, correct headers
- Authentication: missing key, bad format, old-format key, wrong key value, valid key
- Body validation: invalid JSON, missing model, missing input, bad model
- Happy path: single string, array, correct delegation, CORS header, machineId override
- Rate limiting: all accounts rate-limited → 503 + Retry-After, no credentials → 400
- Error propagation: non-fallback errors passed through, 429 exhausts accounts
- machineId override: validates key, rejects wrong key
