/**
 * Dimension 3 — `geometry`:
 * 2D/3D layout & leaves (official components, project-local ESM client bundles + hot reload,
 * NTSC captions), 2.5D/3D space perspective continuity & analytical depth AOV (bokeh rack focus,
 * translucent depth exclusion, nested depth-AOV shaders), hardware samplers/mipmaps/compute/velocity/
 * inputMargin/spatial.transform + WGSL fail-loud validation, and declarative zero-eval DAG invariants.
 */
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assert,
  computeRgbPsnr,
  decodeFrameRgb24,
  ffmpeg,
  fullFrame,
  linearMap,
  meanAbsRgbDiff,
  meanHorizGrad,
  mediaItem,
  pixelAt,
  regionMeanRgb,
  sec,
} from "./harness.mjs";

export const DIMENSION = {
  id: "geometry",
  title: "2D/3D Geometry, Leaves, Shaders, Compute, AOV & Declarative DAG",
  checks: [
    "leaves-and-client-bundle",
    "space3d-and-depth-aov",
    "shaders-compute-and-wgsl-guard",
    "declarative-dag-and-stack-fusion",
  ],
};

export async function runGeometryDimension(ctx) {
  const { pkgs, host, delivery, renderRuntime, mediaDir, projRoot, workDir, assets } = ctx;
  const {
    applyNleTransaction,
    assertPictureShaderProgram,
    collectFrameTemporalFootprint,
    diffPictureProgramState,
    editCaptionStyle,
    nleStudioNodeProductAdapter,
    openNleStudioProductSession,
    PictureCompilation,
    pictureElementId,
    preimageTemporalMap,
    prepareNleCompilation,
    sealLocalTemporalDomain,
    sealTemporalMap,
  } = pkgs;

  // ---------------------------------------------------------------------------
  // 1. leaves-and-client-bundle: Official SVG/Text/RankingBoard/PNG leaf caching,
  //    custom ESM client bundle + Studio HTTP CSP/CORS + hot reload, NTSC caption
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("geometry", "leaves-and-client-bundle")) {
    const t0 = performance.now();
    await ctx.ensureMedia("fmp4", "overlayPng");

    // 1a. Official components + static canvas leaf reuse
    const rOfficial = await ctx.runExportCase({
      name: "geometry-official-components",
      expectedFrames: 30,
      pictureTracks: [
        { id: "v1", kind: "picture", enabled: true, items: [mediaItem("c5v", assets.fmp4, 0, 1)] },
        {
          id: "img1", kind: "picture", enabled: true,
          items: [mediaItem("c5png", assets.overlayPng, 0, 1, { frame: { width: 240, height: 80, fit: "contain" }, transform: { x: 40, y: 40 } })],
        },
        {
          id: "stk1", kind: "picture", enabled: true,
          items: [{
            id: "logo1", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "hypit-logo" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
            picture: { frame: { width: 300, height: 95, fit: "contain" }, transform: { x: 40, y: 580 } },
          }],
        },
        {
          id: "shp1", kind: "picture", enabled: true,
          items: [{
            id: "shape1", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { kind: "capsule", fill: "#2244aa", stroke: "#ffffff", strokeWidth: 3 },
            picture: { frame: { width: 260, height: 80, fit: "contain" }, transform: { x: 960, y: 590 } },
          }],
        },
        {
          id: "txt1", kind: "picture", enabled: true,
          items: [{
            id: "text1", kind: "present", source: "component",
            component: { package: "@hypit.core/text-fine", symbol: "fine" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: {
              style: {
                typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 48, fontWeight: 700, lineHeight: 1.15, letterSpacingPx: 0, wordSpacingPx: 0 },
                paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
              },
              children: [{ kind: "text", id: "headline", text: "HYPIT ORTHOGONAL RENDER MATRIX" }],
              placement: { kind: "paragraph", align: "center" },
            },
            picture: { frame: { width: 800, height: 90, fit: "contain" }, transform: { x: 240, y: 40 } },
          }],
        },
        {
          id: "cmp1", kind: "picture", enabled: true,
          items: [{
            id: "board1", kind: "present", source: "component",
            component: { package: "@hypit/ranking-board", symbol: "tier-board" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: {},
            picture: { frame: { width: 420, height: 300, fit: "contain" }, transform: { x: 820, y: 150 }, opacity: 0.9 },
          }],
        },
      ],
      check: ({ exec }) => {
        ctx.enforceWebCodecsDecode("geometry.official-components", exec);
        const rast = exec.timings?.leafRasterizations ?? 0;
        assert(rast > 0 && rast <= 20, `geometry.official-components: expected static leaf cache 0<rast<=20, got ${rast}`);
      },
    });

    // 1b. Project-local ESM client bundle + adopted JSON asset + preview PSNR + Studio HTTP CSP/CORS + hot reload
    const wB = 640;
    const hB = 360;
    const fpsB = 30;
    const totalFramesB = 15;
    const barW = 120;
    const paletteSrc = join(mediaDir, "geometry-palette.json");
    await writeFile(paletteSrc, JSON.stringify({ accent: "#00ee66" }), "utf8");
    const adoptedPalette = await host.assets.adopt({ sourcePath: paletteSrc, mediaType: "application/json" });

    const makeSceneTs = (overrideColor) => [
      'import { computeSweepX } from "./helper.js";',
      "export async function prepare(_data: unknown, context: { resource: (name: string) => string }) {",
      '  const res = await fetch(context.resource("palette"));',
      "  return await res.json();",
      "}",
      "export default function createScene(",
      "  canvas: HTMLCanvasElement,",
      "  data: { bg: string },",
      "  context: { prepared?: { accent?: string } },",
      ") {",
      '  const ctx = canvas.getContext("2d")!;',
      overrideColor === undefined
        ? '  const accent = context.prepared?.accent ?? "#ff00ff";'
        : `  const accent = ${JSON.stringify(overrideColor)};`,
      "  return (time: { ticks: string; timeBase: { numerator: number; denominator: number } }) => {",
      "    const secVal = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;",
      "    ctx.fillStyle = data.bg;",
      "    ctx.fillRect(0, 0, canvas.width, canvas.height);",
      "    const x = computeSweepX(secVal, canvas.width);",
      "    ctx.fillStyle = accent;",
      `    ctx.fillRect(x, 60, ${barW}, canvas.height - 120);`,
      "  };",
      "}",
    ].join("\n");

    const compDir = await ctx.writeLocalComponent("bundle-demo", {
      "helper.ts": `export function computeSweepX(s: number, w: number): number { return Math.round(Math.min(1, Math.max(0, s / 0.5)) * (w - ${barW})); }\n`,
      "scene.ts": makeSceneTs(undefined),
      "index.ts": [
        'import { defineComponent, p } from "@hypit/sdk";',
        "export default defineComponent({",
        '  id: "bundle-demo", title: "Bundle Demo", timeline: "card",',
        '  sourceTime: () => ({ kind: "timed" }),',
        "  props: {",
        '    bg: p.color({ label: "Background", default: "#102040" }),',
        '    palette: p.asset({ label: "Palette", kinds: ["data"], required: true }),',
        "  },",
        "  render: ({ props, assets: compAssets, clientModule }) => {",
        "    const client = clientModule();",
        '    const palette = compAssets.palette.asDependency("palette");',
        "    return {",
        `      region: { x: 0, y: 0, width: ${wB}, height: ${hB} },`,
        "      visual: {",
        '        kind: "canvas", temporal: { mode: "pure" },',
        "        dependencies: [client.dependency, palette.dependency],",
        "        data: { bg: props.bg }, prepare: client.prepare, setup: client.setup,",
        "      },",
        "    };",
        "  },",
        "});",
      ].join("\n"),
    });

    const docBundle = "timeline-geometry-bundle.svml";
    let sessionB;
    let serverB;
    try {
      const bundlePath = host.components.clientBundle?.("local/bundle-demo");
      assert(typeof bundlePath === "string" && bundlePath.endsWith("client.mjs"),
        `geometry.bundle: expected clientBundle ending in client.mjs, got ${String(bundlePath)}`);

      const projB = await ctx.writeTimeline(docBundle, {
        id: "geometry-bundle", name: "geometry-bundle", width: wB, height: hB,
        pictureTracks: [{
          id: "t-bundle", kind: "picture", enabled: true,
          items: [{
            id: "bundle-item", kind: "present", source: "component",
            component: { package: "local/bundle-demo", symbol: "bundle-demo" },
            start: sec(0), duration: sec(totalFramesB, fpsB), enabled: true, sourceTime: linearMap(totalFramesB, fpsB),
            parameters: { bg: "#102040" },
            assets: { palette: adoptedPalette.reference },
            picture: { frame: { width: wB, height: hB, fit: "fill" } },
          }],
        }],
      });

      const expRes = await ctx.awaitDelivery(await delivery.start({
        document: docBundle, destination: "exports/geometry-bundle.mp4",
        profile: { picture: { width: wB, height: hB, frameRate: { numerator: fpsB, denominator: 1 }, background: "#000000", quality: "standard" } },
      }), "geometry.bundle");
      const [f0Rgb, f12Rgb] = await Promise.all([
        decodeFrameRgb24(expRes.resource.address, 0),
        decodeFrameRgb24(expRes.resource.address, 12),
      ]);
      const xA = 60;
      const xB = Math.round((12 / 15) * (wB - barW)) + 60;
      const f0L = pixelAt(f0Rgb, wB, xA, 180);
      const f0R = pixelAt(f0Rgb, wB, xB, 180);
      const f12L = pixelAt(f12Rgb, wB, xA, 180);
      const f12R = pixelAt(f12Rgb, wB, xB, 180);
      assert(f0L[1] > 180 && f0L[0] < 45 && f0R[2] > 40 && f0R[1] < 60, `geometry.bundle f0 mismatch: L=${f0L} R=${f0R}`);
      assert(f12L[2] > 40 && f12L[1] < 60 && f12R[1] > 180 && f12R[0] < 45, `geometry.bundle f12 mismatch: L=${f12L} R=${f12R}`);

      // Preview capture parity >= 35 dB
      const compB = await prepareNleCompilation({ host, document: docBundle, snapshot: projB, composition: projB.compositions[0].id, pictureOnly: true });
      const prevProg = compB.compilePicture({
        frameRate: { numerator: fpsB, denominator: 1 }, frames: [0, 12],
        canvas: { width: wB, height: hB, background: "#000000", alpha: "opaque" }, quality: "standard",
      });
      const prevCap = await renderRuntime.video.openCapture({ program: prevProg, picture: { alpha: "opaque", matte: "#000000" } });
      let png0;
      let png12;
      try {
        [png0, png12] = await prevCap.captureFrames([0, 12]);
      } finally {
        await prevCap.close();
      }
      const p0File = join(workDir, "geom-prev-0.png");
      const p12File = join(workDir, "geom-prev-12.png");
      await Promise.all([writeFile(p0File, png0), writeFile(p12File, png12)]);
      const [prevRgb0, prevRgb12] = await Promise.all([decodeFrameRgb24(p0File, 0), decodeFrameRgb24(p12File, 0)]);
      const psnr0 = computeRgbPsnr(f0Rgb, prevRgb0);
      const psnr12 = computeRgbPsnr(f12Rgb, prevRgb12);
      assert(psnr0 >= 35 && psnr12 >= 35, `geometry.bundle PSNR mismatch: f0=${psnr0}dB f12=${psnr12}dB`);

      // Studio HTTP preview adapter CSP/CORS + hot reload
      sessionB = await openNleStudioProductSession({ project: host, document: docBundle, frameExecutor: renderRuntime.video, delivery });
      serverB = createServer((req, res) => {
        const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${serverB.address().port}`);
        const ac = new AbortController();
        res.once("close", () => ac.abort());
        void nleStudioNodeProductAdapter.handle({
          request: req, response: res, session: sessionB, pathname: parsedUrl.pathname, url: parsedUrl, signal: ac.signal,
        }).then(handled => { if (!handled && !res.writableEnded) res.writeHead(404).end(); }, err => { if (!res.writableEnded) res.writeHead(500).end(String(err)); });
      });
      await new Promise(r => serverB.listen(0, "127.0.0.1", r));
      const baseUrl = `http://127.0.0.1:${serverB.address().port}`;
      const gen1 = (await sessionB.observe({ kind: "preview" })).value.programme?.generation;
      assert(typeof gen1 === "string" && gen1.length > 0, `geometry.bundle: missing generation`);

      const stateRes = await fetch(`${baseUrl}/api/programme/${gen1}/state.json?frame=0`);
      assert(stateRes.status === 200, `geometry.bundle: state.json status ${stateRes.status}`);
      const stateText = await stateRes.text();
      assert(JSON.parse(stateText).state?.document?.compositor?.root, `geometry.bundle: missing compositor root`);

      const workerRes = await fetch(`${baseUrl}/api/programme-runtime/picture-worker.js`);
      assert(workerRes.status === 200, `geometry.bundle: worker js status ${workerRes.status}`);
      assert((workerRes.headers.get("content-type") ?? "").includes("text/javascript"), `geometry.bundle: bad worker content-type`);
      const workerCsp = workerRes.headers.get("content-security-policy") ?? "";
      assert(
        workerCsp.includes(`script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' ${baseUrl}/api/programme-assets/`)
        && workerCsp.includes(`${baseUrl}/api/programme-runtime/`),
        `geometry.bundle: unexpected worker CSP ${workerCsp}`,
      );
      const workerBody = await workerRes.text();
      assert(workerBody.length > 10_000 && !workerBody.includes("naga_bg.wasm"), `geometry.bundle: worker body invalid or leaked wasm`);

      const webgl2Res = await fetch(`${baseUrl}/api/programme-runtime/picture-webgl2-backend.js`);
      assert(webgl2Res.status === 200 && (webgl2Res.headers.get("content-type") ?? "").includes("text/javascript"),
        `geometry.bundle: lazy webgl2 backend route failed (${webgl2Res.status})`);
      assert((await webgl2Res.text()).includes("naga_bg.wasm"), `geometry.bundle: lazy webgl2 chunk missing naga_bg.wasm reference`);

      const wasmRes = await fetch(`${baseUrl}/api/programme-runtime/naga_bg.wasm`);
      assert(wasmRes.status === 200 && (wasmRes.headers.get("content-type") ?? "").includes("application/wasm"),
        `geometry.bundle: naga_bg.wasm route failed (${wasmRes.status})`);
      assert((await wasmRes.arrayBuffer()).byteLength > 100_000, `geometry.bundle: naga_bg.wasm unexpectedly small`);

      const hashes = [...new Set([...stateText.matchAll(/\.\.\/\.\.\/programme-assets\/([a-f0-9]{64})/gu)].map(m => m[1]))];
      assert(hashes.length >= 2, `geometry.bundle: expected >=2 asset hashes, got ${hashes.length}`);
      let sawJs = false;
      let sawJson = false;
      for (const h of hashes) {
        const aRes = await fetch(`${baseUrl}/api/programme-assets/${h}`);
        assert(aRes.status === 200 && aRes.headers.get("access-control-allow-origin") === "*",
          `geometry.bundle: asset ${h} bad status/CORS`);
        const ct = aRes.headers.get("content-type") ?? "";
        const body = await aRes.text();
        if (ct.includes("javascript") && body.includes("computeSweepX")) sawJs = true;
        if (ct.includes("json") && body.includes("#00ee66")) sawJson = true;
      }
      assert(sawJs && sawJson, `geometry.bundle: expected both bundled JS and JSON asset served (js=${sawJs}, json=${sawJson})`);

      // Hot-reload scene.ts -> red accent
      await writeFile(join(compDir, "scene.ts"), makeSceneTs("#ff2020"), "utf8");
      await host.components.refresh();
      assert(host.components.diagnostics().length === 0, `geometry.bundle hot-reload diags`);
      const gen2 = (await sessionB.observe({ kind: "preview" })).value.programme?.generation;
      assert(gen2 !== gen1, `geometry.bundle: hot-reload did not bump generation (${gen1})`);
      const editedRes = await ctx.awaitDelivery(await delivery.start({
        document: docBundle, destination: "exports/geometry-bundle-edited.mp4",
        profile: { picture: { width: wB, height: hB, frameRate: { numerator: fpsB, denominator: 1 }, background: "#000000", quality: "standard" } },
      }), "geometry.bundle-edited");
      const editedPx = pixelAt(await decodeFrameRgb24(editedRes.resource.address, 0), wB, xA, 180);
      assert(editedPx[0] > 200 && editedPx[1] < 60 && editedPx[2] < 60, `geometry.bundle hot-reload expected red, got ${editedPx}`);
    } finally {
      if (serverB) await new Promise(r => serverB.close(r));
      await sessionB?.close?.();
      await ctx.removeLocalComponent("bundle-demo", [docBundle]);
    }

    // 1c. NTSC caption rational motionRate normalization & export
    const baseCapStyle = {
      typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 42, fontWeight: 800, lineHeight: 1.2 },
      color: "#ffffff",
      activeBox: { mode: "current", continuity: "isolated", background: "#ffd54a", paddingX: 10, paddingY: 6, borderRadius: 8 },
      karaoke: { mode: "current", transition: "step", activeColor: "#0b0f19" },
      atom: { reveal: "all", enter: "pop", exit: "none", enterFrames: 3, exitFrames: 0 },
      activeResponse: { kind: "scale", scale: 1.15, frames: 4 },
    };
    const ntscStyle = editCaptionStyle({ kind: "motion-rate.set", value: { numerator: 30000, denominator: 1001 } }, baseCapStyle, "cap");
    const ntscFromFloat = editCaptionStyle({ kind: "motion-rate.set", value: 29.97 }, ntscStyle, "cap");
    assert(
      ntscStyle.motionRate?.numerator === 30000 && ntscStyle.motionRate?.denominator === 1001
      && ntscFromFloat.motionRate?.numerator === 30000 && ntscFromFloat.motionRate?.denominator === 1001,
      `geometry.caption: expected rational motionRate 30000/1001`,
    );
    const capDur = sec(20020, 30000);
    const capCut = sec(10010, 30000);
    await ctx.writeTimeline("timeline-geometry-caption.svml", {
      id: "geometry-caption", name: "geometry-caption", width: 320, height: 180,
      pictureTracks: [{
        id: "v-cap", kind: "picture", enabled: true,
        items: [{
          id: "ntsc-cap", kind: "present", source: "component",
          component: { package: "@hypit.core/text-fine", symbol: "caption" },
          start: sec(0), duration: capDur, enabled: true,
          sourceTime: { pieces: [{ target: { start: sec(0), end: capDur }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } }] },
          parameters: {
            caption: {
              parts: [{ text: "ALPHA", segment: "w1" }, { text: " " }, { text: "BETA", segment: "w2" }],
              timings: { w1: { start: sec(0), end: capCut }, w2: { start: capCut, end: capDur } },
            },
            style: ntscStyle,
          },
          picture: { frame: fullFrame(320, 180) },
        }],
      }],
    });
    const capRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-geometry-caption.svml", destination: "exports/geometry-caption.mp4",
      profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30000, denominator: 1001 }, background: "#0b1020", quality: "standard" } },
    }), "geometry.caption");
    const [capF5, capF15] = await Promise.all([decodeFrameRgb24(capRes.resource.address, 5), decodeFrameRgb24(capRes.resource.address, 15)]);
    const countBright = (buf) => { let c = 0; for (let i = 0; i < buf.length; i += 3) if (buf[i] > 180 || buf[i + 1] > 180) c += 1; return c; };
    assert(countBright(capF5) > 100 && countBright(capF15) > 100 && meanAbsRgbDiff(capF5, capF15) > 1.0,
      `geometry.caption: expected visible changing NTSC captions`);

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS geometry.leaves-and-client-bundle | official(rast=${rOfficial.exec.timings?.leafRasterizations ?? 0}) + bundle(csp+cors+hotReload) + ntscCaption | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("geometry.leaves-and-client-bundle", wallMs, {
      frames: 80,
      leafRast: rOfficial.exec.timings?.leafRasterizations ?? 0,
    });
  }

  // ---------------------------------------------------------------------------
  // 2. space3d-and-depth-aov: z=-1/0/+1 perspective continuity + Stage-1 bounds,
  //    3D depth AOV bokeh rack focus, translucent exclusion, nested depth-AOV shaders
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("geometry", "space3d-and-depth-aov")) {
    const t0 = performance.now();
    const w = 320;
    const h = 180;
    const tmpDir = join(mediaDir, "geometry-3d");
    await mkdir(tmpDir, { recursive: true });
    const redPng = join(tmpDir, "red-100.png");
    await ffmpeg(["-f", "lavfi", "-i", "color=c=#ff3030:s=100x100:d=1", "-frames:v", "1", redPng]);
    const redAsset = await ctx.adopt(redPng, "image/png");

    // 2a. Canvas-centered 3D perspective continuity across z = -1 -> 0 -> +1 + Stage-1 screenBounds parity
    const docPersp = "timeline-geometry-persp.svml";
    await ctx.writeTimeline(docPersp, {
      id: "geometry-persp", name: "geometry-persp", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("card3d", redAsset, sec(0), sec(3, 30), {
          frame: { width: 100, height: 100, fit: "fill" },
          transform: { x: 20, y: 40, rotationY: 42, perspective: 500, z: 0 },
          animations: { z: { keyframes: [{ at: sec(0), value: -1 }, { at: sec(1, 30), value: 0 }, { at: sec(2, 30), value: 1 }] } },
        })],
      }],
    });
    const perspRes = await ctx.awaitDelivery(await delivery.start({
      document: docPersp, destination: "exports/geometry-persp.mp4",
      profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
    }), "geometry.persp");
    const findRedBox = (rgb) => {
      let minX = w, maxX = -1, minY = h, maxY = -1;
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const [r, g, b] = pixelAt(rgb, w, x, y);
          if (r > 120 && g < 80 && b < 80) {
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
          }
        }
      }
      return { minX, maxX, minY, maxY };
    };
    const [bM1, bZ0, bP1] = await Promise.all([0, 1, 2].map(async f => findRedBox(await decodeFrameRgb24(perspRes.resource.address, f))));
    assert(bM1.maxX > bM1.minX && bZ0.maxX > bZ0.minX && bP1.maxX > bP1.minX, `geometry.persp: missing visible card`);
    const jump = Math.max(
      Math.abs(bZ0.minX - bM1.minX), Math.abs(bZ0.maxX - bM1.maxX),
      Math.abs(bP1.minX - bZ0.minX), Math.abs(bP1.maxX - bZ0.maxX),
    );
    assert(jump <= 3, `geometry.persp: z=0 discontinuity jump=${jump}px`);

    const sessPersp = await openNleStudioProductSession({ project: host, document: docPersp, frameExecutor: renderRuntime.video, delivery });
    try {
      const det = await sessPersp.inspectDetailed({ mode: "at", at: sec(1, 30) });
      const sb = det.picture[0]?.screenBounds;
      assert(sb !== undefined, `geometry.persp: missing Stage-1 screenBounds`);
      const layoutErr = Math.max(
        Math.abs(sb.x - bZ0.minX), Math.abs(sb.y - bZ0.minY),
        Math.abs(sb.x + sb.width - (bZ0.maxX + 1)), Math.abs(sb.y + sb.height - (bZ0.maxY + 1)),
      );
      assert(layoutErr <= 4, `geometry.persp: Stage-1 layout parity err=${layoutErr.toFixed(1)}px`);
    } finally {
      await sessPersp.close?.();
    }

    // 2b. Analytical 3D depth AOV + bokeh rack focus + plain space zero float16 + 2D fallback + translucent exclusion + nested depth AOV
    await ctx.writeLocalComponent("geom-3d-probes", {
      "index.ts": [
        'import { defineComponent, definePackage, defineProcess, p } from "@hypit/sdk";',
        "const checker = defineComponent({",
        '  id: "checker", title: "Checker", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        '  props: { tint: p.number({ label: "Tint", default: 0, min: 0, max: 1 }) },',
        "  render: ({ props }) => ({",
        "    region: { x: 0, y: 0, width: 160, height: 160 },",
        "    visual: { kind: \"shader\", shader: { uniforms: { u_tint: props.tint }, passes: [{ id: \"chk\", inputs: {}, fragment: `",
        "struct Params { u_tint: f32 };",
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  let cell = vec2<i32>(floor(in.uv * 24.0));",
        "  let odd = ((cell.x + cell.y) & 1) == 1;",
        "  let cA = select(vec3<f32>(0.96, 0.96, 0.96), vec3<f32>(0.95, 0.78, 0.25), u.u_tint > 0.5);",
        "  return vec4<f32>(select(vec3<f32>(0.05, 0.07, 0.12), cA, odd), 1.0);",
        "}` }] } },",
        "  }),",
        "});",
        "const depthProbe = defineProcess({",
        '  id: "depth-probe", title: "Depth Probe", scopes: ["item", "adjust"], processTiming: false, duration: 2,',
        "  props: { channel: p.number({ default: 0, min: 0, max: 1 }) },",
        "  render: ({ props }) => ({",
        "    shader: {",
        '      spatial: { includeReference: true }, aovInputs: { depth: { kind: "depth", input: "signal" } },',
        "      uniforms: { u_ch: props.channel },",
        '      passes: [{ id: "main", inputs: { u_sig: "signal", u_depth: "depth" }, fragment: `',
        "struct Params { u_ch: f32, };",
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  let c = textureSampleLevel(u_sig, samp, in.uv, 0.0);",
        "  let d = textureSampleLevel(u_depth, samp, in.uv, 0.0);",
        "  let hasDepth = select(0.0, 1.0, d.z >= 0.5 && d.x > 0.01);",
        "  let r = select(c.r, max(c.r, hasDepth), u.u_ch < 0.5);",
        "  let g = select(c.g, max(c.g, hasDepth), u.u_ch >= 0.5);",
        "  return vec4<f32>(r, g, c.b, 1.0);",
        "}` }],",
        "    },",
        "  }),",
        "});",
        "const solid3d = defineComponent({",
        '  id: "solid-3d", title: "Solid 3D", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  render: () => ({",
        "    region: { x: 0, y: 0, width: 160, height: 100 },",
        '    visual: { kind: "shader", shader: { passes: [{ id: "m", inputs: {}, fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.85, 1.0); }" }] } },',
        "  }),",
        "});",
        'export default definePackage({ package: "local/geom-3d-probes", entries: [checker, depthProbe, solid3d] });',
      ].join("\n"),
    });

    const docs3d = [
      docPersp, "timeline-geom-bokeh.svml", "timeline-geom-space-plain.svml",
      "timeline-geom-bokeh-2d.svml", "timeline-geom-trans3d.svml", "timeline-geom-nested-depth.svml",
    ];
    try {
      const spaceLayer = {
        id: "sp1", kind: "space", enabled: true,
        tracks: [
          {
            id: "far", kind: "picture", enabled: true,
            items: [{
              id: "far-card", kind: "present", source: "component",
              component: { package: "local/geom-3d-probes", symbol: "checker" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { tint: 1 },
              picture: { frame: { width: 180, height: 180, fit: "fill" }, transform: { x: 210, y: 0, z: -800 } },
            }],
          },
          {
            id: "near", kind: "picture", enabled: true,
            items: [{
              id: "near-card", kind: "present", source: "component",
              component: { package: "local/geom-3d-probes", symbol: "checker" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { tint: 0 },
              picture: { frame: { width: 80, height: 80, fit: "fill" }, transform: { x: 60, y: 50, z: 400 } },
            }],
          },
        ],
      };

      await ctx.writeTimeline("timeline-geom-bokeh.svml", {
        id: "geom-bokeh", name: "geom-bokeh", width: w, height: h,
        pictureTracks: [{
          id: "stk-bokeh", kind: "stack", isolate: true, enabled: true,
          processes: [{
            id: "p-bokeh", operator: { package: "@hypit.core/motion-fine", symbol: "bokeh-blur" }, enabled: true,
            parameters: { focusDistance: 800, focusRange: 140, maxRadius: 16, highlightBoost: 0.3, samples: 40 },
            animations: { focusDistance: { keyframes: [{ at: sec(0), value: 800 }, { at: sec(1), value: 2000 }] } },
          }],
          tracks: [spaceLayer],
        }],
      });
      const bokehF0 = await ctx.renderStill({ document: "timeline-geom-bokeh.svml", destination: "exports/geom-bokeh-f0.png", frames: [0] });
      const bokehF29 = await ctx.renderStill({ document: "timeline-geom-bokeh.svml", destination: "exports/geom-bokeh-f29.png", frames: [29] });
      assert((bokehF0.res.execution.timings?.float16Surfaces ?? 0) > 0, `geometry.bokeh: expected float16Surfaces > 0 for depth AOV`);
      const gNear0 = meanHorizGrad(bokehF0.pixels, w, 28, 48, 112, 132);
      const gFar0 = meanHorizGrad(bokehF0.pixels, w, 208, 52, 280, 128);
      const gNear29 = meanHorizGrad(bokehF29.pixels, w, 28, 48, 112, 132);
      const gFar29 = meanHorizGrad(bokehF29.pixels, w, 208, 52, 280, 128);
      assert(gNear0 > 25 && gFar0 < 16 && gNear0 > gFar0 * 4, `geometry.bokeh f0 focus=near failed: near=${gNear0.toFixed(1)} far=${gFar0.toFixed(1)}`);
      assert(gFar29 > 25 && gNear29 < 16 && gFar29 > gNear29 * 4, `geometry.bokeh f29 focus=far failed: near=${gNear29.toFixed(1)} far=${gFar29.toFixed(1)}`);

      // Plain <space> allocates zero float16 depth surfaces; 2D bokeh blurs uniformly
      await ctx.writeTimeline("timeline-geom-space-plain.svml", {
        id: "geom-space-plain", name: "geom-space-plain", width: w, height: h, pictureTracks: [spaceLayer],
      });
      const plainSp = await ctx.renderStill({ document: "timeline-geom-space-plain.svml", destination: "exports/geom-space-plain.png", frames: [0] });
      assert((plainSp.res.execution.timings?.float16Surfaces ?? 0) === 0, `geometry.space-plain: unexpected float16Surfaces=${plainSp.res.execution.timings?.float16Surfaces}`);
      assert(meanHorizGrad(plainSp.pixels, w, 28, 48, 112, 132) > 25 && meanHorizGrad(plainSp.pixels, w, 208, 52, 280, 128) > 25,
        `geometry.space-plain: expected both cards sharp`);

      await ctx.writeTimeline("timeline-geom-bokeh-2d.svml", {
        id: "geom-bokeh-2d", name: "geom-bokeh-2d", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "c2d", kind: "present", source: "component",
            component: { package: "local/geom-3d-probes", symbol: "checker" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: { tint: 0 },
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              processes: [{
                id: "b2d", operator: { package: "@hypit.core/motion-fine", symbol: "bokeh-blur" }, enabled: true,
                parameters: { focusDistance: 800, focusRange: 100, maxRadius: 16, highlightBoost: 0, samples: 36 },
              }],
            },
          }],
        }],
      });
      const bokeh2d = await ctx.renderStill({ document: "timeline-geom-bokeh-2d.svml", destination: "exports/geom-bokeh-2d.png", frames: [1] });
      assert(meanHorizGrad(bokeh2d.pixels, w, 40, 30, 280, 150) < 18, `geometry.bokeh-2d: expected uniform blur`);

      // Translucent 3D card depth exclusion (checkerboard stays sharp behind 0.25-opacity cyan glass)
      await ctx.writeTimeline("timeline-geom-trans3d.svml", {
        id: "geom-trans3d", name: "geom-trans3d", width: w, height: h,
        pictureTracks: [{
          id: "stk-t", kind: "stack", isolate: true, enabled: true,
          processes: [{
            id: "pb", operator: { package: "@hypit.core/motion-fine", symbol: "bokeh-blur" }, enabled: true,
            parameters: { focusDistance: 1200, focusRange: 100, maxRadius: 16, highlightBoost: 0, samples: 36 },
          }],
          tracks: [{
            id: "sp-t", kind: "space", enabled: true,
            tracks: [
              {
                id: "bg", kind: "picture", enabled: true,
                items: [{
                  id: "chk-bg", kind: "present", source: "component",
                  component: { package: "local/geom-3d-probes", symbol: "checker" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: { tint: 0 },
                  picture: { frame: { width: 180, height: 180, fit: "fill" }, transform: { x: 70, y: 0, z: 0 } },
                }],
              },
              {
                id: "glass", kind: "picture", enabled: true,
                items: [{
                  id: "cyan-glass", kind: "present", source: "component",
                  component: { package: "@hypit.core/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                  parameters: { kind: "rectangle", fill: { color: "#22d3ee", opacity: 1 }, stroke: { width: 0 } },
                  picture: { frame: { width: 140, height: 140, fit: "fill" }, transform: { x: 90, y: 20, z: 500 }, opacity: 0.25 },
                }],
              },
            ],
          }],
        }],
      });
      const trans3d = await ctx.renderStill({ document: "timeline-geom-trans3d.svml", destination: "exports/geom-trans3d.png", frames: [0] });
      const transGrad = meanHorizGrad(trans3d.pixels, w, 100, 30, 220, 150);
      const transRgb = regionMeanRgb(trans3d.pixels, w, 110, 40, 210, 140);
      assert(transGrad > 18 && transRgb[2] > transRgb[0] + 12,
        `geometry.trans3d: expected sharp bg (grad=${transGrad.toFixed(1)}) + cyan tint (${transRgb.map(v => v.toFixed(0))})`);

      // Nested depth-AOV shaders stacked over the same <space>
      await ctx.writeTimeline("timeline-geom-nested-depth.svml", {
        id: "geom-nested-depth", name: "geom-nested-depth", width: w, height: h,
        pictureTracks: [{
          id: "outer", kind: "stack", isolate: true, enabled: true,
          processes: [{ id: "dp-out", operator: { package: "local/geom-3d-probes", symbol: "depth-probe" }, enabled: true, parameters: { channel: 1 } }],
          tracks: [{
            id: "inner", kind: "stack", isolate: true, enabled: true,
            processes: [{ id: "dp-in", operator: { package: "local/geom-3d-probes", symbol: "depth-probe" }, enabled: true, parameters: { channel: 0 } }],
            tracks: [{
              id: "sp-nd", kind: "space", enabled: true,
              tracks: [{
                id: "v-nd", kind: "picture", enabled: true,
                items: [{
                  id: "s3d", kind: "present", source: "component",
                  component: { package: "local/geom-3d-probes", symbol: "solid-3d" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: {},
                  picture: { frame: { width: 160, height: 100, fit: "fill" }, transform: { x: 80, y: 40, z: 100 } },
                }],
              }],
            }],
          }],
        }],
      });
      const nestedDepth = await ctx.renderStill({ document: "timeline-geom-nested-depth.svml", destination: "exports/geom-nested-depth.png", frames: [0] });
      const ndPx = pixelAt(nestedDepth.pixels, w, 160, 90);
      assert(ndPx[0] > 230 && ndPx[1] > 230 && ndPx[2] > 180, `geometry.nested-depth: expected R>230 G>230 B>180, got ${ndPx}`);
    } finally {
      await ctx.removeLocalComponent("geom-3d-probes", docs3d);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS geometry.space3d-and-depth-aov | z0Continuity + bokehRackFocus + transDepthExclusion + nestedDepthAov | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("geometry.space3d-and-depth-aov", wallMs, { frames: 8 });
  }

  // ---------------------------------------------------------------------------
  // 3. shaders-compute-and-wgsl-guard: hardware samplers, mipmap pyramid + radial-blur,
  //    velocity uniforms, inputMargin, compute 8x8 rgba16f, spatial.transform before grade+blur,
  //    and WGSL compile-time + WebGPU/Dawn fail-loud validation (fragment + compute)
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("geometry", "shaders-compute-and-wgsl-guard")) {
    const t0 = performance.now();
    await ctx.ensureMedia("flow");
    const w = 320;
    const h = 180;

    // 3a. Hardware samplers (`motion-tile` mirror-repeat / repeat / transparent-border) + `radial-blur`
    for (const mode of ["mirror-repeat", "repeat", "transparent-border"]) {
      const doc = `timeline-geom-tile-${mode}.svml`;
      await ctx.writeTimeline(doc, {
        id: `geom-tile-${mode}`, name: `geom-tile-${mode}`, width: w, height: h,
        pictureTracks: [{
          id: "stk", kind: "stack", isolate: true, enabled: true,
          processes: [{
            id: "mt", operator: { package: "@hypit.core/motion-fine", symbol: "motion-tile" }, enabled: true,
            parameters: { tileWidth: 50, tileHeight: 100, offsetX: 0, offsetY: 0, edgeMode: mode },
          }],
          tracks: [
            {
              id: "v-l", kind: "picture", enabled: true,
              items: [{
                id: "l", kind: "present", source: "component",
                component: { package: "@hypit.core/picture-elements", symbol: "shape" },
                start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                parameters: { kind: "rectangle", fill: { color: "#f02020", opacity: 1 }, stroke: { width: 0 } },
                picture: { frame: { width: 160, height: h, fit: "fill" } },
              }],
            },
            {
              id: "v-r", kind: "picture", enabled: true,
              items: [{
                id: "r", kind: "present", source: "component",
                component: { package: "@hypit.core/picture-elements", symbol: "shape" },
                start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                parameters: { kind: "rectangle", fill: { color: "#2050f0", opacity: 1 }, stroke: { width: 0 } },
                picture: { frame: { width: 160, height: h, fit: "fill" }, transform: { x: 160, y: 0 } },
              }],
            },
          ],
        }],
      });
      const st = await ctx.renderStill({ document: doc, destination: `exports/geom-tile-${mode}.png`, frames: [1] });
      const pL = pixelAt(st.pixels, w, 60, 90);
      const pR = pixelAt(st.pixels, w, 260, 90);
      if (mode === "mirror-repeat") {
        assert(pL[0] > 180 && pL[2] < 70 && pR[2] > 180 && pR[0] < 70, `geometry.tile-mirror: L=${pL} R=${pR}`);
      } else if (mode === "repeat") {
        assert(pL[2] > 180 && pL[0] < 70 && pR[0] > 180 && pR[2] < 70, `geometry.tile-repeat: L=${pL} R=${pR}`);
      } else {
        const pEdgeL = pixelAt(st.pixels, w, 40, 90);
        const pEdgeR = pixelAt(st.pixels, w, 280, 90);
        const pInL = pixelAt(st.pixels, w, 120, 90);
        const pInR = pixelAt(st.pixels, w, 200, 90);
        assert(Math.max(...pEdgeL) < 35 && Math.max(...pEdgeR) < 35 && pInL[0] > 180 && pInR[2] > 180,
          `geometry.tile-border: edgeL=${pEdgeL} edgeR=${pEdgeR} inL=${pInL} inR=${pInR}`);
      }
    }

    await ctx.writeTimeline("timeline-geom-radial.svml", {
      id: "geom-radial", name: "geom-radial", width: w, height: h,
      pictureTracks: [{
        id: "stk", kind: "stack", isolate: true, enabled: true,
        processes: [{ id: "rb", operator: { package: "@hypit.core/motion-fine", symbol: "radial-blur" }, enabled: true, parameters: { mode: "zoom", amount: 70, centerX: 50, centerY: 50, samples: 17 } }],
        tracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "sq", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
            picture: { frame: { width: 32, height: 32, fit: "fill" }, transform: { x: 144, y: 74 } },
          }],
        }],
      }],
    });
    const radSt = await ctx.renderStill({ document: "timeline-geom-radial.svml", destination: "exports/geom-radial.png", frames: [1] });
    assert(pixelAt(radSt.pixels, w, 160, 90)[0] > 220 && pixelAt(radSt.pixels, w, 184, 90)[0] > 25,
      `geometry.radial-blur: expected bright center + radial streak`);

    // 3b. Custom probes: mipmap pyramid, velocity uniforms, inputMargin, compute 8x8 rgba16f, spatial.transform + WGSL fail-loud
    await ctx.writeLocalComponent("geom-shader-probes", {
      "index.ts": [
        'import { defineComponent, definePackage, defineProcess } from "@hypit/sdk";',
        'const mipOp = defineProcess({ id: "mip-op", title: "Mip", scopes: ["item"], processTiming: false, duration: 1, props: {}, render: () => ({ shader: { passes: [',
        '  { id: "checker", mipmapped: true, inputs: { u_signal: "signal" }, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let c = vec2<i32>(floor(in.pos.xy * 0.5)); let o = ((c.x + c.y) & 1) == 1; return select(vec4<f32>(0.0,0.0,0.0,1.0), vec4<f32>(1.0,1.0,1.0,1.0), o); }` },',
        '  { id: "sample_lod", inputs: { u_p1: "checker" }, samplers: { u_p1: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } }, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return sample_u_p1(in.uv, 4.0); }` },',
        "] } }) });",
        'const velOp = defineProcess({ id: "vel-op", title: "Vel", scopes: ["item", "adjust"], processTiming: false, duration: 1, props: {}, render: () => ({ shader: { passes: [{ id: "v", inputs: { u_signal: "signal" }, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(clamp(b.u_source_velocity / 4.0, 0.0, 1.0), clamp(b.u_spatial_velocity.x / 480.0, 0.0, 1.0), clamp(b.u_frame_duration * 15.0, 0.0, 1.0), 1.0); }` }] } }) });',
        'const marginOp = defineProcess({ id: "margin-op", title: "Margin", scopes: ["item", "adjust"], processTiming: false, duration: 1, props: {}, render: () => ({ shader: { inputMargin: { top: 32, right: 32, bottom: 32, left: 32 }, evaluate: "return () => ({ spatial: { clip: \\"reference\\", clipInset: [0.25, 0.25, 0.25, 0.25] } });", passes: [{ id: "m", inputs: { u_signal: "signal" }, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let dx = 20.0 / max(b.u_region.z, 1.0); let l = textureSampleLevel(u_signal, samp, in.uv - vec2<f32>(dx, 0.0), 0.0); let r = textureSampleLevel(u_signal, samp, in.uv + vec2<f32>(dx, 0.0), 0.0); return max(l, r); }` }] } }) });',
        'const computeOp = defineProcess({ id: "compute-op", title: "Compute", scopes: ["item"], processTiming: false, duration: 1, props: {}, render: () => ({ shader: { precision: "rgba16f", uniforms: { u_gain: 4.0 }, passes: [',
        '  { id: "rb_checker", inputs: { u_signal: "signal" }, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let cell = vec2<i32>(floor(in.pos.xy * 0.5)); let odd = ((cell.x + cell.y) & 1) == 1; return select(vec4<f32>(0.8, 0.0, 0.0, 1.0), vec4<f32>(0.0, 0.0, 0.8, 1.0), odd); }` },',
        '  { id: "tile_reduce", kind: "compute", workgroupSize: [8, 8], precision: "rgba16f", mipmapped: true, inputs: { u_in: "rb_checker" }, compute: `struct Params { u_gain: f32, }; var<workgroup> shTile: array<vec4<f32>, 64>; @compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) { let dims = vec2<i32>(textureDimensions(u_out)); let inDims = vec2<i32>(textureDimensions(u_in, 0)); let coord = vec2<i32>(gid.xy); let idx = lid.y * 8u + lid.x; let clamped = clamp(coord, vec2<i32>(0), max(inDims - vec2<i32>(1), vec2<i32>(0))); shTile[idx] = textureLoad(u_in, clamped, 0); workgroupBarrier(); for (var stride: u32 = 32u; stride > 0u; stride = stride >> 1u) { if (idx < stride) { shTile[idx] = shTile[idx] + shTile[idx + stride]; } workgroupBarrier(); } if (coord.x < dims.x && coord.y < dims.y) { let avg = shTile[0] / 64.0; textureStore(u_out, coord, vec4<f32>(avg.rgb * u.u_gain, 1.0)); } }` },',
        '  { id: "tone", inputs: { u_c: "tile_reduce" }, samplers: { u_c: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } }, fragment: `struct Params { u_gain: f32, }; @fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let hdr = sample_u_c(in.uv, 1.0); return vec4<f32>(hdr.rgb / max(u.u_gain, 1.0), 1.0); }` },',
        "] } }) });",
        'const shiftedBox = defineComponent({ id: "shifted-box", title: "Shifted", timeline: "card", sourceTime: () => ({ kind: "timed" }), render: () => ({ region: { x: 0, y: 0, width: 320, height: 180 }, visual: { kind: "shader", shader: { spatial: { transform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 160,0,0,1] }, passes: [{ id: "m", inputs: {}, fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let inside = in.uv.x >= 0.05 && in.uv.x <= 0.45 && in.uv.y >= 0.2 && in.uv.y <= 0.8; return select(vec4<f32>(0.0,0.0,0.0,0.0), vec4<f32>(0.95,0.25,0.15,1.0), inside); }` }] } } }) });',
        'const mkProc = (id: string, fragment: string) => defineProcess({ id, title: id, scopes: ["item"], props: {}, render: () => ({ shader: { passes: [{ id, fragment, inputs: { u_signal: "signal" } }] } }) });',
        'const badCompute = defineProcess({ id: "bad-compute", title: "BadCS", scopes: ["item"], props: {}, render: () => ({ shader: { passes: [{ id: "bad_cs", kind: "compute", workgroupSize: [8, 8], inputs: { u_signal: "signal" }, compute: `@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) gid: vec3<u32>) { textureStore(u_out, vec2<i32>(gid.xy), 1.0); }` }] } }) });',
        'export default definePackage({ package: "local/geom-shader-probes", entries: [',
        "  mipOp, velOp, marginOp, computeOp, shiftedBox, badCompute,",
        '  mkProc("wgsl-bad-group", `@group(0) @binding(9) var bad_tex: texture_2d<f32>; @fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }`),',
        '  mkProc("wgsl-unclosed-comment", `/* outer /* inner */ still unclosed\n@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }`),',
        '  mkProc("wgsl-shadow-b", `var<private> b: f32 = 1.0; @fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return textureSampleLevel(u_signal, samp, in.uv, 0.0) * b; }`),',
        '  mkProc("wgsl-valid-local-b", `/* nested /* comment */ ok */\n@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let c = textureSampleLevel(u_signal, samp, in.uv, 0.0); let b = c.b; return vec4<f32>(c.r, c.g, b, c.a); }`),',
        '  mkProc("wgsl-dawn-shadow", `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {\n  let clamp = 0.5;\n  let c = textureSampleLevel(u_signal, samp, in.uv, 0.0);\n  return vec4<f32>(clamp(c.r, 0.0, 1.0), c.g, c.b, c.a);\n}`),',
        "] });",
      ].join("\n"),
    });

    const docsS = [
      "timeline-geom-tile-mirror-repeat.svml", "timeline-geom-tile-repeat.svml", "timeline-geom-tile-transparent-border.svml",
      "timeline-geom-radial.svml", "timeline-geom-mip.svml", "timeline-geom-vel-src.svml", "timeline-geom-vel-sp.svml",
      "timeline-geom-margin.svml", "timeline-geom-compute.svml", "timeline-geom-shift.svml",
      "timeline-geom-wgsl-ok.svml", "timeline-geom-wgsl-bad.svml", "timeline-geom-bad-cs.svml",
    ];
    try {
      // Mipmap pyramid
      await ctx.writeTimeline("timeline-geom-mip.svml", {
        id: "geom-mip", name: "geom-mip", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "s", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 } },
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              processes: [{ id: "pm", operator: { package: "local/geom-shader-probes", symbol: "mip-op" }, enabled: true, parameters: {} }],
            },
          }],
        }],
      });
      const mipSt = await ctx.renderStill({ document: "timeline-geom-mip.svml", destination: "exports/geom-mip.png", frames: [1] });
      const vals = [];
      for (let y = 30; y < 150; y += 2) for (let x = 40; x < 280; x += 2) vals.push(pixelAt(mipSt.pixels, w, x, y)[0]);
      const mipMean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const mipStd = Math.sqrt(vals.reduce((a, b) => a + (b - mipMean) ** 2, 0) / vals.length);
      assert(mipMean >= 95 && mipMean <= 165 && mipStd < 12, `geometry.mipmap: mean=${mipMean.toFixed(1)} std=${mipStd.toFixed(1)}`);

      // Velocity uniforms (source velocity = 2.0, spatial velocity = +240px/s)
      await ctx.writeTimeline("timeline-geom-vel-src.svml", {
        id: "geom-vel-src", name: "geom-vel-src", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("mv", assets.r2MovingBox, sec(0), sec(1, 3), {
            width: w, height: h, rateNum: 2, rateDen: 1,
            processes: [{ id: "pv", operator: { package: "local/geom-shader-probes", symbol: "vel-op" }, enabled: true, parameters: {} }],
          })],
        }],
      });
      const velSrcPx = pixelAt((await ctx.renderStill({ document: "timeline-geom-vel-src.svml", destination: "exports/geom-vel-src.png", frames: [4] })).pixels, w, 160, 90);
      assert(velSrcPx[0] >= 116 && velSrcPx[0] <= 140 && velSrcPx[2] >= 116 && velSrcPx[2] <= 140,
        `geometry.vel-src: expected R,B∈[116,140], got ${velSrcPx}`);

      await ctx.writeTimeline("timeline-geom-vel-sp.svml", {
        id: "geom-vel-sp", name: "geom-vel-sp", width: w, height: h,
        pictureTracks: [{
          id: "stk-vel", kind: "stack", isolate: true, enabled: true,
          processes: [{ id: "pv2", operator: { package: "local/geom-shader-probes", symbol: "vel-op" }, enabled: true, parameters: {} }],
          tracks: [{
            id: "v1", kind: "picture", enabled: true,
            items: [{
              id: "mv-sp", kind: "present", source: "component",
              component: { package: "@hypit.core/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 } },
              picture: {
                frame: { width: 60, height: 60, fit: "fill" }, transform: { x: 20, y: 60 },
                animations: { x: { keyframes: [{ at: sec(0), value: 20 }, { at: sec(1), value: 260 }] } },
              },
            }],
          }],
        }],
      });
      const velSpMp4 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-geom-vel-sp.svml", destination: "exports/geom-vel-sp.mp4",
        profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
      }), "geometry.vel-sp");
      const velSpPx = pixelAt(await decodeFrameRgb24(velSpMp4.resource.address, 15), w, 160, 90);
      assert(velSpPx[1] >= 116 && velSpPx[1] <= 140, `geometry.vel-sp: expected G∈[116,140], got ${velSpPx}`);

      // inputMargin + clipInset
      await ctx.writeTimeline("timeline-geom-margin.svml", {
        id: "geom-margin", name: "geom-margin", width: w, height: h,
        pictureTracks: [{
          id: "stk", kind: "stack", isolate: true, enabled: true,
          processes: [{ id: "pm", operator: { package: "local/geom-shader-probes", symbol: "margin-op" }, enabled: true, parameters: {} }],
          tracks: [
            {
              id: "bg", kind: "picture", enabled: true,
              items: [{
                id: "gbg", kind: "present", source: "component",
                component: { package: "@hypit.core/picture-elements", symbol: "shape" },
                start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                parameters: { kind: "rectangle", fill: { color: "#18f060", opacity: 1 } },
                picture: { frame: { width: w, height: h, fit: "fill" } },
              }],
            },
            {
              id: "in", kind: "picture", enabled: true,
              items: [{
                id: "blk", kind: "present", source: "component",
                component: { package: "@hypit.core/picture-elements", symbol: "shape" },
                start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                parameters: { kind: "rectangle", fill: { color: "#000000", opacity: 1 } },
                picture: { frame: { width: 160, height: 90, fit: "fill" }, transform: { x: 80, y: 45 } },
              }],
            },
          ],
        }],
      });
      const marSt = await ctx.renderStill({ document: "timeline-geom-margin.svml", destination: "exports/geom-margin.png", frames: [1] });
      assert(pixelAt(marSt.pixels, w, 88, 90)[1] > 180 && pixelAt(marSt.pixels, w, 40, 90)[1] < 30,
        `geometry.inputMargin: in=${pixelAt(marSt.pixels, w, 88, 90)} out=${pixelAt(marSt.pixels, w, 40, 90)}`);

      // Compute 8x8 workgroupBarrier + rgba16f HDR + mipmapped readback (WebGPU) or UNSUPPORTED_GPU_CAPABILITY (WebGL 2)
      const computeProj = await ctx.writeTimeline("timeline-geom-compute.svml", {
        id: "geom-compute", name: "geom-compute", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "cs", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 } },
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              processes: [{ id: "pcs", operator: { package: "local/geom-shader-probes", symbol: "compute-op" }, enabled: true, parameters: {} }],
            },
          }],
        }],
      });
      if (ctx.backend === "webgl2") {
        let csErr;
        try {
          await ctx.renderStill({ document: "timeline-geom-compute.svml", destination: "exports/geom-compute.png", frames: [1] });
        } catch (err) {
          csErr = err;
        }
        assert(
          csErr !== undefined && /compute shaders require WebGPU/iu.test(String(csErr?.message ?? csErr)),
          `geometry.compute[webgl2]: expected explicit WebGPU requirement failure, got ${csErr}`,
        );
        const csPrep = await ctx.prepareProject(computeProj, { pictureOnly: true });
        const csProg = csPrep.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: [1], canvas: { width: w, height: h, background: "#000000" } });
        let capErr;
        try {
          await renderRuntime.video.capture({ program: csProg, frames: [1], picture: { alpha: "opaque", matte: "#000000" } });
        } catch (err) {
          capErr = err;
        }
        assert(
          capErr?.code === "UNSUPPORTED_GPU_CAPABILITY",
          `geometry.compute[webgl2]: expected UNSUPPORTED_GPU_CAPABILITY code, got ${capErr?.code} (${capErr?.message ?? capErr})`,
        );
      } else {
        const csSt = await ctx.renderStill({ document: "timeline-geom-compute.svml", destination: "exports/geom-compute.png", frames: [1] });
        const csRgb = regionMeanRgb(csSt.pixels, w, 40, 32, 280, 148);
        assert(csRgb[0] >= 92 && csRgb[0] <= 112 && csRgb[2] >= 92 && csRgb[2] <= 112 && csRgb[1] < 8,
          `geometry.compute: expected HDR 1.6/4.0 -> ~102, got ${csRgb.map(v => v.toFixed(1))}`);
      }

      // Shifted spatial.transform shader followed by rgb-transfer (grade) + blur
      await ctx.writeTimeline("timeline-geom-shift.svml", {
        id: "geom-shift", name: "geom-shift", width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "shb", kind: "present", source: "component",
            component: { package: "local/geom-shader-probes", symbol: "shifted-box" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10), parameters: {},
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              processes: [
                { id: "g", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 0.05 } } },
                { id: "b", operator: { package: "@hypit.core/motion-fine", symbol: "blur" }, enabled: true, parameters: { radius: 2 } },
              ],
            },
          }],
        }],
      });
      const shiftSt = await ctx.renderStill({ document: "timeline-geom-shift.svml", destination: "exports/geom-shift.png", frames: [0] });
      assert(pixelAt(shiftSt.pixels, w, 80, 90)[0] < 10 && pixelAt(shiftSt.pixels, w, 240, 90)[0] > 210,
        `geometry.spatial-transform: L=${pixelAt(shiftSt.pixels, w, 80, 90)} R=${pixelAt(shiftSt.pixels, w, 240, 90)}`);

      // WGSL compile-time rejection & Dawn fail-loud (fragment + compute + direct captureFrames)
      const makeWgslProj = (symbol) => ctx.buildNleProject({
        id: `wgsl-${symbol}`, name: `wgsl-${symbol}`, width: w, height: h,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "w-it", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#4488cc", opacity: 1 } },
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              processes: [{ id: "pw", operator: { package: "local/geom-shader-probes", symbol }, enabled: true, parameters: {} }],
            },
          }],
        }],
      });

      for (const [symbol, needle] of [
        ["wgsl-bad-group", "@group(0)"],
        ["wgsl-unclosed-comment", "comment"],
        ["wgsl-shadow-b", "redeclare"],
      ]) {
        let errMsg = "";
        try {
          await ctx.prepareProject(makeWgslProj(symbol), { pictureOnly: true });
        } catch (err) {
          errMsg = String(err?.message ?? err);
        }
        assert(errMsg.includes(needle), `geometry.wgsl-${symbol}: expected "${needle}", got "${errMsg}"`);
      }

      await ctx.writeTimeline("timeline-geom-wgsl-ok.svml", {
        id: "wgsl-ok", name: "wgsl-ok", width: w, height: h,
        pictureTracks: makeWgslProj("wgsl-valid-local-b").compositions[0].picture.tracks,
      });
      const okPx = pixelAt((await ctx.renderStill({ document: "timeline-geom-wgsl-ok.svml", destination: "exports/geom-wgsl-ok.png", frames: [0] })).pixels, w, 160, 90);
      assert(okPx[2] > 170 && okPx[0] < 95, `geometry.wgsl-valid-local-b: expected blue, got ${okPx}`);

      // Dawn fail-loud on fragment (MP4 + PNG + captureFrames) and compute (PNG)
      await ctx.writeTimeline("timeline-geom-wgsl-bad.svml", {
        id: "wgsl-bad", name: "wgsl-bad", width: w, height: h,
        pictureTracks: makeWgslProj("wgsl-dawn-shadow").compositions[0].picture.tracks,
      });
      const expectFailLoud = async (label, fn, checkCode = false) => {
        let caught;
        try { await fn(); } catch (err) { caught = err; }
        assert(caught !== undefined, `${label}: expected WGSL failure, but succeeded`);
        const msg = String(caught?.message ?? caught);
        assert(msg.includes("WGSL shader compilation failed") && /\bline \d+:\d+/u.test(msg),
          `${label}: expected WGSL line:col diagnostic, got "${msg}"`);
        if (checkCode) assert(caught?.code === "FATAL_GPU_RENDER_ERROR", `${label}: expected FATAL_GPU_RENDER_ERROR, got ${caught?.code}`);
      };
      await expectFailLoud("geometry.wgsl-mp4", async () => {
        const hdl = await delivery.start({
          document: "timeline-geom-wgsl-bad.svml", destination: "exports/geom-wgsl-bad.mp4",
          profile: { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        });
        await ctx.awaitDelivery(hdl, "wgsl-bad-mp4");
      });
      await expectFailLoud("geometry.wgsl-png", () =>
        ctx.renderStill({ document: "timeline-geom-wgsl-bad.svml", destination: "exports/geom-wgsl-bad.png", frames: [0] }),
      );
      const badPrep = await ctx.prepareProject(makeWgslProj("wgsl-dawn-shadow"), { pictureOnly: true });
      const badProg = badPrep.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: [0], canvas: { width: w, height: h, background: "#000000" } });
      await expectFailLoud("geometry.wgsl-capture", () =>
        renderRuntime.video.capture({ program: badProg, frames: [0], picture: { alpha: "opaque", matte: "#000000" } }),
        true,
      );

      await ctx.writeTimeline("timeline-geom-bad-cs.svml", {
        id: "bad-cs", name: "bad-cs", width: w, height: h,
        pictureTracks: makeWgslProj("bad-compute").compositions[0].picture.tracks,
      });
      if (ctx.backend === "webgl2") {
        let badCsErr;
        try {
          await ctx.renderStill({ document: "timeline-geom-bad-cs.svml", destination: "exports/geom-bad-cs.png", frames: [0] });
        } catch (err) {
          badCsErr = err;
        }
        assert(
          badCsErr !== undefined && /compute shaders require WebGPU/iu.test(String(badCsErr?.message ?? badCsErr)),
          `geometry.bad-compute-png[webgl2]: expected WebGPU capability error, got ${badCsErr}`,
        );
      } else {
        await expectFailLoud("geometry.bad-compute-png", () =>
          ctx.renderStill({ document: "timeline-geom-bad-cs.svml", destination: "exports/geom-bad-cs.png", frames: [0] }),
        );
      }

      // Compact negative shader contract guard (samplers, temporalInputs, compute, TDR, feedback, AOV)
      const basePass = { id: "p0", inputs: { u_signal: "signal" }, fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(1.0); }" };
      const badShaders = [
        { passes: [{ ...basePass, samplers: { u_missing: { addressMode: "clamp-to-edge", filter: "linear" } } }] },
        { temporalInputs: { signal: { input: "signal", offset: { kind: "frame", offset: ["-1", "1"] } } }, passes: [basePass] },
        { passes: [{ id: "c", kind: "compute", workgroupSize: [32, 16], inputs: {}, compute: "@compute @workgroup_size(32, 16, 1) fn main() {}" }] },
        { passes: Array.from({ length: 17 }, (_, i) => ({ ...basePass, id: `p${i}` })) },
        { feedback: { buffers: { prev: { source: "missing_pass" } } }, passes: [basePass] },
        { aovInputs: { a: { kind: "albedo", input: "signal" } }, passes: [basePass] },
      ];
      for (let i = 0; i < badShaders.length; i += 1) {
        let threw = false;
        try { assertPictureShaderProgram(badShaders[i], `bad-${i}`); } catch { threw = true; }
        assert(threw, `geometry.shader-contract #${i} should have been rejected`);
      }
    } finally {
      await ctx.removeLocalComponent("geom-shader-probes", docsS);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS geometry.shaders-compute-and-wgsl-guard | samplers(3) + mip + radial + vel + margin + compute16f + shift + wgslFailLoud | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("geometry.shaders-compute-and-wgsl-guard", wallMs, { frames: 12 });
  }

  // ---------------------------------------------------------------------------
  // 4. declarative-dag-and-stack-fusion: zero-`new Function` declarative operators,
  //    Stage-2 csc<->rgb-transfer fusion + 2.5D opacity + stack incremental lowering,
  //    stack activeRange, shared DAG dagUseCounts, canvas-leaf controls & preimageTemporalMap
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("geometry", "declarative-dag-and-stack-fusion")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv");
    const w = 320;
    const h = 180;

    // 4a. Zero-`new Function` declarative operators (motion-tile, radial-blur, chromatic, halation, rounding, wipe, perspective-flight, bokeh-blur, optical-morph, passthrough media-matte)
    const declProj = ctx.buildNleProject({
      id: "geom-decl-ops", name: "geom-decl-ops", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          {
            id: "d-a", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(6, 30), enabled: true, sourceTime: linearMap(6, 30),
            parameters: { kind: "rectangle", fill: { color: "#f03020", opacity: 1 } },
            picture: {
              frame: { width: 160, height: 160, fit: "fill" }, transform: { x: 80, y: 10 },
              processes: [
                { id: "p-mt", operator: { package: "@hypit.core/motion-fine", symbol: "motion-tile" }, enabled: true, parameters: { tileWidth: 100, tileHeight: 100, offsetX: 0, offsetY: 0, edgeMode: "mirror-repeat" }, animations: { offsetX: { keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 60 }] } } },
                { id: "p-rb", operator: { package: "@hypit.core/motion-fine", symbol: "radial-blur" }, enabled: true, parameters: { mode: "zoom", amount: 25, centerX: 20, centerY: 50, samples: 9 }, animations: { centerX: { keyframes: [{ at: sec(0), value: 20 }, { at: sec(6, 30), value: 80 }] } } },
                { id: "p-ch", operator: { package: "@hypit.core/motion-fine", symbol: "chromatic" }, enabled: true, parameters: { offset: 0, angle: 0, intensity: 100 }, animations: { offset: { keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 20 }] }, angle: { keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 90 }] } } },
                { id: "p-hl", operator: { package: "@hypit.core/color-fine", symbol: "halation" }, enabled: true, parameters: { intensity: 1.0, threshold: 0.5, radius: 14, redShift: 0 }, animations: { redShift: { keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 1 }] } } },
                { id: "p-rd", operator: { package: "@hypit.core/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 0 }, animations: { radius: { keyframes: [{ at: sec(0), value: 0 }, { at: sec(4, 30), value: 56 }] } } },
              ],
            },
          },
          {
            id: "d-b", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(6, 30), duration: sec(6, 30), enabled: true, sourceTime: linearMap(6, 30),
            parameters: { kind: "rectangle", fill: { color: "#2040e0", opacity: 1 } },
            picture: {
              frame: { width: w, height: h, fit: "fill" },
              processes: [
                { id: "p-matte", operator: { package: "@hypit.core/motion-fine", symbol: "media-matte" }, enabled: true, parameters: { channel: "luma", invert: false, feather: 0, opacity: 100 } },
                { id: "p-pf", operator: { package: "@hypit.core/motion-fine", symbol: "perspective-flight" }, enabled: true, parameters: {} },
                { id: "p-bk", operator: { package: "@hypit.core/motion-fine", symbol: "bokeh-blur" }, enabled: true, parameters: { focusDistance: 1000, focusRange: 200, maxRadius: 8, highlightBoost: 0, samples: 16 } },
              ],
            },
          },
        ],
      }],
      transitions: [{
        id: "tr-w", outgoing: "d-a", incoming: "d-b", duration: sec(4, 30),
        operator: { package: "@hypit.core/motion-fine", symbol: "wipe" }, parameters: { direction: "right", softness: 5, easing: "linear" },
      }],
    });
    const declPrep = await ctx.prepareProject(declProj, { pictureOnly: true });
    const declPic = declPrep.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } });
    assert(declPic.document.compositor.evaluators.length === 0,
      `geometry.decl: expected zero JS evaluators, got ${declPic.document.compositor.evaluators.length}`);
    const rgbTransfers = Object.values(declPic.document.compositor.nodes).filter(n => n.kind === "rgb-transfer");
    assert(rgbTransfers.length === 0, `geometry.decl: passthrough unbound media-matte must not emit rgb-transfer, got ${rgbTransfers.length}`);

    const declOut = await ctx.runExportCase({
      name: "geom-decl-ops", width: w, height: h, expectedFrames: 12, smartRender: false, minYavg: 8,
      pictureTracks: declProj.compositions[0].picture.tracks,
      transitions: declProj.compositions[0].picture.transitions,
    });
    const [dF0, dF3, dF10] = await Promise.all([0, 3, 10].map(f => decodeFrameRgb24(declOut.outPath, f)));
    assert(pixelAt(dF0, w, 84, 14)[0] > 120 && pixelAt(dF3, w, 84, 14)[0] < 30, `geometry.decl: animated rounding did not clip corner`);
    assert(pixelAt(dF10, w, 160, 90)[2] > 120 && meanAbsRgbDiff(dF0, dF3) > 3, `geometry.decl: transition/animation failed`);

    // 4b. Stage-2 csc<->rgb-transfer fusion + orthogonal 2.5D+opacity+screen + <stack> incremental lowering + activeRange
    const subCompId = "sub-srgb-geom";
    const fusionProj = ctx.buildNleProject({
      id: "geom-fusion", name: "geom-fusion", width: w, height: h, colorSpace: "linear-srgb",
      pictureTracks: [
        {
          id: "v-bg", kind: "picture", enabled: true,
          items: [{
            id: "bg", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
            parameters: { kind: "rectangle", fill: { color: "#103090", opacity: 1 } },
            picture: { frame: { width: w, height: h, fit: "fill" } },
          }],
        },
        {
          id: "stk-25d", kind: "stack", isolate: false, enabled: true,
          tracks: [
            {
              id: "v-sub", kind: "picture", enabled: true,
              items: [{
                id: "sub-item", kind: "present", source: "composition", composition: subCompId,
                start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                picture: {
                  frame: { width: 120, height: 120, fit: "fill" },
                  transform: { x: 100, y: 30, rotationY: 36, perspective: 500 },
                  opacity: 0.5, blendMode: "screen",
                  processes: [{ id: "g-sub", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 1.0 } } }],
                },
              }],
            },
            {
              id: "v-inc", kind: "picture", enabled: true,
              items: [{
                id: "inc-card", kind: "present", source: "component",
                component: { package: "@hypit.core/picture-elements", symbol: "shape" },
                start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                parameters: { kind: "rectangle", fill: { color: "#202020", opacity: 1 } },
                picture: {
                  frame: { width: 20, height: 20, fit: "fill" }, transform: { x: 290, y: 150 },
                  processes: [{ id: "g-inc", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 0.4 } } }],
                },
              }],
            },
          ],
        },
      ],
      extraCompositions: [{
        id: subCompId, name: "Sub sRGB",
        picture: {
          canvas: { width: 120, height: 120 }, colorSpace: "srgb",
          tracks: [{
            id: "sv1", kind: "picture", enabled: true,
            items: [{
              id: "s-red", kind: "present", source: "component",
              component: { package: "@hypit.core/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
              parameters: { kind: "rectangle", fill: { color: "#a02020", opacity: 1 } },
              picture: { frame: { width: 120, height: 120, fit: "fill" } },
            }],
          }],
          transitions: [],
        },
        audio: { tracks: [], buses: [], crossfades: [] }, groups: [],
      }],
    });
    const cache = new pkgs.NleCompilationCache();
    const prepA = await ctx.prepareProject(fusionProj, { pictureOnly: true, cache });
    const progA = prepA.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } });
    assert(
      Object.values(progA.document.compositor.nodes).some(n => n.kind === "rgb-transfer" && (n.inputSpace !== undefined || n.outputSpace !== undefined)),
      `geometry.fusion: expected Stage-2 fused csc<->rgb-transfer node`,
    );
    const txRes = applyNleTransaction(fusionProj, {
      commands: [{
        kind: "picture-process.replace",
        composition: fusionProj.compositions[0].id,
        item: "inc-card",
        process: { id: "g-inc", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 1.4 } } },
      }],
    });
    const prepB = await ctx.prepareProject(txRes, { pictureOnly: true, cache });
    const progB = prepB.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: w, height: h, background: "#000000" } });
    const toState = (p) => ({ frameCount: p.frameCount, frameRate: p.frameRate, canvas: p.canvas, document: p.document, sources: [] });
    const diff = diffPictureProgramState(toState(progA), toState(progB), 1, 2);
    assert(diff.transfers.changes.length > 0 && diff.document.compositor === undefined,
      `geometry.stack-inc: expected transfer-only diff, got ${JSON.stringify(diff.document)}`);

    const fuseOut = await ctx.runExportCase({
      name: "geom-fusion-25d", width: w, height: h, expectedFrames: 15, colorSpace: "linear-srgb",
      smartRender: false, expectMoving: false, minYavg: 12,
      pictureTracks: fusionProj.compositions[0].picture.tracks,
      extraCompositions: fusionProj.compositions.slice(1),
      check: async ({ exec, outPath }) => {
        assert((exec.timings?.fusedColorTransferPasses ?? 0) >= 1,
          `geometry.fusion: expected fusedColorTransferPasses>=1, got ${exec.timings?.fusedColorTransferPasses}`);
        const f0 = await decodeFrameRgb24(outPath, 0);
        const corner = pixelAt(f0, w, 20, 20);
        const center = pixelAt(f0, w, 160, 90);
        assert(corner[2] > 110 && corner[0] < 40 && center[0] > 110 && center[2] > 110,
          `geometry.25d-screen: corner=${corner} center=${center}`);
      },
    });

    // Stack activeRange isolation + compileFrame temporal support expansion
    const rangeOut = await ctx.runExportCase({
      name: "geom-stack-active-range", width: w, height: h, expectedFrames: 15, smartRender: false, minYavg: 12,
      pictureTracks: [{
        id: "stk-r", kind: "stack", isolate: true, enabled: true,
        processes: [{
          id: "g-rng", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true,
          activeRange: { start: sec(2, 10), end: sec(4, 10) }, parameters: { grade: { exposure: 2.0 } },
        }],
        tracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "gray", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
            parameters: { kind: "rectangle", fill: { color: "#404040", opacity: 1 } },
            picture: { frame: { width: w, height: h, fit: "fill" } },
          }],
        }],
      }],
    });
    const [r0, r9, r14] = await Promise.all([0, 9, 14].map(async f => pixelAt(await decodeFrameRgb24(rangeOut.outPath, f), w, 160, 90)[0]));
    assert(r0 >= 50 && r0 <= 78 && r9 >= 115 && r14 >= 50 && r14 <= 78, `geometry.stack-range: expected 64->bright->64, got ${r0}->${r9}->${r14}`);

    // Shared-subgraph dagUseCounts + canvas-leaf controls + posterize preimage + declarative reconstruction discovery
    const fp = collectFrameTemporalFootprint({
      compositor: {
        root: "root", shaders: [], evaluators: [], temporal: "pure",
        nodes: {
          root: { kind: "box", children: ["shutter", "direct"], reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
          shutter: { kind: "temporal", input: "shared", semantics: "shutter", samples: 3, span: { kind: "frame", frames: ["1", "2"] }, reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
          direct: { kind: "remap", input: "shared", matrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1], reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
          shared: { kind: "box", children: ["leaf"], reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
          leaf: { kind: "image", url: "hypit-artifact://a", reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
        },
      },
      spans: { root: [{ startFrame: 0, endFrameExclusive: 10 }], shutter: [{ startFrame: 0, endFrameExclusive: 10 }], direct: [{ startFrame: 0, endFrameExclusive: 10 }], shared: [{ startFrame: 0, endFrameExclusive: 10 }], leaf: [{ startFrame: 0, endFrameExclusive: 10 }] },
      frame: 5, frameCount: 10, clock: { frameRate: { numerator: 30, denominator: 1 } },
    });
    assert(fp.dagUseCounts.get("shared|5/1|") === 1 && fp.dagUseCounts.get("leaf|5/1|") === 1,
      `geometry.dagUseCounts: shared=${fp.dagUseCounts.get("shared|5/1|")} leaf=${fp.dagUseCounts.get("leaf|5/1|")}`);

    const mkCtrl = (s) => ({ stages: [{ target: { duration: sec(s) }, source: { duration: sec(s) }, pieces: [{ target: { start: sec(0), end: sec(s) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } }] }] });
    const baseInc = {
      id: "inc-leaf", frameRate: { numerator: 30, denominator: 1 }, frameCount: 10,
      canvas: { width: 64, height: 64, background: "#000000" }, root: "root",
      nodes: {
        root: { kind: "box", spans: [{ startFrame: 0, endFrameExclusive: 10 }], reference: { x: 0, y: 0, width: 64, height: 64 }, children: ["leafA", "leafB"] },
        leafA: { kind: "canvas", spans: [{ startFrame: 0, endFrameExclusive: 10 }], reference: { x: 0, y: 0, width: 64, height: 64 }, controls: { progress: mkCtrl(1) }, program: { kind: "canvas", setup: "return () => {};", data: { v: 1 } } },
        leafB: { kind: "canvas", spans: [{ startFrame: 0, endFrameExclusive: 10 }], reference: { x: 0, y: 0, width: 64, height: 64 }, controls: { progress: mkCtrl(2) }, program: { kind: "canvas", setup: "return () => {};", data: { v: 1 } } },
      },
    };
    const incComp = new PictureCompilation(baseInc);
    const nextB = { ...baseInc.nodes.leafB, program: { kind: "canvas", setup: "return () => {};", data: { v: 2 } } };
    const updProg = incComp.update({ ...baseInc, nodes: { ...baseInc.nodes, leafB: nextB } }, new Map([["leafB", nextB]]));
    const leafBNode = updProg.document.compositor.nodes[pictureElementId("leafB")];
    assert(leafBNode?.kind === "canvas-leaf" && leafBNode.controls?.progress === 1 && updProg.document.entries.every(e => !("controls" in e)),
      `geometry.canvas-leaf-controls: failed to preserve controls index`);

    const postDom = sealLocalTemporalDomain({ id: "pd", duration: sec(10) });
    const postMap = sealTemporalMap({ stages: [{ target: postDom, source: postDom, posterize: { numerator: 2, denominator: 1 }, pieces: [{ target: { start: sec(0), end: sec(10) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } }] }] });
    assert(
      preimageTemporalMap(postMap, { start: { position: sec(1, 2), side: "after" }, end: { position: sec(1, 2), side: "after" } }).regions.length === 1
      && preimageTemporalMap(postMap, { start: { position: sec(7, 10), side: "after" }, end: { position: sec(8, 10), side: "before" } }).regions.length === 0,
      `geometry.posterize-preimage: failed`,
    );

    // Declarative Inspector reconstruction discovery
    await ctx.writeTimeline("timeline-geom-insp.svml", {
      id: "geom-insp", name: "geom-insp", width: w, height: h,
      pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("vid-insp", assets.classicAv, 0, 1, { width: w, height: h })] }],
    });
    const sessInsp = await openNleStudioProductSession({ project: host, document: "timeline-geom-insp.svml", frameExecutor: renderRuntime.video, delivery });
    try {
      const insp = await sessInsp.observe({ kind: "inspector", item: "vid-insp" });
      const timingSec = insp.value.sections?.find(s => s.id === "nle-picture-timing");
      const reconField = timingSec?.fields?.find(f => f.id === "reconstruction");
      const optVals = (reconField?.options ?? []).map(o => o.value);
      assert(optVals.includes("@hypit.core/motion-fine#frame-blend") && optVals.includes("@hypit.core/motion-fine#optical-flow"),
        `geometry.inspector-recon: expected frame-blend & optical-flow, got ${JSON.stringify(optVals)}`);
    } finally {
      await sessInsp.close?.();
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS geometry.declarative-dag-and-stack-fusion | zeroEval=0 + stage2Fused=${fuseOut.exec.timings?.fusedColorTransferPasses ?? 0} + stackRange(${r0}->${r9}->${r14}) + dagUse=1 | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("geometry.declarative-dag-and-stack-fusion", wallMs, { frames: 42 });
  }
}
