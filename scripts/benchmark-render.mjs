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
    console.log("[2/3] Warming Chromium worker and running 6 benchmark scenarios...");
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
