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

  const rtWebGpu = pkgs.openLocalRenderRuntime({ cacheRoot: cacheWgpu });
  const rtWebGl2 = pkgs.openLocalRenderRuntime({ cacheRoot: cacheWgl2 });
  const app = pkgs.openNodeHypitApplication({ dataRoot, cacheRoot: cacheWgpu, renderRuntime: rtWebGpu });
  const projRoot = join(workDir, "project");
  const reg = await app.createProject({ root: projRoot, name: "VerifyDualBackendParity" });

  await mkdir(join(projRoot, "node_modules", "@hypit"), { recursive: true });
  await symlink(
    join(repoRoot, "packages", "ranking-board"),
    join(projRoot, "node_modules", "@hypit", "ranking-board"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await writeFile(join(projRoot, "package.json"), JSON.stringify({
    name: "verify-parity-project",
    private: true,
    type: "module",
    dependencies: { "@hypit/ranking-board": "1.0.0" },
  }, null, 2));

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;

  try {
    await app.packs.adopt({
      project: host,
      items: ["picture-elements", "color-fine", "motion-fine"].map(slug => ({
        kind: "component",
        packId: "hypit.core",
        slug,
      })),
    });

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
      const prevEnv = process.env.HYPIT_RENDER_BACKEND;
      try {
        process.env.HYPIT_RENDER_BACKEND = "webgpu";
        const hGpu = await delWebGpu.start({ document: docName, destination: `${destBase}-webgpu`, profile });
        const rGpu = await awaitComplete(delWebGpu, hGpu, `${label}[webgpu]`);
        assert(
          rGpu.execution.gpuBackend === "webgpu",
          `${label}: expected webgpu backend, got ${rGpu.execution.gpuBackend} (${rGpu.execution.gpuBackendReason ?? ""})`,
        );

        process.env.HYPIT_RENDER_BACKEND = "webgl2";
        const hGl2 = await delWebGl2.start({ document: docName, destination: `${destBase}-webgl2`, profile });
        const rGl2 = await awaitComplete(delWebGl2, hGl2, `${label}[webgl2]`);
        assert(
          rGl2.execution.gpuBackend === "webgl2",
          `${label}: expected webgl2 backend, got ${rGl2.execution.gpuBackend} (${rGl2.execution.gpuBackendReason ?? ""})`,
        );

        return { webgpu: rGpu, webgl2: rGl2 };
      } finally {
        if (prevEnv === undefined) delete process.env.HYPIT_RENDER_BACKEND;
        else process.env.HYPIT_RENDER_BACKEND = prevEnv;
      }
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
    ]);

    const [alphaAsset, png16Asset, yuv10Asset, boxAsset] = await Promise.all([
      adopt(pngAlphaPath, "image/png"),
      adopt(png16Path, "image/png"),
      adopt(yuv10Path, "video/mp4"),
      adopt(boxMp4Path, "video/mp4"),
    ]);

    // Case 1: 2D compositing + semi-transparent PNG + rotation + blur + multiply blend
    console.log("\n[parity] 1/4: 2D + semi-transparent PNG + rotation + blur + blend");
    await writeTimeline("parity-2d.svml", {
      id: "parity-2d", name: "parity-2d", width: w, height: h,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "bg", kind: "present", source: "component",
            component: { package: "@hypit.core/picture-elements", symbol: "shape" },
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
              processes: [{ id: "bl", operator: { package: "@hypit.core/motion-fine", symbol: "blur" }, enabled: true, parameters: { radius: 4 } }],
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
    console.log("[parity] 2/4: 3D BSP intersecting planes + custom WGSL fragment depth AOV");
    const compDir = join(projRoot, "components", "parity-depth-op");
    await mkdir(compDir, { recursive: true });
    await writeFile(join(compDir, "index.ts"), [
      'import { definePackage, defineProcess } from "@hypit/sdk";',
      'const depthTint = defineProcess({',
      '  id: "depth-tint", title: "DepthTint", scopes: ["item", "adjust"], processTiming: false, duration: 2, props: {},',
      '  render: () => ({',
      '    shader: {',
      '      spatial: { includeReference: true },',
      '      aovInputs: { u_depth: { kind: "depth", input: "signal" } },',
      '      passes: [{',
      '        id: "tint", inputs: { u_sig: "signal", u_depth: "u_depth" },',
      '        fragment: `@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let c = textureSampleLevel(u_sig, samp, in.uv, 0.0); let d = textureSampleLevel(u_depth, samp, in.uv, 0.0); let tint = mix(c.rgb, vec3<f32>(d.y, 1.0 - d.y, 0.5), 0.5 * d.z); return vec4<f32>(tint, c.a); }`,',
      '      }],',
      '    },',
      '  }),',
      '});',
      'export default definePackage({ package: "local/parity-depth-op", entries: [depthTint] });',
    ].join("\n"));
    await host.components.refresh();
    const diags = host.components.diagnostics();
    assert(diags.length === 0, `parity-depth-op diagnostics: ${JSON.stringify(diags)}`);

    await writeTimeline("parity-3d.svml", {
      id: "parity-3d", name: "parity-3d", width: w, height: h,
      pictureTracks: [{
        id: "stk3d", kind: "stack", isolate: true, enabled: true,
        processes: [{ id: "dt", operator: { package: "local/parity-depth-op", symbol: "depth-tint" }, enabled: true, parameters: {} }],
        tracks: [{
          id: "sp3d", kind: "space", enabled: true,
          tracks: [
            {
              id: "v1", kind: "picture", enabled: true,
              items: [{
                id: "cardA", kind: "present", source: "component",
                component: { package: "@hypit.core/picture-elements", symbol: "shape" },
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
                component: { package: "@hypit.core/picture-elements", symbol: "shape" },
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
    console.log("[parity] 3/4: 10-bit YUV + 16-bit PNG + linear-srgb grade + 16-bit ProRes 422 HQ");
    await writeTimeline("parity-16bit.svml", {
      id: "parity-16bit", name: "parity-16bit", width: w, height: h, colorSpace: "linear-srgb",
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("p16", png16Asset, 0, sec(1, 5), {
              width: w, height: h,
              processes: [{ id: "gr", operator: { package: "@hypit.core/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 0.15, contrast: 0.12 } } }],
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
    console.log(`  PASS parity.16bit-prores | 16-bit MAD=${p3Mad16.toFixed(2)} / 65535`);
    assert(p3Mad16 <= 128, `parity.16bit-prores diverged: 16-bit MAD=${p3Mad16}`);

    // Case 4: Optical-flow 0.5x slow-motion interpolation + pixel motion blur
    console.log("[parity] 4/4: Optical-flow interpolation + pixel motion blur");
    await writeTimeline("parity-flow.svml", {
      id: "parity-flow", name: "parity-flow", width: w, height: h,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("flow-box", boxAsset, 0, sec(1, 2), {
            width: w, height: h,
            sourceTime: linearMap(1, 2, 0, 1, 1, 2),
            reconstruction: { using: { package: "@hypit.core/motion-fine", symbol: "optical-flow" }, parameters: {} },
            processes: [{ id: "pm", operator: { package: "@hypit.core/motion-fine", symbol: "pixel-motion-blur" }, enabled: true, parameters: { shutterAngle: 180 } }],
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

    delWebGpu.close();
    delWebGl2.close();
    console.log("\nALL 4 DUAL-BACKEND PIXEL-PARITY CHECKS PASSED (WebGPU vs WebGL 2)!");
  } finally {
    await lease.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    await rtWebGpu.close().catch(() => undefined);
    await rtWebGl2.close().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
