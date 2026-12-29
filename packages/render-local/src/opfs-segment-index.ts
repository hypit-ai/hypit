import type { OpfsSegmentMetaWire, PictureOutputColorimetry } from "@hypit/picture-program";
import type { PictureRenderSegmentArtifact, PictureRenderSegmentJob } from "@hypit/picture-program/video";
import { sanitizeSegmentKey } from "./host-segment-storage.js";

/**
 * Single-authority in-memory index of browser `client-opfs(clientId)` segments with reconnect
 * hydration, liveness pruning, and sidecar metadata write hooks.
 */

export type OpfsCommitInput = {
  readonly scope: string;
  readonly signature: string;
  readonly opfsKey: string;
  readonly clientId: string;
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
  readonly #segments = new Map<string, PictureRenderSegmentArtifact>();

  constructor(
    private readonly deps: {
      readonly isClientAlive: (clientId: string) => boolean;
      readonly persistOpfsMeta?: (input: {
        readonly clientId: string;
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

  lookupAlive(scope: string, signature: string): PictureRenderSegmentArtifact | undefined {
    const key = this.entryKey(scope, signature);
    const opfs = this.#segments.get(key);
    if (opfs === undefined) return undefined;
    if (opfs.location?.kind === "client-opfs" && !this.deps.isClientAlive(opfs.location.clientId)) {
      this.#segments.delete(key);
      return undefined;
    }
    return opfs;
  }

  delete(scope: string, signature: string): void {
    this.#segments.delete(this.entryKey(scope, signature));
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
    const evicted: { readonly scope: string; readonly signature: string }[] = [];
    for (const [key, artifact] of [...this.#segments.entries()]) {
      const loc = artifact.location;
      if (loc?.kind === "client-opfs" && !this.deps.isClientAlive(loc.clientId)) {
        this.#segments.delete(key);
        const sep = key.indexOf("\u0000");
        if (sep > 0) {
          evicted.push({ scope: key.slice(0, sep), signature: artifact.signature });
        }
      }
    }
    return evicted;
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
      location: { kind: "client-opfs", clientId: input.clientId, opfsKey: input.opfsKey },
    };
    this.#segments.set(key, artifact);
    if (options?.persistMeta !== false) {
      this.deps.persistOpfsMeta?.({
        clientId: input.clientId,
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

  allJobSlicesCached(
    job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">,
  ): PictureRenderSegmentArtifact | undefined {
    const slices = job.slices;
    if (slices === undefined || slices.length === 0) {
      return this.#segments.get(this.entryKey(job.scope, job.signature));
    }
    let primary: PictureRenderSegmentArtifact | undefined;
    for (const slice of slices) {
      const hit = this.#segments.get(this.entryKey(job.scope, slice.signature));
      if (hit === undefined) return undefined;
      if (slice.signature === job.signature || primary === undefined) primary = hit;
    }
    return primary;
  }

  hydrateClientSegments(
    clientId: string,
    segments: readonly OpfsSegmentMetaWire[],
  ): readonly { readonly scope: string; readonly artifact: PictureRenderSegmentArtifact }[] {
    if (!this.deps.isClientAlive(clientId) || segments.length === 0) return [];
    const hydrated: { readonly scope: string; readonly artifact: PictureRenderSegmentArtifact }[] = [];
    for (const seg of segments) {
      const expectedKey = this.segmentOpfsKey(seg.scope, seg.signature);
      if (seg.opfsKey !== expectedKey) continue;
      const key = this.entryKey(seg.scope, seg.signature);
      const existing = this.#segments.get(key);
      if (existing?.location?.kind === "client-opfs" && existing.location.clientId === clientId) continue;

      const artifact = this.commit(
        {
          scope: seg.scope,
          signature: seg.signature,
          opfsKey: seg.opfsKey,
          clientId,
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
