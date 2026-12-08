// Integration smoke for the upcoming audio.cpp router API (docs/audio-multipart-handoff.md).
//
// Covers, against an isolated router and a synthetic loopback upstream:
//   - multipart batch uploads (container file and raw PCM) and batch stream=true SSE
//   - live=true + stream=true multipart ingest on the same /v1/audio/transcriptions,
//     metadata fields before the final file part, upstream receipt before request EOF,
//     first SSE bytes before upload EOF, and cancellation
//   - 44.1 kHz stereo input normalized to 16 kHz mono for live STT and Smart Turn
//   - POST /v1/audio/turn multipart -> upstream /v1/tasks/run WAV base64 -> { complete }
//   - TTS body voice precedence over the model suffix
//
// Run after a standalone build:      node tests/audio-cpp-multipart-smoke.mjs
// Run against source without build:  ROUTER_TEST_DEV=1 node tests/audio-cpp-multipart-smoke.mjs
//
// Mock-only: no production endpoint, no real credentials, no deploy.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  FIXTURE_KEY, LIVE_DELTA, LIVE_TEXT,
  parseWav, pcm16Wav, startAudioCppFixture, tonePcm,
} from "./audio-cpp-upstream-fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dev = process.env.ROUTER_TEST_DEV === "1";
const devDist = `.next/audio-multipart-${process.pid}`;
const state = await mkdtemp(join(tmpdir(), "9router-audio-multipart-"));
const password = randomBytes(24).toString("hex");

const fixture = await startAudioCppFixture();
const release = createServer();
release.listen(0, "127.0.0.1");
await once(release, "listening");
const port = release.address().port;
await new Promise((resolve) => release.close(resolve));
const base = `http://127.0.0.1:${port}`;

const child = dev
  ? spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port), DATA_DIR: join(state, "data"), INITIAL_PASSWORD: password, NEXT_TELEMETRY_DISABLED: "1", NEXT_DIST_DIR: devDist },
    stdio: ["ignore", "pipe", "pipe"],
  })
  : spawn(process.execPath, ["custom-server.js"], {
    cwd: join(root, process.env.NEXT_DIST_DIR ?? ".next", "standalone"),
    env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port), DATA_DIR: join(state, "data"), INITIAL_PASSWORD: password, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

let routerLog = "";
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (chunk) => { routerLog = (routerLog + chunk).slice(-12000); });
}
const exited = once(child, "exit");
const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

const multipart = (boundary) => ({
  field: (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  fileHead: (name, filename, type) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`,
  end: () => `\r\n--${boundary}--\r\n`,
});

const uploadStream = () => {
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const encoder = new TextEncoder();
  return {
    body,
    open: true,
    write(value) { controller.enqueue(typeof value === "string" ? encoder.encode(value) : value); },
    close() { this.open = false; controller.close(); },
    fail(error) { this.open = false; controller.error(error); },
  };
};

const auth = () => ({ Authorization: `Bearer ${key}` });

async function waitFor(fn, timeoutMs, message) {
  const started = performance.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (performance.now() - started > timeoutMs) throw new Error(message);
    await sleep(20);
  }
}

const ssePayloads = (text) => text
  .split(/\r?\n/)
  .filter((line) => line.startsWith("data:"))
  .map((line) => line.slice(5).trim())
  .filter((data) => data && data !== "[DONE]")
  .map((data) => JSON.parse(data));

let key;
try {
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt === 240) throw new Error("Isolated 9Router did not start");
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (health?.ok) { await health.arrayBuffer(); break; }
    await sleep(250);
  }

  const api = async (path, body, headers = {}, status = 200, method = "POST", timeout = 120_000) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    return response;
  };

  const login = await api("/api/auth/login", { password });
  const admin = { Cookie: login.headers.getSetCookie()[0].split(";")[0] };
  await (await api("/api/settings", { requireApiKey: true }, admin, 200, "PATCH")).arrayBuffer();
  ({ key } = await (await api("/api/keys", { name: "audio-multipart-smoke" }, admin, 201)).json());
  assert.ok(key);

  const connection = await (await api("/api/providers", {
    provider: "audio-cpp",
    name: "audio-multipart-smoke",
    apiKey: FIXTURE_KEY,
    providerSpecificData: {
      baseUrl: fixture.url,
      liveSttBaseUrl: fixture.url,
      smartTurnBaseUrl: fixture.url,
    },
  }, admin, 201)).json();
  const saved = await fetch(`${base}/api/providers/${connection.connection.id}`, { headers: admin })
    .then((response) => response.json());
  const savedData = (saved.connection ?? saved).providerSpecificData;
  assert.equal(savedData.baseUrl, fixture.url);
  assert.equal(savedData.liveSttBaseUrl, fixture.url);
  assert.equal(savedData.smartTurnBaseUrl, fixture.url);

  for (const [id, kind] of [["drama3", "tts"], ["gigaam-e2e-rnnt", "stt"], ["smart-turn", "stt"]]) {
    await (await api("/api/models/custom", { providerAlias: "audio-cpp", id, type: kind }, admin)).arrayBuffer();
  }

  // Warm every public route (dev mode compiles on first request) and prove auth
  // runs before any upstream work.
  const upstreamCount = () => fixture.state.batch.length + fixture.state.live.length
    + fixture.state.turn.length + fixture.state.speech.length + fixture.state.unexpected.length;
  const beforeAuth = upstreamCount();
  await check("auth: all three public audio routes return 401 without a key and never reach upstream", async () => {
    const transcribe = await fetch(`${base}/v1/audio/transcriptions`, {
      method: "POST", headers: { "content-type": "multipart/form-data; boundary=warmup" },
      body: "--warmup--\r\n", signal: AbortSignal.timeout(120_000),
    });
    assert.equal(transcribe.status, 401);
    await transcribe.arrayBuffer();
    const turn = await fetch(`${base}/v1/audio/turn`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: "{}", signal: AbortSignal.timeout(120_000),
    });
    assert.equal(turn.status, 401);
    await turn.arrayBuffer();
    const speech = await fetch(`${base}/v1/audio/speech`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "audio-cpp/drama3", input: "x" }),
      signal: AbortSignal.timeout(120_000),
    });
    assert.equal(speech.status, 401);
    await speech.arrayBuffer();
    assert.equal(upstreamCount(), beforeAuth, "unauthorized requests must not reach upstream");
  });

  const wav16 = pcm16Wav(tonePcm(0.2, 16000, 1), 16000, 1);
  const wavStereo44 = pcm16Wav(tonePcm(0.2, 44100, 2), 44100, 2);

  await check("batch: alternative API key headers and query retain remote access", async () => {
    await (await api("/api/settings", { requireApiKey: false }, admin, 200, "PATCH")).arrayBuffer();
    try {
      for (const [query, headers] of [ ["", { "x-goog-api-key": key }], [`?key=${encodeURIComponent(key)}`, {}] ]) {
        const form = new FormData();
        form.set("model", "audio-cpp/gigaam-e2e-rnnt");
        form.set("file", new Blob([wav16], { type: "audio/wav" }), "probe.wav");
        const response = await fetch(`${base}/v1/audio/transcriptions${query}`, {
          method: "POST", headers: { Origin: "https://client.example", ...headers }, body: form,
        });
        assert.equal(response.status, 200);
        await response.arrayBuffer();
      }
    } finally {
      await (await api("/api/settings", { requireApiKey: true }, admin, 200, "PATCH")).arrayBuffer();
    }
  });

  await check("live: rejects WAV parts before contacting upstream", async () => {
    const before = upstreamCount();
    const form = new FormData();
    for (const [name, value] of Object.entries({ model: "audio-cpp/gigaam-stream-160", live: "true", stream: "true", sample_rate: "16000" })) form.set(name, value);
    form.set("file", new Blob([wav16], { type: "audio/wav" }), "probe.wav");
    const response = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", headers: auth(), body: form });
    assert.equal(response.status, 415);
    await response.arrayBuffer();
    assert.equal(upstreamCount(), before);
  });

  await check("turn: browser preflight succeeds without authorizing the POST", async () => {
    const response = await fetch(`${base}/v1/audio/turn`, {
      method: "OPTIONS", headers: { Origin: "https://client.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization" },
    });
    assert.ok(response.ok, `unexpected preflight status: ${response.status}`);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.match(response.headers.get("access-control-allow-headers") ?? "", /authorization/i);
  });

  await check("batch: multipart file upload with file-before-model ordering reaches upstream intact", async () => {
    const form = new FormData();
    form.append("file", new Blob([wav16], { type: "audio/wav" }), "probe.wav");
    form.append("model", "audio-cpp/gigaam-e2e-rnnt");
    const response = await fetch(`${base}/v1/audio/transcriptions`, {
      method: "POST", headers: auth(), body: form, signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.deepEqual(await response.json(), { text: fixture.state.batchText });
    const seen = fixture.state.batch.at(-1);
    assert.equal(seen.model, "gigaam-e2e-rnnt");
    assert.equal(seen.live, null);
    assert.equal(seen.stream, null);
    assert.equal(seen.fileName, "probe.wav");
    assert.ok(seen.fileBytes.equals(wav16), "passthrough WAV bytes must be unchanged");
    assert.equal(seen.headers.authorization, `Bearer ${FIXTURE_KEY}`);
  });

  await check("batch: multipart raw PCM is wrapped at the declared rate and channels", async () => {
    const pcm = tonePcm(0.2, 16000, 1);
    const form = new FormData();
    form.set("model", "audio-cpp/gigaam-e2e-rnnt");
    form.set("sample_rate", "16000");
    form.set("channels", "1");
    form.append("file", new Blob([pcm], { type: "audio/pcm" }), "audio.pcm");
    const response = await fetch(`${base}/v1/audio/transcriptions`, {
      method: "POST", headers: auth(), body: form, signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.deepEqual(await response.json(), { text: fixture.state.batchText });
    const seen = fixture.state.batch.at(-1);
    const wav = parseWav(seen.fileBytes);
    assert.equal(wav.riff, "RIFF");
    assert.equal(wav.wave, "WAVE");
    assert.equal(wav.sampleRate, 16000);
    assert.equal(wav.channels, 1);
    assert.equal(wav.bits, 16);
    assert.ok(wav.data.equals(pcm), "declared PCM must be wrapped without resampling");
  });

  await check("batch: stream=true returns SSE with the completed transcript", async () => {
    const form = new FormData();
    form.set("model", "audio-cpp/gigaam-e2e-rnnt");
    form.set("stream", "true");
    form.append("file", new Blob([wav16], { type: "audio/wav" }), "probe.wav");
    const response = await fetch(`${base}/v1/audio/transcriptions`, {
      method: "POST", headers: { ...auth(), accept: "text/event-stream" }, body: form,
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/i);
    const payloads = ssePayloads(await response.text());
    const done = payloads.find((payload) => payload.type === "transcript.text.done");
    assert.ok(done, "expected a transcript.text.done event");
    const streamed = payloads.map((payload) => payload.delta ?? "").join("");
    assert.equal(done.text ?? streamed, fixture.state.batchText);
  });

  // A live chunk of 0.1 s keeps the first write small enough to prove progressive
  // forwarding, while leaving 0.2 s total for the resampler assertions.
  const liveFirst = tonePcm(0.1, 44100, 2);
  const liveRest = tonePcm(0.1, 44100, 2);
  const liveBytesSent = liveFirst.length + liveRest.length;

  const runLive = async (path, { expectSseBeforeEof = true, extraPart = false } = {}) => {
    const boundary = `----9router-${randomBytes(8).toString("hex")}`;
    const parts = multipart(boundary);
    const upload = uploadStream();
    const abort = new AbortController();
    const liveIndex = fixture.state.live.length;
    const responsePromise = fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        ...auth(),
        "content-type": `multipart/form-data; boundary=${boundary}`,
        accept: "text/event-stream",
      },
      body: upload.body,
      duplex: "half",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]),
    });
    responsePromise.catch(() => {});
    try {
      upload.write(
        parts.field("model", "audio-cpp/gigaam-e2e-rnnt")
        + parts.field("live", "true")
        + parts.field("stream", "true")
        + parts.field("sample_rate", "44100")
        + parts.field("channels", "2")
        + parts.fileHead("file", "audio.pcm", "audio/pcm"),
      );
      upload.write(liveFirst);
      const entry = await waitFor(() => fixture.state.live[liveIndex], 15_000, "live upstream request was not observed");
      const earlyFailure = responsePromise.then(async (response) => {
        if (response.status === 200) return new Promise(() => {});
        throw new Error(`router responded ${response.status} before upstream received PCM: ${await response.text().catch(() => "")}`);
      });
      earlyFailure.catch(() => {});
      await Promise.race([
        entry.firstChunk,
        earlyFailure,
        sleep(10_000).then(() => { throw new Error("upstream received no PCM while the upload was still open"); }),
      ]);
      assert.equal(upload.open, true, "upstream must receive PCM before the request body ends");
      const response = await responsePromise;
      assert.equal(response.status, 200, response.ok ? undefined : await response.text());
      assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/i);
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let received = "";
      if (expectSseBeforeEof) {
        const first = await reader.read();
        assert.equal(first.done, false, "expected SSE before upload EOF");
        received += first.value;
        assert.match(received, new RegExp(LIVE_DELTA), "expected the first delta while the upload is open");
        assert.equal(upload.open, true, "SSE must reach the client before the upload ends");
      }
      upload.write(liveRest);
      if (extraPart) upload.write(`\r\n${parts.field("language", "ru")}--${boundary}--\r\n`);
      else upload.write(parts.end());
      upload.close();
      if (extraPart) {
        await assert.rejects(async () => {
          while (!(await reader.read()).done) {}
        });
        assert.equal(entry.ended, false);
        return;
      }
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        received += item.value;
      }
      return { received, entry, abort };
    } catch (error) {
      abort.abort();
      if (upload.open) {
        upload.open = false;
        try { upload.fail(error); } catch { /* already closed */ }
      }
      throw error;
    }
  };

  await check("live: /v1 multipart fields before the file part stream upstream before EOF and return SSE before EOF", async () => {
    const { received, entry } = await runLive("/v1/audio/transcriptions");
    assert.equal(entry.query.model, "gigaam-e2e-rnnt");
    assert.equal(entry.query.sample_rate, "16000");
    assert.equal(entry.query.channels, "1");
    assert.equal(entry.query.sample_format, "s16le");
    assert.equal(entry.query.live, undefined);
    assert.equal(entry.query.stream, undefined);
    assert.equal(entry.headers.authorization, `Bearer ${FIXTURE_KEY}`);
    assert.ok(entry.bytes > liveBytesSent * 0.1, "upstream received PCM");
    const expected = Math.round((liveBytesSent / 4) * (16000 / 44100) * 2);
    assert.ok(Math.abs(entry.bytes - expected) <= expected * 0.15, `expected ~${expected} mono 16 kHz bytes, got ${entry.bytes}`);
    assert.equal(entry.bytes % 2, 0);
    assert.match(received, /transcript\.text\.done/);
    assert.match(received, new RegExp(LIVE_TEXT));
    console.log(`  live 44.1k stereo -> ${entry.bytes} bytes at ${entry.query.sample_rate} Hz/${entry.query.channels} ch (${Math.round((entry.bytes / 2 / 16000) * 1000)} ms)`);
  });

  await check("live: a part after file fails an already started SSE stream", async () => {
    await runLive("/v1/audio/transcriptions", { extraPart: true });
  });

  await check("live: /api/v1 alias also ingests progressively", async () => {
    const { received, entry } = await runLive("/api/v1/audio/transcriptions", { expectSseBeforeEof: false });
    assert.ok(entry.bytes > 0, "upstream received PCM through /api/v1");
    assert.match(received, /transcript\.text\.done/);
  });

  await check("live: aborting the client closes the upstream live connection", async () => {
    const boundary = `----9router-${randomBytes(8).toString("hex")}`;
    const parts = multipart(boundary);
    const upload = uploadStream();
    const abort = new AbortController();
    const liveIndex = fixture.state.live.length;
    const responsePromise = fetch(`${base}/v1/audio/transcriptions`, {
      method: "POST",
      headers: {
        ...auth(),
        "content-type": `multipart/form-data; boundary=${boundary}`,
        accept: "text/event-stream",
      },
      body: upload.body,
      duplex: "half",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]),
    });
    responsePromise.catch(() => {});
    try {
      upload.write(
        parts.field("model", "audio-cpp/gigaam-e2e-rnnt")
        + parts.field("live", "true")
        + parts.field("stream", "true")
        + parts.field("sample_rate", "44100")
        + parts.field("channels", "2")
        + parts.fileHead("file", "audio.pcm", "audio/pcm"),
      );
      upload.write(liveFirst);
      const entry = await waitFor(() => fixture.state.live[liveIndex], 15_000, "live fixture request was not observed");
      await Promise.race([entry.firstChunk, sleep(10_000).then(() => { throw new Error("upstream never received PCM"); })]);
      const response = await responsePromise;
      assert.equal(response.status, 200);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      await reader.read();
      abort.abort();
      await Promise.race([entry.closed, sleep(3_000).then(() => { throw new Error("upstream stayed open after client abort"); })]);
      assert.equal(entry.aborted, true, "upstream request must be aborted, not completed");
      assert.equal(entry.ended, false);
    } catch (error) {
      abort.abort();
      if (upload.open) {
        upload.open = false;
        try { upload.fail(error); } catch { /* already closed */ }
      }
      throw error;
    }
  });

  await check("turn: multipart 44.1 kHz stereo file becomes a 16 kHz mono WAV at upstream tasks/run", async () => {
    const form = new FormData();
    form.set("model", "audio-cpp/smart-turn");
    form.append("file", new Blob([wavStereo44], { type: "audio/wav" }), "utterance.wav");
    const response = await fetch(`${base}/v1/audio/turn`, {
      method: "POST", headers: auth(), body: form, signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.deepEqual(await response.json(), { complete: true });
    const seen = fixture.state.turn.at(-1);
    assert.equal(seen.model, "smart-turn");
    assert.equal(seen.headers.authorization, `Bearer ${FIXTURE_KEY}`);
    assert.ok(seen.wav.length > 44);
    assert.equal(seen.wavInfo.riff, "RIFF");
    assert.equal(seen.wavInfo.wave, "WAVE");
    assert.equal(seen.wavInfo.sampleRate, 16000);
    assert.equal(seen.wavInfo.channels, 1);
    assert.equal(seen.wavInfo.bits, 16);
    const expected = Math.round(0.2 * 16000 * 2);
    assert.ok(Math.abs(seen.wavInfo.data.length - expected) <= expected * 0.15, `expected ~${expected} bytes of PCM, got ${seen.wavInfo.data.length}`);
    assert.equal(JSON.stringify(seen.payload).includes("audio_base64"), true);
    assert.equal(seen.payload.request.audio_base64.length > 100, true);
  });

  await check("turn: complete=false is returned unchanged", async () => {
    fixture.state.turnComplete = false;
    try {
      const form = new FormData();
      form.set("model", "audio-cpp/smart-turn");
      form.append("file", new Blob([wav16], { type: "audio/wav" }), "utterance.wav");
      const response = await fetch(`${base}/v1/audio/turn`, {
        method: "POST", headers: auth(), body: form, signal: AbortSignal.timeout(30_000),
      });
      assert.equal(response.status, 200, response.ok ? undefined : await response.text());
      assert.deepEqual(await response.json(), { complete: false });
    } finally {
      fixture.state.turnComplete = true;
    }
  });

  const speak = async (model, extra = {}) => {
    const response = await fetch(`${base}/v1/audio/speech`, {
      method: "POST", headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ model, input: "Проверка голоса", response_format: "wav", ...extra }),
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.equal(response.headers.get("content-type"), "audio/wav");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    return fixture.state.speech.at(-1);
  };

  await check("tts: body voice wins over the model suffix", async () => {
    const seen = await speak("audio-cpp/drama3/llestock", { voice: "dasha" });
    assert.equal(seen.body.model, "drama3");
    assert.equal(seen.body.voice, "dasha");
    assert.equal(seen.headers.authorization, `Bearer ${FIXTURE_KEY}`);
  });

  await check("tts: model suffix selects the voice when the body has none", async () => {
    const seen = await speak("audio-cpp/drama3/llestock");
    assert.equal(seen.body.model, "drama3");
    assert.equal(seen.body.voice, "llestock");
  });

  await check("tts: no suffix and no body voice delegates voice selection to audio.cpp", async () => {
    const seen = await speak("audio-cpp/drama3");
    assert.equal(seen.body.model, "drama3");
    assert.equal(Object.hasOwn(seen.body, "voice"), false);
  });
} catch (error) {
  console.error(routerLog.replaceAll(password, "[secret]").replaceAll(key || "[unused]", "[secret]"));
  throw error;
} finally {
  child.kill();
  await exited;
  fixture.close();
  await rm(state, { recursive: true, force: true });
  if (dev) await rm(join(root, devDist), { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
for (const result of failed) {
  console.error(`\n${result.name}\n${result.error.stack}`);
}
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} checks passed${failed.length ? `, ${failed.length} failed` : ""}`);
if (failed.length) process.exitCode = 1;
