import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HtmlProgramMaterializer, htmlProgramDocument, type HtmlProgram, type HtmlProgramState } from "@hypit/picture-program";
import { stageHtmlProgram } from "./stage.js";
import { serveHtmlProgram } from "./server.js";
import { createPreparedSourceFrames, localVideoSourceVersion } from "./source-frames.js";
import type { PreviewSourceCache } from "./preview-sources.js";
import type { LocalHtmlRenderOptions } from "./types.js";

/**
 * Reusable live resource origin for measurement, frame capture, and heavy-segment rendering.
 * Serves Tier A/B video files directly via HTTP Range for browser WebCodecs zero-copy decoding,
 * and lazily initializes Tier C in-memory RGBA decoding ONLY if a non-WebCodecs codec requests `/__hypit_source/...`.
 */
export async function openLiveStage(program: HtmlProgram, options: LocalHtmlRenderOptions, cache: PreviewSourceCache) {
  const directory = await mkdtemp(join(tmpdir(), "hypit-stage-"));
  const resources = new Map<string, string>();
  let generation = 0;
  const materializer = new HtmlProgramMaterializer();
  let currentProgram = program;
  let currentState: HtmlProgramState | undefined;
  let documentDirty = false;
  let currentArtifactPaths = new Map<string, string>();
  let sourcesPromise: Promise<Awaited<ReturnType<typeof createPreparedSourceFrames>>> | undefined;
  let activeSources: Awaited<ReturnType<typeof createPreparedSourceFrames>> | undefined;
  let retiredTierCSpawns = 0;
  let readFn: Awaited<ReturnType<PreviewSourceCache["bind"]>> | undefined;
  let decodedDirectory: string | undefined;
  let sourceKey: string | undefined;

  const ensureTierCSources = async () => {
    if (readFn !== undefined) return readFn;
    if (sourcesPromise === undefined) {
      const nextDirectory = join(directory, `tierc-${++generation}`);
      decodedDirectory = nextDirectory;
      sourcesPromise = createPreparedSourceFrames({
        program: currentProgram,
        selection: [{ startFrame: 0, endFrameExclusive: currentProgram.frameCount }],
        lazy: true,
        format: "rgba",
        artifactPaths: currentArtifactPaths,
        directory: nextDirectory,
        ffmpegPath: options.ffmpegPath ?? "ffmpeg",
        ffprobePath: options.ffprobePath ?? "ffprobe",
        maxBytes: options.maxDecodedSourceBytes ?? 64 * 1024 * 1024,
        ...(options.indexVideoFrames === undefined ? {} : { indexVideoFrames: options.indexVideoFrames }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    }
    const prepared = await sourcesPromise;
    activeSources = prepared;
    readFn = await cache.bind(currentProgram, prepared.read.bind(prepared));
    return readFn;
  };

  const prepare = async (next: HtmlProgram, initial: boolean) => {
    const files = await stageHtmlProgram(
      next,
      directory,
      undefined,
      "reference",
      initial,
      materializer,
      {
        ffmpegPath: options.ffmpegPath ?? "ffmpeg",
        ...(options.remuxCacheRoot === undefined ? {} : { cacheDir: options.remuxCacheRoot }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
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
    currentProgram = next;
    currentState = files.state;
    documentDirty = !initial;
    currentArtifactPaths = new Map(files.artifactPaths);
    if (sourceKey !== nextSourceKey) {
      const prevPromise = sourcesPromise;
      const prevDir = decodedDirectory;
      if (activeSources !== undefined) {
        retiredTierCSpawns += activeSources.stats?.().spawns ?? 0;
        activeSources = undefined;
      }
      sourcesPromise = undefined;
      readFn = undefined;
      decodedDirectory = undefined;
      sourceKey = nextSourceKey;
      if (prevPromise !== undefined) {
        const prev = await prevPromise.catch(() => undefined);
        await prev?.close();
      }
      if (prevDir !== undefined) {
        await rm(prevDir, { recursive: true, force: true });
      }
    }
    return files;
  };

  let server: Awaited<ReturnType<typeof serveHtmlProgram>> | undefined;
  const close = async () => {
    try {
      await server?.close();
      if (sourcesPromise !== undefined) {
        const prev = await sourcesPromise.catch(() => undefined);
        await prev?.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const files = await prepare(program, true);
    server = await serveHtmlProgram(directory, {
      read: async (source, frame, signal) => {
        const reader = await ensureTierCSources();
        return await reader(source, frame, signal);
      },
      close: async () => {},
    }, resources);
    return {
      ...files,
      url: server.url,
      registerExportStream: server.registerExportStream,
      tierCSpawns: () => retiredTierCSpawns + (activeSources?.stats?.().spawns ?? 0),
      syncDocument: async () => {
        if (!documentDirty || currentState === undefined) return;
        await writeFile(join(directory, "index.html"), htmlProgramDocument(currentState), "utf8");
        documentDirty = false;
      },
      update: (next: HtmlProgram) => prepare(next, false),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
