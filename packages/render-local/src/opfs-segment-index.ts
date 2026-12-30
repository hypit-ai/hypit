import type { OpfsSegmentMetaWire, PictureOutputColorimetry } from "@hypit/picture-program";
import type { PictureRenderSegmentArtifact, PictureRenderSegmentJob } from "@hypit/picture-program/video";
import { sanitizeSegmentKey } from "./host-segment-storage.js";

/**
 * Which connected browser stores which segment. Two browsers can each hold their own copy of one
 * segment, and only the browser that holds a copy can play or join it.
 */

export type OpfsCommitInput = {
  readonly scope: string;
  readonly signature: string;
  readonly opfsKey: string;
  readonly browserId: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRenderSegmentArtifact["quality"];
  readonly bitrate: number;
  readonly colorSpace: "srgb" | "linear-srgb";
  readonly bytesWritten: number;
  readonly codec?: string;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly hardwareEncoder: boolean;
};

export class OpfsSegmentIndex {
  /** By scope and signature, then by browser. */
  readonly #segments = new Map<string, Map<string, PictureRenderSegmentArtifact>>();

  constructor(
    private readonly deps: {
      readonly isBrowserConnected: (browserId: string) => boolean;
      readonly persistOpfsMeta?: (input: {
        readonly browserId: string;
        readonly opfsKey: string;
        readonly meta: OpfsSegmentMetaWire;
      }) => void;
    },
  ) {}

  segmentOpfsKey(scope: string, signature: string): string {
    return `${sanitizeSegmentKey(scope)}__seg_${sanitizeSegmentKey(signature)}`;
  }

  entryKey(scope: string, signature: string): string {
    return `${scope}\u0000${signature}`;
  }

  has(scope: string, signature: string): boolean {
    return this.#segments.has(this.entryKey(scope, signature));
  }

  /** The copy of one browser, or of any connected browser. */
  lookupAlive(scope: string, signature: string, browserId?: string): PictureRenderSegmentArtifact | undefined {
    const copies = this.#segments.get(this.entryKey(scope, signature));
    if (copies === undefined) return undefined;
    for (const [holder, artifact] of copies) {
      if ((browserId === undefined || holder === browserId) && this.deps.isBrowserConnected(holder)) return artifact;
    }
    return undefined;
  }

  /** Every connected browser that holds a copy. */
  browsersStoring(scope: string, signature: string): readonly string[] {
    const copies = this.#segments.get(this.entryKey(scope, signature));
    return [...copies?.keys() ?? []].filter(browserId => this.deps.isBrowserConnected(browserId));
  }

  delete(scope: string, signature: string, browserId: string): void {
    const key = this.entryKey(scope, signature);
    const copies = this.#segments.get(key);
    copies?.delete(browserId);
    if (copies?.size === 0) this.#segments.delete(key);
  }

  clearScope(scope: string): void {
    const prefix = `${scope}\u0000`;
    for (const key of [...this.#segments.keys()]) {
      if (key.startsWith(prefix)) this.#segments.delete(key);
    }
  }

  clear(): void {
    this.#segments.clear();
  }

  pruneDisconnected(): readonly { readonly scope: string; readonly signature: string }[] {
    return this.#remove(browserId => !this.deps.isBrowserConnected(browserId));
  }

  #remove(
    matches: (browserId: string, artifact: PictureRenderSegmentArtifact) => boolean,
  ): readonly { readonly scope: string; readonly signature: string }[] {
    const removed: { readonly scope: string; readonly signature: string }[] = [];
    for (const [key, copies] of [...this.#segments]) {
      const separator = key.indexOf("\u0000");
      const scope = key.slice(0, separator);
      const signature = key.slice(separator + 1);
      for (const [browserId, artifact] of [...copies]) {
        if (!matches(browserId, artifact)) continue;
        this.delete(scope, signature, browserId);
        removed.push({ scope, signature });
      }
    }
    return removed;
  }

  commit(
    input: OpfsCommitInput,
    options?: { readonly persistMeta?: boolean },
  ): PictureRenderSegmentArtifact {
    const key = this.entryKey(input.scope, input.signature);
    const opfsUrl = `hypit-opfs://${input.opfsKey}`;
    const artifact: PictureRenderSegmentArtifact = {
      signature: input.signature,
      resource: { address: opfsUrl, mediaType: "video/mp4", size: input.bytesWritten },
      width: input.width,
      height: input.height,
      frameCount: input.frameCount,
      frameRate: input.frameRate,
      quality: input.quality,
      bitrate: input.bitrate,
      colorSpace: input.colorSpace,
      encoder: "webcodecs",
      ...(input.codec === undefined ? {} : { codec: input.codec }),
      ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
      hardwareEncoder: input.hardwareEncoder,
      location: { kind: "client-opfs", browserId: input.browserId, opfsKey: input.opfsKey },
    };
    const copies = this.#segments.get(key) ?? new Map<string, PictureRenderSegmentArtifact>();
    copies.set(input.browserId, artifact);
    this.#segments.set(key, copies);
    if (options?.persistMeta !== false) {
      this.deps.persistOpfsMeta?.({
        browserId: input.browserId,
        opfsKey: input.opfsKey,
        meta: {
          scope: input.scope,
          signature: input.signature,
          opfsKey: input.opfsKey,
          width: input.width,
          height: input.height,
          frameCount: input.frameCount,
          frameRate: input.frameRate,
          quality: input.quality,
          bitrate: input.bitrate,
          colorSpace: input.colorSpace,
          bytesWritten: input.bytesWritten,
          ...(input.codec === undefined ? {} : { codec: input.codec }),
          ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
          hardwareEncoder: input.hardwareEncoder,
        },
      });
    }
    return artifact;
  }

  /** Drop entries one browser no longer stores. */
  evict(browserId: string, opfsKeys: readonly string[]): readonly { readonly scope: string; readonly signature: string }[] {
    const gone = new Set(opfsKeys);
    return this.#remove((holder, { location }) =>
      holder === browserId && location.kind === "client-opfs" && gone.has(location.opfsKey));
  }

  allJobSlicesCached(
    job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">,
  ): PictureRenderSegmentArtifact | undefined {
    const slices = job.slices;
    if (slices === undefined || slices.length === 0) {
      return this.lookupAlive(job.scope, job.signature);
    }
    let primary: PictureRenderSegmentArtifact | undefined;
    for (const slice of slices) {
      const hit = this.lookupAlive(job.scope, slice.signature);
      if (hit === undefined) return undefined;
      if (slice.signature === job.signature || primary === undefined) primary = hit;
    }
    return primary;
  }

  hydrateBrowserSegments(
    browserId: string,
    segments: readonly OpfsSegmentMetaWire[],
  ): readonly { readonly scope: string; readonly artifact: PictureRenderSegmentArtifact }[] {
    if (!this.deps.isBrowserConnected(browserId) || segments.length === 0) return [];
    const hydrated: { readonly scope: string; readonly artifact: PictureRenderSegmentArtifact }[] = [];
    for (const seg of segments) {
      const expectedKey = this.segmentOpfsKey(seg.scope, seg.signature);
      if (seg.opfsKey !== expectedKey) continue;
      if (this.lookupAlive(seg.scope, seg.signature, browserId) !== undefined) continue;

      const artifact = this.commit(
        {
          scope: seg.scope,
          signature: seg.signature,
          opfsKey: seg.opfsKey,
          browserId,
          width: seg.width,
          height: seg.height,
          frameCount: seg.frameCount,
          frameRate: seg.frameRate,
          quality: seg.quality,
          bitrate: seg.bitrate,
          colorSpace: seg.colorSpace,
          bytesWritten: seg.bytesWritten,
          ...(seg.codec === undefined ? {} : { codec: seg.codec }),
          ...(seg.colorimetry === undefined ? {} : { colorimetry: seg.colorimetry }),
          hardwareEncoder: seg.hardwareEncoder,
        },
        { persistMeta: false },
      );
      hydrated.push({ scope: seg.scope, artifact });
    }
    return hydrated;
  }
}
