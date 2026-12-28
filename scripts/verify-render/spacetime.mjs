/**
 * Dimension 4 — `spacetime`:
 * Bidirectional optical flow (slow-mo, hard-cut guard, opposing large displacement, flash vs dark cut,
 * linear HDR, optical-morph, motion AOV), pixel motion blur (directional, anti-bleed, portrait, HDR,
 * outset, canvas-leaf, NF-2 hot transfer invalidation), rotary Shutter (4x, 1x no-ghost, 120fps,
 * 24->30fps, -4x reverse, fidelity diagnostics, and R4.7 general subtree constant-folding),
 * echo / multi-tap temporal shaders / slotless SampleInstant / persistent rgba16f feedback /
 * and stateful sequential canvas-leaf preroll & live pictureInputs.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assert,
  assertWarmWorkerReused,
  brightCentroidX,
  decodeFrameRgb24,
  fullFrame,
  linearMap,
  litColsOnRow,
  luma709,
  meanAbsRgbDiff,
  mediaItem,
  pixelAt,
  rectMad,
  regionMeanLuma,
  regionMeanRgb,
  sec,
} from "./harness.mjs";

export const DIMENSION = {
  id: "spacetime",
  title: "Optical Flow, Pixel Motion Blur, Rotary Shutter, Echo & Sequential State",
  checks: [
    "optical-flow-and-morph",
    "pixel-motion-blur",
    "rotary-shutter-and-constant-folding",
    "echo-taps-feedback-and-slotless",
  ],
};

function spanOnRow(buf, w, y, pred) {
  let minX = w;
  let maxX = -1;
  for (let x = 0; x < w; x += 1) {
    const [r, g, b] = pixelAt(buf, w, x, y);
    if (pred(r, g, b, x)) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }
  return maxX >= minX ? maxX - minX + 1 : 0;
}

function spanOnCol(buf, w, h, x, pred) {
  let minY = h;
  let maxY = -1;
  for (let y = 0; y < h; y += 1) {
    const [r, g, b] = pixelAt(buf, w, x, y);
    if (pred(r, g, b, y)) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return maxY >= minY ? maxY - minY + 1 : 0;
}

function cropSheetCell(buf, geom, index) {
  const col = index % geom.columns;
  const row = Math.floor(index / geom.columns);
  const x0 = geom.outerPad + col * (geom.tileWidth + geom.gap) + geom.border;
  const y0 = geom.outerPad + row * (geom.tileHeight + geom.gap) + geom.border;
  const out = Buffer.alloc(geom.cellWidth * geom.cellHeight * 3);
  for (let y = 0; y < geom.cellHeight; y += 1) {
    const srcOff = ((y0 + y) * geom.sheetWidth + x0) * 3;
    buf.copy(out, y * geom.cellWidth * 3, srcOff, srcOff + geom.cellWidth * 3);
  }
  return out;
}

export async function runSpacetimeDimension(ctx) {
  const { pkgs, host, delivery, renderRuntime, workDir, assets } = ctx;
  const {
    assertPictureAnimatedParams,
    assertPictureTemporalOffset,
    assertPictureTemporalProgram,
    assertPictureTemporalSpan,
    computeContactSheetGeometry,
    DEFAULT_MOTION_AOV_DIRECTION,
    diffPictureProgramState,
    NleCompilationCache,
    openNleStudioProductSession,
    prepareNleCompilation,
  } = pkgs;

  const w = 320;
  const h = 180;

  // ---------------------------------------------------------------------------
  // 1. optical-flow-and-morph: 0.25x slow-mo + cut guard + linear HDR + 15% opposing +
  //    flash vs dark-cut + optical-morph + single-input motion AOV (centered/forward/default)
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("spacetime", "optical-flow-and-morph")) {
    const t0 = performance.now();
    await ctx.ensureMedia("flow");

    // 1a. 0.25x slow-motion optical-flow reconstruction (sRGB + linear-srgb) + hard cut guard
    const slowRes = await ctx.runExportCase({
      name: "st-flow-025x", width: w, height: h, expectedFrames: 30, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("flow-slow", assets.r2MovingBox, 0, 1, {
          width: w, height: h, rateNum: 1, rateDen: 4,
          reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.flow-025x", exec);
        const fs = await Promise.all([4, 5, 6, 7, 8].map(f => decodeFrameRgb24(outPath, f)));
        for (let i = 0; i < 4; i += 1) {
          assert(meanAbsRgbDiff(fs[i], fs[i + 1]) > 0.6, `spacetime.flow-025x: repeated frame between ${i + 4} and ${i + 5}`);
        }
        const cs = fs.map(buf => brightCentroidX(buf, w, 56, 124, 110));
        assert(cs[0] < cs[1] && cs[1] < cs[2] && cs[2] < cs[3] && cs[3] < cs[4],
          `spacetime.flow-025x: non-monotonic centroids ${cs.map(c => c.toFixed(1))}`);
        assert(Math.abs(cs[2] - (cs[0] + cs[4]) / 2) <= 3.0, `spacetime.flow-025x: midpoint centroid off ${cs[2].toFixed(1)}`);
        const midX = Math.round(cs[2]);
        const core = regionMeanLuma(fs[2], w, midX - 8, 82, midX + 8, 98);
        const fringeX0 = Math.max(0, Math.round(cs[0]) - 23);
        const fringe = regionMeanLuma(fs[2], w, fringeX0, 78, fringeX0 + 5, 102);
        assert(core >= 180 && fringe <= 75, `spacetime.flow-025x: core=${core.toFixed(1)} fringe=${fringe.toFixed(1)}`);
      },
    });

    await ctx.runExportCase({
      name: "st-flow-cut-guard", width: w, height: h, expectedFrames: 10, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("flow-cut", assets.r2MovingBox, sec(0), sec(1, 3), {
          width: w, height: h, sourceTime: linearMap(1, 3, 19, 30, 1, 4),
          reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.flow-cut", exec);
        const [f0, f2, f4] = await Promise.all([0, 2, 4].map(f => decodeFrameRgb24(outPath, f)));
        const snap = Math.min(meanAbsRgbDiff(f2, f0), meanAbsRgbDiff(f2, f4));
        assert(snap < 14, `spacetime.flow-cut: failed to snap across hard cut (minDiff=${snap.toFixed(2)})`);
      },
    });

    // Linear HDR flow parity
    await ctx.runExportCase({
      name: "st-flow-linear-hdr", width: w, height: h, expectedFrames: 16, colorSpace: "linear-srgb", smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("flow-lin", assets.r2MovingBox, sec(0), sec(8, 15), {
          width: w, height: h, rateNum: 1, rateDen: 4,
          reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.flow-linear", exec);
        const [f4, f6, f8] = await Promise.all([4, 6, 8].map(f => decodeFrameRgb24(outPath, f)));
        assert(rectMad(f4, f6, w, 4, 4, 60, 44) < 4.5, `spacetime.flow-linear: static bg drift`);
        const [c4, c6, c8] = [f4, f6, f8].map(b => brightCentroidX(b, w, 56, 124, 110));
        assert(Math.abs(c6 - (c4 + c8) / 2) <= 3.0, `spacetime.flow-linear: midpoint centroid off`);
        assert(regionMeanLuma(f6, w, Math.round(c6) - 8, 82, Math.round(c6) + 8, 98) >= 180, `spacetime.flow-linear: soft core`);
      },
    });

    // 1b. 15% opposing fast objects + global flash resilience vs dark low-luma cut guard
    await ctx.runExportCase({
      name: "st-flow-opposing", width: w, height: h, expectedFrames: 10, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("flow-opp", assets.r2Opposing, sec(0), sec(1, 3), {
          width: w, height: h, sourceTime: linearMap(1, 3, 1, 30, 1, 2),
          reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.flow-opposing", exec);
        const f1 = await decodeFrameRgb24(outPath, 1);
        const redCx = brightCentroidX(f1, w, 54, 86, 0, (r, _g, b) => Math.max(0, r - b - 70));
        const blueCx = brightCentroidX(f1, w, 92, 124, 0, (r, _g, b) => Math.max(0, b - r - 70));
        assert(Math.abs(redCx - 114) <= 6.5 && Math.abs(blueCx - 206) <= 6.5,
          `spacetime.flow-opposing: red=${redCx.toFixed(1)} (exp 114), blue=${blueCx.toFixed(1)} (exp 206)`);
      },
    });

    await ctx.runExportCase({
      name: "st-flow-flash", width: w, height: h, expectedFrames: 10, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("flow-fl", assets.r2FlashDarkCut, sec(0), sec(1, 3), {
          width: w, height: h, sourceTime: linearMap(1, 3, 2, 30, 1, 2),
          reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.flow-flash", exec);
        const [f0, f1, f2] = await Promise.all([0, 1, 2].map(f => decodeFrameRgb24(outPath, f)));
        const [c0, c1, c2] = [f0, f1, f2].map(b => brightCentroidX(b, w, 62, 118, 125));
        assert(Math.abs(c1 - (c0 + c2) / 2) <= 4.5, `spacetime.flow-flash: centroid c1=${c1.toFixed(1)} mid=${((c0 + c2) / 2).toFixed(1)}`);
        const midX = Math.round((c0 + c2) / 2);
        const bg1 = regionMeanLuma(f1, w, 6, 6, 42, 36);
        const core = regionMeanLuma(f1, w, midX - 6, 84, midX + 6, 96);
        assert(core >= 180 && core >= bg1 + 85, `spacetime.flow-flash: core=${core.toFixed(1)} bg=${bg1.toFixed(1)}`);
      },
    });

    await ctx.runExportCase({
      name: "st-flow-dark-cut", width: w, height: h, expectedFrames: 10, smartRender: false, minYavg: 8,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("flow-dc", assets.r2FlashDarkCut, sec(0), sec(1, 3), {
          width: w, height: h, sourceTime: linearMap(1, 3, 11, 30, 1, 4),
          reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.flow-dark-cut", exec);
        const [f0, f2, f4] = await Promise.all([0, 2, 4].map(f => decodeFrameRgb24(outPath, f)));
        const d02 = meanAbsRgbDiff(f2, f0);
        const d24 = meanAbsRgbDiff(f2, f4);
        const d04 = meanAbsRgbDiff(f0, f4);
        assert(Math.min(d02, d24) < d04 * 0.25 && Math.min(d02, d24) < 4.0,
          `spacetime.flow-dark-cut: did not snap cleanly (d02=${d02.toFixed(2)}, d24=${d24.toFixed(2)}, d04=${d04.toFixed(2)})`);
      },
    });

    // 1c. optical-morph + single-input motion AOV (centered, forward, and omitted default "forward")
    assert(DEFAULT_MOTION_AOV_DIRECTION === "forward", `spacetime.motion-aov: expected DEFAULT_MOTION_AOV_DIRECTION==="forward"`);
    await ctx.writeLocalComponent("st-flow-probes", {
      "index.ts": [
        'import { defineComponent, definePackage, defineProcess, p } from "@hypit/sdk";',
        "const morphBox = defineComponent({",
        '  id: "morph-box", title: "Morph Box", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  props: { cx: p.number({ default: 104, min: 0, max: 320 }), mode: p.number({ default: 0, min: 0, max: 2 }) },",
        "  render: ({ props }) => ({",
        "    region: { x: 0, y: 0, width: 320, height: 180 },",
        '    visual: { kind: "shader", shader: { uniforms: { u_cx: props.cx, u_mode: props.mode }, passes: [{ id: "box", inputs: {}, fragment: `',
        "struct Params { u_cx: f32, u_mode: f32 };",
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  let px = in.uv * vec2<f32>(320.0, 180.0);",
        "  if (u.u_mode > 1.5) { let s = step(0.5, fract(px.y / 14.0)); return vec4<f32>(mix(vec3<f32>(0.08,0.25,0.88), vec3<f32>(0.18,0.45,0.96), s), 1.0); }",
        "  if (u.u_mode > 0.5) { let s = step(0.5, fract(px.x / 14.0)); return vec4<f32>(mix(vec3<f32>(0.88,0.14,0.10), vec3<f32>(0.96,0.34,0.22), s), 1.0); }",
        "  let d = abs(px - vec2<f32>(u.u_cx, 90.0));",
        "  if (d.x < 12.0 && d.y < 12.0) { return vec4<f32>(0.98, 0.84, 0.25, 1.0); }",
        "  if (d.x < 24.0 && d.y < 24.0) { return vec4<f32>(0.94, 0.96, 0.98, 1.0); }",
        "  return vec4<f32>(0.09, 0.13, 0.20, 1.0);",
        "}` }] } },",
        "  }),",
        "});",
        "const motionProbe = defineProcess({",
        '  id: "motion-probe", title: "Motion Probe", scopes: ["item"], processTiming: false, duration: 1, props: {},',
        "  render: () => ({",
        "    shader: {",
        '      aovInputs: { vel: { kind: "motion", input: "signal", direction: "centered", cut: "cut" }, fwd: { kind: "motion", input: "signal" } },',
        '      passes: [{ id: "mp", inputs: { u_signal: "signal", u_vel: "vel", u_fwd: "fwd", u_cut: "cut" }, fragment: `',
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  let v = textureSampleLevel(u_vel, samp, in.uv, 0.0);",
        "  let f = textureSampleLevel(u_fwd, samp, in.uv, 0.0);",
        "  let cut = textureSampleLevel(u_cut, samp, in.uv, 0.0);",
        "  return vec4<f32>(clamp(0.5 + v.x * 8.0, 0.0, 1.0), clamp(0.5 + f.x * 8.0, 0.0, 1.0), clamp(v.w * (1.0 - cut.x * 0.5), 0.0, 1.0), 1.0);",
        "}` }],",
        "    },",
        "  }),",
        "});",
        'export default definePackage({ package: "local/st-flow-probes", entries: [morphBox, motionProbe] });',
      ].join("\n"),
    });

    const docsF = ["timeline-st-morph.svml", "timeline-st-dis.svml", "timeline-st-cut-m.svml", "timeline-st-cut-d.svml", "timeline-st-motion-aov.svml"];
    try {
      const writeMorphDoc = async (doc, sym, pA, pB) => ctx.writeTimeline(doc, {
        id: doc, name: doc, width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [
            { id: "clip-a", kind: "present", source: "component", component: { package: "local/st-flow-probes", symbol: "morph-box" }, start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: pA, picture: { frame: { width: w, height: h, fit: "fill" } } },
            { id: "clip-b", kind: "present", source: "component", component: { package: "local/st-flow-probes", symbol: "morph-box" }, start: sec(1, 2), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: pB, picture: { frame: { width: w, height: h, fit: "fill" } } },
          ],
        }],
        transitions: [{ id: "tr", outgoing: "clip-a", incoming: "clip-b", duration: sec(2, 5), operator: { package: "@hypit.core/motion-fine", symbol: sym }, parameters: { easing: "linear" } }],
      });
      await Promise.all([
        writeMorphDoc("timeline-st-morph.svml", "optical-morph", { cx: 104, mode: 0 }, { cx: 160, mode: 0 }),
        writeMorphDoc("timeline-st-dis.svml", "dissolve", { cx: 104, mode: 0 }, { cx: 160, mode: 0 }),
        writeMorphDoc("timeline-st-cut-m.svml", "optical-morph", { cx: 104, mode: 1 }, { cx: 160, mode: 2 }),
        writeMorphDoc("timeline-st-cut-d.svml", "dissolve", { cx: 104, mode: 1 }, { cx: 160, mode: 2 }),
      ]);
      const [mMid, dMid, cM, cD] = await Promise.all([
        ctx.renderStill({ document: "timeline-st-morph.svml", destination: "exports/st-morph.png", frames: [15] }),
        ctx.renderStill({ document: "timeline-st-dis.svml", destination: "exports/st-dis.png", frames: [15] }),
        ctx.renderStill({ document: "timeline-st-cut-m.svml", destination: "exports/st-cut-m.png", frames: [15] }),
        ctx.renderStill({ document: "timeline-st-cut-d.svml", destination: "exports/st-cut-d.png", frames: [15] }),
      ]);
      const lumaAtPt = (buf, x, y) => { const [r, g, b] = pixelAt(buf, w, x, y); return luma709(r, g, b); };
      assert(lumaAtPt(mMid.pixels, 132, 90) > 180 && lumaAtPt(dMid.pixels, 132, 90) < 45,
        `spacetime.optical-morph: midpoint warp failed (morph=${lumaAtPt(mMid.pixels, 132, 90).toFixed(0)} dis=${lumaAtPt(dMid.pixels, 132, 90).toFixed(0)})`);
      assert(meanAbsRgbDiff(cM.pixels, cD.pixels) < 2.0,
        `spacetime.optical-morph: hard-cut u_cut fallback MAD=${meanAbsRgbDiff(cM.pixels, cD.pixels).toFixed(2)}`);

      // Single-input motion AOV (centered + omitted default "forward"): MP4 vs PNG vs 3-tile contact sheet
      await ctx.writeTimeline("timeline-st-motion-aov.svml", {
        id: "st-motion-aov", name: "st-motion-aov", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("maov", assets.r2MovingBox, sec(0), sec(2, 3), {
            width: w, height: h,
            processes: [{ id: "pmp", operator: { package: "local/st-flow-probes", symbol: "motion-probe" }, enabled: true, parameters: {} }],
          })],
        }],
      });
      const motMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-motion-aov.svml", destination: "exports/st-motion-aov.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.motion-aov-mp4");
      assert(motMp4.execution.capture === "webcodecs" && (motMp4.execution.timings?.decoderResets ?? 0) === 0,
        `spacetime.motion-aov: expected webcodecs rst=0`);
      const motSeq6 = await decodeFrameRgb24(motMp4.resource.address, 6);
      const motStill6 = (await ctx.renderStill({ document: "timeline-st-motion-aov.svml", destination: "exports/st-motion-aov-f6.png", frames: [6] })).pixels;
      const sheetCfg = { columns: 3, rows: 1, labels: false, cellWidth: w, cellHeight: h };
      const motSheet = await ctx.renderStill({ document: "timeline-st-motion-aov.svml", destination: "exports/st-motion-aov-sheet.png", frames: [2, 6, 12], sheet: sheetCfg });
      const geom = computeContactSheetGeometry(sheetCfg);
      const sheetCell6 = cropSheetCell(motSheet.pixels, geom, 1);

      const boxPx = pixelAt(motSeq6, w, 116, 90);
      const bgPx = pixelAt(motSeq6, w, 300, 168);
      assert(Math.abs(boxPx[0] - 204) <= 14 && Math.abs(boxPx[1] - 204) <= 14 && boxPx[2] > 235,
        `spacetime.motion-aov box: expected ~204/204/>235, got ${boxPx}`);
      assert(Math.abs(bgPx[0] - 128) < 20 && Math.abs(bgPx[1] - 128) < 20 && bgPx[2] > 235,
        `spacetime.motion-aov bg: expected ~128/128/>235, got ${bgPx}`);
      assert(meanAbsRgbDiff(motSeq6, motStill6) < 3.5 && meanAbsRgbDiff(motStill6, sheetCell6) < 0.5,
        `spacetime.motion-aov parity failed`);
    } finally {
      await ctx.removeLocalComponent("st-flow-probes", docsF);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS spacetime.optical-flow-and-morph | flow(0.25x+cut+linHdr+15%opp+flash+darkCut) + morph + motionAov | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("spacetime.optical-flow-and-morph", wallMs, { frames: 106, fps: slowRes.exec.throughputFps ?? 0 });
  }

  // ---------------------------------------------------------------------------
  // 2. pixel-motion-blur: Directional PMB + still/sheet parity + Strategy 3A DAG + zero skip +
  //    opposing anti-bleed (16:9 & portrait 9:16) + linear HDR + item outset + canvas-leaf + NF-2 hot transfers
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("spacetime", "pixel-motion-blur")) {
    const t0 = performance.now();
    await ctx.ensureMedia("flow");

    // 2a. Directional PMB + PNG still + 3-tile contact sheet + Strategy 3A NF-4 DAG + zero-strength skip
    const pmbParams = { shutterAngle: 360, sensitivity: 1, maxRadius: 48 };
    const srcBox6 = await decodeFrameRgb24(ctx.paths.r2MovingBox, 6);
    const srcSpanX = spanOnRow(srcBox6, w, 90, (r, g, b) => luma709(r, g, b) > 58);

    const pmbOut = await ctx.runExportCase({
      name: "st-pmb-dir", width: w, height: h, expectedFrames: 20, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("pmb", assets.r2MovingBox, sec(0), sec(2, 3), {
          width: w, height: h,
          processes: [{ id: "p-pmb", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: pmbParams }],
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.pmb-dir", exec, { allowWarmL2: true });
        const out6 = await decodeFrameRgb24(outPath, 6);
        assert(rectMad(srcBox6, out6, w, 4, 4, 60, 44) < 4.5, `spacetime.pmb-dir: static bg perturbed`);
        const outSpanX = spanOnRow(out6, w, 90, (r, g, b) => luma709(r, g, b) > 58);
        const cx = Math.round(brightCentroidX(out6, w, 62, 118, 110));
        const outSpanY = spanOnCol(out6, w, h, cx, (r, g, b) => luma709(r, g, b) > 58);
        assert(outSpanX >= srcSpanX + 6 && outSpanY <= 54, `spacetime.pmb-dir: spanX=${outSpanX} (src ${srcSpanX}) spanY=${outSpanY}`);

        const still6 = (await ctx.renderStill({ document: "timeline.svml", destination: "exports/st-pmb-f6.png", frames: [6] })).pixels;
        const sheetCfg = { columns: 3, rows: 1, labels: false, cellWidth: w, cellHeight: h };
        const sh = await ctx.renderStill({ document: "timeline.svml", destination: "exports/st-pmb-sheet.png", frames: [0, 6, 12], sheet: sheetCfg });
        const geom = computeContactSheetGeometry(sheetCfg);
        const cell6 = cropSheetCell(sh.pixels, geom, 1);
        assert(meanAbsRgbDiff(out6, still6) < 6.0 && meanAbsRgbDiff(still6, cell6) < 1.5, `spacetime.pmb still/sheet parity failed`);
      },
    });

    // Strategy 3A NF-4 DAG check & zero-strength skip
    const pmbDagProj = ctx.buildNleProject({
      id: "st-pmb-dag", name: "st-pmb-dag", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("p", assets.r2MovingBox, sec(0), sec(2, 3), {
          width: w, height: h,
          processes: [{ id: "p0", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 32 } }],
        })],
      }],
    });
    const pmbNodes = Object.values((await ctx.prepareProject(pmbDagProj, { pictureOnly: true }))
      .compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } }).document.compositor.nodes);
    assert(pmbNodes.some(n => n.kind === "shader" && n.aovInputs?.velocity?.kind === "motion" && n.aovInputs.velocity.direction === "centered" && n.aovInputs.velocity.neighborMax === "neighborMax"),
      `spacetime.pmb: missing NF-4 motion AOV shader node`);

    await ctx.writeTimeline("timeline-st-pmb-zero.svml", {
      id: "st-pmb-zero", name: "st-pmb-zero", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("pz", assets.r2MovingBox, sec(0), sec(2, 3), {
          width: w, height: h,
          processes: [{ id: "p0", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: { shutterAngle: 0, sensitivity: 1, maxRadius: 32 } }],
        })],
      }],
    });
    const pmbZero = (await ctx.renderStill({ document: "timeline-st-pmb-zero.svml", destination: "exports/st-pmb-zero.png", frames: [6] })).pixels;
    assert(meanAbsRgbDiff(srcBox6, pmbZero) < 2.5, `spacetime.pmb-zero: non-zero diff=${meanAbsRgbDiff(srcBox6, pmbZero).toFixed(2)}`);

    // 2b. Opposing anti-bleed + Linear HDR + Item outset
    const srcOpp2 = await decodeFrameRgb24(ctx.paths.r2Opposing, 2);
    const srcRedSpan = spanOnRow(srcOpp2, w, 70, (r, _g, b) => r - b > 40);
    const srcBlueSpan = spanOnRow(srcOpp2, w, 108, (r, _g, b) => b - r > 40);
    await ctx.runExportCase({
      name: "st-pmb-opposing", width: w, height: h, expectedFrames: 12, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("po", assets.r2Opposing, sec(0), sec(2, 5), {
          width: w, height: h,
          processes: [{ id: "p0", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: pmbParams }],
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.pmb-opposing", exec, { allowWarmL2: true });
        const out2 = await decodeFrameRgb24(outPath, 2);
        const rSpan = spanOnRow(out2, w, 70, (r, _g, b) => r - b > 35);
        const bSpan = spanOnRow(out2, w, 108, (r, _g, b) => b - r > 35);
        const blueInRed = regionMeanRgb(out2, w, 126, 76, 150, 77)[2];
        const redInBlue = regionMeanRgb(out2, w, 170, 100, 194, 101)[0];
        assert(rSpan >= srcRedSpan + 10 && bSpan >= srcBlueSpan + 10 && blueInRed < 65 && redInBlue < 65,
          `spacetime.pmb-opposing: rSpan=${rSpan} bSpan=${bSpan} bleed=(${blueInRed.toFixed(0)},${redInBlue.toFixed(0)})`);
      },
    });

    await ctx.runExportCase({
      name: "st-pmb-linear-hdr", width: w, height: h, expectedFrames: 20, colorSpace: "linear-srgb", smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("phdr", assets.r2MovingBox, sec(0), sec(2, 3), {
          width: w, height: h,
          processes: [
            { id: "g1", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 2.0 } } },
            { id: "pm", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: pmbParams },
            { id: "g2", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: -2.0 } } },
          ],
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.pmb-hdr", exec, { allowWarmL2: true });
        const out6 = await decodeFrameRgb24(outPath, 6);
        assert(rectMad(srcBox6, out6, w, 4, 4, 60, 44) < 5.5, `spacetime.pmb-hdr: static bg drift`);
        const outSpanX = spanOnRow(out6, w, 90, (r, g, b) => luma709(r, g, b) > 58);
        const cx = Math.round(brightCentroidX(srcBox6, w, 62, 118, 110));
        const srcCore = regionMeanLuma(srcBox6, w, cx - 8, 82, cx + 8, 98);
        const outCore = regionMeanLuma(out6, w, cx - 8, 82, cx + 8, 98);
        assert(outSpanX >= srcSpanX + 6 && outCore >= srcCore - 28 && outCore >= 185,
          `spacetime.pmb-hdr: spanX=${outSpanX} core=${outCore.toFixed(1)} (src ${srcCore.toFixed(1)})`);
      },
    });

    await ctx.runExportCase({
      name: "st-pmb-outset", width: w, height: h, expectedFrames: 20, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("pout", assets.r2MovingBox, sec(0), sec(2, 3), {
          frame: { width: 160, height: 120, fit: "fill", cropLeft: 0.35, cropRight: 0.115 },
          transform: { x: 80, y: 30 },
          processes: [{ id: "pm", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: { shutterAngle: 360, sensitivity: 3, maxRadius: 48 } }],
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.pmb-outset", exec, { allowWarmL2: true });
        const f18 = await decodeFrameRgb24(outPath, 18);
        const outside = regionMeanLuma(f18, w, 241, 78, 248, 102);
        const bg = regionMeanLuma(f18, w, 270, 74, 310, 106);
        assert(outside >= bg + 28, `spacetime.pmb-outset: expected spill past x=240 (out=${outside.toFixed(1)} bg=${bg.toFixed(1)})`);
      },
    });

    // 2c. Portrait 9:16 PMB + canvas-leaf PMB/shutter + NF-2 hot transfers fast-path invalidation
    await ctx.writeLocalComponent("st-pmb-probes", {
      "index.ts": [
        'import { defineComponent, definePackage } from "@hypit/sdk";',
        "const portraitCross = defineComponent({",
        '  id: "portrait-cross", title: "Portrait Cross", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  render: () => ({",
        "    region: { x: 0, y: 0, width: 180, height: 320 },",
        '    visual: { kind: "shader", shader: { passes: [{ id: "pc", inputs: {}, fragment: `',
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  let px = in.uv * vec2<f32>(180.0, 320.0);",
        "  let f = b.u_time * 30.0;",
        "  let rx = 20.0 + f * 10.0; let bx = 160.0 - f * 10.0;",
        "  if (abs(px.x - rx) < 10.0 && px.y >= 40.0 && px.y < 170.0) { return vec4<f32>(0.95, 0.14, 0.12, 1.0); }",
        "  if (abs(px.x - bx) < 10.0 && px.y >= 150.0 && px.y < 280.0) { return vec4<f32>(0.12, 0.35, 0.96, 1.0); }",
        "  return vec4<f32>(0.08, 0.10, 0.16, 1.0);",
        "}` }] } },",
        "  }),",
        "});",
        "const canvasMover = defineComponent({",
        '  id: "canvas-mover", title: "Canvas Mover", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  render: () => ({",
        "    region: { x: 0, y: 0, width: 320, height: 180 },",
        '    visual: { kind: "canvas", temporal: { mode: "pure" }, data: {}, setup: `const c = canvas.getContext("2d"); return (t) => { const s = Number(t.ticks) * t.timeBase.numerator / t.timeBase.denominator; c.fillStyle = "#141d2e"; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = "#f4f6fa"; c.fillRect(Math.round(24 + s * 30 * 22), 66, 32, 48); };` },',
        "  }),",
        "});",
        'export default definePackage({ package: "local/st-pmb-probes", entries: [portraitCross, canvasMover] });',
      ].join("\n"),
    });
    const docsP = ["timeline-st-pmb-zero.svml", "timeline-st-port-raw.svml", "timeline-st-port-pmb.svml"];
    try {
      for (const [doc, angle] of [["timeline-st-port-raw.svml", 0], ["timeline-st-port-pmb.svml", 360]]) {
        await ctx.writeTimeline(doc, {
          id: doc, name: doc, width: 180, height: 320,
          pictureTracks: [{
            id: "v1", kind: "picture", enabled: true,
            items: [{
              id: "pc", kind: "present", source: "component",
              component: { package: "local/st-pmb-probes", symbol: "portrait-cross" },
              start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: {},
              picture: {
                frame: { width: 180, height: 320, fit: "fill" },
                processes: [{ id: "pm", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: { shutterAngle: angle, sensitivity: 1, maxRadius: 32 } }],
              },
            }],
          }],
        });
      }
      const [pRaw, pPmb] = await Promise.all([
        ctx.renderStill({ document: "timeline-st-port-raw.svml", destination: "exports/st-port-raw.png", width: 180, height: 320, frames: [6] }),
        ctx.renderStill({ document: "timeline-st-port-pmb.svml", destination: "exports/st-port-pmb.png", width: 180, height: 320, frames: [6] }),
      ]);
      const rawR = litColsOnRow(pRaw.pixels, 180, 90, r => r > 55);
      const pmbR = litColsOnRow(pPmb.pixels, 180, 90, r => r > 55);
      const rawB = litColsOnRow(pRaw.pixels, 180, 230, (_r, _g, b) => b > 55);
      const pmbB = litColsOnRow(pPmb.pixels, 180, 230, (_r, _g, b) => b > 55);
      assert(pmbR >= rawR + 6 && pmbB >= rawB + 6, `spacetime.pmb-portrait: R(${rawR}->${pmbR}) B(${rawB}->${pmbB})`);

      await ctx.runExportCase({
        name: "st-pmb-canvas-leaf", width: w, height: h, expectedFrames: 10, smartRender: false, minYavg: 12,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "cm", kind: "present", source: "component",
            component: { package: "local/st-pmb-probes", symbol: "canvas-mover" },
            start: sec(0), duration: sec(1, 3), enabled: true, sourceTime: linearMap(1, 3), parameters: {},
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              motionBlur: { shutterAngle: 180, anchor: "centered" },
              processes: [{ id: "pm", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: pmbParams }],
            },
          }],
        }],
        check: async ({ outPath }) => {
          const f4 = await decodeFrameRgb24(outPath, 4);
          assert(litColsOnRow(f4, w, 90, (r, g, b) => luma709(r, g, b) > 58) >= 48, `spacetime.pmb-canvas: expected >=48 lit cols`);
        },
      });
    } finally {
      await ctx.removeLocalComponent("st-pmb-probes", docsP);
    }

    // NF-2 hot `transfers` fast-path invalidation on PMB (warm worker reuse)
    const mkHotTransferProj = (gradeParams) => ctx.buildNleProject({
      id: "st-hot-transfer", name: "st-hot-transfer", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("ht", assets.r2MovingBox, sec(0), sec(2, 3), {
          width: w, height: h,
          processes: [
            { id: "g", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: gradeParams } },
            { id: "pm", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: pmbParams },
          ],
        })],
      }],
    });
    const htCache = new NleCompilationCache();
    const projA = mkHotTransferProj({ exposure: -4, contrast: 1, highlights: -1, shadows: -1, whites: -1, blacks: -1 });
    const projB = mkHotTransferProj({ exposure: 0.05 });
    const [prepA, prepB] = await Promise.all([
      ctx.prepareProject(projA, { pictureOnly: true, cache: htCache }),
      ctx.prepareProject(projB, { pictureOnly: true, cache: htCache }),
    ]);
    const progA = prepA.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#101418" } });
    const progB = prepB.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#101418" } });
    const toState = (p) => ({ frameCount: p.frameCount, frameRate: p.frameRate, canvas: p.canvas, document: p.document, sources: [] });
    const fastDiff = diffPictureProgramState(toState(progA), toState(progB), 1, 2);
    assert(fastDiff.transfers.changes.length > 0 && fastDiff.document.compositor === undefined && fastDiff.document.lutTables === undefined,
      `spacetime.hot-transfer: expected transfer-only diff`);
    const warmBeforeHt = renderRuntime.warmWorkerStats();
    const [pngA, pngB] = [
      await renderRuntime.captureBackgroundFrame({ program: progA, frames: [6], picture: { alpha: "opaque", matte: "#101418" } }, { format: "png" }),
      await renderRuntime.captureBackgroundFrame({ program: progB, frames: [6], picture: { alpha: "opaque", matte: "#101418" } }, { format: "png" }),
    ];
    assertWarmWorkerReused(warmBeforeHt, renderRuntime.warmWorkerStats(), 2, "spacetime.hot-transfer");
    const fA = join(workDir, "st-ht-a.png");
    const fB = join(workDir, "st-ht-b.png");
    await Promise.all([writeFile(fA, pngA), writeFile(fB, pngB)]);
    const [rgbA, rgbB] = await Promise.all([decodeFrameRgb24(fA, 0), decodeFrameRgb24(fB, 0)]);
    const warmSpan = spanOnRow(rgbB, w, 90, (r, g, b) => luma709(r, g, b) > 58);
    assert(regionMeanLuma(rgbA, w, 60, 60, 260, 120) < 2 && warmSpan >= srcSpanX + 6,
      `spacetime.hot-transfer: failed to invalidate PMB cache after transfer edit (span=${warmSpan})`);

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS spacetime.pixel-motion-blur | dir+still+sheet + nf4Dag + opp(16:9+9:16) + hdr + outset + canvas + hotTransfer | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("spacetime.pixel-motion-blur", wallMs, { frames: 82, fps: pmbOut.exec.throughputFps ?? 0 });
  }

  // ---------------------------------------------------------------------------
  // 3. rotary-shutter-and-constant-folding: 4x fusion, 1x no-ghost, 120fps, 24->30fps,
  //    -4x reverse, fidelity diagnostics, AND R4.7 general subtree Shutter constant-folding
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("spacetime", "rotary-shutter-and-constant-folding")) {
    const t0 = performance.now();
    await ctx.ensureMedia("flow", "highFps120", "classicAv");

    // 3a. 4x fast-forward fusion & 1x no-ghost
    await ctx.runExportCase({
      name: "st-shutter-4x", width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("s4x", assets.r2FastBars, sec(0), sec(1, 2), {
          width: w, height: h, rateNum: 4, rateDen: 1,
          motionBlur: { shutterAngle: 360, anchor: "centered" },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.shutter-4x", exec);
        const f4 = await decodeFrameRgb24(outPath, 4);
        assert(litColsOnRow(f4, w, 90, (r, g, b) => luma709(r, g, b) > 52) >= 18, `spacetime.shutter-4x: expected >=18 lit cols`);
      },
    });

    const mkRedMarkerTrack = (dur) => ({
      id: "v-marker", kind: "picture", enabled: true,
      items: [{
        id: "red-marker", kind: "present", source: "component",
        component: { package: "@hypit.core/picture-elements", symbol: "shape" },
        start: sec(0), duration: dur, enabled: true, sourceTime: linearMap(Number(dur.ticks), dur.timeBase.denominator),
        parameters: { kind: "rectangle", fill: { color: "#ff2020", opacity: 1 } },
        picture: {
          frame: { width: 10, height: 10, fit: "fill" }, transform: { x: 20, y: 6 },
          animations: { position: { type: "vec2", keyframes: [{ at: sec(0), value: [20, 6] }, { at: dur, value: [260, 6] }] } },
        },
      }],
    });

    await ctx.runExportCase({
      name: "st-shutter-1x-no-ghost", width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "stk", kind: "stack", isolate: true, enabled: true,
        motionBlur: { shutterAngle: 360, anchor: "centered" },
        tracks: [
          { id: "v1", kind: "picture", enabled: true, items: [mediaItem("v1x", assets.r2FastBars, sec(0), sec(1, 2), { width: w, height: h })] },
          mkRedMarkerTrack(sec(1, 2)),
        ],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.shutter-1x", exec, { allowWarmL2: true });
        const f4 = await decodeFrameRgb24(outPath, 4);
        const marker = litColsOnRow(f4, w, 11, (r, _g, b) => r - b > 32);
        const vid = litColsOnRow(f4, w, 90, (r, g, b) => luma709(r, g, b) > 52);
        assert(marker >= 16 && vid <= 13, `spacetime.shutter-1x: marker=${marker} vid=${vid}`);
      },
    });

    // 3b. 120fps @ 1x (1-frame leading + 15-frame centered), 24->30fps (nearest + sided), -4x reverse
    await ctx.runExportCase({
      name: "st-shutter-120fps-1f", width: w, height: h, expectedFrames: 1, expectMoving: false, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("s120-1f", assets.r2HighFps120, sec(0), sec(1, 30), {
          width: w, height: h, sourceTime: linearMap(1, 30, 4, 30, 1, 1),
          reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "nearest" }, parameters: {} },
          motionBlur: { shutterAngle: 360, anchor: "leading" },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.shutter-120-1f", exec);
        assert(litColsOnRow(await decodeFrameRgb24(outPath, 0), w, 90, (r, g, b) => luma709(r, g, b) > 52) >= 14,
          `spacetime.shutter-120-1f: expected >=14 lit cols`);
      },
    });

    await ctx.runExportCase({
      name: "st-shutter-120fps-15f", width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("s120-15f", assets.r2HighFps120, sec(0), sec(1, 2), {
          width: w, height: h, motionBlur: { shutterAngle: 360, anchor: "centered" },
        })],
      }],
      check: async ({ exec, outPath }) => {
        ctx.enforceWebCodecsDecode("spacetime.shutter-120-15f", exec, { allowWarmL2: true });
        assert(litColsOnRow(await decodeFrameRgb24(outPath, 4), w, 90, (r, g, b) => luma709(r, g, b) > 52) >= 14,
          `spacetime.shutter-120-15f: expected >=14 lit cols`);
      },
    });

    for (const mode of ["nearest", "sided"]) {
      await ctx.runExportCase({
        name: `st-shutter-24to30-${mode}`, width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
        pictureTracks: [{
          id: "stk", kind: "stack", isolate: true, enabled: true,
          motionBlur: { shutterAngle: 180, anchor: "centered" },
          tracks: [
            {
              id: "v1", kind: "picture", enabled: true,
              items: [mediaItem(`b24-${mode}`, assets.r2Bars24, sec(0), sec(1, 2), {
                width: w, height: h,
                ...(mode === "nearest" ? { reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "nearest" }, parameters: {} } } : {}),
              })],
            },
            mkRedMarkerTrack(sec(1, 2)),
          ],
        }],
        check: async ({ exec, outPath }) => {
          ctx.enforceWebCodecsDecode(`spacetime.shutter-24to30-${mode}`, exec, { allowWarmL2: true });
          for (const f of [1, 5]) {
            const buf = await decodeFrameRgb24(outPath, f);
            const mk = litColsOnRow(buf, w, 11, (r, _g, b) => r - b > 32);
            const vd = litColsOnRow(buf, w, 90, (r, g, b) => luma709(r, g, b) > 52);
            assert(mk >= 13 && vd <= 13, `spacetime.shutter-24to30-${mode} f${f}: mk=${mk} vd=${vd}`);
          }
        },
      });
    }

    await ctx.runExportCase({
      name: "st-shutter-rev4x", width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("rev4x", assets.r2FastBars, sec(0), sec(1, 2), {
          width: w, height: h, sourceTime: linearMap(1, 2, 2, 1, -4, 1),
          motionBlur: { shutterAngle: 360, anchor: "centered" },
        })],
      }],
      check: async ({ exec, outPath }) => {
        assert(exec.capture === "webcodecs" && (exec.timings?.decoderResets ?? 0) <= 8,
          `spacetime.shutter-rev4x: capture=${exec.capture} rst=${exec.timings?.decoderResets}`);
        assert(litColsOnRow(await decodeFrameRgb24(outPath, 4), w, 90, (r, g, b) => luma709(r, g, b) > 52) >= 18,
          `spacetime.shutter-rev4x: expected >=18 lit cols`);
      },
    });

    // 3c. Fidelity diagnostics (warning accuracy + zero false positives on 120fps / optical-flow / 4x shutter)
    await ctx.writeTimeline("timeline-st-fid-warn.svml", {
      id: "st-fid-warn", name: "st-fid-warn", width: 640, height: 360, colorSpace: "linear-srgb",
      pictureTracks: [
        {
          id: "v1-fid", kind: "picture", enabled: true,
          items: [
            mediaItem("fid-slowmo", assets.classicAv, 0, 1, { width: 640, height: 360, rateNum: 1, rateDen: 4 }),
            mediaItem("fid-static-mb", assets.classicAv, 1, 1, { width: 640, height: 360, motionBlur: { shutterAngle: 180, anchor: "centered" } }),
            mediaItem("fid-120-ok", assets.r2HighFps120, sec(2), sec(1, 2), {
              width: 640, height: 360, motionBlur: { shutterAngle: 180, anchor: "centered" },
              processes: [{ id: "g", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 1.5 } } }],
            }),
            mediaItem("fid-120-frozen", assets.r2HighFps120, sec(5, 2), sec(1, 2), {
              width: 640, height: 360, rateNum: 0, rateDen: 1, motionBlur: { shutterAngle: 180, anchor: "centered" },
            }),
          ],
        },
        {
          id: "stk-fid", kind: "stack", isolate: true, enabled: true,
          motionBlur: { shutterAngle: 180, anchor: "centered" },
          tracks: [{ id: "v-stk", kind: "picture", enabled: true, items: [mediaItem("fid-stk-vid", assets.classicAv, 0, 1, { width: 640, height: 360 })] }],
        },
      ],
    });
    const sessWarn = await openNleStudioProductSession({ project: host, document: "timeline-st-fid-warn.svml", frameExecutor: renderRuntime.video, delivery });
    try {
      const val = await sessWarn.validate();
      const keys = new Set((val.warnings ?? []).map(x => `${x.code}:${x.itemId ?? ""}`));
      assert(val.ok === true && keys.has("slow-motion-frame-repeat:fid-slowmo") && keys.has("motion-blur-static-video:fid-static-mb")
        && !keys.has("motion-blur-static-video:fid-120-ok") && keys.has("motion-blur-static-video:fid-120-frozen")
        && keys.has("motion-blur-static-video:fid-stk-vid"),
        `spacetime.fidelity-warn: unexpected warnings ${JSON.stringify([...keys])}`);
    } finally {
      await sessWarn.close?.();
    }
    const warnStill = await ctx.renderStill({ document: "timeline-st-fid-warn.svml", destination: "exports/st-fid-warn.png", width: 640, height: 360, frames: [0] });
    assert((warnStill.obs.warnings ?? []).some(x => x.code === "slow-motion-frame-repeat"),
      `spacetime.fidelity-delivery: delivery observation missed slow-motion-frame-repeat warning`);

    await ctx.writeTimeline("timeline-st-fid-clean.svml", {
      id: "st-fid-clean", name: "st-fid-clean", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("ok-slow", assets.r2MovingBox, 0, 1, { width: w, height: h, rateNum: 1, rateDen: 4, reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} } }),
          mediaItem("ok-fast", assets.r2FastBars, sec(1), sec(1, 2), { width: w, height: h, rateNum: 4, rateDen: 1, motionBlur: { shutterAngle: 360, anchor: "centered" } }),
        ],
      }],
    });
    const sessClean = await openNleStudioProductSession({ project: host, document: "timeline-st-fid-clean.svml", frameExecutor: renderRuntime.video, delivery });
    try {
      const val = await sessClean.validate();
      assert(val.ok === true && (val.warnings?.length ?? 0) === 0,
        `spacetime.fidelity-clean: unexpected warnings ${JSON.stringify(val.warnings)}`);
    } finally {
      await sessClean.close?.();
    }

    // 3d. R4.7 General Subtree Shutter Constant-Folding:
    //     Multi-layer <stack> (2 shapes + grade + static rounding shader) wrapped in rotary Shutter:
    //     Frames 0..9 stationary -> table-driven subtree classifier folds Shutter (`temporalShutterBypassed >= 7`);
    //     Frames 10..19 moving (+18px/f) -> real multi-sample rotary motion blur!
    const foldOut = await ctx.runExportCase({
      name: "st-shutter-general-folding",
      width: w, height: h, expectedFrames: 20, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "stk-fold", kind: "stack", isolate: true, enabled: true,
        motionBlur: { shutterAngle: 360, anchor: "centered" },
        processes: [
          { id: "fold-grade", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { contrast: 0.08, exposure: 0.05 } } },
          { id: "fold-round", operator: { package: "@hypit.core/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 8 } },
        ],
        tracks: [
          {
            id: "v-bg", kind: "picture", enabled: true,
            items: [{
              id: "fold-bg", kind: "present", source: "component",
              component: { package: "@hypit.core/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(20, 30), enabled: true, sourceTime: linearMap(20, 30),
              parameters: { kind: "rectangle", fill: { color: "#182234", opacity: 1 } },
              picture: { frame: { width: w, height: h, fit: "fill" } },
            }],
          },
          {
            id: "v-fg", kind: "picture", enabled: true,
            items: [{
              id: "fold-bar", kind: "present", source: "component",
              component: { package: "@hypit.core/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(20, 30), enabled: true, sourceTime: linearMap(20, 30),
              parameters: { kind: "rectangle", fill: { color: "#f4f6fa", opacity: 1 } },
              picture: {
                frame: { width: 16, height: 60, fit: "fill" }, transform: { x: 40, y: 60 },
                animations: {
                  position: {
                    type: "vec2",
                    keyframes: [
                      { at: sec(0), value: [40, 60], easing: "linear" },
                      { at: sec(9, 30), value: [40, 60], easing: "linear" },
                      { at: sec(19, 30), value: [220, 60], easing: "linear" },
                    ],
                  },
                },
              },
            }],
          },
        ],
      }],
      check: async ({ exec, outPath }) => {
        const bypassed = exec.timings?.temporalShutterBypassed ?? 0;
        assert(bypassed >= 7, `spacetime.shutter-folding: expected temporalShutterBypassed>=7 on stationary multi-layer+grade+shader subtree, got ${bypassed}`);
        const [f4, f14] = await Promise.all([decodeFrameRgb24(outPath, 4), decodeFrameRgb24(outPath, 14)]);
        const staticCols = litColsOnRow(f4, w, 90, (r, g, b) => luma709(r, g, b) > 55);
        const movingCols = litColsOnRow(f14, w, 90, (r, g, b) => luma709(r, g, b) > 55);
        assert(staticCols <= 19 && movingCols >= 24,
          `spacetime.shutter-folding: expected crisp static (${staticCols}<=19) & blurred moving (${movingCols}>=24)`);
      },
    });

    // 3e. P0-8 regression guard: rotary shutter wrapping an animated `blur` node (which
    //     uses `animatedParams` rather than `evalDynamic()`) must NEVER be falsely folded as stationary.
    await ctx.runExportCase({
      name: "st-shutter-animated-blur-no-bypass",
      width: w, height: h, expectedFrames: 10, smartRender: false, minYavg: 10,
      pictureTracks: [{
        id: "stk-anim-blur", kind: "stack", isolate: true, enabled: true,
        motionBlur: { shutterAngle: 360, anchor: "centered" },
        processes: [{
          id: "anim-blur",
          operator: { package: "@hypit.core/motion-fine", symbol: "blur" },
          enabled: true,
          parameters: { radius: 0 },
          animations: {
            radius: {
              keyframes: [
                { at: sec(0), value: 0, easing: "linear" },
                { at: sec(9, 30), value: 36, easing: "linear" },
              ],
            },
          },
        }],
        tracks: [
          {
            id: "v-ab-bg", kind: "picture", enabled: true,
            items: [{
              id: "ab-bg", kind: "present", source: "component",
              component: { package: "@hypit.core/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(10, 30), enabled: true, sourceTime: linearMap(10, 30),
              parameters: { kind: "rectangle", fill: { color: "#182234", opacity: 1 } },
              picture: { frame: { width: w, height: h, fit: "fill" } },
            }],
          },
          {
            id: "v-ab-fg", kind: "picture", enabled: true,
            items: [{
              id: "ab-bar", kind: "present", source: "component",
              component: { package: "@hypit.core/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(10, 30), enabled: true, sourceTime: linearMap(10, 30),
              parameters: { kind: "rectangle", fill: { color: "#f4f6fa", opacity: 1 } },
              picture: { frame: { width: 40, height: 60, fit: "fill" }, transform: { x: 140, y: 60 } },
            }],
          },
        ],
      }],
      check: async ({ exec }) => {
        const bypassed = exec.timings?.temporalShutterBypassed ?? 0;
        assert(
          bypassed === 0,
          `spacetime.shutter-animated-blur: animated blur inside shutter must NOT be bypassed (got temporalShutterBypassed=${bypassed})`,
        );
      },
    });

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS spacetime.rotary-shutter-and-constant-folding | 4x+1x+120fps+24to30+rev4x + fidelity + generalFold(bypass=${foldOut.exec.timings?.temporalShutterBypassed ?? 0}) + animBlurNoBypass | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("spacetime.rotary-shutter-and-constant-folding", wallMs, { frames: 121 });
  }

  // ---------------------------------------------------------------------------
  // 4. echo-taps-feedback-and-slotless: fractional/centered/physical-time echo,
  //    15s window support, temporalInputs taps, slotless SampleInstant (nested, shared slot,
  //    range.start>0, neighbor-active), rgba16f trail-feedback, sequential canvas-leaf & live inputs
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("spacetime", "echo-taps-feedback-and-slotless")) {
    const t0 = performance.now();
    await ctx.ensureMedia("flow", "highFps120", "overlayPng");

    // 4a. Fractional & centered-even echo + physical-time 30v60fps + frame vs seconds parity + 15s window boundary
    for (const [label, anchor] of [["trailing", "trailing"], ["centered", "centered"]]) {
      await ctx.runExportCase({
        name: `st-echo-frac-${label}`, width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem(`ef-${label}`, assets.r2HighFps120, sec(0), sec(1, 2), {
            width: w, height: h,
            processes: [{ id: "pe", operator: { package: "@hypit.core/motion-fine", symbol: "echo" }, enabled: true, parameters: { samples: 4, spanFrames: 1.5, anchor, decay: 0.9, mode: "max" } }],
          })],
        }],
        check: async ({ exec, outPath }) => {
          ctx.enforceWebCodecsDecode(`spacetime.echo-${label}`, exec, { allowWarmL2: true });
          const f6 = await decodeFrameRgb24(outPath, 6);
          if (anchor === "trailing") {
            assert(regionMeanLuma(f6, w, 87, 70, 91, 110) >= 140 && litColsOnRow(f6, w, 90, (r, g, b) => luma709(r, g, b) > 100) >= 22,
              `spacetime.echo-trailing: expected fractional echo coverage`);
          } else {
            assert(regionMeanLuma(f6, w, 84, 70, 89, 110) >= 140 && regionMeanLuma(f6, w, 102, 70, 107, 110) >= 140
              && litColsOnRow(f6, w, 90, (r, g, b) => luma709(r, g, b) > 100) >= 22,
              `spacetime.echo-centered: expected centered even echo coverage`);
          }
        },
      });
    }

    // Physical-time echo (30fps vs 60fps) + frame vs seconds decay parity + 15s Studio preview window support
    const mkEchoTrack = (echoParams) => [{
      id: "stk-e", kind: "stack", isolate: true, enabled: true,
      processes: [{ id: "pe", operator: { package: "@hypit.core/motion-fine", symbol: "echo" }, enabled: true, parameters: echoParams }],
      tracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [{
          id: "bar", kind: "present", source: "component",
          component: { package: "@hypit.core/picture-elements", symbol: "shape" },
          start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
          parameters: { kind: "rectangle", fill: { color: "#f4f6fa", opacity: 1 } },
          picture: {
            frame: { width: 20, height: 48, fit: "fill" }, transform: { x: 20, y: 66 },
            animations: { position: { type: "vec2", keyframes: [{ at: sec(0), value: [20, 66] }, { at: sec(1), value: [260, 66] }] } },
          },
        }],
      }],
    }];
    const echo30 = await ctx.runExportCase({
      name: "st-echo-30fps", width: w, height: h, fps: 30, expectedFrames: 30, smartRender: false, minYavg: 12,
      pictureTracks: mkEchoTrack({ samples: 4, spanUnit: "seconds", spanSeconds: 0.2, anchor: "trailing", decay: 0.75, mode: "average" }),
    });
    const echo60 = await ctx.runExportCase({
      name: "st-echo-60fps", width: w, height: h, fps: 60, expectedFrames: 60, smartRender: false, minYavg: 12,
      pictureTracks: mkEchoTrack({ samples: 4, spanUnit: "seconds", spanSeconds: 0.2, anchor: "trailing", decay: 0.75, mode: "average" }),
    });
    const [e30Rgb, e60Rgb] = await Promise.all([decodeFrameRgb24(echo30.outPath, 15), decodeFrameRgb24(echo60.outPath, 30)]);
    assert(meanAbsRgbDiff(e30Rgb, e60Rgb) <= 3.5, `spacetime.echo-30v60: MAD=${meanAbsRgbDiff(e30Rgb, e60Rgb).toFixed(2)} > 3.5`);

    // 15s Studio preview window boundary support expansion (`f=450` needs trailing `0.2s = 6f -> <=444`)
    await ctx.writeTimeline("timeline-st-win15.svml", {
      id: "st-win15", name: "st-win15", width: w, height: h,
      pictureTracks: [{
        id: "stk-w", kind: "stack", isolate: true, enabled: true,
        processes: [{ id: "pe", operator: { package: "@hypit.core/motion-fine", symbol: "echo" }, enabled: true, parameters: { samples: 4, spanUnit: "seconds", spanSeconds: 0.2, anchor: "trailing", decay: 0.9, mode: "max" } }],
        tracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [
            { id: "before", kind: "present", source: "component", component: { package: "@hypit.core/picture-elements", symbol: "shape" }, start: sec(0), duration: sec(15), enabled: true, sourceTime: linearMap(15, 1), parameters: { kind: "rectangle", fill: { color: "#e04040", opacity: 1 } }, picture: { frame: { width: 40, height: 40, fit: "fill" } } },
            { id: "keep", kind: "present", source: "component", component: { package: "@hypit.core/picture-elements", symbol: "shape" }, start: sec(15), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1), parameters: { kind: "rectangle", fill: { color: "#2040e0", opacity: 1 } }, picture: { frame: { width: 40, height: 40, fit: "fill" } } },
          ],
        }],
      }],
    });
    const sessWin = await openNleStudioProductSession({ project: host, document: "timeline-st-win15.svml", frameExecutor: renderRuntime.video, delivery });
    try {
      const gen = (await sessWin.observe({ kind: "preview" })).value.programme.generation;
      const st450 = await sessWin.programme.state(gen, 450);
      assert(st450.presentation.start === 450 && Object.values(st450.state.document.spans).flat().some(s => s.startFrame <= 444 && s.endFrameExclusive >= 450),
        `spacetime.win15: trailing echo support not expanded before window start 450`);
    } finally {
      await sessWin.close?.();
    }

    // Orthogonal temporal validator contracts (positive + negative)
    assertPictureTemporalProgram({ semantics: "echo", samples: 5, span: { kind: "time", duration: sec(1, 5) }, anchor: "trailing" });
    assertPictureTemporalSpan({ kind: "frame", frames: ["1", "3"] });
    assertPictureTemporalOffset({ kind: "time", offset: sec(-1, 10) });
    assertPictureAnimatedParams({ x: { type: "number", keyframes: [{ t: ["1", "3"], v: 10 }] } });
    for (const badFn of [
      () => assertPictureTemporalProgram({ semantics: "shutter", samples: 4, span: { kind: "time", duration: sec(1, 30) }, anchor: "centered" }),
      () => assertPictureTemporalProgram({ semantics: "shutter", samples: 4, span: { kind: "frame", frames: ["3", "2"] }, anchor: "centered" }),
      () => assertPictureTemporalProgram({ semantics: "echo", samples: 4, span: { kind: "frame", frames: ["0", "1"] }, anchor: "trailing" }),
      () => assertPictureAnimatedParams({ x: { type: "number", keyframes: [{ t: 1, v: 10 }] } }),
      () => assertPictureTemporalOffset({ kind: "frame", offset: ["1", "0"] }),
    ]) {
      let threw = false;
      try { badFn(); } catch { threw = true; }
      assert(threw, `spacetime.temporal-validators: invalid temporal contract was accepted`);
    }

    // 4b. Slotless SampleInstant + Nested Sparse Parity + Shared Video Slot + Sequential Canvas-Leaf + Feedback + Multi-Tap Taps
    await ctx.writeLocalComponent("st-temporal-probes", {
      "index.ts": [
        'import { defineComponent, definePackage, defineProcess, p } from "@hypit/sdk";',
        'const shutterOp = defineProcess({ id: "shutter-op", title: "Shutter Op", scopes: ["item"], props: {}, render: () => ({ temporal: { semantics: "shutter", samples: 4, span: { kind: "frame", frames: ["1", "1"] }, anchor: "centered", mode: "average" } }) });',
        'const tapsOp = defineProcess({ id: "taps-op", title: "Taps Op", scopes: ["item"], processTiming: false, duration: 1, props: {}, render: () => ({ shader: { temporalInputs: { prevF: { input: "signal", offset: { kind: "frame", offset: ["-2", "1"] }, boundary: "transparent" }, prevS: { input: "signal", offset: { kind: "time", offset: { ticks: "-1", timeBase: { numerator: 1, denominator: 10 } } }, boundary: "clamp" } }, passes: [{ id: "t", inputs: { u_c: "signal", u_f: "prevF", u_s: "prevS" }, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let c = textureSampleLevel(u_c, samp, in.uv, 0.0); let pf = textureSampleLevel(u_f, samp, in.uv, 0.0); let ps = textureSampleLevel(u_s, samp, in.uv, 0.0); return vec4<f32>(max(c.r, max(c.g, c.b)), max(pf.r, max(pf.g, pf.b)), max(ps.r, max(ps.g, ps.b)), 1.0); }` }] } }) });',
        'const uTimeGen = defineComponent({ id: "utime-gen", title: "u_time Gen", timeline: "card", sourceTime: () => ({ kind: "timed" }), render: () => ({ region: { x: 0, y: 0, width: 320, height: 180 }, visual: { kind: "shader", shader: { passes: [{ id: "u", inputs: {}, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(fract(b.u_time * 0.8), 0.15, 0.25, 1.0); }` }] } } }) });',
        'const earlyLeaf = defineComponent({ id: "early-leaf", title: "Early Leaf", timeline: "card", sourceTime: () => ({ kind: "timed" }), render: () => ({ region: { x: 0, y: 0, width: 96, height: 100 }, visual: { kind: "canvas", temporal: { mode: "pure" }, data: {}, setup: `const g = canvas.getContext("2d"); return () => { g.fillStyle = "#20f080"; g.fillRect(0, 0, canvas.width, canvas.height); };` } }) });',
        'const seqCounter = defineComponent({ id: "seq-counter", title: "Seq Counter", timeline: "card", sourceTime: () => ({ kind: "timed" }), props: { stepGain: p.number({ default: 1, min: 0, max: 100, animatable: true }) }, render: ({ animated }) => ({ region: { x: 0, y: 0, width: 320, height: 180 }, visual: { kind: "canvas", temporal: { mode: "sequential", preroll: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } }, animatedParams: animated.compilePictureParams(["stepGain"]), data: {}, setup: `const g = canvas.getContext("2d"); let steps = 0; let acc = 0; return { seek() { steps = 0; acc = 0; }, captureState() { return { steps, acc }; }, restoreState(s) { steps = s.steps; acc = s.acc; }, render(_t, _d, rc) { steps += 1; acc += Number(rc?.param?.("stepGain", 1) ?? 1); g.fillStyle = "rgb(" + Math.min(255, steps * 18) + ",40,40)"; g.fillRect(0, 0, canvas.width, 90); g.fillStyle = "rgb(40," + Math.min(255, Math.round(acc * 2.5)) + ",40)"; g.fillRect(0, 90, canvas.width, 90); g.fillStyle = "#ffffff"; g.fillRect(Math.min(canvas.width - 36, 12 + steps * 16), 68, 28, 44); } };` } }) });',
        'const seqShort = defineComponent({ id: "seq-short", title: "Seq Short", timeline: "card", sourceTime: () => ({ kind: "timed" }), render: () => ({ region: { x: 0, y: 0, width: 320, height: 180 }, visual: { kind: "canvas", temporal: { mode: "sequential", preroll: { ticks: "3", timeBase: { numerator: 1, denominator: 30 } } }, data: {}, setup: `const g = canvas.getContext("2d"); let steps = 0; return { seek() { steps = 0; }, captureState() { return { steps }; }, restoreState(s) { steps = s.steps; }, render() { steps += 1; const v = Math.min(255, steps * 18); g.fillStyle = "rgb(" + v + "," + v + ",40)"; g.fillRect(0, 0, canvas.width, canvas.height); } };` } }) });',
        'export default definePackage({ package: "local/st-temporal-probes", entries: [shutterOp, tapsOp, uTimeGen, earlyLeaf, seqCounter, seqShort] });',
      ].join("\n"),
    });
    await ctx.writeLocalComponent("st-seq-live", {
      "scene.ts": [
        "export default function setup(canvas: HTMLCanvasElement) {",
        '  const ctx = canvas.getContext("2d")!;',
        "  const probe = new OffscreenCanvas(4, 4);",
        '  const pctx = probe.getContext("2d", { willReadFrequently: true })!;',
        "  let acc = 0;",
        "  return {",
        "    seek() { acc = 0; },",
        "    captureState() { return { acc }; },",
        "    restoreState(snap: { acc: number }) { acc = snap.acc; },",
        "    render(_t: unknown, _d: number, rc?: { readonly input?: (n: string) => CanvasImageSource | null }) {",
        "      let sampleR = 0;",
        '      const feed = rc?.input?.("feed");',
        "      if (feed) { pctx.clearRect(0, 0, 4, 4); pctx.drawImage(feed, 0, 0, 4, 4); sampleR = pctx.getImageData(2, 2, 1, 1).data[0] ?? 0; }",
        "      acc = Math.min(255, acc + sampleR / 8);",
        '      ctx.fillStyle = `rgb(${Math.round(acc)}, 24, 24)`;',
        "      ctx.fillRect(0, 0, canvas.width, canvas.height);",
        "    },",
        "  };",
        "}",
      ].join("\n"),
      "index.ts": [
        'import { defineComponent, p } from "@hypit/sdk";',
        "export default defineComponent({",
        '  id: "st-seq-live", title: "Seq Live", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        '  props: { feed: p.picture({ label: "Feed" }) },',
        "  render: ({ clientModule }) => {",
        "    const client = clientModule();",
        '    return { region: { x: 0, y: 0, width: 160, height: 180 }, visual: { kind: "canvas", temporal: { mode: "sequential", preroll: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } }, dependencies: [client.dependency], data: {}, prepare: client.prepare, setup: client.setup } };',
        "  },",
        "});",
      ].join("\n"),
    });

    const docsT = [
      "timeline-st-win15.svml", "timeline-st-fid-warn.svml", "timeline-st-fid-clean.svml",
      "timeline-st-nested-echo.svml", "timeline-st-slot-shared.svml", "timeline-st-slot-echo.svml",
      "timeline-st-slot-shutter.svml", "timeline-st-neighbor.svml", "timeline-st-seq-param.svml",
      "timeline-st-seq-pmb.svml", "timeline-st-taps.svml", "timeline-st-range.svml",
      "timeline-st-fb.svml", "timeline-st-fb-low.svml", "timeline-st-fb-shutter.svml",
      "timeline-st-fb-scaled.svml", "timeline-st-fb-vid.svml", "timeline-st-fb-tier0.svml",
    ];
    try {
      // Nested echo over shutter sparse PNG vs full MP4 parity
      await ctx.writeTimeline("timeline-st-nested-echo.svml", {
        id: "st-nested-echo", name: "st-nested-echo", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("ne", assets.r2HighFps120, sec(0), sec(1, 2), {
            width: w, height: h,
            motionBlur: { shutterAngle: 360, anchor: "centered" },
            processes: [{ id: "pe", operator: { package: "@hypit.core/motion-fine", symbol: "echo" }, enabled: true, parameters: { samples: 4, spanFrames: 1.5, anchor: "trailing", decay: 0.9, mode: "max" } }],
          })],
        }],
      });
      const neMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-nested-echo.svml", destination: "exports/st-nested-echo.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.nested-echo");
      const neStill6 = (await ctx.renderStill({ document: "timeline-st-nested-echo.svml", destination: "exports/st-nested-echo-f6.png", frames: [6] })).pixels;
      assert(meanAbsRgbDiff(await decodeFrameRgb24(neMp4.resource.address, 6), neStill6) < 2.5,
        `spacetime.nested-sparse: MP4 vs sparse PNG diverged`);

      // Shared DAG video slot isolation (masked echo top + masked physical shutter bottom)
      const topMask = { kind: "path", paths: [{ id: "top-half", path: { closed: true, points: [{ p: [0, 0] }, { p: [1, 0] }, { p: [1, 0.5] }, { p: [0, 0.5] }] } }] };
      const botMask = { kind: "path", paths: [{ id: "bot-half", path: { closed: true, points: [{ p: [0, 0.5] }, { p: [1, 0.5] }, { p: [1, 1] }, { p: [0, 1] }] } }] };
      const pEcho = { id: "pe", operator: { package: "@hypit.core/motion-fine", symbol: "echo" }, enabled: true, parameters: { samples: 2, spanFrames: 0.125, anchor: "trailing", decay: 1, mode: "average" }, mask: topMask };
      const pShut = { id: "ps", operator: { package: "local/st-temporal-probes", symbol: "shutter-op" }, enabled: true, parameters: {}, mask: botMask };
      for (const [doc, procs] of [
        ["timeline-st-slot-shared.svml", [pEcho, pShut]],
        ["timeline-st-slot-echo.svml", [pEcho]],
        ["timeline-st-slot-shutter.svml", [pShut]],
      ]) {
        await ctx.writeTimeline(doc, {
          id: doc, name: doc, width: w, height: h,
          pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("sl", assets.r2MovingBox, sec(0), sec(1, 5), { width: w, height: h, rateNum: 3, rateDen: 1, processes: procs })] }],
        });
      }
      const [sShared, sEcho, sShut] = await Promise.all([
        ctx.renderStill({ document: "timeline-st-slot-shared.svml", destination: "exports/st-slot-shared.png", frames: [3] }),
        ctx.renderStill({ document: "timeline-st-slot-echo.svml", destination: "exports/st-slot-echo.png", frames: [3] }),
        ctx.renderStill({ document: "timeline-st-slot-shutter.svml", destination: "exports/st-slot-shutter.png", frames: [3] }),
      ]);
      assert(rectMad(sShared.pixels, sEcho.pixels, w, 0, 0, w, 86) < 2.0 && rectMad(sShared.pixels, sShut.pixels, w, 0, 94, w, h) < 2.0,
        `spacetime.slot-isolation: shared video slot leaked between echo & shutter`);

      // Neighbor-active image + leaf sampled by trailing echo at cold sparse still [5]
      await ctx.writeTimeline("timeline-st-neighbor.svml", {
        id: "st-neighbor", name: "st-neighbor", width: w, height: h,
        pictureTracks: [{
          id: "stk", kind: "stack", isolate: true, enabled: true,
          processes: [{ id: "pe", operator: { package: "@hypit.core/motion-fine", symbol: "echo" }, enabled: true, parameters: { samples: 4, spanFrames: 3, anchor: "trailing", decay: 0.95, mode: "max" } }],
          tracks: [
            { id: "t-img", kind: "picture", enabled: true, items: [mediaItem("ni", assets.overlayPng, sec(0), sec(5, 30), { frame: { width: 96, height: 96, fit: "fill" }, transform: { x: 24, y: 42 } })] },
            { id: "t-leaf", kind: "picture", enabled: true, items: [{ id: "nl", kind: "present", source: "component", component: { package: "local/st-temporal-probes", symbol: "early-leaf" }, start: sec(0), duration: sec(5, 30), enabled: true, sourceTime: linearMap(5, 30), parameters: {}, picture: { frame: { width: 96, height: 100, fit: "fill" }, transform: { x: 190, y: 40 } } }] },
            { id: "t-vid", kind: "picture", enabled: true, items: [mediaItem("nv", assets.r2MovingBox, sec(0), sec(10, 30), { frame: { width: 16, height: 16, fit: "fill" } })] },
          ],
        }],
      });
      const neigh5 = (await ctx.renderStill({ document: "timeline-st-neighbor.svml", destination: "exports/st-neighbor-f5.png", frames: [5] })).pixels;
      assert(regionMeanLuma(neigh5, w, 36, 54, 108, 126) >= 60 && regionMeanLuma(neigh5, w, 200, 50, 276, 130) >= 120,
        `spacetime.neighbor-active: neighbor image/leaf missing at sparse still [5]`);

      // Multi-tap shader temporalInputs (30v60fps -2f vs -0.1s + boundary transparent/clamp + video rst=0) + dynamic u_time + range.start>0 parity
      const tapsTracks = [{
        id: "stk-taps", kind: "stack", isolate: true, enabled: true,
        processes: [{ id: "pt", operator: { package: "local/st-temporal-probes", symbol: "taps-op" }, enabled: true, parameters: {} }],
        tracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "bar", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 } },
            picture: {
              frame: { width: 20, height: 48, fit: "fill" }, transform: { x: 20, y: 66 },
              animations: { position: { type: "vec2", keyframes: [{ at: sec(0), value: [20, 66] }, { at: sec(1), value: [260, 66] }] } },
            },
          }],
        }],
      }];
      await ctx.writeTimeline("timeline-st-taps.svml", { id: "st-taps", name: "st-taps", width: w, height: h, pictureTracks: tapsTracks });
      const tapsStill0 = (await ctx.renderStill({ document: "timeline-st-taps.svml", destination: "exports/st-taps-f0.png", frames: [0] })).pixels;
      let s0MaxG = 0; let s0MaxB = 0;
      for (let i = 0; i < tapsStill0.length; i += 3) { if (tapsStill0[i + 1] > s0MaxG) s0MaxG = tapsStill0[i + 1]; if (tapsStill0[i + 2] > s0MaxB) s0MaxB = tapsStill0[i + 2]; }
      assert(s0MaxG === 0 && s0MaxB >= 250, `spacetime.taps-boundary-still: transparent G=${s0MaxG}, clamp B=${s0MaxB}`);
      const t30 = await ctx.runExportCase({ name: "st-taps-30", width: w, height: h, fps: 30, expectedFrames: 30, background: "#000000", smartRender: false, minYavg: 6, pictureTracks: tapsTracks });
      const t60 = await ctx.runExportCase({ name: "st-taps-60", width: w, height: h, fps: 60, expectedFrames: 60, background: "#000000", smartRender: false, minYavg: 6, pictureTracks: tapsTracks });
      const [t30f0, t30f15, t60f30] = await Promise.all([decodeFrameRgb24(t30.outPath, 0), decodeFrameRgb24(t30.outPath, 15), decodeFrameRgb24(t60.outPath, 30)]);
      let f0InteriorMaxG = 0; let f0MaxB = 0;
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = (y * w + x) * 3;
          if (t30f0[i + 2] > f0MaxB) f0MaxB = t30f0[i + 2];
          // Exclude the 2px 4:2:0 H.264 chroma-subsampling border around x=20..40, y=66..114 (VideoToolbox ringing at 34kbps)
          const onBarEdge = x >= 18 && x <= 42 && y >= 64 && y <= 116 && !(x >= 24 && x <= 36 && y >= 70 && y <= 110);
          if (!onBarEdge && t30f0[i + 1] > f0InteriorMaxG) f0InteriorMaxG = t30f0[i + 1];
        }
      }
      assert(f0InteriorMaxG <= 6 && f0MaxB >= 200, `spacetime.taps-boundary: transparent G=${f0InteriorMaxG}, clamp B=${f0MaxB}`);
      const cB30 = brightCentroidX(t30f15, w, 66, 114, 0, (_r, _g, b) => (b > 120 ? b : 0));
      const cB60 = brightCentroidX(t60f30, w, 66, 114, 0, (_r, _g, b) => (b > 120 ? b : 0));
      const cG30 = brightCentroidX(t30f15, w, 66, 114, 0, (_r, g) => (g > 120 ? g : 0));
      const cG60 = brightCentroidX(t60f30, w, 66, 114, 0, (_r, g) => (g > 120 ? g : 0));
      // 4:2:0 H.264 chroma-block quantization shifts pure-blue vs cyan overlap centroids by up to ~1.7px on OpenH264;
      // 2.2px still strictly verifies -0.1s framerate invariance (vs >=5.5px frame-tap delta).
      assert(Math.abs(cB30 - cB60) <= 2.2 && cG60 - cG30 >= 5.5,
        `spacetime.taps-30v60: timeB=(${cB30.toFixed(1)},${cB60.toFixed(1)}) frameG=(${cG30.toFixed(1)},${cG60.toFixed(1)})`);

      await ctx.runExportCase({
        name: "st-taps-video", width: w, height: h, expectedFrames: 20, smartRender: false, minYavg: 6,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("tv", assets.r2MovingBox, sec(0), sec(2, 3), {
            width: w, height: h,
            processes: [{ id: "pt", operator: { package: "local/st-temporal-probes", symbol: "taps-op" }, enabled: true, parameters: {} }],
          })],
        }],
        check: ({ exec }) => ctx.enforceWebCodecsDecode("spacetime.taps-video", exec, { allowWarmL2: true }),
      });

      // Dynamic u_time 0-input generator + range.start > 0 global ProgrammeFrame parity
      await ctx.writeTimeline("timeline-st-range.svml", {
        id: "st-range", name: "st-range", width: w, height: h,
        pictureTracks: [
          { id: "v0", kind: "picture", enabled: true, items: [{ id: "ut", kind: "present", source: "component", component: { package: "local/st-temporal-probes", symbol: "utime-gen" }, start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1), parameters: {}, picture: { frame: { width: w, height: h, fit: "fill" } } }] },
          { id: "v1", kind: "picture", enabled: true, items: [{ id: "yb", kind: "present", source: "component", component: { package: "@hypit.core/picture-elements", symbol: "shape" }, start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1), parameters: { kind: "rectangle", fill: { color: "#ffe020", opacity: 1 } }, picture: { frame: { width: 24, height: 40, fit: "fill" }, transform: { x: 20, y: 70 }, animations: { position: { type: "vec2", keyframes: [{ at: sec(0), value: [20, 70] }, { at: sec(2), value: [260, 70] }] } } } }] },
        ],
      });
      const fullR = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-range.svml", destination: "exports/st-range-full.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.range-full");
      assert((fullR.execution.timings?.staticReuseFrames ?? 0) === 0, `spacetime.utime-gen: dynamic u_time generator was wrongly marked static`);
      const subR = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-range.svml", destination: "exports/st-range-sub.mp4",
        range: { start: sec(1), end: sec(2) },
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.range-sub");
      const [full36, sub6] = await Promise.all([decodeFrameRgb24(fullR.resource.address, 36), decodeFrameRgb24(subR.resource.address, 6)]);
      assert(meanAbsRgbDiff(full36, sub6) < 2.5 && pixelAt(sub6, w, 176, 90)[0] > 210 && pixelAt(sub6, w, 56, 90)[1] < 90,
        `spacetime.range-parity: sub-range f6 did not match global frame 36`);

      // Persistent rgba16f trail-feedback (sequential MP4, cold seek, contact sheet, decay, shutter lock, scaled stack, video blend, Tier-0 isolation)
      const mkFbTracks = (decay, mixMode = "lighten", scaled = false, outerShutter = false) => {
        const inner = {
          id: "stk-fb", kind: "stack", isolate: true, enabled: true,
          processes: [{ id: "p-fb", operator: { package: "@hypit.core/motion-fine", symbol: "trail-feedback" }, enabled: true, parameters: { decay, mixMode, prerollSeconds: 2 } }],
          tracks: [{
            id: "v1", kind: "picture", enabled: true,
            items: [{
              id: "sq", kind: "present", source: "component",
              component: { package: "@hypit.core/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { kind: "rectangle", fill: { color: "#ffaa22", opacity: 1 } },
              picture: {
                frame: { width: 24, height: 24, fit: "fill" }, transform: { x: 20, y: 78 },
                animations: { position: { type: "vec2", keyframes: [{ at: sec(0), value: [20, 78] }, { at: sec(1), value: [260, 78] }] } },
              },
            }],
          }],
        };
        if (outerShutter) return [{ id: "stk-sh", kind: "stack", isolate: true, enabled: true, motionBlur: { shutterAngle: 180, anchor: "centered" }, tracks: [inner] }];
        if (scaled) return [{ id: "stk-sc", kind: "stack", isolate: false, enabled: true, transform: { scaleX: 1.4, scaleY: 1.4 }, tracks: [inner] }];
        return [inner];
      };
      await ctx.writeTimeline("timeline-st-fb.svml", { id: "st-fb", name: "st-fb", width: w, height: h, pictureTracks: mkFbTracks(0.88) });
      await ctx.writeTimeline("timeline-st-fb-low.svml", { id: "st-fb-low", name: "st-fb-low", width: w, height: h, pictureTracks: mkFbTracks(0.35) });
      await ctx.writeTimeline("timeline-st-fb-shutter.svml", { id: "st-fb-sh", name: "st-fb-sh", width: w, height: h, pictureTracks: mkFbTracks(0.88, "lighten", false, true) });
      await ctx.writeTimeline("timeline-st-fb-scaled.svml", { id: "st-fb-sc", name: "st-fb-sc", width: w, height: h, pictureTracks: mkFbTracks(0.86, "lighten", true) });

      const fbMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-fb.svml", destination: "exports/st-fb.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.fb-mp4");
      assert((fbMp4.execution.timings?.peakSurfaces ?? 0) <= 24, `spacetime.fb: peakSurfaces=${fbMp4.execution.timings?.peakSurfaces}`);
      const fbSeq18 = await decodeFrameRgb24(fbMp4.resource.address, 18);
      const fbStill18 = (await ctx.renderStill({ document: "timeline-st-fb.svml", destination: "exports/st-fb-18.png", frames: [18] })).pixels;
      const fbSheetCfg = { columns: 3, rows: 1, labels: false, cellWidth: w, cellHeight: h };
      const fbSheet = await ctx.renderStill({ document: "timeline-st-fb.svml", destination: "exports/st-fb-sheet.png", frames: [0, 10, 18], sheet: fbSheetCfg });
      const fbGeom = computeContactSheetGeometry(fbSheetCfg);
      const fbCell0 = cropSheetCell(fbSheet.pixels, fbGeom, 0);
      const fbCell18 = cropSheetCell(fbSheet.pixels, fbGeom, 2);
      const fbLow18 = (await ctx.renderStill({ document: "timeline-st-fb-low.svml", destination: "exports/st-fb-low.png", frames: [18] })).pixels;
      const fbShut18 = (await ctx.renderStill({ document: "timeline-st-fb-shutter.svml", destination: "exports/st-fb-shut.png", frames: [18] })).pixels;

      const nearR = pixelAt(fbSeq18, w, 136, 90)[0];
      const farR = pixelAt(fbSeq18, w, 96, 90)[0];
      assert(pixelAt(fbSeq18, w, 176, 90)[0] > 210 && nearR > 95 && farR > 30 && nearR > farR + 20 && pixelAt(fbSeq18, w, 240, 90)[0] < 10,
        `spacetime.fb: unexpected trail profile near=${nearR} far=${farR}`);
      assert(meanAbsRgbDiff(fbSeq18, fbStill18) < 3.5 && meanAbsRgbDiff(fbStill18, fbCell18) < 0.5
        && pixelAt(fbCell0, w, 32, 90)[0] > 210 && pixelAt(fbCell0, w, 136, 90)[0] < 10,
        `spacetime.fb: seek/sheet parity or reset failed`);
      assert(pixelAt(fbLow18, w, 136, 90)[0] < nearR * 0.35, `spacetime.fb: decay invalidation failed`);
      assert(meanAbsRgbDiff(fbStill18, fbShut18) < 0.5, `spacetime.fb: shutter lock double-stepped feedback`);

      // Scaled stack feedback determinism + opaque video blend mode
      const fbScMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-fb-scaled.svml", destination: "exports/st-fb-sc.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.fb-scaled");
      const fbScStill16 = (await ctx.renderStill({ document: "timeline-st-fb-scaled.svml", destination: "exports/st-fb-sc16.png", frames: [16] })).pixels;
      assert(meanAbsRgbDiff(await decodeFrameRgb24(fbScMp4.resource.address, 16), fbScStill16) < 3.5, `spacetime.fb-scaled: seek diverged`);

      await ctx.writeTimeline("timeline-st-fb-vid.svml", {
        id: "st-fb-vid", name: "st-fb-vid", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("fbv", assets.r2MovingBox, sec(0), sec(1, 2), {
            width: w, height: h,
            processes: [{ id: "p-fbv", operator: { package: "@hypit.core/motion-fine", symbol: "trail-feedback" }, enabled: true, parameters: { decay: 0.85, mixMode: "blend", prerollSeconds: 1 } }],
          })],
        }],
      });
      const fbVidMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-fb-vid.svml", destination: "exports/st-fb-vid.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.fb-vid");
      assert(fbVidMp4.execution.capture === "webcodecs" && (fbVidMp4.execution.timings?.decoderResets ?? 0) === 0, `spacetime.fb-vid: expected webcodecs rst=0`);
      const fbVid10 = await decodeFrameRgb24(fbVidMp4.resource.address, 10);
      const rawVid10 = await decodeFrameRgb24(ctx.paths.r2MovingBox, 10);
      assert(regionMeanLuma(fbVid10, w, 124, 86, 132, 94) > regionMeanLuma(rawVid10, w, 124, 86, 132, 94) + 22,
        `spacetime.fb-vid: blend trail missing on opaque video`);

      // Stateful sequential canvas-leaf: animated ctx.param preroll + revisit [10,8,10] + partial checkpoint [14,15,18] + live pictureInputs
      const seqProj = await ctx.writeTimeline("timeline-st-seq-param.svml", {
        id: "st-seq-param", name: "st-seq-param", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "sc", kind: "present", source: "component",
            component: { package: "local/st-temporal-probes", symbol: "seq-counter" },
            start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
            parameters: { stepGain: 1 },
            animations: { stepGain: { keyframes: [{ at: sec(0), value: 1 }, { at: sec(1, 2), value: 20 }] } },
            picture: { frame: { width: w, height: h, fit: "fill" } },
          }],
        }],
      });
      const seqMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-st-seq-param.svml", destination: "exports/st-seq-param.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "spacetime.seq-mp4");
      const seqMp4F10 = await decodeFrameRgb24(seqMp4.resource.address, 10);
      const seqStill10 = (await ctx.renderStill({ document: "timeline-st-seq-param.svml", destination: "exports/st-seq-f10.png", frames: [10] })).pixels;
      assert(meanAbsRgbDiff(seqMp4F10, seqStill10) < 2.5, `spacetime.seq-preroll: sparse still != MP4`);
      const g10 = pixelAt(seqStill10, w, 160, 135)[1];
      assert(g10 >= 150 && g10 <= 220, `spacetime.seq-param: expected historical sum green∈[150,220], got ${g10}`);

      // Revisit [10, 8, 10] zero double-step
      const seqPrep = await ctx.prepareProject(seqProj, { pictureOnly: true });
      const seqProg = seqPrep.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } });
      const capRev = await renderRuntime.video.openCapture({ program: seqProg, picture: { alpha: "opaque", matte: "#000000" } });
      let revPngs;
      try { revPngs = await capRev.captureFrames([10, 8, 10]); } finally { await capRev.close(); }
      const revFiles = [0, 1, 2].map(i => join(workDir, `st-seq-rev-${i}.png`));
      await Promise.all(revPngs.map((b, i) => writeFile(revFiles[i], b)));
      const [r10a, r8, r10b] = await Promise.all(revFiles.map(f => decodeFrameRgb24(f, 0)));
      assert(meanAbsRgbDiff(r10a, r10b) < 1.0 && meanAbsRgbDiff(r10a, r8) > 10, `spacetime.seq-revisit: revisit double-stepped`);

      // Partial checkpoint isolation [14, 15, 18]
      const shortProj = ctx.buildNleProject({
        id: "st-seq-short", name: "st-seq-short", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{ id: "ss", kind: "present", source: "component", component: { package: "local/st-temporal-probes", symbol: "seq-short" }, start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1), parameters: {}, picture: { frame: { width: w, height: h, fit: "fill" } } }],
        }],
      });
      const shortProg = (await ctx.prepareProject(shortProj, { pictureOnly: true }))
        .compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } });
      const capShort = await renderRuntime.video.openCapture({ program: shortProg, picture: { alpha: "opaque", matte: "#000000" } });
      let spPngs;
      try { spPngs = await capShort.captureFrames([14, 15, 18]); } finally { await capShort.close(); }
      const spFiles = [0, 1, 2].map(i => join(workDir, `st-seq-sp-${i}.png`));
      await Promise.all(spPngs.map((b, i) => writeFile(spFiles[i], b)));
      const [s14, s15, s18] = await Promise.all(spFiles.map(async f => pixelAt(await decodeFrameRgb24(f, 0), w, 160, 90)[0]));
      assert(Math.abs(s14 - 72) <= 6 && Math.abs(s15 - 90) <= 6 && Math.abs(s18 - 72) <= 6,
        `spacetime.seq-partial-cp: expected ~72/90/72, got ${s14}/${s15}/${s18}`);

      // Sequential canvas-leaf with live pictureInputs: multi-consumer shutter parity & hot upstream edit
      const mkLiveProj = (feedColor) => {
        const base = ctx.buildNleProject({ id: "st-seq-live", name: "st-seq-live", width: w, height: h });
        return {
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              signals: [{
                id: "sig-feed", enabled: true,
                items: [{
                  id: "feed", kind: "present", source: "component",
                  component: { package: "@hypit.core/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                  parameters: { kind: "rectangle", fill: { color: feedColor, opacity: 1 } },
                  picture: { frame: { width: 160, height: 180, fit: "fill" } },
                }],
              }],
              tracks: [
                {
                  id: "v-l", kind: "picture", enabled: true,
                  items: [{
                    id: "l-sh", kind: "present", source: "component",
                    component: { package: "local/st-seq-live", symbol: "st-seq-live" },
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: {},
                    pictureInputs: { feed: { source: "signal", signal: "sig-feed" } },
                    picture: { frame: { width: 160, height: 180, fit: "fill" }, motionBlur: { shutterAngle: 180, anchor: "centered" } },
                  }],
                },
                {
                  id: "v-r", kind: "picture", enabled: true,
                  items: [{
                    id: "r-plain", kind: "present", source: "component",
                    component: { package: "local/st-seq-live", symbol: "st-seq-live" },
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: {},
                    pictureInputs: { feed: { source: "signal", signal: "sig-feed" } },
                    picture: { frame: { width: 160, height: 180, fit: "fill" }, transform: { x: 160, y: 0 } },
                  }],
                },
              ],
            },
          }],
        };
      };
      const liveCache = new NleCompilationCache();
      const captureLive = async (color, tag) => {
        const prep = await ctx.prepareProject(mkLiveProj(color), { pictureOnly: true, cache: liveCache });
        const prog = prep.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } });
        const png = await renderRuntime.captureBackgroundFrame({ program: prog, frames: [8], picture: { alpha: "opaque", matte: "#000000" } }, { format: "png" });
        const f = join(workDir, `st-live-${tag}.png`);
        await writeFile(f, png);
        const rgb = await decodeFrameRgb24(f, 0);
        return [pixelAt(rgb, w, 80, 90)[0], pixelAt(rgb, w, 240, 90)[0]];
      };
      const [darkL, darkR] = await captureLive("#202020", "dark");
      const [brightL, brightR] = await captureLive("#f02020", "bright");
      assert(Math.abs(darkL - darkR) <= 2 && darkL >= 24 && darkL <= 52 && brightL >= 220 && Math.abs(brightL - brightR) <= 2,
        `spacetime.seq-live: dark=(${darkL},${darkR}) bright=(${brightL},${brightR})`);
    } finally {
      await ctx.removeLocalComponent("st-temporal-probes", docsT);
      await ctx.removeLocalComponent("st-seq-live");
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS spacetime.echo-taps-feedback-and-slotless | echo(frac+30v60+win15) + taps + slotless + feedback + seqCanvas(live) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("spacetime.echo-taps-feedback-and-slotless", wallMs, { frames: 225 });
  }
}
