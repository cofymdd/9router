// Streaming multipart/form-data reader for the audio routes.
//
// `Request.formData()` buffers the whole body and cannot hand a file part to
// the caller before the upload ends, which is exactly what live PCM ingestion
// needs. This reader keeps at most one chunk plus a boundary prefix in memory:
// `readBodyChunk()` emits everything that cannot be part of the next
// `\r\n--boundary` delimiter, so a file part can be piped upstream while the
// client is still sending it.

import { Buffer } from "node:buffer";

const DEFAULT_MAX_HEADER_BYTES = 16 * 1024;
const DEFAULT_MAX_FIELD_BYTES = 64 * 1024;
const DEFAULT_MAX_TOTAL_FIELD_BYTES = 256 * 1024;
const DEFAULT_MAX_PARTS = 64;
const MAX_BOUNDARY_LENGTH = 70;
const BOUNDARY_CHARS = /^[0-9A-Za-z'()+_,./:=? -]+$/;

export class MultipartError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "MultipartError";
    this.status = status;
  }
}

// Parse `; key=value; key="quoted value"` parameters. Quoted strings keep
// escaped characters and semicolons, so a boundary containing `;` survives.
function parseParameters(input) {
  const out = new Map();
  let i = 0;
  while (i < input.length) {
    while (i < input.length && (input[i] === ";" || input[i] === " " || input[i] === "\t")) i++;
    if (i >= input.length) break;
    let name = "";
    while (i < input.length && input[i] !== "=" && input[i] !== ";") name += input[i++];
    name = name.trim().toLowerCase();
    if (input[i] !== "=") {
      if (name) out.set(name, "");
      continue;
    }
    i++;
    let value = "";
    if (input[i] === '"') {
      i++;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < input.length) i++;
        value += input[i++];
      }
      if (input[i] === '"') i++;
    } else {
      while (i < input.length && input[i] !== ";") value += input[i++];
      value = value.trim();
    }
    if (name) out.set(name, value);
  }
  return out;
}

function decodeExtendedValue(value) {
  if (typeof value !== "string") return value;
  const match = /^[^']*'[^']*'(.*)$/.exec(value);
  if (!match) return value;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function parseDisposition(value) {
  if (typeof value !== "string") return null;
  const semi = value.indexOf(";");
  const kind = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (kind !== "form-data") return null;
  const params = parseParameters(semi === -1 ? "" : value.slice(semi + 1));
  const name = params.get("name");
  if (typeof name !== "string" || !name) return null;
  const filename = params.has("filename")
    ? params.get("filename")
    : params.has("filename*")
      ? decodeExtendedValue(params.get("filename*"))
      : null;
  return { name, filename };
}

function parseHeaders(block) {
  const headers = new Map();
  let current = null;
  for (const line of block.split("\r\n")) {
    if (!line) continue;
    if ((line[0] === " " || line[0] === "\t") && current) {
      headers.set(current, `${headers.get(current)} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) throw new MultipartError("Malformed multipart part header");
    current = line.slice(0, colon).trim().toLowerCase();
    headers.set(current, line.slice(colon + 1).trim());
  }
  return headers;
}

function mediaType(contentType) {
  if (typeof contentType !== "string") return "";
  const semi = contentType.indexOf(";");
  return (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
}

/**
 * Extract the form-data boundary from a Content-Type header.
 * Returns null when the request is not multipart/form-data and throws a
 * MultipartError (400) when it is multipart but the boundary is unusable.
 */
export function parseMultipartBoundary(contentType) {
  if (mediaType(contentType) !== "multipart/form-data") return null;
  const semi = contentType.indexOf(";");
  const params = parseParameters(semi === -1 ? "" : contentType.slice(semi + 1));
  const boundary = params.get("boundary");
  if (typeof boundary !== "string" || !boundary) throw new MultipartError("Missing multipart boundary");
  if (boundary.length > MAX_BOUNDARY_LENGTH) throw new MultipartError("Multipart boundary is too long");
  if (!BOUNDARY_CHARS.test(boundary) || boundary.endsWith(" ")) throw new MultipartError("Invalid multipart boundary");
  return boundary;
}

// Length of the buffer suffix that is still a prefix of the delimiter. Bytes
// before that suffix can be emitted without risking a split delimiter.
function partialDelimiterLength(buffer, delimiter) {
  const max = Math.min(buffer.length, delimiter.length - 1);
  for (let length = max; length > 0; length--) {
    if (buffer.subarray(buffer.length - length).equals(delimiter.subarray(0, length))) return length;
  }
  return 0;
}

export class MultipartParser {
  constructor(stream, boundary, options = {}) {
    if (!stream || typeof stream.getReader !== "function") throw new MultipartError("Missing multipart body");
    if (typeof boundary !== "string" || !boundary) throw new MultipartError("Missing multipart boundary");
    this.reader = stream.getReader();
    this.delimiter = Buffer.from(`\r\n--${boundary}`, "latin1");
    this.firstDelimiter = Buffer.from(`--${boundary}`, "latin1");
    this.buffer = Buffer.alloc(0);
    this.phase = "start"; // start → headers → body → headers … → done
    this.part = null;
    this.parts = 0;
    this.fieldBytes = 0;
    this.sourceDone = false;
    this.cancelled = false;
    this.maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
    this.maxFieldBytes = options.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES;
    this.maxTotalFieldBytes = options.maxTotalFieldBytes ?? DEFAULT_MAX_TOTAL_FIELD_BYTES;
    this.maxParts = options.maxParts ?? DEFAULT_MAX_PARTS;
  }

  _append(chunk) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, bytes]) : bytes;
  }

  _consume(length) {
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  async _fill() {
    if (this.sourceDone) return false;
    const { done, value } = await this.reader.read();
    if (done) {
      this.sourceDone = true;
      return false;
    }
    if (value?.byteLength) this._append(value);
    return true;
  }

  async _ensure(length) {
    while (this.buffer.length < length && !this.sourceDone) await this._fill();
    return this.buffer.length >= length;
  }

  async _readHeaderBlock() {
    for (;;) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end !== -1) {
        const block = this.buffer.subarray(0, end).toString("latin1");
        this._consume(end + 4);
        return block;
      }
      if (this.buffer.length > this.maxHeaderBytes) throw new MultipartError("Multipart headers exceed the size limit", 413);
      if (!(await this._fill())) throw new MultipartError("Truncated multipart body");
    }
  }

  async _readBoundaryLine() {
    if (!(await this._ensure(2))) throw new MultipartError("Truncated multipart body");
    const marker = this.buffer.subarray(0, 2).toString("latin1");
    this._consume(2);
    if (marker === "\r\n") {
      this.phase = "headers";
      return;
    }
    if (marker === "--") {
      if (this.buffer.subarray(0, 2).toString("latin1") === "\r\n") this._consume(2);
      this.phase = "done";
      return;
    }
    throw new MultipartError("Malformed multipart boundary");
  }

  async _readFirstBoundary() {
    if (!(await this._ensure(this.firstDelimiter.length))) throw new MultipartError("Truncated multipart body");
    if (!this.buffer.subarray(0, this.firstDelimiter.length).equals(this.firstDelimiter)) {
      // A leading CRLF before the first delimiter is legal preamble.
      if (this.buffer.subarray(0, 2).toString("latin1") === "\r\n") this._consume(2);
      else throw new MultipartError("Invalid multipart boundary");
      if (!(await this._ensure(this.firstDelimiter.length))) throw new MultipartError("Truncated multipart body");
      if (!this.buffer.subarray(0, this.firstDelimiter.length).equals(this.firstDelimiter)) {
        throw new MultipartError("Invalid multipart boundary");
      }
    }
    this._consume(this.firstDelimiter.length);
    await this._readBoundaryLine();
  }

  async _finishPart() {
    if (this.phase !== "body" || !this.part?.bodyEnded) return;
    this.part = null;
    await this._readBoundaryLine();
  }

  /** Return the next part descriptor, or null after the closing boundary. */
  async nextPart() {
    if (this.cancelled) throw new MultipartError("Multipart body was cancelled");
    if (this.phase === "body") await this.skipPart();
    if (this.phase === "done") return null;
    if (this.phase === "start") await this._readFirstBoundary();
    if (this.phase === "done") return null;
    if (this.phase !== "headers") throw new MultipartError("Malformed multipart body");
    if (this.parts >= this.maxParts) throw new MultipartError("Too many multipart parts", 413);

    const headers = parseHeaders(await this._readHeaderBlock());
    const disposition = parseDisposition(headers.get("content-disposition"));
    if (!disposition) throw new MultipartError("Multipart part is missing a form-data name");
    const part = {
      name: disposition.name,
      filename: disposition.filename,
      contentType: headers.get("content-type") || null,
      headers,
    };
    this.part = part;
    this.parts += 1;
    this.phase = "body";
    return part;
  }

  /**
   * Read the current part body chunk by chunk. Returns null once the part is
   * complete; the delimiter and the next boundary line are consumed by then.
   */
  async readBodyChunk() {
    if (this.cancelled) throw new MultipartError("Multipart body was cancelled");
    if (this.phase !== "body" || !this.part) throw new MultipartError("No multipart part is being read");
    if (this.part.bodyEnded) {
      await this._finishPart();
      return null;
    }
    for (;;) {
      const end = this.buffer.indexOf(this.delimiter);
      if (end !== -1) {
        const chunk = this._consume(end);
        this._consume(this.delimiter.length);
        this.part.bodyEnded = true;
        if (!chunk.length) {
          await this._finishPart();
          return null;
        }
        return chunk;
      }
      const held = partialDelimiterLength(this.buffer, this.delimiter);
      const safe = this.buffer.length - held;
      if (safe > 0) return this._consume(safe);
      if (!(await this._fill())) throw new MultipartError("Truncated multipart body");
    }
  }

  /** Drain the current part without retaining its bytes. */
  async skipPart() {
    while (this.phase === "body") {
      const chunk = await this.readBodyChunk();
      if (!chunk) break;
    }
  }

  /** Read the current part body into a Buffer, bounded by `limit`. */
  async readBodyBytes(limit = this.maxFieldBytes) {
    const chunks = [];
    let size = 0;
    for (;;) {
      const chunk = await this.readBodyChunk();
      if (!chunk) break;
      size += chunk.length;
      if (limit != null && size > limit) {
        throw new MultipartError(`Multipart part exceeds the ${limit}-byte limit`, 413);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }

  /** Read the current part body as UTF-8 metadata text. */
  async readBodyText(limit = this.maxFieldBytes) {
    const bytes = await this.readBodyBytes(limit);
    this.fieldBytes += bytes.length;
    if (this.fieldBytes > this.maxTotalFieldBytes) {
      throw new MultipartError("Multipart metadata exceeds the size limit", 413);
    }
    return bytes.toString("utf8");
  }

  /**
   * Expose the current file part as a ReadableStream. Pull-based: the source
   * is read only as fast as the consumer (a fetch body or a converter) asks.
   */
  bodyStream() {
    const parser = this;
    return new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await parser.readBodyChunk();
          if (chunk) controller.enqueue(chunk);
          else if (parser.phase !== "done") throw new MultipartError("The live file must be the last part");
          else controller.close();
        } catch (error) {
          controller.error(error);
          await parser.cancel(error);
        }
      },
      async cancel(reason) {
        await parser.cancel(reason);
      },
    });
  }

  async cancel(reason) {
    if (this.cancelled) return;
    this.cancelled = true;
    this.phase = "done";
    this.part = null;
    this.buffer = Buffer.alloc(0);
    try {
      await this.reader.cancel(reason);
    } catch {
      // The source may already be errored or closed.
    } finally {
      try {
        this.reader.releaseLock();
      } catch {
        // Already released.
      }
    }
  }
}
