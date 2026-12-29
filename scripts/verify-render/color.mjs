/**
 * Dimension 5 — `color`:
 * Three-way Reference Oracle pixel parity (FFmpeg ground truth vs Preview WebGPU vs WebCodecs Export
 * across rot90, SAR 4:3, BT.601 colr, and Full-Range PC), working color spaces (`linear-srgb`),
 * display transforms (`standard`/`filmic`/`agx`), deterministic IGN/TPDF dither, HDR screen &
 * zero-alpha emissive add, animated grade & luminance grain, linear optics (`bloom`/`halation`/`chromatic`)
 * with container CSC cancellation + density invariance, 3D LUT `floatToHalf` carry, port `encoding:"data"`,
 * Display P3 single gamut conversion, fused linear-to-srgb HDR recovery, and `"linear"` transfer.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assert,
  decodeFrameRgb24,
  encodeRgbMp4,
  ffmpeg,
  fullFrame,
  isValidBt709ColorRange,
  linearMap,
  meanAbsRgbDiff,
  mediaItem,
  pixelAt,
  probeMedia,
  regionMeanRgb,
  sec,
  writeRgbSequence,
} from "./harness.mjs";

export const DIMENSION = {
  id: "color",
  title: "Color Management, Reference Oracle, Display Transform & Linear Optics",
  checks: [
    "reference-oracle-parity",
    "display-transform-dither-and-grade",
    "linear-optics-and-container-csc",
    "gamut-lut-data-and-transfer",
    "cinema-optics-and-signal-depth",
  ],
};

function maxRgbDiff(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

export async function runColorDimension(ctx) {
  const { pkgs, host, delivery, renderRuntime, mediaDir, workDir, assets, paths } = ctx;
  const {
    DEFAULT_PICTURE_OUTPUT_BACKGROUND,
    openNleStudioProductSession,
    prepareNleCompilation,
    previewCanvas,
  } = pkgs;

  const w = 320;
  const h = 180;

  // ---------------------------------------------------------------------------
  // 1. reference-oracle-parity: 16-point 3-way pixel parity (FFmpeg vs Preview vs Export)
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("color", "reference-oracle-parity")) {
    const t0 = performance.now();
    await ctx.ensureMedia("oracle");
    const ow = 640;
    const oh = 360;

    const oracleProj = await ctx.writeTimeline("timeline-color-oracle.svml", {
      id: "color-oracle", name: "color-oracle", width: ow, height: oh,
      pictureTracks: [
        { id: "v1", kind: "picture", enabled: true, items: [mediaItem("rot90", assets.oracleRot90, 0, 1, { frame: { width: 180, height: 320, fit: "fill" }, transform: { y: 20 } })] },
        { id: "v2", kind: "picture", enabled: true, items: [mediaItem("sar43", assets.oracleSar43, 0, 1, { frame: { width: 240, height: 180, fit: "contain" }, transform: { x: 200 } })] },
        { id: "v3", kind: "picture", enabled: true, items: [mediaItem("bt601", assets.oracleColrBt601, 0, 1, { frame: { width: 210, height: 160, fit: "fill" }, transform: { x: 200, y: 190 } })] },
        { id: "v4", kind: "picture", enabled: true, items: [mediaItem("pc", assets.oracleFullRangePc, 0, 1, { frame: { width: 210, height: 160, fit: "fill" }, transform: { x: 430, y: 190 } })] },
      ],
    });

    const [refRot, refSar, ref601, refPc] = await Promise.all([
      decodeFrameRgb24(paths.oracleRot90, 0),
      decodeFrameRgb24(paths.oracleSar43, 0, "scale=240:136:flags=lanczos"),
      decodeFrameRgb24(paths.oracleColrBt601, 0, "scale=in_color_matrix=bt601:in_range=tv:out_range=pc"),
      decodeFrameRgb24(paths.oracleFullRangePc, 0, "scale=in_color_matrix=bt709:in_range=pc:out_range=pc"),
    ]);

    const prevSpec = previewCanvas({ width: ow, height: oh }, "full");
    const prepO = await prepareNleCompilation({ host, document: "timeline-color-oracle.svml", snapshot: oracleProj, composition: oracleProj.compositions[0].id, pictureOnly: true });
    const prevProg = prepO.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: [15], canvas: { ...prevSpec, alpha: "opaque" } });
    const prevCap = await renderRuntime.video.openCapture({ program: prevProg, picture: { alpha: "opaque", matte: prevSpec.background } });
    let prevPng;
    try { [prevPng] = await prevCap.captureFrames([15]); } finally { await prevCap.close(); }
    const prevPath = join(workDir, "color-oracle-preview.png");
    await writeFile(prevPath, prevPng);

    const expRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-color-oracle.svml", destination: "exports/color-oracle.mp4",
      profile: { picture: { width: ow, height: oh, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "high" } },
    }), "color.oracle");
    ctx.enforceWebCodecsDecode("color.oracle", expRes.execution);
    const expProbe = await probeMedia(expRes.resource.address);
    assert(expProbe.video?.color_space === "bt709" && isValidBt709ColorRange(expProbe.video?.color_range, expRes.execution.hardwareEncoder),
      `color.oracle: unexpected colorimetry ${expProbe.video?.color_space}/${expProbe.video?.color_range}`);

    const [prevRgb, expRgb] = await Promise.all([decodeFrameRgb24(prevPath, 0), decodeFrameRgb24(expRes.resource.address, 15)]);
    const pts = [
      ["rot90-TL-blue", 45, 90, pixelAt(refRot, 180, 45, 70)],
      ["rot90-TR-red", 135, 90, pixelAt(refRot, 180, 135, 70)],
      ["rot90-BL-yellow", 45, 260, pixelAt(refRot, 180, 45, 240)],
      ["rot90-BR-green", 135, 260, pixelAt(refRot, 180, 135, 240)],
      ["sar43-top-bar", 320, 8, [0, 0, 0]],
      ["sar43-bot-bar", 320, 172, [0, 0, 0]],
      ["sar43-left-cyan", 260, 90, pixelAt(refSar, 240, 60, 68)],
      ["sar43-right-mag", 380, 90, pixelAt(refSar, 240, 180, 68)],
      ["bt601-red", 235, 270, pixelAt(ref601, 210, 35, 80)],
      ["bt601-green", 305, 270, pixelAt(ref601, 210, 105, 80)],
      ["bt601-blue", 375, 270, pixelAt(ref601, 210, 175, 80)],
      ["pc-black", 465, 230, pixelAt(refPc, 210, 35, 40)],
      ["pc-gray", 535, 230, pixelAt(refPc, 210, 105, 40)],
      ["pc-white", 605, 230, pixelAt(refPc, 210, 175, 40)],
      ["pc-red", 535, 310, pixelAt(refPc, 210, 105, 120)],
      ["default-bg", 540, 90, [0, 0, 0]],
    ];
    const prevTol = expRes.execution.hardwareGpu ? 6 : 10;
    const expTol = expRes.execution.hardwareEncoder ? 8 : 14;
    let maxPO = 0; let maxEO = 0; let maxEP = 0;
    for (const [label, x, y, oracle] of pts) {
      const prev = pixelAt(prevRgb, ow, x, y);
      const exp = pixelAt(expRgb, ow, x, y);
      const po = maxRgbDiff(prev, oracle);
      const eo = maxRgbDiff(exp, oracle);
      const ep = maxRgbDiff(exp, prev);
      maxPO = Math.max(maxPO, po); maxEO = Math.max(maxEO, eo); maxEP = Math.max(maxEP, ep);
      assert(po <= prevTol && eo <= expTol && ep <= expTol,
        `color.oracle "${label}": oracle=${oracle} prev=${prev} exp=${exp} (po=${po} eo=${eo} ep=${ep})`);
    }
    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS color.reference-oracle-parity | 16 pts (rot90+sar43+bt601+pc+bg) | maxDiff P-O=${maxPO} E-O=${maxEO} E-P=${maxEP} | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("color.reference-oracle-parity", wallMs, {
      frames: 30, fps: expRes.execution.throughputFps ?? 0,
      capture: expRes.execution.capture, encoder: `${expRes.execution.encoder}(${expRes.execution.hardwareEncoder ? "hw" : "sw"})`,
      decMode: expRes.execution.timings?.decoderMode ?? "-",
      resets: expRes.execution.timings?.decoderResets ?? 0, surf: expRes.execution.timings?.peakSurfaces ?? 0,
    });
  }

  // ---------------------------------------------------------------------------
  // 2. display-transform-dither-and-grade: standard/filmic/agx + nested linear-srgb +
  //    dither + highlight-clipping/rolloff warnings + HDR screen + emissive add + animated grade/grain
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("color", "display-transform-dither-and-grade")) {
    const t0 = performance.now();
    await ctx.writeLocalComponent("color-hdr-probes", {
      "index.ts": [
        'import { defineComponent, definePackage, p } from "@hypit/sdk";',
        "const hdrPatches = defineComponent({",
        '  id: "hdr-patches", title: "HDR Patches", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  render: () => ({",
        "    region: { x: 0, y: 0, width: 320, height: 180 },",
        '    visual: { kind: "shader", shader: { precision: "rgba16f", passes: [{ id: "p", inputs: {}, fragment: `',
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  if (in.uv.x < 0.25) { return vec4<f32>(8.0, 0.0, 0.0, 1.0); }",
        "  if (in.uv.x < 0.50) { return vec4<f32>(0.18, 0.18, 0.18, 1.0); }",
        "  if (in.uv.x < 0.75) { return vec4<f32>(8.0, 8.0, 8.0, 1.0); }",
        "  if (in.uv.y < 0.04) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }",
        "  let t = clamp((in.uv.x - 0.75) / 0.25, 0.0, 1.0);",
        "  let v = t * 0.008; return vec4<f32>(v, v, v, 1.0);",
        "}` }] } },",
        "  }),",
        "});",
        "const hdrConst = defineComponent({",
        '  id: "hdr-const", title: "HDR Const", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  props: { v: p.number({ default: 1.5, min: 0, max: 16 }) },",
        "  render: ({ props }) => ({",
        "    region: { x: 0, y: 0, width: 320, height: 180 },",
        '    visual: { kind: "shader", shader: { precision: "rgba16f", uniforms: { u_v: props.v }, passes: [{ id: "c", inputs: {}, fragment: `struct Params { u_v: f32 }; @fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(u.u_v, u.u_v, u.u_v, 1.0); }` }] } },',
        "  }),",
        "});",
        "const emissiveZeroAlpha = defineComponent({",
        '  id: "emissive-zero-alpha", title: "Emissive Zero Alpha", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  render: () => ({",
        "    region: { x: 0, y: 0, width: 320, height: 180 },",
        '    visual: { kind: "shader", shader: { precision: "rgba16f", passes: [{ id: "e", inputs: {}, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(0.6, 0.3, 0.0, 0.0); }` }] } },',
        "  }),",
        "});",
        'export default definePackage({ package: "local/color-hdr-probes", entries: [hdrPatches, hdrConst, emissiveZeroAlpha] });',
      ].join("\n"),
    });

    const docs2 = [
      "timeline-col-std.svml", "timeline-col-filmic.svml", "timeline-col-agx.svml",
      "timeline-col-nested-agx.svml", "timeline-col-scr1.svml", "timeline-col-scr2.svml",
      "timeline-col-emissive.svml", "timeline-col-grade-anim.svml",
    ];
    try {
      const mkPatchProj = (id, displayTransform, withExposure2 = false) => ctx.buildNleProject({
        id, name: id, width: w, height: h, colorSpace: "linear-srgb", displayTransform,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "hp", kind: "present", source: "component",
            component: { package: "local/color-hdr-probes", symbol: "hdr-patches" },
            start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: {},
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              ...(withExposure2 ? { processes: [{ id: "ge", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 2 } } }] } : {}),
            },
          }],
        }],
      });
      await ctx.writeTimeline("timeline-col-std.svml", { id: "col-std", name: "col-std", width: w, height: h, colorSpace: "linear-srgb", pictureTracks: mkPatchProj("s", undefined).compositions[0].picture.tracks });
      await ctx.writeTimeline("timeline-col-filmic.svml", { id: "col-fil", name: "col-fil", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "filmic", pictureTracks: mkPatchProj("f", "filmic").compositions[0].picture.tracks });
      await ctx.writeTimeline("timeline-col-agx.svml", { id: "col-agx", name: "col-agx", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx", pictureTracks: mkPatchProj("a", "agx").compositions[0].picture.tracks });

      // Segment signatures differ across standard/filmic/agx
      const sigOf = async (proj) => (await ctx.prepareProject(proj, { pictureOnly: true }))
        .planSegments({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" }, quality: "standard" }).segments[0].signature;
      const [sigStd, sigFil, sigAgx] = await Promise.all([sigOf(mkPatchProj("s", undefined)), sigOf(mkPatchProj("f", "filmic")), sigOf(mkPatchProj("a", "agx"))]);
      assert(sigStd !== sigFil && sigFil !== sigAgx && sigStd !== sigAgx, `color.display-transform: signatures collided`);

      // Highlight-clipping warning + rolloff & AgX suppression rules
      const warnStd = (await ctx.prepareProject(mkPatchProj("ws", undefined, true), { pictureOnly: true })).warnings ?? [];
      const warnAgx = (await ctx.prepareProject(mkPatchProj("wa", "agx", true), { pictureOnly: true })).warnings ?? [];
      assert(warnStd.some(x => x.code === "linear-highlight-clipping") && !warnAgx.some(x => x.code === "linear-highlight-clipping"),
        `color.clipping-warn: std=${JSON.stringify(warnStd)} agx=${JSON.stringify(warnAgx)}`);

      // Rolloff suppression: local rolloff suppresses single item, unprotected sibling re-triggers, downstream adjust suppresses all
      const mkRolloffProj = (localRolloff, secondUnprotected, downstreamRolloff) => ctx.buildNleProject({
        id: "col-rolloff", name: "col-rolloff", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: [
          {
            id: "v1", kind: "picture", enabled: true,
            items: [
              { id: "a", kind: "present", source: "component", component: { package: "local/color-hdr-probes", symbol: "hdr-const" }, start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: {}, picture: { frame: fullFrame(w, h), processes: [{ id: "g1", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 1.5, ...(localRolloff ? { rolloff: 0.4 } : {}) } } }] } },
              ...(secondUnprotected ? [{ id: "b", kind: "present", source: "component", component: { package: "local/color-hdr-probes", symbol: "hdr-const" }, start: sec(1, 2), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: {}, picture: { frame: fullFrame(w, h), processes: [{ id: "g2", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 1.5 } } }] } }] : []),
            ],
          },
          ...(downstreamRolloff ? [{ id: "adj", kind: "picture", enabled: true, items: [{ id: "ad1", kind: "adjust", start: sec(0), duration: sec(1), enabled: true, processes: [{ id: "ga", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { rolloff: 0.4 } } }] }] }] : []),
        ],
      });
      const hasClip = async (p) => ((await ctx.prepareProject(p, { pictureOnly: true })).warnings ?? []).some(x => x.code === "linear-highlight-clipping");
      assert(!(await hasClip(mkRolloffProj(true, false, false))) && (await hasClip(mkRolloffProj(true, true, false))) && !(await hasClip(mkRolloffProj(true, true, true))),
        `color.rolloff-suppression rules failed`);

      // Render standard / filmic / agx PNGs + AgX MP4 + nested AgX PNG
      const [stdPng, filPng, agxPng, agxPng2] = await Promise.all([
        ctx.renderStill({ document: "timeline-col-std.svml", destination: "exports/col-std.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-col-filmic.svml", destination: "exports/col-fil.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-col-agx.svml", destination: "exports/col-agx.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-col-agx.svml", destination: "exports/col-agx2.png", frames: [0] }),
      ]);
      const stdRed = pixelAt(stdPng.pixels, w, 40, 90);
      const agxRed = pixelAt(agxPng.pixels, w, 40, 90);
      const agxMid = pixelAt(agxPng.pixels, w, 120, 90);
      const filMid = pixelAt(filPng.pixels, w, 120, 90);
      assert(stdRed[0] >= 250 && stdRed[1] <= 3 && stdRed[2] <= 3, `color.stdRed=${stdRed}`);
      assert(agxRed[0] >= 240 && agxRed[1] >= 115 && agxRed[2] >= 115, `color.agxRed=${agxRed}`);
      assert(agxMid[0] >= 110 && agxMid[0] <= 145 && filMid[0] >= 105 && filMid[0] <= 135, `color.midGray agx=${agxMid} fil=${filMid}`);
      assert(pixelAt(filPng.pixels, w, 200, 90)[0] >= 240 && pixelAt(agxPng.pixels, w, 200, 90)[0] >= 240, `color.white-shoulder`);
      assert(meanAbsRgbDiff(agxPng.pixels, agxPng2.pixels) === 0, `color.agx: non-deterministic repeat`);

      // Deterministic spatial IGN/TPDF dither + static frame reuse
      assert(pixelAt(stdPng.pixels, w, 280, 2).every(v => v === 0), `color.dither: pure black corrupted`);
      let ditherPairs = 0;
      for (let y = 24; y < 160; y += 1) {
        for (let x = 250; x < 310; x += 1) {
          if (pixelAt(stdPng.pixels, w, x, y)[0] !== pixelAt(stdPng.pixels, w, x + 1, y)[0]) ditherPairs += 1;
        }
      }
      assert(ditherPairs >= 200, `color.dither: insufficient anti-banding dither pairs=${ditherPairs}`);

      const agxMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-col-agx.svml", destination: "exports/col-agx.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", smartRender: false } },
      }), "color.agx-mp4");
      assert((agxMp4.execution.timings?.staticReuseFrames ?? 0) >= 10, `color.agx: expected staticReuseFrames>=10`);
      assert(meanAbsRgbDiff(agxPng.pixels, await decodeFrameRgb24(agxMp4.resource.address, 0)) < 3.0, `color.agx: MP4 vs PNG MAD>=3`);

      // Nested linear-srgb sub-comp must NOT double-apply displayTransform
      await ctx.writeTimeline("timeline-col-nested-agx.svml", {
        id: "col-nested-agx", name: "col-nested-agx", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx",
        pictureTracks: [{ id: "v-root-agx", kind: "picture", enabled: true, items: [{ id: "ch", kind: "present", source: "composition", composition: "child-agx", start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), picture: { frame: { width: w, height: h, fit: "fill" } } }] }],
        extraCompositions: [{
          id: "child-agx", name: "Child AgX",
          picture: { canvas: { width: w, height: h }, colorSpace: "linear-srgb", displayTransform: "agx", tracks: mkPatchProj("ca", "agx").compositions[0].picture.tracks, transitions: [] },
          audio: { tracks: [], buses: [], crossfades: [] }, groups: [],
        }],
      });
      const nestedAgx = await ctx.renderStill({ document: "timeline-col-nested-agx.svml", destination: "exports/col-nested-agx.png", frames: [0] });
      assert(meanAbsRgbDiff(agxPng.pixels, nestedAgx.pixels) < 1.0, `color.nested-agx: double displayTransform detected`);

      // HDR screen blend > 1.0 + zero-alpha emissive linear add
      const mkScr = (two) => [{
        id: "stk", kind: "stack", isolate: true, enabled: true,
        processes: [{ id: "g", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: -2 } } }],
        tracks: [
          { id: "v1", kind: "picture", enabled: true, items: [{ id: "c1", kind: "present", source: "component", component: { package: "local/color-hdr-probes", symbol: "hdr-const" }, start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: { v: 1.5 }, picture: { frame: { width: w, height: h, fit: "fill" } } }] },
          ...(two ? [{ id: "v2", kind: "picture", enabled: true, items: [{ id: "c2", kind: "present", source: "component", component: { package: "local/color-hdr-probes", symbol: "hdr-const" }, start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: { v: 1.5 }, picture: { frame: { width: w, height: h, fit: "fill" }, blendMode: "screen" } }] }] : []),
        ],
      }];
      await ctx.writeTimeline("timeline-col-scr1.svml", { id: "scr1", name: "scr1", width: w, height: h, colorSpace: "linear-srgb", pictureTracks: mkScr(false) });
      await ctx.writeTimeline("timeline-col-scr2.svml", { id: "scr2", name: "scr2", width: w, height: h, colorSpace: "linear-srgb", pictureTracks: mkScr(true) });
      const [s1, s2] = await Promise.all([
        ctx.renderStill({ document: "timeline-col-scr1.svml", destination: "exports/col-scr1.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-col-scr2.svml", destination: "exports/col-scr2.png", frames: [0] }),
      ]);
      const p1 = pixelAt(s1.pixels, w, 160, 90)[0];
      const p2 = pixelAt(s2.pixels, w, 160, 90)[0];
      assert(p2 >= p1 + 15 && p2 >= 180, `color.hdr-screen: expected screen >1.0 brighter (${p1}->${p2})`);

      await ctx.writeTimeline("timeline-col-emissive.svml", {
        id: "col-emissive", name: "col-emissive", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: [
          { id: "bg", kind: "picture", enabled: true, items: [{ id: "b", kind: "present", source: "component", component: { package: "@hypit.elements/picture-elements", symbol: "shape" }, start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: { kind: "rectangle", fill: { color: "#203040", opacity: 1 } }, picture: { frame: { width: w, height: h, fit: "fill" } } }] },
          { id: "em", kind: "picture", enabled: true, items: [{ id: "e", kind: "present", source: "component", component: { package: "local/color-hdr-probes", symbol: "emissive-zero-alpha" }, start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: {}, picture: { frame: { width: w, height: h, fit: "fill" }, blendMode: "add" } }] },
        ],
      });
      const emPx = pixelAt((await ctx.renderStill({ document: "timeline-col-emissive.svml", destination: "exports/col-emissive.png", frames: [0] })).pixels, w, 160, 90);
      assert(emPx[0] > 180 && emPx[1] > 130 && emPx[0] > emPx[2] + 100, `color.emissive-add: unexpected ${emPx}`);

      // Animated grade (fade, highlights, vibrance, wheels.global.a) + luminance-responsive grain
      const gradeAnimOut = await ctx.runExportCase({
        name: "col-grade-anim", width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
        pictureTracks: [
          {
            id: "v-l", kind: "picture", enabled: true,
            items: [{
              id: "dark", kind: "present", source: "component",
              component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
              parameters: { kind: "rectangle", fill: { color: "#000000", opacity: 1 } },
              picture: {
                frame: { width: 160, height: h, fit: "fill" },
                processes: [{ id: "gd", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { fade: 0, grain: 0.8 } }, animations: { "grade.fade": { keyframes: [{ at: sec(0), value: 0 }, { at: sec(1, 2), value: 0.85 }] } } }],
              },
            }],
          },
          {
            id: "v-r", kind: "picture", enabled: true,
            items: [{
              id: "mid", kind: "present", source: "component",
              component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
              parameters: { kind: "rectangle", fill: { color: "#688878", opacity: 1 } },
              picture: {
                frame: { width: 160, height: h, fit: "fill" }, transform: { x: 160, y: 0 },
                processes: [{
                  id: "gm", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true,
                  parameters: { grade: { highlights: 0, vibrance: 0, grain: 0.8, wheels: { amount: 1, global: { a: -0.08, b: 0, lightness: 0 } } } },
                  animations: {
                    "grade.highlights": { keyframes: [{ at: sec(0), value: -0.8 }, { at: sec(1, 2), value: 0.8 }] },
                    "grade.vibrance": { keyframes: [{ at: sec(0), value: -0.8 }, { at: sec(1, 2), value: 0.8 }] },
                    "grade.wheels.global.a": { keyframes: [{ at: sec(0), value: -0.08 }, { at: sec(1, 2), value: 0.08 }] },
                  },
                }],
              },
            }],
          },
        ],
      });
      const [ga0, ga14] = await Promise.all([decodeFrameRgb24(gradeAnimOut.outPath, 0), decodeFrameRgb24(gradeAnimOut.outPath, 14)]);
      const dark0 = regionMeanRgb(ga0, w, 20, 40, 140, 140);
      const dark14 = regionMeanRgb(ga14, w, 20, 40, 140, 140);
      const mid0 = regionMeanRgb(ga0, w, 180, 40, 300, 140);
      const mid14 = regionMeanRgb(ga14, w, 180, 40, 300, 140);
      const spread = (buf, x0, x1) => {
        let sum = 0; let n = 0;
        for (let y = 40; y < 140; y += 2) for (let x = x0; x + 2 < x1; x += 2) { sum += Math.abs(pixelAt(buf, w, x, y)[0] - pixelAt(buf, w, x + 2, y)[0]); n += 1; }
        return sum / Math.max(1, n);
      };
      assert(dark0[0] < 2 && spread(ga0, 20, 140) < 1 && dark14[0] > 20 && spread(ga0, 180, 300) > 2.5 && mid14[0] > mid0[0] + 40,
        `color.grade-anim: dark=${dark0[0].toFixed(1)}->${dark14[0].toFixed(1)} mid=${mid0[0].toFixed(1)}->${mid14[0].toFixed(1)}`);
    } finally {
      await ctx.removeLocalComponent("color-hdr-probes", docs2);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS color.display-transform-dither-and-grade | std/filmic/agx + nested + dither + rolloff + hdrScreen + emissive + gradeAnim | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("color.display-transform-dither-and-grade", wallMs, { frames: 35 });
  }

  // ---------------------------------------------------------------------------
  // 3. linear-optics-and-container-csc: linear bloom (outset, sub-threshold, transparent PNG,
  //    0.5x vs 1x density invariance), halation, container workingColorSpace CSC cancellation +
  //    Tier-0 live override, and linear spectral chromatic dispersion (incl. over white)
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("color", "linear-optics-and-container-csc")) {
    const t0 = performance.now();
    await ctx.writeLocalComponent("color-optics-src", {
      "index.ts": [
        'import { defineComponent, p } from "@hypit/sdk";',
        "export default defineComponent({",
        '  id: "color-optics-src", title: "HDR Optics Source", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  props: { mode: p.number({ default: 0, min: 0, max: 2 }) },",
        "  render: ({ props }) => ({",
        "    region: props.mode === 0 ? { x: 0, y: 0, width: 80, height: 80 } : props.mode === 1 ? { x: 0, y: 0, width: 60, height: 60 } : { x: 0, y: 0, width: 320, height: 180 },",
        '    visual: { kind: "shader", shader: { precision: "rgba16f", uniforms: { u_mode: props.mode }, passes: [{ id: "s", inputs: {}, fragment: `',
        "struct Params { u_mode: f32 };",
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  if (u.u_mode < 0.5) { let px = in.uv * vec2<f32>(80.0, 80.0); return select(vec4<f32>(0.0,0.0,0.0,1.0), vec4<f32>(8.0,8.0,8.0,1.0), px.x >= 58.0 && px.x <= 74.0 && px.y >= 32.0 && px.y <= 48.0); }",
        "  if (u.u_mode < 1.5) { return vec4<f32>(0.3, 0.3, 0.3, 1.0); }",
        "  let px = in.uv * vec2<f32>(320.0, 180.0);",
        "  if (px.x >= 154.0 && px.x <= 166.0) { return vec4<f32>(4.0, 4.0, 4.0, 1.0); }",
        "  if (px.x >= 240.0) { return vec4<f32>(0.4, 0.4, 0.4, 1.0); }",
        "  return vec4<f32>(0.0, 0.0, 0.0, 1.0);",
        "}` }] } },",
        "  }),",
        "});",
      ].join("\n"),
    });

    const docs3 = [
      "timeline-opt-bloom.svml", "timeline-opt-hal.svml", "timeline-opt-chr.svml",
      "timeline-opt-csc-srgb.svml", "timeline-opt-bloom-trans.svml", "timeline-opt-chr-white.svml",
    ];
    try {
      // 3a. Bloom outset + sub-threshold 0.3 + MP4/PNG parity + Tier-0 live override
      const bloomProj = await ctx.writeTimeline("timeline-opt-bloom.svml", {
        id: "opt-bloom", name: "opt-bloom", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx",
        pictureTracks: [
          {
            id: "v1", kind: "picture", enabled: true,
            items: [{
              id: "sub-card", kind: "present", source: "component",
              component: { package: "local/color-optics-src", symbol: "color-optics-src" },
              start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5), parameters: { mode: 1 },
              picture: { frame: { width: 60, height: 60, fit: "fill" }, transform: { x: 20, y: 60 }, processes: [{ id: "b-sub", operator: { package: "@hypit.color/color-fine", symbol: "bloom" }, enabled: true, parameters: { intensity: 1.8, threshold: 1.0, knee: 0.2, radius: 48, tint: "#ffffff" } }] },
            }],
          },
          {
            id: "v2", kind: "picture", enabled: true,
            items: [{
              id: "hdr-card", kind: "present", source: "component",
              component: { package: "local/color-optics-src", symbol: "color-optics-src" },
              start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5), parameters: { mode: 0 },
              picture: { frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 120, y: 50 }, processes: [{ id: "b-hdr", operator: { package: "@hypit.color/color-fine", symbol: "bloom" }, enabled: true, parameters: { intensity: 1.8, threshold: 1.0, knee: 0.2, radius: 48, tint: "#ffffff" } }] },
            }],
          },
        ],
      });
      const bloomPng = await ctx.renderStill({ document: "timeline-opt-bloom.svml", destination: "exports/opt-bloom.png", frames: [0] });
      const bloomMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-opt-bloom.svml", destination: "exports/opt-bloom.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", smartRender: false } },
      }), "color.bloom-mp4");
      const near = pixelAt(bloomPng.pixels, w, 215, 90);
      const far = pixelAt(bloomPng.pixels, w, 235, 90);
      assert(near[0] > 45 && far[0] > 12 && near[0] > far[0] && pixelAt(bloomPng.pixels, w, 12, 90).every(v => v === 0),
        `color.bloom: near=${near} far=${far} subOut=${pixelAt(bloomPng.pixels, w, 12, 90)}`);
      assert(meanAbsRgbDiff(bloomPng.pixels, await decodeFrameRgb24(bloomMp4.resource.address, 0)) < 2.0, `color.bloom: MP4/PNG parity failed`);

      // 3b. Halation + container workingColorSpace CSC cancellation (sRGB=2 CSC, linear=0 CSC) + Tier-0 through CSC
      await ctx.writeTimeline("timeline-opt-hal.svml", {
        id: "opt-hal", name: "opt-hal", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "hc", kind: "present", source: "component", component: { package: "local/color-optics-src", symbol: "color-optics-src" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: { mode: 0 },
            picture: { frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 120, y: 50 }, processes: [{ id: "h0", operator: { package: "@hypit.color/color-fine", symbol: "halation" }, enabled: true, parameters: { intensity: 1.8, threshold: 1.0, radius: 40, redShift: 0.85 } }] },
          }],
        }],
      });
      const halPx = pixelAt((await ctx.renderStill({ document: "timeline-opt-hal.svml", destination: "exports/opt-hal.png", frames: [0] })).pixels, w, 216, 90);
      assert(halPx[0] > 55 && halPx[0] > halPx[2] + 45 && halPx[0] > halPx[1] + 25, `color.halation: spill=${halPx}`);

      const mkCscChain = (colorSpace) => ctx.buildNleProject({
        id: `csc-${colorSpace}`, name: `csc-${colorSpace}`, width: w, height: h, colorSpace,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "card", kind: "present", source: "component", component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 } },
            picture: {
              frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 120, y: 50 },
              processes: [
                { id: "pb", operator: { package: "@hypit.color/color-fine", symbol: "bloom" }, enabled: true, parameters: { intensity: 1.5, threshold: 0.5, radius: 24, tint: "#ffffff" } },
                { id: "ph", operator: { package: "@hypit.color/color-fine", symbol: "halation" }, enabled: true, parameters: { intensity: 2.5, threshold: 0.25, radius: 24, redShift: 0.9 } },
              ],
            },
          }],
        }],
      });
      const cscCount = async (cs) => {
        const comp = (await ctx.prepareProject(mkCscChain(cs), { pictureOnly: true }))
          .compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } }).document.compositor;
        return Object.values(comp.nodes).filter(n => n.kind === "color-space-convert").length;
      };
      assert((await cscCount("srgb")) === 2 && (await cscCount("linear-srgb")) === 0,
        `color.csc-cancel: expected srgb=2 linear=0 CSC nodes`);

      await ctx.writeTimeline("timeline-opt-csc-srgb.svml", { id: "csc-srgb", name: "csc-srgb", width: w, height: h, colorSpace: "srgb", pictureTracks: mkCscChain("srgb").compositions[0].picture.tracks });
      const cscSrgbPx = pixelAt((await ctx.renderStill({ document: "timeline-opt-csc-srgb.svml", destination: "exports/opt-csc-srgb.png", frames: [0] })).pixels, w, 212, 90);
      assert(cscSrgbPx[0] > 35 && cscSrgbPx[0] > cscSrgbPx[2] + 12, `color.csc-srgb: halo=${cscSrgbPx}`);

      // Tier-0 live override through CSC-wrapped bloom via real Studio draft session
      const sessCsc = await openNleStudioProductSession({ project: host, document: "timeline-opt-csc-srgb.svml", frameExecutor: renderRuntime.video, delivery });
      try {
        const prog = (await sessCsc.observe({ kind: "preview" })).value.programme;
        const st = await sessCsc.programme.state(prog.generation, 0);
        // Stateless update.json: LRU hit returns incremental diff; missing/evicted baseline returns full replace.
        const diffRes = await sessCsc.programme.update(prog.generation, prog.generation, 0, st.presentation.window, 0);
        assert(diffRes.update.replace !== true && diffRes.update.baseRevision === 0 && diffRes.update.revision === 1,
          `color.stateless-diff: expected incremental diff on LRU hit (got ${JSON.stringify(diffRes.update)})`);
        const replaceRes = await sessCsc.programme.update(
          prog.generation,
          "00000000-0000-0000-0000-000000000000",
          1,
          "999-1000",
          0,
        );
        assert(
          replaceRes.update.replace === true
            && replaceRes.update.baseRevision === 1
            && replaceRes.update.revision === 2
            && replaceRes.update.state.frameCount === st.state.frameCount,
          `color.stateless-replace: expected replace fallback on evicted baseline`,
        );
        const insp = (await sessCsc.observe({ kind: "inspector", item: "card" })).value;
        const bloomProc = insp.processes.find(p => p.id === "pb");
        const bloomSec = bloomProc?.sections.find(s => s.fields?.some(f => f.id === "intensity")) ?? bloomProc?.sections[0];
        assert(bloomSec !== undefined, `color.csc-tier0: missing bloom inspector section (processes=${insp.processes.map(p => p.id).join(",")})`);
        await sessCsc.draft({ kind: "begin", id: "csc-ov", expectedRevision: prog.revision });
        const dr = await sessCsc.draft({
          kind: "replace",
          id: "csc-ov",
          sequence: 1,
          edits: [{ kind: "inspector.edit", item: "card", section: bloomSec.id, field: "intensity", value: 0.5 }],
        });
        const ovRes = dr.liveOverrides;
        assert(ovRes?.overrides?.length === 1 && ovRes.overrides[0].kind === "shader" && Math.abs((ovRes.overrides[0].uniforms?.u_intensity ?? 0) - 0.5) < 1e-4,
          `color.csc-tier0: failed live override through CSC wrapper (got ${JSON.stringify(ovRes)})`);
        await sessCsc.draft({ kind: "cancel", id: "csc-ov" });
      } finally {
        await sessCsc.close?.();
      }

      // 3c. Emissive bloom through grade + transparent PNG export + 0.5x vs 1x logical density invariance
      await ctx.writeTimeline("timeline-opt-bloom-trans.svml", {
        id: "opt-bt", name: "opt-bt", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "bt", kind: "present", source: "component", component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 } },
            picture: {
              frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 120, y: 50 },
              processes: [
                { id: "b", operator: { package: "@hypit.color/color-fine", symbol: "bloom" }, enabled: true, parameters: { intensity: 1.6, threshold: 0.4, knee: 0.2, radius: 36, tint: "#ffffff" } },
                { id: "g", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 0.8 } } },
              ],
            },
          }],
        }],
      });
      const bt1x = await ctx.renderStill({ document: "timeline-opt-bloom-trans.svml", destination: "exports/opt-bt-1x.png", width: 320, height: 180, frames: [0], background: "transparent", alpha: "straight", decodeRgba: true });
      const btHalf = await ctx.renderStill({ document: "timeline-opt-bloom-trans.svml", destination: "exports/opt-bt-half.png", width: 160, height: 90, frames: [0], background: "transparent", alpha: "straight", decodeRgba: true });
      const px1xNear = pixelAt(bt1x.pixels, 320, 212, 90, 4);
      const px1xFar = pixelAt(bt1x.pixels, 320, 224, 90, 4);
      const pxHalfFar = pixelAt(btHalf.pixels, 160, 112, 45, 4);
      const premul1x = (px1xFar[0] * px1xFar[3]) / 255;
      const premulHalf = (pxHalfFar[0] * pxHalfFar[3]) / 255;
      assert(px1xNear[3] > 35 && (px1xNear[0] * px1xNear[3]) / 255 > 35 && Math.abs(premul1x - premulHalf) < 25,
        `color.bloom-density: near=${px1xNear} premul1x=${premul1x.toFixed(1)} premul0.5x=${premulHalf.toFixed(1)}`);

      // 3d. Linear spectral chromatic dispersion + zero opaque dark fringe over #ffffff background
      await ctx.writeTimeline("timeline-opt-chr.svml", {
        id: "opt-chr", name: "opt-chr", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "standard",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "ch", kind: "present", source: "component", component: { package: "local/color-optics-src", symbol: "color-optics-src" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: { mode: 2 },
            picture: { frame: { width: w, height: h, fit: "fill" }, processes: [{ id: "pc", operator: { package: "@hypit.motion/motion-fine", symbol: "chromatic" }, enabled: true, parameters: { offset: 16, angle: 0, intensity: 100 } }] },
          }],
        }],
      });
      const chrSt = await ctx.renderStill({ document: "timeline-opt-chr.svml", destination: "exports/opt-chr.png", frames: [0] });
      const dL = pixelAt(chrSt.pixels, w, 148, 90);
      const dR = pixelAt(chrSt.pixels, w, 172, 90);
      const dN = pixelAt(chrSt.pixels, w, 280, 90);
      assert(dL[0] > dL[2] + 45 && dR[2] > dR[0] + 45 && Math.abs(dN[0] - dN[1]) <= 2 && Math.abs(dN[1] - dN[2]) <= 2,
        `color.chromatic: L=${dL} R=${dR} flat=${dN}`);

      await ctx.writeTimeline("timeline-opt-chr-white.svml", {
        id: "opt-chr-w", name: "opt-chr-w", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "cw", kind: "present", source: "component", component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 } },
            picture: { frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 120, y: 50 }, processes: [{ id: "pc", operator: { package: "@hypit.motion/motion-fine", symbol: "chromatic" }, enabled: true, parameters: { offset: 16, angle: 0, intensity: 100 } }] },
          }],
        }],
      });
      const chrW = await ctx.renderStill({ document: "timeline-opt-chr-white.svml", destination: "exports/opt-chr-w.png", frames: [0], background: "#ffffff" });
      assert(Math.min(...pixelAt(chrW.pixels, w, 114, 90), ...pixelAt(chrW.pixels, w, 206, 90)) > 165,
        `color.chromatic-white: dark fringe detected L=${pixelAt(chrW.pixels, w, 114, 90)} R=${pixelAt(chrW.pixels, w, 206, 90)}`);
    } finally {
      await ctx.removeLocalComponent("color-optics-src", docs3);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS color.linear-optics-and-container-csc | bloom(outset+trans+0.5x/1x) + halation + csc(2/0+tier0) + chromatic(hdr+white) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("color.linear-optics-and-container-csc", wallMs, { frames: 12 });
  }

  // ---------------------------------------------------------------------------
  // 4. gamut-lut-data-and-transfer: 3D LUT floatToHalf carry, encoding:"data" +
  //    linear luma matte, Display P3 single gamut conversion, fused linear-to-srgb HDR,
  //    and PictureColorTransfer "linear"
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("color", "gamut-lut-data-and-transfer")) {
    const t0 = performance.now();
    const tmpDir = join(mediaDir, "color-hardening");
    await mkdir(tmpDir, { recursive: true });
    const whitePng = join(tmpDir, "white.png");
    const grayPng = join(tmpDir, "gray128.png");
    const p3Mp4 = join(tmpDir, "p3-green.mp4");
    const cubePath = join(tmpDir, "carry-04999.cube");

    await Promise.all([
      ffmpeg(["-f", "lavfi", "-i", `color=c=#ffffff:s=${w}x${h}:d=1`, "-frames:v", "1", whitePng]),
      ffmpeg(["-f", "lavfi", "-i", `color=c=#808080:s=${w}x${h}:d=1`, "-frames:v", "1", grayPng]),
      ffmpeg([
        "-f", "lavfi", "-i", `color=c=#80cc80:s=${w}x${h}:r=30:d=0.5`,
        "-vf", "format=rgb24,scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=color_primaries=smpte432:color_trc=iec61966-2-1:colorspace=bt709:range=tv",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0",
        "-movflags", "+faststart+write_colr", p3Mp4,
      ]),
      writeFile(cubePath, ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, () => "0.499900 0.499900 0.499900")].join("\n") + "\n", "utf8"),
    ]);

    const [whiteAsset, grayAsset, p3Asset, adoptedLut, grayLinAsset] = await Promise.all([
      ctx.adopt(whitePng, "image/png"),
      ctx.adopt(grayPng, "image/png"),
      ctx.adopt(p3Mp4, "video/mp4"),
      host.assets.adoptFile({ sourcePath: cubePath, targetPath: "assets/luts/carry-04999.cube", mediaType: "text/plain", overwrite: true }),
      ctx.adopt(grayPng, "image/png"),
    ]);
    const catLin = await host.assets.observe();
    await host.assets.editAsset({
      kind: "asset.reinterpret", asset: { path: grayLinAsset }, expectedGeneration: catLin.generation,
      patch: { colorPrimaries: "bt709", colorTransfer: "linear", colorMatrix: "rgb", colorRange: "full" },
    }, { assertUnused: async () => {} });

    await ctx.writeLocalComponent("color-data-probes", {
      "index.ts": [
        'import { defineComponent, definePackage, defineProcess, p } from "@hypit/sdk";',
        "const dataProbe = defineProcess({",
        '  id: "data-port-probe", title: "Data Port Probe", scopes: ["item"], processTiming: false, duration: 2,',
        '  props: { depth: p.picture({ label: "Depth Data", required: true, encoding: "data" }) },',
        '  render: () => ({ shader: { workingColorSpace: "linear-srgb", precision: "rgba16f", passes: [{ id: "p", inputs: { u_signal: "signal", u_depth: "depth" }, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let s = textureSampleLevel(u_signal, samp, in.uv, 0.0); let d = textureSampleLevel(u_depth, samp, in.uv, 0.0); return vec4<f32>(step(0.45, d.r) * step(d.r, 0.55), step(0.18, s.r) * step(s.r, 0.26), 0.0, 1.0); }` }] } }),',
        "});",
        "const hdrBands = defineComponent({",
        '  id: "hdr-bands", title: "HDR Bands", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        '  render: () => ({ region: { x: 0, y: 0, width: 320, height: 180 }, visual: { kind: "shader", shader: { workingColorSpace: "linear-srgb", precision: "rgba16f", passes: [{ id: "b", inputs: {}, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let v = select(4.0, 2.0, in.uv.x < 0.5); return vec4<f32>(v, v, v, 1.0); }` }] } } }),',
        "});",
        'export default definePackage({ package: "local/color-data-probes", entries: [dataProbe, hdrBands] });',
      ].join("\n"),
    });

    const docs4 = [
      "timeline-col-lut.svml", "timeline-col-data-srgb.svml", "timeline-col-data-lin.svml",
      "timeline-col-matte.svml", "timeline-col-p3.svml", "timeline-col-fused.svml", "timeline-col-lin-trc.svml",
    ];
    try {
      // 4a. 3D LUT floatToHalf carry (0.4999 -> ~128, NOT 64)
      await ctx.writeTimeline("timeline-col-lut.svml", {
        id: "col-lut", name: "col-lut", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c", whiteAsset, sec(0), sec(1, 10), {
            width: w, height: h,
            processes: [{ id: "pl", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { lut: { amount: 1 } } }, assets: { "grade.lut": adoptedLut.reference } }],
          })],
        }],
      });
      const lutPx = pixelAt((await ctx.renderStill({ document: "timeline-col-lut.svml", destination: "exports/col-lut.png", frames: [0] })).pixels, w, 160, 90);
      assert(lutPx[0] >= 124 && lutPx[0] <= 131, `color.lut-carry: expected ~128 (not 64), got ${lutPx}`);

      // 4b. Port encoding:"data" in sRGB & linear-srgb comps + linear-srgb luma matte
      for (const cs of ["srgb", "linear-srgb"]) {
        const doc = cs === "srgb" ? "timeline-col-data-srgb.svml" : "timeline-col-data-lin.svml";
        const proj = await ctx.writeTimeline(doc, {
          id: `col-data-${cs}`, name: `col-data-${cs}`, width: w, height: h, colorSpace: cs,
          pictureTracks: [{
            id: "v1", kind: "picture", enabled: true,
            items: [mediaItem("d", grayAsset, sec(0), sec(1, 10), {
              width: w, height: h,
              processes: [{
                id: "dp", operator: { package: "local/color-data-probes", symbol: "data-port-probe" }, enabled: true, parameters: {},
                pictureInputs: { depth: { source: "media", asset: { path: grayAsset }, sourceTime: linearMap(1, 10) } },
              }],
            })],
          }],
        });
        const comp = (await ctx.prepareProject(proj, { pictureOnly: true }))
          .compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } }).document.compositor;
        const probeNode = Object.values(comp.nodes).find(n => n.kind === "shader" && n.inputEncodings?.depth === "data");
        assert(probeNode !== undefined && comp.nodes[probeNode.inputs.depth]?.kind !== "color-space-convert",
          `color.encoding-data(${cs}): depth port was incorrectly wrapped in CSC`);
        const px = pixelAt((await ctx.renderStill({ document: doc, destination: `exports/col-data-${cs}.png`, frames: [0] })).pixels, w, 160, 90);
        assert(px[0] > 240 && px[1] > 240, `color.encoding-data(${cs}): expected R>240 G>240, got ${px}`);
      }

      await ctx.writeTimeline("timeline-col-matte.svml", {
        id: "col-matte", name: "col-matte", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("m", whiteAsset, sec(0), sec(1, 10), {
            width: w, height: h,
            processes: [{
              id: "pm", operator: { package: "@hypit.motion/motion-fine", symbol: "media-matte" }, enabled: true,
              parameters: { channel: "luma", invert: false, feather: 0, opacity: 100 },
              pictureInputs: { matte: { source: "media", asset: { path: grayAsset }, sourceTime: linearMap(1, 10) } },
            }],
          })],
        }],
      });
      const mattePx = pixelAt((await ctx.renderStill({ document: "timeline-col-matte.svml", destination: "exports/col-matte.png", frames: [0] })).pixels, w, 160, 90);
      assert(mattePx[0] >= 175 && mattePx[0] <= 200, `color.linear-matte: expected ~188, got ${mattePx}`);

      // 4c. 8-bit Display P3 H.264 single gamut conversion
      await ctx.writeTimeline("timeline-col-p3.svml", {
        id: "col-p3", name: "col-p3", width: w, height: h, colorSpace: "srgb",
        pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("p3", p3Asset, sec(0), sec(1, 2), { width: w, height: h })] }],
      });
      const p3Px = pixelAt((await ctx.renderStill({ document: "timeline-col-p3.svml", destination: "exports/col-p3.png", frames: [2] })).pixels, w, 160, 90);
      assert(p3Px[0] >= 84 && p3Px[0] <= 114 && p3Px[1] >= 195 && p3Px[1] <= 218, `color.display-p3: expected ~(99,207,118), got ${p3Px}`);

      // 4d. Fused linear-to-srgb(rgb-transfer) HDR exposure recovery
      await ctx.writeTimeline("timeline-col-fused.svml", {
        id: "col-fused", name: "col-fused", width: w, height: h, colorSpace: "srgb",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "hb", kind: "present", source: "component", component: { package: "local/color-data-probes", symbol: "hdr-bands" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: {},
            picture: { frame: { width: w, height: h, fit: "fill" }, processes: [{ id: "g", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: -2, shadows: 0.05 } } }] },
          }],
        }],
      });
      const fusedSt = await ctx.renderStill({ document: "timeline-col-fused.svml", destination: "exports/col-fused.png", frames: [0] });
      assert((fusedSt.res.execution.timings?.fusedColorTransferPasses ?? 0) >= 1, `color.fused-hdr: expected fusedColorTransferPasses>=1`);
      const fL = pixelAt(fusedSt.pixels, w, 80, 90);
      const fR = pixelAt(fusedSt.pixels, w, 240, 90);
      assert(fL[0] >= 170 && fL[0] <= 210 && fR[0] >= 240 && fR[0] - fL[0] > 40, `color.fused-hdr: L=${fL} R=${fR}`);

      // 4e. PictureColorTransfer "linear" non-gamma interpretation
      await ctx.writeTimeline("timeline-col-lin-trc.svml", {
        id: "col-lin-trc", name: "col-lin-trc", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("lt", grayLinAsset, sec(0), sec(1, 10), { width: w, height: h })] }],
      });
      const linPx = pixelAt((await ctx.renderStill({ document: "timeline-col-lin-trc.svml", destination: "exports/col-lin-trc.png", frames: [0] })).pixels, w, 160, 90);
      assert(linPx[0] >= 175 && linPx[0] <= 200, `color.linear-transfer: expected ~188, got ${linPx}`);
    } finally {
      await ctx.removeLocalComponent("color-data-probes", docs4);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS color.gamut-lut-data-and-transfer | lutCarry + dataPort/matte + displayP3 + fusedHdr + linearTrc | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("color.gamut-lut-data-and-transfer", wallMs, { frames: 7 });
  }

  // ---------------------------------------------------------------------------
  // 5. cinema-optics-and-signal-depth (R5.2):
  //    R5.2a: directional-blur, zoom-blur, anisotropic-bokeh, lens-distortion, anamorphic-flare
  //    R5.2b: film-gate-weave (pure temporal + deterministic seek), enhanced optical-morph
  //    R5.2c: <signal> inferno-encoded depth video (`asset.adopt` -> offline render + `inspect --at`)
  //           driving depth-fog, depth-grade (with 1px impulse despike), and anisotropic-bokeh rack focus
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("color", "cinema-optics-and-signal-depth")) {
    const t0 = performance.now();
    const { unlink } = await import("node:fs/promises");

    const meanHorizGradBox = (rgb, width, x0, y0, x1, y1) => {
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0 + 1; x < x1; x += 1) {
          const p0 = (y * width + (x - 1)) * 3;
          const p1 = (y * width + x) * 3;
          sum += Math.abs(rgb[p1] - rgb[p0]) + Math.abs(rgb[p1 + 1] - rgb[p0 + 1]) + Math.abs(rgb[p1 + 2] - rgb[p0 + 2]);
          count += 3;
        }
      }
      return sum / Math.max(count, 1);
    };

    const docs5 = [
      "timeline-r52-flare.svml", "timeline-r52-flare-zero.svml",
      "timeline-r52-dirblur.svml", "timeline-r52-dirblur-zero.svml",
      "timeline-r52-zoom.svml", "timeline-r52-lens.svml", "timeline-r52-lens-pass.svml",
      "timeline-r52-aniso2d.svml", "timeline-r52-weave.svml", "timeline-r52-weave-zero.svml",
      "timeline-r52-morph-zero.svml", "timeline-r52-morph-dissolve.svml",
      "timeline-r52-depth-fog.svml", "timeline-r52-depth-grade.svml", "timeline-r52-depth-bokeh.svml",
    ];

    // Synthesize 12-frame scene clip (foreground striped subject at left x=40..130, background striped building at right x=190..280)
    // and matching matplotlib inferno-encoded depth clip (matching measured `lucataco/depth-anything-video` output + deliberate 1px edge spike).
    const sceneRaw = join(mediaDir, "r52-scene.rgb");
    const sceneMp4 = join(mediaDir, "r52-scene.mp4");
    const depthRaw = join(mediaDir, "r52-depth-inferno.rgb");
    const depthMp4 = join(mediaDir, "r52-depth-inferno.mp4");
    const dotPng = join(mediaDir, "r52-dot.png");
    const stripePng = join(mediaDir, "r52-vstripe.png");
    const checkerPng = join(mediaDir, "r52-checker.png");

    await Promise.all([
      (async () => {
        await writeRgbSequence(sceneRaw, w, h, 12, (f, x, y) => {
          const shift = f * 2;
          // Foreground object (left): high-frequency vertical stripes so rack focus gradient is unmistakable
          if (x >= 40 + shift && x <= 128 + shift && y >= 40 && y <= 148) {
            const band = ((x - shift) >> 2) & 1;
            return band === 0 ? [220, 96, 64] : [132, 44, 28];
          }
          // Mid/far object (right): high-frequency stripes in neutral slate
          if (x >= 196 && x <= 284 && y >= 36 && y <= 144) {
            const band = (x >> 2) & 1;
            return band === 0 ? [185, 190, 198] : [72, 78, 88];
          }
          // Far sky/backdrop
          return [48, 72, 108];
        });
        await encodeRgbMp4({ rawPath: sceneRaw, outPath: sceneMp4, width: w, height: h, fps: 24, gop: 12, bframes: 0 });
      })(),
      (async () => {
        await writeRgbSequence(depthRaw, w, h, 12, (f, x, y) => {
          const shift = f * 2;
          // Foreground: inferno(0.85) ~ (247, 200, 48)
          if (x >= 40 + shift && x <= 128 + shift && y >= 40 && y <= 148) {
            return [247, 200, 48];
          }
          // Deliberate 1px upstream wrap-around impulse spike right above right building (y=35)
          if (y === 35 && x >= 196 && x <= 284) {
            return [247, 245, 216];
          }
          // Mid/far building: inferno(0.22) ~ (64, 10, 104)
          if (x >= 196 && x <= 284 && y >= 36 && y <= 144) {
            return [64, 10, 104];
          }
          // Far sky: inferno(0.0) ~ (0, 0, 4)
          return [0, 0, 4];
        });
        await encodeRgbMp4({ rawPath: depthRaw, outPath: depthMp4, width: w, height: h, fps: 24, gop: 12, bframes: 0 });
      })(),
      ffmpeg([
        "-f", "lavfi", "-i", `color=c=black:s=${w}x${h}:d=1,format=rgb24,geq=r='if(lt(hypot(X-160,Y-90),7),255,0)':g='if(lt(hypot(X-160,Y-90),7),255,0)':b='if(lt(hypot(X-160,Y-90),7),255,0)'`,
        "-frames:v", "1", dotPng,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", `color=c=black:s=${w}x${h}:d=1,format=rgb24,geq=r='if(between(X,154,166)*between(Y,40,140),240,16)':g='if(between(X,154,166)*between(Y,40,140),240,16)':b='if(between(X,154,166)*between(Y,40,140),240,16)'`,
        "-frames:v", "1", stripePng,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", `color=c=black:s=${w}x${h}:d=1,format=rgb24,geq=r='if(eq(mod(floor(X/16)+floor(Y/16),2),0),235,28)':g='if(eq(mod(floor(X/16)+floor(Y/16),2),0),235,28)':b='if(eq(mod(floor(X/16)+floor(Y/16),2),0),235,28)'`,
        "-frames:v", "1", checkerPng,
      ]),
    ]);

    const [sceneAsset, depthAsset, dotAsset, stripeAsset, checkerAsset] = await Promise.all([
      ctx.adopt(sceneMp4, "video/mp4"),
      ctx.adopt(depthMp4, "video/mp4"),
      ctx.adopt(dotPng, "image/png"),
      ctx.adopt(stripePng, "image/png"),
      ctx.adopt(checkerPng, "image/png"),
    ]);

    try {
      // 5a. Anamorphic Flare (horizontal blue streak + outset + bypassWhen at intensity=0)
      await ctx.writeTimeline("timeline-r52-flare.svml", {
        id: "r52-flare", name: "r52-flare", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("dot", dotAsset, 0, sec(1, 10), {
            frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 120, y: 50 },
            processes: [
              { id: "ex", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 2.5 } } },
              { id: "af", operator: { package: "@hypit.color/color-fine", symbol: "anamorphic-flare" }, enabled: true, parameters: { intensity: 2.2, threshold: 0.8, knee: 0.2, stretch: 180, verticalSpread: 2, angle: 0, tint: "#3388ff" } },
            ],
          })],
        }],
      });
      await ctx.writeTimeline("timeline-r52-flare-zero.svml", {
        id: "r52-flare-z", name: "r52-flare-z", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx",
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("dot", dotAsset, 0, sec(1, 10), {
            frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 120, y: 50 },
            processes: [
              { id: "ex", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 2.5 } } },
              { id: "af0", operator: { package: "@hypit.color/color-fine", symbol: "anamorphic-flare" }, enabled: true, parameters: { intensity: 0, threshold: 0.8, knee: 0.2, stretch: 180, verticalSpread: 2, angle: 0, tint: "#3388ff" } },
            ],
          })],
        }],
      });
      const [flareSt, flareZeroSt] = await Promise.all([
        ctx.renderStill({ document: "timeline-r52-flare.svml", destination: "exports/r52-flare.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-r52-flare-zero.svml", destination: "exports/r52-flare-zero.png", frames: [0] }),
      ]);
      // Outside the 80x80 item box horizontally (x=235, y=90) must carry blue anamorphic streak via outset, while far vertically (x=160, y=22) stays dark
      const flareOutH = pixelAt(flareSt.pixels, w, 235, 90);
      const flareOutV = pixelAt(flareSt.pixels, w, 160, 22);
      const flareZeroOutH = pixelAt(flareZeroSt.pixels, w, 235, 90);
      assert(flareOutH[2] > 28 && flareOutH[2] > flareOutH[0] + 10 && flareOutV[2] < 10 && flareZeroOutH[2] === 0,
        `r52.anamorphic-flare: outH=${flareOutH} outV=${flareOutV} zeroOutH=${flareZeroOutH}`);

      // 5b. Directional Blur (horizontal smear + bypassWhen at length=0)
      await ctx.writeTimeline("timeline-r52-dirblur.svml", {
        id: "r52-dirblur", name: "r52-dirblur", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("st", stripeAsset, 0, sec(1, 10), {
            frame: fullFrame(w, h),
            processes: [{ id: "db", operator: { package: "@hypit.motion/motion-fine", symbol: "directional-blur" }, enabled: true, parameters: { length: 48, angle: 0, samples: 21, edgeMode: "clamp-to-edge" } }],
          })],
        }],
      });
      await ctx.writeTimeline("timeline-r52-dirblur-zero.svml", {
        id: "r52-dirblur-z", name: "r52-dirblur-z", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("st", stripeAsset, 0, sec(1, 10), {
            frame: fullFrame(w, h),
            processes: [{ id: "db0", operator: { package: "@hypit.motion/motion-fine", symbol: "directional-blur" }, enabled: true, parameters: { length: 0, angle: 0, samples: 21, edgeMode: "clamp-to-edge" } }],
          })],
        }],
      });
      const [dirSt, dirZeroSt] = await Promise.all([
        ctx.renderStill({ document: "timeline-r52-dirblur.svml", destination: "exports/r52-dirblur.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-r52-dirblur-zero.svml", destination: "exports/r52-dirblur-zero.png", frames: [0] }),
      ]);
      const dirSide = pixelAt(dirSt.pixels, w, 178, 90);
      const dirAbove = pixelAt(dirSt.pixels, w, 160, 22);
      const dirZeroSide = pixelAt(dirZeroSt.pixels, w, 178, 90);
      assert(dirSide[0] > 45 && dirAbove[0] < 24 && dirZeroSide[0] < 24,
        `r52.directional-blur: side=${dirSide} above=${dirAbove} zeroSide=${dirZeroSide}`);

      // 5c. Zoom Blur (protected focal center stays sharper than streaked outer ring)
      await ctx.writeTimeline("timeline-r52-zoom.svml", {
        id: "r52-zoom", name: "r52-zoom", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("chk", checkerAsset, 0, sec(1, 10), {
            frame: fullFrame(w, h),
            processes: [{ id: "zb", operator: { package: "@hypit.motion/motion-fine", symbol: "zoom-blur" }, enabled: true, parameters: { amount: 75, centerX: 50, centerY: 50, focusRadius: 25, direction: "outward", samples: 21 } }],
          })],
        }],
      });
      const zoomSt = await ctx.renderStill({ document: "timeline-r52-zoom.svml", destination: "exports/r52-zoom.png", frames: [0] });
      const gZoomCenter = meanHorizGradBox(zoomSt.pixels, w, 144, 74, 176, 106);
      const gZoomEdge = meanHorizGradBox(zoomSt.pixels, w, 16, 74, 64, 106);
      assert(gZoomCenter > gZoomEdge * 1.45, `r52.zoom-blur: expected sharp center vs blurred edge (center=${gZoomCenter.toFixed(1)} edge=${gZoomEdge.toFixed(1)})`);

      // 5d. Lens Distortion (barrel curvature pulls corners inward leaving dark corners; static zero emits zero shaders)
      await ctx.writeTimeline("timeline-r52-lens.svml", {
        id: "r52-lens", name: "r52-lens", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "card", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#e88838", opacity: 1 } },
            picture: {
              frame: fullFrame(w, h),
              processes: [{ id: "ld", operator: { package: "@hypit.motion/motion-fine", symbol: "lens-distortion" }, enabled: true, parameters: { curvature: -70, edgeCurvature: 0, scale: 100, dispersion: 20, edgeMode: "transparent-border" } }],
            },
          }],
        }],
      });
      const lensPassProj = await ctx.writeTimeline("timeline-r52-lens-pass.svml", {
        id: "r52-lens-pass", name: "r52-lens-pass", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "card", kind: "present", source: "component",
            component: { package: "@hypit.elements/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#e88838", opacity: 1 } },
            picture: {
              frame: fullFrame(w, h),
              processes: [{ id: "ld0", operator: { package: "@hypit.motion/motion-fine", symbol: "lens-distortion" }, enabled: true, parameters: { curvature: 0, edgeCurvature: 0, scale: 100, dispersion: 0, edgeMode: "transparent-border" } }],
            },
          }],
        }],
      });
      const lensPassComp = (await ctx.prepareProject(lensPassProj, { pictureOnly: true }))
        .compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } }).document.compositor;
      assert(Object.values(lensPassComp.nodes).every(n => n.kind !== "shader"),
        `r52.lens-distortion: static identity must passthrough with zero shader nodes`);
      const lensSt = await ctx.renderStill({ document: "timeline-r52-lens.svml", destination: "exports/r52-lens.png", frames: [0] });
      const lensCorner = pixelAt(lensSt.pixels, w, 4, 4);
      const lensCenter = pixelAt(lensSt.pixels, w, 160, 90);
      assert(lensCorner[0] < 10 && lensCenter[0] > 200, `r52.lens-distortion: corner=${lensCorner} center=${lensCenter}`);

      // 5e. Anisotropic Bokeh 2D uniform oval shape (squeeze=3.0 => tall vertical oval on dot)
      await ctx.writeTimeline("timeline-r52-aniso2d.svml", {
        id: "r52-aniso2d", name: "r52-aniso2d", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("dot2", dotAsset, 0, sec(1, 10), {
            frame: fullFrame(w, h),
            processes: [{ id: "ab2", operator: { package: "@hypit.motion/motion-fine", symbol: "anisotropic-bokeh" }, enabled: true, parameters: { maxRadius: 20, squeeze: 3.0, bladeAngle: 0, blades: 6, highlightBoost: 1.0, samples: 48 } }],
          })],
        }],
      });
      const aniso2dSt = await ctx.renderStill({ document: "timeline-r52-aniso2d.svml", destination: "exports/r52-aniso2d.png", frames: [0] });
      const anisoVert = pixelAt(aniso2dSt.pixels, w, 160, 112);
      const anisoHoriz = pixelAt(aniso2dSt.pixels, w, 182, 90);
      assert(anisoVert[0] > 18 && anisoVert[0] > anisoHoriz[0] + 15,
        `r52.anisotropic-bokeh(2d): expected vertical oval > horizontal (v=${anisoVert} h=${anisoHoriz})`);

      // 5f. Film Gate Weave (deterministic pure-temporal frame displacement + zero-intensity bypass)
      await ctx.writeTimeline("timeline-r52-weave.svml", {
        id: "r52-weave", name: "r52-weave", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("chk-w", checkerAsset, 0, sec(1), {
            frame: fullFrame(w, h),
            processes: [{ id: "fw", operator: { package: "@hypit.motion/motion-fine", symbol: "film-gate-weave" }, enabled: true, parameters: { intensity: 100, amount: 8, rotation: 1.2, speed: 1.8, overscan: 2, seed: 42 } }],
          })],
        }],
      });
      await ctx.writeTimeline("timeline-r52-weave-zero.svml", {
        id: "r52-weave-z", name: "r52-weave-z", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("chk-w0", checkerAsset, 0, sec(1), {
            frame: fullFrame(w, h),
            processes: [{ id: "fw0", operator: { package: "@hypit.motion/motion-fine", symbol: "film-gate-weave" }, enabled: true, parameters: { intensity: 0, amount: 8, rotation: 1.2, speed: 1.8, overscan: 2, seed: 42 } }],
          })],
        }],
      });
      const [wF0, wF12a, wF12b, wZero] = await Promise.all([
        ctx.renderStill({ document: "timeline-r52-weave.svml", destination: "exports/r52-weave-f0.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-r52-weave.svml", destination: "exports/r52-weave-f12a.png", frames: [12] }),
        ctx.renderStill({ document: "timeline-r52-weave.svml", destination: "exports/r52-weave-f12b.png", frames: [12] }),
        ctx.renderStill({ document: "timeline-r52-weave-zero.svml", destination: "exports/r52-weave-zero.png", frames: [12] }),
      ]);
      const weaveDiff = meanAbsRgbDiff(wF0.pixels, wF12a.pixels);
      const weaveRepeat = meanAbsRgbDiff(wF12a.pixels, wF12b.pixels);
      const weaveBypassDiff = meanAbsRgbDiff(wZero.pixels, await decodeFrameRgb24(checkerPng, 0));
      assert(weaveDiff > 5 && weaveRepeat === 0 && weaveBypassDiff < 1.0,
        `r52.film-gate-weave: f0-vs-f12=${weaveDiff.toFixed(2)} repeat=${weaveRepeat.toFixed(3)} bypass=${weaveBypassDiff.toFixed(2)}`);

      // 5g. Optical Morph enhancement (warpStrength=0 degrades cleanly to linear cross-dissolve)
      const mkMorphItems = () => [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("m-a", stripeAsset, 0, sec(10, 30), { frame: fullFrame(w, h) }),
          mediaItem("m-b", checkerAsset, sec(10, 30), sec(10, 30), { frame: fullFrame(w, h) }),
        ],
      }];
      await ctx.writeTimeline("timeline-r52-morph-zero.svml", {
        id: "r52-morph-0", name: "r52-morph-0", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: mkMorphItems(),
        transitions: [{
          id: "tr-m0", outgoing: "m-a", incoming: "m-b", duration: sec(8, 30),
          operator: { package: "@hypit.motion/motion-fine", symbol: "optical-morph" },
          parameters: { easing: "linear", warpStrength: 0, cutFallback: "off", cutSensitivity: 50, occlusionFeather: 50 },
        }],
      });
      await ctx.writeTimeline("timeline-r52-morph-dissolve.svml", {
        id: "r52-morph-dis", name: "r52-morph-dis", width: w, height: h, colorSpace: "linear-srgb",
        pictureTracks: mkMorphItems(),
        transitions: [{
          id: "tr-dis", outgoing: "m-a", incoming: "m-b", duration: sec(8, 30),
          operator: { package: "@hypit.motion/motion-fine", symbol: "dissolve" },
          parameters: { easing: "linear" },
        }],
      });
      const [mZeroSt, mDisSt] = await Promise.all([
        ctx.renderStill({ document: "timeline-r52-morph-zero.svml", destination: "exports/r52-morph-0.png", frames: [10] }),
        ctx.renderStill({ document: "timeline-r52-morph-dissolve.svml", destination: "exports/r52-morph-dis.png", frames: [10] }),
      ]);
      const morphZeroMad = meanAbsRgbDiff(mZeroSt.pixels, mDisSt.pixels);
      assert(morphZeroMad < 1.5, `r52.optical-morph(warpStrength=0): expected dissolve parity MAD<1.5, got ${morphZeroMad.toFixed(2)}`);

      // 5h. <signal> inferno-encoded depth video (`asset.adopt` -> offline full render + `nle inspect --at`)
      const mkDepthTimeline = (id, proc) => ({
        id, name: id, width: w, height: h, colorSpace: "linear-srgb",
        signals: [{
          id: "sig-depth", enabled: true,
          items: [mediaItem("depth-clip", depthAsset, 0, sec(12, 24), { frame: fullFrame(w, h), sourceTime: linearMap(12, 24) })],
        }],
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("main-clip", sceneAsset, 0, sec(12, 24), { frame: fullFrame(w, h), sourceTime: linearMap(12, 24), processes: [proc] })],
        }],
      });

      const fogProj = await ctx.writeTimeline("timeline-r52-depth-fog.svml", mkDepthTimeline("r52-depth-fog", {
        id: "p-dfog", operator: { package: "@hypit.color/color-fine", symbol: "depth-fog" }, enabled: true,
        parameters: { depthEncoding: "auto", invertDepth: false, density: 85, startDepth: 25, endDepth: 95, falloff: "exponential", color: "#c8e0ff", heightFalloff: 0 },
        pictureInputs: { depthMap: { source: "signal", signal: "sig-depth" } },
      }));
      const gradeProj = await ctx.writeTimeline("timeline-r52-depth-grade.svml", mkDepthTimeline("r52-depth-grade", {
        id: "p-dgrade", operator: { package: "@hypit.color/color-fine", symbol: "depth-grade" }, enabled: true,
        parameters: {
          depthEncoding: "auto", invertDepth: false, splitDepth: 45, feather: 14, amount: 100,
          foreground: { exposure: 0.45, contrast: 0, saturation: 0, warmth: 35 },
          background: { exposure: -1.6, contrast: 0, saturation: -70, warmth: -45 },
        },
        pictureInputs: { depthMap: { source: "signal", signal: "sig-depth" } },
      }));
      const bokehProj = await ctx.writeTimeline("timeline-r52-depth-bokeh.svml", mkDepthTimeline("r52-depth-bokeh", {
        id: "p-dbokeh", operator: { package: "@hypit.motion/motion-fine", symbol: "anisotropic-bokeh" }, enabled: true,
        parameters: { depthEncoding: "auto", invertDepth: false, focusDepth: 85, focusRange: 14, maxRadius: 16, squeeze: 2.0, bladeAngle: 0, blades: 6, highlightBoost: 0.4, samples: 40 },
        animations: { focusDepth: { keyframes: [{ at: sec(0), value: 85 }, { at: sec(11, 24), value: 20 }] } },
        pictureInputs: { depthMap: { source: "signal", signal: "sig-depth" } },
      }));

      // Assert zero JS evaluators and raw `data` encoding (zero CSC wrapping on depthMap) across all three `<signal>` depth operators
      for (const [label, proj] of [["depth-fog", fogProj], ["depth-grade", gradeProj], ["anisotropic-bokeh", bokehProj]]) {
        const comp = (await ctx.prepareProject(proj, { pictureOnly: true }))
          .compilePicture({ frameRate: { numerator: 24, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } }).document.compositor;
        assert(comp.evaluators.length === 0, `r52.${label}: expected 0 JS evaluators, got ${comp.evaluators.length}`);
        const shaderNode = Object.values(comp.nodes).find(n => n.kind === "shader" && n.inputEncodings?.depthMap === "data");
        assert(shaderNode !== undefined && comp.nodes[shaderNode.inputs.depthMap]?.kind !== "color-space-convert",
          `r52.${label}: depthMap must remain raw data without CSC`);
      }

      // Full deterministic offline MP4 export on depth-fog + still captures on depth-grade & animated depth-bokeh
      const fogMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-r52-depth-fog.svml", destination: "exports/r52-depth-fog.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high" } },
      }), "r52.depth-fog-mp4");
      const [fogF6, gradeSt, bokehF0, bokehF11] = await Promise.all([
        decodeFrameRgb24(fogMp4.resource.address, 6),
        ctx.renderStill({ document: "timeline-r52-depth-grade.svml", destination: "exports/r52-depth-grade.png", frames: [6] }),
        ctx.renderStill({ document: "timeline-r52-depth-bokeh.svml", destination: "exports/r52-depth-bokeh-f0.png", frames: [0] }),
        ctx.renderStill({ document: "timeline-r52-depth-bokeh.svml", destination: "exports/r52-depth-bokeh-f11.png", frames: [11] }),
      ]);

      // depth-fog: far sky (160, 16) takes bright blue fog while foreground (96, 94 at f=6) stays warm red-orange
      const fogSky = pixelAt(fogF6, w, 160, 16);
      const fogFg = pixelAt(fogF6, w, 96, 94);
      assert(fogSky[2] > 185 && fogSky[0] > 140 && fogFg[0] > fogFg[2] + 55,
        `r52.depth-fog: sky=${fogSky} fg=${fogFg}`);

      // depth-grade: foreground stays bright warm, background dims sharply, AND 1px edge spike at y=35 above building is despiked (not bright foreground!)
      const grFg = regionMeanRgb(gradeSt.pixels, w, 68, 60, 118, 128);
      const grBg = regionMeanRgb(gradeSt.pixels, w, 210, 56, 268, 124);
      const grSpikeRow = regionMeanRgb(gradeSt.pixels, w, 206, 35, 274, 36);
      assert(grFg[0] > 165 && grBg[0] < 95 && grFg[0] > grBg[0] + 75 && grSpikeRow[0] < 75,
        `r52.depth-grade: fg=${grFg.map(v => v.toFixed(0))} bg=${grBg.map(v => v.toFixed(0))} spikeRow=${grSpikeRow.map(v => v.toFixed(0))}`);

      // anisotropic-bokeh rack focus on <signal> inferno depth track: f=0 sharp foreground / blurred background, f=11 sharp background / blurred foreground
      const abFg0 = meanHorizGradBox(bokehF0.pixels, w, 46, 52, 122, 136);
      const abBg0 = meanHorizGradBox(bokehF0.pixels, w, 204, 48, 276, 132);
      const abFg11 = meanHorizGradBox(bokehF11.pixels, w, 68, 52, 144, 136);
      const abBg11 = meanHorizGradBox(bokehF11.pixels, w, 204, 48, 276, 132);
      assert(abFg0 > 12 && abBg0 < 5 && abFg0 > abBg0 * 4 && abBg11 > 18 && abFg11 < 5 && abBg11 > abFg11 * 4,
        `r52.depth-bokeh: f0(fg=${abFg0.toFixed(1)} bg=${abBg0.toFixed(1)}) f11(fg=${abFg11.toFixed(1)} bg=${abBg11.toFixed(1)})`);

      // nle inspect --at geometric alignment on adopted <signal> depth timeline
      const sessDepth = await openNleStudioProductSession({ project: host, document: "timeline-r52-depth-fog.svml", frameExecutor: renderRuntime.video, delivery });
      try {
        const det = await sessDepth.inspectDetailed({ mode: "at", at: sec(6, 24) });
        const sb = det.picture.find(item => item.itemId === "main-clip")?.screenBounds;
        assert(sb !== undefined && Math.abs(sb.x) <= 1 && Math.abs(sb.y) <= 1 && Math.abs(sb.width - w) <= 1 && Math.abs(sb.height - h) <= 1,
          `r52.inspect-at: unexpected screenBounds=${JSON.stringify(sb)}`);
      } finally {
        await sessDepth.close?.();
      }
    } finally {
      for (const d of docs5) await unlink(join(ctx.projRoot, d)).catch(() => undefined);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS color.cinema-optics-and-signal-depth | flare+dirBlur+zoom+lens+anisoBokeh+weave+morph + infernoSignalDepth(fog+grade+rackFocus+inspectAt) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("color.cinema-optics-and-signal-depth", wallMs, { frames: 26 });
  }
}
