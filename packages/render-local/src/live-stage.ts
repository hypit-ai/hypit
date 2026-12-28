import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PictureProgramMaterializer, type PictureProgram, type PictureProgramState } from "@hypit/picture-program";
import { probeHostGpuDriverInfo, resolvePreferredRenderBackend } from "./hardware.js";
import { stagePictureProgram } from "./stage.js";
import { servePictureProgram } from "./server.js";
import type { LocalPictureRenderOptions } from "./types.js";

/**
 * Reusable live resource origin for headless Dedicated Web Worker frame capture,
 * still delivery, and heavy-segment rendering. Serves Tier A ISO-BMFF video files
 * directly via HTTP Range alongside in-memory Programme state and Worker runtime.
 */
export async function openLiveStage(program: PictureProgram, options: LocalPictureRenderOptions) {
  const directory = await mkdtemp(join(tmpdir(), "hypit-stage-"));
  const resources = new Map<string, string>();
  const materializer = new PictureProgramMaterializer();
  let currentState: PictureProgramState | undefined;

  const prepare = async (next: PictureProgram, signal?: AbortSignal) => {
    const files = await stagePictureProgram(
      next,
      directory,
      undefined,
      materializer,
      {
        ffmpegPath: options.ffmpegPath ?? "ffmpeg",
        ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
        ...(options.remuxCacheRoot === undefined ? {} : { cacheDir: options.remuxCacheRoot }),
        ...(options.onRemuxWrite === undefined ? {} : { onCacheWrite: options.onRemuxWrite }),
        ...(options.allowHevcDirect === undefined ? {} : { allowHevcDirect: options.allowHevcDirect }),
        ...(signal === undefined ? {} : { signal }),
      },
    );
    resources.clear();
    for (const [path, address] of files.referencedArtifacts) resources.set(path, address);
    currentState = files.state;
    return files;
  };

  let server: Awaited<ReturnType<typeof servePictureProgram>> | undefined;
  const close = async () => {
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const [files, hostGpuDriverInfo] = await Promise.all([
      prepare(program, options.signal),
      probeHostGpuDriverInfo(),
    ]);
    const preferredBackend = resolvePreferredRenderBackend(options.preferredBackend);
    server = await servePictureProgram(directory, {
      getState: () => currentState!,
      referencedArtifacts: resources,
      preferredBackend,
      hostGpuDriverInfo,
      ...(options.stageRegistry === undefined ? {} : { stageRegistry: options.stageRegistry }),
    });
    return {
      ...files,
      url: server.url,
      registerExportStream: server.registerExportStream,
      registerStillStream: server.registerStillStream,
      update: (next: PictureProgram, signal?: AbortSignal) => prepare(next, signal),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
