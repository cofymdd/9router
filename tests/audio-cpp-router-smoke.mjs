import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
const data = await mkdtemp(join(tmpdir(), "9router-audio-smoke-"));
const password = randomBytes(24).toString("hex");
const actualUpstream = process.env.AUDIO_CPP_TEST_URL;
const drama = process.env.AUDIO_CPP_TEST_MODEL === "drama3";
const modelId = drama ? "drama3" : "voxcpm2/dasha";
const sampleRate = drama ? 44100 : 48000;
const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
  `sine=frequency=440:sample_rate=${sampleRate}:duration=0.2`, "-f", "wav", "pipe:1"]);
const pcm = execFileSync("ffmpeg", ["-v", "error", "-f", "wav", "-i", "pipe:0",
  "-f", "s16le", "pipe:1"], { input: wav });
const rawPcm = Buffer.from([1, 0, 0xff, 0xff, 2, 0, 0xfe, 0xff]);
let gate;
let upstreamClosed;
const fixture = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  if (req.url === "/v1/audio/transcriptions") {
    const form = await new Response(bytes, { headers: { "Content-Type": req.headers["content-type"] } }).formData();
    const file = form.get("file");
    const audio = file && Buffer.from(await file.arrayBuffer());
    const raw = form.get("response_format") === "json";
    // Batch uploads normalize to the connection's sttInputRate (16 kHz default);
    // the raw-PCM body path wraps the same rate and must preserve its samples.
    if (form.get("model") !== "gigaam-e2e-rnnt" || file?.name !== "audio.wav" || audio?.toString("ascii", 0, 4) !== "RIFF" || req.headers.authorization ||
        audio.readUInt32LE(24) !== 16000 || audio.readUInt16LE(22) !== 1 ||
        (raw && !audio.subarray(44).equals(rawPcm))) {
      res.writeHead(400).end("Expected normalized WAV and model");
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text: "fixture transcript" }));
    }
    return;
  }
  const body = JSON.parse(bytes);
  // Body voice takes precedence over the model suffix.
  if (req.url !== "/v1/audio/speech" || body.model !== modelId.split("/")[0] || body.voice !== "dasha" || req.headers.authorization) {
    return res.writeHead(400).end("Expected audio.cpp model, voice and no upstream key");
  }
  if (body.stream_format !== "audio") {
    res.writeHead(200, { "Content-Type": "audio/wav" });
    return res.end(wav);
  }
  const pending = Promise.withResolvers();
  gate = pending.resolve;
  res.once("close", () => { upstreamClosed?.resolve(); pending.resolve(); });
  res.writeHead(200, { "Content-Type": "application/octet-stream" });
  res.write(Buffer.concat(Array(6).fill(pcm)));
  await pending.promise;
  if (!res.destroyed) res.end(pcm);
});
const bind = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const upstreamPort = await bind(fixture);
const reservation = createServer();
const port = await bind(reservation);
await new Promise((resolve) => reservation.close(resolve));
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["custom-server.js"], {
  cwd: join(root, process.env.NEXT_DIST_DIR ?? ".next", "standalone"),
  env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port),
    DATA_DIR: data, INITIAL_PASSWORD: password, NEXT_TELEMETRY_DISABLED: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
  output = (output + chunk.toString()).slice(-8000);
});
const exited = once(child, "exit");
let key;
try {
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i === 100) throw new Error("Isolated 9Router did not start");
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (health?.ok) { await health.arrayBuffer(); break; }
    await delay(200);
  }
  const request = async (path, body, headers = {}, method = "POST", signal = AbortSignal.timeout(20000)) =>
    fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  const expect = async (response, status) => {
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    return response;
  };
  const login = await expect(await request("/api/auth/login", { password }), 200);
  const admin = { Cookie: login.headers.getSetCookie()[0].split(";")[0] };
  await (await expect(await request("/api/settings", { requireApiKey: true }, admin, "PATCH"), 200)).arrayBuffer();
  key = (await (await expect(await request("/api/keys", { name: "audio-smoke" }, admin), 201)).json()).key;
  assert.ok(key);
  const auth = { Authorization: `Bearer ${key}` };
  const model = `audio-cpp/${modelId}`;
  const url = actualUpstream ?? `http://127.0.0.1:${upstreamPort}`;
  const ttsId = modelId.split("/")[0];
  const pcmFormats = { [ttsId]: { sampleRate, channels: 1 } };
  const connection = await (await expect(await request("/api/providers", { provider: "audio-cpp", name: "audio-smoke", providerSpecificData: { baseUrl: url, pcm: pcmFormats } }, admin), 201)).json();
  const record = await (await expect(await fetch(`${base}/api/providers/${connection.connection.id}`, { headers: admin }), 200)).json();
  assert.equal((record.connection ?? record).providerSpecificData.baseUrl, url);
  assert.deepEqual((record.connection ?? record).providerSpecificData.pcm, pcmFormats);
  for (const [kind, id] of [["tts", ttsId], ["stt", "gigaam-e2e-rnnt"]]) {
    await (await expect(await request("/api/models/custom", { providerAlias: "audio-cpp", id, type: kind }, admin), 200)).arrayBuffer();
    const catalog = await (await expect(await fetch(`${base}/v1/models/${kind}`, { headers: auth }), 200)).json();
    assert.ok(catalog.data.some((entry) => entry.id === `audio-cpp/${id}`), `${id} must be listed under ${kind}`);
  }
  const text = actualUpstream ? "Проверка звука. Сегодня хорошая погода. Проверяем, что звук приходит до конца синтеза, а не после него." : "Synthetic audio fixture";
  const speech = { model, input: text, voice: "dasha" };
  await (await expect(await request("/v1/audio/speech", speech), 401)).arrayBuffer();
  await (await expect(await request("/v1/audio/speech", { ...speech, response_format: "pcm", stream_format: "sse" }, auth), 400)).arrayBuffer();
  if (!actualUpstream) {
    for (const body of [null, [], { ...speech, input: 1 }, { ...speech, model: [] }, { ...speech, model: "audio-cpp/" }, { ...speech, model: "audio-cpp//drama3" }]) {
      await (await expect(await request("/v1/audio/speech", body, auth), 400)).arrayBuffer();
    }
    const badStt = new FormData();
    badStt.set("file", new Blob([wav], { type: "audio/wav" }), "probe.wav");
    badStt.set("model", "audio-cpp/");
    await (await expect(await fetch(`${base}/v1/audio/transcriptions`, {
      method: "POST", headers: auth, body: badStt, signal: AbortSignal.timeout(10000),
    }), 400)).arrayBuffer();
    for (const response_format of [["wav"], ["mp3"], null, false, 0, { toString: null }]) {
      const badFormat = await expect(await request("/v1/audio/speech", { ...speech, response_format }, auth), 400);
      assert.match(await badFormat.text(), /response_format/);
    }
    const invalid = await expect(await request("/v1/audio/speech", { ...speech, sample_rate: 48000 }, auth), 400);
    assert.match(await invalid.text(), /sample_rate/);
    const resampled = await expect(await request("/v1/audio/speech", { ...speech, response_format: "wav", sample_rate: 16000 }, auth), 200);
    assert.equal(resampled.headers.get("content-type"), "audio/wav");
    const bytes = Buffer.from(await resampled.arrayBuffer());
    assert.equal(bytes.readUInt32LE(24), 16000);
    assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
    assert.equal(bytes.readUInt32LE(40), 6400);
    assert.equal(bytes.length, 6444);
  }
  let mp3;
  for (const [format, mime] of [["wav", "audio/wav"], ["pcm", "audio/pcm"], ["mp3", "audio/mpeg"]]) {
    const response = await expect(await request("/v1/audio/speech", { ...speech, ...(format !== "mp3" && { response_format: format }) }, auth), 200);
    assert.equal(response.headers.get("content-type"), mime);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (format === "wav") assert.equal(bytes.subarray(0, 4).toString(), "RIFF");
    if (format === "pcm") {
      assert.ok(bytes.length > 0 && bytes.length % 2 === 0);
      if (!actualUpstream) assert.equal(bytes.length, 9600);
    }
    if (format === "mp3") {
      mp3 = bytes;
      assert.ok(execFileSync("ffmpeg", ["-v", "error", "-f", "mp3", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: bytes }).length > 0);
    }
    console.log(`${format}: ${bytes.length} bytes (${mime})`);
  }

  const form = new FormData();
  form.set("file", new Blob([mp3], { type: "audio/mpeg" }), "probe.mp3");
  form.set("model", "audio-cpp/gigaam-e2e-rnnt");
  form.set("language", "ru");
  const transcript = await (await expect(await fetch(`${base}/v1/audio/transcriptions`, {
    method: "POST", headers: auth, body: form, signal: AbortSignal.timeout(20000),
  }), 200)).json();
  if (actualUpstream) assert.match(transcript.text.toLowerCase(), /сегодня хорошая погода/);
  else assert.equal(transcript.text, "fixture transcript");
  console.log("transcription: MP3 upload accepted");
  const rawStt = (bytes, rate = 24000, headers = auth) => fetch(
    `${base}/v1/audio/transcriptions?model=audio-cpp%2Fgigaam-e2e-rnnt&sample_rate=${rate}&channels=1`, {
      method: "POST", headers: { ...headers, "Content-Type": "audio/pcm" }, body: bytes,
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!actualUpstream) {
    await (await expect(await rawStt(pcm, 24000, {}), 401)).arrayBuffer();
    await (await expect(await rawStt(pcm, 123), 400)).arrayBuffer();
    await (await expect(await rawStt(pcm.subarray(0, 3)), 400)).arrayBuffer();
    assert.deepEqual(await (await expect(await rawStt(rawPcm, 16000), 200)).json(), { text: "fixture transcript" });
    console.log("transcription: raw PCM accepted without client-side WAV");
  }
  for (const sample_rate of [undefined, 48000]) {
    const openStream = () => request("/v1/audio/speech", { ...speech, response_format: "pcm", stream_format: "audio", sample_rate }, auth, "POST", AbortSignal.timeout(45000));
    const start = performance.now();
    const response = await expect(await openStream(), 200);
    assert.equal(response.headers.get("content-type"), "audio/pcm");
    assert.equal(response.headers.get("content-length"), null);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.ok(!first.done && first.value.length > 0);
    const firstMs = performance.now() - start;
    if (!actualUpstream) gate(); // EOF becomes possible only after downstream reads the first bytes.
    let size = first.value.length;
    for (let chunk; !(chunk = await reader.read()).done;) size += chunk.value.length;
    assert.equal(size % 2, 0);
    const rate = sample_rate ?? 24000;
    if (!actualUpstream) {
      assert.equal(size, sample_rate === undefined ? 67200 : 134400);
      upstreamClosed = Promise.withResolvers();
      const second = await expect(await openStream(), 200);
      const cancelled = second.body.getReader();
      assert.equal((await cancelled.read()).done, false);
      await cancelled.cancel();
      await Promise.race([upstreamClosed.promise, delay(3000, null, { ref: false }).then(() => assert.fail("upstream remained open after client cancellation"))]);
      console.log(`${rate} Hz cancellation: upstream connection closed`);
    }
    console.log(`${rate} Hz stream: first PCM ${Math.round(firstMs)} ms, EOF ${Math.round(performance.now() - start)} ms, ${size} bytes (${actualUpstream ? "audio.cpp" : "gated fixture"})`);
  }
} catch (error) {
  console.error(output.replaceAll(password, "[secret]").replaceAll(key || "[unused]", "[secret]"));
  throw error;
} finally {
  fixture.closeAllConnections();
  fixture.close();
  child.kill();
  await exited;
  await rm(data, { recursive: true, force: true });
}
