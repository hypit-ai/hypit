#!/usr/bin/env node
/**
 * 6-Scenario Render Performance Benchmark Suite for Hypit NLE.
 *
 * Usage:
 *   node scripts/benchmark-render.mjs --record /tmp/hypit-render-bench-baseline.json
 *   node scripts/benchmark-render.mjs --compare /tmp/hypit-render-bench-baseline.json
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function parseArgValue(prefix) {
  const idx = process.argv.findIndex(a => a === prefix || a.startsWith(`${prefix}=`));
  if (idx < 0) return undefined;
  const arg = process.argv[idx];
  if (arg.startsWith(`${prefix}=`)) return arg.slice(prefix.length + 1);
  return process.argv[idx + 1];
}

const recordPath = parseArgValue("--record");
const comparePath = parseArgValue("--compare");
const scenariosFilterRaw = parseArgValue("--scenarios");
const scenariosFilter = scenariosFilterRaw ? scenariosFilterRaw.split(",").map(s => s.trim()).filter(Boolean) : null;

const { openNodeHypitApplication } = await import(pathToFileURL(join(repoRoot, "dist/application-node.js")).href);
const { openNleDeliveryService } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { createNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const { openLocalRenderRuntime } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);

const workDir = await mkdtemp(join(tmpdir(), "hypit-bench-render-"));
const mediaDir = join(workDir, "media");
const cacheRoot = join(workDir, "cache");
const dataRoot = join(workDir, "data");
await mkdir(mediaDir, { recursive: true });

function sec(n, d = 1) {
  return { ticks: String(n), timeBase: { numerator: 1, denominator: d } };
}

function linearMap(targetDurationTicks, targetDen, sourceStartTicks = 0, sourceStartDen = 1, rateNum = 1, rateDen = 1) {
  return {
    pieces: [{
      target: { start: sec(0, targetDen), end: sec(targetDurationTicks, targetDen) },
      sourceAtStart: sec(sourceStartTicks, sourceStartDen),
      rate: { numerator: rateNum, denominator: rateDen },
    }],
  };
}

async function ffmpeg(args) {
  await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function buildSyntheticCubeLut(size = 33) {
  const lines = [
    'TITLE "Hypit Bench LUT 33"',
    `LUT_3D_SIZE ${size}`,
    "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0",
  ];
  for (let b = 0; b < size; b++) {
    const bf = b / (size - 1);
    for (let g = 0; g < size; g++) {
      const gf = g / (size - 1);
      for (let r = 0; r < size; r++) {
        const rf = r / (size - 1);
        const luma = 0.2126 * rf + 0.7152 * gf + 0.0722 * bf;
        const rr = Math.min(1, Math.max(0, rf * 0.92 + 0.08 * Math.pow(rf, 0.85) + 0.06 * luma));
        const gg = Math.min(1, Math.max(0, gf * 0.96 + 0.03 * (1 - Math.abs(luma - 0.5) * 2)));
        const bb = Math.min(1, Math.max(0, bf * 0.90 + 0.09 * (1 - luma) * bf + 0.02));
        lines.push(`${rr.toFixed(6)} ${gg.toFixed(6)} ${bb.toFixed(6)}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

try {
  console.log("[1/3] Synthesizing benchmark media (1080p30 + 4K30 + audio)...");
  const hdPath = join(mediaDir, "bench-1080p30.mp4");
  const hd2Path = join(mediaDir, "bench-1080p30-b.mp4");
  const uhdPath = join(mediaDir, "bench-4k30.mp4");
  await Promise.all([
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=8",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
      hdPath,
    ]),
    ffmpeg([
      "-f", "lavfi", "-i", "smptehdbars=s=1920x1080:r=30:d=6",
      "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=6",
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
      hd2Path,
    ]),
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=30:d=8",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      uhdPath,
    ]),
  ]);

  const renderRuntime = openLocalRenderRuntime({
    segmentCacheRoot: join(cacheRoot, "render-segments"),
    remuxCacheRoot: join(cacheRoot, "render-remux"),
  });
  const app = openNodeHypitApplication({ dataRoot, cacheRoot, renderRuntime });
  const projRoot = join(workDir, "project");
  const reg = await app.createProject({ root: projRoot, name: "BenchRenderProject" });
  await mkdir(join(projRoot, "luts"), { recursive: true });
  await writeFile(join(projRoot, "luts/bench33.cube"), buildSyntheticCubeLut(33), "utf8");

  const mgPkgName = "hypit-bench-mg";
  const mgPkgDir = join(projRoot, "node_modules", mgPkgName);
  await mkdir(mgPkgDir, { recursive: true });
  await writeFile(join(mgPkgDir, "package.json"), JSON.stringify({
    name: mgPkgName,
    version: "0.1.0",
    type: "module",
    exports: { "./hypit": "./index.mjs" },
  }, null, 2), "utf8");
  await writeFile(join(mgPkgDir, "index.mjs"), `
export const hypitPackage = {
  package: ${JSON.stringify(mgPkgName)},
  catalog: [],
  contributions: [
    {
      kind: "hypit.nle-component-definition",
      value: {
        kind: "hypit.nle-component-definition",
        package: ${JSON.stringify(mgPkgName)},
        components: [
          { component: { package: ${JSON.stringify(mgPkgName)}, symbol: "mg-dashboard-card" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(mgPkgName)}, symbol: "mg-canvas-field" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(mgPkgName)}, symbol: "mg-static-slide" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
        ],
      },
    },
    {
      kind: "hypit.nle-render",
      value: {
        components: [
          {
            symbol: "mg-dashboard-card",
            prepare(params) {
              const ch = Number(params?.channelIndex ?? 0);
              return {
                region: { x: 0, y: 0, width: 840, height: 440 },
                visual: {
                  html: '<div class="mg-card"><div class="mg-hdr"><span class="mg-tag">CHANNEL ' + (ch + 1) + '</span><span class="mg-val">0.00 Hz</span></div><div class="mg-track"><div class="mg-bar"></div></div><svg viewBox="0 0 780 220" width="780" height="220"><polyline class="mg-wave" fill="none" stroke="#38bdf8" stroke-width="4" points="0,110 780,110"/></svg></div>',
                  css: ':scope .mg-card{width:100%;height:100%;padding:28px;border-radius:20px;background:linear-gradient(135deg,#0f172a,#1e293b);border:2px solid #334155;color:#f8fafc;font-family:sans-serif;display:flex;flex-direction:column;gap:20px;box-sizing:border-box}:scope .mg-hdr{display:flex;justify-content:space-between;align-items:center;font-size:32px;font-weight:700}:scope .mg-tag{background:#0284c7;padding:6px 16px;border-radius:10px}:scope .mg-track{width:100%;height:24px;background:#334155;border-radius:12px;overflow:hidden}:scope .mg-bar{height:100%;background:linear-gradient(90deg,#38bdf8,#818cf8);border-radius:12px}',
                  data: { ch },
                  setup: \`const valEl = root.querySelector('.mg-val');
                    const barEl = root.querySelector('.mg-bar');
                    const waveEl = root.querySelector('.mg-wave');
                    return (time) => {
                      const t = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                      valEl.textContent = (t * 100 + data.ch * 17.3).toFixed(2) + ' Hz';
                      barEl.style.width = ((Math.sin(t * 2 + data.ch) * 0.4 + 0.5) * 100).toFixed(1) + '%';
                      let pts = '';
                      for (let i = 0; i <= 32; i++) {
                        const px = i * 24.375;
                        const py = 110 + Math.sin(i * 0.45 + t * 5 + data.ch) * 75;
                        pts += px.toFixed(1) + ',' + py.toFixed(1) + ' ';
                      }
                      waveEl.setAttribute('points', pts.trim());
                    };\`,
                },
              };
            },
          },
          {
            symbol: "mg-canvas-field",
            prepare() {
              return {
                region: { x: 0, y: 0, width: 1920, height: 1080 },
                visual: {
                  kind: "canvas",
                  temporal: { mode: "pure" },
                  setup: \`const ctx = canvas.getContext('2d');
                    return (time) => {
                      const t = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                      const w = canvas.width, h = canvas.height;
                      ctx.fillStyle = '#070b14';
                      ctx.fillRect(0, 0, w, h);
                      ctx.lineWidth = 4;
                      for (let band = 0; band < 5; band++) {
                        ctx.beginPath();
                        ctx.strokeStyle = ['#38bdf8', '#a78bfa', '#34d399', '#f472b6', '#fbbf24'][band];
                        for (let i = 0; i <= 64; i++) {
                          const x = (i / 64) * w;
                          const y = h * (0.2 + band * 0.15) + Math.sin(i * 0.3 + t * 5 + band) * 70;
                          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
                        }
                        ctx.stroke();
                      }
                      ctx.fillStyle = '#f8fafc';
                      for (let p = 0; p < 40; p++) {
                        const px = ((p * 137 + t * 240) % w + w) % w;
                        const py = h * 0.5 + Math.cos(p * 0.7 + t * 3) * 380;
                        ctx.fillRect(px, py, 8, 8);
                      }
                    };\`,
                },
              };
            },
          },
          {
            symbol: "mg-static-slide",
            prepare() {
              return {
                region: { x: 0, y: 0, width: 1200, height: 220 },
                visual: {
                  html: '<div class="st-slide">STATIC SUMMARY SLIDE</div>',
                  css: ':scope .st-slide{width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#1e293b;border:3px solid #64748b;border-radius:24px;color:#f8fafc;font-family:sans-serif;font-size:64px;font-weight:800;box-sizing:border-box}',
                },
              };
            },
          },
        ],
      },
    },
  ],
};
`, "utf8");
  await writeFile(join(projRoot, "package.json"), JSON.stringify({
    name: "bench-render-project",
    private: true,
    type: "module",
    dependencies: { [mgPkgName]: "0.1.0" },
  }, null, 2), "utf8");

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;
  for (const pkg of ["@hypit/text-fine", "@hypit/picture-elements", "@hypit/color-fine", "@hypit/motion-fine", "@hypit/audio-fine"]) {
    await app.library.components.adoptToProject(pkg, host);
  }
  const delivery = openNleDeliveryService({ host, executor: renderRuntime.video });

  try {
    const adopt = async (sourcePath, mediaType) => (await host.assets.adopt({ sourcePath, mediaType })).reference.path;
    const assets = {
      hd: await adopt(hdPath, "video/mp4"),
      hd2: await adopt(hd2Path, "video/mp4"),
      uhd: await adopt(uhdPath, "video/mp4"),
    };

    const fullLayout = (w = 1920, h = 1080) => ({ x: 0, y: 0, width: w, height: h, fit: "contain" });
    const mediaItem = (id, assetPath, startSec, durSec, opts = {}) => ({
      id,
      kind: "present",
      source: "media",
      asset: { path: assetPath },
      start: sec(startSec),
      duration: sec(durSec),
      enabled: true,
      sourceTime: opts.sourceTime ?? linearMap(durSec, 1, opts.sourceStart ?? 0, 1, opts.rateNum ?? 1, opts.rateDen ?? 1),
      picture: {
        layout: opts.layout ?? fullLayout(opts.width, opts.height),
        ...(opts.opacity === undefined ? {} : { opacity: opts.opacity }),
        ...(opts.blendMode === undefined ? {} : { blendMode: opts.blendMode }),
        ...(opts.processes === undefined ? {} : { processes: opts.processes }),
      },
    });

    async function runExport({ id, width, height, fps = 30, withAudio = false, tracks, transitions = [] }) {
      const base = createNleProject({ id: `bench-${id}`, name: id, canvas: { width, height } });
      const project = {
        ...base,
        compositions: [{
          ...base.compositions[0],
          canvas: { width, height },
          tracks,
          transitions,
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(project), "utf8");
      const started = performance.now();
      const handle = await delivery.start({
        document: "timeline.svml",
        destination: `exports/${id}.mp4`,
        profile: {
          picture: {
            width,
            height,
            frameRate: { numerator: fps, denominator: 1 },
            background: "#000000",
            quality: "standard",
          },
          ...(withAudio ? { audio: { sampleRate: 48000, channels: 2 } } : {}),
        },
      });
      let obs;
      while (true) {
        obs = delivery.observe(handle);
        if (obs.state !== "queued" && obs.state !== "running") break;
        await new Promise(r => setTimeout(r, 40));
      }
      const totalWallMs = Math.round(performance.now() - started);
      if (obs.state !== "complete") {
        throw new Error(`Benchmark "${id}" failed: ${obs.diagnostic ?? obs.state}`);
      }
      const exec = obs.result.execution;
      const t = exec.timings ?? {};
      return {
        id,
        totalWallMs,
        throughputFps: Number((exec.throughputFps ?? 0).toFixed(2)),
        decodeMs: Number((t.decodeMs ?? 0).toFixed(2)),
        renderMs: Number((t.renderMs ?? 0).toFixed(2)),
        encodeMs: Number((t.encodeMs ?? 0).toFixed(2)),
        htmlLeafRasterizations: t.htmlLeafRasterizations ?? 0,
        staticReuseFrames: t.staticReuseFrames ?? 0,
        tierCFrames: t.tierCFrames ?? 0,
        capture: exec.capture,
        encoder: exec.encoder,
      };
    }

    // Warm up worker once so cold Chromium launch does not skew scenario 1
    console.log("[2/3] Warming Chromium worker and running 9 benchmark scenarios...");
    await runExport({
      id: "warmup",
      width: 640, height: 360, fps: 30,
      tracks: [{
        id: "w1", kind: "picture", role: "picture", enabled: true,
        items: [mediaItem("w", assets.hd, 0, 1, { width: 640, height: 360 })],
      }],
    });

    const scenarios = [
      {
        id: "01-1080p-cut-concat-av",
        width: 1920, height: 1080, fps: 30, withAudio: true,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [
              mediaItem("s1a", assets.hd, 0, 5),
              mediaItem("s1b", assets.hd2, 5, 5),
            ],
          },
          {
            id: "a1", kind: "audio", role: "audio", enabled: true,
            items: [
              { id: "a1a", kind: "present", source: "media", asset: { path: assets.hd }, start: sec(0), duration: sec(5), enabled: true, sourceTime: linearMap(5, 1), audio: {} },
              { id: "a1b", kind: "present", source: "media", asset: { path: assets.hd2 }, start: sec(5), duration: sec(5), enabled: true, sourceTime: linearMap(5, 1), audio: {} },
            ],
          },
        ],
      },
      {
        id: "02-1080p-lut33-clarity-grain",
        width: 1920, height: 1080, fps: 30, withAudio: false,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("s2", assets.hd, 0, 5)],
          },
          {
            id: "adj", kind: "picture", role: "filter", enabled: true,
            items: [{
              id: "g2", kind: "adjust", start: sec(0), duration: sec(5), enabled: true,
              operator: { package: "@hypit/color-fine", symbol: "grade" },
              parameters: {
                lut: { path: "luts/bench33.cube", amount: 0.9 },
                exposure: 0.2, contrast: 0.15, saturation: 0.18,
                sharpen: 0.3, clarity: 0.5, vignette: 0.4, grain: 0.15,
              },
            }],
          },
        ],
      },
      {
        id: "03-1080p-blur-r48",
        width: 1920, height: 1080, fps: 30, withAudio: false,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("s3", assets.hd, 0, 5)],
          },
          {
            id: "fx", kind: "picture", role: "effect", enabled: true,
            items: [{
              id: "b3", kind: "adjust", start: sec(0), duration: sec(5), enabled: true,
              operator: { package: "@hypit/motion-fine", symbol: "blur" },
              parameters: { radius: 48 },
            }],
          },
        ],
      },
      {
        id: "04-1080p-dynamic-text",
        width: 1920, height: 1080, fps: 30, withAudio: false,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("s4", assets.hd, 0, 4)],
          },
          {
            id: "txt", kind: "picture", role: "text", enabled: true,
            items: [0, 1, 2, 3].map(idx => ({
              id: `sub-${idx}`, kind: "present", source: "component",
              component: { package: "@hypit/text-fine", symbol: "fine" },
              start: sec(idx), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {
                typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 54, fontWeight: 700, lineHeight: 1.15, letterSpacingPx: 0, wordSpacingPx: 0 },
                paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
                children: [{ kind: "text", id: `line-${idx}`, text: `BENCHMARK SUBTITLE LINE #${idx + 1}` }],
                placement: { kind: "paragraph", align: "center" },
              },
              picture: { layout: { x: 240, y: 860, width: 1440, height: 110, fit: "contain" } },
            })),
          },
        ],
      },
      {
        id: "05-4k-dual-track-8s",
        width: 3840, height: 2160, fps: 30, withAudio: false,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [
              mediaItem("u1", assets.uhd, 0, 4, { width: 3840, height: 2160 }),
              mediaItem("u2", assets.uhd, 4, 4, { width: 3840, height: 2160, sourceStart: 2 }),
            ],
          },
          {
            id: "v2", kind: "picture", role: "picture", enabled: true,
            items: [
              mediaItem("upip", assets.hd, 0, 8, { layout: { x: 2600, y: 120, width: 1120, height: 630, fit: "cover" } }),
            ],
          },
        ],
        transitions: [{
          id: "tr-4k", outgoing: "u1", incoming: "u2",
          duration: sec(1),
          operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
          parameters: {},
        }],
      },
      {
        id: "06-1080p-vignette-only-grade",
        width: 1920, height: 1080, fps: 30, withAudio: false,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("s6", assets.hd, 0, 5)],
          },
          {
            id: "adj", kind: "picture", role: "filter", enabled: true,
            items: [{
              id: "g6", kind: "adjust", start: sec(0), duration: sec(5), enabled: true,
              operator: { package: "@hypit/color-fine", symbol: "grade" },
              parameters: { exposure: 0.15, contrast: 0.1, vignette: 0.4, grain: 0.1 },
            }],
          },
        ],
      },
      {
        id: "07-1080p-mg-4leaf-svg-html",
        width: 1920, height: 1080, fps: 30, withAudio: false,
        tracks: [
          { x: 80, y: 70 },
          { x: 1000, y: 70 },
          { x: 80, y: 570 },
          { x: 1000, y: 570 },
        ].map((pos, idx) => ({
          id: `mg7-${idx}`, kind: "picture", role: "component", enabled: true,
          items: [{
            id: `mg7-card-${idx}`, kind: "present", source: "component",
            component: { package: mgPkgName, symbol: "mg-dashboard-card" },
            start: sec(0), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
            parameters: { channelIndex: idx },
            picture: { layout: { x: pos.x, y: pos.y, width: 840, height: 440, fit: "contain" } },
          }],
        })),
      },
      {
        id: "08-1080p-mg-canvas-plus-hud",
        width: 1920, height: 1080, fps: 30, withAudio: false,
        tracks: [
          {
            id: "mg8-bg", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "mg8-field", kind: "present", source: "component",
              component: { package: mgPkgName, symbol: "mg-canvas-field" },
              start: sec(0), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
              parameters: {},
              picture: { layout: { x: 0, y: 0, width: 1920, height: 1080, fit: "fill" } },
            }],
          },
          {
            id: "mg8-hud0", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "mg8-c0", kind: "present", source: "component",
              component: { package: mgPkgName, symbol: "mg-dashboard-card" },
              start: sec(0), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
              parameters: { channelIndex: 0 },
              picture: { layout: { x: 60, y: 60, width: 640, height: 340, fit: "contain" }, opacity: 0.92 },
            }],
          },
          {
            id: "mg8-hud1", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "mg8-c1", kind: "present", source: "component",
              component: { package: mgPkgName, symbol: "mg-dashboard-card" },
              start: sec(0), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
              parameters: { channelIndex: 1 },
              picture: { layout: { x: 1220, y: 680, width: 640, height: 340, fit: "contain" }, opacity: 0.92 },
            }],
          },
        ],
      },
      {
        id: "09-1080p-mg-uneven-workstealing-12s",
        width: 1920, height: 1080, fps: 30, withAudio: false,
        tracks: [
          ...[
            { x: 80, y: 70 },
            { x: 1000, y: 70 },
            { x: 80, y: 570 },
            { x: 1000, y: 570 },
          ].map((pos, idx) => ({
            id: `mg9-${idx}`, kind: "picture", role: "component", enabled: true,
            items: [{
              id: `mg9-card-${idx}`, kind: "present", source: "component",
              component: { package: mgPkgName, symbol: "mg-dashboard-card" },
              start: sec(0), duration: sec(6), enabled: true, sourceTime: linearMap(6, 1),
              parameters: { channelIndex: idx },
              picture: { layout: { x: pos.x, y: pos.y, width: 840, height: 440, fit: "contain" } },
            }],
          })),
          {
            id: "mg9-tail", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "mg9-slide", kind: "present", source: "component",
              component: { package: mgPkgName, symbol: "mg-static-slide" },
              start: sec(6), duration: sec(6), enabled: true, sourceTime: linearMap(6, 1),
              parameters: {},
              picture: { layout: { x: 360, y: 430, width: 1200, height: 220, fit: "contain" } },
            }],
          },
        ],
      },
    ];

    const selected = scenariosFilter
      ? scenarios.filter(s => scenariosFilter.some(f => s.id.startsWith(f)))
      : scenarios;

    const results = [];
    for (const sc of selected) {
      const res = await runExport(sc);
      results.push(res);
      console.log(`  ${res.id}: wall=${res.totalWallMs}ms  fps=${res.throughputFps}  dec=${res.decodeMs}ms  rnd=${res.renderMs}ms  enc=${res.encodeMs}ms  htmlRast=${res.htmlLeafRasterizations}`);
    }

    if (recordPath) {
      await mkdir(dirname(recordPath), { recursive: true });
      await writeFile(recordPath, JSON.stringify({ recordedAt: new Date().toISOString(), results }, null, 2), "utf8");
      console.log(`\nRecorded benchmark baseline to ${recordPath}`);
    }

    let baselineMap = null;
    if (comparePath) {
      const raw = JSON.parse(await readFile(comparePath, "utf8"));
      baselineMap = new Map(raw.results.map(r => [r.id, r]));
    }

    console.log("\n[3/3] Benchmark Summary:");
    if (baselineMap) {
      console.log("| Scenario | Base Wall | Now Wall | Speedup | Base rndMs | Now rndMs | FPS |");
      console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
      for (const r of results) {
        const b = baselineMap.get(r.id);
        const speedup = b ? `${(b.totalWallMs / Math.max(1, r.totalWallMs)).toFixed(2)}x` : "-";
        console.log(`| ${r.id} | ${b ? `${b.totalWallMs}ms` : "-"} | ${r.totalWallMs}ms | ${speedup} | ${b ? b.renderMs : "-"} | ${r.renderMs} | ${r.throughputFps} |`);
      }
    } else {
      console.log("| Scenario | Wall | FPS | decMs | rndMs | encMs | HtmlRast |");
      console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
      for (const r of results) {
        console.log(`| ${r.id} | ${r.totalWallMs}ms | ${r.throughputFps} | ${r.decodeMs} | ${r.renderMs} | ${r.encodeMs} | ${r.htmlLeafRasterizations} |`);
      }
    }
  } finally {
    delivery.close();
    await lease.close();
    await app.close();
    await renderRuntime.close();
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
