import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** A transfer may take as long as it needs, but not stop moving for longer than this. */
const downloadIdleMs = 60_000;
const uploadIdleMs = 120_000;

export class TransferHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "TransferHttpError";
  }
}

/** What arrived is not what was announced. */
export class TransferMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferMismatchError";
  }
}

/** Downloads an `https:`, `http:` or `file:` URL into a new file and checks its size and SHA-256. */
export async function downloadFile(input: {
  readonly url: string;
  readonly target: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (fraction: number) => void;
}): Promise<{ readonly bytes: number; readonly sha256: string }> {
  const { target, bytes: expected, signal, onProgress } = input;
  signal?.throwIfAborted();
  const idle = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new Error(`The download stopped: no data arrived for ${downloadIdleMs / 1000} seconds.`)), downloadIdleMs);
  };
  const stop = signal === undefined ? idle.signal : AbortSignal.any([signal, idle.signal]);
  const file = await open(target, "wx");
  try {
    alive();
    let body: AsyncIterable<Uint8Array>;
    if (input.url.startsWith("file:")) {
      body = createReadStream(fileURLToPath(input.url), { signal: stop });
    } else {
      // The address carries its own permission, so it is never handed on to wherever a redirect points.
      const response = await fetch(input.url, { signal: stop, redirect: "error" });
      if (response.status !== 200 || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        throw new TransferHttpError(response.status, `The download failed (HTTP ${response.status}).`);
      }
      body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    }
    const hash = createHash("sha256");
    let received = 0;
    let reported = 0;
    for await (const chunk of body) {
      alive();
      received += chunk.byteLength;
      if (expected !== undefined && received > expected) throw new TransferMismatchError(`The file is larger than the expected ${expected} bytes.`);
      hash.update(chunk);
      await file.appendFile(chunk);
      if (expected !== undefined && onProgress !== undefined && (Date.now() - reported >= 100 || received === expected)) {
        reported = Date.now();
        onProgress(received / expected);
      }
    }
    const sha256 = hash.digest("hex");
    if (expected !== undefined && received !== expected) {
      throw new TransferMismatchError(`The file has ${received} bytes instead of the expected ${expected}.`);
    }
    if (input.sha256 !== undefined && sha256 !== input.sha256.toLowerCase()) throw new TransferMismatchError("The file does not match its SHA-256.");
    return { bytes: received, sha256 };
  } catch (error) {
    // An aborted fetch rejects with its own error. The reason says what happened.
    if (stop.aborted) throw stop.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    await file.close();
  }
}

export type UploadFileInput = {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly address: string;
  readonly bytes: number;
  /** Sends the file as the last field of a form, after these fields in their order. */
  readonly form?: readonly (readonly [name: string, value: string])[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (fraction: number) => void;
};

/** What stands around the file in the body of a request. */
function envelope(form: UploadFileInput["form"]): { readonly head: Buffer; readonly tail: Buffer; readonly type?: string } {
  if (form === undefined) return { head: Buffer.alloc(0), tail: Buffer.alloc(0) };
  const boundary = `hypit-${randomUUID()}`;
  const fields = form.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join("");
  return {
    head: Buffer.from(`${fields}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="file"\r\n\r\n`),
    tail: Buffer.from(`\r\n--${boundary}--\r\n`),
    type: `multipart/form-data; boundary=${boundary}`,
  };
}

function sendFile(input: UploadFileInput): Promise<{ readonly status: number; readonly body: string }> {
  const source = createReadStream(input.address);
  const { head, tail, type } = envelope(input.form);
  return new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
    const url = new URL(input.url);
    // `fetch` gives up on a request that has not been answered after five minutes, even while it is still sending.
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: input.method ?? (input.form === undefined ? "PUT" : "POST"),
      headers: {
        "content-length": String(head.length + input.bytes + tail.length),
        ...(type === undefined ? {} : { "content-type": type }),
        ...input.headers,
      },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => { if (chunks.length < 64) chunks.push(chunk); });
      response.once("error", reject);
      response.once("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.setTimeout(uploadIdleMs, () => request.destroy(new Error(`The upload stopped: nothing moved for ${uploadIdleMs / 1000} seconds.`)));
    request.once("error", reject);
    let sent = 0;
    source.on("data", chunk => {
      sent += chunk.length;
      input.onProgress?.(sent / input.bytes);
    });
    source.once("error", error => request.destroy(error));
    source.once("end", () => request.end(tail));
    request.write(head);
    source.pipe(request, { end: false });
  }).finally(() => source.destroy());
}

const uploadAttempts = 4;

/** Sends a file to a signed address and repeats the request after a failure that may pass. */
export async function uploadFile(input: UploadFileInput): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    input.signal?.throwIfAborted();
    let failure: Error;
    try {
      const { status, body } = await sendFile(input);
      // 412: the address can be written once, and an earlier attempt did arrive.
      if ((status >= 200 && status < 300) || status === 412) return;
      const reason = /<Message>([^<]+)<\/Message>/u.exec(body)?.[1];
      failure = new TransferHttpError(status, `The upload failed (HTTP ${status})${reason === undefined ? "." : `: ${reason}`}`);
      if (status !== 408 && status !== 429 && status < 500) throw failure;
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof TransferHttpError && error.status !== 408 && error.status !== 429 && error.status < 500) throw error;
      failure = error instanceof Error ? error : new Error(String(error));
    }
    if (attempt === uploadAttempts) throw failure;
    await delay(500 * 2 ** (attempt - 1), undefined, input.signal === undefined ? {} : { signal: input.signal });
  }
}
