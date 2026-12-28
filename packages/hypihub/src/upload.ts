import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { HypiHubResponseError, withRequestDeadline } from "./http.js";
import { HypiHubHttpError, HypiHubServiceError, safeHypiHubReason } from "./errors.js";
import { extensionForMediaType } from "./media.js";
import { HypiHubOAuthError } from "./oauth.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function object(value: unknown, subject: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${subject} must be an object`);
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, subject: string): string {
  assert(typeof value === "string" && value.length > 0, `${subject} is missing`);
  return value;
}

function requiredInteger(value: unknown, subject: string): number {
  assert(typeof value === "number" && Number.isSafeInteger(value) && value > 0, `${subject} is invalid`);
  return value;
}

function apiBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/u, "");
  assert(trimmed.length > 0, "HypiHub upload base URL is empty");
  return `${trimmed.replace(/\/(?:v1beta|v1)$/iu, "")}/v1`;
}

export type HypiHubUploaderOptions = {
  readonly baseUrl: string;
  readonly requestTimeoutMs: number;
  /** Whole files per origin/credential in this process. Defaults to 8; any positive safe integer. */
  readonly uploadConcurrency?: number;
  readonly uploadPartTimeoutMs?: number;
  readonly uploadPartAttempts?: number;
  readonly fetch: typeof globalThis.fetch;
  readonly authenticatedFetch: typeof globalThis.fetch;
  readonly credentialId: string;
  /** Optional diagnostic sink. Messages exclude credentials and signed URLs. */
  readonly logger?: (message: string) => void;
};

export type HypiHubUploadInput = {
  readonly mediaType: string;
  readonly size?: number;
  /** Local disk path (such as staged `spool/<id>/inputs/0.bin`) for streaming hash and ranged multipart upload. */
  readonly filePath?: string;
  /** Repeatable stream opener used when no local `filePath` is available. */
  readonly openStream?: () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  /** Direct in-memory bytes for small payloads or tests. */
  readonly bytes?: Uint8Array;
  readonly filename?: string;
  readonly purpose?: string;
  readonly isPersonReference?: boolean;
  readonly signal?: AbortSignal;
};

type PartDeclaration = {
  readonly part_number: number;
  readonly bytes: number;
  readonly checksum_sha256: string;
};

type CompletedPart = {
  readonly part_number: number;
  readonly etag: string;
  readonly checksum_sha256: string;
};

type UploadProbe = {
  readonly byteLength: number;
  readonly sha256: string;
  readonly headBase64: string;
};

const HASH_CHUNK_BYTES = 64 * 1024;
const HEAD_BYTES = 512;
const MAX_SIGN_BATCH = 128;

function assertHTTPS(value: string, subject: string): void {
  let protocol = "";
  try { protocol = new URL(value).protocol; }
  catch { throw new Error(`${subject} is invalid`); }
  assert(protocol === "https:", `${subject} must use HTTPS`);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function probeInput(input: HypiHubUploadInput): Promise<UploadProbe> {
  const signal = input.signal;
  signal?.throwIfAborted();
  if (input.bytes !== undefined) {
    const byteLength = input.bytes.byteLength;
    assert(byteLength > 0, "HypiHub reference Resource is empty");
    if (input.size !== undefined && input.size !== byteLength) {
      throw new Error("HypiHub reference Resource size differs from its declaration");
    }
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const headBase64 = Buffer.from(input.bytes.subarray(0, HEAD_BYTES)).toString("base64");
    return { byteLength, sha256, headBase64 };
  }
  const hash = createHash("sha256");
  const head = Buffer.allocUnsafe(HEAD_BYTES);
  let headLength = 0;
  let byteLength = 0;
  const consume = (chunk: Uint8Array) => {
    if (chunk.byteLength === 0) return;
    hash.update(chunk);
    if (headLength < HEAD_BYTES) {
      const take = Math.min(HEAD_BYTES - headLength, chunk.byteLength);
      head.set(chunk.subarray(0, take), headLength);
      headLength += take;
    }
    byteLength += chunk.byteLength;
  };
  if (input.filePath !== undefined) {
    const fh = await open(input.filePath, "r");
    try {
      const scratch = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
      let position = 0;
      while (true) {
        signal?.throwIfAborted();
        const { bytesRead } = await fh.read(scratch, 0, scratch.byteLength, position);
        if (bytesRead === 0) break;
        consume(scratch.subarray(0, bytesRead));
        position += bytesRead;
      }
    } finally {
      await fh.close();
    }
  } else if (input.openStream !== undefined) {
    for await (const chunk of input.openStream()) {
      signal?.throwIfAborted();
      consume(chunk);
    }
  } else {
    throw new Error("HypiHub upload input requires filePath, openStream, or bytes");
  }
  assert(byteLength > 0, "HypiHub reference Resource is empty");
  if (input.size !== undefined && input.size !== byteLength) {
    throw new Error("HypiHub reference Resource size differs from its declaration");
  }
  return {
    byteLength,
    sha256: hash.digest("hex"),
    headBase64: head.subarray(0, headLength).toString("base64"),
  };
}

async function hashFileRange(
  fh: FileHandle,
  offset: number,
  length: number,
  scratch: Buffer,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  let remaining = length;
  let position = offset;
  while (remaining > 0) {
    signal?.throwIfAborted();
    const toRead = Math.min(remaining, scratch.byteLength);
    const { bytesRead } = await fh.read(scratch, 0, toRead, position);
    if (bytesRead === 0) throw new Error("Unexpected EOF while hashing upload part");
    hash.update(scratch.subarray(0, bytesRead));
    position += bytesRead;
    remaining -= bytesRead;
  }
  return hash.digest("base64");
}

async function readFileRange(
  fh: FileHandle,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const target = new Uint8Array(new ArrayBuffer(length));
  let filled = 0;
  while (filled < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await fh.read(target, filled, length - filled, offset + filled);
    if (bytesRead === 0) throw new Error("Unexpected EOF while reading upload part");
    filled += bytesRead;
  }
  return target;
}

async function readBoundedStream(
  stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    total += chunk.byteLength;
    assert(total <= maxBytes, "HypiHub reference exceeds the negotiated file upload byte limit");
    chunks.push(chunk);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function* streamParts(
  stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  partSize: number,
  totalBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<{ readonly index: number; readonly body: Uint8Array<ArrayBuffer> }> {
  let index = 0;
  let remainingTotal = totalBytes;
  let partCapacity = Math.min(partSize, remainingTotal);
  let current = new Uint8Array(new ArrayBuffer(partCapacity));
  let offset = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    let cursor = 0;
    while (cursor < chunk.byteLength) {
      if (remainingTotal <= 0) throw new Error("HypiHub upload stream exceeded expected byte length");
      const take = Math.min(partCapacity - offset, chunk.byteLength - cursor);
      current.set(chunk.subarray(cursor, cursor + take), offset);
      offset += take;
      cursor += take;
      remainingTotal -= take;
      if (offset === partCapacity) {
        yield { index, body: current };
        index += 1;
        if (remainingTotal > 0) {
          partCapacity = Math.min(partSize, remainingTotal);
          current = new Uint8Array(new ArrayBuffer(partCapacity));
          offset = 0;
        }
      }
    }
  }
  assert(remainingTotal === 0, "HypiHub upload stream ended before expected byte length");
}

function copyIntoArrayBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

// A backend can upload references from several operations/uploader instances.
// Bound whole file sessions, independently of each file's S3 part concurrency.
type UploadGate = { active: number; limits: Map<number, number>; waiting: (() => void)[] };
const uploadGates = new Map<string, UploadGate>();
function drainUploadGate(gate: UploadGate): void {
  const limit = Math.min(...gate.limits.keys());
  while (gate.active < limit && gate.waiting.length > 0) {
    gate.active += 1;
    gate.waiting.shift()!();
  }
}
async function acquireUploadSlot(origin: string, credentialId: string, limit: number): Promise<() => void> {
  const key = `${origin}:${credentialId}`;
  let gate = uploadGates.get(key);
  if (gate === undefined) { gate = { active: 0, limits: new Map(), waiting: [] }; uploadGates.set(key, gate); }
  // Instances sharing a credential share capacity. The strictest outstanding
  // caller wins; a lower limit drains existing work without cancelling it.
  gate.limits.set(limit, (gate.limits.get(limit) ?? 0) + 1);
  await new Promise<void>((resolve) => { gate.waiting.push(resolve); drainUploadGate(gate); });
  return () => {
    gate.active -= 1;
    const remaining = (gate.limits.get(limit) ?? 1) - 1;
    if (remaining === 0) gate.limits.delete(limit); else gate.limits.set(limit, remaining);
    drainUploadGate(gate);
    if (gate.active === 0 && gate.waiting.length === 0) uploadGates.delete(key);
  };
}

/** Uploads media using the transfer mode negotiated by the selected HypiHub service. */
export class HypiHubUploader {
  readonly baseUrl: string;
  readonly requestTimeout: number;
  readonly uploadConcurrency: number;
  readonly uploadPartTimeout: number;
  readonly uploadPartAttempts: number;
  readonly fetcher: typeof globalThis.fetch;
  readonly authenticatedFetch: typeof globalThis.fetch;
  readonly credentialId: string;
  readonly logger: (message: string) => void;

  constructor(options: HypiHubUploaderOptions) {
    this.baseUrl = apiBaseUrl(options.baseUrl);
    this.requestTimeout = requiredInteger(options.requestTimeoutMs, "HypiHub upload request timeout");
    this.uploadConcurrency = requiredInteger(options.uploadConcurrency ?? 8, "HypiHub uploadConcurrency");
    this.uploadPartTimeout = requiredInteger(options.uploadPartTimeoutMs ?? 5 * 60_000,
      "HypiHub upload part timeout");
    this.uploadPartAttempts = requiredInteger(options.uploadPartAttempts ?? 3,
      "HypiHub upload part attempts");
    assert(this.uploadPartAttempts <= 8, "HypiHub upload part attempts must be within 1..8");
    this.fetcher = options.fetch;
    this.authenticatedFetch = options.authenticatedFetch;
    this.credentialId = options.credentialId;
    this.logger = options.logger ?? (() => {});
  }

  private log(message: string): void { this.logger(message); }

  private elapsed(startedAt: number): string { return `${Date.now() - startedAt}ms`; }

  private safeReason(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return safeHypiHubReason(message);
  }

  private async json(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const existingSession = /^\/files\/uploads\/[^/]+(?:\/(?:parts|complete))?$/u.test(path);
    const deadline = Date.now() + (existingSession ? Math.min(this.requestTimeout, 120_000) : this.requestTimeout);
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        return await this.jsonOnce(path, init, Math.max(1, deadline - Date.now()), signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof HypiHubOAuthError) throw error;
        const http = error instanceof HypiHubHttpError ? error : undefined;
        // Existing-session operations are idempotent. A new session may only
        // be retried after an explicit 429 rejection, never an unknown result.
        const retryable = http !== undefined
          ? ([408, 429, 500, 502, 503, 504].includes(http.status)
            || (http.status === 409 && http.code === "upload_incomplete"))
          : existingSession;
        const rejectedCreate = path === "/files/uploads" && http?.status === 429;
        if (attempt >= 3 || !retryable || (!existingSession && !rejectedCreate)
          || http?.code === "upload_daily_limit" || http?.code === "upload_storage_limit") throw error;
        const delay = http?.retryAfterMs ?? 500 * 2 ** attempt;
        // Respect a server's retry time; do not shorten it to fit our budget.
        if (Date.now() + delay >= deadline) throw error;
        this.log(`upload control retry method=${init.method ?? "GET"} path=${path} attempt=${attempt + 2} delay_ms=${delay}`);
        await sleepAbortable(delay, signal);
      }
    }
  }

  private async jsonOnce(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    callerSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return await withRequestDeadline(timeoutMs, async ({ signal, wait }) => {
      const combined = callerSignal === undefined ? signal : AbortSignal.any([signal, callerSignal]);
      const response = await wait(this.authenticatedFetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: combined, redirect: "error",
      }));
      const text = await wait(response.text());
      let body: unknown = {};
      try { body = text.length === 0 ? {} : JSON.parse(text); }
      catch {
        if (response.ok) throw new HypiHubResponseError(`HypiHub returned invalid JSON (${response.status})`);
      }
      if (!response.ok) {
        throw new HypiHubHttpError(response.status, response, text, {
          method: init.method ?? "GET", url: `${this.baseUrl}${path}`,
        });
      }
      return object(body, "HypiHub response");
    });
  }

  private async signParts(
    uploadId: string,
    declarations: readonly PartDeclaration[],
    signal?: AbortSignal,
  ): Promise<Map<number, Record<string, unknown>>> {
    // HypiHub accepts at most 128 part declarations per signing request.
    if (declarations.length > MAX_SIGN_BATCH) {
      const signed = new Map<number, Record<string, unknown>>();
      for (let offset = 0; offset < declarations.length; offset += MAX_SIGN_BATCH) {
        for (const [number, part] of await this.signParts(uploadId, declarations.slice(offset, offset + MAX_SIGN_BATCH), signal)) {
          signed.set(number, part);
        }
      }
      return signed;
    }
    const startedAt = Date.now();
    this.log(`part signing started upload=${uploadId} parts=${declarations.length}`);
    const response = await this.json(`/files/uploads/${encodeURIComponent(uploadId)}/parts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: declarations }),
    }, signal);
    assert(Array.isArray(response.parts), "HypiHub part signing response has no parts");
    const signed = new Map<number, Record<string, unknown>>();
    for (const raw of response.parts) {
      const item = object(raw, "HypiHub signed upload part");
      const partNumber = requiredInteger(item.part_number, "HypiHub signed upload part number");
      assertHTTPS(requiredString(item.url, "HypiHub signed upload URL"), "HypiHub signed upload URL");
      object(item.headers, "HypiHub signed upload headers");
      signed.set(partNumber, item);
    }
    assert(signed.size === declarations.length, "HypiHub signed an incomplete part set");
    this.log(`part signing completed upload=${uploadId} parts=${declarations.length} elapsed=${this.elapsed(startedAt)}`);
    return signed;
  }

  private signedHeaders(value: unknown, declaration: PartDeclaration): Record<string, string> {
    const raw = object(value, "HypiHub signed upload headers");
    const headers = new Map<string, string>();
    for (const [name, headerValue] of Object.entries(raw)) {
      assert(typeof headerValue === "string", `HypiHub signed upload header ${name} is invalid`);
      headers.set(name.toLowerCase(), headerValue);
    }
    const contentLength = requiredString(headers.get("content-length"), "HypiHub signed Content-Length");
    const checksum = requiredString(headers.get("x-amz-checksum-sha256"), "HypiHub signed checksum");
    assert(contentLength === String(declaration.bytes), "HypiHub signed a different part size");
    assert(checksum === declaration.checksum_sha256, "HypiHub signed a different part checksum");
    return { "content-length": contentLength, "x-amz-checksum-sha256": checksum };
  }

  private async putPart(
    uploadId: string,
    declaration: PartDeclaration,
    initial: Record<string, unknown>,
    body: Uint8Array<ArrayBuffer>,
    callerSignal?: AbortSignal,
  ): Promise<CompletedPart> {
    let capability = initial;
    for (let attempt = 0; attempt < this.uploadPartAttempts; attempt += 1) {
      callerSignal?.throwIfAborted();
      if (attempt > 0) {
        const refreshed = await this.signParts(uploadId, [declaration], callerSignal);
        capability = refreshed.get(declaration.part_number) ?? {};
      }
      const startedAt = Date.now();
      this.log(`part upload started upload=${uploadId} part=${declaration.part_number} bytes=${declaration.bytes} attempt=${attempt + 1}`);
      try {
        return await withRequestDeadline(this.uploadPartTimeout, async ({ signal, wait }) => {
          const combined = callerSignal === undefined ? signal : AbortSignal.any([signal, callerSignal]);
          const url = requiredString(capability.url, "HypiHub signed upload URL");
          assertHTTPS(url, "HypiHub signed upload URL");
          const response = await wait(this.fetcher(url, {
            method: "PUT",
            headers: this.signedHeaders(capability.headers, declaration),
            body,
            signal: combined, redirect: "error",
          }));
          if (!response.ok) throw new Error(`S3 rejected upload part ${declaration.part_number} with HTTP ${response.status}`);
          const etag = response.headers.get("etag");
          assert(etag !== null && etag.length > 0, `S3 upload part ${declaration.part_number} returned no ETag`);
          const verified = response.headers.get("x-amz-checksum-sha256");
          assert(verified === null || verified === declaration.checksum_sha256,
            `S3 upload part ${declaration.part_number} returned a different checksum`);
          this.log(`part upload completed upload=${uploadId} part=${declaration.part_number} bytes=${declaration.bytes} attempt=${attempt + 1} elapsed=${this.elapsed(startedAt)}`);
          return {
            part_number: declaration.part_number,
            etag,
            checksum_sha256: declaration.checksum_sha256,
          };
        });
      } catch (error) {
        callerSignal?.throwIfAborted();
        this.log(`part upload failed upload=${uploadId} part=${declaration.part_number} attempt=${attempt + 1} elapsed=${this.elapsed(startedAt)} reason=${this.safeReason(error)}`);
        if (attempt + 1 < this.uploadPartAttempts) {
          this.log(`part upload retry scheduled upload=${uploadId} part=${declaration.part_number} next_attempt=${attempt + 2}`);
          await sleepAbortable(500 * (attempt + 1), callerSignal);
        }
      }
    }
    // A presigned URL is a temporary credential, so never include the fetcher's URL-bearing error.
    throw new Error(`S3 upload part ${declaration.part_number} failed after ${this.uploadPartAttempts} attempts`);
  }

  private async uploadBatchWithWorkers(
    uploadId: string,
    declarations: readonly PartDeclaration[],
    signed: ReadonlyMap<number, Record<string, unknown>>,
    requestedConcurrency: number,
    readBody: (declaration: PartDeclaration) => Promise<Uint8Array<ArrayBuffer>>,
    completed: CompletedPart[],
    signal?: AbortSignal,
  ): Promise<void> {
    let cursor = 0;
    const batchAbort = new AbortController();
    const workerSignal = signal === undefined ? batchAbort.signal : AbortSignal.any([signal, batchAbort.signal]);
    const worker = async (): Promise<void> => {
      while (!batchAbort.signal.aborted && cursor < declarations.length) {
        const localIndex = cursor;
        cursor += 1;
        const declaration = declarations[localIndex];
        assert(declaration !== undefined, "HypiHub upload part declaration is missing");
        const capability = signed.get(declaration.part_number);
        assert(capability !== undefined, `HypiHub upload part ${declaration.part_number} was not signed`);
        try {
          const body = await readBody(declaration);
          completed[declaration.part_number - 1] = await this.putPart(uploadId, declaration, capability, body, workerSignal);
        } catch (error) {
          batchAbort.abort(error);
          throw error;
        }
      }
    };
    // Let in-flight part requests settle before cancellation; otherwise a
    // surviving worker can keep uploading into a session we just aborted.
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(requestedConcurrency, declarations.length) }, worker),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  private async uploadDirect(input: HypiHubUploadInput, probe: UploadProbe, policy: Record<string, unknown>): Promise<string> {
    const uploadId = requiredString(policy.upload_id, "HypiHub upload id");
    const signal = input.signal;
    try {
      const partSize = requiredInteger(policy.part_size, "HypiHub upload part size");
      const partCount = requiredInteger(policy.part_count, "HypiHub upload part count");
      const requestedConcurrency = requiredInteger(policy.concurrency, "HypiHub upload concurrency");
      assert(requestedConcurrency <= 8, "HypiHub upload concurrency exceeds 8");
      assert(partCount <= 10_000, "HypiHub upload part count exceeds 10000");
      assert(partCount === Math.ceil(probe.byteLength / partSize), "HypiHub upload part count differs from the file size");
      this.log(`multipart upload negotiated upload=${uploadId} bytes=${probe.byteLength} part_size=${partSize} parts=${partCount} concurrency=${requestedConcurrency}`);
      const completed = new Array<CompletedPart>(partCount);

      if (input.filePath !== undefined) {
        const fh = await open(input.filePath, "r");
        try {
          const scratch = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
          for (let batchStart = 0; batchStart < partCount; batchStart += MAX_SIGN_BATCH) {
            const batchEnd = Math.min(batchStart + MAX_SIGN_BATCH, partCount);
            const declarations: PartDeclaration[] = [];
            for (let index = batchStart; index < batchEnd; index += 1) {
              const offset = index * partSize;
              const length = Math.min(partSize, probe.byteLength - offset);
              const checksum = await hashFileRange(fh, offset, length, scratch, signal);
              declarations.push({ part_number: index + 1, bytes: length, checksum_sha256: checksum });
            }
            const signed = await this.signParts(uploadId, declarations, signal);
            await this.uploadBatchWithWorkers(
              uploadId,
              declarations,
              signed,
              requestedConcurrency,
              declaration => readFileRange(fh, (declaration.part_number - 1) * partSize, declaration.bytes, signal),
              completed,
              signal,
            );
          }
        } finally {
          await fh.close();
        }
      } else if (input.bytes !== undefined) {
        const sourceBytes = input.bytes;
        for (let batchStart = 0; batchStart < partCount; batchStart += MAX_SIGN_BATCH) {
          const batchEnd = Math.min(batchStart + MAX_SIGN_BATCH, partCount);
          const declarations: PartDeclaration[] = [];
          for (let index = batchStart; index < batchEnd; index += 1) {
            const start = index * partSize;
            const part = sourceBytes.subarray(start, Math.min(start + partSize, sourceBytes.byteLength));
            declarations.push({
              part_number: index + 1,
              bytes: part.byteLength,
              checksum_sha256: createHash("sha256").update(part).digest("base64"),
            });
          }
          const signed = await this.signParts(uploadId, declarations, signal);
          await this.uploadBatchWithWorkers(
            uploadId,
            declarations,
            signed,
            requestedConcurrency,
            async declaration => {
              const start = (declaration.part_number - 1) * partSize;
              return copyIntoArrayBuffer(sourceBytes.subarray(start, start + declaration.bytes));
            },
            completed,
            signal,
          );
        }
      } else if (input.openStream !== undefined) {
        const windowSize = Math.min(MAX_SIGN_BATCH, requestedConcurrency);
        let windowEntries: { readonly declaration: PartDeclaration; readonly body: Uint8Array<ArrayBuffer> }[] = [];
        const flushWindow = async () => {
          if (windowEntries.length === 0) return;
          const entries = windowEntries;
          windowEntries = [];
          const declarations = entries.map(entry => entry.declaration);
          const byPart = new Map(entries.map(entry => [entry.declaration.part_number, entry.body]));
          const signed = await this.signParts(uploadId, declarations, signal);
          await this.uploadBatchWithWorkers(
            uploadId,
            declarations,
            signed,
            requestedConcurrency,
            async declaration => byPart.get(declaration.part_number)!,
            completed,
            signal,
          );
        };
        for await (const { index, body } of streamParts(input.openStream(), partSize, probe.byteLength, signal)) {
          windowEntries.push({
            declaration: {
              part_number: index + 1,
              bytes: body.byteLength,
              checksum_sha256: createHash("sha256").update(body).digest("base64"),
            },
            body,
          });
          if (windowEntries.length >= windowSize) await flushWindow();
        }
        await flushWindow();
      } else {
        throw new Error("HypiHub upload input requires filePath, openStream, or bytes");
      }

      const completeStartedAt = Date.now();
      this.log(`multipart complete started upload=${uploadId} parts=${partCount}`);
      const response = await this.json(`/files/uploads/${encodeURIComponent(uploadId)}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: completed }),
      }, signal);
      const url = requiredString(response.url, "HypiHub direct upload URL");
      assert(/^https:\/\//iu.test(url), "HypiHub direct upload returned no HTTPS URL");
      this.log(`multipart complete finished upload=${uploadId} parts=${partCount} elapsed=${this.elapsed(completeStartedAt)}`);
      return url;
    } catch (error) {
      this.log(`multipart upload failed upload=${uploadId} reason=${this.safeReason(error)}`);
      try { await this.json(`/files/uploads/${encodeURIComponent(uploadId)}`, { method: "DELETE" }); }
      catch (cancelError) {
        if (!(cancelError instanceof HypiHubHttpError && (cancelError.status === 404
          || (cancelError.status === 409 && cancelError.code === "upload_completed")))) {
          this.log(`upload cancellation still pending upload=${uploadId} reason=${this.safeReason(cancelError)}`);
        }
      }
      throw error instanceof HypiHubServiceError || error instanceof HypiHubHttpError || error instanceof HypiHubOAuthError
        ? error
        : new HypiHubServiceError("HYPIHUB_UPLOAD_FAILED",
          `HypiHub reference upload failed before generation submission: ${this.safeReason(error)}`);
    }
  }

  async upload(input: HypiHubUploadInput): Promise<string> {
    const release = await acquireUploadSlot(this.baseUrl, this.credentialId, this.uploadConcurrency);
    try { return await this.uploadWithSlot(input); }
    finally { release(); }
  }

  private async uploadWithSlot(input: HypiHubUploadInput): Promise<string> {
    const startedAt = Date.now();
    // Required wire checksum, not a Resource identity or a reuse key.
    const probe = await probeInput(input);
    const filename = input.filename ?? `reference.${extensionForMediaType(input.mediaType)}`;
    this.log(`upload started bytes=${probe.byteLength} mime=${input.mediaType}`);
    let policy: Record<string, unknown>;
    const policyStartedAt = Date.now();
    this.log(`upload session request started bytes=${probe.byteLength} mime=${input.mediaType}`);
    try {
      policy = await this.json("/files/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename,
          bytes: probe.byteLength,
          mime_type: input.mediaType,
          purpose: input.purpose ?? "reference",
          ...(input.isPersonReference === undefined ? {} : { is_person_reference: input.isPersonReference }),
          sha256: probe.sha256,
          head_base64: probe.headBase64,
        }),
      }, input.signal);
      this.log(`upload session request finished elapsed=${this.elapsed(policyStartedAt)}`);
    } catch (error) {
      this.log(`upload session request failed elapsed=${this.elapsed(policyStartedAt)} reason=${this.safeReason(error)}`);
      throw error;
    }
    assert(policy.upload_mode === "s3_multipart" || policy.upload_mode === "api_multipart",
      "HypiHub returned an unknown upload mode");
    const result = policy.upload_mode === "api_multipart"
      ? await this.uploadApi(input, probe, filename, policy)
      : await this.uploadDirect(input, probe, policy);
    this.log(`upload finished bytes=${probe.byteLength} mime=${input.mediaType} elapsed=${this.elapsed(startedAt)}`);
    return result;
  }

  private async uploadApi(
    input: HypiHubUploadInput,
    probe: UploadProbe,
    filename: string,
    policy: Record<string, unknown>,
  ): Promise<string> {
    const endpoint = new URL(requiredString(policy.endpoint, "HypiHub file upload endpoint"), this.baseUrl);
    assert(endpoint.href === `${this.baseUrl}/files`, "HypiHub file upload endpoint must belong to the selected service");
    const maxBytes = policy.max_bytes === undefined
      ? probe.byteLength
      : requiredInteger(policy.max_bytes, "HypiHub file upload byte limit");
    assert(probe.byteLength <= maxBytes, "HypiHub reference exceeds the negotiated file upload byte limit");
    let fileBlob: Blob;
    if (input.filePath !== undefined) {
      fileBlob = await openAsBlob(input.filePath, { type: input.mediaType });
    } else if (input.bytes !== undefined) {
      fileBlob = new Blob([copyIntoArrayBuffer(input.bytes)], { type: input.mediaType });
    } else if (input.openStream !== undefined) {
      const data = await readBoundedStream(input.openStream(), maxBytes, input.signal);
      fileBlob = new Blob([data], { type: input.mediaType });
    } else {
      throw new Error("HypiHub upload input requires filePath, openStream, or bytes");
    }
    const form = new FormData();
    form.set("file", fileBlob, filename);
    form.set("purpose", input.purpose ?? "reference");
    if (input.isPersonReference !== undefined) form.set("is_person_reference", String(input.isPersonReference));
    const response = await this.json("/files", { method: "POST", body: form }, input.signal);
    const url = requiredString(response.url, "HypiHub file upload URL");
    assertHTTPS(url, "HypiHub file upload URL");
    return url;
  }
}
