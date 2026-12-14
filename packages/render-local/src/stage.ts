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
  const videoSourceByArtifact = new Map(program.videoSources.map(source => [source.artifactId, source]));
  const preparedVideos = new Map<string, TierAVideoPrepared>();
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
    const videoSource = videoSourceByArtifact.get(artifact.id);
    let servedPath = artifact.resource.address;
    let ext = extension(artifact.resource.address, artifact.resource.mediaType);

    if (
      selected.has(artifact.id)
      && videoSource !== undefined
      && videoSource.packedAlpha === undefined
      && prepareVideo !== undefined
    ) {
      const target = join(directory, "artifacts", `${artifact.id}${resourceVersion}.tier-a.mp4`);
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
        servedPath = prepared.path;
        ext = ".mp4";
        preparedVideos.set(artifact.id, prepared);
      }
    }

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
    const version = videoSource !== undefined ? await localVideoSourceVersion(artifact.resource.address) : undefined;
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
      const prepared = preparedVideos.get(source.artifactId);
      if (prepared === undefined) return undefined;
      return {
        transport: "container-stream",
        streamIndex: 0,
        ...(prepared.interpretation === undefined ? {} : { interpretation: prepared.interpretation }),
        ...(prepared.packedAlpha === undefined ? {} : { packedAlpha: prepared.packedAlpha }),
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
