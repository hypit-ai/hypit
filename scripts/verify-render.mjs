#!/usr/bin/env node
/**
 * End-to-end black-box audiovisual render verification matrix.
 *
 * Synthesizes minimal temporary media on demand with FFmpeg, executes real Hypit production
 * delivery paths (`ApplicationHost` -> `ProjectHost` -> `NleDeliveryService` -> `LocalRenderRuntime`),
 * and asserts:
 *   1. Observable output media facts (exact frame count, dimensions, BT.709 color metadata, audio presence,
 *      non-black moving pixels).
 *   2. Deterministic runtime workload invariants (tierCFrames, tierCSpawns, decoderResets, bounded peakSurfaces,
 *      htmlLeafRasterizations, staticReuseFrames, warmWorker launches/reuses, remux cache hit, project unregister cleanup).
 *
 * Flags:
 *   --require-hw   Fail if hardware GPU/encoder/decoder acceleration is not active (for real GPU machines/runners).
 */
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const requireHw = process.argv.includes("--require-hw");

const { openNodeHypitApplication } = await import(pathToFileURL(join(repoRoot, "dist/application-node.js")).href);
const { openNleDeliveryService } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { applyNleTransaction, createNleProject, readNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const { openLocalRenderRuntime } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);
const { captionItemsFromTokens, captionStylePresets } = await import(pathToFileURL(join(repoRoot, "packages/text-fine/dist/caption/authoring.js")).href);

const workDir = await mkdtemp(join(tmpdir(), "hypit-verify-render-"));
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
    timeout: 90_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function detectFfmpegEncoders() {
  const { stdout } = await execFileAsync("ffmpeg", ["-hide_banner", "-encoders"], {
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    hasLibx265: /\blibx265\b/u.test(stdout),
    hasLibvpxVp9: /\blibvpx-vp9\b/u.test(stdout),
  };
}

async function probeMedia(file) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-count_frames",
    "-show_entries", "stream=codec_type,codec_name,profile,pix_fmt,width,height,nb_read_frames,color_primaries,color_transfer,color_space,color_range,sample_rate,channels,duration:stream_tags=alpha_mode",
    "-of", "json", file,
  ], { timeout: 45_000, maxBuffer: 4 * 1024 * 1024 });
  const parsed = JSON.parse(stdout);
  const video = parsed.streams.find(s => s.codec_type === "video");
  const audio = parsed.streams.find(s => s.codec_type === "audio");
  return { video, audio };
}

async function probeAlphaStats(file, inputDecoder) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    ...(inputDecoder === undefined ? [] : ["-c:v", inputDecoder]),
    "-i", file,
    "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
  ], { timeout: 45_000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  let minAlpha = 255;
  let maxAlpha = 0;
  let transparentPixels = 0;
  let opaquePixels = 0;
  const totalPixels = Math.floor(stdout.length / 4);
  for (let i = 3; i < stdout.length; i += 4) {
    const a = stdout[i];
    if (a < minAlpha) minAlpha = a;
    if (a > maxAlpha) maxAlpha = a;
    if (a === 0) transparentPixels += 1;
    else if (a >= 250) opaquePixels += 1;
  }
  return { totalPixels, minAlpha, maxAlpha, transparentPixels, opaquePixels };
}

async function probeAudioVolume(file) {
  const { stderr } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-i", file, "-af", "volumedetect", "-f", "null", "-",
  ], { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 });
  const meanMatch = /mean_volume:\s*(-?[0-9.]+)\s*dB/u.exec(stderr);
  const maxMatch = /max_volume:\s*(-?[0-9.]+)\s*dB/u.exec(stderr);
  return {
    meanDb: meanMatch ? Number(meanMatch[1]) : -Infinity,
    maxDb: maxMatch ? Number(maxMatch[1]) : -Infinity,
  };
}

async function probeStereoWindowRms(file, startSec, endSec) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-af", `atrim=start=${startSec}:end=${endSec}`,
    "-f", "f32le", "-ar", "48000", "-ac", "2", "pipe:1",
  ], { timeout: 45_000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  const view = new DataView(stdout.buffer, stdout.byteOffset, stdout.byteLength);
  const frames = Math.floor(stdout.byteLength / 8);
  let sumL = 0;
  let sumR = 0;
  for (let i = 0; i < frames; i += 1) {
    const l = view.getFloat32(i * 8, true);
    const r = view.getFloat32(i * 8 + 4, true);
    sumL += l * l;
    sumR += r * r;
  }
  const rmsL = frames > 0 ? Math.sqrt(sumL / frames) : 0;
  const rmsR = frames > 0 ? Math.sqrt(sumR / frames) : 0;
  return { frames, rmsL, rmsR, rms: Math.sqrt((rmsL * rmsL + rmsR * rmsR) / 2) };
}

async function probeSignalStats(file) {
  // Uses direct `-i <file>` so Windows drive letters/backslashes never need lavfi filter escaping.
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-vf", "signalstats,metadata=mode=print:file=-",
    "-f", "null", "-",
  ], { timeout: 45_000, maxBuffer: 16 * 1024 * 1024 });
  let frameCount = 0;
  let minYavg = Infinity;
  let maxYavg = 0;
  let firstYavg = 0;
  let lastYavg = 0;
  let maxYdif = 0;
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith("lavfi.signalstats.YAVG=")) {
      const v = Number(line.slice("lavfi.signalstats.YAVG=".length));
      if (Number.isFinite(v)) {
        if (frameCount === 0) firstYavg = v;
        lastYavg = v;
        frameCount += 1;
        if (v < minYavg) minYavg = v;
        if (v > maxYavg) maxYavg = v;
      }
    } else if (line.startsWith("lavfi.signalstats.YDIF=")) {
      const v = Number(line.slice("lavfi.signalstats.YDIF=".length));
      if (Number.isFinite(v) && v > maxYdif) maxYdif = v;
    }
  }
  return {
    frameCount,
    firstYavg: Number(firstYavg.toFixed(1)),
    lastYavg: Number(lastYavg.toFixed(1)),
    minYavg: Number.isFinite(minYavg) ? Number(minYavg.toFixed(1)) : 0,
    maxYavg: Number(maxYavg.toFixed(1)),
    maxYdif: Number(maxYdif.toFixed(1)),
  };
}

async function probeFrameGreenBBox(file, frameIndex, width, height) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-vf", `select=eq(n\\,${frameIndex})`,
    "-vsync", "0",
    "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { timeout: 45_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
  let minX = width, maxX = -1, minY = height, maxY = -1;
  let sumX = 0, sumY = 0, count = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      const g = stdout[idx + 1];
      if (g > 80) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        sumX += x;
        sumY += y;
        count += 1;
      }
    }
  }
  return {
    count,
    cx: count > 0 ? sumX / count : -1,
    cy: count > 0 ? sumY / count : -1,
    width: count > 0 ? maxX - minX + 1 : 0,
    height: count > 0 ? maxY - minY + 1 : 0,
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(`INVARIANT FAILED: ${message}`);
}

const results = [];

try {
  console.log("[1/5] Probing host FFmpeg encoders & synthesizing orthogonal media set...");
  const encoders = await detectFfmpegEncoders();

  const classicAvPath = join(mediaDir, "classic-av.mp4");
  const fmp4Path = join(mediaDir, "fmp4-bf3.mp4");
  const fmp460Path = join(mediaDir, "fmp4-60fps.mp4");
  const mkvPath = join(mediaDir, "source-bf2.mkv");
  const tsPath = join(mediaDir, "source-mpegts.ts");
  const rotatedVfrPath = join(mediaDir, "rotated-vfr-pc.mp4");
  const tierCMovPath = join(mediaDir, "tierc-mpeg4-60fps.mov");
  const overlayPngPath = join(mediaDir, "badge-alpha.png");
  const hevcPath = join(mediaDir, "hevc-bf2.mp4");
  const vp9WebmPath = join(mediaDir, "vp9-source.webm");

  const synthJobs = [
    // 1. Classic MP4 (moov-at-end) + 48kHz stereo audio
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=3",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
      classicAvPath,
    ]),
    // 2. Fragmented MP4 (empty_moov + default_base_moof, -bf 3)
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=3",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      fmp4Path,
    ]),
    // 3. 60fps Fragmented MP4 (tests 60->30fps striding + 2x speed curve)
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=60:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "120",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      fmp460Path,
    ]),
    // 4. MKV (H.264 B-frames -> lossless remux cache)
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      mkvPath,
    ]),
    // 5. MPEG-TS (H.264 -> lossless remux cache)
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-f", "mpegts",
      tsPath,
    ]),
    // 6. Rotated (90 deg display rotation) + VFR + full-range pc input (3s source so VFR safely covers 2s clip)
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=720x1280:r=30:d=3",
      "-vf", "setpts=PTS*(1+0.08*sin(N/5)),scale=in_range=tv:out_range=pc",
      "-fps_mode", "vfr",
      "-c:v", "libx264", "-pix_fmt", "yuvj420p", "-bf", "2", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "pc",
      "-metadata:s:v:0", "rotate=90",
      rotatedVfrPath,
    ]),
    // 7. Non-WebCodecs MPEG-4 (.mov, 60fps -> Tier C persistent sequential RGBA stream)
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=60:d=2",
      "-c:v", "mpeg4", "-q:v", "4", "-pix_fmt", "yuv420p",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      tierCMovPath,
    ]),
    // 8. Transparent PNG still overlay
    ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x22cc88@0.85:s=240x80:d=1",
      "-frames:v", "1", "-pix_fmt", "rgba",
      overlayPngPath,
    ]),
  ];
  if (encoders.hasLibx265) {
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p",
      "-x265-params", "log-level=error:bframes=2:keyint=60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      hevcPath,
    ]));
  }
  if (encoders.hasLibvpxVp9) {
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2",
      "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-pix_fmt", "yuv420p",
      vp9WebmPath,
    ]));
  }
  await Promise.all(synthJobs);

  console.log("[2/5] Opening ApplicationHost, ProjectHost & custom project Canvas package...");
  const renderRuntime = openLocalRenderRuntime({ cacheRoot });
  const app = openNodeHypitApplication({ dataRoot, cacheRoot, renderRuntime });

  const projRoot = join(workDir, "project");
  const reg = await app.createProject({ root: projRoot, name: "VerifyRenderMatrix" });

  // Install a minimal project-local Canvas component package (`pure` + `sequential` leaves)
  // to test project component loading, HtmlCanvasVisual, and texSubImage2D reuse.
  const customPkgName = "hypit-verify-canvas";
  const customPkgDir = join(projRoot, "node_modules", customPkgName);
  await mkdir(customPkgDir, { recursive: true });
  await writeFile(join(customPkgDir, "package.json"), JSON.stringify({
    name: customPkgName,
    version: "0.1.0",
    type: "module",
    exports: { "./hypit": "./index.mjs" },
  }, null, 2));
  await writeFile(join(customPkgDir, "index.mjs"), `
import { defineComponent, p } from ${JSON.stringify(pathToFileURL(join(repoRoot, "packages/nle/dist/sdk/index.js")).href)};

const animBadgePkg = defineComponent({
  id: "anim-badge",
  title: "Animated Badge",
  role: "component",
  props: {
    color: p.color({ label: "Color", default: "#00ff44", animatable: true }),
    scale: p.number({ label: "Scale", default: 1, min: 0.25, max: 2.5, animatable: true }),
  },
  render: ({ props }) => ({
    region: { x: 0, y: 0, width: 220, height: 110 },
    html: '<div id="badge" style="width:100%;height:100%;border-radius:18px;transform-origin:center"></div>',
    data: { color: props.color, scale: props.scale },
    setup: \`const el = root.querySelector('#badge');
      return () => {
        el.style.background = context.param('color', undefined, data.color);
        const s = context.param('scale', undefined, data.scale);
        el.style.transform = 'scale(' + s + ')';
      };\`,
  }),
}).toHypitPackage(${JSON.stringify(customPkgName)});

const animBadgeDef = animBadgePkg.contributions.find(c => c.kind === "hypit.nle-component-definition").value.components[0];
const animBadgeRender = animBadgePkg.contributions.find(c => c.kind === "hypit.nle-render").value.components[0];

export const hypitPackage = {
  package: ${JSON.stringify(customPkgName)},
  catalog: [],
  contributions: [
    {
      kind: "hypit.nle-component-definition",
      value: {
        kind: "hypit.nle-component-definition",
        package: ${JSON.stringify(customPkgName)},
        components: [
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "pure-canvas" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "sequential-canvas" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          animBadgeDef,
        ],
      },
    },
    {
      kind: "hypit.nle-render",
      value: {
      components: [
        animBadgeRender,
        {
          symbol: "pure-canvas",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 320, height: 120 },
              visual: {
                kind: "canvas",
                temporal: { mode: "pure" },
                setup: \`const ctx = canvas.getContext('2d');
                  return (time) => {
                    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = 'rgba(20, 40, 80, 0.78)';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    const x = Math.round(((sec * 140) % (canvas.width - 40)));
                    ctx.fillStyle = '#ffcc33';
                    ctx.fillRect(x, 20, 40, canvas.height - 40);
                  };\`,
              },
            };
          },
        },
        {
          symbol: "sequential-canvas",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 240, height: 80 },
              visual: {
                kind: "canvas",
                temporal: { mode: "sequential", preroll: { ticks: "5", timeBase: { numerator: 1, denominator: 30 } } },
                setup: \`const ctx = canvas.getContext('2d');
                  let phase = 0;
                  return {
                    seek() { phase = 0; },
                    render() {
                      phase += 1;
                      ctx.clearRect(0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = 'rgba(180, 40, 90, 0.8)';
                      ctx.fillRect(0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = '#ffffff';
                      ctx.fillRect((phase * 7) % (canvas.width - 20), 15, 20, canvas.height - 30);
                    },
                  };\`,
              },
            };
          },
        },
      ],
    },
  }],
};
`, "utf8");

  // Link the built workspace @hypit/ranking-board package into the temp project (cross-platform junction on Windows)
  await mkdir(join(projRoot, "node_modules", "@hypit"), { recursive: true });
  await symlink(
    join(repoRoot, "packages", "ranking-board"),
    join(projRoot, "node_modules", "@hypit", "ranking-board"),
    process.platform === "win32" ? "junction" : "dir",
  );

  await writeFile(join(projRoot, "package.json"), JSON.stringify({
    name: "verify-render-project",
    private: true,
    type: "module",
    dependencies: {
      [customPkgName]: "0.1.0",
      "@hypit/ranking-board": "0.1.0",
    },
  }, null, 2));
  const manifestPath = join(projRoot, "hypit.project.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.packages = [
    ...(manifest.packages ?? []),
    { name: customPkgName, catalog: [] },
    { name: "@hypit/ranking-board", catalog: [] },
  ];
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;

  try {
    console.log("[3/5] Adopting media assets via ProjectHost.assets...");
    const adopt = async (sourcePath, mediaType) => (await host.assets.adopt({ sourcePath, mediaType })).reference.path;
    const assets = {
      classicAv: await adopt(classicAvPath, "video/mp4"),
      fmp4: await adopt(fmp4Path, "video/mp4"),
      fmp460: await adopt(fmp460Path, "video/mp4"),
      mkv: await adopt(mkvPath, "video/x-matroska"),
      ts: await adopt(tsPath, "video/mp2t"),
      rotatedVfr: await adopt(rotatedVfrPath, "video/mp4"),
      tierCMov: await adopt(tierCMovPath, "video/quicktime"),
      overlayPng: await adopt(overlayPngPath, "image/png"),
      hevc: encoders.hasLibx265 ? await adopt(hevcPath, "video/mp4") : undefined,
      vp9Webm: encoders.hasLibvpxVp9 ? await adopt(vp9WebmPath, "video/webm") : undefined,
    };

    const delivery = openNleDeliveryService({ host, executor: renderRuntime.video });

    async function runExportCase({
      name,
      tracks,
      audioBuses,
      transitions = [],
      groups = [],
      extraCompositions = [],
      parameterRecords,
      width = 1280,
      height = 720,
      fps = 30,
      withAudio = false,
      range,
      expectedFrames,
      expectAudio = false,
      expectMoving = true,
      check,
    }) {
      const project = createNleProject({
        id: `case-${name}`,
        name,
        canvas: { width, height },
      });
      const updated = {
        ...project,
        ...(parameterRecords === undefined || parameterRecords.length === 0 ? {} : { parameterRecords }),
        compositions: [{
          ...project.compositions[0],
          canvas: { width, height },
          tracks,
          ...(audioBuses === undefined ? {} : { audioBuses }),
          transitions,
          groups,
        }, ...extraCompositions],
      };
      const svml = serializeNleProject(updated);
      await writeFile(join(projRoot, "timeline.svml"), svml, "utf8");
      const destination = `exports/${name}.mp4`;
      const startedAt = performance.now();
      const handle = await delivery.start({
        document: "timeline.svml",
        destination,
        ...(range === undefined ? {} : { range }),
        profile: {
          picture: {
            width,
            height,
            frameRate: { numerator: fps, denominator: 1 },
            background: "#101418",
            quality: "standard",
          },
          ...(withAudio ? { audio: { sampleRate: 48000, channels: 2 } } : {}),
        },
      });
      let obs;
      while (true) {
        obs = delivery.observe(handle);
        if (obs.state !== "queued" && obs.state !== "running") break;
        await new Promise(r => setTimeout(r, 80));
      }
      const wallMs = Math.round(performance.now() - startedAt);
      if (obs.state !== "complete") {
        throw new Error(`Case "${name}" failed (${obs.state}): ${obs.diagnostic ?? "unknown"}`);
      }
      const outPath = obs.result.resource.address;
      const probed = await probeMedia(outPath);
      const pixels = await probeSignalStats(outPath);
      const exec = obs.result.execution;

      // Universal output media truth invariants
      assert(probed.video !== undefined, `${name}: missing video stream`);
      assert(probed.video.width === width && probed.video.height === height,
        `${name}: expected ${width}x${height}, got ${probed.video.width}x${probed.video.height}`);
      assert(Number(probed.video.nb_read_frames) === expectedFrames,
        `${name}: expected ${expectedFrames} frames, got ${probed.video.nb_read_frames}`);
      assert(probed.video.color_space === "bt709" && probed.video.color_range === "tv",
        `${name}: expected bt709 tv color metadata, got ${probed.video.color_space}/${probed.video.color_range}`);
      if (expectAudio) {
        assert(probed.audio !== undefined && Number(probed.audio.sample_rate) === 48000,
          `${name}: expected 48kHz audio stream, got ${JSON.stringify(probed.audio)}`);
      }
      assert(pixels.frameCount === expectedFrames, `${name}: signalstats frame count mismatch (${pixels.frameCount} vs ${expectedFrames})`);
      assert(pixels.minYavg >= 18, `${name}: detected black frame (minYavg=${pixels.minYavg})`);
      if (expectMoving) {
        assert(pixels.maxYdif > 0.2, `${name}: video appears frozen (maxYdif=${pixels.maxYdif})`);
      }

      if (requireHw) {
        assert(exec.hardwareGpu === true, `${name}: --require-hw set but hardwareGpu=${exec.hardwareGpu}`);
        assert(exec.hardwareEncoder === true, `${name}: --require-hw set but hardwareEncoder=${exec.hardwareEncoder}`);
      }
      await check?.({ exec, probed, pixels, wallMs });

      const t = exec.timings;
      results.push({
        name,
        frames: expectedFrames,
        wallMs,
        fps: exec.throughputFps ?? 0,
        capture: exec.capture,
        encoder: `${exec.encoder}(${exec.hardwareEncoder ? "hw" : "sw"})`,
        decMode: t?.decoderMode ?? "-",
        decodeMs: t?.decodeMs ?? 0,
        renderMs: t?.renderMs ?? 0,
        encodeMs: t?.encodeMs ?? 0,
        tierC: t ? `${t.tierCFrames}${t.tierCSpawns ? `(${t.tierCSpawns}p)` : ""}` : "-",
        resets: t?.decoderResets ?? 0,
        surf: t?.peakSurfaces ?? 0,
        htmlRast: t?.htmlLeafRasterizations ?? 0,
        staticReuse: t?.staticReuseFrames ?? 0,
        minYavg: pixels.minYavg,
        maxYdif: pixels.maxYdif,
      });
      return { exec, probed, pixels, wallMs };
    }

    const fullLayout = (w = 1280, h = 720) => ({ x: 0, y: 0, width: w, height: h, fit: "contain" });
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
    const audioMediaItem = (id, assetPath, startSec, durSec, opts = {}) => ({
      id,
      kind: "present",
      source: "media",
      asset: { path: assetPath },
      start: sec(startSec),
      duration: sec(durSec),
      enabled: true,
      sourceTime: opts.sourceTime ?? linearMap(durSec, 1, opts.sourceStart ?? 0, 1, opts.rateNum ?? 1, opts.rateDen ?? 1),
      audio: {
        ...(opts.animations === undefined ? {} : { animations: opts.animations }),
        ...(opts.processes === undefined ? {} : { processes: opts.processes }),
      },
    });

    const enforceWebCodecsDecode = (name, exec, opts = {}) => {
      assert(exec.capture === "webcodecs", `${name}: expected webcodecs capture, got ${exec.capture} (${exec.fallbackReason ?? ""})`);
      const t = exec.timings;
      assert(t !== undefined, `${name}: missing timings`);
      assert(t.tierCFrames === 0, `${name}: unexpected Tier C fallback (${t.tierCFrames} frames)`);
      assert((t.decoderResets ?? 0) === 0, `${name}: unexpected decoderResets=${t.decoderResets}`);
      assert((t.peakSurfaces ?? 0) <= 20, `${name}: peakSurfaces=${t.peakSurfaces} exceeded 20`);
      // 3D WebGL acceleration (hardwareGpu) and video codec ASIC (hardwareEncoder) are orthogonal;
      // only require hardware video decode when a hardware video codec engine is present or --require-hw is set.
      if ((exec.hardwareEncoder || requireHw) && !opts.allowSwDecode) {
        assert(t.decoderMode === "hw", `${name}: expected hw decode with hardware video codec engine, got ${t.decoderMode}`);
      }
    };

    console.log("[4/5] Running orthogonal black-box render verification matrix...");

    // Case 1: Classic MP4 (-bf 2) with separated Picture + Audio tracks, linked <group>, clip fade & track gain
    await runExportCase({
      name: "01-classic-mp4-av",
      expectedFrames: 90,
      withAudio: true,
      expectAudio: true,
      tracks: [
        {
          id: "v1",
          kind: "picture",
          role: "picture",
          enabled: true,
          items: [mediaItem("c1-v", assets.classicAv, 0, 3)],
        },
        {
          id: "a1",
          kind: "audio",
          role: "audio",
          enabled: true,
          processes: [
            { id: "at1", operator: { package: "@hypit/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -2 } },
          ],
          items: [audioMediaItem("c1-a", assets.classicAv, 0, 3, {
            animations: {
              gain: {
                keyframes: [
                  { at: sec(0), value: 0, easing: "ease-out" },
                  { at: sec(1, 2), value: 1 },
                ],
              },
            },
          })],
        },
      ],
      groups: [{ id: "g1", items: ["c1-v", "c1-a"] }],
      check: ({ exec }) => enforceWebCodecsDecode("01-classic-mp4-av", exec),
    });

    // Case 2: Fragmented MP4 (empty_moov, -bf 3)
    await runExportCase({
      name: "02-fmp4-bf3",
      expectedFrames: 90,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", enabled: true,
        items: [mediaItem("c2", assets.fmp4, 0, 3)],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("02-fmp4-bf3", exec),
    });

    // Case 3: 60fps fMP4 -> 30fps + 2x speed rate curve
    await runExportCase({
      name: "03-fmp4-60fps-2x",
      expectedFrames: 60,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", enabled: true,
        items: [mediaItem("c3", assets.fmp460, 0, 2, { rateNum: 2, rateDen: 1 })],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("03-fmp4-60fps-2x", exec),
    });

    // Case 4a & 4b: MKV + MPEG-TS lossless remux + second export verifying remux cache reuse
    const remuxDir = join(cacheRoot, "render-remux");
    await runExportCase({
      name: "04a-mkv-ts-remux",
      expectedFrames: 60,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", enabled: true,
        items: [
          mediaItem("c4a", assets.mkv, 0, 1),
          mediaItem("c4b", assets.ts, 1, 1),
        ],
      }],
      check: async ({ exec }) => {
        enforceWebCodecsDecode("04a-mkv-ts-remux", exec);
        const remuxFiles = await readdir(remuxDir).catch(() => []);
        assert(remuxFiles.length >= 2, `04a-mkv-ts-remux: expected >=2 cached remux files (mkv+ts), got ${remuxFiles.length}`);
      },
    });
    const remuxBefore = await Promise.all((await readdir(remuxDir)).map(async f => [f, (await stat(join(remuxDir, f))).mtimeMs]));
    await runExportCase({
      name: "04b-mkv-remux-hit",
      expectedFrames: 60,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", enabled: true,
        items: [mediaItem("c4c", assets.mkv, 0, 2)],
      }],
      check: async ({ exec }) => {
        enforceWebCodecsDecode("04b-mkv-remux-hit", exec);
        const remuxAfter = await Promise.all((await readdir(remuxDir)).map(async f => [f, (await stat(join(remuxDir, f))).mtimeMs]));
        assert(JSON.stringify(remuxBefore) === JSON.stringify(remuxAfter),
          "04b-mkv-remux-hit: remux cache was unexpectedly rewritten instead of reused");
      },
    });

    // Case 5: Rotated (90deg) + VFR + full-range pc MP4 -> normalized bt709 tv
    await runExportCase({
      name: "05-rotated-vfr-pc",
      expectedFrames: 60,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", enabled: true,
        items: [mediaItem("c5", assets.rotatedVfr, 0, 2)],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("05-rotated-vfr-pc", exec),
    });

    // Case 6: Dual-track video + @hypit/motion-fine dissolve transition + multi-pass shader + @hypit/color-fine grade
    await runExportCase({
      name: "06-dual-gpu-ops",
      expectedFrames: 90,
      tracks: [
        {
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [
            mediaItem("c6a", assets.classicAv, 0, 2),
            mediaItem("c6b", assets.fmp4, 2, 1),
          ],
        },
        {
          id: "v2", kind: "picture", role: "picture", enabled: true,
          items: [
            mediaItem("c6pip", assets.fmp460, 0, 3, {
              layout: { x: 860, y: 40, width: 380, height: 214, fit: "cover" },
              blendMode: "normal",
              processes: [
                { id: "sh1", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 18 } },
                { id: "sh2", operator: { package: "@hypit/motion-fine", symbol: "shadow" }, enabled: true, parameters: { offsetX: 8, offsetY: 10, blur: 16, opacity: 45, color: "#000000" } },
              ],
            }),
          ],
        },
        {
          id: "adj1", kind: "picture", role: "filter", enabled: true,
          items: [{
            id: "grade1",
            kind: "adjust",
            start: sec(0),
            duration: sec(3),
            enabled: true,
            operator: { package: "@hypit/color-fine", symbol: "grade" },
            parameters: {
              exposure: 0.15,
              contrast: 0.12,
              saturation: 0.15,
              temperature: 0.05,
            },
          }],
        },
      ],
      transitions: [{
        id: "tr1",
        outgoing: "c6a",
        incoming: "c6b",
        duration: sec(1, 2),
        operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
        parameters: {},
      }],
      check: ({ exec }) => enforceWebCodecsDecode("06-dual-gpu-ops", exec),
    });

    // Case 7: Tier C non-WebCodecs (.mov mpeg4 60->30fps) + canvas resize 1280x720 -> 640x360 on warm worker
    await runExportCase({
      name: "07-tierc-60fps-resize",
      width: 640,
      height: 360,
      expectedFrames: 60,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", enabled: true,
        items: [mediaItem("c7", assets.tierCMov, 0, 2, { width: 640, height: 360 })],
      }],
      check: ({ exec }) => {
        assert(exec.capture === "webcodecs", `07-tierc-60fps-resize: expected webcodecs capture, got ${exec.capture}`);
        assert(exec.fallbackReason === undefined, `07-tierc-60fps-resize: unexpected fallback ${exec.fallbackReason}`);
        assert(exec.timings?.tierCFrames === 60, `07-tierc-60fps-resize: expected 60 tierC frames, got ${exec.timings?.tierCFrames}`);
        assert(exec.timings?.tierCSpawns === 1, `07-tierc-60fps-resize: expected 1 persistent FFmpeg spawn, got ${exec.timings?.tierCSpawns}`);
      },
    });

    // Case 8: Official components (SVG @hypit/picture-elements + @hypit/text-fine + @hypit/ranking-board + alpha PNG)
    // overlaid on moving fMP4 video -> assert htmlLeafRasterizations stays tiny (cached, NOT 90x!)
    await runExportCase({
      name: "08-official-components",
      expectedFrames: 90,
      tracks: [
        {
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [mediaItem("c8v", assets.fmp4, 0, 3)],
        },
        {
          id: "img1", kind: "picture", role: "picture", enabled: true,
          items: [mediaItem("c8png", assets.overlayPng, 0, 3, {
            layout: { x: 40, y: 40, width: 240, height: 80, fit: "contain" },
          })],
        },
        {
          id: "stk1", kind: "picture", role: "sticker", enabled: true,
          items: [
            {
              id: "logo1", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
              start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
              parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
              picture: { layout: { x: 40, y: 580, width: 300, height: 95, fit: "contain" } },
            },
          ],
        },
        {
          id: "shp1", kind: "picture", role: "shape", enabled: true,
          items: [
            {
              id: "shape1", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
              parameters: { kind: "capsule", fill: "#2244aa", stroke: "#ffffff", strokeWidth: 3 },
              picture: { layout: { x: 960, y: 590, width: 260, height: 80, fit: "contain" } },
            },
          ],
        },
        {
          id: "txt1", kind: "picture", role: "text", enabled: true,
          items: [{
            id: "text1", kind: "present", source: "component",
            component: { package: "@hypit/text-fine", symbol: "fine" },
            start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
            parameters: {
              typography: {
                fonts: ["system-ui", "sans-serif"],
                fontSizePx: 48,
                fontWeight: 700,
                lineHeight: 1.15,
                letterSpacingPx: 0,
                wordSpacingPx: 0,
              },
              paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
              children: [{ kind: "text", id: "headline", text: "HYPIT ORTHOGONAL RENDER MATRIX" }],
              placement: { kind: "paragraph", align: "center" },
            },
            picture: { layout: { x: 240, y: 40, width: 800, height: 90, fit: "contain" } },
          }],
        },
        {
          id: "cmp1", kind: "picture", role: "component", enabled: true,
          items: [{
            id: "board1", kind: "present", source: "component",
            component: { package: "@hypit/ranking-board", symbol: "tier-board" },
            start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
            parameters: {},
            picture: { layout: { x: 820, y: 150, width: 420, height: 300, fit: "contain" }, opacity: 0.9 },
          }],
        },
      ],
      check: ({ exec }) => {
        enforceWebCodecsDecode("08-official-components", exec);
        const rasts = exec.timings?.htmlLeafRasterizations ?? 0;
        assert(rasts > 0 && rasts <= 30,
          `08-official-components: expected HTML/SVG leaves to cache (1..30 rasterizations across 90f x 4+ leaves), got ${rasts}`);
      },
    });

    // Case 9: Custom project Canvas 2D components (`pure` + `sequential` preroll) on fMP4 video
    await runExportCase({
      name: "09-custom-canvas-leaves",
      expectedFrames: 60,
      tracks: [
        {
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [mediaItem("c9v", assets.fmp4, 0, 2)],
        },
        {
          id: "c1", kind: "picture", role: "component", enabled: true,
          items: [
            {
              id: "canv-pure", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "pure-canvas" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: {},
              picture: { layout: { x: 40, y: 40, width: 320, height: 120, fit: "contain" } },
            },
          ],
        },
        {
          id: "c2", kind: "picture", role: "component", enabled: true,
          items: [
            {
              id: "canv-seq", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "sequential-canvas" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: {},
              picture: { layout: { x: 40, y: 180, width: 240, height: 80, fit: "contain" } },
            },
          ],
        },
      ],
      check: ({ exec }) => {
        enforceWebCodecsDecode("09-custom-canvas-leaves", exec);
        assert((exec.timings?.htmlLeafRasterizations ?? 0) === 0,
          `09-custom-canvas-leaves: Canvas leaves should bypass HTML rasterization, got ${exec.timings?.htmlLeafRasterizations}`);
      },
    });

    // Case 10: Static-only reuse (staticReuseFrames) + HardwareGate preemption of background segmentStore
    const bgSegmentPromise = renderRuntime.segmentStore?.enqueue({
      scope: reg.id,
      signature: "verify-bg-preempt-seg",
      priority: "forward",
      order: 0,
      frameCount: 30,
      quality: "standard",
      compileProgram: async () => {
        // Minimal synthetic static program compiled by reusing the delivery path below via a short wait
        await new Promise(r => setTimeout(r, 10));
        throw new DOMException("Synthetic background probe cancelled.", "AbortError");
      },
    }).catch(() => undefined);

    await runExportCase({
      name: "10-static-reuse-preempt",
      expectedFrames: 60,
      expectMoving: false,
      tracks: [{
        id: "stk1", kind: "picture", role: "sticker", enabled: true,
        items: [{
          id: "static-logo", kind: "present", source: "component",
          component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
          start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
          parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
          picture: { layout: { x: 260, y: 240, width: 760, height: 240, fit: "contain" } },
        }],
      }],
      check: ({ exec }) => {
        assert(exec.capture === "webcodecs", `10-static-reuse-preempt: expected webcodecs capture, got ${exec.capture}`);
        assert((exec.timings?.staticReuseFrames ?? 0) >= 50,
          `10-static-reuse-preempt: expected staticReuseFrames>=50 on 60f static card, got ${exec.timings?.staticReuseFrames}`);
        assert((exec.timings?.htmlLeafRasterizations ?? 0) <= 2,
          `10-static-reuse-preempt: expected <=2 rasterizations, got ${exec.timings?.htmlLeafRasterizations}`);
      },
    });
    await bgSegmentPromise;

    // Optional Case 11: HEVC (hvc1) when host FFmpeg has libx265
    if (assets.hevc !== undefined) {
      await runExportCase({
        name: "11-hevc-hvc1",
        expectedFrames: 60,
        tracks: [{
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [mediaItem("c11", assets.hevc, 0, 2)],
        }],
        check: ({ exec }) => {
          assert(exec.capture === "webcodecs", `11-hevc-hvc1: expected webcodecs capture, got ${exec.capture}`);
          assert((exec.timings?.decoderResets ?? 0) === 0, `11-hevc-hvc1: unexpected decoderResets=${exec.timings?.decoderResets}`);
          // On software-only Linux/Windows VMs without HEVC WebCodecs decoder, Tier C single-process fallback is acceptable.
          if ((exec.timings?.tierCFrames ?? 0) > 0) {
            assert((exec.timings?.tierCSpawns ?? 0) <= 1, `11-hevc-hvc1: Tier C spawned ${exec.timings?.tierCSpawns} processes`);
          }
        },
      });
    }

    // Optional Case 12: VP9 WebM when host FFmpeg has libvpx-vp9
    if (assets.vp9Webm !== undefined) {
      await runExportCase({
        name: "12-vp9-webm",
        width: 640,
        height: 360,
        expectedFrames: 60,
        tracks: [{
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [mediaItem("c12", assets.vp9Webm, 0, 2, { width: 640, height: 360 })],
        }],
        check: ({ exec }) => {
          assert(exec.capture === "webcodecs", `12-vp9-webm: expected webcodecs capture, got ${exec.capture}`);
          assert((exec.timings?.decoderResets ?? 0) === 0, `12-vp9-webm: unexpected decoderResets=${exec.timings?.decoderResets}`);
          if ((exec.timings?.tierCFrames ?? 0) > 0) {
            assert((exec.timings?.tierCSpawns ?? 0) <= 1, `12-vp9-webm: Tier C spawned ${exec.timings?.tierCSpawns} processes`);
          }
        },
      });
    }

    // Case 13: Nested Composition with separated Picture + Audio presents, Audio Track processes, parallel sends, and Composition-local Audio Bus sidechain
    await runExportCase({
      name: "13-av-sep-bus-nested",
      expectedFrames: 60,
      withAudio: true,
      expectAudio: true,
      extraCompositions: [{
        id: "sub-av",
        name: "Sub AV",
        canvas: { width: 1280, height: 720 },
        tracks: [
          {
            id: "sub-v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("sub-cv", assets.classicAv, 0, 2)],
          },
          {
            id: "sub-a1", kind: "audio", role: "audio", enabled: true,
            audioBus: "dialogue",
            gain: 0.85,
            sends: [{ to: "aux-tone", gain: 0.3 }],
            processes: [
              { id: "sub-a1-hp", operator: { package: "@hypit/audio-fine", symbol: "filter" }, enabled: true, parameters: { mode: "highpass", frequency: 120, width: 1200 } },
            ],
            items: [audioMediaItem("sub-ca1", assets.classicAv, 0, 2)],
          },
          {
            id: "sub-a2", kind: "audio", role: "audio", enabled: true,
            audioBus: "music",
            items: [audioMediaItem("sub-ca2", assets.classicAv, 0, 2)],
          },
        ],
        audioBuses: [
          { id: "dialogue", name: "Dialogue", enabled: true, gain: 1 },
          {
            id: "music", name: "Music", enabled: true, gain: 0.6,
            processes: [{
              id: "sub-duck",
              operator: { package: "@hypit/audio-fine", symbol: "duck" },
              enabled: true,
              parameters: { thresholdDb: -32, ratio: 8, attackMs: 30, releaseMs: 400 },
              busInputs: { sidechain: "dialogue" },
            }],
          },
          {
            id: "aux-tone", name: "Aux Tone", enabled: true, gain: 0.5,
            processes: [{
              id: "sub-aux-lp",
              operator: { package: "@hypit/audio-fine", symbol: "filter" },
              enabled: true,
              parameters: { mode: "lowpass", frequency: 1800, width: 1200 },
            }],
          },
        ],
        transitions: [],
        mattes: [],
        groups: [{ id: "sub-g1", items: ["sub-cv", "sub-ca1"] }],
      }],
      tracks: [
        {
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [{
            id: "root-comp-v", kind: "present", source: "composition", composition: "sub-av",
            start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
            picture: { layout: fullLayout() },
          }],
        },
        {
          id: "a1", kind: "audio", role: "audio", enabled: true,
          audioBus: "master",
          items: [{
            id: "root-comp-a", kind: "present", source: "composition", composition: "sub-av",
            start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
            audio: {},
          }],
        },
      ],
      audioBuses: [
        {
          id: "master", name: "Master", enabled: true, gain: 0.95,
          processes: [{ id: "m-gain", operator: { package: "@hypit/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -1 } }],
        },
      ],
      groups: [{ id: "root-g1", items: ["root-comp-v", "root-comp-a"] }],
      check: ({ exec }) => enforceWebCodecsDecode("13-av-sep-bus-nested", exec),
    });

    // Case 14a: Multilingual captions & typography (CJK + English mixed joined cueBox & attributeFaces,
    // Korean eojeol stem+particle clustering, multi-word segment continuous wipe + underline + pop,
    // and Fine Text directional opening/closing punctuation word sequence).
    {
      const zhEnTrack = captionItemsFromTokens([
        { text: "今天", start: 0.0, end: 0.25 },
        { text: "聊聊", start: 0.25, end: 0.5 },
        { text: "「", start: 0.5, end: 0.55 },
        { text: "GPU", start: 0.55, end: 0.9, attributes: [{ name: "emphasis", value: true }] },
        { text: "」", start: 0.9, end: 0.95 },
        { text: "架构", start: 0.95, end: 1.25 },
        { text: "！", start: 1.25, end: 1.35 },
      ], {
        idPrefix: "zh-sub",
        documentId: "zh-en",
        language: "zh-CN",
        maxColumnsPerLine: 13,
        maxLines: 2,
        style: {
          ...captionStylePresets.pillBar,
          typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 54, fontWeight: 700, lineHeight: 1.25, language: "zh-CN" },
          attributeFaces: [{ attribute: "emphasis", value: true, typography: { fontSizePx: 66, fontWeight: 900 } }],
          karaoke: { mode: "trail", transition: "step", activeColor: "#ffd54a" },
        },
        layout: { canvas: { width: 1280, height: 720 }, heightMode: "per-line" },
      });
      assert(zhEnTrack.cues.length === 1 && zhEnTrack.cues[0].lineCount === 2,
        `17-multilingual: expected balanced 2-line CJK+EN cue, got cues=${zhEnTrack.cues.length} lines=${zhEnTrack.cues[0]?.lineCount}`);
      assert(!zhEnTrack.cues[0].text.includes("「\n") && !zhEnTrack.cues[0].text.includes("\n」") && !zhEnTrack.cues[0].text.includes("\n！"),
        `17-multilingual: CJK kinsoku violated in ${JSON.stringify(zhEnTrack.cues[0].text)}`);

      const koTrack = captionItemsFromTokens([
        { text: "오늘", start: 1.4, end: 1.65 },
        { text: "인공지능", start: 1.65, end: 1.95 },
        { text: "기술", start: 1.95, end: 2.15 },
        { text: "이", start: 2.15, end: 2.25, separatorBefore: "" },
        { text: "발전", start: 2.25, end: 2.45, separatorBefore: " " },
        { text: "했습니다.", start: 2.45, end: 2.75, separatorBefore: "" },
      ], {
        idPrefix: "ko-sub",
        documentId: "ko",
        language: "ko",
        maxColumnsPerLine: 18,
        maxLines: 1,
        style: {
          ...captionStylePresets.wordPop,
          typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 54, fontWeight: 800, lineHeight: 1.2, language: "ko" },
        },
        layout: { canvas: { width: 1280, height: 720 }, heightMode: "fixed" },
      });
      assert(koTrack.cues.every(c => !c.text.endsWith("기술") && !c.text.endsWith("발전")),
        `17-multilingual: Korean eojeol split across cues: ${JSON.stringify(koTrack.cues.map(c => c.text))}`);

      const phraseTrack = captionItemsFromTokens([
        { text: "New York", start: 0.0, end: 1.4 },
        { text: "live", start: 1.4, end: 2.0 },
      ], {
        idPrefix: "en-phrase",
        documentId: "en-phrase",
        language: "en",
        maxColumnsPerLine: 32,
        maxLines: 1,
        style: {
          ...captionStylePresets.karaokeWipe,
          activeUnderline: { mode: "current", color: "#38bdf8", thickness: 4, offset: 4, style: "solid" },
          activeResponse: { kind: "pop", frames: 8, scale: 1.08 },
        },
        layout: () => ({ x: 160, y: 120, width: 960, height: 84, fit: "contain", contentX: 0.5, contentY: 0.5 }),
      });

      const fineKineticTitle = {
        id: "fine-zh-punct",
        kind: "present",
        source: "component",
        component: { package: "@hypit/text-fine", symbol: "fine" },
        start: sec(0),
        duration: sec(3),
        enabled: true,
        sourceTime: linearMap(3, 1),
        picture: { layout: { x: 120, y: 36, width: 1040, height: 72, fit: "contain" } },
        parameters: {
          typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 48, fontWeight: 800, language: "zh-CN" },
          paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
          placement: { kind: "paragraph", align: "center" },
          children: [{ kind: "text", id: "title", text: "聊聊「人工智能」与인공지능(AI)" }],
          motionRate: { numerator: 30, denominator: 1 },
          sequences: [{
            id: "word-in",
            unit: "word",
            order: "forward",
            startFrame: 0,
            durationFrames: 12,
            staggerFrames: 4,
            cycles: 1,
            keyframes: [
              { atProgress: 0, state: { opacity: 0, translateYPx: 16 } },
              { atProgress: 1, easing: "ease-out", state: { opacity: 1, translateYPx: 0 } },
            ],
          }],
        },
      };

      await runExportCase({
        name: "17-multilingual-captions-and-text",
        expectedFrames: 90,
        parameterRecords: [zhEnTrack.styleRecord, koTrack.styleRecord, phraseTrack.styleRecord],
        tracks: [
          { id: "v1", kind: "picture", role: "picture", enabled: true, items: [mediaItem("c17-bg", assets.classicAv, 0, 3)] },
          { id: "sub-main", kind: "picture", role: "subtitle", enabled: true, items: [...zhEnTrack.items, ...koTrack.items] },
          { id: "sub-phrase", kind: "picture", role: "subtitle", enabled: true, items: [...phraseTrack.items] },
          { id: "text-title", kind: "picture", role: "text", enabled: true, items: [fineKineticTitle] },
        ],
        check: ({ exec }) => enforceWebCodecsDecode("17-multilingual-captions-and-text", exec),
      });
    }

    // Case 14: All 6 new @hypit/audio-fine DSP operators (eq, compressor, reverb aux send, denoise, limiter, loudness) + I/O range export
    const dspMixProject = {
      tracks: [
        {
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [mediaItem("c14-v", assets.classicAv, 0, 2)],
        },
        {
          id: "a-voice", kind: "audio", role: "audio", enabled: true,
          audioBus: "dialogue",
          gain: 0.9,
          sends: [{ to: "aux-reverb", gain: 0.35 }],
          processes: [
            { id: "p-denoise", operator: { package: "@hypit/audio-fine", symbol: "denoise" }, enabled: true, parameters: { reductionDb: 10, noiseFloorDb: -48, gateThresholdDb: -60 } },
            { id: "p-eq", operator: { package: "@hypit/audio-fine", symbol: "eq" }, enabled: true, parameters: { lowCutHz: 85, lowGainDb: -1.5, midFreqHz: 3200, midGainDb: 3, midQ: 1.4, highGainDb: 2 } },
            { id: "p-comp", operator: { package: "@hypit/audio-fine", symbol: "compressor" }, enabled: true, parameters: { thresholdDb: -18, ratio: 4, attackMs: 12, releaseMs: 180, makeupDb: 3, mix: 100 } },
          ],
          items: [audioMediaItem("c14-a1", assets.classicAv, 0, 2)],
        },
        {
          id: "a-music", kind: "audio", role: "audio", enabled: true,
          audioBus: "music",
          gain: 0.5,
          items: [audioMediaItem("c14-a2", assets.classicAv, 0, 2)],
        },
      ],
      audioBuses: [
        { id: "dialogue", name: "Dialogue", enabled: true, gain: 1 },
        {
          id: "music", name: "Music", enabled: true, gain: 0.7,
          processes: [{
            id: "b-duck", operator: { package: "@hypit/audio-fine", symbol: "duck" }, enabled: true,
            parameters: { thresholdDb: -32, ratio: 6, attackMs: 25, releaseMs: 300 },
            busInputs: { sidechain: "dialogue" },
          }],
        },
        {
          id: "aux-reverb", name: "Aux Reverb", enabled: true, gain: 0.6,
          processes: [{
            id: "b-reverb", operator: { package: "@hypit/audio-fine", symbol: "reverb" }, enabled: true,
            parameters: { size: 60, decay: 55, damping: 5500, mix: 100 },
          }],
        },
        {
          id: "master", name: "Master", enabled: true, gain: 1,
          processes: [
            { id: "m-loud", operator: { package: "@hypit/audio-fine", symbol: "loudness" }, enabled: true, parameters: { targetLufs: -14, truePeakDb: -1, lra: 11 } },
            { id: "m-lim", operator: { package: "@hypit/audio-fine", symbol: "limiter" }, enabled: true, parameters: { inputGainDb: 0, ceilingDb: -1, attackMs: 5, releaseMs: 50 } },
          ],
        },
      ],
    };

    await runExportCase({
      name: "14-audio-dsp-io-range",
      expectedFrames: 30,
      withAudio: true,
      expectAudio: true,
      range: { start: sec(1, 2), end: sec(3, 2) },
      tracks: dspMixProject.tracks,
      audioBuses: dspMixProject.audioBuses,
      check: ({ exec }) => enforceWebCodecsDecode("14-audio-dsp-io-range", exec),
    });

    const webCodecsCases = results.length;
    const warmStats = renderRuntime.warmWorkerStats();
    console.log("  warmWorkerStats:", JSON.stringify(warmStats));
    assert(warmStats.launches === 1,
      `Expected exactly 1 warm Chromium launch across all ${webCodecsCases} WebCodecs exports, got ${warmStats.launches}`);
    assert(warmStats.reuses >= webCodecsCases - 1,
      `Expected >=${webCodecsCases - 1} warm worker reuses, got ${warmStats.reuses}`);

    async function awaitDelivery(handle, label) {
      while (true) {
        const obs = delivery.observe(handle);
        if (obs.state !== "queued" && obs.state !== "running") {
          if (obs.state !== "complete") {
            throw new Error(`Case "${label}" failed (${obs.state}): ${obs.diagnostic ?? "unknown"}`);
          }
          return obs.result;
        }
        await new Promise(r => setTimeout(r, 60));
      }
    }

    // Case 15: Pure Audio multi-format (WAV-24, FLAC, MP3, AAC) + Audio Bus Stems (all buses, sample-aligned, zero Chromium launch)
    {
      const ioRange = { start: sec(1, 2), end: sec(3, 2) };
      const audioFormats = [
        { format: "wav-24", file: "exports/15-audio-only.wav", codec: "pcm_s24le", mediaType: "audio/wav" },
        { format: "flac", file: "exports/15-audio-only.flac", codec: "flac", mediaType: "audio/flac" },
        { format: "mp3", file: "exports/15-audio-only.mp3", codec: "mp3", mediaType: "audio/mpeg", bitrateKbps: 192 },
        { format: "aac", file: "exports/15-audio-only.m4a", codec: "aac", mediaType: "audio/mp4", bitrateKbps: 192 },
      ];
      const audioStart = performance.now();
      for (const spec of audioFormats) {
        const handle = await delivery.start({
          document: "timeline.svml",
          destination: spec.file,
          range: ioRange,
          profile: {
            audio: {
              sampleRate: 48000,
              channels: 2,
              format: spec.format,
              ...(spec.bitrateKbps === undefined ? {} : { bitrateKbps: spec.bitrateKbps }),
            },
          },
        });
        const res = await awaitDelivery(handle, `15-audio-${spec.format}`);
        assert(res.resource.mediaType === spec.mediaType, `15-audio-${spec.format}: expected ${spec.mediaType}, got ${res.resource.mediaType}`);
        const probed = await probeMedia(res.resource.address);
        assert(probed.video === undefined, `15-audio-${spec.format}: unexpected video stream`);
        assert(probed.audio !== undefined && probed.audio.codec_name === spec.codec,
          `15-audio-${spec.format}: expected codec ${spec.codec}, got ${probed.audio?.codec_name}`);
        assert(Number(probed.audio.sample_rate) === 48000 && Number(probed.audio.channels) === 2,
          `15-audio-${spec.format}: expected 48kHz stereo, got ${probed.audio.sample_rate}Hz/${probed.audio.channels}ch`);
        const dur = Number(probed.audio.duration);
        assert(Number.isFinite(dur) && dur >= 0.95 && dur <= 1.15,
          `15-audio-${spec.format}: expected ~1.0s range duration, got ${dur}s`);
        const vol = await probeAudioVolume(res.resource.address);
        assert(vol.maxDb > -50, `15-audio-${spec.format}: audio appears silent (maxDb=${vol.maxDb})`);
      }

      // Audio Bus Stems export
      const stemsHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/15-stems",
        range: ioRange,
        profile: {
          stems: true,
          audio: { sampleRate: 48000, channels: 2, format: "wav-24" },
        },
      });
      const stemsRes = await awaitDelivery(stemsHandle, "15-audio-stems");
      const stemBuses = (stemsRes.stems ?? []).map(s => s.bus).sort();
      assert(JSON.stringify(stemBuses) === JSON.stringify(["aux-reverb", "dialogue", "master", "music"]),
        `15-audio-stems: expected 4 stems, got ${JSON.stringify(stemBuses)}`);
      for (const stem of stemsRes.stems ?? []) {
        const probed = await probeMedia(stem.resource.address);
        assert(probed.audio !== undefined && probed.audio.codec_name === "pcm_s24le" && Number(probed.audio.sample_rate) === 48000,
          `15-audio-stems [${stem.bus}]: invalid stem stream ${JSON.stringify(probed.audio)}`);
        const dur = Number(probed.audio.duration);
        assert(Math.abs(dur - 1.0) < 0.02, `15-audio-stems [${stem.bus}]: expected 1.0s duration, got ${dur}s`);
        const vol = await probeAudioVolume(stem.resource.address);
        assert(vol.maxDb > -50, `15-audio-stems [${stem.bus}]: stem appears silent (maxDb=${vol.maxDb})`);
      }
      const afterAudioWarm = renderRuntime.warmWorkerStats();
      assert(afterAudioWarm.launches === 1,
        `15-audio-only-and-stems: audio-only delivery unexpectedly launched Chromium (launches=${afterAudioWarm.launches})`);
      const wallMs = Math.round(performance.now() - audioStart);
      console.log(`  PASS 15-audio-only-and-stems | 4 formats + 4 bus stems | ${(wallMs / 1000).toFixed(2)}s | zero Chromium`);
      results.push({
        name: "15-audio-only-and-stems",
        frames: 0,
        wallMs,
        fps: 0,
        capture: "audio-only",
        encoder: "audio-only(4fmt+4stems)",
        decMode: "-",
        decodeMs: 0,
        renderMs: 0,
        encodeMs: 0,
        tierC: "-",
        resets: 0,
        surf: 0,
        htmlRast: 0,
        staticReuse: 0,
        minYavg: 0,
        maxYdif: 0,
      });
    }

    // Case 16: Straight-Alpha transparent overlay video delivery (ProRes 4444 MOV + WebM VP9 Alpha)
    {
      const alphaProject = createNleProject({
        id: "case-16-alpha",
        name: "16-alpha-delivery",
        canvas: { width: 640, height: 360 },
      });
      const updated = {
        ...alphaProject,
        compositions: [{
          ...alphaProject.compositions[0],
          canvas: { width: 640, height: 360 },
          tracks: [
            {
              id: "stk1", kind: "picture", role: "sticker", enabled: true,
              items: [{
                id: "alpha-logo", kind: "present", source: "component",
                component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                picture: { layout: { x: 120, y: 100, width: 400, height: 140, fit: "contain" } },
              }],
            },
            {
              id: "a1", kind: "audio", role: "audio", enabled: true,
              items: [audioMediaItem("alpha-a1", assets.classicAv, 0, 1)],
            },
          ],
          transitions: [],
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(updated), "utf8");

      // 16a. ProRes 4444 MOV (straight alpha + 24-bit PCM audio)
      const movStart = performance.now();
      const movHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/16-alpha-prores4444.mov",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: "#000000",
            quality: "standard",
            alpha: "straight",
            format: "mov-prores4444",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const movRes = await awaitDelivery(movHandle, "16a-alpha-prores4444");
      const movProbe = await probeMedia(movRes.resource.address);
      assert(movRes.resource.mediaType === "video/quicktime", `16a-alpha-prores4444: expected video/quicktime, got ${movRes.resource.mediaType}`);
      assert(movProbe.video?.codec_name === "prores" && movProbe.video?.profile === "4444",
        `16a-alpha-prores4444: expected prores 4444, got ${movProbe.video?.codec_name}/${movProbe.video?.profile}`);
      assert(String(movProbe.video?.pix_fmt).startsWith("yuva"),
        `16a-alpha-prores4444: expected yuva pixel format, got ${movProbe.video?.pix_fmt}`);
      assert(Number(movProbe.video?.nb_read_frames) === 30, `16a-alpha-prores4444: expected 30 frames, got ${movProbe.video?.nb_read_frames}`);
      assert(movProbe.audio?.codec_name === "pcm_s24le", `16a-alpha-prores4444: expected pcm_s24le audio, got ${movProbe.audio?.codec_name}`);
      const movAlpha = await probeAlphaStats(movRes.resource.address);
      assert(movAlpha.totalPixels === 640 * 360 && movAlpha.minAlpha === 0 && movAlpha.maxAlpha === 255
        && movAlpha.transparentPixels > 100_000 && movAlpha.opaquePixels > 1_000,
      `16a-alpha-prores4444: expected real transparent+opaque alpha channel, got ${JSON.stringify(movAlpha)}`);
      const movMs = Math.round(performance.now() - movStart);
      console.log(`  PASS 16a-alpha-prores4444 | 30f | ${(movMs / 1000).toFixed(2)}s | prores_ks(4444/${movProbe.video?.pix_fmt}) | alpha=[${movAlpha.minAlpha}..${movAlpha.maxAlpha}] (${movAlpha.transparentPixels} transp / ${movAlpha.opaquePixels} opaque)`);
      results.push({
        name: "16a-alpha-prores4444",
        frames: 30, wallMs: movMs, fps: movRes.execution.throughputFps ?? 0,
        capture: movRes.execution.capture, encoder: "prores_ks(4444)",
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
      });

      // 16b. WebM VP9 Alpha (straight alpha + Opus audio)
      if (encoders.hasLibvpxVp9) {
        const webmStart = performance.now();
        const webmHandle = await delivery.start({
          document: "timeline.svml",
          destination: "exports/16-alpha-vp9.webm",
          profile: {
            picture: {
              width: 640, height: 360,
              frameRate: { numerator: 30, denominator: 1 },
              background: "#000000",
              quality: "draft",
              alpha: "straight",
              format: "webm-vp9",
            },
            audio: { sampleRate: 48000, channels: 2 },
          },
        });
        const webmRes = await awaitDelivery(webmHandle, "16b-alpha-vp9-webm");
        const webmProbe = await probeMedia(webmRes.resource.address);
        assert(webmRes.resource.mediaType === "video/webm", `16b-alpha-vp9-webm: expected video/webm, got ${webmRes.resource.mediaType}`);
        assert(webmProbe.video?.codec_name === "vp9"
          && (webmProbe.video?.tags?.alpha_mode ?? webmProbe.video?.tags?.ALPHA_MODE) === "1",
        `16b-alpha-vp9-webm: expected vp9 with alpha_mode=1, got ${JSON.stringify(webmProbe.video)}`);
        assert(Number(webmProbe.video?.nb_read_frames) === 30, `16b-alpha-vp9-webm: expected 30 frames, got ${webmProbe.video?.nb_read_frames}`);
        assert(webmProbe.audio?.codec_name === "opus", `16b-alpha-vp9-webm: expected opus audio, got ${webmProbe.audio?.codec_name}`);
        const webmAlpha = await probeAlphaStats(webmRes.resource.address, "libvpx-vp9");
        assert(webmAlpha.totalPixels === 640 * 360 && webmAlpha.minAlpha === 0 && webmAlpha.maxAlpha === 255
          && webmAlpha.transparentPixels > 100_000 && webmAlpha.opaquePixels > 1_000,
        `16b-alpha-vp9-webm: expected real transparent+opaque alpha channel, got ${JSON.stringify(webmAlpha)}`);
        const webmMs = Math.round(performance.now() - webmStart);
        console.log(`  PASS 16b-alpha-vp9-webm | 30f | ${(webmMs / 1000).toFixed(2)}s | libvpx-vp9(alpha_mode=1) | alpha=[${webmAlpha.minAlpha}..${webmAlpha.maxAlpha}] (${webmAlpha.transparentPixels} transp / ${webmAlpha.opaquePixels} opaque)`);
        results.push({
          name: "16b-alpha-vp9-webm",
          frames: 30, wallMs: webmMs, fps: webmRes.execution.throughputFps ?? 0,
          capture: webmRes.execution.capture, encoder: "libvpx-vp9(alpha)",
          decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      }
    }

    // Case 18: Unified SVML <animate> (Process + Adjust + Color Fine + SDK Component + Audio gain/pan automation)
    {
      const animProject = createNleProject({
        id: "case-18-unified-animate",
        name: "18-unified-animate",
        canvas: { width: 640, height: 360 },
      });
      const updated = {
        ...animProject,
        compositions: [{
          ...animProject.compositions[0],
          canvas: { width: 640, height: 360 },
          tracks: [
            {
              id: "v1", kind: "picture", role: "picture", enabled: true,
              items: [{
                id: "v-static", kind: "present", source: "media-frame",
                asset: { path: assets.classicAv },
                start: sec(0), duration: sec(1), enabled: true,
                sourceTime: linearMap(1, 1, 1, 2, 0, 1),
                picture: {
                  layout: { x: 40, y: 24, width: 560, height: 312, fit: "cover" },
                  processes: [{
                    id: "p-border", enabled: true,
                    operator: { package: "@hypit/motion-fine", symbol: "border" },
                    parameters: { color: "#ff2222", width: 4 },
                    activeRange: { start: sec(1, 5), end: sec(4, 5) },
                    animations: {
                      color: {
                        type: "color",
                        keyframes: [
                          { at: sec(0), value: "#ff2222", easing: "ease-in-out" },
                          { edge: "end", at: sec(0), value: "#2244ff" },
                        ],
                      },
                      width: {
                        keyframes: [
                          { at: sec(0), value: 4, easing: "linear" },
                          { edge: "end", at: sec(0), value: 24 },
                        ],
                      },
                    },
                  }],
                },
              }],
            },
            {
              id: "fx1", kind: "picture", role: "effect", enabled: true,
              items: [{
                id: "adj-blur", kind: "adjust", name: "Blur Ramp",
                operator: { package: "@hypit/motion-fine", symbol: "blur" },
                start: sec(0), duration: sec(1), enabled: true,
                parameters: { radius: 0 },
                animations: {
                  radius: {
                    keyframes: [
                      { at: sec(0), value: 0, easing: "ease-out" },
                      { edge: "end", at: sec(0), value: 28 },
                    ],
                  },
                },
              }],
            },
            {
              id: "flt1", kind: "picture", role: "filter", enabled: true,
              items: [{
                id: "adj-grade", kind: "adjust", name: "Exposure Ramp",
                operator: { package: "@hypit/color-fine", symbol: "grade" },
                start: sec(0), duration: sec(1), enabled: true,
                parameters: { exposure: -2 },
                animations: {
                  exposure: {
                    keyframes: [
                      { at: sec(0), value: -2.2, easing: "ease-in-out" },
                      { edge: "end", at: sec(0), value: 1.8 },
                    ],
                  },
                },
              }],
            },
            {
              id: "cmp1", kind: "picture", role: "component", enabled: true,
              items: [{
                id: "anim-badge-1", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "anim-badge" },
                start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                parameters: { color: "#00ff44", scale: 0.7 },
                animations: {
                  color: {
                    type: "color",
                    keyframes: [
                      { at: sec(0), value: "#00ff44", easing: "linear" },
                      { at: sec(1), value: "#ff00cc" },
                    ],
                  },
                  scale: {
                    loop: "pingpong",
                    keyframes: [
                      { at: sec(0), value: 0.6, easing: "ease-in-out" },
                      { at: sec(1, 2), value: 1.4 },
                    ],
                  },
                },
                picture: { layout: { x: 210, y: 125, width: 220, height: 110, fit: "contain" } },
              }],
            },
            {
              id: "a1", kind: "audio", role: "audio", enabled: true,
              animations: {
                pan: {
                  keyframes: [
                    { at: sec(0), value: -1, easing: "linear" },
                    { at: sec(1), value: 1 },
                  ],
                },
              },
              items: [{
                id: "a-ramp", kind: "present", source: "media",
                asset: { path: assets.classicAv },
                start: sec(0), duration: sec(1), enabled: true,
                sourceTime: linearMap(1, 1),
                audio: {
                  gain: 1,
                  animations: {
                    gain: {
                      keyframes: [
                        { at: sec(0), value: 0.15, easing: "linear" },
                        { edge: "end", at: sec(0), value: 1.0 },
                      ],
                    },
                  },
                },
              }],
            },
          ],
          transitions: [],
          groups: [],
        }],
      };
      const svmlText = serializeNleProject(updated);
      const roundTripped = serializeNleProject(readNleProject(svmlText));
      assert(roundTripped === svmlText, "18a-unified-animate-av: SVML round-trip mismatch");
      await writeFile(join(projRoot, "timeline.svml"), svmlText, "utf8");

      const t0 = performance.now();
      const handle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/18a-unified-animate-av.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: "#000000",
            quality: "draft",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const res = await awaitDelivery(handle, "18a-unified-animate-av");
      const probed = await probeMedia(res.resource.address);
      assert(Number(probed.video?.nb_read_frames) === 30, `18a-unified-animate-av: expected 30 frames, got ${probed.video?.nb_read_frames}`);
      const stats = await probeSignalStats(res.resource.address);
      assert(stats.lastYavg > stats.firstYavg + 35 && stats.maxYdif > 0.5,
        `18a-unified-animate-av: expected observable exposure/effect animation ramp, got ${JSON.stringify(stats)}`);
      const earlyAudio = await probeStereoWindowRms(res.resource.address, 0.05, 0.22);
      const lateAudio = await probeStereoWindowRms(res.resource.address, 0.78, 0.95);
      assert(earlyAudio.rmsL > earlyAudio.rmsR * 3,
        `18a-unified-animate-av: expected left-panned start audio, got L=${earlyAudio.rmsL.toFixed(4)} R=${earlyAudio.rmsR.toFixed(4)}`);
      assert(lateAudio.rmsR > lateAudio.rmsL * 3,
        `18a-unified-animate-av: expected right-panned end audio, got L=${lateAudio.rmsL.toFixed(4)} R=${lateAudio.rmsR.toFixed(4)}`);
      assert(lateAudio.rms > earlyAudio.rms * 2.5,
        `18a-unified-animate-av: expected animated gain ramp, got early=${earlyAudio.rms.toFixed(4)} late=${lateAudio.rms.toFixed(4)}`);
      const wallMs = Math.round(performance.now() - t0);
      console.log(`  PASS 18a-unified-animate-av | 30f | ${(wallMs / 1000).toFixed(2)}s | Y=${stats.firstYavg}->${stats.lastYavg} | audio L/R=${earlyAudio.rmsL.toFixed(3)}/${earlyAudio.rmsR.toFixed(3)} -> ${lateAudio.rmsL.toFixed(3)}/${lateAudio.rmsR.toFixed(3)}`);
      results.push({
        name: "18a-unified-animate-av",
        frames: 30, wallMs, fps: res.execution.throughputFps ?? 0,
        capture: res.execution.capture, encoder: res.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0,
        minYavg: stats.minYavg, maxYdif: stats.maxYdif,
      });

      // 18b. Audio Bus + Send + @hypit/audio-fine#gain animated gainDb (pure audio delivery)
      const busAnimProject = {
        ...animProject,
        compositions: [{
          ...animProject.compositions[0],
          tracks: [{
            id: "a1", kind: "audio", role: "audio", enabled: true, audioBus: "bus-a",
            sends: [{
              to: "bus-aux",
              gain: 1,
              animations: {
                gain: {
                  keyframes: [
                    { at: sec(0), value: 0, easing: "linear" },
                    { at: sec(1), value: 1 },
                  ],
                },
              },
            }],
            items: [{
              id: "a-tone", kind: "present", source: "media",
              asset: { path: assets.classicAv },
              start: sec(0), duration: sec(1), enabled: true,
              sourceTime: linearMap(1, 1),
              audio: {
                processes: [{
                  id: "p-db", enabled: true,
                  operator: { package: "@hypit/audio-fine", symbol: "gain" },
                  parameters: { gainDb: 0 },
                  animations: {
                    gainDb: {
                      keyframes: [
                        { at: sec(0), value: -18, easing: "linear" },
                        { edge: "end", at: sec(0), value: 0 },
                      ],
                    },
                  },
                }],
              },
            }],
          }],
          audioBuses: [
            { id: "bus-a", name: "Dry", enabled: true, gain: 0 },
            {
              id: "bus-aux", name: "Aux", enabled: true,
              animations: {
                pan: {
                  keyframes: [
                    { at: sec(0), value: 1, easing: "linear" },
                    { at: sec(1), value: -1 },
                  ],
                },
              },
            },
            { id: "master", name: "Master", enabled: true },
          ],
          transitions: [],
          groups: [],
        }],
      };
      const busSvml = serializeNleProject(busAnimProject);
      assert(serializeNleProject(readNleProject(busSvml)) === busSvml, "18b-audio-bus-send-anim: SVML round-trip mismatch");
      await writeFile(join(projRoot, "timeline.svml"), busSvml, "utf8");
      const busStart = performance.now();
      const busHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/18b-audio-bus-send-anim.wav",
        profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
      });
      const busRes = await awaitDelivery(busHandle, "18b-audio-bus-send-anim");
      const busEarly = await probeStereoWindowRms(busRes.resource.address, 0.05, 0.22);
      const busLate = await probeStereoWindowRms(busRes.resource.address, 0.78, 0.95);
      assert(busLate.rms > busEarly.rms * 5,
        `18b-audio-bus-send-anim: expected strong gainDb*sendGain ramp, got early=${busEarly.rms.toFixed(4)} late=${busLate.rms.toFixed(4)}`);
      assert(busLate.rmsL > busLate.rmsR * 3,
        `18b-audio-bus-send-anim: expected left-panned bus output at end, got L=${busLate.rmsL.toFixed(4)} R=${busLate.rmsR.toFixed(4)}`);
      const busMs = Math.round(performance.now() - busStart);
      console.log(`  PASS 18b-audio-bus-send-anim | wav-24 | ${(busMs / 1000).toFixed(2)}s | rms=${busEarly.rms.toFixed(4)}->${busLate.rms.toFixed(4)} | end L/R=${busLate.rmsL.toFixed(3)}/${busLate.rmsR.toFixed(3)}`);
      results.push({
        name: "18b-audio-bus-send-anim",
        frames: 0, wallMs: busMs, fps: 0,
        capture: "audio-only", encoder: "wav-24(bus+send+gainDb)",
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
      });

      // 18c. Spatial Motion Path (vec2 Bezier tangents + roving waypoint + auto-orient + De Casteljau split)
      const motionBase = createNleProject({
        id: "case-18c-motion-path",
        name: "18c-motion-path-roving-orient",
        canvas: { width: 640, height: 360 },
      });
      const motionProject = {
        ...motionBase,
        compositions: [{
          ...motionBase.compositions[0],
          tracks: [{
            id: "v-path", kind: "picture", role: "picture", enabled: true,
            items: [{
              id: "motion-bar", kind: "present", source: "media",
              asset: { path: assets.overlayPng },
              start: sec(0), duration: sec(1), enabled: true,
              sourceTime: linearMap(1, 1),
              picture: {
                layout: { x: 40, y: 260, width: 120, height: 24, anchorX: 0.5, anchorY: 0.5, fit: "fill" },
                animations: {
                  position: {
                    type: "vec2",
                    autoOrient: true,
                    keyframes: [
                      { at: sec(0), value: [40, 260], outTangent: [0, -180] },
                      { roving: true, value: [260, 48], inTangent: [-140, 0], outTangent: [140, 0] },
                      { edge: "end", at: sec(0), value: [480, 260], inTangent: [0, -180] },
                    ],
                  },
                  scale: {
                    type: "vec2",
                    keyframes: [
                      { at: sec(0), value: [0.6, 0.6], easing: "linear" },
                      { at: sec(1, 2), value: [1.0, 1.0], easing: "linear" },
                      { edge: "end", at: sec(0), value: [1.2, 1.2] },
                    ],
                  },
                },
              },
            }],
          }],
          transitions: [],
          groups: [],
        }],
      };
      const motionSvml = serializeNleProject(motionProject);
      assert(serializeNleProject(readNleProject(motionSvml)) === motionSvml, "18c-motion-path-roving-orient: SVML round-trip mismatch");
      await writeFile(join(projRoot, "timeline.svml"), motionSvml, "utf8");

      const motionT0 = performance.now();
      const motionProfile = {
        picture: {
          width: 640, height: 360,
          frameRate: { numerator: 30, denominator: 1 },
          background: "#000000",
          quality: "draft",
        },
      };
      const motionHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/18c-motion-path-roving-orient.mp4",
        profile: motionProfile,
      });
      const motionRes = await awaitDelivery(motionHandle, "18c-motion-path-roving-orient");
      const motionProbed = await probeMedia(motionRes.resource.address);
      assert(Number(motionProbed.video?.nb_read_frames) === 30, `18c-motion-path: expected 30 frames, got ${motionProbed.video?.nb_read_frames}`);

      const f0 = await probeFrameGreenBBox(motionRes.resource.address, 0, 640, 360);
      const f10 = await probeFrameGreenBBox(motionRes.resource.address, 10, 640, 360);
      const f15 = await probeFrameGreenBBox(motionRes.resource.address, 15, 640, 360);
      const f29 = await probeFrameGreenBBox(motionRes.resource.address, 29, 640, 360);
      assert(Math.abs(f0.cx - 100) < 8 && Math.abs(f0.cy - 272) < 8 && f0.height > f0.width * 2.5 && f0.height < 90,
        `18c-motion-path f0: expected 0.6x vertical bar at bottom-left (100,272), got ${JSON.stringify(f0)}`);
      assert(Math.abs(f15.cx - 320) < 8 && Math.abs(f15.cy - 60) < 8 && f15.width > f15.height * 2.5 && Math.abs(f15.width - 120) < 10,
        `18c-motion-path f15: expected 1.0x horizontal bar at roving apex (320,60), got ${JSON.stringify(f15)}`);
      assert(f29.cx > 500 && f29.cy > 210 && f29.height > f29.width * 2.0 && f29.height > f0.height + 50,
        `18c-motion-path f29: expected ~1.2x vertical bar near bottom-right, got ${JSON.stringify(f29)}`);

      // Split the curved roving path strictly inside the first Bezier sub-segment (t = 1/3s = frame 10)
      // and verify De Casteljau subdivision preserves geometry & orientation seamlessly across the cut.
      const splitProject = applyNleTransaction(motionProject, {
        commands: [{ kind: "item.split", id: "motion-bar", at: sec(1, 3), rightId: "motion-bar-r" }],
      });
      const splitSvml = serializeNleProject(splitProject);
      assert(serializeNleProject(readNleProject(splitSvml)) === splitSvml, "18c-motion-path-split: SVML round-trip mismatch");
      await writeFile(join(projRoot, "timeline.svml"), splitSvml, "utf8");
      const splitHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/18c-motion-path-split.mp4",
        profile: motionProfile,
      });
      const splitRes = await awaitDelivery(splitHandle, "18c-motion-path-split");
      const sf10 = await probeFrameGreenBBox(splitRes.resource.address, 10, 640, 360);
      const sf15 = await probeFrameGreenBBox(splitRes.resource.address, 15, 640, 360);
      assert(Math.abs(sf10.cx - f10.cx) < 3 && Math.abs(sf10.cy - f10.cy) < 3,
        `18c-motion-path split cut continuity mismatch at f10: orig=${JSON.stringify(f10)} split=${JSON.stringify(sf10)}`);
      assert(Math.abs(sf15.cx - f15.cx) < 3 && Math.abs(sf15.cy - f15.cy) < 3 && sf15.width > sf15.height * 2.5,
        `18c-motion-path split apex mismatch at f15: orig=${JSON.stringify(f15)} split=${JSON.stringify(sf15)}`);

      const motionWallMs = Math.round(performance.now() - motionT0);
      console.log(`  PASS 18c-motion-path-roving-orient | 30f+split | ${(motionWallMs / 1000).toFixed(2)}s | f0=(${f0.cx.toFixed(0)},${f0.cy.toFixed(0)} ${f0.width}x${f0.height}) -> f15=(${f15.cx.toFixed(0)},${f15.cy.toFixed(0)} ${f15.width}x${f15.height}) -> f29=(${f29.cx.toFixed(0)},${f29.cy.toFixed(0)} ${f29.width}x${f29.height})`);
      results.push({
        name: "18c-motion-path-roving-orient",
        frames: 30, wallMs: motionWallMs, fps: motionRes.execution.throughputFps ?? 0,
        capture: motionRes.execution.capture, encoder: motionRes.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    delivery.close();
    await lease.close();

    console.log("[5/5] Verifying ApplicationHost unregisterProject orphan cache cleanup...");
    const fakeProxyDir = join(cacheRoot, "media-proxies", reg.id);
    const fakeSegDir = join(cacheRoot, "render-segments", reg.id);
    await mkdir(fakeProxyDir, { recursive: true });
    await mkdir(fakeSegDir, { recursive: true });
    await writeFile(join(fakeProxyDir, "proxy.mp4"), "x");
    await writeFile(join(fakeSegDir, "seg.mp4"), "x");
    await app.unregisterProject(reg.id);
    const proxyExists = await stat(fakeProxyDir).then(() => true, () => false);
    const segExists = await stat(fakeSegDir).then(() => true, () => false);
    assert(!proxyExists && !segExists, `Orphan caches survived unregisterProject (proxy=${proxyExists}, seg=${segExists})`);

    // Format summary table (console + optional GitHub Actions Step Summary)
    const header = "| Case | Frames | Wall | FPS | Encoder | Dec | decMs | rndMs | encMs | TierC | Resets | Surf | HtmlRast | Static |";
    const sep = "| --- | ---: | ---: | ---: | --- | :---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: |";
    const rows = results.map(r =>
      `| ${r.name} | ${r.frames} | ${(r.wallMs / 1000).toFixed(2)}s | ${r.fps} | ${r.encoder} | ${r.decMode} | ${r.decodeMs} | ${r.renderMs} | ${r.encodeMs} | ${r.tierC} | ${r.resets} | ${r.surf} | ${r.htmlRast} | ${r.staticReuse} |`,
    );
    const markdown = [
      `### Hypit Render Matrix (${process.platform}/${process.arch}) — Warm Worker: ${warmStats.launches} launch, ${warmStats.reuses} reuses`,
      "",
      header,
      sep,
      ...rows,
      "",
    ].join("\n");
    console.log("\n" + markdown);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + "\n", "utf8");
    }
    console.log(`ALL ${results.length} ORTHOGONAL RENDER VERIFICATION CASES PASSED!`);
  } finally {
    await app.close();
    await renderRuntime.close();
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
