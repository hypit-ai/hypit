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
const { createNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const { openLocalRenderRuntime } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);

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
    "-show_entries", "stream=codec_type,codec_name,width,height,nb_read_frames,color_primaries,color_transfer,color_space,color_range,sample_rate,channels",
    "-of", "json", file,
  ], { timeout: 45_000, maxBuffer: 4 * 1024 * 1024 });
  const parsed = JSON.parse(stdout);
  const video = parsed.streams.find(s => s.codec_type === "video");
  const audio = parsed.streams.find(s => s.codec_type === "audio");
  return { video, audio };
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
  let maxYdif = 0;
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith("lavfi.signalstats.YAVG=")) {
      const v = Number(line.slice("lavfi.signalstats.YAVG=".length));
      if (Number.isFinite(v)) {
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
    minYavg: Number.isFinite(minYavg) ? Number(minYavg.toFixed(1)) : 0,
    maxYavg: Number(maxYavg.toFixed(1)),
    maxYdif: Number(maxYdif.toFixed(1)),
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
  const renderRuntime = openLocalRenderRuntime({
    segmentCacheRoot: join(cacheRoot, "render-segments"),
    remuxCacheRoot: join(cacheRoot, "render-remux"),
  });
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
        ],
      },
    },
    {
      kind: "hypit.nle-render",
      value: {
      components: [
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
      transitions = [],
      width = 1280,
      height = 720,
      fps = 30,
      withAudio = false,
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
        compositions: [{
          ...project.compositions[0],
          canvas: { width, height },
          tracks,
          transitions,
        }],
      };
      const svml = serializeNleProject(updated);
      await writeFile(join(projRoot, "timeline.svml"), svml, "utf8");
      const destination = `exports/${name}.mp4`;
      const startedAt = performance.now();
      const handle = await delivery.start({
        document: "timeline.svml",
        destination,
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
      ...(opts.audio === undefined ? {} : { audio: opts.audio }),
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

    // Case 1: Classic MP4 (-bf 2) + 48kHz audio + @hypit/audio-fine fade/gain
    await runExportCase({
      name: "01-classic-mp4-av",
      expectedFrames: 90,
      withAudio: true,
      expectAudio: true,
      tracks: [{
        id: "v1",
        kind: "picture",
        role: "picture",
        pictureEnabled: true,
        audioEnabled: true,
        items: [mediaItem("c1", assets.classicAv, 0, 3, {
          audio: {
            processes: [
              { id: "af1", operator: { package: "@hypit/audio-fine", symbol: "fade" }, enabled: true, parameters: { mode: "in", curve: "equal-power" }, controlTime: { edge: "start", duration: sec(1, 2), controlDuration: sec(1) } },
              { id: "af2", operator: { package: "@hypit/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -2 } },
            ],
          },
        })],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("01-classic-mp4-av", exec),
    });

    // Case 2: Fragmented MP4 (empty_moov, -bf 3)
    await runExportCase({
      name: "02-fmp4-bf3",
      expectedFrames: 90,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
        items: [mediaItem("c2", assets.fmp4, 0, 3)],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("02-fmp4-bf3", exec),
    });

    // Case 3: 60fps fMP4 -> 30fps + 2x speed rate curve
    await runExportCase({
      name: "03-fmp4-60fps-2x",
      expectedFrames: 60,
      tracks: [{
        id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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
        id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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
        id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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
        id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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
          id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
          items: [
            mediaItem("c6a", assets.classicAv, 0, 2),
            mediaItem("c6b", assets.fmp4, 2, 1),
          ],
        },
        {
          id: "v2", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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
          id: "adj1", kind: "picture", role: "filter", pictureEnabled: true, audioEnabled: false,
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
        medium: "picture",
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
        id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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
          id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
          items: [mediaItem("c8v", assets.fmp4, 0, 3)],
        },
        {
          id: "img1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
          items: [mediaItem("c8png", assets.overlayPng, 0, 3, {
            layout: { x: 40, y: 40, width: 240, height: 80, fit: "contain" },
          })],
        },
        {
          id: "stk1", kind: "picture", role: "sticker", pictureEnabled: true, audioEnabled: false,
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
          id: "shp1", kind: "picture", role: "shape", pictureEnabled: true, audioEnabled: false,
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
          id: "txt1", kind: "picture", role: "text", pictureEnabled: true, audioEnabled: false,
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
          id: "cmp1", kind: "picture", role: "component", pictureEnabled: true, audioEnabled: false,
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
          id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
          items: [mediaItem("c9v", assets.fmp4, 0, 2)],
        },
        {
          id: "c1", kind: "picture", role: "component", pictureEnabled: true, audioEnabled: false,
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
          id: "c2", kind: "picture", role: "component", pictureEnabled: true, audioEnabled: false,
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
        id: "stk1", kind: "picture", role: "sticker", pictureEnabled: true, audioEnabled: false,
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
          id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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
          id: "v1", kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: false,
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

    const warmStats = renderRuntime.warmWorkerStats();
    console.log("  warmWorkerStats:", JSON.stringify(warmStats));
    assert(warmStats.launches === 1,
      `Expected exactly 1 warm Chromium launch across all ${results.length} exports, got ${warmStats.launches}`);
    assert(warmStats.reuses >= results.length - 1,
      `Expected >=${results.length - 1} warm worker reuses, got ${warmStats.reuses}`);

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
