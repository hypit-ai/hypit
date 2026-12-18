import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, unlink, utimes, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertAudioProgram,
  type AudioMixdownMaterializeRequest,
  type AudioMixdownReadOptions,
  type AudioMixdownStore,
  type AudioProgram,
  type RenderedAudio,
} from "@hypit/picture-program/audio";
import type { TemporalRange } from "@hypit/temporal";
import { LocalDiskCacheQuotaManager } from "./disk-cache-quota.js";
import type { HostCpuGate } from "./hardware-gate.js";
import {
  audioInterval,
  buildPcm16Wav,
  buildPcmWavHeader,
  childAudioPreparation,
  previewChildAudioBytes,
  quantizeF32ToS16,
  quantizeF32ToS24,
  renderAudioProgramBufferLocally,
  resolveLocalAudioFormatSpec,
  withAudioGraph,
} from "./media/delivery.js";
import { pcmSampleIndex } from "./media/pcm-clock.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./media/toolchain.js";
import { terminateLocalChildGracefully } from "./process-tree.js";

/** Bump whenever audio mixdown hashing, filtergraph semantics, or f32le layout changes. */
export const AUDIO_MIXDOWN_SIGNATURE_VERSION = 1;

const COPY_CHUNK_BYTES = 1024 * 1024; // 1 MiB (divisible by 8 = stereo f32le frame)
const ENCODE_PIPE_CHUNK_BYTES = 256 * 1024; // 256 KiB (divisible by 8)

type AudioMixdownMetadataRecord = {
  readonly version: number;
  readonly signature: string;
  readonly fileName: string;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly sampleFrames: number;
  readonly sampleFormat: "f32le";
  readonly bytes: number;
  readonly updatedAt: number;
};

type DiskMixdownHit = {
  readonly signature: string;
  readonly pcmPath: string;
};

type StreamWaiter = {
  readonly needBytes: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
};

type ActiveMixdownStream = {
  readonly key: string;
  readonly scope: string;
  readonly signature: string;
  readonly irKey: string;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly totalSamples: number;
  readonly expectedBytes: number;
  readonly scopeDir: string;
  readonly tmpPcmPath: string;
  readonly finalPcmPath: string;
  readonly finalMetaPath: string;
  readonly controller: AbortController;
  readonly waiters: Set<StreamWaiter>;
  demanded: boolean;
  preempted: boolean;
  writtenBytes: number;
  done: boolean;
  flushing: boolean;
  error: unknown;
  writeHandle: FileHandle | undefined;
  committedPath: string | undefined;
  activeReads: number;
  drainReadsResolvers: Array<() => void>;
  commitResolvers: Array<() => void>;
  task: Promise<void>;
};

type PendingAudioPrewarm = {
  readonly program: AudioProgram;
  readonly irKey: string;
};

export type LocalAudioMixdownStoreOptions = {
  readonly directory: string;
  readonly tools?: LocalMediaToolchainOptions;
  readonly ffmpegPath?: string;
  readonly cpuGate?: HostCpuGate;
  readonly diskCacheQuota?: LocalDiskCacheQuotaManager;
};

function sanitizeSegment(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 96);
  return clean.length > 0 ? clean : "default";
}

function canonicalValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $num: "NaN" };
    if (!Number.isFinite(value)) return { $num: value > 0 ? "Infinity" : "-Infinity" };
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = canonicalValue(entry);
      }
    }
    return out;
  }
  return String(value);
}

function canonicalizeAudioProgram(program: AudioProgram, mediaAddresses: Set<string>): unknown {
  const idMap = new Map<string, string>();
  const nodes: unknown[] = [];

  const visit = (id: string): string => {
    const existing = idMap.get(id);
    if (existing !== undefined) return existing;
    const node = program.nodes[id];
    if (node === undefined) throw new Error(`Audio Program references missing node ${id}.`);
    const canonicalId = `#${idMap.size}`;
    idMap.set(id, canonicalId);
    const slot = nodes.length;
    nodes.push(null);

    let serialized: unknown;
    switch (node.kind) {
      case "silence":
        serialized = { kind: "silence" };
        break;
      case "media":
        mediaAddresses.add(node.media.resource.address);
        serialized = {
          kind: "media",
          media: canonicalValue(node.media),
          targetStart: canonicalValue(node.targetStart),
          targetRange: canonicalValue(node.targetRange),
          mapping: canonicalValue(node.mapping),
        };
        break;
      case "composition":
        serialized = {
          kind: "composition",
          program: canonicalizeAudioProgram(node.program, mediaAddresses),
          targetStart: canonicalValue(node.targetStart),
          mapping: canonicalValue(node.mapping),
          ...(node.boundaries === undefined ? {} : { boundaries: canonicalValue(node.boundaries) }),
        };
        break;
      case "restrict":
        serialized = {
          kind: "restrict",
          input: visit(node.input),
          range: canonicalValue(node.range),
        };
        break;
      case "mix":
        serialized = {
          kind: "mix",
          inputs: node.inputs.map(visit),
        };
        break;
      case "automation":
        serialized = {
          kind: "automation",
          input: visit(node.input),
          gain: canonicalValue(node.gain ?? 1),
          pan: canonicalValue(node.pan ?? 0),
        };
        break;
      case "process": {
        const inputs: Record<string, string> = {};
        for (const key of Object.keys(node.inputs).sort()) {
          inputs[key] = visit(node.inputs[key]!);
        }
        serialized = {
          kind: "process",
          inputs,
          program: canonicalValue(node.program),
        };
        break;
      }
    }
    nodes[slot] = serialized;
    return canonicalId;
  };

  const root = visit(program.root);
  return {
    sampleRate: program.sampleRate,
    channels: program.channels,
    duration: canonicalValue(program.domain.duration),
    root,
    nodes,
  };
}

function computeAudioProgramIrKey(program: AudioProgram): string {
  assertAudioProgram(program);
  const graph = canonicalizeAudioProgram(program, new Set<string>());
  return createHash("sha256").update(JSON.stringify(graph)).digest("hex").slice(0, 32);
}

/**
 * Compute a deterministic content-addressed SHA-256 signature for a compiled `AudioProgram`.
 * Covers DAG-canonicalized IR (independent of node ID naming or object key order),
 * every referenced source media file's `(size, mtimeNs)`, `AUDIO_MIXDOWN_SIGNATURE_VERSION`,
 * output PCM format (`f32le`), and the local FFmpeg version fingerprint.
 */
export async function computeAudioMixdownSignature(
  program: AudioProgram,
  ffmpegFingerprint: string,
): Promise<string> {
  assertAudioProgram(program);
  const mediaAddresses = new Set<string>();
  const graph = canonicalizeAudioProgram(program, mediaAddresses);
  const sortedAddresses = [...mediaAddresses].sort();
  const mediaFiles = await Promise.all(sortedAddresses.map(async (address) => {
    const info = await stat(address, { bigint: true });
    if (!info.isFile()) throw new Error(`Audio source is not a file: ${address}.`);
    return [address, info.size.toString(), info.mtimeNs.toString()] as const;
  }));
  const payload = JSON.stringify({
    version: AUDIO_MIXDOWN_SIGNATURE_VERSION,
    sampleFormat: "f32le",
    ffmpegFingerprint,
    sampleRate: program.sampleRate,
    channels: program.channels,
    totalSamples: pcmSampleIndex(program.domain.duration, program.sampleRate),
    graph,
    mediaFiles,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

async function probeFfmpegFingerprint(ffmpegPath: string): Promise<string> {
  return await new Promise<string>((resolve) => {
    let output = "";
    const child = spawn(ffmpegPath, ["-version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (output.length < 512) output += chunk.toString("utf8");
    });
    child.once("error", () => resolve(`unknown:${ffmpegPath}`));
    child.once("close", () => {
      const firstLine = output.split(/\r?\n/u)[0]?.trim() ?? "";
      resolve(firstLine.length > 0 ? firstLine : `unknown:${ffmpegPath}`);
    });
  });
}

async function readExactFromHandle(
  handle: FileHandle,
  position: number,
  byteLength: number,
): Promise<Uint8Array> {
  const out = Buffer.allocUnsafe(byteLength);
  let offset = 0;
  while (offset < byteLength) {
    const { bytesRead } = await handle.read(out, offset, byteLength - offset, position + offset);
    if (bytesRead <= 0) {
      throw new Error(`Unexpected EOF while reading audio mixdown at byte ${position + offset} (expected ${byteLength} bytes).`);
    }
    offset += bytesRead;
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

async function writeExactToHandle(handle: FileHandle, bytes: Uint8Array, position?: number): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = position === undefined
      ? await handle.write(bytes, offset, bytes.byteLength - offset)
      : await handle.write(bytes, offset, bytes.byteLength - offset, position + offset);
    if (bytesWritten <= 0) throw new Error("Short write while writing audio file.");
    offset += bytesWritten;
  }
}

/**
 * Host-owned content-addressed `f32le` audio mixdown cache & single-stream producer.
 * Symmetric with `LocalRenderSegmentStore`:
 * - Single authoritative signature over compiled `AudioProgram` IR + source disk stat + version/FFmpeg fingerprint
 * - Single progressive FFmpeg master pass streaming to `.tmp.<uuid>.pcm` with atomic rename to `<sig>.pcm` + `<sig>.json`
 * - Zero in-memory PCM cap (uses `pread` slicing for preview and streaming quantization/encoding for export)
 * - Clean separation between cancellable idle `prewarm()` and active playback/export demand.
 */
export class LocalAudioMixdownStore implements AudioMixdownStore {
  readonly #root: string;
  readonly #ffmpegPath: string;
  readonly #cpuGate: HostCpuGate | undefined;
  readonly #diskCacheQuota: LocalDiskCacheQuotaManager | undefined;
  readonly #activeByKey = new Map<string, ActiveMixdownStream>();
  readonly #pendingPrewarm = new Map<string, PendingAudioPrewarm>();
  readonly #clearingScopes = new Map<string, Promise<void>>();
  readonly #unsubscribePriorityPreempt: (() => void) | undefined;
  readonly #unsubscribePriorityIdle: (() => void) | undefined;
  #ffmpegFingerprintPromise: Promise<string> | undefined;
  #closed = false;

  constructor(options: LocalAudioMixdownStoreOptions) {
    this.#root = options.directory;
    this.#ffmpegPath = options.ffmpegPath ?? resolveLocalMediaToolchain(options.tools).ffmpegPath;
    this.#cpuGate = options.cpuGate;
    this.#diskCacheQuota = options.diskCacheQuota;
    this.#unsubscribePriorityPreempt = this.#cpuGate?.onPriorityPreempt((reason) => {
      // Defer preemption to the microtask boundary so priority exports that acquire `cpuGate`
      // and immediately invoke `materializeAudioFile` in the same turn can claim & reuse an
      // already-running prewarm of the exact same composition before idle-only streams abort.
      queueMicrotask(() => {
        if (this.#closed || this.#cpuGate?.isPriorityBusy() !== true) return;
        this.#preemptIdleStreams(reason);
      });
    });
    this.#unsubscribePriorityIdle = this.#cpuGate?.onPriorityIdle(() => {
      this.#drainPendingPrewarms();
    });
  }

  #claimMatchingIdleStream(scope: string, program: AudioProgram): void {
    if (this.#activeByKey.size === 0) return;
    let irKey: string;
    try {
      irKey = computeAudioProgramIrKey(program);
    } catch {
      return;
    }
    for (const stream of this.#activeByKey.values()) {
      if (stream.scope === scope && stream.irKey === irKey) {
        stream.demanded = true;
      }
    }
  }

  #preemptIdleStreams(reason: string): void {
    for (const stream of [...this.#activeByKey.values()]) {
      if (stream.demanded || stream.done || stream.flushing || stream.writtenBytes >= stream.expectedBytes) {
        continue;
      }
      stream.preempted = true;
      stream.controller.abort(new DOMException(reason, "AbortError"));
    }
  }

  #drainPendingPrewarms(): void {
    if (this.#closed || this.#cpuGate?.isPriorityBusy() === true) return;
    for (const [scope, entry] of [...this.#pendingPrewarm.entries()]) {
      void this.#resolveSource(scope, entry.program, "prewarm", undefined, entry.irKey).catch(() => undefined);
    }
  }

  get directory(): string {
    return this.#root;
  }

  #scopeDir(scope: string): string {
    return join(this.#root, sanitizeSegment(scope));
  }

  #ffmpegFingerprint(): Promise<string> {
    this.#ffmpegFingerprintPromise ??= probeFfmpegFingerprint(this.#ffmpegPath);
    return this.#ffmpegFingerprintPromise;
  }

  async #probeDisk(scope: string, signature: string, program: AudioProgram): Promise<DiskMixdownHit | undefined> {
    const scopeDir = this.#scopeDir(scope);
    const metaPath = join(scopeDir, `${signature}.json`);
    const pcmPath = join(scopeDir, `${signature}.pcm`);
    const totalSamples = pcmSampleIndex(program.domain.duration, program.sampleRate);
    const expectedBytes = totalSamples * program.channels * 4;
    try {
      const [raw, pcmInfo] = await Promise.all([
        readFile(metaPath, "utf8"),
        stat(pcmPath),
      ]);
      const meta = JSON.parse(raw) as Partial<AudioMixdownMetadataRecord>;
      if (
        meta.version !== AUDIO_MIXDOWN_SIGNATURE_VERSION
        || meta.signature !== signature
        || meta.fileName !== `${signature}.pcm`
        || meta.sampleFormat !== "f32le"
        || meta.sampleRate !== program.sampleRate
        || meta.channels !== program.channels
        || meta.sampleFrames !== totalSamples
        || meta.bytes !== expectedBytes
        || !pcmInfo.isFile()
        || pcmInfo.size !== expectedBytes
      ) {
        return undefined;
      }
      const now = new Date();
      void utimes(metaPath, now, now).catch(() => undefined);
      void utimes(pcmPath, now, now).catch(() => undefined);
      return { signature, pcmPath };
    } catch {
      return undefined;
    }
  }

  #flushWaiters(stream: ActiveMixdownStream): void {
    for (const waiter of [...stream.waiters]) {
      if (stream.error !== null) {
        stream.waiters.delete(waiter);
        waiter.reject(stream.error);
      } else if (stream.done || stream.writtenBytes >= waiter.needBytes) {
        stream.waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  #startStream(scope: string, signature: string, program: AudioProgram, demanded: boolean): ActiveMixdownStream {
    const key = `${scope}\u0000${signature}`;
    const existing = this.#activeByKey.get(key);
    if (existing !== undefined) {
      if (demanded) existing.demanded = true;
      return existing;
    }

    const totalSamples = pcmSampleIndex(program.domain.duration, program.sampleRate);
    const expectedBytes = totalSamples * program.channels * 4;
    const scopeDir = this.#scopeDir(scope);
    const token = randomUUID();
    const tmpPcmPath = join(scopeDir, `.tmp.${token}.pcm`);
    const tmpMetaPath = join(scopeDir, `.tmp.${token}.json`);
    const finalPcmPath = join(scopeDir, `${signature}.pcm`);
    const finalMetaPath = join(scopeDir, `${signature}.json`);
    const controller = new AbortController();

    const irKey = computeAudioProgramIrKey(program);
    const stream: ActiveMixdownStream = {
      key,
      scope,
      signature,
      irKey,
      sampleRate: program.sampleRate,
      channels: program.channels,
      totalSamples,
      expectedBytes,
      scopeDir,
      tmpPcmPath,
      finalPcmPath,
      finalMetaPath,
      controller,
      waiters: new Set(),
      demanded,
      preempted: false,
      writtenBytes: 0,
      done: false,
      flushing: false,
      error: null,
      writeHandle: undefined,
      committedPath: undefined,
      activeReads: 0,
      drainReadsResolvers: [],
      commitResolvers: [],
      task: Promise.resolve(),
    };

    const waitForActiveReadsToDrain = async (): Promise<void> => {
      if (stream.activeReads === 0) return;
      await new Promise<void>((resolve) => {
        stream.drainReadsResolvers.push(resolve);
      });
    };

    const resolveCommitWaiters = (): void => {
      const resolvers = stream.commitResolvers.splice(0, stream.commitResolvers.length);
      for (const resolve of resolvers) resolve();
    };

    stream.task = (async () => {
      let childPreview: { directory: string; pool: ReturnType<typeof childAudioPreparation> } | undefined;
      let committed = false;
      try {
        controller.signal.throwIfAborted();
        await mkdir(scopeDir, { recursive: true });
        controller.signal.throwIfAborted();

        const nested = Object.values(program.nodes).some(node => node.kind === "composition");
        if (nested) {
          const directory = await mkdtemp(join(tmpdir(), "hypit-audio-mixdown-"));
          childPreview = {
            directory,
            pool: childAudioPreparation(directory, this.#ffmpegPath, controller.signal, previewChildAudioBytes),
          };
        }

        const handle = await open(tmpPcmPath, "w+");
        stream.writeHandle = handle;
        controller.signal.throwIfAborted();

        await withAudioGraph(program, 0, totalSamples, this.#ffmpegPath, controller.signal, async (graph) => {
          controller.signal.throwIfAborted();
          const filterArgs = await graph.filterArguments();
          controller.signal.throwIfAborted();
          const child = spawn(this.#ffmpegPath, [
            "-hide_banner", "-loglevel", "error", "-nostdin",
            ...graph.inputArguments,
            ...filterArgs,
            "-map", `[${graph.output}]`,
            "-c:a", "pcm_f32le",
            "-ar", String(program.sampleRate),
            "-ac", String(program.channels),
            "-f", "f32le",
            "pipe:1",
          ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

          let diagnostic = "";
          child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });

          const onAbort = () => {
            void terminateLocalChildGracefully(child);
          };
          controller.signal.addEventListener("abort", onAbort, { once: true });

          const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, sig) => resolve({ code, signal: sig }));
          });

          try {
            if (controller.signal.aborted) onAbort();
            for await (const rawChunk of child.stdout) {
              controller.signal.throwIfAborted();
              const chunk = rawChunk as Buffer;
              if (stream.writtenBytes >= expectedBytes) continue;
              const take = Math.min(chunk.byteLength, expectedBytes - stream.writtenBytes);
              if (take > 0) {
                await writeExactToHandle(handle, chunk.subarray(0, take), stream.writtenBytes);
                stream.writtenBytes += take;
                this.#flushWaiters(stream);
              }
            }
            const { code, signal: exitSignal } = await exitPromise;
            controller.signal.throwIfAborted();
            if (code !== 0) {
              throw new Error(`FFmpeg audio mixdown failed (${code ?? exitSignal ?? "signal"}): ${diagnostic.trim()}`);
            }
          } finally {
            controller.signal.removeEventListener("abort", onAbort);
            await terminateLocalChildGracefully(child);
            await exitPromise.catch(() => undefined);
          }
        }, childPreview?.pool);

        controller.signal.throwIfAborted();

        // Validate exact byte length; tolerate tiny tail rounding by zero-padding, reject major truncation.
        const deficit = expectedBytes - stream.writtenBytes;
        const maxToleratedDeficit = Math.max(4096, program.channels * 4 * 1024);
        if (deficit < 0 || deficit > maxToleratedDeficit) {
          throw new Error(
            `Audio mixdown produced unexpected length (${stream.writtenBytes} vs expected ${expectedBytes} bytes).`,
          );
        }
        if (deficit > 0) {
          await writeExactToHandle(handle, new Uint8Array(deficit), stream.writtenBytes);
          stream.writtenBytes += deficit;
          this.#flushWaiters(stream);
        }

        // Transition handle -> atomic commit safely across POSIX and Windows.
        stream.flushing = true;
        await waitForActiveReadsToDrain();
        stream.writeHandle = undefined;
        await handle.close();

        const meta: AudioMixdownMetadataRecord = {
          version: AUDIO_MIXDOWN_SIGNATURE_VERSION,
          signature,
          fileName: `${signature}.pcm`,
          sampleRate: program.sampleRate,
          channels: program.channels,
          sampleFrames: totalSamples,
          sampleFormat: "f32le",
          bytes: expectedBytes,
          updatedAt: Date.now(),
        };
        await writeFile(tmpMetaPath, JSON.stringify(meta), "utf8");
        await rename(tmpPcmPath, finalPcmPath);
        await rename(tmpMetaPath, finalMetaPath);
        committed = true;
        stream.committedPath = finalPcmPath;
        stream.done = true;
        if (this.#pendingPrewarm.get(scope)?.irKey === irKey) {
          this.#pendingPrewarm.delete(scope);
        }
        this.#diskCacheQuota?.notifyWrite("render-audio");
      } catch (error) {
        stream.error = error;
        stream.done = true;
        if (!stream.preempted && this.#pendingPrewarm.get(scope)?.irKey === irKey) {
          this.#pendingPrewarm.delete(scope);
        }
      } finally {
        stream.flushing = true;
        await waitForActiveReadsToDrain();
        if (stream.writeHandle !== undefined) {
          const handleToClose = stream.writeHandle;
          stream.writeHandle = undefined;
          await handleToClose.close().catch(() => undefined);
        }
        if (!committed) {
          await unlink(tmpPcmPath).catch(() => undefined);
          await unlink(tmpMetaPath).catch(() => undefined);
        }
        if (childPreview !== undefined) {
          await childPreview.pool.drain().catch(() => undefined);
          await rm(childPreview.directory, { recursive: true, force: true }).catch(() => undefined);
        }
        if (this.#activeByKey.get(key) === stream) {
          this.#activeByKey.delete(key);
        }
        resolveCommitWaiters();
        this.#flushWaiters(stream);
      }
    })();

    this.#activeByKey.set(key, stream);
    return stream;
  }

  async #waitForStreamBytes(
    stream: ActiveMixdownStream,
    needBytes: number,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (stream.error !== null) throw stream.error;
    if (stream.done || stream.writtenBytes >= needBytes) return;
    await new Promise<void>((resolve, reject) => {
      if (stream.error !== null) { reject(stream.error); return; }
      if (stream.done || stream.writtenBytes >= needBytes) { resolve(); return; }
      const onAbort = () => {
        stream.waiters.delete(waiter);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      const waiter: StreamWaiter = {
        needBytes,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      stream.waiters.add(waiter);
    });
    signal?.throwIfAborted();
    if (stream.error !== null) throw stream.error;
  }

  async #readF32RangeFromStream(
    stream: ActiveMixdownStream,
    startByte: number,
    byteLength: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    await this.#waitForStreamBytes(stream, startByte + byteLength, signal);
    signal?.throwIfAborted();
    if (stream.error !== null) throw stream.error;

    if (stream.committedPath !== undefined) {
      const fh = await open(stream.committedPath, "r");
      try {
        return await readExactFromHandle(fh, startByte, byteLength);
      } finally {
        await fh.close().catch(() => undefined);
      }
    }

    if (stream.flushing) {
      await new Promise<void>((resolve) => {
        if (stream.committedPath !== undefined || stream.error !== null) { resolve(); return; }
        stream.commitResolvers.push(resolve);
      });
      signal?.throwIfAborted();
      if (stream.error !== null) throw stream.error;
      if (stream.committedPath === undefined) {
        throw new Error("Audio mixdown stream ended without committing cache artifact.");
      }
      const fh = await open(stream.committedPath, "r");
      try {
        return await readExactFromHandle(fh, startByte, byteLength);
      } finally {
        await fh.close().catch(() => undefined);
      }
    }

    const handle = stream.writeHandle;
    if (handle === undefined) {
      throw new Error("Audio mixdown stream handle is no longer open.");
    }
    stream.activeReads += 1;
    try {
      return await readExactFromHandle(handle, startByte, byteLength);
    } finally {
      stream.activeReads -= 1;
      if (stream.activeReads === 0 && stream.drainReadsResolvers.length > 0) {
        const resolvers = stream.drainReadsResolvers.splice(0, stream.drainReadsResolvers.length);
        for (const resolve of resolvers) resolve();
      }
    }
  }

  async #resolveSource(
    scope: string,
    program: AudioProgram,
    mode: "prewarm" | "demand" | "cache-only",
    signal?: AbortSignal,
    expectedPrewarmIrKey?: string,
  ): Promise<{ readonly kind: "disk"; readonly hit: DiskMixdownHit } | { readonly kind: "stream"; readonly stream: ActiveMixdownStream } | undefined> {
    if (this.#closed) throw new Error("Audio mixdown store is closed.");
    const pendingClear = this.#clearingScopes.get(scope);
    if (pendingClear !== undefined) await pendingClear;
    signal?.throwIfAborted();

    const fingerprint = await this.#ffmpegFingerprint();
    signal?.throwIfAborted();
    const signature = await computeAudioMixdownSignature(program, fingerprint);
    signal?.throwIfAborted();

    const key = `${scope}\u0000${signature}`;
    const active = this.#activeByKey.get(key);
    if (active !== undefined) {
      if (mode === "demand") active.demanded = true;
      return { kind: "stream", stream: active };
    }

    const hit = await this.#probeDisk(scope, signature, program);
    signal?.throwIfAborted();
    if (hit !== undefined) {
      if (expectedPrewarmIrKey !== undefined && this.#pendingPrewarm.get(scope)?.irKey === expectedPrewarmIrKey) {
        this.#pendingPrewarm.delete(scope);
      }
      return { kind: "disk", hit };
    }

    if (mode === "cache-only") {
      return undefined;
    }

    if (mode === "prewarm") {
      if (
        this.#cpuGate?.isPriorityBusy() === true
        || (expectedPrewarmIrKey !== undefined && this.#pendingPrewarm.get(scope)?.irKey !== expectedPrewarmIrKey)
      ) {
        return undefined;
      }
      await this.cancelIdle(scope, signature);
      if (
        this.#closed
        || this.#cpuGate?.isPriorityBusy() === true
        || (expectedPrewarmIrKey !== undefined && this.#pendingPrewarm.get(scope)?.irKey !== expectedPrewarmIrKey)
      ) {
        return undefined;
      }
    }

    const stream = this.#startStream(scope, signature, program, mode === "demand");
    return { kind: "stream", stream };
  }

  prewarm(scope: string, program: AudioProgram): void {
    if (this.#closed) return;
    const totalSamples = pcmSampleIndex(program.domain.duration, program.sampleRate);
    if (totalSamples <= 0) {
      this.#pendingPrewarm.delete(scope);
      return;
    }
    let irKey: string;
    try {
      irKey = computeAudioProgramIrKey(program);
    } catch {
      return;
    }
    this.#pendingPrewarm.set(scope, { program, irKey });
    if (this.#cpuGate?.isPriorityBusy() === true) {
      return;
    }
    void this.#resolveSource(scope, program, "prewarm", undefined, irKey).catch(() => undefined);
  }

  async cancelIdle(scope: string, keepSignature?: string): Promise<void> {
    if (keepSignature === undefined) {
      this.#pendingPrewarm.delete(scope);
    }
    const tasks: Promise<void>[] = [];
    for (const stream of [...this.#activeByKey.values()]) {
      if (stream.scope !== scope) continue;
      if (stream.demanded) continue;
      if (keepSignature !== undefined && stream.signature === keepSignature) continue;
      stream.controller.abort(new DOMException("Idle audio prewarm cancelled.", "AbortError"));
      tasks.push(stream.task);
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async readWav16Slice(
    scope: string,
    program: AudioProgram,
    range: TemporalRange,
    options?: AudioMixdownReadOptions,
  ): Promise<Uint8Array | undefined> {
    const signal = options?.signal;
    const mode = options?.mode ?? "demand";
    signal?.throwIfAborted();
    const { first, last } = audioInterval(program, range);
    if (last - first > 10 * program.sampleRate) {
      throw new Error("Audio buffer range exceeds ten seconds.");
    }
    const bytesPerFrame = program.channels * 4;
    const startByte = first * bytesPerFrame;
    const byteLength = (last - first) * bytesPerFrame;
    const farAheadBytes = 16 * program.sampleRate * bytesPerFrame;

    // On long timelines, if interactive playback seeks far ahead of the progressive full-mixdown
    // stream and the disk cache does not exist yet, render just the playhead slice immediately
    // while continuing full-timeline prewarm in the background.
    if (mode === "demand" && startByte > farAheadBytes) {
      const existing = await this.#resolveSource(scope, program, "cache-only", signal);
      if (existing?.kind === "disk") {
        const fh = await open(existing.hit.pcmPath, "r");
        try {
          const f32Bytes = await readExactFromHandle(fh, startByte, byteLength);
          signal?.throwIfAborted();
          return buildPcm16Wav(quantizeF32ToS16(f32Bytes), program.sampleRate, program.channels);
        } finally {
          await fh.close().catch(() => undefined);
        }
      }
      if (existing?.kind === "stream" && startByte <= existing.stream.writtenBytes + farAheadBytes) {
        existing.stream.demanded = true;
        const f32Bytes = await this.#readF32RangeFromStream(existing.stream, startByte, byteLength, signal);
        signal?.throwIfAborted();
        return buildPcm16Wav(quantizeF32ToS16(f32Bytes), program.sampleRate, program.channels);
      }
      if (existing === undefined) {
        this.prewarm(scope, program);
      }
      const effectiveSignal = signal ?? new AbortController().signal;
      return await renderAudioProgramBufferLocally({
        program,
        range,
        tools: { ffmpegPath: this.#ffmpegPath },
        signal: effectiveSignal,
      });
    }

    if (mode === "demand") {
      this.#claimMatchingIdleStream(scope, program);
    }

    const source = await this.#resolveSource(
      scope,
      program,
      mode,
      signal,
    );
    if (source === undefined) return undefined;

    let f32Bytes: Uint8Array;
    if (source.kind === "disk") {
      const fh = await open(source.hit.pcmPath, "r");
      try {
        f32Bytes = await readExactFromHandle(fh, startByte, byteLength);
      } finally {
        await fh.close().catch(() => undefined);
      }
    } else {
      f32Bytes = await this.#readF32RangeFromStream(source.stream, startByte, byteLength, signal);
    }

    signal?.throwIfAborted();
    const s16 = quantizeF32ToS16(f32Bytes);
    return buildPcm16Wav(s16, program.sampleRate, program.channels);
  }

  async materializeAudioFile(request: AudioMixdownMaterializeRequest): Promise<RenderedAudio> {
    const { scope, program, destination, format = "wav-16", bitrateKbps, range, signal } = request;
    signal?.throwIfAborted();
    this.#claimMatchingIdleStream(scope, program);
    const { first, last } = audioInterval(program, range);
    const sampleFrames = last - first;
    const bytesPerFrame = program.channels * 4;
    const startByte = first * bytesPerFrame;
    const endByte = last * bytesPerFrame;
    const totalF32Bytes = endByte - startByte;

    const source = await this.#resolveSource(scope, program, "demand", signal);
    if (source === undefined) {
      throw new Error("Audio mixdown source could not be resolved.");
    }

    const spec = resolveLocalAudioFormatSpec(format, destination, bitrateKbps);
    await mkdir(dirname(destination), { recursive: true });

    if (format === "wav-16" || format === "wav-24") {
      const bits: 16 | 24 = format === "wav-24" ? 24 : 16;
      const outDataBytes = sampleFrames * program.channels * (bits / 8);
      const outHandle = await open(destination, "w");
      let ok = false;
      try {
        await writeExactToHandle(outHandle, buildPcmWavHeader(outDataBytes, program.sampleRate, program.channels, bits));
        // For disk hits, keep one read handle open across chunks for minimal syscall overhead.
        const diskHandle = source.kind === "disk" ? await open(source.hit.pcmPath, "r") : undefined;
        try {
          let cursor = startByte;
          while (cursor < endByte) {
            signal?.throwIfAborted();
            const len = Math.min(COPY_CHUNK_BYTES, endByte - cursor);
            const f32 = source.kind === "disk"
              ? await readExactFromHandle(diskHandle!, cursor, len)
              : await this.#readF32RangeFromStream(source.stream, cursor, len, signal);
            const quantized = bits === 24 ? quantizeF32ToS24(f32) : quantizeF32ToS16(f32);
            await writeExactToHandle(outHandle, quantized);
            cursor += len;
          }
        } finally {
          await diskHandle?.close().catch(() => undefined);
        }
        ok = true;
      } finally {
        await outHandle.close().catch(() => undefined);
        if (!ok) await unlink(destination).catch(() => undefined);
      }
    } else {
      // Lossless/compressed encoding (flac / mp3 / aac) directly from the cached f32le master stream.
      const diskHandle = source.kind === "disk" ? await open(source.hit.pcmPath, "r") : undefined;
      try {
        const child = spawn(this.#ffmpegPath, [
          "-hide_banner", "-loglevel", "error", "-y",
          "-f", "f32le",
          "-ar", String(program.sampleRate),
          "-ac", String(program.channels),
          "-i", "pipe:0",
          ...spec.outputArgs,
          "-ar", String(program.sampleRate),
          "-ac", String(program.channels),
          destination,
        ], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });

        await new Promise<void>((resolve, reject) => {

          let diagnostic = "";
          child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });

          let settled = false;
          const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            if (err !== undefined) reject(err);
            else resolve();
          };
          const onAbort = () => {
            child.stdin.destroy();
            void terminateLocalChildGracefully(child);
            finish(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) { onAbort(); return; }

          child.once("error", finish);
          child.once("close", (code, exitSignal) => {
            if (signal?.aborted) {
              finish(signal.reason ?? new DOMException("Aborted", "AbortError"));
              return;
            }
            if (code !== 0) {
              finish(new Error(`FFmpeg audio encode failed (${code ?? exitSignal ?? "signal"}): ${diagnostic.trim()}`));
              return;
            }
            finish();
          });

          void (async () => {
            try {
              let cursor = startByte;
              while (cursor < endByte) {
                if (settled || signal?.aborted) break;
                const len = Math.min(ENCODE_PIPE_CHUNK_BYTES, endByte - cursor);
                const f32 = source.kind === "disk"
                  ? await readExactFromHandle(diskHandle!, cursor, len)
                  : await this.#readF32RangeFromStream(source.stream, cursor, len, signal);
                if (settled || signal?.aborted) break;
                if (!child.stdin.write(f32)) {
                  await new Promise<void>((res, rej) => {
                    const cleanup = () => {
                      child.stdin.off("drain", onDrain);
                      child.stdin.off("error", onErr);
                      child.stdin.off("close", onDrain);
                      signal?.removeEventListener("abort", onPipeAbort);
                    };
                    const onDrain = () => { cleanup(); res(); };
                    const onErr = (e: Error) => { cleanup(); rej(e); };
                    const onPipeAbort = () => { cleanup(); rej(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
                    child.stdin.once("drain", onDrain);
                    child.stdin.once("error", onErr);
                    child.stdin.once("close", onDrain);
                    signal?.addEventListener("abort", onPipeAbort, { once: true });
                  });
                }
                cursor += len;
              }
              child.stdin.end();
            } catch (error) {
              child.stdin.destroy();
              void terminateLocalChildGracefully(child);
              finish(error);
            }
          })();
        }).finally(async () => {
          await terminateLocalChildGracefully(child);
        });
      } catch (error) {
        await unlink(destination).catch(() => undefined);
        throw error;
      } finally {
        await diskHandle?.close().catch(() => undefined);
      }
    }

    if (totalF32Bytes <= 0) {
      throw new Error("Audio mixdown range is empty.");
    }
    const info = await stat(destination);
    return {
      resource: { address: destination, mediaType: spec.mediaType, size: info.size },
      sampleRate: program.sampleRate,
      channels: program.channels,
      sampleFrames,
    };
  }

  async clearScope(scope: string): Promise<void> {
    this.#pendingPrewarm.delete(scope);
    const existing = this.#clearingScopes.get(scope);
    if (existing !== undefined) {
      await existing;
      return;
    }
    const task = (async () => {
      const tasks: Promise<void>[] = [];
      for (const stream of [...this.#activeByKey.values()]) {
        if (stream.scope !== scope) continue;
        stream.controller.abort(new DOMException("Audio mixdown cache cleared.", "AbortError"));
        tasks.push(stream.task);
      }
      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }
      await rm(this.#scopeDir(scope), { recursive: true, force: true });
    })().finally(() => {
      if (this.#clearingScopes.get(scope) === task) {
        this.#clearingScopes.delete(scope);
      }
    });
    this.#clearingScopes.set(scope, task);
    await task;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#unsubscribePriorityPreempt?.();
    this.#unsubscribePriorityIdle?.();
    this.#pendingPrewarm.clear();
    const tasks: Promise<void>[] = [];
    for (const stream of [...this.#activeByKey.values()]) {
      if (stream.flushing || stream.writtenBytes >= stream.expectedBytes) {
        const grace = setTimeout(() => {
          stream.controller.abort(new DOMException("Audio mixdown store closed.", "AbortError"));
        }, 1_000);
        grace.unref();
        tasks.push(stream.task.finally(() => clearTimeout(grace)));
      } else {
        stream.controller.abort(new DOMException("Audio mixdown store closed.", "AbortError"));
        tasks.push(stream.task);
      }
    }
    await Promise.allSettled([...tasks, ...this.#clearingScopes.values()]);
    this.#activeByKey.clear();
  }
}
