import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createWebCodecsExporter } from "../src/browser/webcodecs-exporter.js";

describe("createWebCodecsExporter quantizer calibration and platform selection", () => {
  it("maps draft/standard/high bitrates to calibrated resolution- and fps-invariant H.264 QP tiers", () => {
    const exporter = createWebCodecsExporter({
      async renderFrameToCanvas() { throw new Error("unused"); },
      getStaticSignature() { return null; },
    });
    // 1080p30 tiers: draft=6M -> 27, standard=14M -> 20, high=26M -> 15
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 30, bitrate: 6_000_000 }), 27);
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 30, bitrate: 14_000_000 }), 20);
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 30, bitrate: 26_000_000 }), 15);
    // 1080p24 scaled bitrates keep identical bpp -> identical QP tiers
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 24, bitrate: 4_800_000 }), 27);
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 24, bitrate: 11_200_000 }), 20);
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 24, bitrate: 20_800_000 }), 15);
    // Clamped within safe bounds [12, 34]
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 30, bitrate: 100_000 }), 34);
    assert.equal(exporter.resolveQuantizer({ width: 1920, height: 1080, fps: 30, bitrate: 100_000_000 }), 12);
  });

  it("prefers hardware quantizer mode on Windows and passes per-frame avc.quantizer while keeping VBR on macOS", async () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const origVideoEncoder = (globalThis as Record<string, unknown>).VideoEncoder;
    const origVideoFrame = (globalThis as Record<string, unknown>).VideoFrame;
    const origFetch = globalThis.fetch;

    const runWithUA = async (userAgent: string) => {
      const configured: VideoEncoderConfig[] = [];
      const encodedOpts: Array<Record<string, unknown>> = [];

      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { userAgent, platform: userAgent.includes("Windows") ? "Win32" : "MacIntel" },
      });
      (globalThis as Record<string, unknown>).fetch = async () => ({ ok: true, status: 200 });
      (globalThis as Record<string, unknown>).VideoFrame = class MockVideoFrame {
        close() {}
      };
      (globalThis as Record<string, unknown>).VideoEncoder = class MockVideoEncoder {
        state = "unconfigured";
        encodeQueueSize = 0;
        readonly #cb: { output: (chunk: unknown, meta?: unknown) => void };
        constructor(init: { output: (chunk: unknown, meta?: unknown) => void }) {
          this.#cb = init;
        }
        static async isConfigSupported() { return { supported: true }; }
        addEventListener() {}
        removeEventListener() {}
        configure(cfg: VideoEncoderConfig) {
          this.state = "configured";
          configured.push(cfg);
        }
        encode(_frame: unknown, opts: Record<string, unknown>) {
          encodedOpts.push(opts);
          this.#cb.output({
            timestamp: encodedOpts.length * 41667,
            byteLength: 4,
            copyTo(dst: Uint8Array) { dst.set([0, 0, 0, 1]); },
          });
        }
        async flush() {}
        close() { this.state = "closed"; }
      };

      const exporter = createWebCodecsExporter({
        async renderFrameToCanvas() {
          return { canvas: {} as HTMLCanvasElement, decodeMs: 1, renderMs: 1, tierCUsed: false };
        },
        getStaticSignature() { return null; },
      });
      await exporter.exportRange({
        startFrame: 0,
        endFrameExclusive: 2,
        width: 1920,
        height: 1080,
        fps: 24,
        bitrate: 11_200_000,
        gopFrames: 48,
        uploadChunkUrl: "http://127.0.0.1/upload",
      }, new AbortController().signal);
      return { configured, encodedOpts };
    };

    try {
      const win = await runWithUA("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/135.0.0.0");
      assert.equal(win.configured[0]?.bitrateMode, "quantizer");
      assert.equal(win.configured[0]?.hardwareAcceleration, "prefer-hardware");
      assert.deepEqual(win.encodedOpts[0], { keyFrame: true, avc: { quantizer: 20 } });
      assert.deepEqual(win.encodedOpts[1], { keyFrame: false, avc: { quantizer: 20 } });

      const mac = await runWithUA("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/135.0.0.0");
      assert.equal(mac.configured[0]?.bitrateMode, "variable");
      assert.equal(mac.configured[0]?.latencyMode, "quality");
      assert.deepEqual(mac.encodedOpts[0], { keyFrame: true });
    } finally {
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
      (globalThis as Record<string, unknown>).VideoEncoder = origVideoEncoder;
      (globalThis as Record<string, unknown>).VideoFrame = origVideoFrame;
      globalThis.fetch = origFetch;
    }
  });
});
