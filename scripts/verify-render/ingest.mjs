/**
 * Dimension 1 — `ingest`:
 * Container remuxing, Tier A transcode, canonical bigint rational clocks,
 * non-zero start_pts/elst alignment, 10-bit HDR/Log/16-bit PNG ingest & proxy preservation,
 * and long-GOP (`maxGopFrames`) scrub-proxy triggering.
 */
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  analyze10BitRamp,
  assert,
  brightCentroidX,
  decodeFrameRgb24,
  decodeFrameRgba16,
  encodeRgbMp4,
  ffmpeg,
  linearMap,
  mediaItem,
  ntscTick,
  pixelAt,
  probeMedia,
  probePacketDurations,
  regionMeanRgb,
  sec,
  writeRgbSequence,
} from "./harness.mjs";

export const DIMENSION = {
  id: "ingest",
  title: "Media Ingest, Remux, Rational Clocks & Proxies",
  checks: [
    "remux-and-tier-a",
    "rational-clocks-and-alignment",
    "hdr-log-10bit-ingest",
    "long-gop-proxy-trigger",
  ],
};

async function resolveProxyReady(host, assetPath, profile) {
  let res = await host.assets.proxies.resolve({ path: assetPath }, profile);
  const deadline = Date.now() + 60_000;
  while (res.state === "source" && res.reason === "generating" && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 150));
    res = await host.assets.proxies.resolve({ path: assetPath }, profile);
  }
  return res;
}

export async function runIngestDimension(ctx) {
  const { pkgs, host, delivery, mediaDir, cacheRoot, assets } = ctx;
  const {
    evaluateNleAnimatedTrack,
    mediaProxyNeeded,
    parseMediaContainerIndex,
    prepareNleCompilation,
    rational,
    readNleProject,
    serializeNleProject,
    sliceNleAnimatedTrack,
    verifyMediaInspection,
  } = pkgs;

  // ---------------------------------------------------------------------------
  // 1. remux-and-tier-a: MKV + MPEG-TS lossless remux + non-WebCodecs MPEG-4 MOV Tier A transcode
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("ingest", "remux-and-tier-a")) {
    const t0 = performance.now();
    await ctx.ensureMedia("mkv", "ts", "mpeg4Mov");
    const remuxDir = join(cacheRoot, "render-remux");
    const r1 = await ctx.runExportCase({
      name: "ingest-mkv-ts-remux",
      width: 640,
      height: 360,
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("mkv-clip", assets.mkv, 0, 1, { width: 640, height: 360 }),
          mediaItem("ts-clip", assets.ts, 1, 1, { width: 640, height: 360 }),
        ],
      }],
      check: async ({ exec }) => {
        ctx.enforceWebCodecsDecode("ingest.remux", exec);
        const remuxFiles = await readdir(remuxDir).catch(() => []);
        assert(remuxFiles.length >= 2, `ingest.remux: expected >=2 cached remux files (mkv+ts), got ${remuxFiles.length}`);
      },
    });

    const r2 = await ctx.runExportCase({
      name: "ingest-tier-a-mpeg4-resize",
      width: 640,
      height: 360,
      expectedFrames: 30,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("mov-clip", assets.mpeg4Mov, 0, 1, { width: 640, height: 360 })],
      }],
      check: ({ exec }) => {
        assert(exec.capture === "webcodecs", `ingest.tier-a: expected webcodecs capture, got ${exec.capture}`);
        assert(exec.fallbackReason === undefined, `ingest.tier-a: unexpected fallback ${exec.fallbackReason}`);
        assert((exec.timings?.decoderResets ?? 0) === 0, `ingest.tier-a: unexpected decoderResets=${exec.timings?.decoderResets}`);
        assert(exec.timings?.decoderMode && exec.timings.decoderMode !== "none",
          `ingest.tier-a: expected WebCodecs decode of Tier A MP4, got decoderMode=${exec.timings?.decoderMode}`);
      },
    });
    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS ingest.remux-and-tier-a | mkv+ts remux(60f) + mpeg4-mov->TierA(30f) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("ingest.remux-and-tier-a", wallMs, {
      frames: 90,
      fps: r1.exec.throughputFps ?? 0,
      capture: r1.exec.capture,
      encoder: `${r1.exec.encoder}(${r1.exec.hardwareEncoder ? "hw" : "sw"})`,
      decMode: r1.exec.timings?.decoderMode ?? "-",
      resets: (r1.exec.timings?.decoderResets ?? 0) + (r2.exec.timings?.decoderResets ?? 0),
      surf: Math.max(r1.exec.timings?.peakSurfaces ?? 0, r2.exec.timings?.peakSurfaces ?? 0),
    });
  }

  // ---------------------------------------------------------------------------
  // 2. rational-clocks-and-alignment: NTSC 24000/1001 & 60000/1001, start_pts/elst,
  //    MKV 1ms AAC probe, hold-keyframe boundary truth & 1h NTSC track slicing
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("ingest", "rational-clocks-and-alignment")) {
    const t0 = performance.now();
    const tmpDir = join(mediaDir, "ingest-clocks");
    await mkdir(tmpDir, { recursive: true });
    const w = 320;
    const h = 180;

    const ntsc24Raw = join(tmpDir, "ntsc24.rgb");
    const ntsc24Path = join(tmpDir, "ntsc24.mp4");
    const bars15Raw = join(tmpDir, "bars15.rgb");
    const bars15Mp4 = join(tmpDir, "bars15.mp4");
    const offsetTsPath = join(tmpDir, "offset.ts");
    const elstMp4Path = join(tmpDir, "elst-delay.mp4");
    const mkvAacPath = join(tmpDir, "mkv-aac.mkv");

    await Promise.all([
      writeRgbSequence(ntsc24Raw, w, h, 24, (f, x, y) => {
        const x0 = 16 + 10 * f;
        return (x >= x0 && x < x0 + 8 && y >= 24 && y < 156) ? [244, 246, 250] : [22, 30, 44];
      }),
      writeRgbSequence(bars15Raw, w, h, 15, (f, x, y) => {
        const x0 = 20 + 18 * f;
        return (x >= x0 && x < x0 + 8 && y >= 24 && y < 156) ? [244, 246, 250] : [22, 30, 44];
      }),
    ]);

    await Promise.all([
      encodeRgbMp4({
        rawPath: ntsc24Raw, outPath: ntsc24Path, width: w, height: h,
        fps: "24000/1001", gop: 24, bframes: 0,
        extraArgs: ["-video_track_timescale", "24000"],
      }),
      ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "30", "-i", bars15Raw,
        "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "2",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-output_ts_offset", "5.0", "-f", "mpegts", offsetTsPath,
      ]),
      (async () => {
        await encodeRgbMp4({ rawPath: bars15Raw, outPath: bars15Mp4, width: w, height: h, fps: 30, gop: 15, bframes: 2 });
        await ffmpeg([
          "-itsoffset", "0.5", "-i", bars15Mp4,
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.0",
          "-c:v", "copy", "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
          "-movflags", "+faststart", elstMp4Path,
        ]);
      })(),
      ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "30", "-i", bars15Raw,
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
        "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
        mkvAacPath,
      ]),
    ]);

    const elstMeta = await probePacketDurations(elstMp4Path);
    assert(Number(elstMeta.stream?.start_pts) > 0, `ingest.elst: expected positive start_pts, got ${JSON.stringify(elstMeta.stream)}`);

    const [ntsc24Asset, offsetTsAsset, elstAsset, mkvAacAsset] = await Promise.all([
      ctx.adopt(ntsc24Path, "video/mp4"),
      ctx.adopt(offsetTsPath, "video/mp2t"),
      ctx.adopt(elstMp4Path, "video/mp4"),
      ctx.adopt(mkvAacPath, "video/x-matroska"),
    ]);

    // 2a. Exact NTSC 24000/1001 proxy, forward, reverse, and 60000/1001 cadence
    const proxyRes = await resolveProxyReady(host, ntsc24Asset, { id: "ingest-ntsc24-90p", maxWidth: 160, maxHeight: 90 });
    assert(proxyRes.state === "proxy", `ingest.ntsc24-proxy: expected proxy ready, got ${JSON.stringify(proxyRes)}`);
    const proxyPkts = await probePacketDurations(proxyRes.media.resource.address);
    assert(
      proxyPkts.stream?.time_base === "1/24000" && proxyPkts.durations.length === 24 && proxyPkts.durations.every(d => d === 1001),
      `ingest.ntsc24-proxy: expected 1/24000 x24 (1001), got tb=${proxyPkts.stream?.time_base} len=${proxyPkts.durations.length}`,
    );

    const ntscDur = sec(24 * 1001, 24000);
    await ctx.runExportCase({
      name: "ingest-ntsc24-fwd",
      width: w, height: h, frameRate: { numerator: 24000, denominator: 1001 },
      expectedFrames: 24, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("n24f", ntsc24Asset, sec(0), ntscDur, { width: w, height: h })],
      }],
      check: async ({ exec, outPath }) => {
        assert(exec.capture === "webcodecs", `ingest.ntsc24-fwd: expected webcodecs, got ${exec.capture}`);
        const pkts = await probePacketDurations(outPath);
        assert(
          pkts.stream?.time_base === "1/24000" && pkts.durations.length === 24 && pkts.durations.every(d => d === 1001),
          `ingest.ntsc24-fwd: expected 1/24000 x24 (1001), got ${pkts.stream?.time_base}/${pkts.durations.length}`,
        );
        for (const f of [0, 1, 7, 15, 23]) {
          const rgb = await decodeFrameRgb24(outPath, f);
          const cx = brightCentroidX(rgb, w, 30, 150, 150);
          const exp = 16 + 10 * f + 3.5;
          assert(Math.abs(cx - exp) <= 2.2, `ingest.ntsc24-fwd f${f}: expected cx=${exp}, got ${cx.toFixed(2)}`);
        }
      },
    });

    await ctx.runExportCase({
      name: "ingest-ntsc24-rev",
      width: w, height: h, frameRate: { numerator: 24000, denominator: 1001 },
      expectedFrames: 24, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("n24r", ntsc24Asset, sec(0), ntscDur, {
          width: w, height: h,
          sourceTime: { pieces: [{ target: { start: sec(0), end: ntscDur }, sourceAtStart: ntscDur, rate: { numerator: -1, denominator: 1 } }] },
        })],
      }],
      check: async ({ outPath }) => {
        for (const f of [0, 5, 12, 23]) {
          const rgb = await decodeFrameRgb24(outPath, f);
          const cx = brightCentroidX(rgb, w, 30, 150, 150);
          const exp = 16 + 10 * (23 - f) + 3.5;
          assert(Math.abs(cx - exp) <= 2.2, `ingest.ntsc24-rev f${f}: expected cx=${exp}, got ${cx.toFixed(2)}`);
        }
      },
    });

    await ctx.runExportCase({
      name: "ingest-ntsc60",
      width: w, height: h, frameRate: { numerator: 60000, denominator: 1001 },
      expectedFrames: 60, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("n60", ntsc24Asset, sec(0), ntscDur, { width: w, height: h })],
      }],
      check: async ({ outPath }) => {
        const pkts = await probePacketDurations(outPath);
        assert(
          pkts.stream?.time_base === "1/60000" && pkts.durations.length === 60 && pkts.durations.every(d => d === 1001),
          `ingest.ntsc60: expected 1/60000 x60 (1001), got ${pkts.stream?.time_base}/${pkts.durations.length}`,
        );
      },
    });

    // 2b. Non-zero start_pts MPEG-TS remux + MP4 elst empty-edit alignment
    for (const [label, assetRef] of [["offset-ts", offsetTsAsset], ["elst-mp4", elstAsset]]) {
      await ctx.runExportCase({
        name: `ingest-${label}`,
        width: w, height: h, expectedFrames: 15, minYavg: 12,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem(label, assetRef, sec(0), sec(1, 2), { width: w, height: h })],
        }],
        check: async ({ exec, outPath }) => {
          assert(exec.capture === "webcodecs", `ingest.${label}: expected webcodecs (bypass Smart Render), got ${exec.capture}`);
          for (const f of [0, 7, 14]) {
            const rgb = await decodeFrameRgb24(outPath, f);
            const cx = brightCentroidX(rgb, w, 30, 150, 150);
            const exp = 20 + 18 * f + 3.5;
            assert(Math.abs(cx - exp) <= 2.5, `ingest.${label} f${f}: expected cx=${exp}, got ${cx.toFixed(2)}`);
          }
        },
      });
    }
    const tsRend = await host.assets.renditions.resolveVideo({ reference: { path: offsetTsAsset }, intent: "delivery" });
    assert(
      tsRend.origin === "remux" && tsRend.presentationStart?.ticks === "0",
      `ingest.ts-rendition: expected remux with presentationStart=0, got ${JSON.stringify(tsRend)}`,
    );

    // 2c. MKV 1ms-timebase AAC decoded-unit adoption + "0/1" avg_frame_rate probe safety
    const mkvResolved = await host.assets.resolveMedia({ path: mkvAacAsset });
    assert(
      mkvResolved.interpretation.picture?.kind === "signal" && mkvResolved.interpretation.audio !== undefined,
      `ingest.mkv-aac: expected picture+audio interpretation, got ${JSON.stringify(mkvResolved.interpretation)}`,
    );
    const parsedZeroRate = parseMediaContainerIndex({
      streams: [{
        index: 0, codec_type: "video", codec_name: "mjpeg", width: 320, height: 180,
        time_base: "1/25", start_pts: 0, duration_ts: 1, avg_frame_rate: "0/1",
        pix_fmt: "yuvj420p", disposition: { default: 1, attached_pic: 0 },
      }],
      pixel_formats: [{ name: "yuvj420p", components: [{ bit_depth: 8 }, { bit_depth: 8 }, { bit_depth: 8 }] }],
    }, { constantPicture: true });
    verifyMediaInspection(parsedZeroRate);
    assert(
      parsedZeroRate.streams[0]?.kind === "picture" && parsedZeroRate.streams[0]?.averageFrameRate === undefined,
      `ingest.zero-rate: expected picture stream with undefined averageFrameRate`,
    );

    // 2d. Exact rational hold keyframes (30fps 1/3s + end-edge -2/3s, 1h NTSC frame 300000, slice @ 108000, ceil boundary 31.4f, holdSide round-trip)
    await ctx.runExportCase({
      name: "ingest-rational-hold-boundary",
      width: w, height: h, expectedFrames: 30, smartRender: false, minYavg: 12,
      pictureTracks: [
        {
          id: "v-bg", kind: "picture", enabled: true,
          items: [{
            id: "hold-bg", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { kind: "rectangle", fill: { color: "#d82020", opacity: 1 } },
            picture: { frame: { width: w, height: h, fit: "fill" } },
          }],
        },
        {
          id: "v-left", kind: "picture", enabled: true,
          items: [{
            id: "hold-green", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { kind: "rectangle", fill: { color: "#20d840", opacity: 1 } },
            picture: {
              frame: { width: 160, height: h, fit: "fill" }, opacity: 0,
              animations: {
                opacity: { keyframes: [{ at: sec(0), value: 0, easing: "hold" }, { at: sec(1, 3), value: 1, easing: "hold" }] },
              },
            },
          }],
        },
        {
          id: "v-right", kind: "picture", enabled: true,
          items: [{
            id: "hold-blue", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { kind: "rectangle", fill: { color: "#2060e8", opacity: 1 } },
            picture: {
              frame: { width: 160, height: h, fit: "fill" }, transform: { x: 160, y: 0 }, opacity: 0,
              animations: {
                opacity: { keyframes: [{ at: sec(0), value: 0, easing: "hold" }, { at: sec(-2, 3), edge: "end", value: 1, easing: "hold" }] },
              },
            },
          }],
        },
      ],
      check: async ({ outPath }) => {
        const f9 = await decodeFrameRgb24(outPath, 9);
        const f10 = await decodeFrameRgb24(outPath, 10);
        const p9L = pixelAt(f9, w, 80, 90);
        const p9R = pixelAt(f9, w, 240, 90);
        const p10L = pixelAt(f10, w, 80, 90);
        const p10R = pixelAt(f10, w, 240, 90);
        assert(p9L[0] > 160 && p9L[1] < 80 && p9R[0] > 160 && p9R[2] < 80, `ingest.hold f9 should be red: L=${p9L} R=${p9R}`);
        assert(p10L[1] > 160 && p10L[0] < 80 && p10R[2] > 160 && p10R[0] < 80, `ingest.hold f10 should be green/blue: L=${p10L} R=${p10R}`);
      },
    });

    await ctx.runExportCase({
      name: "ingest-long-ntsc-hold",
      width: w, height: h, frameRate: { numerator: 30000, denominator: 1001 },
      range: { start: ntscTick(300000), end: ntscTick(300010) },
      expectedFrames: 10, smartRender: false, minYavg: 12,
      pictureTracks: [
        {
          id: "v-bg", kind: "picture", enabled: true,
          items: [{
            id: "ntsc-bg", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: ntscTick(300000), duration: ntscTick(10), enabled: true,
            sourceTime: linearMap(10 * 1001, 30000),
            parameters: { kind: "rectangle", fill: { color: "#d82020", opacity: 1 } },
            picture: { frame: { width: w, height: h, fit: "fill" } },
          }],
        },
        {
          id: "v-fg", kind: "picture", enabled: true,
          items: [{
            id: "ntsc-fg", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: ntscTick(300000), duration: ntscTick(10), enabled: true,
            sourceTime: linearMap(10 * 1001, 30000),
            parameters: { kind: "rectangle", fill: { color: "#20d840", opacity: 1 } },
            picture: {
              frame: { width: w, height: h, fit: "fill" }, opacity: 0,
              animations: {
                opacity: { keyframes: [{ at: sec(0), value: 0, easing: "hold" }, { at: ntscTick(5), value: 1, easing: "hold" }] },
              },
            },
          }],
        },
      ],
      check: async ({ outPath }) => {
        const f4 = pixelAt(await decodeFrameRgb24(outPath, 4), w, 160, 90);
        const f5 = pixelAt(await decodeFrameRgb24(outPath, 5), w, 160, 90);
        assert(f4[0] > 160 && f4[1] < 80, `ingest.long-ntsc f4 should be red, got ${f4}`);
        assert(f5[1] > 160 && f5[0] < 80, `ingest.long-ntsc f5 should be green, got ${f5}`);
      },
    });

    // Exact rational 1h NTSC track slicing + fractional ceil clip boundary + holdSide SVML round-trip
    const sliced1h = sliceNleAnimatedTrack(
      {
        keyframes: [
          { at: ntscTick(0), value: 0, easing: "hold" },
          { at: ntscTick(108000), value: 100, easing: "hold" },
          { at: ntscTick(108020), value: 200, easing: "linear" },
        ],
      },
      ntscTick(108020),
      { start: ntscTick(107995), end: ntscTick(108005) },
    );
    const vBefore = evaluateNleAnimatedTrack(sliced1h, rational(4n * 1001n, 30000n), ntscTick(10));
    const vAt = evaluateNleAnimatedTrack(sliced1h, rational(5n * 1001n, 30000n), ntscTick(10));
    assert(vBefore === 0 && vAt === 100, `ingest.ntsc-1h-slice: expected 0->100, got ${vBefore}->${vAt}`);

    const ceilProj = ctx.buildNleProject({
      id: "ingest-ceil-boundary", name: "ingest-ceil-boundary", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          {
            id: "a", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(157, 150), enabled: true,
            sourceTime: { pieces: [{ target: { start: sec(0), end: sec(157, 150) }, sourceAtStart: sec(0), rate: { numerator: 0, denominator: 1 }, holdSide: "before" }] },
            parameters: { kind: "rectangle", fill: { color: "#e02020", opacity: 1 } },
            picture: { frame: { width: w, height: h, fit: "fill" } },
          },
          {
            id: "b", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(157, 150), duration: sec(1), enabled: true,
            sourceTime: linearMap(1, 1),
            parameters: { kind: "rectangle", fill: { color: "#2050e0", opacity: 1 } },
            picture: { frame: { width: w, height: h, fit: "fill" } },
          },
        ],
      }],
    });
    const roundTripped = readNleProject(serializeNleProject(ceilProj));
    assert(
      roundTripped.compositions[0].picture.tracks[0].items[0].sourceTime.pieces[0].holdSide === "before",
      `ingest.holdSide: SVML round-trip lost holdSide="before"`,
    );
    const ceilPrep = await ctx.prepareProject(ceilProj, { pictureOnly: true });
    const ceilSegs = ceilPrep.planSegments({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" }, quality: "standard" });
    const segStarts = ceilSegs.segments.map(s => s.startFrame);
    assert(segStarts.includes(32) && !segStarts.includes(31), `ingest.ceil: expected split at 32 (not 31), got ${segStarts}`);
    const ceilPic = await ceilPrep.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" }, quality: "standard" });
    assert(
      Object.values(ceilPic.document.spans).flat().some(s => s.startFrame === 32 && s.endFrameExclusive === 62),
      `ingest.ceil: expected span [32, 62), got ${JSON.stringify(ceilPic.document.spans)}`,
    );

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS ingest.rational-clocks-and-alignment | ntsc(24+rev+60+proxy) + pts/elst + mkvAac + hold(30+1hNtsc+ceil) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("ingest.rational-clocks-and-alignment", wallMs, { frames: 178 });
  }

  // ---------------------------------------------------------------------------
  // 3. hdr-log-10bit-ingest: 10-bit PQ HEVC, VP9 Profile 2, ProRes Apple Log,
  //    16-bit PNG ramp, and 10-bit HDR proxy preservation
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("ingest", "hdr-log-10bit-ingest")) {
    const t0 = performance.now();
    const tmpDir = join(mediaDir, "ingest-hdr10");
    await mkdir(tmpDir, { recursive: true });
    const hevcPqPath = join(tmpDir, "pq-hevc10.mp4");
    const vp9PqPath = join(tmpDir, "pq-vp9-10.mp4");
    const proresLogPath = join(tmpDir, "prores-applelog.mov");
    const png16Path = join(tmpDir, "ramp16.png");
    const hdrProxySrcPath = join(tmpDir, "hdr-pq-640x360.mp4");

    await Promise.all([
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=white:s=320x128:r=24:d=0.5",
        "-vf", "format=yuv420p10le,geq=lum='if(lt(X,160),740,830)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
        "-c:v", "libx265", "-profile:v", "main10", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1",
        "-g", "12", "-bf", "0", "-crf", "6",
        "-x265-params", "log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited",
        "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-color_range", "tv",
        "-movflags", "+faststart", hevcPqPath,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=white:s=320x128:r=24:d=0.5",
        "-vf", "format=yuv420p10le,geq=lum='if(lt(X,160),740,830)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
        "-c:v", "libvpx-vp9", "-profile:v", "2", "-pix_fmt", "yuv420p10le",
        "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1", "-lag-in-frames", "0", "-auto-alt-ref", "0",
        "-crf", "6", "-b:v", "0", "-g", "12",
        "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-color_range", "tv",
        "-movflags", "+faststart", vp9PqPath,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=white:s=320x128:r=24:d=0.5",
        "-vf", "format=yuv422p10le,geq=lum='if(lt(X,160),660,820)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=bt709:colorspace=bt709:range=tv",
        "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-vendor", "apl0",
        "-colorspace", "bt709", "-color_primaries", "bt2020", "-color_trc", "bt709", "-color_range", "tv",
        proresLogPath,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=black:s=512x64:d=1",
        "-vf", "format=rgb48be,geq=r='8192+floor((X/511)*16384)':g='8192+floor((X/511)*16384)':b='8192+floor((X/511)*16384)'",
        "-frames:v", "1", "-pix_fmt", "rgb48be", png16Path,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=white:s=640x360:r=24:d=0.5",
        "-vf", "format=yuv420p10le,geq=lum='if(lt(X,320),740,830)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
        "-c:v", "libvpx-vp9", "-profile:v", "2", "-pix_fmt", "yuv420p10le",
        "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1", "-lag-in-frames", "0", "-auto-alt-ref", "0",
        "-crf", "6", "-b:v", "0", "-g", "12",
        "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-color_range", "tv",
        "-movflags", "+faststart", hdrProxySrcPath,
      ]),
    ]);

    const [hevcAsset, vp9Asset, proresAsset, png16Asset, hdrProxySrcAsset] = await Promise.all([
      ctx.adopt(hevcPqPath, "video/mp4"),
      ctx.adopt(vp9PqPath, "video/mp4"),
      ctx.adopt(proresLogPath, "video/quicktime"),
      ctx.adopt(png16Path, "image/png"),
      ctx.adopt(hdrProxySrcPath, "video/mp4"),
    ]);

    // Reinterpret ProRes 422 HQ as Apple Log
    const assetCat = await host.assets.observe();
    await host.assets.editAsset({
      kind: "asset.reinterpret",
      asset: { path: proresAsset },
      expectedGeneration: assetCat.generation,
      patch: { colorPrimaries: "bt2020", colorTransfer: "apple-log", colorMatrix: "bt709", colorRange: "limited" },
    }, { assertUnused: async () => {} });

    const runHdrPull = async (label, assetRef, exposure, width = 320, height = 128) => {
      const r = await ctx.runExportCase({
        name: `ingest-${label}`,
        width, height, fps: 24, expectedFrames: 12,
        colorSpace: "linear-srgb", displayTransform: "standard",
        smartRender: false, expectMoving: false, minYavg: 12,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem(label, assetRef, sec(0), sec(1, 2), {
            width, height,
            processes: [{ id: `${label}-g`, operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure } } }],
          })],
        }],
        check: ({ exec }) => {
          assert(exec.capture === "webcodecs", `ingest.${label}: expected webcodecs, got ${exec.capture}`);
          assert((exec.timings?.decoderResets ?? 0) === 0, `ingest.${label}: unexpected resets=${exec.timings?.decoderResets}`);
        },
      });
      const rgb = await decodeFrameRgb24(r.outPath, 2);
      const l = regionMeanRgb(rgb, width, 40, Math.floor(height * 0.3), 120, Math.floor(height * 0.7));
      const ri = regionMeanRgb(rgb, width, 200, Math.floor(height * 0.3), 280, Math.floor(height * 0.7));
      return { l, r: ri, exec: r.exec };
    };

    const pqHevc = await runHdrPull("pq-hevc10", hevcAsset, -4);
    assert(pqHevc.l[0] > 140 && pqHevc.l[0] < 205 && pqHevc.r[0] > 225 && pqHevc.r[0] - pqHevc.l[0] > 55,
      `ingest.pq-hevc10: expected L∈(140,205) R>225 diff>55, got L=${pqHevc.l[0].toFixed(1)} R=${pqHevc.r[0].toFixed(1)}`);

    // AgX tone-mapped still on PQ HEVC
    await ctx.writeTimeline("timeline-ingest-pq-agx.svml", {
      id: "ingest-pq-agx", name: "ingest-pq-agx", width: 320, height: 128,
      colorSpace: "linear-srgb", displayTransform: "agx",
      pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("pq-agx", hevcAsset, sec(0), sec(1, 2), { width: 320, height: 128 })] }],
    });
    const pqAgx = await ctx.renderStill({ document: "timeline-ingest-pq-agx.svml", destination: "exports/ingest-pq-agx.png", width: 320, height: 128, fps: 24, frames: [2] });
    const agxL = regionMeanRgb(pqAgx.pixels, 320, 40, 40, 120, 90);
    const agxR = regionMeanRgb(pqAgx.pixels, 320, 200, 40, 280, 90);
    assert(agxL[0] > 200 && agxR[0] > agxL[0] + 6, `ingest.pq-agx: expected L>200 R>L+6, got L=${agxL[0].toFixed(1)} R=${agxR[0].toFixed(1)}`);

    const pqVp9 = await runHdrPull("pq-vp9-10", vp9Asset, -4);
    assert(pqVp9.l[0] > 140 && pqVp9.l[0] < 205 && pqVp9.r[0] > 225 && pqVp9.r[0] - pqVp9.l[0] > 55,
      `ingest.pq-vp9-10: expected L∈(140,205) R>225 diff>55, got L=${pqVp9.l[0].toFixed(1)} R=${pqVp9.r[0].toFixed(1)}`);

    const proresLog = await runHdrPull("prores-applelog", proresAsset, -2);
    assert(proresLog.l[0] > 105 && proresLog.l[0] < 160 && proresLog.r[0] > 225 && proresLog.r[0] - proresLog.l[0] > 85,
      `ingest.prores-applelog: expected L∈(105,160) R>225 diff>85, got L=${proresLog.l[0].toFixed(1)} R=${proresLog.r[0].toFixed(1)}`);

    // 16-bit PNG subtle ramp -> ProRes 422 HQ preserves > 8-bit 64-step ceiling
    await ctx.writeTimeline("timeline-ingest-png16.svml", {
      id: "ingest-png16", name: "ingest-png16", width: 512, height: 64, colorSpace: "linear-srgb",
      pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("png16", png16Asset, sec(0), sec(1, 24), { width: 512, height: 64 })] }],
    });
    const png16Res = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-ingest-png16.svml",
      destination: "exports/ingest-png16.mov",
      profile: { picture: { width: 512, height: 64, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", format: "mov-prores422hq" } },
    }), "ingest.png16");
    const png16Ramp = analyze10BitRamp(await decodeFrameRgba16(png16Res.resource.address, 0), 512, 32, 16, 496, 0);
    assert(png16Ramp.unique >= 135, `ingest.png16: expected >=135 unique 10-bit values, got ${png16Ramp.unique}`);

    // 10-bit HDR proxy preservation (640x360 VP9 PQ -> 320x180 10-bit PQ/BT.2020 proxy matching source within ±8)
    const hdrProxyRes = await resolveProxyReady(host, hdrProxySrcAsset, { id: "ingest-hdr-p320", maxWidth: 320, maxHeight: 180 });
    assert(hdrProxyRes.state === "proxy", `ingest.hdr-proxy: expected proxy ready, got ${JSON.stringify(hdrProxyRes)}`);
    const proxyPic = hdrProxyRes.media.interpretation.picture;
    assert(
      proxyPic?.kind === "signal"
      && proxyPic.interpretation.codedWidth === 320 && proxyPic.interpretation.codedHeight === 180
      && proxyPic.interpretation.picture.bitDepth === 10
      && proxyPic.interpretation.picture.colorTransfer === "smpte2084"
      && proxyPic.interpretation.picture.colorPrimaries === "bt2020",
      `ingest.hdr-proxy: expected 320x180 10-bit smpte2084/bt2020 proxy, got ${JSON.stringify(proxyPic?.interpretation)}`,
    );
    const hdrProxyAdopted = await ctx.adopt(hdrProxyRes.media.resource.address, "video/mp4");
    const srcPull = await runHdrPull("hdr-proxy-src", hdrProxySrcAsset, -4, 320, 180);
    const prxPull = await runHdrPull("hdr-proxy-out", hdrProxyAdopted, -4, 320, 180);
    assert(
      prxPull.r[0] > prxPull.l[0] + 55
      && Math.abs(prxPull.l[0] - srcPull.l[0]) <= 8
      && Math.abs(prxPull.r[0] - srcPull.r[0]) <= 8,
      `ingest.hdr-proxy parity: src=(${srcPull.l[0].toFixed(1)},${srcPull.r[0].toFixed(1)}) prx=(${prxPull.l[0].toFixed(1)},${prxPull.r[0].toFixed(1)})`,
    );

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS ingest.hdr-log-10bit-ingest | pqHevc + pqVp9 + proresLog + png16(u10=${png16Ramp.unique}) + hdrProxy10bit | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("ingest.hdr-log-10bit-ingest", wallMs, { frames: 61 });
  }

  // ---------------------------------------------------------------------------
  // 4. long-gop-proxy-trigger (R4.7): Same-resolution long-GOP (g=180) MP4/MKV
  //    triggers short-GOP (<=15) scrub proxy while short-GOP (g=60) does not
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("ingest", "long-gop-proxy-trigger")) {
    const t0 = performance.now();
    const tmpDir = join(mediaDir, "ingest-long-gop");
    await mkdir(tmpDir, { recursive: true });
    const longMp4 = join(tmpDir, "long-gop-180.mp4");
    const shortMp4 = join(tmpDir, "short-gop-60.mp4");
    const longMkv = join(tmpDir, "long-gop-180.mkv");

    await Promise.all([
      ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=6.2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2",
        "-g", "180", "-keyint_min", "180", "-sc_threshold", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-movflags", "+faststart", longMp4,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4.1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2",
        "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-movflags", "+faststart", shortMp4,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=6.2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2",
        "-g", "180", "-keyint_min", "180", "-sc_threshold", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        longMkv,
      ]),
    ]);

    const [longMp4Ref, shortMp4Ref, longMkvRef] = await Promise.all([
      ctx.adopt(longMp4, "video/mp4"),
      ctx.adopt(shortMp4, "video/mp4"),
      ctx.adopt(longMkv, "video/x-matroska"),
    ]);

    const [longMp4Res, shortMp4Res, longMkvRes] = await Promise.all([
      host.assets.resolveMedia({ path: longMp4Ref }),
      host.assets.resolveMedia({ path: shortMp4Ref }),
      host.assets.resolveMedia({ path: longMkvRef }),
    ]);

    const longMp4Gop = longMp4Res.interpretation.picture?.kind === "signal" ? longMp4Res.interpretation.picture.maxGopFrames : undefined;
    const shortMp4Gop = shortMp4Res.interpretation.picture?.kind === "signal" ? shortMp4Res.interpretation.picture.maxGopFrames : undefined;
    const longMkvGop = longMkvRes.interpretation.picture?.kind === "signal" ? longMkvRes.interpretation.picture.maxGopFrames : undefined;

    assert(longMp4Gop === 180, `ingest.long-gop: expected MP4 maxGopFrames=180 (moov stss), got ${longMp4Gop}`);
    assert(shortMp4Gop === 60, `ingest.long-gop: expected short MP4 maxGopFrames=60, got ${shortMp4Gop}`);
    assert(longMkvGop === 180, `ingest.long-gop: expected MKV maxGopFrames=180 (streaming ffprobe), got ${longMkvGop}`);

    const profile = { id: "preview-gop60", maxWidth: 640, maxHeight: 360, maxGopFrames: 60 };
    assert(
      mediaProxyNeeded(longMp4Res.interpretation, profile) === true,
      `ingest.long-gop: expected same-res 320x180 g=180 to trigger proxy under maxGopFrames=60`,
    );
    assert(
      mediaProxyNeeded(shortMp4Res.interpretation, profile) === false,
      `ingest.long-gop: expected same-res 320x180 g=60 NOT to trigger proxy under maxGopFrames=60`,
    );

    const gopProxy = await resolveProxyReady(host, longMp4Ref, profile);
    assert(gopProxy.state === "proxy", `ingest.long-gop: expected generated scrub proxy, got ${JSON.stringify(gopProxy)}`);
    const proxyGop = gopProxy.media.interpretation.picture?.kind === "signal"
      ? gopProxy.media.interpretation.picture.maxGopFrames
      : undefined;
    assert(
      proxyGop !== undefined && proxyGop <= 16,
      `ingest.long-gop: expected scrub proxy maxGopFrames<=16, got ${proxyGop}`,
    );
    const proxyProbe = await probeMedia(gopProxy.media.resource.address);
    assert(proxyProbe.video?.width === 320 && proxyProbe.video?.height === 180,
      `ingest.long-gop: proxy should keep native 320x180 extent, got ${proxyProbe.video?.width}x${proxyProbe.video?.height}`);

    // P0-7 regression guard: two proxy profiles sharing the same `id` but differing in
    // `maxGopFrames` must NOT collide on disk or invalidate each other.
    const sameIdWithGop = { id: "preview-320x180", maxWidth: 320, maxHeight: 180, maxGopFrames: 60 };
    const sameIdNoGop = { id: "preview-320x180", maxWidth: 320, maxHeight: 180 };
    const pWithGop = await resolveProxyReady(host, longMp4Ref, sameIdWithGop);
    assert(pWithGop.state === "proxy", `ingest.long-gop-collision: expected proxy ready for sameIdWithGop`);
    const obsNoGop = host.assets.proxies.observe({ path: longMp4Ref }, sameIdNoGop);
    assert(obsNoGop.state !== "ready", `ingest.long-gop-collision: profile without maxGopFrames should not falsely match .g60 directory`);
    const obsWithGopAfter = host.assets.proxies.observe({ path: longMp4Ref }, sameIdWithGop);
    assert(
      obsWithGopAfter.state === "ready" && obsWithGopAfter.media.resource.address === pWithGop.media.resource.address,
      `ingest.long-gop-collision: sameIdWithGop proxy was invalidated`,
    );

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS ingest.long-gop-proxy-trigger | mp4=${longMp4Gop}f mkv=${longMkvGop}f short=${shortMp4Gop}f -> proxy=${proxyGop}f + gopDirIsol=ok | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("ingest.long-gop-proxy-trigger", wallMs, { frames: 186 });
  }
}
