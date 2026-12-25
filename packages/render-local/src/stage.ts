import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { PictureProgramMaterializer, selectPictureArtifacts, type PictureFrameSpan, type PictureProgram } from "@hypit/picture-program";
import { ensureTierAVideoMp4, localVideoSourceVersion, type TierAVideoPrepared } from "./source-frames.js";
import type { StagedPictureFiles } from "./types.js";

const extensions: Readonly<Record<string, string>> = {
  "text/javascript": ".mjs", "application/json": ".json", "application/wasm": ".wasm", "model/gltf-binary": ".glb",
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/svg+xml": ".svg",
  "video/mp4": ".mp4", "video/webm": ".webm",
  "font/woff2": ".woff2", "font/woff": ".woff", "font/ttf": ".ttf", "font/otf": ".otf",
};

function extension(address: string, mediaType: string): string {
  return extensions[mediaType] ?? (extname(address) || ".bin");
}

/** Stage only resources observable in this render request, normalizing videos to Tier A MP4. */
export async function stagePictureProgram(
  program: PictureProgram,
  directory: string,
  frameSelection?: readonly PictureFrameSpan[],
  resources: "copy" | "reference" = "copy",
  materializer = new PictureProgramMaterializer(),
  prepareVideo?: {
    readonly ffmpegPath: string;
    readonly ffprobePath?: string;
    readonly cacheDir?: string;
    readonly signal?: AbortSignal;
  },
): Promise<StagedPictureFiles> {
  await mkdir(join(directory, "artifacts"), { recursive: true });
  const selected = new Set(selectPictureArtifacts(program, frameSelection).map((artifact) => artifact.id));
  const paths = new Map<string, string>();
  const artifactPaths = new Map<string, string>();
  const videoSourcesByArtifact = new Map<string, typeof program.videoSources[number][]>();
  for (const source of program.videoSources) {
    let list = videoSourcesByArtifact.get(source.artifactId);
    if (list === undefined) {
      list = [];
      videoSourcesByArtifact.set(source.artifactId, list);
    }
    list.push(source);
  }
  const preparedVideos = new Map<string, { readonly prepared: TierAVideoPrepared; readonly url: string }>();
  const videoVersions = new Map<string, string>();
  const referencedArtifacts = new Map<string, string>();

  for (const artifact of program.artifacts) {
    if (artifact.resource.address.startsWith("hypit-opfs://")) {
      paths.set(artifact.id, artifact.resource.address);
      continue;
    }
    const information = resources === "reference" ? await stat(artifact.resource.address) : undefined;
    const resourceVersion = information === undefined ? "" : "-" + createHash("sha256").update(JSON.stringify([
      information.dev, information.ino, information.size, information.mtimeMs, information.ctimeMs,
    ])).digest("hex").slice(0, 24);
    const artifactVideoSources = videoSourcesByArtifact.get(artifact.id) ?? [];
    const distinctStreamSources = new Map<number, typeof program.videoSources[number]>();
    let hasPackedAlphaSource = false;
    for (const src of artifactVideoSources) {
      if (src.packedAlpha !== undefined) {
        hasPackedAlphaSource = true;
        continue;
      }
      if (!distinctStreamSources.has(src.streamIndex)) {
        distinctStreamSources.set(src.streamIndex, src);
      }
    }

    let singleStreamServedPath: string | undefined;
    const isSingleUnpackedStream = distinctStreamSources.size === 1 && !hasPackedAlphaSource;
    if (selected.has(artifact.id) && distinctStreamSources.size > 0 && prepareVideo !== undefined) {
      for (const [streamIdx, videoSource] of distinctStreamSources) {
        const suffix = isSingleUnpackedStream ? ".tier-a.mp4" : `-s${streamIdx}.tier-a.mp4`;
        const relativeStream = `artifacts/${artifact.id}${resourceVersion}${suffix}`;
        const target = join(directory, relativeStream);
        const prepared = await ensureTierAVideoMp4({
          sourcePath: artifact.resource.address,
          mediaType: artifact.resource.mediaType,
          streamIndex: videoSource.streamIndex,
          interpretation: videoSource.interpretation,
          destinationPath: target,
          ...(prepareVideo.cacheDir === undefined ? {} : { cacheDir: prepareVideo.cacheDir }),
          ffmpegPath: prepareVideo.ffmpegPath,
          ...(prepareVideo.ffprobePath === undefined ? {} : { ffprobePath: prepareVideo.ffprobePath }),
          ...(prepareVideo.signal === undefined ? {} : { signal: prepareVideo.signal }),
        });
        if (prepared !== undefined) {
          const streamKey = `${artifact.id}#${streamIdx}`;
          preparedVideos.set(streamKey, { prepared, url: `./${relativeStream}` });
          if (isSingleUnpackedStream) {
            singleStreamServedPath = prepared.path;
          } else if (resources === "reference") {
            referencedArtifacts.set(`/${relativeStream}`, prepared.path);
          } else {
            await copyFile(prepared.path, target, constants.COPYFILE_FICLONE);
          }
        }
      }
    }

    const servedPath = singleStreamServedPath ?? artifact.resource.address;
    const ext = singleStreamServedPath !== undefined
      ? ".tier-a.mp4"
      : extension(artifact.resource.address, artifact.resource.mediaType);
    const relative = `artifacts/${artifact.id}${resourceVersion}${ext}`;
    paths.set(artifact.id, `./${relative}`);
    if (!selected.has(artifact.id)) continue;
    if (resources === "reference") {
      if (!information!.isFile() || artifact.resource.size !== undefined && information!.size !== artifact.resource.size) {
        throw new Error(`Picture Programme Artifact ${artifact.id} differs from its declared resource.`);
      }
      artifactPaths.set(artifact.resource.address, artifact.resource.address);
      referencedArtifacts.set(`/${relative}`, servedPath);
      continue;
    }
    const destination = join(directory, relative);
    artifactPaths.set(artifact.resource.address, destination);
    const version = artifactVideoSources.length > 0 ? await localVideoSourceVersion(artifact.resource.address) : undefined;
    await copyFile(servedPath, destination, constants.COPYFILE_FICLONE);
    if (servedPath === artifact.resource.address && artifact.resource.size !== undefined && (await stat(destination)).size !== artifact.resource.size) {
      throw new Error(`Picture Programme Artifact ${artifact.id} size differs from its declared resource.`);
    }
    if (version !== undefined && version === await localVideoSourceVersion(artifact.resource.address)) {
      videoVersions.set(artifact.resource.address, version);
    }
  }

  const state = materializer.materialize(
    program,
    (_resource, id) => {
      const path = paths.get(id);
      if (path === undefined) throw new Error(`Picture Programme Artifact ${id} has no staged path.`);
      return path;
    },
    (source) => {
      const entry = preparedVideos.get(`${source.artifactId}#${source.streamIndex}`);
      if (entry === undefined) return undefined;
      return {
        url: entry.url,
        transport: "container-stream",
        streamIndex: 0,
        presentationStart: entry.prepared.presentationStart,
        ...(entry.prepared.interpretation === undefined ? {} : { interpretation: entry.prepared.interpretation }),
        ...(entry.prepared.packedAlpha === undefined ? {} : { packedAlpha: entry.prepared.packedAlpha }),
      };
    },
  );
  return {
    state,
    directory,
    artifactPaths,
    videoVersions,
    ...(resources === "reference" ? { referencedArtifacts } : {}),
  };
}
