import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HtmlProgramMaterializer, type HtmlProgram } from "@hypit/picture-program";
import { stageHtmlProgram } from "./stage.js";
import { serveHtmlProgram } from "./server.js";
import { createPreparedSourceFrames, localVideoSourceVersion } from "./source-frames.js";
import type { PreviewSourceCache } from "./preview-sources.js";
import type { LocalHtmlRenderOptions } from "./types.js";

/** One resource origin for the lifetime of a preview, independent of author revisions. */
export async function openPreviewStage(program: HtmlProgram, options: LocalHtmlRenderOptions, cache: PreviewSourceCache) {
  const directory = await mkdtemp(join(tmpdir(), "hypit-preview-"));
  const resources = new Map<string, string>();
  let generation = 0;
  const materializer = new HtmlProgramMaterializer();
  let sources: Awaited<ReturnType<typeof createPreparedSourceFrames>> | undefined;
  let read: Awaited<ReturnType<PreviewSourceCache["bind"]>> | undefined;
  let decodedDirectory: string | undefined;
  let sourceKey: string | undefined;
  const prepare = async (next: HtmlProgram, initial: boolean) => {
    const files = await stageHtmlProgram(next, directory, undefined, "reference", initial, materializer);
    const versions = await Promise.all([...new Set(next.videoSources.map(source => source.resource.address))]
      .map(async address => [address, await localVideoSourceVersion(address)] as const));
    const versionMap = new Map(versions);
    resources.clear();
    for (const [path, address] of files.referencedArtifacts ?? []) resources.set(path, address);
    const nextSourceKey = JSON.stringify({
      frameCount: next.frameCount,
      sources: next.videoSources.map(source => ({
        id: source.id,
        address: source.resource.address,
        version: versionMap.get(source.resource.address),
        streamIndex: source.streamIndex,
        presentationStart: source.presentationStart,
        reconstruction: source.reconstruction,
        interpretation: source.interpretation,
        sourceFrames: source.sourceFrames,
      })),
    });
    if (sourceKey === nextSourceKey) return files;
    const nextDirectory = join(directory, `decoded-${++generation}`);
    const prepared = await createPreparedSourceFrames({
      program: next, selection: [{ startFrame: 0, endFrameExclusive: next.frameCount }], lazy: true,
      artifactPaths: files.artifactPaths, directory: nextDirectory,
      ffmpegPath: options.ffmpegPath ?? "ffmpeg", ffprobePath: options.ffprobePath ?? "ffprobe",
      maxBytes: options.maxDecodedSourceBytes ?? 64 * 1024 * 1024,
      ...(options.indexVideoFrames === undefined ? {} : { indexVideoFrames: options.indexVideoFrames }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    let nextRead;
    try { nextRead = await cache.bind(next, prepared.read.bind(prepared)); }
    catch (error) { await prepared.close(); throw error; }
    const previous = sources, previousDirectory = decodedDirectory;
    sources = prepared; read = nextRead; decodedDirectory = nextDirectory;
    sourceKey = nextSourceKey;
    await previous?.close();
    if (previousDirectory !== undefined) await rm(previousDirectory, { recursive: true, force: true });
    return files;
  };
  let server: Awaited<ReturnType<typeof serveHtmlProgram>> | undefined;
  const close = async () => {
    try { await server?.close(); await sources?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  };
  try {
    const files = await prepare(program, true);
    server = await serveHtmlProgram(directory, {
      read: (source, frame, signal) => read!(source, frame, signal), close: async () => {},
    }, resources);
    return { ...files, url: server.url, awaitRawFrame: server.awaitRawFrame, update: (next: HtmlProgram) => prepare(next, false), close };
  } catch (error) { await close(); throw error; }
}
