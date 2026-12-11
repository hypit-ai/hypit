import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { pictureRequiresHostDecode } from "@hypit/media";
import { HtmlProgramMaterializer, htmlProgramDocument, selectHtmlArtifacts, type HtmlFrameSpan, type HtmlProgram } from "@hypit/picture-program";
import { localVideoSourceVersion, maybeRemuxVideoSourceToMp4 } from "./source-frames.js";
import type { StagedHtmlFiles } from "./types.js";

const extensions: Readonly<Record<string, string>> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/svg+xml": ".svg",
  "video/mp4": ".mp4", "video/webm": ".webm",
  "font/woff2": ".woff2", "font/woff": ".woff", "font/ttf": ".ttf", "font/otf": ".otf",
};

function extension(address: string, mediaType: string): string {
  return extensions[mediaType] ?? (extname(address) || ".bin");
}

/** Stage only resources observable in this render request. */
export async function stageHtmlProgram(
  program: HtmlProgram,
  directory: string,
  frameSelection?: readonly HtmlFrameSpan[],
  resources: "copy" | "reference" = "copy",
  writeDocument = true,
  materializer = new HtmlProgramMaterializer(),
  remux?: { readonly ffmpegPath: string; readonly cacheDir?: string; readonly signal?: AbortSignal },
): Promise<StagedHtmlFiles> {
  await mkdir(join(directory, "artifacts"), { recursive: true });
  const selected = new Set(selectHtmlArtifacts(program, frameSelection).map((artifact) => artifact.id));
  const paths = new Map<string, string>();
  const artifactPaths = new Map<string, string>();
  const videoSourceByArtifact = new Map(program.videoSources.map(source => [source.artifactId, source]));
  const remuxedArtifacts = new Set<string>();
  const videoVersions = new Map<string, string>();
  const referencedArtifacts = new Map<string, string>();
  for (const artifact of program.artifacts) {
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
      && !pictureRequiresHostDecode(videoSource.interpretation.picture)
      && remux !== undefined
    ) {
      const remuxTarget = join(directory, "artifacts", `${artifact.id}${resourceVersion}.remux.mp4`);
      const remuxed = await maybeRemuxVideoSourceToMp4({
        sourcePath: artifact.resource.address,
        mediaType: artifact.resource.mediaType,
        streamIndex: videoSource.streamIndex,
        destinationPath: remuxTarget,
        ...(remux.cacheDir === undefined ? {} : { cacheDir: remux.cacheDir }),
        ffmpegPath: remux.ffmpegPath,
        ...(remux.signal === undefined ? {} : { signal: remux.signal }),
      });
      if (remuxed !== undefined) {
        servedPath = remuxed;
        ext = ".mp4";
        remuxedArtifacts.add(artifact.id);
      }
    }
    const relative = `artifacts/${artifact.id}${resourceVersion}${ext}`;
    paths.set(artifact.id, `./${relative}`);
    if (!selected.has(artifact.id)) continue;
    if (resources === "reference") {
      if (!information!.isFile() || artifact.resource.size !== undefined && information!.size !== artifact.resource.size) {
        throw new Error(`HTML Programme Artifact ${artifact.id} differs from its declared resource.`);
      }
      artifactPaths.set(artifact.resource.address, artifact.resource.address);
      referencedArtifacts.set(`/${relative}`, servedPath);
      continue;
    }
    const destination = join(directory, relative);
    artifactPaths.set(artifact.resource.address, destination);
    const version = videoSource !== undefined ? await localVideoSourceVersion(artifact.resource.address) : undefined;
    if (servedPath !== artifact.resource.address) {
      await copyFile(servedPath, destination, constants.COPYFILE_FICLONE);
    } else {
      await copyFile(artifact.resource.address, destination, constants.COPYFILE_FICLONE);
    }
    if (servedPath === artifact.resource.address && artifact.resource.size !== undefined && (await stat(destination)).size !== artifact.resource.size) {
      throw new Error(`HTML Programme Artifact ${artifact.id} size differs from its declared resource.`);
    }
    if (version !== undefined && version === await localVideoSourceVersion(artifact.resource.address)) {
      videoVersions.set(artifact.resource.address, version);
    }
  }
  const state = materializer.materialize(
    program,
    (_resource, id) => {
      const path = paths.get(id);
      if (path === undefined) throw new Error(`HTML Programme Artifact ${id} has no staged path.`);
      return path;
    },
    (source) => (remuxedArtifacts.has(source.artifactId) ? { transport: "container-stream", streamIndex: 0 } : undefined),
  );
  const document = join(directory, "index.html");
  if (writeDocument) await writeFile(document, htmlProgramDocument(state), "utf8");
  return { state, directory, document, artifactPaths, videoVersions,
    ...(resources === "reference" ? { referencedArtifacts } : {}) };
}
