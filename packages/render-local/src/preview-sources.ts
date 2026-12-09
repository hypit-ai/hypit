import { createHash } from "node:crypto";
import { Readable, addAbortSignal } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { HtmlProgram } from "@hypit/picture-program";
import { localVideoSourceVersion } from "./source-frames.js";

type SourceFrame = {
  readonly stream: Readable;
  readonly size: number;
  readonly width?: number;
  readonly height?: number;
  readonly release: () => Promise<void>;
};
type ReadSource = (source: string, frame: number, signal?: AbortSignal) => Promise<SourceFrame>;
type CachedFrame = { readonly bytes: Buffer; readonly width?: number; readonly height?: number };

/** Session-owned completed pixels, independent of occurrence ids and document revisions. */
export class PreviewSourceCache {
  readonly #frames = new Map<string, CachedFrame>();
  #bytes = 0;
  #closed = false;

  constructor(readonly maxBytes: number) {}

  async bind(program: HtmlProgram, read: ReadSource): Promise<ReadSource> {
    const versions = new Map(await Promise.all([...new Set(program.videoSources.map(source => source.resource.address))]
      .map(async address => [address, await localVideoSourceVersion(address)] as const)));
    const sources = new Map(program.videoSources.map(source => [source.id, source]));
    return async (id, frame, signal) => {
      signal?.throwIfAborted();
      const source = sources.get(id);
      const version = source === undefined ? undefined : versions.get(source.resource.address);
      const sample = source?.sourceFrames[frame];
      if (source === undefined || version === undefined || sample == null) return await read(id, frame, signal);
      const key = createHash("sha256").update(JSON.stringify([version, source.streamIndex, source.interpretation,
        source.presentationStart, source.reconstruction, sample])).digest("hex");
      let cached = this.#frames.get(key);
      if (cached !== undefined) {
        this.#frames.delete(key);
        this.#frames.set(key, cached);
      } else {
        const value = await read(id, frame, signal);
        let bytes: Buffer;
        try {
          bytes = await buffer(signal === undefined ? value.stream : addAbortSignal(signal, value.stream));
        } finally {
          value.stream.destroy();
          await value.release();
        }
        signal?.throwIfAborted();
        cached = {
          bytes,
          ...(value.width === undefined ? {} : { width: value.width }),
          ...(value.height === undefined ? {} : { height: value.height }),
        };
        // A file replaced during decoding must not publish pixels under its previous version.
        if (!this.#closed && bytes.byteLength <= this.maxBytes && !this.#frames.has(key)
          && await localVideoSourceVersion(source.resource.address) === version) {
          this.#frames.set(key, cached);
          this.#bytes += bytes.byteLength;
          while (this.#bytes > this.maxBytes) {
            const [oldest, data] = this.#frames.entries().next().value!;
            this.#frames.delete(oldest);
            this.#bytes -= data.bytes.byteLength;
          }
        }
      }
      return {
        stream: Readable.from([cached.bytes]),
        size: cached.bytes.byteLength,
        ...(cached.width === undefined ? {} : { width: cached.width }),
        ...(cached.height === undefined ? {} : { height: cached.height }),
        release: async () => {},
      };
    };
  }

  close(): void { this.#closed = true; this.#frames.clear(); this.#bytes = 0; }
}
