// Synthetic audio.cpp upstream used by the audio-cpp integration smokes.
// No network access beyond loopback, no real credentials, no model quality claims:
// it records the exact wire shape the router sends and replies with fixed results.
import { createServer } from "node:http";
import { once } from "node:events";

export const FIXTURE_KEY = "fixture-upstream-key";
export const BATCH_TEXT = "fixture batch transcript";
export const LIVE_DELTA = "Приве";
export const LIVE_TEXT = "Привет!";

const sse = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

export function tonePcm(durationSeconds, sampleRate, channels = 1, frequency = 440) {
  const frames = Math.round(durationSeconds * sampleRate);
  const pcm = Buffer.alloc(frames * channels * 2);
  for (let frame = 0; frame < frames; frame++) {
    const sample = Math.round(Math.sin((2 * Math.PI * frequency * frame) / sampleRate) * 12000);
    for (let channel = 0; channel < channels; channel++) {
      pcm.writeInt16LE(sample, (frame * channels + channel) * 2);
    }
  }
  return pcm;
}

export function pcm16Wav(pcm, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function parseWav(bytes) {
  let offset = 12;
  let data = null;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === "data") {
      data = bytes.subarray(offset + 8, offset + 8 + size);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  return {
    riff: bytes.toString("ascii", 0, 4),
    wave: bytes.toString("ascii", 8, 12),
    channels: bytes.readUInt16LE(22),
    sampleRate: bytes.readUInt32LE(24),
    bits: bytes.readUInt16LE(34),
    data,
    bytes,
  };
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * Starts the fixture on an ephemeral loopback port.
 * `state.live` entries expose `firstChunk` (resolves when the router's first PCM
 * byte arrives) and `closed` (resolves when the connection ends or aborts), so a
 * caller can prove progressive ingest before its own upload EOF.
 */
export async function startAudioCppFixture() {
  const state = {
    batch: [],
    live: [],
    turn: [],
    speech: [],
    unexpected: [],
    batchText: BATCH_TEXT,
    liveText: LIVE_TEXT,
    turnComplete: true,
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://fixture.test");
    try {
      if (url.pathname === "/v1/audio/transcriptions/live") {
        const entry = {
          url: req.url,
          query: Object.fromEntries(url.searchParams),
          headers: req.headers,
          chunks: [],
          bytes: 0,
          ended: false,
          aborted: false,
        };
        const first = Promise.withResolvers();
        const closed = Promise.withResolvers();
        entry.firstChunk = first.promise;
        entry.closed = closed.promise;
        req.on("aborted", () => { entry.aborted = true; });
        req.on("close", () => {
          // Node emits 'close' after a normal request body too; only an
          // incomplete message means the client went away.
          if (req.aborted || !req.complete) entry.aborted = true;
          closed.resolve();
        });
        state.live.push(entry);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        for await (const chunk of req) {
          entry.chunks.push(Buffer.from(chunk));
          entry.bytes += chunk.length;
          if (!entry.sentDelta) {
            entry.sentDelta = true;
            entry.firstChunkAt = performance.now();
            res.write(sse({ type: "transcript.text.delta", delta: LIVE_DELTA }));
            first.resolve();
          }
        }
        if (!req.complete || entry.aborted) {
          closed.resolve();
          return;
        }
        entry.ended = true;
        entry.finishedAt = performance.now();
        if (!res.destroyed) res.end(sse({ type: "transcript.text.done", text: state.liveText }));
        return;
      }

      const bytes = await readAll(req);
      if (url.pathname === "/v1/audio/transcriptions") {
        const form = await new Response(bytes, {
          headers: { "content-type": req.headers["content-type"] },
        }).formData();
        const file = form.get("file");
        const streaming = form.get("stream") === "true" || form.get("stream") === "1";
        state.batch.push({
          headers: req.headers,
          model: form.get("model"),
          sampleRate: form.get("sample_rate"),
          channels: form.get("channels"),
          stream: form.get("stream"),
          live: form.get("live"),
          fileName: file?.name,
          fileType: file?.type,
          fileBytes: file ? Buffer.from(await file.arrayBuffer()) : null,
        });
        if (streaming) {
          // audio.cpp answers stream=true with OpenAI-shaped transcription SSE.
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          res.write(sse({ type: "transcript.text.delta", delta: state.batchText }));
          res.end(sse({ type: "transcript.text.done", text: state.batchText }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: state.batchText }));
        return;
      }
      if (url.pathname === "/v1/tasks/run") {
        const payload = JSON.parse(bytes.toString("utf8"));
        const wav = Buffer.from(payload?.request?.audio_base64 ?? "", "base64");
        state.turn.push({
          headers: req.headers,
          model: payload?.model,
          payload,
          wav,
          wavInfo: parseWav(wav),
        });
        res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ custom_schema_output: { data: { complete: state.turnComplete } } }));
        return;
      }
      if (url.pathname === "/v1/audio/speech") {
        const payload = JSON.parse(bytes.toString("utf8"));
        state.speech.push({ headers: req.headers, body: payload });
        res.writeHead(200, { "content-type": "audio/wav" })
          .end(pcm16Wav(Buffer.alloc(4800), 24000, 1));
        return;
      }
      state.unexpected.push({ url: req.url, method: req.method });
      if (!res.headersSent) res.writeHead(404, { "content-type": "text/plain" }).end("unexpected fixture path");
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" }).end(error.message);
      else if (!res.destroyed) res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
