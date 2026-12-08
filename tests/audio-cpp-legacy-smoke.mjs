// Compatibility smoke for the audio.cpp paths retained after the multipart
// contract landed (docs/audio-cpp.md, "Retained compatibility"):
//   - raw-body `Content-Type: audio/pcm` batch transcription with query fields
//   - legacy JSON Smart Turn body ({ model, audio_base64 })
// Both still normalize to the connection's sttInputRate / 16 kHz mono before the
// provider call, and Smart Turn returns the stable { complete } shape.
//
// The public /v1/audio/transcriptions/live route and the live/Turn multipart
// coverage now live in audio-cpp-multipart-smoke.mjs; this file replaces the
// former audio-cpp-live-smoke.mjs so its retained-path coverage is not lost.
//
// Run after a standalone build:      node tests/audio-cpp-legacy-smoke.mjs
// Run against source without build:  ROUTER_TEST_DEV=1 node tests/audio-cpp-legacy-smoke.mjs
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
  FIXTURE_KEY, parseWav, pcm16Wav, startAudioCppFixture, tonePcm,
} from "./audio-cpp-upstream-fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dev = process.env.ROUTER_TEST_DEV === "1";
const devDist = `.next/legacy-smoke-${process.pid}`;
const state = await mkdtemp(join(tmpdir(), "9router-audio-legacy-"));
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

let key;
try {
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt === 240) throw new Error("Isolated 9Router did not start");
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (health?.ok) { await health.arrayBuffer(); break; }
    await sleep(250);
  }

  const api = async (path, body, headers = {}, status = 200, method = "POST") => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    return response;
  };

  const login = await api("/api/auth/login", { password });
  const admin = { Cookie: login.headers.getSetCookie()[0].split(";")[0] };
  await (await api("/api/settings", { requireApiKey: true }, admin, 200, "PATCH")).arrayBuffer();
  ({ key } = await (await api("/api/keys", { name: "audio-legacy-smoke" }, admin, 201)).json());
  assert.ok(key);

  await (await api("/api/providers", {
    provider: "audio-cpp",
    name: "audio-legacy-smoke",
    apiKey: FIXTURE_KEY,
    providerSpecificData: {
      baseUrl: fixture.url,
      liveSttBaseUrl: fixture.url,
      smartTurnBaseUrl: fixture.url,
    },
  }, admin, 201)).json();
  for (const [id, kind] of [["gigaam-e2e-rnnt", "stt"], ["smart-turn", "stt"]]) {
    await (await api("/api/models/custom", { providerAlias: "audio-cpp", id, type: kind }, admin)).arrayBuffer();
  }

  const auth = () => ({ Authorization: `Bearer ${key}` });
  const upstreamCount = () => fixture.state.batch.length + fixture.state.live.length
    + fixture.state.turn.length + fixture.state.speech.length + fixture.state.unexpected.length;

  const rawPcm = (bytes, rate, channels = 1, headers = auth()) => fetch(
    `${base}/v1/audio/transcriptions?model=audio-cpp%2Fgigaam-e2e-rnnt&sample_rate=${rate}&channels=${channels}`,
    { method: "POST", headers: { ...headers, "content-type": "audio/pcm" }, body: bytes, signal: AbortSignal.timeout(30_000) },
  );

  await check("legacy: raw PCM batch and legacy Turn JSON require a key and never reach upstream", async () => {
    const before = upstreamCount();
    const pcm = tonePcm(0.1, 16000, 1);
    const unauthorized = await rawPcm(pcm, 16000, 1, {});
    assert.equal(unauthorized.status, 401);
    await unauthorized.arrayBuffer();
    const turn = await fetch(`${base}/v1/audio/turn`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "audio-cpp/smart-turn", audio_base64: "UklGRg==" }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(turn.status, 401);
    await turn.arrayBuffer();
    assert.equal(upstreamCount(), before, "unauthorized requests must not reach upstream");
  });

  await check("legacy: raw PCM batch at 16 kHz mono reaches upstream as the same WAV", async () => {
    const pcm = tonePcm(0.2, 16000, 1);
    const response = await rawPcm(pcm, 16000, 1);
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    assert.deepEqual(await response.json(), { text: fixture.state.batchText });
    const seen = fixture.state.batch.at(-1);
    const wav = parseWav(seen.fileBytes);
    assert.equal(wav.riff, "RIFF");
    assert.equal(wav.sampleRate, 16000);
    assert.equal(wav.channels, 1);
    assert.equal(wav.bits, 16);
    assert.ok(wav.data.equals(pcm), "16 kHz mono PCM must be wrapped without resampling");
  });

  await check("legacy: raw PCM batch at 44.1 kHz stereo normalizes to 16 kHz mono", async () => {
    const pcm = tonePcm(0.2, 44100, 2);
    const response = await rawPcm(pcm, 44100, 2);
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    const seen = fixture.state.batch.at(-1);
    const wav = parseWav(seen.fileBytes);
    assert.equal(wav.sampleRate, 16000);
    assert.equal(wav.channels, 1);
    const expected = Math.round(0.2 * 16000 * 2);
    assert.ok(Math.abs(wav.data.length - expected) <= expected * 0.15, `expected ~${expected} bytes, got ${wav.data.length}`);
  });

  await check("legacy: Turn JSON normalizes to a 16 kHz mono WAV and returns { complete }", async () => {
    const wav = pcm16Wav(tonePcm(0.2, 44100, 2), 44100, 2);
    const response = await api("/v1/audio/turn", {
      model: "audio-cpp/smart-turn",
      audio_base64: wav.toString("base64"),
    }, auth());
    assert.deepEqual(await response.json(), { complete: true });
    const seen = fixture.state.turn.at(-1);
    assert.equal(seen.model, "smart-turn");
    assert.equal(seen.headers.authorization, `Bearer ${FIXTURE_KEY}`);
    assert.equal(seen.wavInfo.riff, "RIFF");
    assert.equal(seen.wavInfo.sampleRate, 16000);
    assert.equal(seen.wavInfo.channels, 1);
    assert.equal(seen.wavInfo.bits, 16);
  });

  await check("legacy: Turn JSON complete=false is returned unchanged", async () => {
    fixture.state.turnComplete = false;
    try {
      const wav = pcm16Wav(tonePcm(0.1, 16000, 1), 16000, 1);
      const response = await api("/v1/audio/turn", {
        model: "audio-cpp/smart-turn",
        audio_base64: wav.toString("base64"),
      }, auth());
      assert.deepEqual(await response.json(), { complete: false });
    } finally {
      fixture.state.turnComplete = true;
    }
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
