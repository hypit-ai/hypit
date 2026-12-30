import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PictureOutputColorimetry } from "@hypit/picture-program";
import type { PictureRenderSegmentArtifact, PictureVideoEncoder } from "@hypit/picture-program/video";
import type { LocalDiskCacheQuotaManager } from "./disk-cache-quota.js";

/**
 * Host-disk persistence, atomic temporary-file commits, metadata sidecars, and quota pinning
 * for content-addressed closed-GOP render segments.
 */

export type SegmentMetadataRecord = {
  readonly scope?: string;
  readonly signature: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRenderSegmentArtifact["quality"];
  readonly bitrate?: number;
  readonly colorSpace?: "srgb" | "linear-srgb";
  readonly mediaType: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly updatedAt: number;
  readonly encoder?: PictureVideoEncoder;
  readonly codec?: string;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly hardwareEncoder?: boolean;
};

export function sanitizeSegmentKey(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 96);
  return clean.length > 0 ? clean : "default";
}

export class HostSegmentStorage {
  constructor(
    private readonly root: string,
    private readonly diskCacheQuota: LocalDiskCacheQuotaManager,
  ) {}

  scopeDir(scope: string): string {
    return join(this.root, sanitizeSegmentKey(scope));
  }

  metaPath(scope: string, signature: string): string {
    return join(this.scopeDir(scope), `${sanitizeSegmentKey(signature)}.json`);
  }

  async ensureScopeDir(scope: string): Promise<string> {
    const dir = this.scopeDir(scope);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  createTempPaths(scope: string, signature: string): {
    readonly fileName: string;
    readonly finalPath: string;
    readonly metaPath: string;
    readonly tmpMedia: string;
    readonly tmpH264: string;
    readonly tmpMeta: string;
  } {
    const dir = this.scopeDir(scope);
    const cleanSig = sanitizeSegmentKey(signature);
    const fileName = `${cleanSig}.mp4`;
    const nonce = randomUUID();
    return {
      fileName,
      finalPath: join(dir, fileName),
      metaPath: this.metaPath(scope, signature),
      tmpMedia: join(dir, `.${cleanSig}.${nonce}.tmp.mp4`),
      tmpH264: join(dir, `.${cleanSig}.${nonce}.tmp.h264`),
      tmpMeta: join(dir, `.${cleanSig}.${nonce}.tmp.json`),
    };
  }

  async lookup(scope: string, signature: string): Promise<PictureRenderSegmentArtifact | undefined> {
    const metaPath = this.metaPath(scope, signature);
    try {
      const raw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(raw) as SegmentMetadataRecord;
      if (meta.signature !== signature || typeof meta.fileName !== "string") return undefined;
      const address = join(this.scopeDir(scope), meta.fileName);
      const info = await stat(address);
      if (!info.isFile() || info.size <= 0) return undefined;
      const now = new Date();
      void utimes(metaPath, now, now).catch(() => undefined);
      return {
        signature: meta.signature,
        resource: { address, mediaType: meta.mediaType, size: info.size },
        width: meta.width,
        height: meta.height,
        frameCount: meta.frameCount,
        frameRate: meta.frameRate,
        quality: meta.quality,
        ...(meta.bitrate === undefined ? {} : { bitrate: meta.bitrate }),
        ...(meta.colorSpace === undefined ? {} : { colorSpace: meta.colorSpace }),
        ...(meta.encoder === undefined ? {} : { encoder: meta.encoder }),
        ...(meta.codec === undefined ? {} : { codec: meta.codec }),
        ...(meta.colorimetry === undefined ? {} : { colorimetry: meta.colorimetry }),
        ...(meta.hardwareEncoder === undefined ? {} : { hardwareEncoder: meta.hardwareEncoder }),
        location: { kind: "host-disk", path: address },
      };
    } catch {
      return undefined;
    }
  }

  pinArtifact(artifact: PictureRenderSegmentArtifact): () => void {
    if (artifact.location?.kind !== "host-disk") return () => {};
    const mediaPath = artifact.resource.address;
    const metaPath = mediaPath.endsWith(".mp4") ? `${mediaPath.slice(0, -4)}.json` : "";
    return this.diskCacheQuota.pinPaths(metaPath.length > 0 ? [mediaPath, metaPath] : [mediaPath]);
  }

  async commitTempSegment(input: {
    readonly scope: string;
    readonly signature: string;
    readonly width: number;
    readonly height: number;
    readonly frameCount: number;
    readonly frameRate: { readonly numerator: number; readonly denominator: number };
    readonly quality: PictureRenderSegmentArtifact["quality"];
    readonly bitrate?: number;
    readonly colorSpace?: "srgb" | "linear-srgb";
    readonly encoder?: PictureVideoEncoder;
    readonly codec?: string;
    readonly colorimetry?: PictureOutputColorimetry;
    readonly hardwareEncoder?: boolean;
    readonly fileName: string;
    readonly finalPath: string;
    readonly metaPath: string;
    readonly tmpMedia: string;
    readonly tmpMeta: string;
    readonly assertScopeCurrent: () => void;
  }): Promise<PictureRenderSegmentArtifact> {
    const info = await stat(input.tmpMedia);
    if (!info.isFile() || info.size <= 0) {
      throw new Error(`Encoded render segment ${input.signature} is empty.`);
    }
    const record: SegmentMetadataRecord = {
      scope: input.scope,
      signature: input.signature,
      width: input.width,
      height: input.height,
      frameCount: input.frameCount,
      frameRate: input.frameRate,
      quality: input.quality,
      mediaType: "video/mp4",
      fileName: input.fileName,
      bytes: info.size,
      updatedAt: Date.now(),
      ...(input.bitrate === undefined ? {} : { bitrate: input.bitrate }),
      ...(input.colorSpace === undefined ? {} : { colorSpace: input.colorSpace }),
      ...(input.encoder === undefined ? {} : { encoder: input.encoder }),
      ...(input.codec === undefined ? {} : { codec: input.codec }),
      ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
      ...(input.hardwareEncoder === undefined ? {} : { hardwareEncoder: input.hardwareEncoder }),
    };
    await writeFile(input.tmpMeta, JSON.stringify(record), "utf8");
    input.assertScopeCurrent();
    await rename(input.tmpMedia, input.finalPath);
    await rename(input.tmpMeta, input.metaPath);
    this.diskCacheQuota.notifyWrite("render-segments");
    return {
      signature: input.signature,
      resource: { address: input.finalPath, mediaType: "video/mp4", size: info.size },
      width: input.width,
      height: input.height,
      frameCount: input.frameCount,
      frameRate: input.frameRate,
      quality: input.quality,
      ...(input.bitrate === undefined ? {} : { bitrate: input.bitrate }),
      ...(input.colorSpace === undefined ? {} : { colorSpace: input.colorSpace }),
      ...(input.encoder === undefined ? {} : { encoder: input.encoder }),
      ...(input.codec === undefined ? {} : { codec: input.codec }),
      ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
      ...(input.hardwareEncoder === undefined ? {} : { hardwareEncoder: input.hardwareEncoder }),
      location: { kind: "host-disk", path: input.finalPath },
    };
  }

  async cleanupTempFiles(tmpMedia: string, tmpMeta: string): Promise<void> {
    await unlink(tmpMedia).catch(() => undefined);
    await unlink(tmpMeta).catch(() => undefined);
  }

  async remove(scope: string, signature: string): Promise<void> {
    await rm(this.metaPath(scope, signature), { force: true });
    await rm(join(this.scopeDir(scope), `${sanitizeSegmentKey(signature)}.mp4`), { force: true });
  }

  async clearScope(scope: string): Promise<void> {
    await rm(this.scopeDir(scope), { recursive: true, force: true }).catch(() => undefined);
  }
}
