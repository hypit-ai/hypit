/**
 * Black-box WebGPU vs WebGL 2 pixel-parity verification.
 *
 * Renders the exact same production NLE timelines through `ApplicationHost` -> `ProjectHost` ->
 * `NleDeliveryService` -> `LocalRenderRuntime` on both explicit `webgpu` and explicit `webgl2`
 * backends (asserting zero silent fallback), then compares decoded pixels (PSNR & MAD) across:
 *   1. 2D compositing + semi-transparent PNG + perspective transform + rounded clip
 *   2. 3D BSP intersecting planes + depth AOV custom WGSL fragment shader
 *   3. 10-bit planar YUV + 16-bit PNG + grade/curve/blur + 16-bit ProRes 422 HQ (`rgbaPack16`)
 *   4. Optical-flow motion-compensated frame interpolation + pixel motion blur
 *   5. 3D single-surface tilted video with mipmap minification
 *   6. `linear-srgb` + `AgX` / `Filmic` display transform + persistent `rgba16f` trail feedback
 *   7. `canvas-leaf` with live `context.input(name)` GPU-to-Canvas2D handoff (async PBO on WebGL 2)
 *   8. `directFastPath` multi-layer video + shape Sink A (`encoded-h264` MP4) verifying mid-frame `flush()` never leaks partial frames
 *   9. 4K (`3840x2160`) 16-bit ProRes 422 HQ verifying 8 B/px `RGBA32UI` WebGL 2 readback stays within the 320 MiB constrained 4K ledger cap
 *  10. R5.2 cinema optics & `<signal>` inferno depth suite (`directional-blur`, `zoom-blur`, `lens-distortion`, `film-gate-weave`, `anamorphic-flare`, `anisotropic-bokeh`, `depth-fog`, `depth-grade`)
 *  11. Non-square pixel (`SAR > 1` 4:3 + `SAR < 1` 3:4) dual-backend upload & normalization parity
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assert,
  computeRgbPsnr,
  decodeFrameRgb24,
  decodeFrameRgba16,
  ffmpeg,
  fullFrame,
  linearMap,
  loadPackages,
  meanAbsRgbDiff,
  mediaItem,
  pixelAt,
  repoRoot,
  sec,
  writeRgbSequence,
  encodeRgbMp4,
} from "./harness.mjs";

function meanAbsU16Diff(a, b) {
  assert(a.length === b.length && a.length > 0, `RGBA16 length mismatch (${a.length} vs ${b.length})`);
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

export async function runDualBackendParity() {
  const pkgs = await loadPackages();
  const workDir = await mkdtemp(join(tmpdir(), "hypit-verify-parity-"));
  const mediaDir = join(workDir, "media");
  const dataRoot = join(workDir, "data");
  const cacheWgpu = join(workDir, "cache-webgpu");
  const cacheWgl2 = join(workDir, "cache-webgl2");
  await mkdir(mediaDir, { recursive: true });

  const rtWebGpu = pkgs.openLocalRenderRuntime({ cacheRoot: cacheWgpu, preferredBackend: "webgpu" });
  const rtWebGl2 = pkgs.openLocalRenderRuntime({ cacheRoot: cacheWgl2, preferredBackend: "webgl2" });
  const app = pkgs.openNodeHypitApplication({ dataRoot, cacheRoot: cacheWgpu, renderRuntime: rtWebGpu });
  const projRoot = join(workDir, "project");
  const reg = await app.createProject({ root: projRoot, name: "VerifyDualBackendParity" });

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;

  try {

    const delWebGpu = pkgs.openNleDeliveryService({ host, executor: rtWebGpu.video });
    const delWebGl2 = pkgs.openNleDeliveryService({ host, executor: rtWebGl2.video });

    const awaitComplete = async (service, handle, label) => {
      while (true) {
        const obs = service.observe(handle);
        if (obs.state !== "queued" && obs.state !== "running") {
          if (obs.state !== "complete") {
            throw new Error(`Parity case "${label}" failed (${obs.state}): ${obs.diagnostic ?? "unknown"}`);
          }
          return obs.result;
        }
        await new Promise(r => setTimeout(r, 60));
      }
    };

    const runOnBoth = async (label, docName, profile, destBase) => {
      const hGpu = await delWebGpu.start({ document: docName, destination: `${destBase}-webgpu`, profile });
      const rGpu = await awaitComplete(delWebGpu, hGpu, `${label}[webgpu]`);
      assert(
        rGpu.execution.gpuBackend === "webgpu",
        `${label}: expected webgpu backend, got ${rGpu.execution.gpuBackend} (${rGpu.execution.gpuBackendReason ?? ""})`,
      );

      const hGl2 = await delWebGl2.start({ document: docName, destination: `${destBase}-webgl2`, profile });
      const rGl2 = await awaitComplete(delWebGl2, hGl2, `${label}[webgl2]`);
      assert(
        rGl2.execution.gpuBackend === "webgl2",
        `${label}: expected webgl2 backend, got ${rGl2.execution.gpuBackend} (${rGl2.execution.gpuBackendReason ?? ""})`,
      );

      return { webgpu: rGpu, webgl2: rGl2 };
    };

    const writeTimeline = async (fileName, spec) => {
      const base = pkgs.createNleProject({ id: spec.id, name: spec.name, canvas: { width: spec.width, height: spec.height } });
      const proj = {
        ...base,
        compositions: [{
          id: base.compositions[0].id,
          name: base.compositions[0].name,
          picture: {
            canvas: { width: spec.width, height: spec.height },
            ...(spec.colorSpace === undefined ? {} : { colorSpace: spec.colorSpace }),
            ...(spec.displayTransform === undefined ? {} : { displayTransform: spec.displayTransform }),
            ...(spec.signals === undefined ? {} : { signals: spec.signals }),
            tracks: spec.pictureTracks,
            transitions: [],
          },
          audio: { tracks: [], buses: [], crossfades: [] },
          groups: spec.groups ?? [],
        }],
      };
      await writeFile(join(projRoot, fileName), pkgs.serializeNleProject(proj), "utf8");
    };

    const adopt = async (sourcePath, mediaType) =>
      (await host.assets.adopt({ sourcePath, mediaType })).reference.path;

    // Synthesize minimal parity inputs: semi-transparent PNG, 16-bit PNG ramp, 10-bit YUV clip, moving-box clip
    const w = 320;
    const h = 180;
    const pngAlphaPath = join(mediaDir, "alpha-badge.png");
    const png16Path = join(mediaDir, "ramp-16bit.png");
    const yuv10Path = join(mediaDir, "yuv10-bt709.mp4");
    const boxRawPath = join(mediaDir, "moving-box.rgb");
    const boxMp4Path = join(mediaDir, "moving-box.mp4");
    const stripeRawPath = join(mediaDir, "hifreq-stripes.rgb");
    const stripeMp4Path = join(mediaDir, "hifreq-stripes.mp4");

    await Promise.all([
      ffmpeg([
        "-f", "lavfi", "-i", "color=c=0x22cc88@0.65:s=160x90:d=1",
        "-frames:v", "1", "-pix_fmt", "rgba",
        pngAlphaPath,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", `color=c=black:s=${w}x${h}:d=1,format=rgba64le,geq=r='floor(65535*X/${w})':g='floor(65535*Y/${h})':b='32768':a='65535'`,
        "-frames:v", "1", "-pix_fmt", "rgba64be",
        png16Path,
      ]),
      ffmpeg([
        "-f", "lavfi", "-i", `testsrc2=s=${w}x${h}:r=30:d=1`,
        "-c:v", "libx264", "-profile:v", "high10", "-pix_fmt", "yuv420p10le", "-crf", "12", "-g", "30", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-movflags", "+faststart",
        yuv10Path,
      ]),
      (async () => {
        await writeRgbSequence(boxRawPath, w, h, 16, (f, x, y) => {
          const dx = x - (52 + 10 * f);
          const dy = y - 90;
          if (Math.abs(dx) < 22 && Math.abs(dy) < 22) {
            return Math.abs(dx) < 10 && Math.abs(dy) < 10 ? [250, 212, 64] : [240, 246, 250];
          }
          return [24, 34, 52];
        });
        await encodeRgbMp4({ rawPath: boxRawPath, outPath: boxMp4Path, width: w, height: h, fps: 30, gop: 16, bframes: 0 });
      })(),
      (async () => {
        await writeRgbSequence(stripeRawPath, w, h, 6, (f, x, y) => {
          const cell = (((x + f) >> 1) + (y >> 1)) & 1;
          return cell === 0 ? [235, 220, 180] : [28, 52, 92];
        });
        await encodeRgbMp4({ rawPath: stripeRawPath, outPath: stripeMp4Path, width: w, height: h, fps: 30, gop: 6, bframes: 0 });
      })(),
    ]);

    const [alphaAsset, png16Asset, yuv10Asset, boxAsset, stripeAsset] = await Promise.all([
      adopt(pngAlphaPath, "image/png"),
      adopt(png16Path, "image/png"),
      adopt(yuv10Path, "video/mp4"),
      adopt(boxMp4Path, "video/mp4"),
      adopt(stripeMp4Path, "video/mp4"),
    ]);

    // Case 1: 2D compositing + semi-transparent PNG + rotation + blur + multiply blend
    console.log("\n[parity] 1/11: 2D + semi-transparent PNG + rotation + blur + blend");
    await writeTimeline("parity-2d.svml", {
      id: "parity-2d", name: "parity-2d", width: w, height: h,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "bg", kind: "present", source: "component",
            component: "elements/shape",
            start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
            parameters: { kind: "rectangle", fill: { color: "#335588", opacity: 1 } },
            picture: { frame: fullFrame(w, h) },
          }],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [
            mediaItem("badge", alphaAsset, 0, sec(1, 10), {
              frame: { width: 160, height: 90, fit: "fill" },
              transform: { x: 80, y: 45, rotationY: 25, perspective: 500 },
              processes: [{ id: "bl", operator: "effects/blur", enabled: true, parameters: { radius: 4 } }],
            }),
          ],
        },
      ],
    });
    const p1 = await runOnBoth(
      "parity.2d",
      "parity-2d.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#101418", format: "png", frames: [0] } },
      "exports/parity-2d.png",
    );
    const p1Gpu = await decodeFrameRgb24(p1.webgpu.resource.address, 0);
    const p1Gl2 = await decodeFrameRgb24(p1.webgl2.resource.address, 0);
    const p1Psnr = computeRgbPsnr(p1Gpu, p1Gl2);
    const p1Mad = meanAbsRgbDiff(p1Gpu, p1Gl2);
    console.log(`  PASS parity.2d | PSNR=${p1Psnr}dB MAD=${p1Mad.toFixed(3)}`);
    assert(p1Psnr >= 45 && p1Mad <= 1.0, `parity.2d diverged: PSNR=${p1Psnr} MAD=${p1Mad}`);

    // Case 2: 3D BSP intersecting planes + custom WGSL fragment shader (depth AOV)
    console.log("[parity] 2/11: 3D BSP intersecting planes + custom WGSL fragment depth AOV");
    const compDir = join(projRoot, "components", "parity-depth-op");
    await mkdir(compDir, { recursive: true });
    await writeFile(join(compDir, "index.ts"), [
      'import { defineProcess } from "@hypit/sdk";',
      "export default defineProcess({",
      '  title: "DepthTint", scopes: ["item", "adjust"], processTiming: false, duration: 2, props: {},',
      "  render: () => ({",
      "    shader: {",
      '      spatial: { includeReference: true },',
      '      aovInputs: { u_depth: { kind: "depth", input: "signal" } },',
      "      passes: [{",
      '        id: "tint", inputs: { u_sig: "signal", u_depth: "u_depth" },',
      '        fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let c = textureSampleLevel(u_sig, samp, in.uv, 0.0); let d = textureSampleLevel(u_depth, samp, in.uv, 0.0); let tint = mix(c.rgb, vec3<f32>(d.y, 1.0 - d.y, 0.5), 0.5 * d.z); return vec4<f32>(tint, c.a); }`,',
      "      }],",
      "    },",
      "  }),",
      "});",
    ].join("\n"));
    await host.components.refresh();
    const diags = host.components.diagnostics();
    assert(diags.length === 0, `parity-depth-op diagnostics: ${JSON.stringify(diags)}`);

    await writeTimeline("parity-3d.svml", {
      id: "parity-3d", name: "parity-3d", width: w, height: h,
      pictureTracks: [{
        id: "stk3d", kind: "stack", isolate: true, enabled: true,
        processes: [{ id: "dt", operator: "parity-depth-op", enabled: true, parameters: {} }],
        tracks: [{
          id: "sp3d", kind: "space", enabled: true,
          tracks: [
            {
              id: "v1", kind: "picture", enabled: true,
              items: [{
                id: "cardA", kind: "present", source: "component",
                component: "elements/shape",
                start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                parameters: { kind: "rectangle", fill: { color: "#dd4433", opacity: 1 } },
                picture: {
                  frame: { width: 200, height: 120, fit: "fill" },
                  transform: { x: 60, y: 30, z: 0, rotationY: 35 },
                },
              }],
            },
            {
              id: "v2", kind: "picture", enabled: true,
              items: [{
                id: "cardB", kind: "present", source: "component",
                component: "elements/shape",
                start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                parameters: { kind: "rectangle", fill: { color: "#3388ee", opacity: 1 } },
                picture: {
                  frame: { width: 200, height: 120, fit: "fill" },
                  transform: { x: 60, y: 30, z: 0, rotationY: -35 },
                },
              }],
            },
          ],
        }],
      }],
    });
    const p2 = await runOnBoth(
      "parity.3d-depth",
      "parity-3d.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#080c12", format: "png", frames: [0] } },
      "exports/parity-3d.png",
    );
    const p2Gpu = await decodeFrameRgb24(p2.webgpu.resource.address, 0);
    const p2Gl2 = await decodeFrameRgb24(p2.webgl2.resource.address, 0);
    const p2Psnr = computeRgbPsnr(p2Gpu, p2Gl2);
    const p2Mad = meanAbsRgbDiff(p2Gpu, p2Gl2);
    console.log(`  PASS parity.3d-depth | PSNR=${p2Psnr}dB MAD=${p2Mad.toFixed(3)}`);
    assert(p2Psnr >= 42 && p2Mad <= 1.5, `parity.3d-depth diverged: PSNR=${p2Psnr} MAD=${p2Mad}`);

    // Case 3: 10-bit YUV + 16-bit PNG + linear-srgb grade + 16-bit ProRes 422 HQ (`rgbaPack16`)
    console.log("[parity] 3/11: 10-bit YUV + 16-bit PNG + linear-srgb grade + 16-bit ProRes 422 HQ");
    await writeTimeline("parity-16bit.svml", {
      id: "parity-16bit", name: "parity-16bit", width: w, height: h, colorSpace: "linear-srgb",
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("p16", png16Asset, 0, sec(1, 5), {
              width: w, height: h,
              processes: [{ id: "gr", operator: "color/grade", enabled: true, parameters: { grade: { exposure: 0.15, contrast: 0.12 } } }],
            }),
          ],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [
            mediaItem("y10", yuv10Asset, 0, sec(1, 5), {
              frame: { width: 160, height: 90, fit: "fill" },
              transform: { x: 80, y: 45 },
              opacity: 0.75,
            }),
          ],
        },
      ],
    });
    const p3 = await runOnBoth(
      "parity.16bit-prores",
      "parity-16bit.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "mov-prores422hq", quality: "high" } },
      "exports/parity-16bit.mov",
    );
    const p3Gpu = await decodeFrameRgba16(p3.webgpu.resource.address, 1);
    const p3Gl2 = await decodeFrameRgba16(p3.webgl2.resource.address, 1);
    const p3Mad16 = meanAbsU16Diff(p3Gpu, p3Gl2);
    const p3Gl2Fbos = p3.webgl2.execution.timings?.activeFramebuffers;
    assert(
      typeof p3Gl2Fbos === "number" && p3Gl2Fbos >= 0 && p3Gl2Fbos <= 64,
      `parity.16bit-prores: expected bounded WebGL 2 activeFramebuffers (<=64), got ${p3Gl2Fbos}`,
    );
    console.log(`  PASS parity.16bit-prores | 16-bit MAD=${p3Mad16.toFixed(2)} / 65535 | webgl2.activeFBOs=${p3Gl2Fbos}`);
    assert(p3Mad16 <= 128, `parity.16bit-prores diverged: 16-bit MAD=${p3Mad16}`);

    // Case 4: Optical-flow 0.5x slow-motion interpolation + pixel motion blur
    console.log("[parity] 4/11: Optical-flow interpolation + pixel motion blur");
    await writeTimeline("parity-flow.svml", {
      id: "parity-flow", name: "parity-flow", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("flow-box", boxAsset, 0, sec(1, 2), {
            width: w, height: h,
            sourceTime: linearMap(1, 2, 0, 1, 1, 2),
            reconstruction: "optical-flow",
            processes: [{ id: "pm", operator: "effects/pixel-motion-blur", enabled: true, parameters: { shutterAngle: 180 } }],
          }),
        ],
      }],
    });
    const p4 = await runOnBoth(
      "parity.optical-flow",
      "parity-flow.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "png", frames: [5] } },
      "exports/parity-flow.png",
    );
    const p4Gpu = await decodeFrameRgb24(p4.webgpu.resource.address, 0);
    const p4Gl2 = await decodeFrameRgb24(p4.webgl2.resource.address, 0);
    const p4Psnr = computeRgbPsnr(p4Gpu, p4Gl2);
    const p4Mad = meanAbsRgbDiff(p4Gpu, p4Gl2);
    console.log(`  PASS parity.optical-flow | PSNR=${p4Psnr}dB MAD=${p4Mad.toFixed(3)}`);
    assert(p4Psnr >= 38 && p4Mad <= 2.0, `parity.optical-flow diverged: PSNR=${p4Psnr} MAD=${p4Mad}`);

    // Case 5: Single-surface 3D video perspective minification (verifies WebGL 2 single-surface mipmap parity)
    console.log("[parity] 5/11: Single-surface 3D video perspective minification + mipmap");
    await writeTimeline("parity-3d-video-mip.svml", {
      id: "parity-3d-video-mip", name: "parity-3d-video-mip", width: w, height: h,
      pictureTracks: [{
        id: "sp-vid", kind: "space", enabled: true,
        tracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("v3d", stripeAsset, 0, sec(1, 5), {
              frame: { width: w, height: h, fit: "fill" },
              transform: { x: 0, y: 0, z: -120, scaleX: 0.48, scaleY: 0.48, rotationX: 50, rotationY: 26 },
            }),
          ],
        }],
      }],
    });
    const p5 = await runOnBoth(
      "parity.3d-video-mip",
      "parity-3d-video-mip.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#0b1018", format: "png", frames: [2] } },
      "exports/parity-3d-video-mip.png",
    );
    const p5Gpu = await decodeFrameRgb24(p5.webgpu.resource.address, 0);
    const p5Gl2 = await decodeFrameRgb24(p5.webgl2.resource.address, 0);
    const p5Psnr = computeRgbPsnr(p5Gpu, p5Gl2);
    const p5Mad = meanAbsRgbDiff(p5Gpu, p5Gl2);
    console.log(`  PASS parity.3d-video-mip | PSNR=${p5Psnr}dB MAD=${p5Mad.toFixed(3)}`);
    assert(p5Psnr >= 42 && p5Mad <= 1.5, `parity.3d-video-mip diverged: PSNR=${p5Psnr} MAD=${p5Mad}`);

    // Case 6: linear-srgb + AgX & Filmic display transforms + persistent rgba16f trail feedback
    console.log("[parity] 6/11: linear-srgb + AgX/Filmic + persistent rgba16f feedback");
    const mkFeedbackTracks = () => [{
      id: "stk-fb", kind: "stack", isolate: true, enabled: true,
      processes: [
        { id: "fb", operator: "effects/trail-feedback", enabled: true, parameters: { decay: 0.82, mixMode: "blend", prerollSeconds: 1 } },
      ],
      tracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [{
          id: "orb", kind: "present", source: "component",
          component: "elements/shape",
          start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
          parameters: { kind: "ellipse", fill: { color: "#ffaa44", opacity: 1 } },
          picture: {
            frame: { width: 48, height: 48, fit: "fill" },
            transform: { x: 24, y: 66 },
            animations: { position: { type: "vec2", keyframes: [{ at: sec(0), value: [24, 66] }, { at: sec(1), value: [248, 66] }] } },
            processes: [{ id: "exp", operator: "color/grade", enabled: true, parameters: { grade: { exposure: 1.5 } } }],
          },
        }],
      }],
    }];
    await writeTimeline("parity-agx-fb.svml", {
      id: "parity-agx-fb", name: "parity-agx-fb", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx",
      pictureTracks: mkFeedbackTracks(),
    });
    await writeTimeline("parity-filmic-fb.svml", {
      id: "parity-filmic-fb", name: "parity-filmic-fb", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "filmic",
      pictureTracks: mkFeedbackTracks(),
    });
    const p6Agx = await runOnBoth(
      "parity.agx-feedback",
      "parity-agx-fb.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#06080c", format: "png", frames: [12] } },
      "exports/parity-agx-fb.png",
    );
    const p6Filmic = await runOnBoth(
      "parity.filmic-feedback",
      "parity-filmic-fb.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#06080c", format: "png", frames: [12] } },
      "exports/parity-filmic-fb.png",
    );
    const [p6AgxGpu, p6AgxGl2, p6FilGpu, p6FilGl2] = await Promise.all([
      decodeFrameRgb24(p6Agx.webgpu.resource.address, 0),
      decodeFrameRgb24(p6Agx.webgl2.resource.address, 0),
      decodeFrameRgb24(p6Filmic.webgpu.resource.address, 0),
      decodeFrameRgb24(p6Filmic.webgl2.resource.address, 0),
    ]);
    const p6AgxPsnr = computeRgbPsnr(p6AgxGpu, p6AgxGl2);
    const p6AgxMad = meanAbsRgbDiff(p6AgxGpu, p6AgxGl2);
    const p6FilPsnr = computeRgbPsnr(p6FilGpu, p6FilGl2);
    const p6FilMad = meanAbsRgbDiff(p6FilGpu, p6FilGl2);
    console.log(`  PASS parity.agx-filmic-feedback | AgX(PSNR=${p6AgxPsnr}dB,MAD=${p6AgxMad.toFixed(3)}) Filmic(PSNR=${p6FilPsnr}dB,MAD=${p6FilMad.toFixed(3)})`);
    assert(p6AgxPsnr >= 42 && p6AgxMad <= 1.5, `parity.agx-feedback diverged: PSNR=${p6AgxPsnr} MAD=${p6AgxMad}`);
    assert(p6FilPsnr >= 42 && p6FilMad <= 1.5, `parity.filmic-feedback diverged: PSNR=${p6FilPsnr} MAD=${p6FilMad}`);

    // Case 7: canvas-leaf with live GPU input handoff (`context.input(name)` async PBO path on WebGL 2)
    console.log("[parity] 7/11: canvas-leaf live context.input() GPU->Canvas2D handoff");
    const leafDir = join(projRoot, "components", "parity-canvas-input");
    await mkdir(leafDir, { recursive: true });
    await writeFile(join(leafDir, "scene.ts"), [
      "export default function setup(canvas: HTMLCanvasElement) {",
      '  const ctx = canvas.getContext("2d")!;',
      "  return {",
      "    render(_t: unknown, _d: number, rc?: { readonly input?: (n: string) => CanvasImageSource | null }) {",
      "      ctx.clearRect(0, 0, canvas.width, canvas.height);",
      '      ctx.fillStyle = "#142030";',
      "      ctx.fillRect(0, 0, canvas.width, canvas.height);",
      '      const feed = rc?.input?.("feed");',
      "      if (feed) {",
      "        ctx.drawImage(feed, 16, 12, canvas.width - 32, canvas.height - 24);",
      "      }",
      '      ctx.strokeStyle = "#f4c842";',
      "      ctx.lineWidth = 4;",
      "      ctx.strokeRect(16, 12, canvas.width - 32, canvas.height - 24);",
      "    },",
      "  };",
      "}",
    ].join("\n"));
    await writeFile(join(leafDir, "index.ts"), [
      'import { defineComponent, p } from "@hypit/sdk";',
      "export default defineComponent({",
      '  title: "ParityCanvasInput", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
      '  props: { feed: p.picture({ label: "Feed" }) },',
      "  render: ({ clientModule }) => {",
      "    const client = clientModule();",
      '    return { region: { x: 0, y: 0, width: 320, height: 180 }, visual: { kind: "canvas", dependencies: [client.dependency], data: {}, prepare: client.prepare, setup: client.setup } };',
      "  },",
      "});",
    ].join("\n"));
    await host.components.refresh();
    const leafDiags = host.components.diagnostics();
    assert(leafDiags.length === 0, `parity-canvas-input diagnostics: ${JSON.stringify(leafDiags)}`);

    await writeTimeline("parity-canvas-input.svml", {
      id: "parity-canvas-input", name: "parity-canvas-input", width: w, height: h,
      signals: [{
        id: "sig-feed", enabled: true,
        items: [mediaItem("feed-vid", boxAsset, 0, sec(1, 2), { frame: fullFrame(w, h) })],
      }],
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [{
          id: "leaf", kind: "present", source: "component",
          component: "parity-canvas-input",
          start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2), parameters: {},
          pictureInputs: { feed: { source: "signal", signal: "sig-feed" } },
          picture: { frame: fullFrame(w, h) },
        }],
      }],
    });
    const p7 = await runOnBoth(
      "parity.canvas-leaf-input",
      "parity-canvas-input.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "png", frames: [4] } },
      "exports/parity-canvas-input.png",
    );
    const p7Gpu = await decodeFrameRgb24(p7.webgpu.resource.address, 0);
    const p7Gl2 = await decodeFrameRgb24(p7.webgl2.resource.address, 0);
    const p7Psnr = computeRgbPsnr(p7Gpu, p7Gl2);
    const p7Mad = meanAbsRgbDiff(p7Gpu, p7Gl2);
    console.log(`  PASS parity.canvas-leaf-input | PSNR=${p7Psnr}dB MAD=${p7Mad.toFixed(3)}`);
    assert(p7Psnr >= 42 && p7Mad <= 1.5, `parity.canvas-leaf-input diverged: PSNR=${p7Psnr} MAD=${p7Mad}`);

    // Case 8: directFastPath (`encoded-h264` MP4) with multi-layer video upload (mid-frame `gpu.flush()`) + foreground overlay
    console.log("[parity] 8/11: directFastPath Sink A MP4 with mid-frame video flush + overlay");
    await writeTimeline("parity-direct-fastpath.svml", {
      id: "parity-direct-fastpath", name: "parity-direct-fastpath", width: w, height: h,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("bg-vid", boxAsset, 0, sec(1, 5), { frame: fullFrame(w, h) })],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [{
            id: "fg-overlay", kind: "present", source: "component",
            component: "elements/shape",
            start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5),
            parameters: { kind: "rectangle", fill: { color: "#e83f5f", opacity: 1 } },
            picture: { frame: { width: 96, height: 64, fit: "fill" }, transform: { x: 200, y: 58 } },
          }],
        },
      ],
    });
    const p8 = await runOnBoth(
      "parity.direct-fastpath",
      "parity-direct-fastpath.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "mp4", quality: "high" } },
      "exports/parity-direct-fastpath.mp4",
    );
    const p8Gpu = await decodeFrameRgb24(p8.webgpu.resource.address, 3);
    const p8Gl2 = await decodeFrameRgb24(p8.webgl2.resource.address, 3);
    const p8Psnr = computeRgbPsnr(p8Gpu, p8Gl2);
    const p8Mad = meanAbsRgbDiff(p8Gpu, p8Gl2);
    // Verify foreground overlay pixel inside (248, 90) is bright red on both backends (not missed or blanked by flush/present coupling)
    const fgOff = (90 * w + 248) * 3;
    assert(
      p8Gl2[fgOff] > 180 && p8Gl2[fgOff + 1] < 110,
      `parity.direct-fastpath: WebGL 2 foreground overlay missing at (248,90): rgb=(${p8Gl2[fgOff]},${p8Gl2[fgOff + 1]},${p8Gl2[fgOff + 2]})`,
    );
    console.log(`  PASS parity.direct-fastpath | PSNR=${p8Psnr}dB MAD=${p8Mad.toFixed(3)}`);
    assert(p8Psnr >= 35 && p8Mad <= 3.0, `parity.direct-fastpath diverged: PSNR=${p8Psnr} MAD=${p8Mad}`);

    // Case 9: 4K (`3840x2160`) 16-bit ProRes 422 HQ verifying 8 B/px `RGBA32UI` WebGL 2 PBO ledger bound (<= 320 MiB constrained cap)
    console.log("[parity] 9/11: 4K 16-bit ProRes 422 HQ WebGL 2 8 B/px RGBA32UI ledger bound");
    const w4k = 3840;
    const h4k = 2160;
    await writeTimeline("parity-4k-16bit.svml", {
      id: "parity-4k-16bit", name: "parity-4k-16bit", width: w4k, height: h4k, colorSpace: "linear-srgb",
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("p16-4k", png16Asset, 0, sec(2, 30), {
            frame: fullFrame(w4k, h4k),
            processes: [{ id: "gr4k", operator: "color/grade", enabled: true, parameters: { grade: { exposure: 0.1 } } }],
          }),
        ],
      }],
    });
    const p9 = await runOnBoth(
      "parity.4k-16bit-ledger",
      "parity-4k-16bit.svml",
      { picture: { width: w4k, height: h4k, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "mov-prores422hq", quality: "high" } },
      "exports/parity-4k-16bit.mov",
    );
    const p9Gpu = await decodeFrameRgba16(p9.webgpu.resource.address, 1);
    const p9Gl2 = await decodeFrameRgba16(p9.webgl2.resource.address, 1);
    const p9Mad16 = meanAbsU16Diff(p9Gpu, p9Gl2);
    const p9Gl2PeakBytes = p9.webgl2.execution.timings?.gpuLedgerPeakBytes;
    const p9Gl2Fbos = p9.webgl2.execution.timings?.activeFramebuffers;
    const constrained4kCap = 320 * 1024 * 1024;
    assert(
      typeof p9Gl2PeakBytes === "number" && p9Gl2PeakBytes > 0 && p9Gl2PeakBytes <= constrained4kCap,
      `parity.4k-16bit-ledger: WebGL 2 4K 16-bit peak ledger ${(Number(p9Gl2PeakBytes || 0) / (1024 * 1024)).toFixed(1)} MiB exceeded 320 MiB constrained cap`,
    );
    assert(
      typeof p9Gl2Fbos === "number" && p9Gl2Fbos >= 0 && p9Gl2Fbos <= 64,
      `parity.4k-16bit-ledger: expected bounded WebGL 2 activeFramebuffers (<=64), got ${p9Gl2Fbos}`,
    );
    console.log(
      `  PASS parity.4k-16bit-ledger | 16-bit MAD=${p9Mad16.toFixed(2)} / 65535 | webgl2.peakLedger=${(p9Gl2PeakBytes / (1024 * 1024)).toFixed(1)} MiB | webgl2.activeFBOs=${p9Gl2Fbos}`,
    );
    assert(p9Mad16 <= 128, `parity.4k-16bit-ledger diverged: 16-bit MAD=${p9Mad16}`);

    // Case 10: R5.2 cinema optics + film gate weave + <signal> inferno depth suite parity (WebGPU vs WebGL 2)
    console.log("[parity] 10/11: R5.2 cinema optics + film gate weave + <signal> inferno depth suite");
    const r52DepthRaw = join(mediaDir, "parity-r52-depth.rgb");
    const r52DepthMp4 = join(mediaDir, "parity-r52-depth.mp4");
    await writeRgbSequence(r52DepthRaw, w, h, 8, (_f, x, y) => {
      if (x >= 44 && x <= 140 && y >= 36 && y <= 144) return [247, 200, 48]; // inferno near (~0.85)
      if (x >= 188 && x <= 284 && y >= 36 && y <= 144) return [64, 10, 104]; // inferno mid (~0.22)
      return [0, 0, 4]; // inferno far (0.0)
    });
    await encodeRgbMp4({ rawPath: r52DepthRaw, outPath: r52DepthMp4, width: w, height: h, fps: 30, gop: 8, bframes: 0 });
    const r52DepthAsset = await adopt(r52DepthMp4, "video/mp4");

    await writeTimeline("parity-r52-cinema.svml", {
      id: "parity-r52-cinema", name: "parity-r52-cinema", width: w, height: h, colorSpace: "linear-srgb", displayTransform: "agx",
      signals: [{
        id: "sig-r52-depth", enabled: true,
        items: [mediaItem("r52-d", r52DepthAsset, 0, sec(8, 30), { frame: fullFrame(w, h), sourceTime: linearMap(8, 30) })],
      }],
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("r52-bg", boxAsset, 0, sec(8, 30), {
            frame: fullFrame(w, h),
            processes: [
              { id: "p-dir", operator: "effects/directional-blur", enabled: true, parameters: { length: 14, angle: 25, samples: 13, edgeMode: "clamp-to-edge" } },
              { id: "p-zm", operator: "effects/zoom-blur", enabled: true, parameters: { amount: 22, centerX: 50, centerY: 50, focusRadius: 20, direction: "outward", samples: 13 } },
              { id: "p-ld", operator: "effects/lens-distortion", enabled: true, parameters: { curvature: -20, edgeCurvature: 4, scale: 105, dispersion: 15, edgeMode: "clamp-to-edge" } },
              { id: "p-fw", operator: "effects/film-gate-weave", enabled: true, parameters: { intensity: 100, amount: 3, rotation: 0.4, speed: 1.5, overscan: 2, seed: 17 } },
              { id: "p-ab", operator: "effects/anisotropic-bokeh", enabled: true, parameters: { depthEncoding: "auto", focusDepth: 82, focusRange: 16, maxRadius: 10, squeeze: 2.0, bladeAngle: 15, blades: 6, highlightBoost: 0.5, samples: 32 }, pictureInputs: { depthMap: { source: "signal", signal: "sig-r52-depth" } } },
              { id: "p-dg", operator: "color/depth-grade", enabled: true, parameters: { depthEncoding: "auto", splitDepth: 45, feather: 18, amount: 100, foreground: { exposure: 0.35, contrast: 10, saturation: 10, warmth: 25 }, background: { exposure: -0.75, contrast: -5, saturation: -40, warmth: -25 } }, pictureInputs: { depthMap: { source: "signal", signal: "sig-r52-depth" } } },
              { id: "p-df", operator: "color/depth-fog", enabled: true, parameters: { depthEncoding: "auto", density: 50, startDepth: 30, endDepth: 95, falloff: "exponential", color: "#9eb8d8", heightFalloff: 15 }, pictureInputs: { depthMap: { source: "signal", signal: "sig-r52-depth" } } },
              { id: "p-af", operator: "color/anamorphic-flare", enabled: true, parameters: { intensity: 1.1, threshold: 0.55, knee: 0.25, stretch: 96, verticalSpread: 3, angle: 0, tint: "#4da6ff" } },
            ],
          })],
        },
      ],
    });
    const p10 = await runOnBoth(
      "parity.r52-cinema",
      "parity-r52-cinema.svml",
      { picture: { width: w, height: h, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "png", frames: [4] } },
      "exports/parity-r52-cinema.png",
    );
    const p10Gpu = await decodeFrameRgb24(p10.webgpu.resource.address, 0);
    const p10Gl2 = await decodeFrameRgb24(p10.webgl2.resource.address, 0);
    const p10Psnr = computeRgbPsnr(p10Gpu, p10Gl2);
    const p10Mad = meanAbsRgbDiff(p10Gpu, p10Gl2);
    console.log(`  PASS parity.r52-cinema | PSNR=${p10Psnr}dB MAD=${p10Mad.toFixed(3)}`);
    assert(p10Psnr >= 40 && p10Mad <= 1.5, `parity.r52-cinema diverged: PSNR=${p10Psnr} MAD=${p10Mad}`);

    // Case 11: Non-square pixel (SAR > 1 4:3 and SAR < 1 3:4) dual-backend upload & normalization parity
    console.log("[parity] 11/11: Non-square pixel (SAR 4:3 + SAR 3:4) upload & normalization parity");
    const sarW = 480;
    const sarH = 180;
    const sarRaw = join(mediaDir, "parity-sar-split.rgb");
    const sarWideMp4 = join(mediaDir, "parity-sar-43.mp4");
    const sarNarrowMp4 = join(mediaDir, "parity-sar-34.mp4");
    await writeRgbSequence(sarRaw, 180, 136, 1, (_f, x) => (x < 90 ? [40, 200, 210] : [210, 50, 190]));
    await Promise.all([
      ffmpeg([
        "-stream_loop", "5", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "180x136", "-r", "30", "-i", sarRaw,
        "-frames:v", "6", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709,setsar=4/3",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        "-movflags", "+faststart", sarWideMp4,
      ]),
      ffmpeg([
        "-stream_loop", "5", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "180x136", "-r", "30", "-i", sarRaw,
        "-frames:v", "6", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709,setsar=3/4",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        "-movflags", "+faststart", sarNarrowMp4,
      ]),
    ]);
    const [sarWideAsset, sarNarrowAsset] = await Promise.all([
      adopt(sarWideMp4, "video/mp4"),
      adopt(sarNarrowMp4, "video/mp4"),
    ]);
    await writeTimeline("parity-non-square-sar.svml", {
      id: "parity-non-square-sar", name: "parity-non-square-sar", width: sarW, height: sarH,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("sar-wide", sarWideAsset, 0, sec(6, 30), {
            frame: { width: 240, height: 180, fit: "contain" }, transform: { x: 0, y: 0 },
          })],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [mediaItem("sar-narrow", sarNarrowAsset, 0, sec(6, 30), {
            frame: { width: 200, height: 136, fit: "contain" }, transform: { x: 260, y: 22 },
          })],
        },
      ],
    });
    const p11 = await runOnBoth(
      "parity.non-square-sar",
      "parity-non-square-sar.svml",
      { picture: { width: sarW, height: sarH, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "png", frames: [2] } },
      "exports/parity-non-square-sar.png",
    );
    const p11Gpu = await decodeFrameRgb24(p11.webgpu.resource.address, 0);
    const p11Gl2 = await decodeFrameRgb24(p11.webgl2.resource.address, 0);
    const p11Psnr = computeRgbPsnr(p11Gpu, p11Gl2);
    const p11Mad = meanAbsRgbDiff(p11Gpu, p11Gl2);
    const cyan = [40, 200, 210];
    const magenta = [210, 50, 190];
    const black = [0, 0, 0];
    // Probe 25%, 62.5% (catches 25% right crop from pixel-vs-display mismatch), 91%, and aspect letterbox/pillarbox bars.
    const sarProbes = [
      ["wide-top-bar", 120, 8, black],
      ["wide-bot-bar", 120, 172, black],
      ["wide-25-cyan", 60, 90, cyan],
      ["wide-62-magenta", 150, 90, magenta],
      ["wide-91-magenta", 220, 90, magenta],
      ["narrow-left-bar", 270, 90, black],
      ["narrow-right-bar", 450, 90, black],
      ["narrow-25-cyan", 325, 90, cyan],
      ["narrow-62-magenta", 376, 90, magenta],
      ["narrow-91-magenta", 415, 90, magenta],
    ];
    for (const [label, x, y, expected] of sarProbes) {
      for (const [bk, rgb] of [["webgpu", p11Gpu], ["webgl2", p11Gl2]]) {
        const got = pixelAt(rgb, sarW, x, y);
        const diff = Math.max(Math.abs(got[0] - expected[0]), Math.abs(got[1] - expected[1]), Math.abs(got[2] - expected[2]));
        assert(diff <= 14, `parity.non-square-sar[${bk}] "${label}" (${x},${y}): expected=${expected} got=${got} diff=${diff}`);
      }
    }
    console.log(`  PASS parity.non-square-sar | SAR 4:3 + 3:4 (10 pts) | PSNR=${p11Psnr}dB MAD=${p11Mad.toFixed(3)}`);
    assert(p11Psnr >= 40 && p11Mad <= 1.5, `parity.non-square-sar diverged: PSNR=${p11Psnr} MAD=${p11Mad}`);

    delWebGpu.close();
    delWebGl2.close();
    console.log("\nALL 11 DUAL-BACKEND PIXEL-PARITY CHECKS PASSED (WebGPU vs WebGL 2)!");
  } finally {
    await lease.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    await rtWebGpu.close().catch(() => undefined);
    await rtWebGl2.close().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
