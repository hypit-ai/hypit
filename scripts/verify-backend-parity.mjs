#!/usr/bin/env node
/**
 * Deterministic WebGPU vs WebGL 2 Direct Pixel Parity Gate.
 *
 * Renders identical multi-scene compositions under BOTH `--backend=webgpu` (native)
 * and `--backend=webgl2` (`naga-wasm` + `@luma.gl/webgl`), strictly asserts each run
 * executed on its requested backend (zero silent fallback), and compares lossless RGBA
 * preview captures (zero codec noise) plus exported H.264 MP4 frames pixel-by-pixel.
 *
 * Scenes covered:
 *   A. Video colorimetry & geometry oracle (rot90, SAR 4:3, BT.601 colr, BT.709 full-range)
 *   B. Straight-alpha transparent compositing (RGB + Alpha channels)
 *   C. Official components + dissolve transition + rounding + drop shadow
 *   D. Custom WGSL effects (chromatic, pixelate) + wipe WGSL transition + multi-mip blur +
 *      feathered/inverted path-mask + border + non-normal blend modes (overlay, multiply, screen)
 *   E. Full @hypit/color-fine pipeline (3D .cube LUT + OKLab curves + selective HSL + wheels + sharpen/clarity/vignette/grain)
 *   F. 3D space-3d intersecting BSP planes + nested WebGL 2 leaf + 3D screen blend (lossless PNG + WebCodecs MP4 export)
 */
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function assert(condition, message) {
  if (!condition) throw new Error(`PARITY FAILURE: ${message}`);
}

const { openNodeHypitApplication } = await import(pathToFileURL(join(repoRoot, "dist/application-node.js")).href);
const { openNleDeliveryService, prepareNleCompilation } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { createNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const { openLocalRenderRuntime } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);

function sec(n, d = 1) {
  return { ticks: String(n), timeBase: { numerator: 1, denominator: d } };
}

function linearMap(targetDurationTicks, targetDen, sourceStartTicks = 0, sourceStartDen = 1) {
  return {
    pieces: [{
      target: { start: sec(0, targetDen), end: sec(targetDurationTicks, targetDen) },
      sourceAtStart: sec(sourceStartTicks, sourceStartDen),
      rate: { numerator: 1, denominator: 1 },
    }],
  };
}

async function ffmpeg(args) {
  await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    timeout: 90_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function decodeRgbaBuffer(filePath, frameIndex = 0) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", filePath,
    ...(frameIndex > 0 ? ["-vf", `select=eq(n\\,${frameIndex})`, "-fps_mode", "passthrough"] : []),
    "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
  ], { timeout: 45_000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  return stdout;
}

function computeRgbaParity(bufA, bufB) {
  assert(bufA.length === bufB.length && bufA.length > 0,
    `Buffer size mismatch (${bufA.length} vs ${bufB.length})`);
  const totalBytes = bufA.length;
  const totalPixels = totalBytes / 4;
  const hist = new Uint32Array(256);
  let sumAbs = 0;
  let sumSq = 0;
  let sumAlphaAbs = 0;
  let maxDiff = 0;
  let maxAlphaDiff = 0;
  let nonzeroPixelsA = 0;
  let nonzeroPixelsB = 0;

  for (let i = 0; i < totalBytes; i += 4) {
    const aR = bufA[i], aG = bufA[i + 1], aB = bufA[i + 2], aA = bufA[i + 3];
    const bR = bufB[i], bG = bufB[i + 1], bB = bufB[i + 2], bA = bufB[i + 3];
    if (aR > 8 || aG > 8 || aB > 8) nonzeroPixelsA += 1;
    if (bR > 8 || bG > 8 || bB > 8) nonzeroPixelsB += 1;
    const dr = Math.abs(aR - bR);
    const dg = Math.abs(aG - bG);
    const db = Math.abs(aB - bB);
    const da = Math.abs(aA - bA);
    hist[dr] += 1; hist[dg] += 1; hist[db] += 1; hist[da] += 1;
    sumAbs += dr + dg + db + da;
    sumSq += dr * dr + dg * dg + db * db + da * da;
    sumAlphaAbs += da;
    if (dr > maxDiff) maxDiff = dr;
    if (dg > maxDiff) maxDiff = dg;
    if (db > maxDiff) maxDiff = db;
    if (da > maxDiff) maxDiff = da;
    if (da > maxAlphaDiff) maxAlphaDiff = da;
  }

  let acc = 0;
  const p99Target = Math.ceil(totalBytes * 0.99);
  let p99 = 0;
  for (let d = 0; d < 256; d += 1) {
    acc += hist[d];
    if (acc >= p99Target) { p99 = d; break; }
  }
  const mae = sumAbs / totalBytes;
  const alphaMae = sumAlphaAbs / totalPixels;
  const mse = sumSq / totalBytes;
  const psnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
  return { mae, alphaMae, p99, maxDiff, maxAlphaDiff, psnr, nonzeroPixelsA, nonzeroPixelsB, totalPixels };
}

const workDir = await mkdtemp(join(tmpdir(), "hypit-backend-parity-"));
const mediaDir = join(workDir, "media");
await mkdir(mediaDir, { recursive: true });

try {
  console.log("[1/4] Synthesizing deterministic parity media & 3D LUT...");
  const clipAPath = join(mediaDir, "clip-a.mp4");
  const clipBPath = join(mediaDir, "clip-b.mp4");
  const rot90Path = join(mediaDir, "oracle-rot90.mp4");
  const bt601Path = join(mediaDir, "oracle-bt601.mp4");
  const overlayPngPath = join(mediaDir, "overlay-alpha.png");
  const lutCubePath = join(mediaDir, "parity-lut.cube");

  const writePattern = async (file, w, h, pixelAt) => {
    const buf = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const [r, g, b] = pixelAt(x, y);
        const off = (y * w + x) * 3;
        buf[off] = r; buf[off + 1] = g; buf[off + 2] = b;
      }
    }
    await writeFile(file, buf);
  };

  await Promise.all([
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1",
      "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "+faststart", clipAPath,
    ]),
    ffmpeg([
      "-f", "lavfi", "-i", "smptehdbars=s=640x360:r=30:d=1",
      "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof", clipBPath,
    ]),
    ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x22cc88@0.85:s=240x80:d=1",
      "-frames:v", "1", "-pix_fmt", "rgba", overlayPngPath,
    ]),
    (async () => {
      const rotRaw = join(mediaDir, "rot.rgb");
      const rotTmp = join(mediaDir, "rot-tmp.mp4");
      await writePattern(rotRaw, 320, 180, (x, y) => {
        if (x < 160 && y < 90) return [220, 40, 40];
        if (x >= 160 && y < 90) return [40, 200, 40];
        if (x < 160 && y >= 90) return [40, 80, 220];
        return [230, 210, 40];
      });
      await ffmpeg([
        "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "320x180", "-r", "30", "-i", rotRaw,
        "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        rotTmp,
      ]);
      await ffmpeg(["-display_rotation", "-90", "-i", rotTmp, "-c", "copy", "-movflags", "+faststart", rot90Path]);
    })(),
    (async () => {
      const raw = join(mediaDir, "bt601.rgb");
      const h264 = join(mediaDir, "bt601.h264");
      await writePattern(raw, 210, 160, (x) => (x < 70 ? [220, 40, 40] : x < 140 ? [40, 200, 40] : [40, 80, 220]));
      await ffmpeg([
        "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "210x160", "-r", "30", "-i", raw,
        "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt601",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
        "-f", "h264", h264,
      ]);
      await ffmpeg([
        "-r", "30", "-i", h264, "-c:v", "copy",
        "-colorspace", "smpte170m", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-movflags", "+faststart", bt601Path,
      ]);
    })(),
    (async () => {
      const size = 17;
      const lines = ['TITLE "Hypit Parity Warm-Teal 17"', `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"];
      const clamp01 = (v) => Math.max(0, Math.min(1, v));
      for (let b = 0; b < size; b += 1) {
        const bf = b / (size - 1);
        for (let g = 0; g < size; g += 1) {
          const gf = g / (size - 1);
          for (let r = 0; r < size; r += 1) {
            const rf = r / (size - 1);
            const luma = 0.2126 * rf + 0.7152 * gf + 0.0722 * bf;
            const ro = clamp01(rf * 1.06 + 0.04 * luma * (1 - luma));
            const go = clamp01(gf * 1.01 + 0.02 * (1 - luma));
            const bo = clamp01(bf * 0.94 + 0.06 * (1 - luma) * (1 - luma));
            lines.push(`${ro.toFixed(6)} ${go.toFixed(6)} ${bo.toFixed(6)}`);
          }
        }
      }
      await writeFile(lutCubePath, lines.join("\n") + "\n", "utf8");
    })(),
  ]);

  const mediaItem = (id, assetPath, startSec, durSec, opts = {}) => ({
    id, kind: "present", source: "media", asset: { path: assetPath },
    start: typeof startSec === "number" ? sec(startSec) : startSec,
    duration: typeof durSec === "number" ? sec(durSec) : durSec,
    enabled: true,
    sourceTime: linearMap(
      typeof durSec === "number" ? durSec : Number(durSec.ticks),
      typeof durSec === "number" ? 1 : durSec.timeBase.denominator,
      0, 1,
    ),
    picture: {
      frame: opts.frame ?? { width: 640, height: 360, fit: "fill" },
      ...(opts.transform === undefined ? {} : { transform: opts.transform }),
      ...(opts.opacity === undefined ? {} : { opacity: opts.opacity }),
      ...(opts.blendMode === undefined ? {} : { blendMode: opts.blendMode }),
      ...(opts.processes === undefined ? {} : { processes: opts.processes }),
    },
  });

  async function renderAllScenesOnBackend(backend) {
    process.env.HYPIT_GPU_BACKEND = backend;
    const runDir = join(workDir, `run-${backend}`);
    const cacheRoot = join(runDir, "cache");
    const dataRoot = join(runDir, "data");
    const projRoot = join(runDir, "project");
    const outDir = join(runDir, "out");
    await mkdir(outDir, { recursive: true });

    const renderRuntime = openLocalRenderRuntime({ cacheRoot });
    const app = openNodeHypitApplication({ dataRoot, cacheRoot, renderRuntime });
    try {
      const reg = await app.createProject({ root: projRoot, name: `Parity_${backend}` });
      await mkdir(join(projRoot, "node_modules", "@hypit"), { recursive: true });
      await symlink(
        join(repoRoot, "packages", "ranking-board"),
        join(projRoot, "node_modules", "@hypit", "ranking-board"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await writeFile(join(projRoot, "package.json"), JSON.stringify({
        name: "parity-project", private: true, type: "module",
        dependencies: { "@hypit/ranking-board": "1.0.0" },
      }, null, 2));

      const lease = await app.openProject({ id: reg.id });
      const host = lease.host;
      try {
        for (const pkg of ["@hypit/text-fine", "@hypit/picture-elements", "@hypit/color-fine", "@hypit/motion-fine"]) {
          await app.library.components.adoptToProject(pkg, host);
        }

        // Install deterministic nested WebGL 2 leaf component
        const compDir = join(projRoot, "components", "webgl2-leaf");
        await mkdir(compDir, { recursive: true });
        await writeFile(join(compDir, "scene.ts"), [
          "export default function createWebGl2Leaf(canvas: HTMLCanvasElement) {",
          '  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true })!;',
          "  const compile = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); return s; };",
          "  const vs = compile(gl.VERTEX_SHADER, `#version 300 es\nconst vec2 P[3] = vec2[3](vec2(-1,-1), vec2(3,-1), vec2(-1,3));\nout vec2 vUv;\nvoid main(){ gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); vUv = P[gl_VertexID] * 0.5 + 0.5; }`);",
          "  const fs = compile(gl.FRAGMENT_SHADER, `#version 300 es\nprecision mediump float;\nin vec2 vUv;\nuniform float uPhase;\nout vec4 outColor;\nvoid main(){ outColor = vec4((0.25 + 0.65 * vUv.x) * 0.9, (0.30 + 0.55 * abs(sin(uPhase + vUv.y * 3.14159))) * 0.9, (0.85 - 0.50 * vUv.x) * 0.9, 0.9); }`);",
          "  const prog = gl.createProgram()!; gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);",
          "  const uPhase = gl.getUniformLocation(prog, 'uPhase'); const vao = gl.createVertexArray();",
          "  return (time: { ticks: string; timeBase: { numerator: number; denominator: number } }) => {",
          "    const s = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;",
          "    gl.viewport(0, 0, canvas.width, canvas.height); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);",
          "    gl.useProgram(prog); gl.uniform1f(uPhase, s * 3.14159); gl.bindVertexArray(vao); gl.drawArrays(gl.TRIANGLES, 0, 3);",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(compDir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "webgl2-leaf", title: "WebGL2 Leaf", timeline: "card", sourceTime: () => ({ kind: "timed" }), props: {},',
          "  render: ({ clientModule }) => { const client = clientModule(); return { region: { x: 0, y: 0, width: 220, height: 140 }, visual: { kind: 'canvas', temporal: { mode: 'pure' }, dependencies: [client.dependency], prepare: client.prepare, setup: client.setup } }; },",
          "});",
        ].join("\n"), "utf8");
        await host.components.refresh();

        const adopt = async (sourcePath, mediaType) => (await host.assets.adopt({ sourcePath, mediaType })).reference.path;
        const assets = {
          clipA: await adopt(clipAPath, "video/mp4"),
          clipB: await adopt(clipBPath, "video/mp4"),
          rot90: await adopt(rot90Path, "video/mp4"),
          bt601: await adopt(bt601Path, "video/mp4"),
          overlayPng: await adopt(overlayPngPath, "image/png"),
          lutCube: (await host.assets.adoptAsset({ sourcePath: lutCubePath })).reference.path,
        };

        const scenes = [
          {
            id: "A-color-geometry-oracle",
            alpha: "opaque",
            frame: 15,
            tracks: [
              { id: "v1", kind: "picture", enabled: true, items: [mediaItem("a-rot", assets.rot90, 0, 1, { frame: { width: 180, height: 320, fit: "fill" }, transform: { x: 20, y: 20 } })] },
              { id: "v2", kind: "picture", enabled: true, items: [mediaItem("a-601", assets.bt601, 0, 1, { frame: { width: 380, height: 280, fit: "fill" }, transform: { x: 230, y: 40 } })] },
            ],
            transitions: [],
          },
          {
            id: "B-straight-alpha-overlay",
            alpha: "straight",
            frame: 10,
            tracks: [
              {
                id: "b-logo", kind: "picture", enabled: true,
                items: [{
                  id: "b-l1", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                  picture: { frame: { width: 300, height: 100, fit: "contain" }, transform: { x: 40, y: 40 } },
                }],
              },
              {
                id: "b-gl", kind: "picture", enabled: true,
                items: [{
                  id: "b-gl1", kind: "present", source: "component",
                  component: { package: "local/webgl2-leaf", symbol: "webgl2-leaf" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { frame: { width: 220, height: 140, fit: "fill" }, transform: { x: 360, y: 170 } },
                }],
              },
            ],
            transitions: [],
          },
          {
            id: "C-components-dissolve-shadow",
            alpha: "opaque",
            frame: 15,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [
                  mediaItem("c-a", assets.clipA, sec(0), sec(1, 2)),
                  mediaItem("c-b", assets.clipB, sec(1, 2), sec(1, 2)),
                ],
              },
              {
                id: "v2", kind: "picture", enabled: true,
                items: [mediaItem("c-pip", assets.overlayPng, 0, 1, {
                  frame: { width: 220, height: 80, fit: "fill" },
                  transform: { x: 380, y: 240 },
                  processes: [
                    { id: "c-rnd", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 14 } },
                    { id: "c-shd", operator: { package: "@hypit/motion-fine", symbol: "shadow" }, enabled: true, parameters: { color: "#000000", opacity: 60, offset: [8, 10], blur: 18 } },
                  ],
                })],
              },
              {
                id: "c-txt", kind: "picture", enabled: true,
                items: [{
                  id: "c-t1", kind: "present", source: "component",
                  component: { package: "@hypit/text-fine", symbol: "fine" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {
                    typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 32, fontWeight: 700, lineHeight: 1.15, letterSpacingPx: 0, wordSpacingPx: 0 },
                    paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
                    children: [{ kind: "text", id: "h", text: "WEBGPU VS WEBGL2 PARITY" }],
                    placement: { kind: "paragraph", align: "center" },
                  },
                  picture: { frame: { width: 520, height: 50, fit: "contain" }, transform: { x: 60, y: 20 } },
                }],
              },
              {
                id: "c-brd", kind: "picture", enabled: true,
                items: [{
                  id: "c-b1", kind: "present", source: "component",
                  component: { package: "@hypit/ranking-board", symbol: "tier-board" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { frame: { width: 190, height: 130, fit: "contain" }, transform: { x: 40, y: 180 } },
                }],
              },
            ],
            transitions: [{
              id: "tr-diss", outgoing: "c-a", incoming: "c-b", duration: sec(1, 3),
              operator: { package: "@hypit/motion-fine", symbol: "dissolve" }, parameters: {},
            }],
          },
          {
            id: "D-wgsl-fx-wipe-mask-blends",
            alpha: "opaque",
            frame: 15,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [
                  mediaItem("d-a", assets.clipA, sec(0), sec(1, 2)),
                  mediaItem("d-b", assets.clipB, sec(1, 2), sec(1, 2)),
                ],
              },
              {
                id: "v2", kind: "picture", enabled: true,
                items: [mediaItem("d-fx", assets.clipA, 0, 1, {
                  frame: { width: 250, height: 150, fit: "cover" },
                  transform: { x: 40, y: 40 },
                  blendMode: "overlay",
                  processes: [
                    { id: "d-chr", operator: { package: "@hypit/motion-fine", symbol: "chromatic" }, enabled: true, parameters: { offset: 8, angle: 20, intensity: 100 } },
                    { id: "d-pix", operator: { package: "@hypit/motion-fine", symbol: "pixelate" }, enabled: true, parameters: { cellSize: 8 } },
                    { id: "d-blr", operator: { package: "@hypit/motion-fine", symbol: "blur" }, enabled: true, parameters: { radius: 24 } },
                    {
                      id: "d-msk", operator: { package: "@hypit/motion-fine", symbol: "mask" }, enabled: true,
                      parameters: {
                        masks: [{ id: "m1", mode: "add", opacity: 100, invert: false, path: { closed: true, points: [{ p: [0.12, 0.12] }, { p: [0.88, 0.12] }, { p: [0.88, 0.88] }, { p: [0.12, 0.88] }] } }],
                        feather: 12, expansion: 0, opacity: 95, invert: true,
                      },
                    },
                    { id: "d-bdr", operator: { package: "@hypit/motion-fine", symbol: "border" }, enabled: true, parameters: { color: "#ffd84a", width: 4 } },
                  ],
                })],
              },
              {
                id: "v3", kind: "picture", enabled: true,
                items: [{
                  id: "d-shp", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "capsule", fill: "#3366dd", stroke: "#ffffff", strokeWidth: 3 },
                  picture: { frame: { width: 220, height: 80, fit: "contain" }, transform: { x: 370, y: 230 }, blendMode: "multiply" },
                }],
              },
            ],
            transitions: [{
              id: "tr-wipe", outgoing: "d-a", incoming: "d-b", duration: sec(1, 3),
              operator: { package: "@hypit/motion-fine", symbol: "wipe" },
              parameters: { direction: "right", softness: 12, easing: "ease-in-out" },
            }],
          },
          {
            id: "E-color-fine-lut-curves-hsl-detail",
            alpha: "opaque",
            frame: 15,
            tracks: [
              { id: "v1", kind: "picture", enabled: true, items: [mediaItem("e-v", assets.clipB, 0, 1)] },
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "e-grade", kind: "adjust", start: sec(0), duration: sec(1), enabled: true,
                  processes: [{
                    id: "e-gp", operator: { package: "@hypit/color-fine", symbol: "grade" }, enabled: true,
                    assets: { lut: { path: assets.lutCube } },
                    parameters: {
                      lut: { amount: 0.7 },
                      exposure: 0.12, contrast: 0.15, highlights: -0.1, shadows: 0.18, rolloff: 0.25,
                      temperature: 0.1, tint: -0.06, saturation: 0.14, vibrance: 0.2, fade: 0.06,
                      sharpen: 0.4, clarity: 0.3, vignette: -0.3, grain: 0.08,
                      wheels: { amount: 0.85, shadows: { a: -0.02, b: -0.03, lightness: 0.02 }, highlights: { a: 0.02, b: 0.02 } },
                      hsl: [{ id: "r1", color: "#F04343", range: "hue", radius: 45, hue: 15, saturation: 0.25, lightness: 0.06 }],
                      curves: {
                        luma: [{ id: "s", x: 0, y: 0 }, { id: "m", x: 0.5, y: 0.55 }, { id: "e", x: 1, y: 1 }],
                        red: [{ id: "s", x: 0, y: 0 }, { id: "m", x: 0.5, y: 0.54 }, { id: "e", x: 1, y: 1 }],
                        hueToSaturation: [{ id: "s", x: 0, y: 0 }, { id: "m", x: 0.5, y: 0.2 }, { id: "e", x: 1, y: 0 }],
                      },
                    },
                  }],
                }],
              },
            ],
            transitions: [],
          },
          {
            id: "F-space3d-bsp-and-mp4-export",
            alpha: "opaque",
            frame: 15,
            alsoExportMp4: true,
            tracks: [
              { id: "v1", kind: "picture", enabled: true, items: [mediaItem("f-bg", assets.clipA, 0, 1)] },
              {
                id: "sp-3d", kind: "space", enabled: true,
                tracks: [
                  {
                    id: "sp-a", kind: "picture", enabled: true,
                    items: [mediaItem("f-3da", assets.overlayPng, 0, 1, {
                      frame: { width: 260, height: 160, fit: "fill" },
                      transform: { x: 190, y: 100, rotationY: 42 },
                    })],
                  },
                  {
                    id: "sp-b", kind: "picture", enabled: true,
                    items: [{
                      id: "f-3db", kind: "present", source: "component",
                      component: { package: "local/webgl2-leaf", symbol: "webgl2-leaf" },
                      start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                      parameters: {},
                      picture: { frame: { width: 260, height: 160, fit: "fill" }, transform: { x: 190, y: 100, rotationY: -42 }, blendMode: "screen" },
                    }],
                  },
                ],
              },
            ],
            transitions: [],
          },
        ];

        const delivery = openNleDeliveryService({ host, executor: renderRuntime.video });
        const captured = new Map();
        try {
          for (const scene of scenes) {
            const base = createNleProject({ id: `parity-${scene.id}`, name: scene.id, canvas: { width: 640, height: 360 } });
            const project = {
              ...base,
              compositions: [{
                ...base.compositions[0],
                picture: { canvas: { width: 640, height: 360 }, tracks: scene.tracks, transitions: scene.transitions },
              }],
            };
            const docName = `timeline-${scene.id}.svml`;
            await writeFile(join(projRoot, docName), serializeNleProject(project), "utf8");
            const comp = await prepareNleCompilation({ host, document: docName, snapshot: project, pictureOnly: true });
            const prog = comp.compilePicture({
              frameRate: { numerator: 30, denominator: 1 },
              frames: [scene.frame],
              canvas: { width: 640, height: 360, background: scene.alpha === "straight" ? "#000000" : "#101418", alpha: scene.alpha },
            });
            const pngBytes = await renderRuntime.picture.capture({
              program: prog,
              picture: scene.alpha === "straight" ? { alpha: "straight" } : { alpha: "opaque", matte: "#101418" },
              frames: [0],
            });
            const observedBackend = renderRuntime.renderClientProfile()?.gpuBackend;
            assert(observedBackend === backend,
              `${scene.id}: expected backend="${backend}" but observed "${observedBackend ?? "unknown"}"`);

            const pngPath = join(outDir, `${scene.id}.png`);
            await writeFile(pngPath, pngBytes);
            const rgba = await decodeRgbaBuffer(pngPath, 0);
            const entry = { rgba, mp4Frames: undefined };

            if (scene.alsoExportMp4) {
              const handle = await delivery.start({
                document: docName,
                destination: `exports/${scene.id}.mp4`,
                profile: {
                  picture: {
                    width: 640, height: 360,
                    frameRate: { numerator: 30, denominator: 1 },
                    background: "#101418",
                    quality: "high",
                    smartRender: false,
                  },
                },
              });
              let done;
              while (true) {
                const obs = delivery.observe(handle);
                if (obs.state !== "queued" && obs.state !== "running") { done = obs; break; }
                await new Promise(r => setTimeout(r, 50));
              }
              assert(done.state === "complete", `${scene.id} [${backend}] MP4 export failed: ${done.diagnostic ?? "unknown"}`);
              assert(renderRuntime.renderClientProfile()?.gpuBackend === backend,
                `${scene.id} MP4 export backend mismatch`);
              entry.mp4Frames = {
                f0: await decodeRgbaBuffer(done.result.resource.address, 0),
                f15: await decodeRgbaBuffer(done.result.resource.address, 15),
                f29: await decodeRgbaBuffer(done.result.resource.address, 29),
              };
            }
            captured.set(scene.id, entry);
          }
        } finally {
          delivery.close();
        }
        return captured;
      } finally {
        await lease.close();
      }
    } finally {
      await app.close();
      await renderRuntime.close();
      // Reclaim per-backend temp dir immediately once buffers are in memory (disk headroom discipline)
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  console.log("[2/4] Rendering all 6 parity scenes on native WebGPU backend...");
  const webgpuResults = await renderAllScenesOnBackend("webgpu");

  console.log("[3/4] Rendering all 6 parity scenes on isolated WebGL 2 backend...");
  const webgl2Results = await renderAllScenesOnBackend("webgl2");

  console.log("[4/4] Computing pixel-by-pixel WebGPU vs WebGL 2 parity...");
  const rows = [];

  for (const [sceneId, gpuEntry] of webgpuResults.entries()) {
    const glEntry = webgl2Results.get(sceneId);
    assert(glEntry !== undefined, `Missing WebGL 2 capture for ${sceneId}`);
    const stats = computeRgbaParity(gpuEntry.rgba, glEntry.rgba);

    assert(stats.nonzeroPixelsA > 10_000 && stats.nonzeroPixelsB > 10_000,
      `${sceneId}: frame looks unexpectedly dark/empty (webgpu=${stats.nonzeroPixelsA}, webgl2=${stats.nonzeroPixelsB})`);
    assert(stats.mae <= 1.0,
      `${sceneId}: lossless preview MAE=${stats.mae.toFixed(4)} exceeded 1.0/255 (p99=${stats.p99}, max=${stats.maxDiff})`);
    assert(stats.p99 <= 2,
      `${sceneId}: lossless preview P99=${stats.p99} exceeded 2/255 (MAE=${stats.mae.toFixed(4)}, max=${stats.maxDiff})`);
    assert(stats.psnr >= 42,
      `${sceneId}: lossless preview PSNR=${stats.psnr.toFixed(2)}dB below 42dB`);
    if (sceneId.startsWith("B-")) {
      assert(stats.alphaMae <= 0.5,
        `${sceneId}: straight-alpha MAE=${stats.alphaMae.toFixed(4)} exceeded 0.5/255 (maxAlphaDiff=${stats.maxAlphaDiff})`);
    }

    const psnrLabel = Number.isFinite(stats.psnr) ? `${stats.psnr.toFixed(2)} dB` : "∞ dB";
    console.log(`  PASS ${sceneId} (lossless PNG) | MAE=${stats.mae.toFixed(4)}/255 | P99=${stats.p99} | max=${stats.maxDiff} | alphaMAE=${stats.alphaMae.toFixed(4)} | PSNR=${psnrLabel}`);
    rows.push(`| ${sceneId} (PNG) | ${stats.mae.toFixed(4)} | ${stats.p99} | ${stats.maxDiff} | ${stats.alphaMae.toFixed(4)} | ${psnrLabel} | PASS |`);

    if (gpuEntry.mp4Frames && glEntry.mp4Frames) {
      for (const frameTag of ["f0", "f15", "f29"]) {
        const mp4Stats = computeRgbaParity(gpuEntry.mp4Frames[frameTag], glEntry.mp4Frames[frameTag]);
        assert(mp4Stats.mae <= 3.0,
          `${sceneId} MP4 ${frameTag}: MAE=${mp4Stats.mae.toFixed(4)} exceeded 3.0/255`);
        assert(mp4Stats.psnr >= 36,
          `${sceneId} MP4 ${frameTag}: PSNR=${mp4Stats.psnr.toFixed(2)}dB below 36dB`);
        const mp4Psnr = Number.isFinite(mp4Stats.psnr) ? `${mp4Stats.psnr.toFixed(2)} dB` : "∞ dB";
        console.log(`  PASS ${sceneId} (MP4 ${frameTag}) | MAE=${mp4Stats.mae.toFixed(4)}/255 | P99=${mp4Stats.p99} | max=${mp4Stats.maxDiff} | PSNR=${mp4Psnr}`);
        rows.push(`| ${sceneId} (MP4 ${frameTag}) | ${mp4Stats.mae.toFixed(4)} | ${mp4Stats.p99} | ${mp4Stats.maxDiff} | - | ${mp4Psnr} | PASS |`);
      }
    }
  }

  const markdown = [
    `### WebGPU vs WebGL 2 Direct Pixel Parity (${process.platform}/${process.arch})`,
    "",
    "| Scene | MAE (/255) | P99 (/255) | Max Diff | Alpha MAE | PSNR | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | :---: |",
    ...rows,
    "",
  ].join("\n");
  console.log("\n" + markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + "\n", "utf8");
  }
  console.log("ALL WEBGPU VS WEBGL 2 PIXEL PARITY CHECKS PASSED!");
} finally {
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
}
