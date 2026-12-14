import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { computeH264TargetBitrate } from "@hypit/picture-program/video";
import { encodeWebCodecsH264Chunk } from "../src/webcodecs-chunk.js";
import type { HtmlFrameCaptureWorker, StagedHtmlProgram, WebCodecsWorkerExportRequest } from "../src/types.js";

function makeFakeStage(dir: string, hooks: { readonly onAbort?: () => void; readonly onClose?: () => void; readonly tierCSpawns?: () => number } = {}) {
  const registered: { token: string; path: string }[] = [];
  const staged = {
    directory: dir,
    tierCSpawns: hooks.tierCSpawns ?? (() => 0),
    registerExportStream(token: string, h264Path: string) {
      registered.push({ token, path: h264Path });
      return {
        uploadChunkUrl: `http://127.0.0.1/chunk/${token}`,
        progressUrl: `http://127.0.0.1/progress/${token}`,
        close: async () => { hooks.onClose?.(); },
        abort: () => { hooks.onAbort?.(); },
      };
    },
  } as unknown as StagedHtmlProgram;
  return { staged, registered };
}

describe("Single-owner encodeWebCodecsH264Chunk executor", () => {
  it("computes shared bitrate, invokes worker.exportWebCodecs, remuxes Annex-B, and cleans temp h264", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-wc-chunk-"));
    try {
      let seenRequest: WebCodecsWorkerExportRequest | undefined;
      let remuxArgs: Record<string, unknown> | undefined;
      let closed = false;
      let audioMuxed = false;
      let spawns = 2;
      const { staged, registered } = makeFakeStage(dir, {
        onClose: () => { closed = true; },
        tierCSpawns: () => spawns,
      });
      const worker = {
        exportWebCodecs: async (req: WebCodecsWorkerExportRequest) => {
          seenRequest = req;
          spawns = 5;
          await writeFile(registered[0]!.path, Buffer.from("fake-annexb"));
          return { codec: "avc1.4d4028", hardwareEncoder: true, frameCount: 48, bytes: 11 };
        },
      } as unknown as HtmlFrameCaptureWorker;

      const dest = join(dir, "out.mp4");
      const res = await encodeWebCodecsH264Chunk({
        worker,
        staged,
        startFrame: 0,
        endFrameExclusive: 48,
        width: 1920,
        height: 1080,
        frameRate: { numerator: 24, denominator: 1 },
        quality: "standard",
        gopFrames: 48,
        destination: dest,
        audioPathPromise: Promise.resolve("/tmp/audio.wav"),
        onAudioMuxed: () => { audioMuxed = true; },
        remux: async (args) => {
          remuxArgs = args;
          await writeFile(args.destination, Buffer.from("fake-mp4"));
        },
        signal: new AbortController().signal,
      });

      assert.equal(closed, true);
      assert.equal(audioMuxed, true);
      assert.equal(res.bitrate, computeH264TargetBitrate("standard", 1920, 1080, 24));
      assert.equal(seenRequest?.bitrate, res.bitrate);
      assert.equal(seenRequest?.gopFrames, 48);
      assert.equal(res.outputPath, dest);
      assert.equal(res.tierCSpawns, 3);
      assert.equal(remuxArgs?.audioPath, "/tmp/audio.wav");
      assert.equal(existsSync(registered[0]!.path), false, "temporary .h264 must be cleaned up in finally");
      assert.equal(existsSync(dest), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps raw H.264 output and skips remux when keepRawH264 is true", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-wc-raw-"));
    try {
      let remuxCalled = false;
      const { staged } = makeFakeStage(dir);
      const rawPath = join(dir, "slice.h264");
      const worker = {
        exportWebCodecs: async () => {
          await writeFile(rawPath, Buffer.from("raw-h264"));
          return { codec: "avc1.4d4028", hardwareEncoder: true, frameCount: 24, bytes: 8 };
        },
      } as unknown as HtmlFrameCaptureWorker;

      const res = await encodeWebCodecsH264Chunk({
        worker,
        staged,
        startFrame: 0,
        endFrameExclusive: 24,
        width: 1920,
        height: 1080,
        frameRate: { numerator: 24, denominator: 1 },
        quality: "standard",
        gopFrames: 24,
        destination: join(dir, "unused.mp4"),
        h264Path: rawPath,
        keepRawH264: true,
        remux: async () => { remuxCalled = true; },
        signal: new AbortController().signal,
      });

      assert.equal(remuxCalled, false);
      assert.equal(res.outputPath, rawPath);
      assert.equal(existsSync(rawPath), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("aborts stream and cleans partial files when validateSummary rejects (e.g. auxiliary software fallback)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-wc-reject-"));
    try {
      let aborted = false;
      const { staged, registered } = makeFakeStage(dir, { onAbort: () => { aborted = true; } });
      const dest = join(dir, "out.mp4");
      const worker = {
        exportWebCodecs: async () => {
          await writeFile(registered[0]!.path, Buffer.from("partial"));
          return { codec: "avc1.4d4028", hardwareEncoder: false, frameCount: 24, bytes: 7 };
        },
      } as unknown as HtmlFrameCaptureWorker;

      await assert.rejects(
        () => encodeWebCodecsH264Chunk({
          worker,
          staged,
          startFrame: 0,
          endFrameExclusive: 24,
          width: 1920,
          height: 1080,
          frameRate: { numerator: 24, denominator: 1 },
          quality: "standard",
          gopFrames: 15,
          destination: dest,
          validateSummary: (s) => {
            if (!s.hardwareEncoder) throw new Error("Auxiliary WebCodecs encoder fell back to software.");
          },
          remux: async () => { throw new Error("should not remux"); },
          signal: new AbortController().signal,
        }),
        /fell back to software/,
      );
      assert.equal(aborted, true);
      assert.equal(existsSync(registered[0]!.path), false);
      assert.equal(existsSync(dest), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is the sole caller of worker.exportWebCodecs across render.ts and segment-store.ts", async () => {
    const renderSrc = await readFile(join(import.meta.dirname, "../src/render.ts"), "utf8");
    const storeSrc = await readFile(join(import.meta.dirname, "../src/segment-store.ts"), "utf8");
    assert.equal(renderSrc.includes(".exportWebCodecs("), false);
    assert.equal(storeSrc.includes(".exportWebCodecs("), false);
    assert.equal(renderSrc.includes("encodeWebCodecsH264Chunk("), true);
    assert.equal(storeSrc.includes("encodeWebCodecsH264Chunk("), true);
  });
});
