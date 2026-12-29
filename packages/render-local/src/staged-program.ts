import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PictureRasterRequest } from "@hypit/picture-program";
import { servePictureProgram } from "./server.js";
import { stagePictureProgram } from "./stage.js";
import type { LocalPictureRenderOptions, StagedPictureProgram } from "./types.js";

/**
 * Lifecycle owner for temporary staged PictureProgram bundles and local HTTP staging servers.
 */

export async function openStaged(
  program: PictureRasterRequest["program"],
  selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalPictureRenderOptions,
): Promise<StagedPictureProgram & { readonly close: () => Promise<void>; readonly diagnostic: (error: unknown) => unknown }> {
  const directory = await mkdtemp(join(tmpdir(), "hypit-picture-render-"));
  const controller = new AbortController();
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
  let server: Awaited<ReturnType<typeof servePictureProgram>> | undefined;
  const close = async () => {
    controller.abort();
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const files = await stagePictureProgram(
      program,
      directory,
      selection,
      undefined,
      {
        ffmpegPath: options.ffmpegPath ?? "ffmpeg",
        ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
        ...(options.remuxCacheRoot === undefined ? {} : { cacheDir: options.remuxCacheRoot }),
        ...(options.onRemuxWrite === undefined ? {} : { onCacheWrite: options.onRemuxWrite }),
        ...(options.allowHevcDirect === undefined ? {} : { allowHevcDirect: options.allowHevcDirect }),
        signal,
      },
    );
    signal.throwIfAborted();

    server = await servePictureProgram(directory, {
      getState: () => files.state,
      referencedArtifacts: files.referencedArtifacts,
      ...(options.preferredBackend === undefined ? {} : { preferredBackend: options.preferredBackend }),
      ...(options.stageRegistry === undefined ? {} : { stageRegistry: options.stageRegistry }),
    });
    signal.throwIfAborted();
    return {
      ...files,
      url: server.url,
      registerExportStream: server.registerExportStream,
      registerStillStream: server.registerStillStream,
      close,
      diagnostic: (error: unknown) => error,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withStagedPictureProgram<T>(
  program: PictureRasterRequest["program"],
  selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalPictureRenderOptions,
  run: (staged: StagedPictureProgram) => Promise<T>,
): Promise<T> {
  const files = await openStaged(program, selection, options);
  try {
    return await run(files);
  } catch (error) {
    throw files.diagnostic(error);
  } finally {
    await files.close();
  }
}
