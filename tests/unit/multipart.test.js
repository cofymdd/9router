import { describe, it, expect } from "vitest";
import { MultipartError, MultipartParser, parseMultipartBoundary } from "@/sse/utils/multipart.js";

const BOUNDARY = "9router-test-boundary";

function part(name, data, { filename = null, type = null } = {}) {
  const disposition = `Content-Disposition: form-data; name="${name}"${filename === null ? "" : `; filename="${filename}"`}`;
  const contentType = type ? `\r\nContent-Type: ${type}` : "";
  return Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\n${disposition}${contentType}\r\n\r\n`),
    Buffer.from(data),
    Buffer.from("\r\n"),
  ]);
}

function multipart(parts, { closing = `--${BOUNDARY}--\r\n`, opening = null } = {}) {
  return Buffer.concat([
    ...(opening === null ? [] : [Buffer.from(opening)]),
    ...parts,
    Buffer.from(closing),
  ]);
}

function streamOf(buffer, chunkSize = buffer.length) {
  return new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < buffer.length; offset += chunkSize) {
        controller.enqueue(buffer.subarray(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
}

async function collect(parser) {
  const parts = [];
  for (;;) {
    const meta = await parser.nextPart();
    if (!meta) break;
    parts.push({ ...meta, data: await parser.readBodyBytes(1024 * 1024) });
  }
  return parts;
}

describe("parseMultipartBoundary", () => {
  it("extracts quoted and unquoted boundaries", () => {
    expect(parseMultipartBoundary('multipart/form-data; boundary="abc 123"')).toBe("abc 123");
    expect(parseMultipartBoundary("multipart/form-data; boundary=plain-value")).toBe("plain-value");
    expect(parseMultipartBoundary("multipart/form-data; charset=utf-8; boundary=abc")).toBe("abc");
  });

  it("returns null for other media types", () => {
    expect(parseMultipartBoundary("application/json")).toBeNull();
    expect(parseMultipartBoundary("audio/pcm")).toBeNull();
    expect(parseMultipartBoundary(null)).toBeNull();
  });

  it("rejects missing, oversized and malformed boundaries", () => {
    const failure = (header) => {
      try {
        parseMultipartBoundary(header);
      } catch (error) {
        return error;
      }
      throw new Error("expected a boundary failure");
    };
    expect(failure("multipart/form-data")).toBeInstanceOf(MultipartError);
    expect(failure("multipart/form-data; boundary=")).toBeInstanceOf(MultipartError);
    expect(failure(`multipart/form-data; boundary=${"a".repeat(71)}`)).toBeInstanceOf(MultipartError);
    expect(failure("multipart/form-data; boundary=\"bad\nvalue\"")).toBeInstanceOf(MultipartError);
    expect(failure('multipart/form-data; boundary="trailing "')).toBeInstanceOf(MultipartError);
  });
});

describe("MultipartParser", () => {
  it("parses fields and a file in normal ordering", async () => {
    const body = multipart([
      part("model", "audio-cpp/gigaam-e2e-rnnt"),
      part("file", Buffer.from([0, 1, 2, 255]), { filename: "audio.raw", type: "audio/pcm" }),
    ]);
    const parser = new MultipartParser(streamOf(body), BOUNDARY);
    const parts = await collect(parser);
    expect(parts.map((item) => item.name)).toEqual(["model", "file"]);
    expect(parts[0].data.toString()).toBe("audio-cpp/gigaam-e2e-rnnt");
    expect(parts[1].data).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(parts[1].filename).toBe("audio.raw");
    expect(parts[1].contentType).toBe("audio/pcm");
  });

  it("supports standard multipart ordering with the file before metadata", async () => {
    const body = multipart([
      part("file", Buffer.from("RIFF"), { filename: "audio.wav", type: "audio/wav" }),
      part("model", "audio-cpp/gigaam-e2e-rnnt"),
      part("language", "ru"),
    ]);
    const parts = await collect(new MultipartParser(streamOf(body), BOUNDARY));
    expect(parts.map((item) => item.name)).toEqual(["file", "model", "language"]);
    expect(parts[0].data.toString()).toBe("RIFF");
  });

  it("emits file bytes before the upload finishes", async () => {
    let controller;
    let sourceCancel;
    const source = new ReadableStream({
      start(value) {
        controller = value;
        value.enqueue(Buffer.concat([
          Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.raw"\r\n\r\n`),
          Buffer.from([1, 2, 3, 4]),
        ]));
      },
      cancel(reason) {
        sourceCancel = reason;
      },
    });
    const parser = new MultipartParser(source, BOUNDARY);
    const meta = await parser.nextPart();
    expect(meta.name).toBe("file");
    const body = parser.bodyStream();
    const reader = body.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(sourceCancel).toBeUndefined();
    controller.enqueue(Buffer.from(`\r\n--${BOUNDARY}--\r\n`));
    controller.close();
    expect((await reader.read()).done).toBe(true);
  });

  it("does not complete a live file stream when another part follows", async () => {
    const body = multipart([
      part("file", Buffer.from([1, 2, 3, 4]), { filename: "a.pcm" }),
      part("language", "ru"),
    ]);
    const parser = new MultipartParser(streamOf(body, 3), BOUNDARY);
    await parser.nextPart();
    await expect(new Response(parser.bodyStream()).arrayBuffer()).rejects.toThrow("last part");
  });

  it("reassembles a boundary split across single-byte chunks", async () => {
    const body = multipart([
      part("model", "audio-cpp/gigaam-stream-160"),
      part("file", Buffer.from([9, 8, 7, 6, 5]), { filename: "a.raw" }),
    ]);
    const parser = new MultipartParser(streamOf(body, 1), BOUNDARY);
    const parts = await collect(parser);
    expect(parts[1].data).toEqual(Buffer.from([9, 8, 7, 6, 5]));
  });

  it("does not confuse delimiter-like bytes inside the body", async () => {
    const audio = Buffer.from(`\r\n--${BOUNDARY.slice(0, -1)}X\r\n--not-the-boundary`);
    const body = multipart([part("file", audio, { filename: "a.raw" })]);
    const parser = new MultipartParser(streamOf(body, 3), BOUNDARY);
    const meta = await parser.nextPart();
    expect(meta.name).toBe("file");
    expect(await parser.readBodyBytes()).toEqual(audio);
  });

  it("parses an empty file part", async () => {
    const body = multipart([part("file", Buffer.alloc(0), { filename: "empty.wav" })]);
    const parts = await collect(new MultipartParser(streamOf(body, 2), BOUNDARY));
    expect(parts).toHaveLength(1);
    expect(parts[0].data.length).toBe(0);
  });

  it("accepts a final boundary without a trailing CRLF and a leading CRLF preamble", async () => {
    const body = multipart(
      [part("model", "m")],
      { opening: "\r\n", closing: `--${BOUNDARY}--` },
    );
    const parts = await collect(new MultipartParser(streamOf(body, 5), BOUNDARY));
    expect(parts[0].data.toString()).toBe("m");
  });

  it("decodes UTF-8 metadata and filename* values", async () => {
    const body = multipart([
      part("language", "українська"),
      part("prompt", "hello"),
    ]);
    const parts = await collect(new MultipartParser(streamOf(body, 7), BOUNDARY));
    expect(parts[0].data.toString("utf8")).toBe("українська");

    const extended = Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename*=UTF-8''%D0%B3%D0%BE%D0%BB%D0%BE%D1%81.wav\r\n\r\nx\r\n--${BOUNDARY}--\r\n`,
    );
    const meta = await new MultipartParser(streamOf(extended, 4), BOUNDARY).nextPart();
    expect(meta.filename).toBe("голос.wav");
  });

  it("reports truncated bodies, oversized fields and too many parts", async () => {
    const truncated = multipart([part("file", Buffer.from([1, 2, 3]), { filename: "a" })], { closing: "" });
    const parser = new MultipartParser(streamOf(truncated), BOUNDARY);
    await parser.nextPart();
    await expect(parser.readBodyBytes()).rejects.toBeInstanceOf(MultipartError);

    const fields = new MultipartParser(
      streamOf(multipart([part("model", "12345")])),
      BOUNDARY,
      { maxFieldBytes: 4 },
    );
    await fields.nextPart();
    await expect(fields.readBodyText()).rejects.toMatchObject({ status: 413 });

    const many = new MultipartParser(
      streamOf(multipart([part("a", "1"), part("b", "2")])),
      BOUNDARY,
      { maxParts: 1 },
    );
    await many.nextPart();
    await expect(many.nextPart()).rejects.toMatchObject({ status: 413 });
  });

  it("cancels the source when the part stream is cancelled", async () => {
    let cancelled = false;
    let controller;
    const source = new ReadableStream({
      start(value) {
        controller = value;
        value.enqueue(Buffer.concat([
          Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\n`),
          Buffer.from([1, 2, 3]),
        ]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const parser = new MultipartParser(source, BOUNDARY);
    await parser.nextPart();
    const reader = parser.bodyStream().getReader();
    await reader.read();
    await reader.cancel("client left");
    expect(cancelled).toBe(true);
  });
});
