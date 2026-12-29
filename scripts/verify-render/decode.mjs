/**
 * Dimension 2 — `decode`:
 * WebCodecs VideoDecoder pool behavior: classic MP4 (-bf 2), fragmented MP4 (-bf 3, 60fps),
 * multi-track same-URL piecewise loop warm-worker reuse, B-frame reverse block-window L2 prefill,
 * multi-`stsd` dynamic `avcC` switching, and R4.7 long-GOP (`g=180`) non-zero in-point cut
 * under tight L1/surface budget.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assert,
  assertWarmWorkerReused,
  audioMediaItem,
  brightCentroidX,
  decodeFrameRgb24,
  encodeRgbMp4,
  ffmpeg,
  linearMap,
  meanAbsRgbDiff,
  mediaItem,
  pixelAt,
  sec,
  writeRgbSequence,
} from "./harness.mjs";

export const DIMENSION = {
  id: "decode",
  title: "WebCodecs Decode Pool, Multi-Track, Reverse & Long-GOP",
  checks: [
    "classic-fmp4-and-multitrack",
    "reverse-and-multi-stsd",
    "long-gop-inpoint-l1-bound",
  ],
};

export async function runDecodeDimension(ctx) {
  const { pkgs, renderRuntime, mediaDir, assets } = ctx;
  const { extractMp4H264Track, Mp4Muxer } = pkgs;

  // ---------------------------------------------------------------------------
  // 1. classic-fmp4-and-multitrack: Classic MP4 (-bf 2) + dual-track fMP4/60fps PIP
  //    + 5-track same-URL loop wrap warm-worker reuse
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("decode", "classic-fmp4-and-multitrack")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv", "fmp4", "fmp460");

    const rClassic = await ctx.runExportCase({
      name: "decode-classic-mp4-av",
      expectedFrames: 60,
      withAudio: true,
      expectAudio: true,
      smartRender: false,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("c1-v", assets.classicAv, 0, 2)],
      }],
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        processes: [{ id: "at1", operator: { package: "@hypit.audio/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -2 } }],
        items: [audioMediaItem("c1-a", assets.classicAv, 0, 2, {
          animations: { gain: { keyframes: [{ at: sec(0), value: 0, easing: "ease-out" }, { at: sec(1, 2), value: 1 }] } },
        })],
      }],
      groups: [{ id: "g1", items: ["c1-v", "c1-a"] }],
      check: ({ exec }) => ctx.enforceWebCodecsDecode("decode.classic-mp4", exec),
    });

    await ctx.runExportCase({
      name: "decode-dual-fmp4-pip",
      width: 640, height: 360, expectedFrames: 30,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("c3a", assets.classicAv, sec(0), sec(1, 2), { width: 640, height: 360 }),
            mediaItem("c3b", assets.fmp4, sec(1, 2), sec(1, 2), { width: 640, height: 360 }),
          ],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [mediaItem("c3pip", assets.fmp460, 0, 1, {
            frame: { width: 190, height: 107, fit: "cover" }, transform: { x: 430, y: 20 }, blendMode: "normal",
            processes: [
              { id: "sh1", operator: { package: "@hypit.motion/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 12 } },
              { id: "sh2", operator: { package: "@hypit.motion/motion-fine", symbol: "shadow" }, enabled: true, parameters: { offsetX: 6, offsetY: 8, blur: 12, opacity: 45, color: "#000000" } },
            ],
          })],
        },
        {
          id: "adj1", kind: "picture", enabled: true,
          items: [{
            id: "grade1", kind: "adjust", start: sec(0), duration: sec(1), enabled: true,
            processes: [{
              id: "c3-grade", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true,
              parameters: { grade: { exposure: 0.15, contrast: 0.12, saturation: 0.15, temperature: 0.05 } },
            }],
          }],
        },
      ],
      transitions: [{
        id: "tr1", outgoing: "c3a", incoming: "c3b", duration: sec(1, 5),
        operator: { package: "@hypit.motion/motion-fine", symbol: "dissolve" }, parameters: {},
      }],
      check: ({ exec }) => ctx.enforceWebCodecsDecode("decode.dual-fmp4-pip", exec),
    });

    // 5-track same-URL + loop wrap across 2 consecutive passes on the same warm worker
    const warmBefore = renderRuntime.warmWorkerStats();
    const loopTracks = [
      {
        id: "v1-loop", kind: "picture", enabled: true,
        items: [
          mediaItem("loop-a", assets.fmp4, 0, 1, { width: 640, height: 360, sourceStart: 0 }),
          mediaItem("loop-b", assets.fmp4, 1, 1, { width: 640, height: 360, sourceStart: 1 }),
          mediaItem("loop-c", assets.fmp4, 2, 1, { width: 640, height: 360, sourceStart: 0 }),
        ],
      },
      {
        id: "v2-pip-a", kind: "picture", enabled: true,
        items: [mediaItem("pip-a", assets.fmp4, 0, 3, {
          frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 16, y: 16 },
          sourceTime: {
            pieces: [
              { target: { start: sec(0), end: sec(3, 2) }, sourceAtStart: sec(1, 2), rate: { numerator: 1, denominator: 1 } },
              { target: { start: sec(3, 2), end: sec(3) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } },
            ],
          },
        })],
      },
      {
        id: "v3-pip-b", kind: "picture", enabled: true,
        items: [mediaItem("pip-b", assets.fmp4, 0, 3, {
          frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 464, y: 16 },
          sourceTime: {
            pieces: [
              { target: { start: sec(0), end: sec(1) }, sourceAtStart: sec(1), rate: { numerator: 1, denominator: 1 } },
              { target: { start: sec(1), end: sec(3) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } },
            ],
          },
        })],
      },
      {
        id: "v4-pip-c", kind: "picture", enabled: true,
        items: [mediaItem("pip-c", assets.fmp4, 0, 3, {
          frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 16, y: 254 },
          sourceTime: {
            pieces: [
              { target: { start: sec(0), end: sec(7, 4) }, sourceAtStart: sec(1, 4), rate: { numerator: 1, denominator: 1 } },
              { target: { start: sec(7, 4), end: sec(3) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } },
            ],
          },
        })],
      },
      {
        id: "v5-classic", kind: "picture", enabled: true,
        items: [mediaItem("pip-d", assets.classicAv, 0, 3, {
          frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 464, y: 254 },
        })],
      },
    ];
    const checkLoopPass = (label) => ({ exec }) => {
      assert(exec.capture === "webcodecs", `${label}: expected webcodecs, got ${exec.capture}`);
      assert(exec.fallbackReason === undefined, `${label}: unexpected fallback ${exec.fallbackReason}`);
      assert(exec.timings?.decoderMode && exec.timings.decoderMode !== "none", `${label}: missing decoderMode`);
      if (ctx.requireHw) assert(exec.timings.decoderMode === "hw", `${label}: expected hw decode, got ${exec.timings.decoderMode}`);
      assert((exec.timings?.decoderResets ?? 0) <= 10, `${label}: decoderResets=${exec.timings?.decoderResets} > 10`);
      assert((exec.timings?.peakSurfaces ?? 0) <= 24, `${label}: peakSurfaces=${exec.timings?.peakSurfaces} > 24`);
    };

    const p1 = await ctx.runExportCase({
      name: "decode-loop5-p1", width: 640, height: 360, expectedFrames: 90, smartRender: false,
      pictureTracks: loopTracks, check: checkLoopPass("decode.loop5-p1"),
    });
    const p2 = await ctx.runExportCase({
      name: "decode-loop5-p2", width: 640, height: 360, expectedFrames: 90, smartRender: false,
      pictureTracks: loopTracks, check: checkLoopPass("decode.loop5-p2"),
    });
    assertWarmWorkerReused(warmBefore, renderRuntime.warmWorkerStats(), 2, "decode.loop5");

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS decode.classic-fmp4-and-multitrack | classic(60f,rst=0) + dualPip(30f) + loop5x2(p1Rst=${p1.exec.timings?.decoderResets ?? 0},p2Rst=${p2.exec.timings?.decoderResets ?? 0}) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("decode.classic-fmp4-and-multitrack", wallMs, {
      frames: 270,
      fps: rClassic.exec.throughputFps ?? 0,
      capture: rClassic.exec.capture,
      encoder: `${rClassic.exec.encoder}(${rClassic.exec.hardwareEncoder ? "hw" : "sw"})`,
      decMode: rClassic.exec.timings?.decoderMode ?? "-",
      resets: (p1.exec.timings?.decoderResets ?? 0) + (p2.exec.timings?.decoderResets ?? 0),
      surf: Math.max(rClassic.exec.timings?.peakSurfaces ?? 0, p1.exec.timings?.peakSurfaces ?? 0, p2.exec.timings?.peakSurfaces ?? 0),
    });
  }

  // ---------------------------------------------------------------------------
  // 2. reverse-and-multi-stsd: 60f B-frame reverse + multi-stsd spliced MP4 decode
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("decode", "reverse-and-multi-stsd")) {
    const t0 = performance.now();
    await ctx.ensureMedia("fmp4");
    const warmBefore = renderRuntime.warmWorkerStats();

    const revRes = await ctx.runExportCase({
      name: "decode-reverse-60f-bf3",
      width: 640, height: 360, expectedFrames: 60, smartRender: false,
      pictureTracks: [{
        id: "v1-rev", kind: "picture", enabled: true,
        items: [mediaItem("rev", assets.fmp4, 0, 2, {
          width: 640, height: 360,
          sourceTime: linearMap(2, 1, 2, 1, -1, 1),
        })],
      }],
      check: async ({ exec, outPath }) => {
        assert(exec.capture === "webcodecs", `decode.reverse: expected webcodecs, got ${exec.capture}`);
        assert(exec.fallbackReason === undefined, `decode.reverse: unexpected fallback ${exec.fallbackReason}`);
        if (ctx.requireHw) assert(exec.timings?.decoderMode === "hw", `decode.reverse: expected hw decode, got ${exec.timings?.decoderMode}`);
        assert((exec.timings?.decoderResets ?? 0) <= 10, `decode.reverse: decoderResets=${exec.timings?.decoderResets} > 10`);
        assert((exec.timings?.peakSurfaces ?? 0) <= 24, `decode.reverse: peakSurfaces=${exec.timings?.peakSurfaces} > 24`);

        const [revF0, revF59, srcF1, srcF59] = await Promise.all([
          decodeFrameRgb24(outPath, 0),
          decodeFrameRgb24(outPath, 59),
          decodeFrameRgb24(ctx.paths.fmp4, 1, "scale=640:360:flags=bicubic"),
          decodeFrameRgb24(ctx.paths.fmp4, 59, "scale=640:360:flags=bicubic"),
        ]);
        const d0vs59 = meanAbsRgbDiff(revF0, srcF59);
        const d0vs1 = meanAbsRgbDiff(revF0, srcF1);
        const d59vs1 = meanAbsRgbDiff(revF59, srcF1);
        const d59vs59 = meanAbsRgbDiff(revF59, srcF59);
        assert(d0vs59 < d0vs1 && d0vs59 < 12, `decode.reverse f0 should match src f59 (d59=${d0vs59.toFixed(2)}, d1=${d0vs1.toFixed(2)})`);
        assert(d59vs1 < d59vs59 && d59vs1 < 12, `decode.reverse f59 should match src f1 (d1=${d59vs1.toFixed(2)}, d59=${d59vs59.toFixed(2)})`);
      },
    });

    // Multi-stsd spliced MP4 (`baseline` red + `high` blue -> avcCList.length === 2)
    const tmpDir = join(mediaDir, "decode-multi-stsd");
    await mkdir(tmpDir, { recursive: true });
    const segAPath = join(tmpDir, "stsd-a.mp4");
    const segBPath = join(tmpDir, "stsd-b.mp4");
    const splicedPath = join(tmpDir, "stsd-spliced.mp4");
    await Promise.all([
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=#e02020:s=320x180:r=30:d=0.5",
        "-c:v", "libx264", "-profile:v", "baseline", "-level", "3.0", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-movflags", "+faststart", segAPath,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=#2040e0:s=320x180:r=30:d=0.5",
        "-c:v", "libx264", "-profile:v", "high", "-level", "3.1", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-movflags", "+faststart", segBPath,
      ]),
    ]);
    const muxer = new Mp4Muxer({ video: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 } } });
    await muxer.spliceMp4VideoTrack(await readFile(segAPath));
    await muxer.spliceMp4VideoTrack(await readFile(segBPath));
    const splicedBytes = await muxer.finalize();
    assert(splicedBytes !== undefined, `decode.multi-stsd: Mp4Muxer.finalize returned undefined`);
    assert(extractMp4H264Track(splicedBytes).avcCList.length === 2, `decode.multi-stsd: expected 2 avcC entries`);
    await writeFile(splicedPath, splicedBytes);
    const splicedAsset = await ctx.adopt(splicedPath, "video/mp4");

    await ctx.runExportCase({
      name: "decode-multi-stsd-avcc",
      width: 320, height: 180, expectedFrames: 30, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("stsd", splicedAsset, 0, 1, { width: 320, height: 180 })],
      }],
      check: async ({ exec, outPath }) => {
        assert(exec.capture === "webcodecs", `decode.multi-stsd: expected webcodecs, got ${exec.capture}`);
        const pxA = pixelAt(await decodeFrameRgb24(outPath, 5), 320, 160, 90);
        const pxB = pixelAt(await decodeFrameRgb24(outPath, 22), 320, 160, 90);
        assert(pxA[0] > 180 && pxA[2] < 65, `decode.multi-stsd f5 should be red, got ${pxA}`);
        assert(pxB[2] > 180 && pxB[0] < 65, `decode.multi-stsd f22 should be blue, got ${pxB}`);
      },
    });
    assertWarmWorkerReused(warmBefore, renderRuntime.warmWorkerStats(), 2, "decode.reverse-and-multi-stsd");

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS decode.reverse-and-multi-stsd | reverse60f(rst=${revRes.exec.timings?.decoderResets ?? 0}, ${revRes.exec.throughputFps}fps) + multiStsd(avcC=2) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("decode.reverse-and-multi-stsd", wallMs, {
      frames: 90,
      fps: revRes.exec.throughputFps ?? 0,
      capture: revRes.exec.capture,
      encoder: `${revRes.exec.encoder}(${revRes.exec.hardwareEncoder ? "hw" : "sw"})`,
      decMode: revRes.exec.timings?.decoderMode ?? "-",
      resets: revRes.exec.timings?.decoderResets ?? 0,
      surf: revRes.exec.timings?.peakSurfaces ?? 0,
    });
  }

  // ---------------------------------------------------------------------------
  // 3. long-gop-inpoint-l1-bound (R4.7): Cut deep inside a 180-frame B-frame GOP
  //    (in-point at frame 105) + dissolve to frame 140, verifying zero resets,
  //    exact pixels, and tight R4.7 L1/surface cap (<= 12)
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("decode", "long-gop-inpoint-l1-bound")) {
    const t0 = performance.now();
    const tmpDir = join(mediaDir, "decode-long-gop");
    await mkdir(tmpDir, { recursive: true });
    const w = 320;
    const h = 180;
    const rawPath = join(tmpDir, "long-gop-180.rgb");
    const mp4Path = join(tmpDir, "long-gop-180.mp4");

    await writeRgbSequence(rawPath, w, h, 180, (f, x, y) => {
      const x0 = 16 + Math.floor(f * 1.4);
      return (x >= x0 && x < x0 + 10 && y >= 24 && y < 156) ? [244, 246, 250] : [22, 30, 44];
    });
    await encodeRgbMp4({
      rawPath, outPath: mp4Path, width: w, height: h, fps: 30, gop: 180, bframes: 2,
      extraArgs: ["-keyint_min", "180", "-sc_threshold", "0"],
    });
    const longGopAsset = await ctx.adopt(mp4Path, "video/mp4");

    const r = await ctx.runExportCase({
      name: "decode-long-gop-inpoint",
      width: w, height: h, expectedFrames: 45, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("lg-a", longGopAsset, sec(0), sec(1), {
            width: w, height: h, sourceStart: 105, sourceStartDen: 30,
          }),
          mediaItem("lg-b", longGopAsset, sec(1), sec(1, 2), {
            width: w, height: h, sourceStart: 140, sourceStartDen: 30,
          }),
        ],
      }],
      transitions: [{
        id: "lg-tr", outgoing: "lg-a", incoming: "lg-b", duration: sec(6, 30),
        operator: { package: "@hypit.motion/motion-fine", symbol: "dissolve" }, parameters: {},
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("decode.long-gop-inpoint", exec, { maxSurfaces: 12 });
        const checks = [
          { outF: 0, srcF: 105 },
          { outF: 14, srcF: 119 },
          { outF: 40, srcF: 150 },
        ];
        for (const { outF, srcF } of checks) {
          const rgb = await decodeFrameRgb24(outPath, outF);
          const cx = brightCentroidX(rgb, w, 30, 150, 150);
          const exp = 16 + Math.floor(srcF * 1.4) + 4.5;
          assert(
            Math.abs(cx - exp) <= 2.5,
            `decode.long-gop-inpoint f${outF} (src ${srcF}): expected cx=${exp.toFixed(1)}, got ${cx.toFixed(2)}`,
          );
        }
      },
    });

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS decode.long-gop-inpoint-l1-bound | g=180 in=f105+dissolve(45f) | rst=${r.exec.timings?.decoderResets ?? 0} surf=${r.exec.timings?.peakSurfaces ?? 0} | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("decode.long-gop-inpoint-l1-bound", wallMs, {
      frames: 45,
      fps: r.exec.throughputFps ?? 0,
      capture: r.exec.capture,
      encoder: `${r.exec.encoder}(${r.exec.hardwareEncoder ? "hw" : "sw"})`,
      decMode: r.exec.timings?.decoderMode ?? "-",
      resets: r.exec.timings?.decoderResets ?? 0,
      surf: r.exec.timings?.peakSurfaces ?? 0,
    });
  }
}
