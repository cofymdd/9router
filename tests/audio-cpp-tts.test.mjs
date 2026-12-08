import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import adapter from "../open-sse/handlers/ttsProviders/audioCppTts.js";
import selfhostedTts from "../open-sse/handlers/ttsProviders/selfhostedTts.js";

async function upstream(t, handle, pcm = { voxcpm2: { sampleRate: 48000, channels: 1 } }) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    handle(request, response, JSON.parse(Buffer.concat(chunks)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1/`;
  return { providerSpecificData: { baseUrl, pcm } };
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
  const credentials = await upstream(t, (_request, response, body) => {
    assert.equal(body.voice, "af_heart");
    response.end("legacy");
  });
  credentials.providerSpecificData.audioCpp = {};
  assert.deepEqual(await selfhostedTts.synthesize("Test", "kokoro", credentials, "wav"), {
    base64: Buffer.from("legacy").toString("base64"), format: "wav",
  });
});

test("invalid and unconfigured streams fail before reaching the upstream", async (t) => {
  const credentials = await upstream(t, () => assert.fail("unexpected upstream request"), {});
  const send = (format, stream_format) => adapter.synthesize("Test", "voxcpm2/dasha", credentials, format, { options: { stream_format } });
  for (const [format, stream] of [["pcm", "sse"], ["mp3", "audio"], ["pcm", "audio"], ["json", undefined]]) {
    await assert.rejects(send(format, stream), { status: 400 });
  }
});

test("audio.cpp resolves the body voice before the model suffix and never invents one", async (t) => {
  const seen = [];
  const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=44100:duration=0.1", "-f", "wav", "pipe:1"]);
  const credentials = await upstream(t, (_request, response, body) => {
    seen.push(body.voice);
    response.writeHead(200, { "Content-Type": "audio/wav" });
    response.end(wav);
  });
  const result = await adapter.synthesize("Test", "drama3", credentials, "pcm", { options: { voice: "alloy" } });
  assert.equal((await result.response.arrayBuffer()).byteLength, 4800);
  await (await adapter.synthesize("Test", "drama3/named", credentials, "wav")).response.arrayBuffer();
  await (await adapter.synthesize("Test", "drama3/  ", credentials, "wav")).response.arrayBuffer();
  await (await adapter.synthesize("Test", "drama3/named", credentials, "wav", { options: { voice: "  " } })).response.arrayBuffer();
  assert.deepEqual(seen, ["alloy", "named", undefined, "named"]);
});

test("audio.cpp rejects empty or leading-slash model IDs before calling upstream", async (t) => {
  const credentials = await upstream(t, () => assert.fail("unexpected upstream request"));
  for (const modelId of ["", "   ", "/drama3", " /drama3"]) {
    await assert.rejects(adapter.synthesize("Test", modelId, credentials, "wav"), { status: 400 });
  }
});

test("an empty upstream PCM stream is not a successful speech response", async (t) => {
  const credentials = await upstream(t, (_request, response) => {
    response.writeHead(200, { "Content-Type": "application/octet-stream" });
    response.end();
  }, { voxcpm2: { sampleRate: 24000, channels: 1 } });
  await assert.rejects(adapter.synthesize("Test", "voxcpm2/dasha", credentials, "pcm", {
    options: { stream_format: "audio" },
  }), /no speech audio/);
});

test("audio.cpp returns headerless PCM at the requested rate for buffered speech", async (t) => {
  const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=44100:duration=0.1", "-f", "wav", "pipe:1"]);
  let upstreamBody;
  const credentials = await upstream(t, (_request, response, body) => {
    upstreamBody = body;
    response.writeHead(200, { "Content-Type": "audio/wav" }).end(wav);
  });
  const { response } = await adapter.synthesize("Test", "drama3", credentials, "pcm", { options: { sample_rate: 48000 } });
  const audio = Buffer.from(await response.arrayBuffer());
  assert.equal(audio.length, 9600);
  assert.notEqual(audio.toString("ascii", 0, 4), "RIFF");
  assert.equal(upstreamBody.sample_rate, undefined);
});

test("audio.cpp rejects invalid sample rates and MP3 overrides before calling upstream", async () => {
  const credentials = { providerSpecificData: { baseUrl: "http://127.0.0.1:1" } };
  for (const [format, sample_rate] of [["pcm", 12345], ["pcm", "48000"], ["pcm", null], ["pcm", 48000.5], ["mp3", 48000]]) {
    await assert.rejects(adapter.synthesize("Test", "drama3", credentials, format, { options: { sample_rate } }), {
      status: 400,
      message: /sample_rate/,
    });
  }
});

test("audio.cpp returns a complete RIFF/WAV with the requested rate and exact lengths", async (t) => {
  const wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=44100:duration=0.1", "-f", "wav", "pipe:1"]);
  const credentials = await upstream(t, (_request, response) => {
    response.writeHead(200, { "Content-Type": "audio/wav" }).end(wav);
  });
  const { response } = await adapter.synthesize("Test", "drama3", credentials, "wav", { options: { sample_rate: 16000 } });
  assert.equal(response.headers.get("content-type"), "audio/wav");
  const audio = Buffer.from(await response.arrayBuffer());
  assert.equal(audio.toString("ascii", 0, 4), "RIFF");
  assert.equal(audio.readUInt32LE(4), audio.length - 8);
  assert.equal(audio.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(audio.readUInt16LE(20), 1);
  assert.equal(audio.readUInt16LE(22), 1);
  assert.equal(audio.readUInt32LE(24), 16000);
  assert.equal(audio.readUInt32LE(28), 32000);
  assert.equal(audio.readUInt16LE(34), 16);
  assert.equal(audio.toString("ascii", 36, 40), "data");
  assert.equal(audio.readUInt32LE(40), audio.length - 44);
  assert.equal(audio.length - 44, 3200);
});

test("matching native PCM is passed through byte for byte before EOF", { timeout: 8000 }, async (t) => {
  const pcm = Buffer.from([8, 1, 2, 3, 5, 6]);
  const closed = Promise.withResolvers();
  const credentials = await upstream(t, (_request, response) => {
    response.on("close", closed.resolve);
    response.writeHead(200, { "Content-Type": "application/octet-stream" });
    response.write(pcm);
  });
  const { response } = await adapter.synthesize("Test", "voxcpm2", credentials, "pcm", {
    options: { stream_format: "audio", sample_rate: 48000, signal: AbortSignal.timeout(5000) },
  });
  const reader = response.body.getReader();
  assert.deepEqual(Buffer.from((await reader.read()).value), pcm);
  await reader.cancel();
  await closed.promise;
});

test("audio.cpp rejects non-string response formats without contacting the upstream", async () => {
  const credentials = { providerSpecificData: { baseUrl: "http://127.0.0.1:1" } };
  for (const format of [["wav"], ["mp3"], {}, null]) {
    await assert.rejects(adapter.synthesize("Test", "drama3", credentials, format, {
      options: { sample_rate: 48000 },
    }), { status: 400 });
  }
});

test("audio.cpp closes a stalled upstream at the TTS deadline", { timeout: 5000 }, async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const closed = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const credentials = await upstream(t, (_request, response) => {
    response.on("close", closed.resolve);
    connected.resolve();
  });
  const request = adapter.synthesize("Test", "drama3", credentials, "wav");
  const rejected = assert.rejects(request, { status: 504 });
  await connected.promise;
  deadline.abort(new DOMException("deadline", "TimeoutError"));
  await rejected;
  await closed.promise;
});

test("audio.cpp rejects an oversized buffered WAV", async (t) => {
  const credentials = await upstream(t, (_request, response) => {
    response.writeHead(200, { "Content-Type": "audio/wav" });
    response.end(Buffer.alloc(16 * 1024 * 1024 + 1));
  });
  await assert.rejects(adapter.synthesize("Test", "drama3", credentials, "wav"), { status: 502 });
});

test("audio.cpp surfaces bounded JSON and plain-text upstream TTS error messages", async (t) => {
  const replies = [
    ["text/plain", "unknown preset: bad"],
    ["application/json", JSON.stringify({ error: "voice unavailable" })],
    ["application/json", JSON.stringify({ error: { message: "bad voice" } })],
    ["application/json", JSON.stringify({ error: { message: { toString: null } }, message: "fallback detail" })],
    ["application/json", JSON.stringify({ error: { message: "   " }, message: "trimmed fallback" })],
    ["application/json", JSON.stringify({ error: { message: { code: 42 } } })],
  ];
  let idx = 0;
  const credentials = await upstream(t, (_request, response) => {
    const [type, body] = replies[idx++];
    response.writeHead(400, { "Content-Type": type }).end(body);
  });
  await assert.rejects(adapter.synthesize("Test", "drama3/bad", credentials, "wav"), { status: 400, message: /unknown preset: bad/ });
  await assert.rejects(adapter.synthesize("Test", "drama3/bad", credentials, "wav"), { status: 400, message: /voice unavailable/ });
  await assert.rejects(adapter.synthesize("Test", "drama3/bad", credentials, "wav"), { status: 400, message: /bad voice/ });
  await assert.rejects(adapter.synthesize("Test", "drama3/bad", credentials, "wav"), { status: 400, message: /fallback detail/ });
  await assert.rejects(adapter.synthesize("Test", "drama3/bad", credentials, "wav"), { status: 400, message: /trimmed fallback/ });
  await assert.rejects(adapter.synthesize("Test", "drama3/bad", credentials, "wav"), { status: 400, message: /"code":42/ });
});

for (const sample_rate of [24000, 48000]) {
  test(`audio.cpp terminates a stalled ${sample_rate} Hz stream after its first PCM`, { timeout: 5000 }, async (t) => {
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const closed = Promise.withResolvers();
    const credentials = await upstream(t, (_request, response) => {
      response.on("close", closed.resolve);
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      response.write(Buffer.alloc(48000 * 2, 13));
    });
    const { response } = await adapter.synthesize("Test", "voxcpm2", credentials, "pcm", {
      options: { stream_format: "audio", sample_rate },
    });
    const reader = response.body.getReader();
    assert.ok((await reader.read()).value.byteLength > 0);
    deadline.abort(new DOMException("deadline", "TimeoutError"));
    await assert.rejects(async () => {
      while (!(await reader.read()).done) { /* drain PCM received before the timeout */ }
    });
    await closed.promise;
  });
}
