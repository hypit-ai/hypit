import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HtmlProgramMaterializer, type HtmlProgram, type HtmlProgramState } from "@hypit/picture-program";
import { stageHtmlProgram } from "./stage.js";
import { serveHtmlProgram } from "./server.js";
import type { LocalHtmlRenderOptions } from "./types.js";

/**
 * Reusable live resource origin for headless Dedicated Web Worker frame capture,
 * still delivery, and heavy-segment rendering. Serves Tier A ISO-BMFF video files
 * directly via HTTP Range alongside in-memory Programme state and Worker runtime.
 */
export async function openLiveStage(program: HtmlProgram, options: LocalHtmlRenderOptions) {
  const directory = await mkdtemp(join(tmpdir(), "hypit-stage-"));
  const resources = new Map<string, string>();
  const materializer = new HtmlProgramMaterializer();
  let currentState: HtmlProgramState | undefined;

  const prepare = async (next: HtmlProgram, signal?: AbortSignal) => {
    const files = await stageHtmlProgram(
      next,
      directory,
      undefined,
      "reference",
      materializer,
      {
        ffmpegPath: options.ffmpegPath ?? "ffmpeg",
        ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
        ...(options.remuxCacheRoot === undefined ? {} : { cacheDir: options.remuxCacheRoot }),
        ...(signal === undefined ? {} : { signal }),
      },
    );
    resources.clear();
    for (const [path, address] of files.referencedArtifacts ?? []) resources.set(path, address);
    currentState = files.state;
    return files;
  };

  let server: Awaited<ReturnType<typeof serveHtmlProgram>> | undefined;
  const close = async () => {
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const files = await prepare(program, options.signal);
    server = await serveHtmlProgram(directory, {
      getState: () => currentState!,
      referencedArtifacts: resources,
      ...(options.stageRegistry === undefined ? {} : { stageRegistry: options.stageRegistry }),
    });
    return {
      ...files,
      url: server.url,
      registerExportStream: server.registerExportStream,
      registerStillStream: server.registerStillStream,
      update: (next: HtmlProgram, signal?: AbortSignal) => prepare(next, signal),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
