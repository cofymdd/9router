import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import adapter from "../open-sse/handlers/ttsProviders/selfhostedTts.js";

async function upstream(t, handle, audioCpp = { pcm: { voxcpm2: { sampleRate: 48000, channels: 1 } } }) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    handle(request, response, JSON.parse(Buffer.concat(chunks)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { providerSpecificData: { baseUrl, audioCpp } };
}

test("audio.cpp returns PCM before upstream EOF and cancellation closes the upstream", { timeout: 8000 }, async (t) => {
  let seen;
  let disconnected;
  const closed = new Promise((resolve) => { disconnected = resolve; });
  const credentials = await upstream(t, (request, response, body) => {
    seen = { path: request.url, body };
    response.on("close", disconnected);
    response.writeHead(200, { "Content-Type": "application/octet-stream" });
    if (body.stream_format !== "audio") return response.end("not a stream");
    response.write(Buffer.alloc(48000 * 2, 13));
    // Deliberately wait for the client to cancel instead of ending the response.
  });
  const signal = AbortSignal.timeout(5000);
  const result = await adapter.synthesize("Test", "voxcpm2/dasha", credentials, "pcm", { options: { stream_format: "audio", signal } });
  assert.equal(result.success, true, "adapter must return a streamed Response");
  assert.deepEqual(seen, { path: "/v1/audio/speech", body: { model: "voxcpm2", voice: "dasha", input: "Test", response_format: "pcm", stream_format: "audio" } });
  assert.equal(result.response.headers.get("content-type"), "audio/pcm");
  assert.equal(result.response.headers.get("content-length"), null);
  const reader = result.response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.ok(first.value.length > 0);
  assert.equal(first.value.length % 2, 0);
  await reader.cancel();
  await closed;
});

for (const format of ["pcm", "wav", "mp3"]) {
  test(`audio.cpp returns real ${format} for a buffered request`, async (t) => {
    const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=48000:duration=0.1", "-f", "wav", "pipe:1"]);
    const credentials = await upstream(t, (_request, response, body) => {
      response.writeHead(200, { "Content-Type": "audio/wav" });
      response.end(wav);
      assert.equal(body.response_format, "wav");
      assert.equal(body.stream_format, undefined);
    });
    const result = await adapter.synthesize("Test", "voxcpm2/dasha", credentials, format === "mp3" ? undefined : format);
    assert.equal(result.success, true);
    assert.equal(result.response.headers.get("content-type"), format === "mp3" ? "audio/mpeg" : `audio/${format}`);
    const data = Buffer.from(await result.response.arrayBuffer());
    if (format === "wav") assert.deepEqual(data, wav);
    if (format === "pcm") {
      assert.equal(data.length, 4800);
      assert.ok(data.some((sample) => sample !== 0));
    }
    if (format === "mp3") assert.ok(execFileSync("ffmpeg", ["-v", "error",
      "-f", "mp3", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: data }).length > 0);
  });
}

test("ordinary self-hosted TTS without opt-in retains its old non-streaming contract", async (t) => {
  const credentials = await upstream(t, (_request, response) => response.end("legacy"));
  delete credentials.providerSpecificData.audioCpp;
  assert.deepEqual(await adapter.synthesize("Test", "kokoro", credentials, "wav"), {
    base64: Buffer.from("legacy").toString("base64"), format: "wav",
  });
});

test("invalid and unconfigured streams fail before reaching the upstream", async (t) => {
  const credentials = await upstream(t, () => assert.fail("unexpected upstream request"), {});
  const send = (format, stream_format) => adapter.synthesize("Test", "voxcpm2/dasha", credentials, format, { options: { stream_format } });
  for (const [format, stream] of [["pcm", "sse"], ["mp3", "audio"], ["pcm", "audio"], ["json", undefined]]) {
    await assert.rejects(send(format, stream), { status: 400 });
  }
  delete credentials.providerSpecificData.audioCpp;
  await assert.rejects(send("pcm", "audio"), { status: 400 });
});

test("audio.cpp uses the configured default voice for a bare model ID without sending a voice", async (t) => {
  const seen = [];
  const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=44100:duration=0.1", "-f", "wav", "pipe:1"]);
  const credentials = await upstream(t, (_request, response, body) => {
    seen.push(body.voice);
    response.writeHead(200, { "Content-Type": "audio/wav" });
    response.end(wav);
  }, { useDefaultVoice: ["drama3"] });
  const result = await adapter.synthesize("Test", "drama3", credentials, "pcm");
  assert.equal((await result.response.arrayBuffer()).byteLength, 4800);
  await (await adapter.synthesize("Test", "drama3/named", credentials, "wav")).response.arrayBuffer();
  assert.deepEqual(seen, [undefined, "named"]);
});

test("an empty upstream PCM stream is not a successful speech response", async (t) => {
  const credentials = await upstream(t, (_request, response) => {
    response.writeHead(200, { "Content-Type": "application/octet-stream" });
    response.end();
  }, { pcm: { voxcpm2: { sampleRate: 24000, channels: 1 } } });
  await assert.rejects(adapter.synthesize("Test", "voxcpm2/dasha", credentials, "pcm", {
    options: { stream_format: "audio" },
  }), /no speech audio/);
});
