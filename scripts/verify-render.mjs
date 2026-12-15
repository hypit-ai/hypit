#!/usr/bin/env node
/**
 * End-to-end black-box audiovisual render verification matrix.
 *
 * Synthesizes minimal temporary media on demand with FFmpeg, executes real Hypit production
 * delivery paths (`ApplicationHost` -> `ProjectHost` -> `NleDeliveryService` -> `LocalRenderRuntime`),
 * and asserts:
 *   1. Observable output media facts (exact frame count, dimensions, BT.709 color metadata, audio presence,
 *      non-black moving pixels).
 *   2. Deterministic runtime workload invariants (decoderMode, decoderResets, bounded peakSurfaces,
 *      leafRasterizations, staticReuseFrames, warmWorker launches/reuses, remux/transcode cache hit, project unregister cleanup).
 *
 * Flags:
 *   --require-hw        Fail if hardware GPU/encoder/decoder acceleration is not active (for real GPU machines/runners).
 *   --case <filter>     Run only matching case(s) (repeatable or comma-separated; matches case number prefix, id, or substring).
 *   --list              Print all selectable case IDs and exit without running FFmpeg or Chromium.
 */
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const argv = process.argv.slice(2);
const requireHw = argv.includes("--require-hw");
const listCasesOnly = argv.includes("--list");

const CASE_CATALOG = [
  { id: "01-classic-mp4-av", media: ["classicAv"] },
  { id: "02-fmp4-bf3", media: ["fmp4"] },
  { id: "03-fmp4-60fps-2x", media: ["fmp460"] },
  { id: "04a-mkv-ts-remux", media: ["mkv", "ts"] },
  { id: "04b-mkv-remux-hit", media: ["mkv"], requires: ["04a-mkv-ts-remux"] },
  { id: "05-rotated-vfr-pc", media: ["rotatedVfr"] },
  { id: "06-dual-gpu-ops", media: ["classicAv", "fmp4", "fmp460"] },
  { id: "07-transcode-60fps-resize", media: ["mpeg4Mov"] },
  { id: "08-official-components", media: ["fmp4", "overlayPng"] },
  { id: "09-custom-canvas-leaves", media: ["fmp4"] },
  { id: "10-static-reuse-preempt" },
  { id: "11-hevc-hvc1", media: ["hevc"] },
  { id: "12-vp9-webm", media: ["vp9Webm"] },
  { id: "13-av-sep-bus-nested", media: ["classicAv"] },
  { id: "17-multilingual-captions-and-text", media: ["classicAv"], aliases: ["14a"] },
  { id: "14-audio-dsp-io-range", media: ["classicAv"] },
  { id: "15-audio-only-and-stems", media: ["classicAv"] },
  { id: "16-alpha-overlay", media: ["classicAv"], aliases: ["16a-alpha-prores4444", "16b-alpha-vp9-webm"] },
  { id: "18-unified-animate", media: ["classicAv", "overlayPng"], aliases: ["18a-unified-animate-av", "18b-audio-bus-send-anim", "18c-motion-path-roving-orient"] },
  { id: "19-preview-remux-reuse", media: ["mkv", "mpeg4Mov", "vp9Webm"], requires: ["04a-mkv-ts-remux", "07-transcode-60fps-resize"] },
  { id: "20-reference-oracle-color-geometry", media: ["oracle"] },
  { id: "21-picture-node-contract", aliases: ["21a-utime-shader-and-dag-mask", "21b-sequential-alpha-single-worker"] },
  { id: "22-lut-inline-detail-and-clarity", media: ["oracle"] },
  { id: "23-render-cache-checkpoints-sequential-and-subtree", media: ["overlayPng"] },
  { id: "24-parallel-webcodecs-and-smart-render", media: ["classicAv"] },
  { id: "25-enabled-programme-bounds", media: ["classicAv"] },
  { id: "26-blend-modes-hsl-clipping-stencil" },
  { id: "27-path-mask-media-matte-and-vector-modifiers" },
  { id: "28-adjust-process-effect-masks" },
  { id: "29-audio-crossfade-and-av-domains", media: ["classicAv", "fmp4"] },
  { id: "30-canvas-leaf-zoom-and-cache" },
  { id: "31-uneven-workstealing-av" },
  { id: "32-raw-rgba-readback-transitions-and-1f", media: ["classicAv"] },
  { id: "33-cross-sink-parity-wc-vs-libx264", media: ["classicAv"] },
  { id: "34-mixed-plan-resize-and-cancel-recovery", media: ["classicAv"] },
  { id: "35-media-2a-hdr-log-premul-multiaudio" },
  { id: "36-audio-2d-operators-and-multiformat-delivery" },
  { id: "37-media-avg-fps-and-120fps-slowmo" },
  { id: "38-kernel-primitives-wgsl-and-segment-plan" },
  { id: "39-present-25d-pose-and-backface" },
  { id: "40-component-scene-group-and-layer-inputs" },
  { id: "41-webgpu-rgba16f-precision" },
  { id: "42-canvas-leaf-zero-readback-and-3d-context-governance" },
  { id: "43-fss-budget-and-pipelining", media: ["classicAv"] },
  { id: "44-warm-state-transition-gauntlet", media: ["classicAv"] },
  { id: "45-fractional-fps-fss-and-cancel", media: ["classicAv"] },
  { id: "46-persistent-preview-cache-and-invalidation" },
  { id: "47-physical-shutter-motion-blur", media: ["classicAv"] },
  { id: "48-component-client-bundle-scene" },
  { id: "49-picture-signals-and-picture-inputs" },
  { id: "50-s3-adjust-rig-stack-space" },
  { id: "51-s4-val-framing-time-linear" },
  { id: "52-c2-dag-cse-dod-roi-and-precision" },
  { id: "53-c3-c4-subtree-ring-smart-render-and-3d-fusion", media: ["classicAv"] },
  { id: "54-c5-idle-subtree-declarative-eval-and-batch-pass" },
  { id: "55-stage4-ports-same-origin-and-headless-isolation", media: ["classicAv"] },
  { id: "56-remote-browser-backend-and-studio-worker-pool", media: ["classicAv"] },
  { id: "57-w5-opfs-cache-alpha-subtree-and-client-download", media: ["classicAv"] },
];

if (listCasesOnly) {
  for (const entry of CASE_CATALOG) {
    console.log(entry.id);
  }
  process.exit(0);
}

const caseFilters = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--case" || arg === "--only" || arg === "--filter") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value after ${arg}. Example: --case 49 or --case 27,28,49`);
    }
    caseFilters.push(...next.split(",").map(s => s.trim()).filter(Boolean));
    i += 1;
  } else if (arg.startsWith("--case=") || arg.startsWith("--only=") || arg.startsWith("--filter=")) {
    const val = arg.slice(arg.indexOf("=") + 1);
    caseFilters.push(...val.split(",").map(s => s.trim()).filter(Boolean));
  } else if (arg !== "--require-hw") {
    throw new Error(`Unknown flag "${arg}". Supported flags: --require-hw, --case <filter>, --list`);
  }
}

const isFiltered = caseFilters.length > 0;
const catalogById = new Map(CASE_CATALOG.map(entry => [entry.id, entry]));
const selectedCases = new Set();
const autoRequiredCases = new Set();

function matchesCaseToken(entry, rawToken) {
  const token = rawToken.toLowerCase();
  const names = [entry.id, ...(entry.aliases ?? [])].map(s => s.toLowerCase());
  const numTag = /^0*(\d+)([a-z]?)$/u.exec(token);
  if (numTag !== null) {
    const [, digits, suffix] = numTag;
    return names.some((name) => {
      const m = /^0*(\d+)([a-z]?)(?=-|$)/u.exec(name);
      return m !== null && m[1] === digits && (suffix === "" || m[2] === suffix);
    });
  }
  return names.some(name => name.includes(token));
}

if (!isFiltered) {
  for (const entry of CASE_CATALOG) selectedCases.add(entry.id);
} else {
  const unmatched = [];
  for (const token of caseFilters) {
    let matchedAny = false;
    for (const entry of CASE_CATALOG) {
      if (matchesCaseToken(entry, token)) {
        selectedCases.add(entry.id);
        matchedAny = true;
      }
    }
    if (!matchedAny) unmatched.push(token);
  }
  if (unmatched.length > 0) {
    throw new Error(`No render verification case matched: ${unmatched.join(", ")}. Run with --list to see all case IDs.`);
  }
  // Resolve transitive prerequisites (e.g. 04b/19 -> 04a)
  let added = true;
  while (added) {
    added = false;
    for (const id of [...selectedCases]) {
      const entry = catalogById.get(id);
      for (const req of entry?.requires ?? []) {
        if (!selectedCases.has(req)) {
          selectedCases.add(req);
          autoRequiredCases.add(req);
          added = true;
        }
      }
    }
  }
  console.log(
    `[filter] Selected ${selectedCases.size} case group(s): ${[...selectedCases].join(", ")}${autoRequiredCases.size > 0 ? ` (prerequisites: ${[...autoRequiredCases].join(", ")})` : ""}`,
  );
}

const selectedMedia = new Set();
for (const id of selectedCases) {
  for (const key of catalogById.get(id)?.media ?? []) {
    selectedMedia.add(key);
  }
}
const shouldRun = (id) => selectedCases.has(id);
const needsMedia = (key) => selectedMedia.has(key);

function assertWarmWorkerReused(before, after, minReuses, label) {
  const coldStart = before.launches === 0 ? 1 : 0;
  assert(after.launches === before.launches + coldStart,
    `${label}: warm Chromium relaunched unexpectedly (before=${JSON.stringify(before)} after=${JSON.stringify(after)})`);
  const requiredReuses = Math.max(0, minReuses - coldStart);
  if (requiredReuses > 0) {
    assert(after.reuses >= before.reuses + requiredReuses,
      `${label}: expected >=${requiredReuses} warm worker reuse(s) (before=${JSON.stringify(before)} after=${JSON.stringify(after)})`);
  }
}

const { openNodeHypitApplication, openNodeHypitApplicationServer } = await import(pathToFileURL(join(repoRoot, "dist/application-node.js")).href);
const {
  computeContactSheetGeometry,
  DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  extractMp4H264Track,
  Mp4Muxer,
  parseAdtsStream,
  selectCacheableSubtreeCandidates,
} = await import(pathToFileURL(join(repoRoot, "packages/picture-program/dist/index.js")).href);
const { openNleDeliveryService, prepareNleCompilation, projectRenderCacheScope } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { openNleStudioProductSession } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/host.js")).href);
const { nleStudioNodeProductAdapter } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/node-adapter.js")).href);
const { applyNleTransaction, createNleProject, readNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const {
  chromiumGpuLaunchArgs,
  localRenderClientProfile,
  LocalWarmRenderWorker,
  NO_RENDER_CLIENT_CONNECTED_CODE,
  openLocalRenderRuntime,
  parallelExportBudget,
  planWorkStealingGopLanes,
  REMOTE_RAW_RGBA_DISALLOWED_CODE,
  renderPictureVisualLocally,
  resolveDefaultChromiumPath,
  splitWorkStealingGopChunks,
} = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);
const { localChromiumPictureBackend } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/chromium/index.js")).href);
const { NleStudioProgramme, previewCanvas } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/programme.js")).href);
const { captionStylePresets } = await import(pathToFileURL(join(repoRoot, "packages/text-fine/dist/caption/presets.js")).href);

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
    hasHevcVideotoolbox: /\bhevc_videotoolbox\b/u.test(stdout),
    hasLibvpxVp9: /\blibvpx-vp9\b/u.test(stdout),
    hasLibwebpAnim: /\blibwebp_anim\b/u.test(stdout),
  };
}

async function probeMedia(file) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-count_frames",
    "-show_entries", "stream=codec_type,codec_name,profile,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,color_primaries,color_transfer,color_space,color_range,sample_rate,channels,duration:stream_tags=alpha_mode",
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
    "-fps_mode", "passthrough",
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
  console.log(selectedMedia.size > 0
    ? `[1/5] Probing host FFmpeg encoders & synthesizing ${selectedMedia.size} shared media asset(s)...`
    : "[1/5] Probing host FFmpeg encoders (skipping shared media synthesis for selected case(s))...");
  const encoders = await detectFfmpegEncoders();

  const classicAvPath = join(mediaDir, "classic-av.mp4");
  const fmp4Path = join(mediaDir, "fmp4-bf3.mp4");
  const fmp460Path = join(mediaDir, "fmp4-60fps.mp4");
  const mkvPath = join(mediaDir, "source-bf2.mkv");
  const tsPath = join(mediaDir, "source-mpegts.ts");
  const rotatedVfrRawPath = join(mediaDir, "rotated-vfr-pc-raw.mp4");
  const rotatedVfrPath = join(mediaDir, "rotated-vfr-pc.mp4");
  const mpeg4MovPath = join(mediaDir, "mpeg4-60fps.mov");
  const overlayPngPath = join(mediaDir, "badge-alpha.png");
  const hevcPath = join(mediaDir, "hevc-bf2.mp4");
  const vp9WebmPath = join(mediaDir, "vp9-source.webm");
  const oracleRot90Path = join(mediaDir, "oracle-rot90.mp4");
  const oracleSar43Path = join(mediaDir, "oracle-sar43.mp4");
  const oracleColrBt601Path = join(mediaDir, "oracle-colr-bt601.mp4");
  const oracleFullRangePcPath = join(mediaDir, "oracle-fullrange-pc.mp4");

  const synthJobs = [];
  if (needsMedia("classicAv")) {
    // 1. Classic MP4 (moov-at-end) + 48kHz stereo audio
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=3",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
      classicAvPath,
    ]));
  }
  if (needsMedia("fmp4")) {
    // 2. Fragmented MP4 (empty_moov + default_base_moof, -bf 3)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=3",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      fmp4Path,
    ]));
  }
  if (needsMedia("fmp460")) {
    // 3. 60fps Fragmented MP4 (tests 60->30fps striding + 2x speed curve)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=60:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "120",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      fmp460Path,
    ]));
  }
  if (needsMedia("mkv")) {
    // 4. MKV (H.264 B-frames -> lossless remux cache)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      mkvPath,
    ]));
  }
  if (needsMedia("ts")) {
    // 5. MPEG-TS (H.264 -> lossless remux cache)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-f", "mpegts",
      tsPath,
    ]));
  }
  if (needsMedia("rotatedVfr")) {
    // 6. Rotated (90 deg clockwise tkhd Display Matrix) + VFR + full-range pc input (3s source so VFR safely covers 2s clip)
    synthJobs.push((async () => {
      await ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=s=720x1280:r=30:d=3",
        "-vf", "setpts=PTS*(1+0.08*sin(N/5)),scale=in_range=tv:out_range=pc",
        "-fps_mode", "vfr",
        "-c:v", "libx264", "-pix_fmt", "yuvj420p", "-bf", "2", "-g", "60",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "pc",
        rotatedVfrRawPath,
      ]);
      await ffmpeg([
        "-display_rotation", "-90", "-i", rotatedVfrRawPath,
        "-c", "copy", "-movflags", "+faststart",
        rotatedVfrPath,
      ]);
    })());
  }
  if (needsMedia("mpeg4Mov")) {
    // 7. Non-WebCodecs MPEG-4 (.mov, 60fps -> cached Tier A H.264 MP4 transcode)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=60:d=2",
      "-c:v", "mpeg4", "-q:v", "4", "-pix_fmt", "yuv420p",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      mpeg4MovPath,
    ]));
  }
  if (needsMedia("overlayPng")) {
    // 8. Transparent PNG still overlay
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x22cc88@0.85:s=240x80:d=1",
      "-frames:v", "1", "-pix_fmt", "rgba",
      overlayPngPath,
    ]));
  }
  if (needsMedia("oracle")) {
    // 9. Reference Oracle synthetic streams (exact sRGB color patches + asymmetric orientation + SAR + colr BT.601 + Full-Range)
    synthJobs.push((async () => {
      const writePattern = async (file, w, h, pixelAt) => {
        const buf = Buffer.alloc(w * h * 3);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [r, g, b] = pixelAt(x, y);
            const off = (y * w + x) * 3;
            buf[off] = r; buf[off + 1] = g; buf[off + 2] = b;
          }
        }
        await writeFile(file, buf);
      };
      // 9a: 320x180 coded, 4 asymmetric quadrants + real tkhd -display_rotation -90 (90deg clockwise -> 180x320 displayed)
      const rotRaw = join(mediaDir, "oracle-rot90.rgb");
      const rotTmp = join(mediaDir, "oracle-rot90-unrotated.mp4");
      await writePattern(rotRaw, 320, 180, (x, y) => {
        if (x < 160 && y < 90) return [220, 40, 40];   // Coded TL -> Display TR (Red)
        if (x >= 160 && y < 90) return [40, 200, 40];  // Coded TR -> Display BR (Green)
        if (x < 160 && y >= 90) return [40, 80, 220];  // Coded BL -> Display TL (Blue)
        return [230, 210, 40];                         // Coded BR -> Display BL (Yellow)
      });
      await ffmpeg([
        "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "320x180", "-r", "30", "-i", rotRaw,
        "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        rotTmp,
      ]);
      await ffmpeg(["-display_rotation", "-90", "-i", rotTmp, "-c", "copy", "-movflags", "+faststart", oracleRot90Path]);

      // 9b: 180x136 coded with SAR=4:3 -> 240x136 (16:9) displayed, left=Cyan, right=Magenta
      const sarRaw = join(mediaDir, "oracle-sar43.rgb");
      await writePattern(sarRaw, 180, 136, (x) => (x < 90 ? [40, 200, 210] : [210, 50, 190]));
      await ffmpeg([
        "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "180x136", "-r", "30", "-i", sarRaw,
        "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709,setsar=4/3",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-movflags", "+faststart", oracleSar43Path,
      ]);

      // 9c: 210x160 BT.601 limited encoded with untagged raw H.264 bitstream + MP4 container colr=smpte170m
      const bt601Raw = join(mediaDir, "oracle-colr-bt601.rgb");
      const bt601H264 = join(mediaDir, "oracle-colr-bt601.h264");
      await writePattern(bt601Raw, 210, 160, (x) => (x < 70 ? [220, 40, 40] : x < 140 ? [40, 200, 40] : [40, 80, 220]));
      await ffmpeg([
        "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "210x160", "-r", "30", "-i", bt601Raw,
        "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt601",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
        "-f", "h264", bt601H264,
      ]);
      await ffmpeg([
        "-r", "30", "-i", bt601H264, "-c:v", "copy",
        "-colorspace", "smpte170m", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-movflags", "+faststart", oracleColrBt601Path,
      ]);

      // 9d: 210x160 BT.709 Full-Range (pc) with black/gray/white top row + saturated red bottom row
      const pcRaw = join(mediaDir, "oracle-fullrange-pc.rgb");
      await writePattern(pcRaw, 210, 160, (x, y) => {
        if (y >= 80) return [220, 40, 40];
        return x < 70 ? [0, 0, 0] : x < 140 ? [128, 128, 128] : [255, 255, 255];
      });
      await ffmpeg([
        "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "210x160", "-r", "30", "-i", pcRaw,
        "-t", "1", "-vf", "scale=in_range=pc:out_range=pc:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuvj420p", "-g", "30", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "pc",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=on",
        "-movflags", "+faststart", oracleFullRangePcPath,
      ]);
    })());
  }
  if (needsMedia("hevc") && encoders.hasLibx265) {
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p",
      "-x265-params", "log-level=error:bframes=2:keyint=60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      hevcPath,
    ]));
  }
  if (needsMedia("vp9Webm") && encoders.hasLibvpxVp9) {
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
  // to test project component loading, PictureCanvasVisual, and texSubImage2D reuse.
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
  timeline: "card",
  props: {
    color: p.color({ label: "Color", default: "#00ff44", animatable: true }),
    scale: p.number({ label: "Scale", default: 1, min: 0.25, max: 2.5, animatable: true }),
  },
  render: ({ props }) => ({
    region: { x: 0, y: 0, width: 220, height: 110 },
    visual: {
      kind: "canvas",
      temporal: { mode: "pure" },
      data: { color: props.color, scale: props.scale },
      setup: \`const ctx = canvas.getContext('2d');
        return (_time, density, renderCtx) => {
          const color = renderCtx.param('color', data.color);
          const s = renderCtx.param('scale', data.scale);
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.scale(density, density);
          ctx.translate(110, 55);
          ctx.scale(s, s);
          ctx.translate(-110, -55);
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.roundRect(0, 0, 220, 110, 18);
          ctx.fill();
        };\`,
    },
  }),
}).toHypitPackage(${JSON.stringify(customPkgName)});

const solidColorCanvas = (color) => ({
  kind: "canvas",
  temporal: { mode: "static" },
  data: { color },
  setup: "const ctx = canvas.getContext('2d'); return () => { ctx.fillStyle = data.color; ctx.fillRect(0, 0, canvas.width, canvas.height); };",
});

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
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "pure-canvas" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "sequential-canvas" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "utime-ramp" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "sequential-counter" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "sequential-checkpoint" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-dashboard-card" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-sparse-noop-card" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-vector-badge" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-nested-canvas-leaf" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-static-slide" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "scene-group-dag" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "hdr-ramp" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "hdr-shader-chain" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "canvas-bridge-scene" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "webgl2-governed-leaf" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "webgl2-checkpoint-leaf" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "shutter-scene" }, timeline: "card", sourceTime: () => ({ kind: "timed" }) },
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
        {
          symbol: "utime-ramp",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 640, height: 360 },
              visual: {
                kind: "shader",
                shader: {
                  passes: [{
                    id: "main",
                    inputs: {},
                    fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let r = clamp(b.u_time, 0.0, 1.0); return vec4<f32>(r, 0.15, 0.25, 1.0); }",
                  }],
                },
              },
            };
          },
        },
        {
          symbol: "sequential-counter",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 600, height: 120 },
              visual: {
                kind: "canvas",
                temporal: { mode: "sequential", preroll: { ticks: "2", timeBase: { numerator: 1, denominator: 30 } } },
                setup: \`const ctx = canvas.getContext('2d');
                  let step = 0;
                  return {
                    seek() { step = 0; },
                    render() {
                      step += 1;
                      ctx.clearRect(0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = '#00ee66';
                      const w = Math.min(canvas.width, Math.round(step * (canvas.width / 60)));
                      ctx.fillRect(0, 10, w, canvas.height - 20);
                    },
                  };\`,
              },
            };
          },
        },
        {
          symbol: "sequential-checkpoint",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 600, height: 120 },
              visual: {
                kind: "canvas",
                temporal: { mode: "sequential", preroll: { ticks: "2", timeBase: { numerator: 1, denominator: 30 } }, checkpointable: true },
                setup: \`const ctx = canvas.getContext('2d');
                  let step = 0;
                  return {
                    seek() { step = 0; },
                    captureState() { return { step }; },
                    restoreState(snap) { step = snap.step; },
                    render() {
                      step += 1;
                      ctx.clearRect(0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = '#00ee66';
                      const w = Math.min(canvas.width, step * 4);
                      ctx.fillRect(0, 10, w, canvas.height - 20);
                    },
                  };\`,
              },
            };
          },
        },
        {
          symbol: "mg-dashboard-card",
          prepare(params) {
            const ch = Number(params?.parameters?.channelIndex ?? params?.channelIndex ?? 0);
            return {
              region: { x: 0, y: 0, width: 580, height: 300 },
              visual: {
                kind: "canvas",
                temporal: { mode: "pure" },
                data: { ch },
                setup: \`const ctx = canvas.getContext('2d');
                  return (time, density) => {
                    const t = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                    ctx.scale(density, density);
                    const bg = ctx.createLinearGradient(0, 0, 580, 300);
                    bg.addColorStop(0, '#0f172a');
                    bg.addColorStop(1, '#1e293b');
                    ctx.fillStyle = bg;
                    ctx.beginPath(); ctx.roundRect(1, 1, 578, 298, 16); ctx.fill();
                    ctx.strokeStyle = '#334155'; ctx.lineWidth = 2; ctx.stroke();
                    ctx.fillStyle = '#0284c7';
                    ctx.beginPath(); ctx.roundRect(20, 20, 96, 36, 8); ctx.fill();
                    ctx.fillStyle = '#f8fafc';
                    ctx.font = '700 22px sans-serif';
                    ctx.textBaseline = 'middle';
                    ctx.fillText('CH ' + (data.ch + 1), 32, 38);
                    ctx.textAlign = 'right';
                    ctx.fillText((t * 120 + data.ch * 17.5).toFixed(2) + ' Hz', 560, 38);
                    ctx.textAlign = 'left';
                    ctx.fillStyle = '#334155';
                    ctx.beginPath(); ctx.roundRect(20, 74, 540, 18, 9); ctx.fill();
                    const barW = Math.max(12, Math.round((Math.sin(t * 3 + data.ch) * 0.4 + 0.5) * 540));
                    const bgBar = ctx.createLinearGradient(20, 0, 560, 0);
                    bgBar.addColorStop(0, '#38bdf8'); bgBar.addColorStop(1, '#818cf8');
                    ctx.fillStyle = bgBar;
                    ctx.beginPath(); ctx.roundRect(20, 74, barW, 18, 9); ctx.fill();
                    ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 4;
                    ctx.beginPath();
                    for (let i = 0; i <= 26; i++) {
                      const px = 30 + i * 20;
                      const py = 190 + Math.sin(i * 0.45 + t * 6 + data.ch) * 52;
                      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                    }
                    ctx.stroke();
                  };\`,
              },
            };
          },
        },
        {
          symbol: "mg-sparse-noop-card",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 640, height: 220 },
              visual: {
                kind: "canvas",
                temporal: { mode: "pure" },
                setup: \`const ctx = canvas.getContext('2d');
                  const palettes = [
                    { bg: '#1e293b', border: '#38bdf8' },
                    { bg: '#14532d', border: '#4ade80' },
                    { bg: '#7c2d12', border: '#fb923c' },
                    { bg: '#3b0764', border: '#c084fc' },
                  ];
                  let lastKey = '';
                  return (time, density) => {
                    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    const phase = Math.min(3, Math.floor(sec * 2 + 1e-6));
                    const key = phase + '|' + density.toFixed(3);
                    if (key === lastKey) return false;
                    lastKey = key;
                    const pal = palettes[phase];
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                    ctx.scale(density, density);
                    ctx.fillStyle = pal.bg;
                    ctx.beginPath(); ctx.roundRect(2, 2, 636, 216, 18); ctx.fill();
                    ctx.strokeStyle = pal.border; ctx.lineWidth = 3; ctx.stroke();
                    ctx.fillStyle = '#e2e8f0';
                    ctx.font = '700 20px sans-serif';
                    ctx.textBaseline = 'middle';
                    ctx.fillText('PHASE ' + phase, 28, 84);
                    ctx.fillStyle = '#f8fafc';
                    ctx.font = '800 38px sans-serif';
                    ctx.fillText('SPARSE STEP #' + (phase + 1), 28, 138);
                  };\`,
              },
            };
          },
        },
        {
          symbol: "mg-vector-badge",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 240, height: 90 },
              visual: {
                kind: "canvas",
                temporal: { mode: "static" },
                setup: \`const ctx = canvas.getContext('2d');
                  return (_time, density) => {
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                    ctx.scale(density, density);
                    ctx.fillStyle = '#0f172a';
                    ctx.beginPath(); ctx.roundRect(1, 1, 238, 88, 10); ctx.fill();
                    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.stroke();
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(16, 23, 4, 44);
                    ctx.fillRect(24, 23, 4, 44);
                    ctx.fillRect(32, 23, 4, 44);
                    ctx.font = '800 18px sans-serif';
                    ctx.textBaseline = 'middle';
                    ctx.fillText('HYPIT 3.5X', 48, 45);
                    ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2;
                    ctx.beginPath(); ctx.arc(198, 45, 20, 0, Math.PI * 2); ctx.stroke();
                    ctx.fillStyle = '#ffffff';
                    ctx.beginPath(); ctx.arc(198, 45, 9, 0, Math.PI * 2); ctx.fill();
                  };\`,
              },
            };
          },
        },
        {
          symbol: "mg-nested-canvas-leaf",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 320, height: 100 },
              visual: {
                kind: "canvas",
                temporal: { mode: "pure" },
                setup: \`const ctx = canvas.getContext('2d');
                  return (time, density) => {
                    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.scale(density, density);
                    ctx.fillStyle = '#0f172a';
                    ctx.fillRect(0, 0, 320, 100);
                    const x = Math.round(Math.min(260, sec * 130));
                    ctx.fillStyle = '#22c55e';
                    ctx.fillRect(x, 15, 48, 70);
                  };\`,
              },
            };
          },
        },
        {
          symbol: "mg-static-slide",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 960, height: 240 },
              visual: {
                kind: "canvas",
                temporal: { mode: "static" },
                data: { label: "WORK-STEALING TAIL SLIDE" },
                setup: \`const ctx = canvas.getContext('2d');
                  return (_time, density) => {
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                    ctx.scale(density, density);
                    ctx.fillStyle = '#1e293b';
                    ctx.beginPath(); ctx.roundRect(2, 2, 956, 236, 20); ctx.fill();
                    ctx.strokeStyle = '#64748b'; ctx.lineWidth = 3; ctx.stroke();
                    ctx.fillStyle = '#f8fafc';
                    ctx.font = '800 46px sans-serif';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(data.label, 480, 120);
                  };\`,
              },
            };
          },
        },
        {
          symbol: "scene-group-dag",
          prepare(input) {
            if (input.parameters?.badForwardRef === true) {
              return {
                region: { x: 0, y: 0, width: 480, height: 270 },
                visual: {
                  kind: "scene",
                  layers: [
                    {
                      id: "bad-consumer",
                      content: {
                        kind: "canvas",
                        layerInputs: { future: "later-layer" },
                        visual: { kind: "canvas", temporal: { mode: "pure" }, setup: "return () => {};" },
                      },
                    },
                    {
                      id: "later-layer",
                      content: { kind: "canvas", visual: solidColorCanvas("#ffffff") },
                    },
                  ],
                },
              };
            }
            return {
              region: { x: 0, y: 0, width: 480, height: 270 },
              visual: {
                kind: "scene",
                layers: [
                  {
                    id: "card-group",
                    rect: { x: 0, y: 0, width: 200, height: 120 },
                    offscreen: true,
                    clip: true,
                    content: {
                      kind: "group",
                      isolate: true,
                      layers: [
                        {
                          id: "card-bg",
                          content: { kind: "canvas", visual: solidColorCanvas("#1040f0") },
                        },
                        {
                          id: "card-red",
                          rect: { x: 100, y: 0, width: 100, height: 120 },
                          content: { kind: "canvas", visual: solidColorCanvas("#f02020") },
                        },
                        {
                          id: "card-yellow-clip",
                          rect: { x: 180, y: 0, width: 60, height: 120 },
                          content: { kind: "canvas", visual: solidColorCanvas("#f0e010") },
                        },
                      ],
                    },
                  },
                  {
                    id: "shared-badge",
                    rect: { x: 20, y: 150, width: 100, height: 100 },
                    content: { kind: "canvas", visual: solidColorCanvas("#10e030") },
                  },
                  {
                    id: "consumer-canvas-a",
                    rect: { x: 220, y: 20, width: 220, height: 120 },
                    content: {
                      kind: "canvas",
                      layerInputs: { card: "card-group", badge: "shared-badge" },
                      visual: {
                        kind: "canvas",
                        temporal: { mode: "pure" },
                        setup: \`const ctx = canvas.getContext('2d');
                          return (_time, _density, renderCtx) => {
                            ctx.clearRect(0, 0, canvas.width, canvas.height);
                            const card = renderCtx.input('card');
                            const badge = renderCtx.input('badge');
                            if (card) ctx.drawImage(card, 0, 0, Math.round(canvas.width * 140 / 220), canvas.height);
                            if (badge) ctx.drawImage(
                              badge,
                              Math.round(canvas.width * 150 / 220),
                              Math.round(canvas.height * 10 / 120),
                              Math.round(canvas.width * 60 / 220),
                              Math.round(canvas.height * 100 / 120),
                            );
                          };\`,
                      },
                    },
                  },
                  {
                    id: "consumer-canvas-b",
                    rect: { x: 220, y: 160, width: 200, height: 90 },
                    content: {
                      kind: "canvas",
                      layerInputs: { card: "card-group" },
                      visual: {
                        kind: "canvas",
                        temporal: { mode: "pure" },
                        setup: \`const ctx = canvas.getContext('2d');
                          return (_time, _density, renderCtx) => {
                            ctx.clearRect(0, 0, canvas.width, canvas.height);
                            const card = renderCtx.input('card');
                            if (card) {
                              ctx.save();
                              ctx.translate(canvas.width, 0);
                              ctx.scale(-1, 1);
                              ctx.drawImage(card, 0, 0, canvas.width, canvas.height);
                              ctx.restore();
                            }
                          };\`,
                      },
                    },
                  },
                ],
              },
            };
          },
        },
        {
          symbol: "hdr-ramp",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 210, height: 360 },
              visual: {
                kind: "shader",
                shader: {
                  passes: [{
                    id: "main",
                    inputs: {},
                    fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let v = 0.125 + 0.75 * clamp(in.uv.x, 0.0, 1.0); return vec4<f32>(v, v, v, 1.0); }",
                  }],
                },
              },
            };
          },
        },
        {
          symbol: "hdr-shader-chain",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 210, height: 360 },
              visual: {
                kind: "scene",
                layers: [
                  {
                    id: "hdr-src",
                    offscreen: true,
                    content: {
                      kind: "shader",
                      visual: {
                        kind: "shader",
                        shader: {
                          precision: "rgba16f",
                          passes: [{
                            id: "emit",
                            inputs: {},
                            fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(2.0, 1.5, 0.5, 1.0); }",
                          }],
                        },
                      },
                    },
                  },
                  {
                    id: "hdr-tonemap",
                    content: {
                      kind: "shader",
                      layerInputs: { src: "hdr-src" },
                      visual: {
                        kind: "shader",
                        shader: {
                          passes: [{
                            id: "scale",
                            inputs: { src: "src" },
                            fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let c = textureSampleLevel(src, samp, in.uv, 0.0); return vec4<f32>(c.rgb * 0.5, 1.0); }",
                          }],
                        },
                      },
                    },
                  },
                ],
              },
            };
          },
        },
        {
          symbol: "shutter-scene",
          prepare(inputs) {
            const enableBlur = inputs?.parameters?.blur !== false;
            return {
              region: { x: 0, y: 0, width: 640, height: 160 },
              visual: {
                kind: "scene",
                layers: [
                  {
                    id: "static-bg",
                    rect: { x: 0, y: 0, width: 640, height: 160 },
                    content: { kind: "canvas", visual: solidColorCanvas("#1038b8") },
                  },
                  {
                    id: "moving-bar",
                    rect: { x: 40, y: 35, width: 56, height: 90 },
                    content: { kind: "canvas", visual: solidColorCanvas("#ffe000") },
                    controls: ["time"],
                    ...(enableBlur ? { motionBlur: {} } : {}),
                    spatial: {
                      evaluate: "return frame => { const p = context.controlPosition('time', frame); const s = p ? Number(p.ticks) * p.timeBase.numerator / p.timeBase.denominator : 0; const tx = Math.min(1, Math.max(0, s / 0.5)) * 440; return { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, 0, 0, 1] }; };",
                    },
                  },
                ],
              },
            };
          },
        },
        {
          symbol: "canvas-bridge-scene",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 480, height: 270 },
              visual: {
                kind: "scene",
                layers: [
                  {
                    id: "hdr-anim-src",
                    rect: { x: 0, y: 0, width: 200, height: 200 },
                    offscreen: true,
                    content: {
                      kind: "shader",
                      visual: {
                        kind: "shader",
                        shader: {
                          precision: "rgba16f",
                          passes: [{
                            id: "anim",
                            inputs: {},
                            fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { let r = 0.1 + b.u_time * 3.5; let g = 0.2; let bl = max(0.05, 0.9 - b.u_time * 2.5); return vec4<f32>(r, g, bl, 1.0); }",
                          }],
                        },
                      },
                    },
                  },
                  {
                    id: "consumer-2d",
                    rect: { x: 20, y: 35, width: 200, height: 200 },
                    content: {
                      kind: "canvas",
                      layerInputs: { src: "hdr-anim-src" },
                      visual: {
                        kind: "canvas",
                        temporal: { mode: "pure" },
                        setup: \`const ctx = canvas.getContext('2d');
                          return (_time, _density, renderCtx) => {
                            ctx.clearRect(0, 0, canvas.width, canvas.height);
                            const src = renderCtx.input('src');
                            if (src) ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
                          };\`,
                      },
                    },
                  },
                  {
                    id: "consumer-webgl2",
                    rect: { x: 260, y: 35, width: 200, height: 200 },
                    content: {
                      kind: "canvas",
                      layerInputs: { src: "hdr-anim-src" },
                      visual: {
                        kind: "canvas",
                        temporal: { mode: "pure" },
                        setup: \`const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true });
                          if (!gl) throw new Error('WebGL2 unavailable in consumer-webgl2');
                          const nl = String.fromCharCode(10);
                          const vs = gl.createShader(gl.VERTEX_SHADER);
                          gl.shaderSource(vs, ['#version 300 es', 'const vec2 P[3]=vec2[3](vec2(-1.0,-1.0),vec2(3.0,-1.0),vec2(-1.0,3.0));out vec2 vUv;void main(){vec2 p=P[gl_VertexID];vUv=vec2(p.x*0.5+0.5,0.5-p.y*0.5);gl_Position=vec4(p,0.0,1.0);}'].join(nl));
                          gl.compileShader(vs);
                          const fs = gl.createShader(gl.FRAGMENT_SHADER);
                          gl.shaderSource(fs, ['#version 300 es', 'precision highp float;uniform sampler2D uTex;in vec2 vUv;out vec4 o;void main(){vec4 c=texture(uTex,vUv);o=vec4(c.g,c.r,c.b,1.0);}'].join(nl));
                          gl.compileShader(fs);
                          const prog = gl.createProgram();
                          gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
                          const tex = gl.createTexture();
                          gl.bindTexture(gl.TEXTURE_2D, tex);
                          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                          const vao = gl.createVertexArray();
                          return {
                            render(_time, _density, renderCtx) {
                              if (gl.isContextLost()) throw new Error('WebGL2 context lost in consumer-webgl2');
                              const src = renderCtx.input('src');
                              gl.viewport(0, 0, canvas.width, canvas.height);
                              gl.clearColor(0, 0, 0, 1);
                              gl.clear(gl.COLOR_BUFFER_BIT);
                              if (!src) return;
                              gl.activeTexture(gl.TEXTURE0);
                              gl.bindTexture(gl.TEXTURE_2D, tex);
                              gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
                              gl.useProgram(prog);
                              gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
                              gl.bindVertexArray(vao);
                              gl.drawArrays(gl.TRIANGLES, 0, 3);
                            },
                            dispose() {
                              gl.deleteTexture(tex);
                              gl.deleteVertexArray(vao);
                              gl.deleteProgram(prog);
                              gl.deleteShader(vs);
                              gl.deleteShader(fs);
                            },
                          };\`,
                      },
                    },
                  },
                ],
              },
            };
          },
        },
        {
          symbol: "webgl2-governed-leaf",
          prepare(input) {
            const colorIndex = Number(input.parameters?.colorIndex ?? 0);
            return {
              region: { x: 0, y: 0, width: 320, height: 180 },
              visual: {
                kind: "canvas",
                temporal: { mode: "pure" },
                data: { colorIndex },
                setup: \`const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true });
                  if (!gl) throw new Error('WebGL2 unavailable in webgl2-governed-leaf');
                  const palette = [
                    [0.94, 0.12, 0.12],
                    [0.12, 0.86, 0.12],
                    [0.12, 0.35, 0.94],
                    [0.94, 0.86, 0.12],
                    [0.86, 0.12, 0.86],
                    [0.12, 0.86, 0.86],
                  ];
                  const rgb = palette[data.colorIndex % palette.length];
                  return () => {
                    if (gl.isContextLost()) throw new Error('WebGL2 context lost in webgl2-governed-leaf #' + data.colorIndex);
                    gl.viewport(0, 0, canvas.width, canvas.height);
                    gl.clearColor(rgb[0], rgb[1], rgb[2], 1.0);
                    gl.clear(gl.COLOR_BUFFER_BIT);
                  };\`,
              },
            };
          },
        },
        {
          symbol: "webgl2-checkpoint-leaf",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 320, height: 180 },
              visual: {
                kind: "canvas",
                temporal: { mode: "sequential", preroll: { ticks: "2", timeBase: { numerator: 1, denominator: 30 } }, checkpointable: true },
                setup: \`const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true });
                  if (!gl) throw new Error('WebGL2 unavailable in webgl2-checkpoint-leaf');
                  let step = 0;
                  return {
                    seek() { step = 0; },
                    captureState() { return { step }; },
                    restoreState(snap) { step = snap.step; },
                    render() {
                      if (gl.isContextLost()) throw new Error('WebGL2 context lost in webgl2-checkpoint-leaf');
                      step += 1;
                      gl.disable(gl.SCISSOR_TEST);
                      gl.viewport(0, 0, canvas.width, canvas.height);
                      gl.clearColor(0.05, 0.05, 0.12, 1.0);
                      gl.clear(gl.COLOR_BUFFER_BIT);
                      const barW = Math.min(canvas.width, Math.round(step * 24));
                      gl.enable(gl.SCISSOR_TEST);
                      gl.scissor(0, 0, barW, canvas.height);
                      gl.clearColor(0.08, 0.92, 0.32, 1.0);
                      gl.clear(gl.COLOR_BUFFER_BIT);
                      gl.disable(gl.SCISSOR_TEST);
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

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;

  // Adopt bundled library packages into `<project>/components/library/` through the real library flow.
  for (const pkg of ["@hypit/text-fine", "@hypit/picture-elements", "@hypit/color-fine", "@hypit/motion-fine", "@hypit/audio-fine"]) {
    await app.library.components.adoptToProject(pkg, host);
  }

  try {
    console.log(selectedMedia.size > 0
      ? "[3/5] Adopting selected media assets via ProjectHost.assets..."
      : "[3/5] Skipping shared media adoption (no shared media required by selected case(s))...");
    const adopt = async (sourcePath, mediaType) => (await host.assets.adopt({ sourcePath, mediaType })).reference.path;
    const assets = {
      classicAv: needsMedia("classicAv") ? await adopt(classicAvPath, "video/mp4") : undefined,
      fmp4: needsMedia("fmp4") ? await adopt(fmp4Path, "video/mp4") : undefined,
      fmp460: needsMedia("fmp460") ? await adopt(fmp460Path, "video/mp4") : undefined,
      mkv: needsMedia("mkv") ? await adopt(mkvPath, "video/x-matroska") : undefined,
      ts: needsMedia("ts") ? await adopt(tsPath, "video/mp2t") : undefined,
      rotatedVfr: needsMedia("rotatedVfr") ? await adopt(rotatedVfrPath, "video/mp4") : undefined,
      mpeg4Mov: needsMedia("mpeg4Mov") ? await adopt(mpeg4MovPath, "video/quicktime") : undefined,
      overlayPng: needsMedia("overlayPng") ? await adopt(overlayPngPath, "image/png") : undefined,
      hevc: needsMedia("hevc") && encoders.hasLibx265 ? await adopt(hevcPath, "video/mp4") : undefined,
      vp9Webm: needsMedia("vp9Webm") && encoders.hasLibvpxVp9 ? await adopt(vp9WebmPath, "video/webm") : undefined,
      oracleRot90: needsMedia("oracle") ? await adopt(oracleRot90Path, "video/mp4") : undefined,
      oracleSar43: needsMedia("oracle") ? await adopt(oracleSar43Path, "video/mp4") : undefined,
      oracleColrBt601: needsMedia("oracle") ? await adopt(oracleColrBt601Path, "video/mp4") : undefined,
      oracleFullRangePc: needsMedia("oracle") ? await adopt(oracleFullRangePcPath, "video/mp4") : undefined,
    };

    const delivery = openNleDeliveryService({ host, executor: renderRuntime.video });

    async function runExportCase({
      name,
      pictureTracks = [],
      transitions = [],
      audioTracks = [],
      audioBuses = [],
      crossfades = [],
      groups = [],
      extraCompositions = [],
      parameterRecords,
      width = 1280,
      height = 720,
      fps = 30,
      withAudio = false,
      smartRender,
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
          id: project.compositions[0].id,
          name: project.compositions[0].name,
          picture: { canvas: { width, height }, tracks: pictureTracks, transitions },
          audio: { tracks: audioTracks, buses: audioBuses, crossfades },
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
            ...(smartRender === undefined ? {} : { smartRender }),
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

      if (requireHw && exec.capture !== "stream-copy") {
        assert(exec.hardwareGpu === true, `${name}: --require-hw set but hardwareGpu=${exec.hardwareGpu}`);
        assert(exec.hardwareEncoder === true, `${name}: --require-hw set but hardwareEncoder=${exec.hardwareEncoder}`);
      }
      await check?.({ exec, probed, pixels, wallMs, outPath });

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
        resets: t?.decoderResets ?? 0,
        surf: t?.peakSurfaces ?? 0,
        leafRast: t?.leafRasterizations ?? 0,
        staticReuse: t?.staticReuseFrames ?? 0,
        minYavg: pixels.minYavg,
        maxYdif: pixels.maxYdif,
      });
      return { exec, probed, pixels, wallMs };
    }

    const fullFrame = (w = 1280, h = 720) => ({ width: w, height: h, fit: "contain" });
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
        frame: opts.frame ?? fullFrame(opts.width, opts.height),
        ...(opts.transform === undefined ? {} : { transform: opts.transform }),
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
      ...(opts.gain === undefined ? {} : { gain: opts.gain }),
      ...(opts.pan === undefined ? {} : { pan: opts.pan }),
      ...(opts.animations === undefined ? {} : { animations: opts.animations }),
      ...(opts.processes === undefined ? {} : { processes: opts.processes }),
    });

    const enforceWebCodecsDecode = (name, exec, opts = {}) => {
      assert(exec.capture === "webcodecs", `${name}: expected webcodecs capture, got ${exec.capture} (${exec.fallbackReason ?? ""})`);
      const t = exec.timings;
      assert(t !== undefined, `${name}: missing timings`);
      assert((t.decoderResets ?? 0) === 0, `${name}: unexpected decoderResets=${t.decoderResets}`);
      assert((t.peakSurfaces ?? 0) <= 20, `${name}: peakSurfaces=${t.peakSurfaces} exceeded 20`);
      // 3D GPU acceleration (hardwareGpu) and video codec ASIC (hardwareEncoder) are orthogonal;
      // only require hardware video decode when a hardware video codec engine is present or --require-hw is set.
      if ((exec.hardwareEncoder || requireHw) && !opts.allowSwDecode) {
        assert(t.decoderMode === "hw", `${name}: expected hw decode with hardware video codec engine, got ${t.decoderMode}`);
      }
    };

    console.log("[4/5] Running orthogonal black-box render verification matrix...");

    // Case 1: Classic MP4 (-bf 2) with separated Picture + Audio tracks, linked <group>, clip fade & track gain
    if (shouldRun("01-classic-mp4-av")) await runExportCase({
      name: "01-classic-mp4-av",
      expectedFrames: 90,
      withAudio: true,
      expectAudio: true,
      smartRender: false,
      pictureTracks: [
        {
          id: "v1",
          kind: "picture",
          enabled: true,
          items: [mediaItem("c1-v", assets.classicAv, 0, 3)],
        },
      ],
      audioTracks: [
        {
          kind: "audio", id: "a1",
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
    if (shouldRun("02-fmp4-bf3")) await runExportCase({
      name: "02-fmp4-bf3",
      expectedFrames: 90,
      smartRender: false,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("c2", assets.fmp4, 0, 3)],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("02-fmp4-bf3", exec),
    });

    // Case 3: 60fps fMP4 -> 30fps + 2x speed rate curve
    if (shouldRun("03-fmp4-60fps-2x")) await runExportCase({
      name: "03-fmp4-60fps-2x",
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("c3", assets.fmp460, 0, 2, { rateNum: 2, rateDen: 1 })],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("03-fmp4-60fps-2x", exec),
    });

    // Case 4a & 4b: MKV + MPEG-TS lossless remux + second export verifying remux cache reuse
    const remuxDir = join(cacheRoot, "render-remux");
    if (shouldRun("04a-mkv-ts-remux")) await runExportCase({
      name: "04a-mkv-ts-remux",
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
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
    if (shouldRun("04b-mkv-remux-hit")) {
      // Remux cache hits refresh mtime via utimes() for LRU quota tracking without rewriting the file;
      // compare sorted (name, ino, size) so an atomic temp-file + rename rewrite is still caught.
      const snapshotRemuxFiles = async () => Promise.all(
        (await readdir(remuxDir)).sort().map(async f => {
          const info = await stat(join(remuxDir, f), { bigint: true });
          return [f, String(info.ino), String(info.size)];
        }),
      );
      const remuxBefore = await snapshotRemuxFiles();
      await runExportCase({
        name: "04b-mkv-remux-hit",
        expectedFrames: 60,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c4c", assets.mkv, 0, 2)],
        }],
        check: async ({ exec }) => {
          enforceWebCodecsDecode("04b-mkv-remux-hit", exec);
          const remuxAfter = await snapshotRemuxFiles();
          assert(JSON.stringify(remuxBefore) === JSON.stringify(remuxAfter),
            "04b-mkv-remux-hit: remux cache was unexpectedly rewritten instead of reused");
        },
      });
    }

    // Case 5: Rotated (90deg) + VFR + full-range pc MP4 -> normalized bt709 tv
    if (shouldRun("05-rotated-vfr-pc")) await runExportCase({
      name: "05-rotated-vfr-pc",
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("c5", assets.rotatedVfr, 0, 2)],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("05-rotated-vfr-pc", exec),
    });

    // Case 6: Dual-track video + @hypit/motion-fine dissolve transition + multi-pass shader + @hypit/color-fine grade
    if (shouldRun("06-dual-gpu-ops")) await runExportCase({
      name: "06-dual-gpu-ops",
      expectedFrames: 90,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("c6a", assets.classicAv, 0, 2),
            mediaItem("c6b", assets.fmp4, 2, 1),
          ],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [
            mediaItem("c6pip", assets.fmp460, 0, 3, {
              frame: { width: 380, height: 214, fit: "cover" }, transform: { x: 860, y: 40 },
              blendMode: "normal",
              processes: [
                { id: "sh1", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 18 } },
                { id: "sh2", operator: { package: "@hypit/motion-fine", symbol: "shadow" }, enabled: true, parameters: { offsetX: 8, offsetY: 10, blur: 16, opacity: 45, color: "#000000" } },
              ],
            }),
          ],
        },
        {
          id: "adj1", kind: "picture", enabled: true,
          items: [{
            id: "grade1",
            kind: "adjust",
            start: sec(0),
            duration: sec(3),
            enabled: true,
            processes: [{
              id: "c6-grade",
              operator: { package: "@hypit/color-fine", symbol: "grade" },
              enabled: true,
              parameters: {
                exposure: 0.15,
                contrast: 0.12,
                saturation: 0.15,
                temperature: 0.05,
              },
            }],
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

    // Case 7: Non-WebCodecs MPEG-4 (.mov 60->30fps -> cached Tier A MP4) + canvas resize 1280x720 -> 640x360 on warm worker
    if (shouldRun("07-transcode-60fps-resize")) await runExportCase({
      name: "07-transcode-60fps-resize",
      width: 640,
      height: 360,
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("c7", assets.mpeg4Mov, 0, 2, { width: 640, height: 360 })],
      }],
      check: ({ exec }) => {
        assert(exec.capture === "webcodecs", `07-transcode-60fps-resize: expected webcodecs capture, got ${exec.capture}`);
        assert(exec.fallbackReason === undefined, `07-transcode-60fps-resize: unexpected fallback ${exec.fallbackReason}`);
        assert((exec.timings?.decoderResets ?? 0) === 0, `07-transcode-60fps-resize: unexpected decoderResets=${exec.timings?.decoderResets}`);
        assert(exec.timings?.decoderMode && exec.timings.decoderMode !== "none",
          `07-transcode-60fps-resize: expected WebCodecs decode of Tier A transcoded MP4, got decoderMode=${exec.timings?.decoderMode}`);
      },
    });

    // Case 8: Official components (SVG @hypit/picture-elements + @hypit/text-fine + @hypit/ranking-board + alpha PNG)
    // overlaid on moving fMP4 video -> assert leafRasterizations stays tiny (cached, NOT 90x!)
    if (shouldRun("08-official-components")) await runExportCase({
      name: "08-official-components",
      expectedFrames: 90,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c8v", assets.fmp4, 0, 3)],
        },
        {
          id: "img1", kind: "picture", enabled: true,
          items: [mediaItem("c8png", assets.overlayPng, 0, 3, {
            frame: { width: 240, height: 80, fit: "contain" }, transform: { x: 40, y: 40 },
          })],
        },
        {
          id: "stk1", kind: "picture", enabled: true,
          items: [
            {
              id: "logo1", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
              start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
              parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
              picture: { frame: { width: 300, height: 95, fit: "contain" }, transform: { x: 40, y: 580 } },
            },
          ],
        },
        {
          id: "shp1", kind: "picture", enabled: true,
          items: [
            {
              id: "shape1", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
              parameters: { kind: "capsule", fill: "#2244aa", stroke: "#ffffff", strokeWidth: 3 },
              picture: { frame: { width: 260, height: 80, fit: "contain" }, transform: { x: 960, y: 590 } },
            },
          ],
        },
        {
          id: "txt1", kind: "picture", enabled: true,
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
            picture: { frame: { width: 800, height: 90, fit: "contain" }, transform: { x: 240, y: 40 } },
          }],
        },
        {
          id: "cmp1", kind: "picture", enabled: true,
          items: [{
            id: "board1", kind: "present", source: "component",
            component: { package: "@hypit/ranking-board", symbol: "tier-board" },
            start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
            parameters: {},
            picture: { frame: { width: 420, height: 300, fit: "contain" }, transform: { x: 820, y: 150 }, opacity: 0.9 },
          }],
        },
      ],
      check: ({ exec }) => {
        enforceWebCodecsDecode("08-official-components", exec);
        const rasts = exec.timings?.leafRasterizations ?? 0;
        assert(rasts > 0 && rasts <= 30,
          `08-official-components: expected static canvas leaves to cache (1..30 rasterizations across 90f x 4+ leaves), got ${rasts}`);
      },
    });

    // Case 9: Custom project Canvas 2D components (`pure` + `sequential` preroll) on fMP4 video
    if (shouldRun("09-custom-canvas-leaves")) await runExportCase({
      name: "09-custom-canvas-leaves",
      expectedFrames: 60,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c9v", assets.fmp4, 0, 2)],
        },
        {
          id: "c1", kind: "picture", enabled: true,
          items: [
            {
              id: "canv-pure", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "pure-canvas" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: {},
              picture: { frame: { width: 320, height: 120, fit: "contain" }, transform: { x: 40, y: 40 } },
            },
          ],
        },
        {
          id: "c2", kind: "picture", enabled: true,
          items: [
            {
              id: "canv-seq", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "sequential-canvas" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: {},
              picture: { frame: { width: 240, height: 80, fit: "contain" }, transform: { x: 40, y: 180 } },
            },
          ],
        },
      ],
      check: ({ exec }) => {
        enforceWebCodecsDecode("09-custom-canvas-leaves", exec);
        assert((exec.timings?.leafRasterizations ?? 0) >= 60,
          `09-custom-canvas-leaves: expected active canvas-leaf rasterizations >= 60, got ${exec.timings?.leafRasterizations}`);
      },
    });

    // Case 10: Static-only reuse (staticReuseFrames) + RenderClientGpuGate preemption of background segmentStore
    if (shouldRun("10-static-reuse-preempt")) {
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
      pictureTracks: [{
        id: "stk1", kind: "picture", enabled: true,
        items: [{
          id: "static-logo", kind: "present", source: "component",
          component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
          start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
          parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
          picture: { frame: { width: 760, height: 240, fit: "contain" }, transform: { x: 260, y: 240 } },
        }],
      }],
      check: ({ exec }) => {
        assert(exec.capture === "webcodecs", `10-static-reuse-preempt: expected webcodecs capture, got ${exec.capture}`);
        assert((exec.timings?.staticReuseFrames ?? 0) >= 50,
          `10-static-reuse-preempt: expected staticReuseFrames>=50 on 60f static card, got ${exec.timings?.staticReuseFrames}`);
        assert((exec.timings?.leafRasterizations ?? 0) <= 2,
          `10-static-reuse-preempt: expected <=2 rasterizations, got ${exec.timings?.leafRasterizations}`);
      },
    });
      await bgSegmentPromise;
    }

    // Optional Case 11: HEVC (hvc1) when host FFmpeg has libx265
    if (shouldRun("11-hevc-hvc1") && assets.hevc !== undefined) {
      await runExportCase({
        name: "11-hevc-hvc1",
        expectedFrames: 60,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c11", assets.hevc, 0, 2)],
        }],
        check: ({ exec }) => {
          assert(exec.capture === "webcodecs", `11-hevc-hvc1: expected webcodecs capture, got ${exec.capture}`);
          assert((exec.timings?.decoderResets ?? 0) === 0, `11-hevc-hvc1: unexpected decoderResets=${exec.timings?.decoderResets}`);
        },
      });
    }

    // Optional Case 12: VP9 WebM when host FFmpeg has libvpx-vp9
    if (shouldRun("12-vp9-webm") && assets.vp9Webm !== undefined) {
      await runExportCase({
        name: "12-vp9-webm",
        width: 640,
        height: 360,
        expectedFrames: 60,
        pictureTracks: [{
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c12", assets.vp9Webm, 0, 2, { width: 640, height: 360 })],
        }],
        check: ({ exec }) => {
          assert(exec.capture === "webcodecs", `12-vp9-webm: expected webcodecs capture, got ${exec.capture}`);
          assert((exec.timings?.decoderResets ?? 0) === 0, `12-vp9-webm: unexpected decoderResets=${exec.timings?.decoderResets}`);
        },
      });
    }

    // Case 13: Nested Composition with separated Picture + Audio presents, Audio Track processes, parallel sends, and Composition-local Audio Bus sidechain
    if (shouldRun("13-av-sep-bus-nested")) await runExportCase({
      name: "13-av-sep-bus-nested",
      expectedFrames: 60,
      withAudio: true,
      expectAudio: true,
      smartRender: false,
      extraCompositions: [{
        id: "sub-av",
        name: "Sub AV",
        picture: {
          canvas: { width: 1280, height: 720 },
          tracks: [
            {
              id: "sub-v1", kind: "picture", enabled: true,
              items: [mediaItem("sub-cv", assets.classicAv, 0, 2)],
            },
          ],
          transitions: [],
        },
        audio: {
          tracks: [
            {
              kind: "audio", id: "sub-a1", enabled: true,
              audioBus: "dialogue",
              gain: 0.85,
              sends: [{ to: "aux-tone", gain: 0.3 }],
              processes: [
                { id: "sub-a1-hp", operator: { package: "@hypit/audio-fine", symbol: "filter" }, enabled: true, parameters: { mode: "highpass", frequency: 120, width: 1200 } },
              ],
              items: [audioMediaItem("sub-ca1", assets.classicAv, 0, 2)],
            },
            {
              kind: "audio", id: "sub-a2", enabled: true,
              audioBus: "music",
              items: [audioMediaItem("sub-ca2", assets.classicAv, 0, 2)],
            },
          ],
          buses: [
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
          crossfades: [],
        },
        groups: [{ id: "sub-g1", items: ["sub-cv", "sub-ca1"] }],
      }],
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [{
            id: "root-comp-v", kind: "present", source: "composition", composition: "sub-av",
            start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
            picture: { frame: fullFrame() },
          }],
        },
      ],
      audioTracks: [
        {
          kind: "audio", id: "a1", enabled: true,
          audioBus: "master",
          items: [{
            id: "root-comp-a", kind: "present", source: "composition", composition: "sub-av",
            start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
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

    // Case 14a: Multilingual captions & typography (CJK + English mixed joined cueBox,
    // Korean eojeol word pop, multi-word segment continuous wipe + underline + pop,
    // and Fine Text directional opening/closing punctuation word sequence).
    if (shouldRun("17-multilingual-captions-and-text")) {
      const captionComponentRef = { package: "@hypit/text-fine", symbol: "caption" };
      const captionStyleRecord = (id, name, style) => ({
        id,
        name,
        target: "component",
        component: captionComponentRef,
        group: "style",
        parameters: { style },
      });
      const captionCueItem = (id, startMs, durationMs, placement, styleRecordId, parts, timings) => ({
        id,
        kind: "present",
        source: "component",
        component: captionComponentRef,
        start: sec(startMs, 1000),
        duration: sec(durationMs, 1000),
        enabled: true,
        sourceTime: linearMap(durationMs, 1000),
        picture: placement,
        parameterRefs: [styleRecordId],
        parameters: { caption: { parts, timings } },
      });

      const zhStyleRecord = captionStyleRecord("zh-sub-style", "ZH-EN style", {
        ...captionStylePresets.pillBar,
        typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 54, fontWeight: 700, lineHeight: 1.25, language: "zh-CN" },
        karaoke: { mode: "trail", transition: "step", activeColor: "#ffd54a" },
      });
      const zhEnItem = captionCueItem(
        "zh-sub-1", 0, 1350,
        { frame: { width: 1100.8, height: 144, fit: "contain", contentX: 0.5, contentY: 1 }, transform: { x: 89.6, y: 489.6 } },
        "zh-sub-style",
        [
          { text: "今天", segment: "w1" },
          { text: "聊聊", segment: "w2" },
          { text: "「", segment: "w3" },
          { text: "GPU", segment: "w4" },
          { text: "」", segment: "w5" },
          { text: "\n" },
          { text: "架构", segment: "w6" },
          { text: "！", segment: "w7" },
        ],
        {
          w1: { start: sec(0, 1000), end: sec(250, 1000) },
          w2: { start: sec(250, 1000), end: sec(500, 1000) },
          w3: { start: sec(500, 1000), end: sec(550, 1000) },
          w4: { start: sec(550, 1000), end: sec(900, 1000) },
          w5: { start: sec(900, 1000), end: sec(950, 1000) },
          w6: { start: sec(950, 1000), end: sec(1250, 1000) },
          w7: { start: sec(1250, 1000), end: sec(1350, 1000) },
        },
      );

      const koStyleRecord = captionStyleRecord("ko-sub-style", "KO style", {
        ...captionStylePresets.wordPop,
        typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 54, fontWeight: 800, lineHeight: 1.2, language: "ko" },
      });
      const koItem = captionCueItem(
        "ko-sub-1", 1400, 1350,
        { frame: { width: 1100.8, height: 72, fit: "contain", contentX: 0.5, contentY: 1 }, transform: { x: 89.6, y: 561.6 } },
        "ko-sub-style",
        [
          { text: "오늘", segment: "k1" },
          { text: " " },
          { text: "인공지능", segment: "k2" },
          { text: " " },
          { text: "기술", segment: "k3" },
          { text: "이", segment: "k4" },
          { text: " " },
          { text: "발전", segment: "k5" },
          { text: "했습니다.", segment: "k6" },
        ],
        {
          k1: { start: sec(0, 1000), end: sec(250, 1000) },
          k2: { start: sec(250, 1000), end: sec(550, 1000) },
          k3: { start: sec(550, 1000), end: sec(750, 1000) },
          k4: { start: sec(750, 1000), end: sec(850, 1000) },
          k5: { start: sec(850, 1000), end: sec(1050, 1000) },
          k6: { start: sec(1050, 1000), end: sec(1350, 1000) },
        },
      );

      const phraseStyleRecord = captionStyleRecord("en-phrase-style", "EN phrase style", {
        ...captionStylePresets.karaokeWipe,
        activeUnderline: { mode: "current", color: "#38bdf8", thickness: 4, offset: 4, style: "solid" },
        activeResponse: { kind: "pop", frames: 8, scale: 1.08 },
      });
      const phraseItem = captionCueItem(
        "en-phrase-1", 0, 2000,
        { frame: { width: 960, height: 84, fit: "contain", contentX: 0.5, contentY: 0.5 }, transform: { x: 160, y: 120 } },
        "en-phrase-style",
        [
          { text: "New", segment: "p1" },
          { text: " " },
          { text: "York", segment: "p1" },
          { text: " " },
          { text: "live", segment: "p2" },
        ],
        {
          p1: { start: sec(0, 1000), end: sec(1400, 1000) },
          p2: { start: sec(1400, 1000), end: sec(2000, 1000) },
        },
      );

      const fineKineticTitle = {
        id: "fine-zh-punct",
        kind: "present",
        source: "component",
        component: { package: "@hypit/text-fine", symbol: "fine" },
        start: sec(0),
        duration: sec(3),
        enabled: true,
        sourceTime: linearMap(3, 1),
        picture: { frame: { width: 1040, height: 72, fit: "contain" }, transform: { x: 120, y: 36 } },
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
        parameterRecords: [zhStyleRecord, koStyleRecord, phraseStyleRecord],
        pictureTracks: [
          { id: "v1", kind: "picture", enabled: true, items: [mediaItem("c17-bg", assets.classicAv, 0, 3)] },
          { id: "sub-main", kind: "picture", enabled: true, items: [zhEnItem, koItem] },
          { id: "sub-phrase", kind: "picture", enabled: true, items: [phraseItem] },
          { id: "text-title", kind: "picture", enabled: true, items: [fineKineticTitle] },
        ],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("17-multilingual-captions-and-text", exec);
          const leafRast = exec.timings?.leafRasterizations ?? 999;
          assert(leafRast >= 4 && leafRast <= 12,
            `17-multilingual-captions-and-text: expected GPU sprite-atlas leafRast in [4..12], got ${leafRast}`);
          const decodeFrameRgb = async (file, idx) => {
            const { stdout } = await execFileAsync("ffmpeg", [
              "-hide_banner", "-loglevel", "error", "-i", file,
              "-vf", `select=eq(n\\,${idx})`, "-fps_mode", "passthrough", "-frames:v", "1",
              "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
            ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
            return stdout;
          };
          const [expF20, bgF20] = await Promise.all([
            decodeFrameRgb(outPath, 20),
            decodeFrameRgb(classicAvPath, 20),
          ]);
          let diffCount = 0;
          for (let i = 0; i < expF20.length; i += 3) {
            if (Math.abs(expF20[i] - bgF20[i]) + Math.abs(expF20[i + 1] - bgF20[i + 1]) + Math.abs(expF20[i + 2] - bgF20[i + 2]) > 45) {
              diffCount += 1;
            }
          }
          assert(diffCount > 15_000,
            `17-multilingual-captions-and-text: GPU sprite-atlas captions/title appear missing (diffPixels=${diffCount})`);
        },
      });
    }

    // Case 14: All 6 new @hypit/audio-fine DSP operators (eq, compressor, reverb aux send, denoise, limiter, loudness) + I/O range export
    if (shouldRun("14-audio-dsp-io-range") || shouldRun("15-audio-only-and-stems")) {
      const dspMixProject = {
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c14-v", assets.classicAv, 0, 2)],
        },
      ],
      audioTracks: [
        {
          kind: "audio", id: "a-voice", enabled: true,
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
          kind: "audio", id: "a-music", enabled: true,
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

      if (shouldRun("14-audio-dsp-io-range")) {
        await runExportCase({
          name: "14-audio-dsp-io-range",
          expectedFrames: 30,
          withAudio: true,
          expectAudio: true,
          range: { start: sec(1, 2), end: sec(3, 2) },
          pictureTracks: dspMixProject.pictureTracks,
          audioTracks: dspMixProject.audioTracks,
          audioBuses: dspMixProject.audioBuses,
          check: ({ exec }) => enforceWebCodecsDecode("14-audio-dsp-io-range", exec),
        });
      } else {
        const base14 = createNleProject({ id: "case-14-audio-dsp", name: "14-audio-dsp-io-range", canvas: { width: 1280, height: 720 } });
        const doc14 = {
          ...base14,
          compositions: [{
            ...base14.compositions[0],
            picture: { ...base14.compositions[0].picture, tracks: dspMixProject.pictureTracks },
            audio: { tracks: dspMixProject.audioTracks, buses: dspMixProject.audioBuses, crossfades: [] },
          }],
        };
        await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(doc14), "utf8");
      }
    }

    const webCodecsCases = results.length;
    if (webCodecsCases > 0) {
      const warmStats = renderRuntime.warmWorkerStats();
      console.log("  warmWorkerStats:", JSON.stringify(warmStats));
      assert(warmStats.launches === 1,
        `Expected exactly 1 warm Chromium launch across all ${webCodecsCases} WebCodecs exports, got ${warmStats.launches}`);
      assert(warmStats.reuses >= webCodecsCases - 1,
        `Expected >=${webCodecsCases - 1} warm worker reuses, got ${warmStats.reuses}`);
    }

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
    if (shouldRun("15-audio-only-and-stems")) {
      const beforeAudioWarm = renderRuntime.warmWorkerStats();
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
      assert(afterAudioWarm.launches === beforeAudioWarm.launches,
        `15-audio-only-and-stems: audio-only delivery unexpectedly launched Chromium (before=${beforeAudioWarm.launches} after=${afterAudioWarm.launches})`);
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
        resets: 0,
        surf: 0,
        leafRast: 0,
        staticReuse: 0,
        minYavg: 0,
        maxYdif: 0,
      });
    }

    // Case 16: Straight-Alpha transparent overlay video delivery (ProRes 4444 MOV + WebM VP9 Alpha)
    if (shouldRun("16-alpha-overlay")) {
      const alphaProject = createNleProject({
        id: "case-16-alpha",
        name: "16-alpha-delivery",
        canvas: { width: 640, height: 360 },
      });
      const updated = {
        ...alphaProject,
        compositions: [{
          id: alphaProject.compositions[0].id,
          name: alphaProject.compositions[0].name,
          picture: {
            canvas: { width: 640, height: 360 },
            tracks: [
              {
                id: "stk1", kind: "picture", enabled: true,
                items: [{
                  id: "alpha-logo", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                  picture: { frame: { width: 400, height: 140, fit: "contain" }, transform: { x: 120, y: 100 } },
                }],
              },
            ],
            transitions: [],
          },
          audio: {
            tracks: [
              {
                kind: "audio", id: "a1", enabled: true,
                items: [audioMediaItem("alpha-a1", assets.classicAv, 0, 1)],
              },
            ],
            buses: [],
            crossfades: [],
          },
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(updated), "utf8");

      // 16a. ProRes 4444 MOV (straight alpha + 24-bit PCM audio)
      const warmBefore16 = renderRuntime.warmWorkerStats();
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
      const warmAfter16a = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore16, warmAfter16a, 1, "16a-alpha-prores4444");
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
      assert(movRes.execution.timings !== undefined && movRes.execution.timings.staticReuseFrames >= 25,
        `16a-alpha-prores4444: expected raw-rgba staticReuseFrames >= 25 for static logo overlay, got ${JSON.stringify(movRes.execution.timings)}`);

      // Verify exact top-left orientation and straight-alpha parity against PNG reference oracle.
      const oracle16Comp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: updated,
        composition: updated.compositions[0].id,
      });
      const oracle16Prog = oracle16Comp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [0],
        canvas: { width: 640, height: 360, background: "#000000", alpha: "straight" },
      });
      const oracle16Png = await renderRuntime.video.capture({
        program: oracle16Prog,
        frames: [0],
        picture: { alpha: "straight" },
      });
      const oracle16PngPath = join(workDir, "oracle-16a-f0.png");
      await writeFile(oracle16PngPath, oracle16Png);
      const [{ stdout: oracleRgba }, { stdout: movRgba }] = await Promise.all([
        execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", oracle16PngPath, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }),
        execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", movRes.resource.address, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }),
      ]);
      assert(oracleRgba.length === 640 * 360 * 4 && movRgba.length === oracleRgba.length,
        `16a-alpha-prores4444: RGBA size mismatch oracle=${oracleRgba.length} mov=${movRgba.length}`);
      let rgbDiffSum = 0;
      let alphaDiffSum = 0;
      let opaqueCount = 0;
      for (let i = 0; i < oracleRgba.length; i += 4) {
        const oa = oracleRgba[i + 3];
        const ma = movRgba[i + 3];
        alphaDiffSum += Math.abs(oa - ma);
        if (oa > 16 || ma > 16) {
          opaqueCount += 1;
          rgbDiffSum += Math.abs(oracleRgba[i] - movRgba[i])
            + Math.abs(oracleRgba[i + 1] - movRgba[i + 1])
            + Math.abs(oracleRgba[i + 2] - movRgba[i + 2]);
        }
      }
      const alphaMad = alphaDiffSum / (640 * 360);
      const visibleRgbMad = rgbDiffSum / Math.max(1, opaqueCount * 3);
      assert(alphaMad < 2.0 && visibleRgbMad < 6.0,
        `16a-alpha-prores4444: pixel/alpha parity drift vs PNG oracle (alphaMad=${alphaMad.toFixed(2)}, visibleRgbMad=${visibleRgbMad.toFixed(2)})`);

      const movMs = Math.round(performance.now() - movStart);
      console.log(`  PASS 16a-alpha-prores4444 | 30f | ${(movMs / 1000).toFixed(2)}s | prores_ks(4444/${movProbe.video?.pix_fmt}) | staticReuse=${movRes.execution.timings.staticReuseFrames} | oracleMAD(a=${alphaMad.toFixed(2)},rgb=${visibleRgbMad.toFixed(2)}) | alpha=[${movAlpha.minAlpha}..${movAlpha.maxAlpha}]`);
      results.push({
        name: "16a-alpha-prores4444",
        frames: 30, wallMs: movMs, fps: movRes.execution.throughputFps ?? 0,
        capture: movRes.execution.capture, encoder: "prores_ks(4444)",
        decMode: movRes.execution.timings?.decoderMode ?? "-",
        decodeMs: movRes.execution.timings?.decodeMs ?? 0,
        renderMs: movRes.execution.timings?.renderMs ?? 0,
        encodeMs: movRes.execution.timings?.encodeMs ?? 0,
        resets: movRes.execution.timings?.decoderResets ?? 0,
        surf: movRes.execution.timings?.peakSurfaces ?? 0,
        leafRast: movRes.execution.timings?.leafRasterizations ?? 0,
        staticReuse: movRes.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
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
        const warmAfter16b = renderRuntime.warmWorkerStats();
        assertWarmWorkerReused(warmAfter16a, warmAfter16b, 1, "16b-alpha-vp9-webm");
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
        console.log(`  PASS 16b-alpha-vp9-webm | 30f | ${(webmMs / 1000).toFixed(2)}s | libvpx-vp9(alpha_mode=1) | staticReuse=${webmRes.execution.timings?.staticReuseFrames ?? 0} | alpha=[${webmAlpha.minAlpha}..${webmAlpha.maxAlpha}] (${webmAlpha.transparentPixels} transp / ${webmAlpha.opaquePixels} opaque)`);
        results.push({
          name: "16b-alpha-vp9-webm",
          frames: 30, wallMs: webmMs, fps: webmRes.execution.throughputFps ?? 0,
          capture: webmRes.execution.capture, encoder: "libvpx-vp9(alpha)",
          decMode: webmRes.execution.timings?.decoderMode ?? "-",
          decodeMs: webmRes.execution.timings?.decodeMs ?? 0,
          renderMs: webmRes.execution.timings?.renderMs ?? 0,
          encodeMs: webmRes.execution.timings?.encodeMs ?? 0,
          resets: webmRes.execution.timings?.decoderResets ?? 0,
          surf: webmRes.execution.timings?.peakSurfaces ?? 0,
          leafRast: webmRes.execution.timings?.leafRasterizations ?? 0,
          staticReuse: webmRes.execution.timings?.staticReuseFrames ?? 0,
          minYavg: 0, maxYdif: 0,
        });
      }
    }

    // Case 18: Unified SVML <animate> (Process + Adjust + Color Fine + SDK Component + Audio gain/pan automation)
    if (shouldRun("18-unified-animate")) {
      const animProject = createNleProject({
        id: "case-18-unified-animate",
        name: "18-unified-animate",
        canvas: { width: 640, height: 360 },
      });
      const updated = {
        ...animProject,
        compositions: [{
          id: animProject.compositions[0].id,
          name: animProject.compositions[0].name,
          picture: {
            canvas: { width: 640, height: 360 },
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [{
                  id: "v-static", kind: "present", source: "media",
                  asset: { path: assets.classicAv },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1, 1, 1, 2, 0, 1),
                  picture: {
                    frame: { width: 560, height: 312, fit: "cover" }, transform: { x: 40, y: 24 },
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
                id: "fx1", kind: "picture", enabled: true,
                items: [{
                  id: "adj-blur", kind: "adjust", name: "Blur Ramp",
                  start: sec(0), duration: sec(1), enabled: true,
                  processes: [{
                    id: "p-blur",
                    operator: { package: "@hypit/motion-fine", symbol: "blur" },
                    enabled: true,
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
                }],
              },
              {
                id: "flt1", kind: "picture", enabled: true,
                items: [{
                  id: "adj-grade", kind: "adjust", name: "Exposure Ramp",
                  start: sec(0), duration: sec(1), enabled: true,
                  processes: [{
                    id: "p-grade",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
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
                }],
              },
              {
                id: "cmp1", kind: "picture", enabled: true,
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
                  picture: { frame: { width: 220, height: 110, fit: "contain" }, transform: { x: 210, y: 125 } },
                }],
              },
            ],
            transitions: [],
          },
          audio: {
            tracks: [
              {
                kind: "audio", id: "a1", enabled: true,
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
                  gain: 1,
                  animations: {
                    gain: {
                      keyframes: [
                        { at: sec(0), value: 0.15, easing: "linear" },
                        { edge: "end", at: sec(0), value: 1.0 },
                      ],
                    },
                  },
                }],
              },
            ],
            buses: [],
            crossfades: [],
          },
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(updated), "utf8");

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
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, resets: 0, surf: 0, leafRast: 0, staticReuse: 0,
        minYavg: stats.minYavg, maxYdif: stats.maxYdif,
      });

      // 18b. Audio Bus + Send + @hypit/audio-fine#gain animated gainDb (pure audio delivery)
      const busAnimProject = {
        ...animProject,
        compositions: [{
          id: animProject.compositions[0].id,
          name: animProject.compositions[0].name,
          picture: { canvas: { width: 640, height: 360 }, tracks: [], transitions: [] },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true, audioBus: "bus-a",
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
              }],
            }],
            buses: [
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
            crossfades: [],
          },
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(busAnimProject), "utf8");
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
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, resets: 0, surf: 0, leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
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
          picture: {
            ...motionBase.compositions[0].picture,
            tracks: [{
              id: "v-path", kind: "picture", enabled: true,
              items: [{
                id: "motion-bar", kind: "present", source: "media",
                asset: { path: assets.overlayPng },
                start: sec(0), duration: sec(1), enabled: true,
                sourceTime: linearMap(1, 1),
                picture: {
                  frame: { width: 120, height: 24, fit: "fill" }, transform: { x: 40, y: 260 },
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
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(motionProject), "utf8");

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
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(splitProject), "utf8");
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
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, resets: 0, surf: 0, leafRast: 0, staticReuse: 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 19: Shared remux/transcode cache reuse across export & preview + container-stream preview renditions
    if (shouldRun("19-preview-remux-reuse")) {
      const rT0 = performance.now();
      const remuxCountBefore = (await readdir(remuxDir).catch(() => [])).length;
      const previewBase = createNleProject({
        id: "p19",
        name: "Preview Rendition Check",
        canvas: { width: 640, height: 360 },
      });
      const previewItems = [
        mediaItem("c19-mkv", assets.mkv, 0, 1, { width: 640, height: 360 }),
        mediaItem("c19-mpeg4", assets.mpeg4Mov, 1, 1, { width: 640, height: 360 }),
        ...(assets.vp9Webm === undefined ? [] : [mediaItem("c19-webm", assets.vp9Webm, 2, 1, { width: 640, height: 360 })]),
      ];
      const previewProject = {
        ...previewBase,
        compositions: [{
          ...previewBase.compositions[0],
          picture: {
            ...previewBase.compositions[0].picture,
            tracks: [{
              id: "v1",
              kind: "picture",
              enabled: true,
              items: previewItems,
            }],
          },
        }],
      };
      const expectedWindowKey = `0-${previewItems.length * 30}`;
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(previewProject), "utf8");
      const programme = new NleStudioProgramme(host, "timeline.svml", renderRuntime.video);
      try {
        const projection = programme.select("p19", previewProject.compositions[0].id, previewProject, { numerator: 30, denominator: 1 }, 1);
        const statePayload = await programme.state(projection.generation, 0);
        assert(statePayload.generation === projection.generation && statePayload.state.frameCount === previewItems.length * 30,
          `19-preview-remux-reuse: unexpected preview state payload`);
        const remuxCountAfterFirst = (await readdir(remuxDir).catch(() => [])).length;
        // MKV and MPEG-4 MOV were already cached by 04a & 07; only optional VP9 WebM (if 12 didn't run) may add 1 entry.
        const maxNewEntries = assets.vp9Webm !== undefined && !selectedCases.has("12-vp9-webm") ? 1 : 0;
        assert(remuxCountAfterFirst <= remuxCountBefore + maxNewEntries,
          `19-preview-remux-reuse: preview unexpectedly duplicated remux/transcode cache (${remuxCountBefore} -> ${remuxCountAfterFirst})`);
        const renditions = await programme.renditions(projection.generation, expectedWindowKey);
        const remuxCountAfterSecond = (await readdir(remuxDir).catch(() => [])).length;
        assert(remuxCountAfterSecond === remuxCountAfterFirst,
          `19-preview-remux-reuse: second rendition resolution duplicated cache (${remuxCountAfterFirst} -> ${remuxCountAfterSecond})`);
        const entries = Object.entries(renditions.sourceRenditions);
        assert(entries.length === previewItems.length,
          `19-preview-remux-reuse: expected ${previewItems.length} source renditions, got ${entries.length}`);
        for (const [srcId, rendition] of entries) {
          assert(rendition.transport === "container-stream",
            `19-preview-remux-reuse: expected container-stream for ${srcId}, got ${rendition.transport}`);
          const hashMatch = /programme-assets\/([a-f0-9]{64})$/u.exec(rendition.url);
          assert(hashMatch !== null, `19-preview-remux-reuse: unexpected rendition url ${rendition.url}`);
          const leased = programme.resourceByKey(hashMatch[1]);
          const head = (await readFile(leased.address)).subarray(4, 8).toString("ascii");
          assert(head === "ftyp", `19-preview-remux-reuse: expected ISO-BMFF MP4 (ftyp) for ${srcId}, got ${JSON.stringify(head)}`);
        }
      } finally {
        await programme.close();
      }
      const rWallMs = Math.round(performance.now() - rT0);
      console.log(`  PASS 19-preview-remux-reuse | shared-cache-hit + unified container-stream MP4 renditions | ${(rWallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "19-preview-remux-reuse",
        frames: 1, wallMs: rWallMs, fps: 0,
        capture: "preview", encoder: "container-stream",
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, resets: 0, surf: 0, leafRast: 0, staticReuse: 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 20: Three-way Reference Oracle pixel parity (FFmpeg ground truth vs Preview WebGPU vs WebCodecs MP4 Export)
    // Covers: 90deg clockwise tkhd rotation, SAR=4:3 contain geometry, container colr BT.601 normalization,
    // BT.709 Full-Range (pc) dynamic range, unified default #000000 backdrop, and WebCodecs VUI colorimetry.
    if (shouldRun("20-reference-oracle-color-geometry")) {
      const oT0 = performance.now();
      const decodeRgb24 = async (file, frameIndex, extraVf) => {
        const vf = extraVf ? `${extraVf},select=eq(n\\,${frameIndex})` : `select=eq(n\\,${frameIndex})`;
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", vf,
          "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const sampleRgb = (buf, w, x, y) => {
        const off = (y * w + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const maxRgbDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

      // Path 1: Live FFmpeg Reference Oracle decoded directly from each source MP4
      const [refRotBuf, refSarBuf, refBt601Buf, refPcBuf] = await Promise.all([
        decodeRgb24(oracleRot90Path, 0),
        decodeRgb24(oracleSar43Path, 0, "scale=240:136:flags=lanczos"),
        decodeRgb24(oracleColrBt601Path, 0, "scale=in_color_matrix=bt601:in_range=tv:out_range=pc"),
        decodeRgb24(oracleFullRangePcPath, 0, "scale=in_color_matrix=bt709:in_range=pc:out_range=pc"),
      ]);
      const oraclePoints = [
        // Rotated 90deg CW (displayed 180x320 placed at x=0, y=20): TL=Blue, TR=Red, BL=Yellow, BR=Green
        { label: "rot90-TL-blue",   x: 45,  y: 90,  rgb: sampleRgb(refRotBuf, 180, 45, 70) },
        { label: "rot90-TR-red",    x: 135, y: 90,  rgb: sampleRgb(refRotBuf, 180, 135, 70) },
        { label: "rot90-BL-yellow", x: 45,  y: 260, rgb: sampleRgb(refRotBuf, 180, 45, 240) },
        { label: "rot90-BR-green",  x: 135, y: 260, rgb: sampleRgb(refRotBuf, 180, 135, 240) },
        // SAR=4:3 (displayed 240x136 fit:contain inside 240x180 at x=200, y=0): top/bottom letterbox=[0,0,0], left=Cyan, right=Magenta
        { label: "sar43-top-bar",   x: 320, y: 8,   rgb: [0, 0, 0] },
        { label: "sar43-bot-bar",   x: 320, y: 172, rgb: [0, 0, 0] },
        { label: "sar43-left-cyan", x: 260, y: 90,  rgb: sampleRgb(refSarBuf, 240, 60, 68) },
        { label: "sar43-right-mag", x: 380, y: 90,  rgb: sampleRgb(refSarBuf, 240, 180, 68) },
        // Container colr=smpte170m (BT.601 limited, 210x160 at x=200, y=190): Red, Green, Blue
        { label: "bt601-red",       x: 235, y: 270, rgb: sampleRgb(refBt601Buf, 210, 35, 80) },
        { label: "bt601-green",     x: 305, y: 270, rgb: sampleRgb(refBt601Buf, 210, 105, 80) },
        { label: "bt601-blue",      x: 375, y: 270, rgb: sampleRgb(refBt601Buf, 210, 175, 80) },
        // Full-Range PC (210x160 at x=430, y=190): Black, Gray, White, Red
        { label: "pc-black",        x: 465, y: 230, rgb: sampleRgb(refPcBuf, 210, 35, 40) },
        { label: "pc-gray",         x: 535, y: 230, rgb: sampleRgb(refPcBuf, 210, 105, 40) },
        { label: "pc-white",        x: 605, y: 230, rgb: sampleRgb(refPcBuf, 210, 175, 40) },
        { label: "pc-red",          x: 535, y: 310, rgb: sampleRgb(refPcBuf, 210, 105, 120) },
        // Uncovered default canvas background (#000000)
        { label: "default-bg",      x: 540, y: 90,  rgb: [0, 0, 0] },
      ];

      const oracleBase = createNleProject({
        id: "p20-oracle",
        name: "Reference Oracle",
        canvas: { width: 640, height: 360 },
      });
      const oracleProject = {
        ...oracleBase,
        compositions: [{
          ...oracleBase.compositions[0],
          picture: {
            ...oracleBase.compositions[0].picture,
            tracks: [
              { id: "v1", kind: "picture", enabled: true, items: [mediaItem("o-rot90", assets.oracleRot90, 0, 1, { frame: { width: 180, height: 320, fit: "fill" }, transform: { y: 20 } })] },
              { id: "v2", kind: "picture", enabled: true, items: [mediaItem("o-sar43", assets.oracleSar43, 0, 1, { frame: { width: 240, height: 180, fit: "contain" }, transform: { x: 200 } })] },
              { id: "v3", kind: "picture", enabled: true, items: [mediaItem("o-bt601", assets.oracleColrBt601, 0, 1, { frame: { width: 210, height: 160, fit: "fill" }, transform: { x: 200, y: 190 } })] },
              { id: "v4", kind: "picture", enabled: true, items: [mediaItem("o-pc", assets.oracleFullRangePc, 0, 1, { frame: { width: 210, height: 160, fit: "fill" }, transform: { x: 430, y: 190 } })] },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(oracleProject), "utf8");

      // Path 2: Live Preview canvas capture using previewCanvas() default policy
      const previewSpec = previewCanvas({ width: 640, height: 360 }, "full");
      const compilation = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: oracleProject,
        composition: oracleProject.compositions[0].id,
        pictureOnly: true,
      });
      const previewProgram = compilation.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [15],
        canvas: { ...previewSpec, alpha: "opaque" },
      });
      const previewCapture = await renderRuntime.video.openCapture({
        program: previewProgram,
        picture: { alpha: "opaque", matte: previewSpec.background },
      });
      let previewPng;
      try {
        const [png] = await previewCapture.captureFrames([0]);
        previewPng = png;
      } finally {
        await previewCapture.close();
      }
      const previewPngPath = join(workDir, "oracle-preview-f15.png");
      await writeFile(previewPngPath, previewPng);
      const previewRgbBuf = await decodeRgb24(previewPngPath, 0);

      // Path 3: Live WebCodecs MP4 Export via NleDeliveryService using DEFAULT_PICTURE_OUTPUT_BACKGROUND
      const exportDest = "exports/20-reference-oracle.mp4";
      const exportHandle = await delivery.start({
        document: "timeline.svml",
        destination: exportDest,
        profile: {
          picture: {
            width: 640,
            height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      let exportObs;
      while (true) {
        exportObs = delivery.observe(exportHandle);
        if (exportObs.state === "complete" || exportObs.state === "failed" || exportObs.state === "cancelled") break;
        await new Promise(r => setTimeout(r, 30));
      }
      assert(exportObs.state === "complete", `20-reference-oracle export failed: ${exportObs.diagnostic ?? exportObs.state}`);
      enforceWebCodecsDecode("20-reference-oracle", exportObs.result.execution);
      const exportMp4Path = join(projRoot, exportDest);
      const { video: exportVStream } = await probeMedia(exportMp4Path);
      assert(exportVStream !== undefined && exportVStream.color_space === "bt709" && exportVStream.color_range === "tv",
        `20-reference-oracle: unexpected export colorimetry space=${exportVStream?.color_space} range=${exportVStream?.color_range}`);
      const exportRgbBuf = await decodeRgb24(exportMp4Path, 15);

      let maxPreviewVsOracle = 0;
      let maxExportVsOracle = 0;
      let maxExportVsPreview = 0;
      for (const pt of oraclePoints) {
        const prev = sampleRgb(previewRgbBuf, 640, pt.x, pt.y);
        const exp = sampleRgb(exportRgbBuf, 640, pt.x, pt.y);
        const dPO = maxRgbDiff(prev, pt.rgb);
        const dEO = maxRgbDiff(exp, pt.rgb);
        const dEP = maxRgbDiff(exp, prev);
        maxPreviewVsOracle = Math.max(maxPreviewVsOracle, dPO);
        maxExportVsOracle = Math.max(maxExportVsOracle, dEO);
        maxExportVsPreview = Math.max(maxExportVsPreview, dEP);
        const previewOracleTolerance = exportObs.result.execution.hardwareGpu ? 6 : 10;
        const exportOracleTolerance = exportObs.result.execution.hardwareEncoder ? 8 : 14;
        assert(dPO <= previewOracleTolerance, `20-reference-oracle [${pt.label}] preview=${JSON.stringify(prev)} vs oracle=${JSON.stringify(pt.rgb)} (diff=${dPO}, limit=${previewOracleTolerance})`);
        assert(dEO <= exportOracleTolerance, `20-reference-oracle [${pt.label}] export=${JSON.stringify(exp)} vs oracle=${JSON.stringify(pt.rgb)} (diff=${dEO}, limit=${exportOracleTolerance})`);
        assert(dEP <= exportOracleTolerance, `20-reference-oracle [${pt.label}] export=${JSON.stringify(exp)} vs preview=${JSON.stringify(prev)} (diff=${dEP}, limit=${exportOracleTolerance})`);
      }

      const oWallMs = Math.round(performance.now() - oT0);
      console.log(`  PASS 20-reference-oracle-color-geometry | 16 pts (rot90+sar43+colr601+pc+bg) | maxDiff P-O=${maxPreviewVsOracle} E-O=${maxExportVsOracle} E-P=${maxExportVsPreview} | ${(oWallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "20-reference-oracle-color-geometry",
        frames: 30, wallMs: oWallMs, fps: exportObs.result.execution.throughputFps ?? 0,
        capture: exportObs.result.execution.capture, encoder: exportObs.result.execution.encoder ?? "webcodecs",
        decMode: exportObs.result.execution.timings?.decoderMode ?? "-",
        decodeMs: exportObs.result.execution.timings?.decodeMs ?? 0,
        renderMs: exportObs.result.execution.timings?.renderMs ?? 0,
        encodeMs: exportObs.result.execution.timings?.encodeMs ?? 0,
        resets: exportObs.result.execution.timings?.decoderResets ?? 0,
        surf: exportObs.result.execution.timings?.peakSurfaces ?? 0,
        leafRast: exportObs.result.execution.timings?.leafRasterizations ?? 0,
        staticReuse: exportObs.result.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 21: Unified PictureNodeContract (u_time-only WGSL shader non-static, refcounted alpha-mix DAG,
    // and sequential stateful canvas-leaf contiguous single-worker alpha export)
    if (shouldRun("21-picture-node-contract")) {
      const decodeRaw = async (file, frameIndex, pixFmt) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", pixFmt, "pipe:1",
        ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const sampleRgb = (buf, w, x, y) => {
        const off = (y * w + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const maxRgbDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

      // 21a. u_time-only shader + masked <adjust> (alpha-mix DAG) + Preview vs Export parity
      const dagT0 = performance.now();
      const dagBase = createNleProject({
        id: "p21a-dag",
        name: "21a-utime-shader-and-dag-mask",
        canvas: { width: 640, height: 360 },
      });
      const dagProject = {
        ...dagBase,
        compositions: [{
          ...dagBase.compositions[0],
          picture: {
            ...dagBase.compositions[0].picture,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [{
                  id: "c21-shader", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "utime-ramp" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { frame: { width: 640, height: 360, fit: "fill" } },
                }],
              },
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "c21-adj", kind: "adjust",
                  start: sec(0), duration: sec(1), enabled: true,
                  processes: [{
                    id: "c21-p1",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
                    parameters: { exposure: 2.0, saturation: -1 },
                  }],
                  mask: {
                    kind: "path",
                    paths: [{
                      id: "left-half",
                      path: {
                        closed: true,
                        points: [{ p: [0, 0] }, { p: [0.5, 0] }, { p: [0.5, 1] }, { p: [0, 1] }],
                      },
                    }],
                  },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(dagProject), "utf8");

      const dagPreviewSpec = previewCanvas({ width: 640, height: 360 }, "full");
      const dagComp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: dagProject,
        composition: dagProject.compositions[0].id,
        pictureOnly: true,
      });
      const dagPreviewProg = dagComp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [15],
        canvas: { ...dagPreviewSpec, alpha: "opaque" },
      });
      const dagPreviewCap = await renderRuntime.video.openCapture({
        program: dagPreviewProg,
        picture: { alpha: "opaque", matte: dagPreviewSpec.background },
      });
      let dagPreviewPng;
      try {
        const [png] = await dagPreviewCap.captureFrames([0]);
        dagPreviewPng = png;
      } finally {
        await dagPreviewCap.close();
      }
      const dagPreviewPath = join(workDir, "c21a-preview-f15.png");
      await writeFile(dagPreviewPath, dagPreviewPng);
      const dagPrevRgb = await decodeRaw(dagPreviewPath, 0, "rgb24");

      const dagExportHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/21a-utime-dag.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      const dagExportRes = await awaitDelivery(dagExportHandle, "21a-utime-shader-and-dag-mask");
      assert(dagExportRes.execution.capture === "webcodecs",
        `21a-utime-shader-and-dag-mask: expected webcodecs capture, got ${dagExportRes.execution.capture}`);
      assert((dagExportRes.execution.timings?.staticReuseFrames ?? 0) === 0,
        `21a-utime-shader-and-dag-mask: u_time shader was wrongly static-reused (${dagExportRes.execution.timings?.staticReuseFrames})`);
      const dagMp4Path = dagExportRes.resource.address;
      const [dagExpF0, dagExpF15, dagExpF29] = await Promise.all([
        decodeRaw(dagMp4Path, 0, "rgb24"),
        decodeRaw(dagMp4Path, 15, "rgb24"),
        decodeRaw(dagMp4Path, 29, "rgb24"),
      ]);
      const rightF0 = sampleRgb(dagExpF0, 640, 480, 180);
      const rightF15 = sampleRgb(dagExpF15, 640, 480, 180);
      const rightF29 = sampleRgb(dagExpF29, 640, 480, 180);
      const leftF15 = sampleRgb(dagExpF15, 640, 160, 180);
      const prevLeftF15 = sampleRgb(dagPrevRgb, 640, 160, 180);
      const prevRightF15 = sampleRgb(dagPrevRgb, 640, 480, 180);
      assert(rightF0[0] < 25 && rightF15[0] > 95 && rightF15[0] < 165 && rightF29[0] > 215,
        `21a-utime-shader-and-dag-mask: expected u_time red ramp across frames, got f0=${JSON.stringify(rightF0)} f15=${JSON.stringify(rightF15)} f29=${JSON.stringify(rightF29)}`);
      assert(leftF15[1] > rightF15[1] + 60 && leftF15[2] > rightF15[2] + 60,
        `21a-utime-shader-and-dag-mask: expected masked adjust DAG contrast on left half, got left=${JSON.stringify(leftF15)} right=${JSON.stringify(rightF15)}`);
      const diffLeft = maxRgbDiff(leftF15, prevLeftF15);
      const diffRight = maxRgbDiff(rightF15, prevRightF15);
      const maxPe21a = dagExportRes.execution.hardwareEncoder ? 8 : 14;
      assert(diffLeft <= maxPe21a && diffRight <= maxPe21a,
        `21a-utime-shader-and-dag-mask: preview/export mismatch leftDiff=${diffLeft} rightDiff=${diffRight} (limit=${maxPe21a})`);
      const dagWallMs = Math.round(performance.now() - dagT0);
      console.log(`  PASS 21a-utime-shader-and-dag-mask | 30f | staticReuse=0 | u_time R=${rightF0[0]}->${rightF15[0]}->${rightF29[0]} | maskL=${JSON.stringify(leftF15)} vs R=${JSON.stringify(rightF15)} | P-E diff=${Math.max(diffLeft, diffRight)} | ${(dagWallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "21a-utime-shader-and-dag-mask",
        frames: 30, wallMs: dagWallMs, fps: dagExportRes.execution.throughputFps ?? 0,
        capture: dagExportRes.execution.capture, encoder: dagExportRes.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: 0, renderMs: dagExportRes.execution.timings?.renderMs ?? 0,
        encodeMs: dagExportRes.execution.timings?.encodeMs ?? 0, resets: 0, surf: 0, leafRast: 0,
        staticReuse: dagExportRes.execution.timings?.staticReuseFrames ?? 0, minYavg: 0, maxYdif: 0,
      });

      // 21b. 60-frame sequential stateful canvas-leaf exported as straight-alpha ProRes 4444 (enforces single contiguous worker)
      const seqT0 = performance.now();
      const seqBase = createNleProject({
        id: "p21b-seq",
        name: "21b-sequential-alpha-single-worker",
        canvas: { width: 640, height: 360 },
      });
      const seqProject = {
        ...seqBase,
        compositions: [{
          ...seqBase.compositions[0],
          picture: {
            ...seqBase.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [{
                id: "c21-seq", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "sequential-counter" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: {},
                picture: { frame: { width: 600, height: 120, fit: "fill" }, transform: { x: 20, y: 120 } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(seqProject), "utf8");
      const seqHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/21b-sequential-prores4444.mov",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
            alpha: "straight",
            format: "mov-prores4444",
          },
        },
      });
      const seqRes = await awaitDelivery(seqHandle, "21b-sequential-alpha-single-worker");
      const seqProbe = await probeMedia(seqRes.resource.address);
      assert(Number(seqProbe.video?.nb_read_frames) === 60,
        `21b-sequential-alpha-single-worker: expected 60 frames, got ${seqProbe.video?.nb_read_frames}`);
      const checkFrames = [0, 19, 20, 39, 40, 59];
      const measuredWidths = [];
      for (const fIdx of checkFrames) {
        const rgba = await decodeRaw(seqRes.resource.address, fIdx, "rgba");
        // Verify straight alpha outside the bar row (y=20)
        const bgAlpha = rgba[(20 * 640 + 320) * 4 + 3];
        assert(bgAlpha === 0, `21b-sequential-alpha-single-worker f${fIdx}: expected transparent backdrop alpha=0, got ${bgAlpha}`);
        let greenCount = 0;
        for (let x = 20; x < 620; x++) {
          const off = (180 * 640 + x) * 4;
          if (rgba[off + 1] > 140 && rgba[off + 3] > 200) greenCount += 1;
        }
        const expectedW = (fIdx + 1) * 10;
        assert(Math.abs(greenCount - expectedW) <= 3,
          `21b-sequential-alpha-single-worker f${fIdx}: expected continuous bar width ~${expectedW}px, got ${greenCount}px`);
        measuredWidths.push(greenCount);
      }
      for (let i = 1; i < measuredWidths.length; i++) {
        assert(measuredWidths[i] > measuredWidths[i - 1],
          `21b-sequential-alpha-single-worker: non-monotonic progression ${JSON.stringify(measuredWidths)}`);
      }
      const seqWallMs = Math.round(performance.now() - seqT0);
      console.log(`  PASS 21b-sequential-alpha-single-worker | 60f prores4444 | continuous widths@f[0,19,20,39,40,59]=${JSON.stringify(measuredWidths)} | ${(seqWallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "21b-sequential-alpha-single-worker",
        frames: 60, wallMs: seqWallMs, fps: seqRes.execution.throughputFps ?? 0,
        capture: seqRes.execution.capture, encoder: "prores_ks(4444)",
        decMode: seqRes.execution.timings?.decoderMode ?? "-",
        decodeMs: seqRes.execution.timings?.decodeMs ?? 0,
        renderMs: seqRes.execution.timings?.renderMs ?? 0,
        encodeMs: seqRes.execution.timings?.encodeMs ?? 0,
        resets: seqRes.execution.timings?.decoderResets ?? 0,
        surf: seqRes.execution.timings?.peakSurfaces ?? 0,
        leafRast: seqRes.execution.timings?.leafRasterizations ?? 0,
        staticReuse: seqRes.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 22: Hardware trilinear 3D LUT + inline vignette/grain single-pass + downsampled clarity parity
    if (shouldRun("22-lut-inline-detail-and-clarity")) {
      const c22T0 = performance.now();
      const lutStagingPath = join(workDir, "swap-rb.cube");
      const lutSize = 5;
      const lutLines = [`TITLE "SwapRB"`, `LUT_3D_SIZE ${lutSize}`];
      for (let b = 0; b < lutSize; b++) {
        for (let g = 0; g < lutSize; g++) {
          for (let r = 0; r < lutSize; r++) {
            const rf = r / (lutSize - 1);
            const gf = g / (lutSize - 1);
            const bf = b / (lutSize - 1);
            // Channel swap (R <-> B) so trilinear lookup output is unmistakably verifiable
            lutLines.push(`${bf.toFixed(6)} ${gf.toFixed(6)} ${rf.toFixed(6)}`);
          }
        }
      }
      await writeFile(lutStagingPath, lutLines.join("\n") + "\n", "utf8");
      const lutAdopted = await host.assets.adoptAsset({ sourcePath: lutStagingPath, sourceName: "swap-rb.cube" });

      const decodeRgb24 = async (file, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const sampleRgb = (buf, w, x, y) => {
        const off = (y * w + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const maxRgbDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

      const lutBase = createNleProject({
        id: "p22-lut",
        name: "22-lut-inline-detail-and-clarity",
        canvas: { width: 640, height: 360 },
      });
      const lutProject = {
        ...lutBase,
        compositions: [{
          ...lutBase.compositions[0],
          picture: {
            ...lutBase.compositions[0].picture,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [mediaItem("c22-src", assets.oracleColrBt601, 0, 1, {
                  frame: { width: 640, height: 360, fit: "fill" },
                })],
              },
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "c22-grade", kind: "adjust",
                  start: sec(0), duration: sec(1), enabled: true,
                  processes: [{
                    id: "c22-p1",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
                    assets: { lut: lutAdopted.reference },
                    parameters: {
                      lut: { amount: 1 },
                      vignette: 0.7,
                      grain: 0.2,
                    },
                  }],
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(lutProject), "utf8");

      const c22PrevSpec = previewCanvas({ width: 640, height: 360 }, "full");
      const c22Comp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: lutProject,
        composition: lutProject.compositions[0].id,
        pictureOnly: true,
      });
      const c22PrevProg = c22Comp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [10],
        canvas: { ...c22PrevSpec, alpha: "opaque" },
      });
      assert(c22PrevProg.document.compositor.canRenderDirectToScreen === true,
        "22-lut-inline-detail-and-clarity: expected direct-to-screen optimization flag");
      const c22PrevCap = await renderRuntime.video.openCapture({
        program: c22PrevProg,
        picture: { alpha: "opaque", matte: c22PrevSpec.background },
      });
      let c22PrevPng;
      try {
        const [png] = await c22PrevCap.captureFrames([0]);
        c22PrevPng = png;
      } finally {
        await c22PrevCap.close();
      }
      const c22PrevPath = join(workDir, "c22-preview-f10.png");
      await writeFile(c22PrevPath, c22PrevPng);
      const c22PrevRgb = await decodeRgb24(c22PrevPath, 0);

      const c22ExpHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/22-lut-inline-detail.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      const c22ExpRes = await awaitDelivery(c22ExpHandle, "22-lut-inline-detail");
      assert((c22ExpRes.execution.timings?.staticReuseFrames ?? 0) === 0,
        `22-lut-inline-detail: grain > 0 should not static-reuse (${c22ExpRes.execution.timings?.staticReuseFrames})`);
      const c22ExpRgb = await decodeRgb24(c22ExpRes.resource.address, 10);

      // Left bar (originally red [220,40,40]) swapped to blue (~[40,40,220]); right bar swapped to red (~[220,80,40])
      const leftCenter = sampleRgb(c22ExpRgb, 640, 110, 180);
      const rightCenter = sampleRgb(c22ExpRgb, 640, 530, 180);
      const topLeftCorner = sampleRgb(c22ExpRgb, 640, 8, 8);
      assert(leftCenter[2] > leftCenter[0] + 100,
        `22-lut-inline-detail: expected R<->B 3D LUT swap on left bar, got ${JSON.stringify(leftCenter)}`);
      assert(rightCenter[0] > rightCenter[2] + 100,
        `22-lut-inline-detail: expected R<->B 3D LUT swap on right bar, got ${JSON.stringify(rightCenter)}`);
      assert(topLeftCorner[2] < leftCenter[2] - 40,
        `22-lut-inline-detail: expected inline vignette darkening at corner, got corner=${JSON.stringify(topLeftCorner)} center=${JSON.stringify(leftCenter)}`);
      const lutPrevDiff = maxRgbDiff(sampleRgb(c22PrevRgb, 640, 110, 180), leftCenter);
      assert(lutPrevDiff <= 12,
        `22-lut-inline-detail: preview vs export mismatch at left center (diff=${lutPrevDiff})`);

      // Sub-check 22b: downsampled clarity + sharpen
      const clarityProject = {
        ...lutProject,
        compositions: [{
          ...lutProject.compositions[0],
          picture: {
            ...lutProject.compositions[0].picture,
            tracks: [
              lutProject.compositions[0].picture.tracks[0],
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "c22-clarity", kind: "adjust",
                  start: sec(0), duration: sec(1), enabled: true,
                  processes: [{
                    id: "c22-p2",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
                    parameters: { clarity: 0.75, sharpen: 0.4, vignette: 0.4 },
                  }],
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(clarityProject), "utf8");
      const clComp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: clarityProject,
        composition: clarityProject.compositions[0].id,
        pictureOnly: true,
      });
      const clPrevProg = clComp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [10],
        canvas: { ...c22PrevSpec, alpha: "opaque" },
      });
      const clPrevCap = await renderRuntime.video.openCapture({
        program: clPrevProg,
        picture: { alpha: "opaque", matte: c22PrevSpec.background },
      });
      let clPrevPng;
      try {
        const [png] = await clPrevCap.captureFrames([0]);
        clPrevPng = png;
      } finally {
        await clPrevCap.close();
      }
      const clPrevPath = join(workDir, "c22-clarity-preview-f10.png");
      await writeFile(clPrevPath, clPrevPng);
      const clPrevRgb = await decodeRgb24(clPrevPath, 0);

      const clExpHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/22-clarity.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      const clExpRes = await awaitDelivery(clExpHandle, "22-clarity");
      const clExpRgb = await decodeRgb24(clExpRes.resource.address, 10);
      const luma709 = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const clP208 = sampleRgb(clPrevRgb, 640, 208, 180), clE208 = sampleRgb(clExpRgb, 640, 208, 180);
      const clP210 = sampleRgb(clPrevRgb, 640, 210, 180), clE210 = sampleRgb(clExpRgb, 640, 210, 180);
      const clP320 = sampleRgb(clPrevRgb, 640, 320, 180), clE320 = sampleRgb(clExpRgb, 640, 320, 180);
      const clarityDiff = Math.max(maxRgbDiff(clP208, clE208), maxRgbDiff(clP320, clE320));
      const clarityLumaDiff = Math.abs(luma709(clP210) - luma709(clE210));
      const clarityEdgeLimit = clExpRes.execution.hardwareEncoder ? 8 : 16;
      assert(clarityDiff <= clarityEdgeLimit && clarityLumaDiff <= (clExpRes.execution.hardwareEncoder ? 4 : 10),
        `22-clarity: preview vs export mismatch on downsampled clarity (rgbDiff=${clarityDiff}/${clarityEdgeLimit} lumaDiff210=${clarityLumaDiff.toFixed(2)} p208=${JSON.stringify(clP208)} e208=${JSON.stringify(clE208)} p320=${JSON.stringify(clP320)} e320=${JSON.stringify(clE320)})`);

      const c22WallMs = Math.round(performance.now() - c22T0);
      console.log(`  PASS 22-lut-inline-detail-and-clarity | 3D LUT L=${JSON.stringify(leftCenter)} R=${JSON.stringify(rightCenter)} corner=${JSON.stringify(topLeftCorner)} | P-E lut=${lutPrevDiff} clarity=${clarityDiff} | ${(c22WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "22-lut-inline-detail-and-clarity",
        frames: 30, wallMs: c22WallMs, fps: c22ExpRes.execution.throughputFps ?? 0,
        capture: c22ExpRes.execution.capture, encoder: c22ExpRes.execution.encoder ?? "webcodecs",
        decMode: c22ExpRes.execution.timings?.decoderMode ?? "-",
        decodeMs: c22ExpRes.execution.timings?.decodeMs ?? 0,
        renderMs: c22ExpRes.execution.timings?.renderMs ?? 0,
        encodeMs: c22ExpRes.execution.timings?.encodeMs ?? 0,
        resets: c22ExpRes.execution.timings?.decoderResets ?? 0,
        surf: c22ExpRes.execution.timings?.peakSurfaces ?? 0,
        leafRast: 0,
        staticReuse: c22ExpRes.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 23: Stage 3 ExecutionPlan & Unified RenderCache
    // (a) Checkpointable sequential backward-scrub parity across preroll limit
    // (b) Multi-slice continuous sequential segment rollout + lossless cached-segment export reuse
    // (c) Straight-alpha heavy subtree cache surviving upper-track edits
    if (shouldRun("23-render-cache-checkpoints-sequential-and-subtree")) {
      const c23T0 = performance.now();
      const cacheScope = projectRenderCacheScope(host);
      const decodeRaw = async (file, frameIndex, pixFmt) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", pixFmt, "pipe:1",
        ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const measureGreenBarWidth = (rgb, w) => {
        let count = 0;
        for (let x = 20; x < 620; x++) {
          const off = (180 * w + x) * 3;
          if (rgb[off + 1] > 140 && rgb[off] < 80) count += 1;
        }
        return count;
      };

      // 23a. Checkpointable sequential backward scrub (preroll=2f, scrub 0 -> 15 -> 30 -> 45 -> 59 -> 47 -> 17)
      const cpBase = createNleProject({
        id: "p23a-cp",
        name: "23a-checkpoint-scrub",
        canvas: { width: 640, height: 360 },
      });
      const cpProject = {
        ...cpBase,
        compositions: [{
          ...cpBase.compositions[0],
          picture: {
            ...cpBase.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [{
                id: "c23-cp", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "sequential-checkpoint" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: {},
                picture: { frame: { width: 600, height: 120, fit: "fill" }, transform: { x: 20, y: 120 } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(cpProject), "utf8");
      const cpComp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: cpProject,
        composition: cpProject.compositions[0].id,
        pictureOnly: true,
      });
      const cpProg = cpComp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, alpha: "opaque" },
      });
      const cpCap = await renderRuntime.video.openCapture({
        program: cpProg,
        picture: { alpha: "opaque", matte: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
      });
      const scrubOrder = [0, 15, 30, 45, 59, 47, 17];
      const scrubWidths = [];
      try {
        const pngs = await cpCap.captureFrames(scrubOrder);
        for (let i = 0; i < scrubOrder.length; i++) {
          const fIdx = scrubOrder[i];
          const pPath = join(workDir, `c23a-f${fIdx}.png`);
          await writeFile(pPath, pngs[i]);
          const rgb = await decodeRaw(pPath, 0, "rgb24");
          const width = measureGreenBarWidth(rgb, 640);
          const expected = (fIdx + 1) * 4;
          assert(Math.abs(width - expected) <= 2,
            `23a-checkpoint-scrub f${fIdx}: expected bar width ${expected}px, got ${width}px`);
          scrubWidths.push(width);
        }
      } finally {
        await cpCap.close();
      }

      // 23b. 150-frame (5s) sequential multi-slice rollout + 100% cached-segment export reuse
      const rollBase = createNleProject({
        id: "p23b-rollout",
        name: "23b-sequential-rollout-and-reuse",
        canvas: { width: 640, height: 360 },
      });
      const rollProject = {
        ...rollBase,
        compositions: [{
          ...rollBase.compositions[0],
          picture: {
            ...rollBase.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [{
                id: "c23-roll", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "sequential-checkpoint" },
                start: sec(0), duration: sec(5), enabled: true, sourceTime: linearMap(5, 1),
                parameters: {},
                picture: { frame: { width: 600, height: 120, fit: "fill" }, transform: { x: 20, y: 120 } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(rollProject), "utf8");
      const rollComp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: rollProject,
        composition: rollProject.compositions[0].id,
        pictureOnly: true,
      });
      const rollSegPlan = rollComp.planSegments({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        quality: "standard",
      });
      assert(rollSegPlan.segments.length === 2 && rollSegPlan.segments.every(s => s.hasSequential),
        `23b-sequential-rollout: expected 2 sequential sub-segments, got ${rollSegPlan.segments.length}`);
      const [seg0, seg1] = rollSegPlan.segments;
      await renderRuntime.segmentStore.renderImmediate({
        scope: cacheScope,
        signature: seg0.signature,
        kind: "video",
        width: 640,
        height: 360,
        frameCount: 150,
        frameRate: { numerator: 30, denominator: 1 },
        quality: "standard",
        spanKey: seg0.spanKey,
        slices: rollSegPlan.segments.map(s => ({
          signature: s.signature,
          startFrame: s.startFrame,
          frameCount: s.frameCount,
        })),
        compileProgram: async () => rollComp.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          frames: Array.from({ length: 150 }, (_, idx) => idx),
          canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        }),
      });
      const hit0 = await renderRuntime.segmentStore.lookup(cacheScope, seg0.signature);
      const hit1 = await renderRuntime.segmentStore.lookup(cacheScope, seg1.signature);
      assert(hit0 !== undefined && hit1 !== undefined,
        "23b-sequential-rollout: expected both slices committed to RenderCache");
      const seg1F0Rgb = await decodeRaw(hit1.resource.address, 0, "rgb24");
      const seg1F0Width = measureGreenBarWidth(seg1F0Rgb, 640);
      assert(Math.abs(seg1F0Width - (120 + 1) * 4) <= 3,
        `23b-sequential-rollout: slice boundary discontinuity at global f120 (expected ~484px, got ${seg1F0Width}px)`);

      const rollExpHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/23b-reused-cached.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
        },
      });
      const rollExpRes = await awaitDelivery(rollExpHandle, "23b-reused-cached");
      assert((rollExpRes.execution.timings?.cachedSegmentFrames ?? 0) === 150,
        `23b-reused-cached: expected 150 cachedSegmentFrames, got ${rollExpRes.execution.timings?.cachedSegmentFrames}`);
      const rollProbe = await probeMedia(rollExpRes.resource.address);
      assert(Number(rollProbe.video?.nb_read_frames) === 150,
        `23b-reused-cached: expected 150 frames, got ${rollProbe.video?.nb_read_frames}`);
      const rollExpF120Width = measureGreenBarWidth(await decodeRaw(rollExpRes.resource.address, 120, "rgb24"), 640);
      const rollExpF149Width = measureGreenBarWidth(await decodeRaw(rollExpRes.resource.address, 149, "rgb24"), 640);
      assert(Math.abs(rollExpF120Width - 484) <= 3 && Math.abs(rollExpF149Width - 600) <= 3,
        `23b-reused-cached: unexpected spliced bar widths f120=${rollExpF120Width} f149=${rollExpF149Width}`);

      // 23c. Heavy straight-alpha subtree cache surviving an upper-track overlay edit
      const canvasNodeEntry = Object.entries(cpProg.document.compositor.nodes)
        .find(([, node]) => node.kind === "canvas-leaf");
      assert(canvasNodeEntry !== undefined, "23c-subtree-cache: missing canvas-leaf node");
      const [canvasNodeId] = canvasNodeEntry;
      const warmBeforeSubtree = renderRuntime.warmWorkerStats();
      const subtreeHit = await renderRuntime.segmentStore.cacheSubtree(cacheScope, cpProg, canvasNodeId);
      const warmAfterSubtree = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBeforeSubtree, warmAfterSubtree, 1, "23c-subtree-cache");
      assert(subtreeHit.frameCount === 60
        && subtreeHit.interpretation.picture.alphaMode === "straight"
        && subtreeHit.packedAlpha === "vertical-stack"
        && subtreeHit.resource.mediaType === "video/mp4",
        `23c-subtree-cache: unexpected cached subtree metadata ${JSON.stringify(subtreeHit)}`);

      const editedProject = {
        ...cpProject,
        compositions: [{
          ...cpProject.compositions[0],
          picture: {
            ...cpProject.compositions[0].picture,
            tracks: [
              cpProject.compositions[0].picture.tracks[0],
              {
                id: "v2", kind: "picture", enabled: true,
                items: [mediaItem("c23-upper", assets.overlayPng, 0, 2, {
                  frame: { width: 180, height: 80, fit: "fill" }, transform: { x: 420, y: 20 },
                })],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(editedProject), "utf8");
      const subExpHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/23c-subtree-reused.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
        },
      });
      const subExpRes = await awaitDelivery(subExpHandle, "23c-subtree-reused");
      assert((subExpRes.execution.timings?.subtreeCacheHits ?? 0) >= 1,
        `23c-subtree-reused: expected subtreeCacheHits >= 1, got ${subExpRes.execution.timings?.subtreeCacheHits}`);
      assert((subExpRes.execution.timings?.cachedSegmentFrames ?? 0) === 0,
        `23c-subtree-reused: upper-track edit should invalidate full segment cache, got ${subExpRes.execution.timings?.cachedSegmentFrames}`);
      const subExpF47Rgb = await decodeRaw(subExpRes.resource.address, 47, "rgb24");
      const subExpF47Width = measureGreenBarWidth(subExpF47Rgb, 640);
      assert(Math.abs(subExpF47Width - (47 + 1) * 4) <= 3,
        `23c-subtree-reused: expected cached subtree bar width ~192px at f47, got ${subExpF47Width}px`);
      const upperOff = (60 * 640 + 510) * 3;
      const upperLuma = subExpF47Rgb[upperOff] + subExpF47Rgb[upperOff + 1] + subExpF47Rgb[upperOff + 2];
      assert(upperLuma > 60,
        `23c-subtree-reused: expected upper overlay composited above cached subtree, got rgb=[${subExpF47Rgb[upperOff]},${subExpF47Rgb[upperOff + 1]},${subExpF47Rgb[upperOff + 2]}]`);

      const c23WallMs = Math.round(performance.now() - c23T0);
      console.log(`  PASS 23-render-cache-checkpoints-sequential-and-subtree | scrub=${JSON.stringify(scrubWidths)} | rollout f120=${seg1F0Width}px | cachedSeg=150f | subtreeHits=${subExpRes.execution.timings?.subtreeCacheHits} f47=${subExpF47Width}px | ${(c23WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "23-render-cache-checkpoints-sequential-and-subtree",
        frames: 210, wallMs: c23WallMs, fps: rollExpRes.execution.throughputFps ?? 0,
        capture: rollExpRes.execution.capture, encoder: "cache+webcodecs",
        decMode: subExpRes.execution.timings?.decoderMode ?? "-",
        decodeMs: subExpRes.execution.timings?.decodeMs ?? 0,
        renderMs: subExpRes.execution.timings?.renderMs ?? 0,
        encodeMs: subExpRes.execution.timings?.encodeMs ?? 0,
        resets: subExpRes.execution.timings?.decoderResets ?? 0,
        surf: subExpRes.execution.timings?.peakSurfaces ?? 0,
        leafRast: 0,
        staticReuse: 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 24: Stage 3 Smart Render (-c:v copy rough-cut pass-through) & Multi-Worker Parallel WebCodecs Concat
    if (shouldRun("24-parallel-webcodecs-and-smart-render")) {
      const c24T0 = performance.now();
      const decodeRgb24 = async (file, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const meanAbsRgbDiff = (a, b) => {
        let sum = 0;
        const n = Math.min(a.length, b.length);
        for (let i = 0; i < n; i += 1) sum += Math.abs(a[i] - b[i]);
        return sum / Math.max(1, n);
      };

      // 24a. Reordered 2-clip IDR-aligned H.264 rough-cut: [2s..3s) then [0s..2s) of classicAv (-g 60) + audio
      const roughBase = createNleProject({
        id: "p24a-smart-render",
        name: "24a-smart-render-rough-cut",
        canvas: { width: 1280, height: 720 },
      });
      const roughProject = {
        ...roughBase,
        compositions: [{
          ...roughBase.compositions[0],
          picture: {
            ...roughBase.compositions[0].picture,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [
                  mediaItem("c24-cut1", assets.classicAv, 0, 1, { sourceStart: 2 }),
                  mediaItem("c24-cut2", assets.classicAv, 1, 2, { sourceStart: 0 }),
                ],
              },
            ],
          },
          audio: {
            tracks: [
              {
                kind: "audio", id: "a1", enabled: true,
                items: [
                  audioMediaItem("c24-acut1", assets.classicAv, 0, 1, { sourceStart: 2 }),
                  audioMediaItem("c24-acut2", assets.classicAv, 1, 2, { sourceStart: 0 }),
                ],
              },
            ],
            buses: [],
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(roughProject), "utf8");

      const smartHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/24a-smart-copy.mp4",
        profile: {
          picture: {
            width: 1280, height: 720,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const smartRes = await awaitDelivery(smartHandle, "24a-smart-copy");
      assert(smartRes.execution.capture === "stream-copy" && smartRes.execution.encoder === "stream-copy",
        `24a-smart-copy: expected stream-copy, got capture=${smartRes.execution.capture} encoder=${smartRes.execution.encoder}`);
      assert((smartRes.execution.timings?.passthroughFrames ?? 0) === 90,
        `24a-smart-copy: expected passthroughFrames=90, got ${smartRes.execution.timings?.passthroughFrames}`);
      const smartProbe = await probeMedia(smartRes.resource.address);
      assert(Number(smartProbe.video?.nb_read_frames) === 90 && smartProbe.audio !== undefined,
        `24a-smart-copy: invalid stream ${JSON.stringify(smartProbe)}`);

      // Reference GPU re-encode with smartRender: false -> verify exact pixel parity across the cut boundary
      const refHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/24a-gpu-ref.mp4",
        profile: {
          picture: {
            width: 1280, height: 720,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
            smartRender: false,
          },
        },
      });
      const refRes = await awaitDelivery(refHandle, "24a-gpu-ref");
      assert(refRes.execution.capture === "webcodecs",
        `24a-gpu-ref: expected webcodecs when smartRender=false, got ${refRes.execution.capture}`);
      let maxRoughMad = 0;
      for (const fIdx of [0, 15, 29, 30, 60, 89]) {
        const [a, b] = await Promise.all([
          decodeRgb24(smartRes.resource.address, fIdx),
          decodeRgb24(refRes.resource.address, fIdx),
        ]);
        const mad = meanAbsRgbDiff(a, b);
        if (mad > maxRoughMad) maxRoughMad = mad;
        assert(mad < 6, `24a-smart-copy vs gpu-ref mismatch at f${fIdx}: MAD=${mad.toFixed(2)}`);
      }

      // 24b. 180-frame (6s) parallelizable GPU timeline -> automatic 2-worker parallel WebCodecs + lossless concat
      const parBase = createNleProject({
        id: "p24b-parallel",
        name: "24b-parallel-webcodecs",
        canvas: { width: 640, height: 360 },
      });
      const parProject = {
        ...parBase,
        compositions: [{
          ...parBase.compositions[0],
          picture: {
            ...parBase.compositions[0].picture,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [
                  mediaItem("c24-p1", assets.classicAv, 0, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c24-p2", assets.classicAv, 3, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                ],
              },
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "c24-grade", kind: "adjust",
                  start: sec(0), duration: sec(6), enabled: true,
                  processes: [{
                    id: "c24-p1",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
                    parameters: { exposure: 0.2, contrast: 0.1 },
                  }],
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(parProject), "utf8");
      const parHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/24b-parallel-180f.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
        },
      });
      const parRes = await awaitDelivery(parHandle, "24b-parallel-180f");
      assert(parRes.execution.capture === "webcodecs",
        `24b-parallel-180f: expected webcodecs capture, got ${parRes.execution.capture}`);
      const workersUsed = parRes.execution.timings?.parallelWorkers ?? 1;
      if (process.platform === "darwin" && process.arch === "arm64") {
        const expectedBudget = parallelExportBudget({
          client: localRenderClientProfile(parRes.execution.gpuRenderer === undefined ? undefined : {
            vendor: "",
            renderer: parRes.execution.gpuRenderer,
            hardwareAccelerated: parRes.execution.hardwareGpu ?? true,
          }),
          canvasPixels: 640 * 360,
        });
        const expectedWorkers = Math.min(expectedBudget, 3);
        assert(workersUsed === expectedWorkers,
          `24b-parallel-180f: expected parallelWorkers=${expectedWorkers} on Apple Silicon (budget=${expectedBudget}), got ${workersUsed}`);
      }
      const parProbe = await probeMedia(parRes.resource.address);
      assert(Number(parProbe.video?.nb_read_frames) === 180,
        `24b-parallel-180f: expected 180 frames, got ${parProbe.video?.nb_read_frames}`);
      assert(parProbe.video?.color_space === "bt709" && parProbe.video?.color_range === "tv",
        `24b-parallel-180f: expected bt709 tv metadata, got ${parProbe.video?.color_space}/${parProbe.video?.color_range}`);
      const parStats = await probeSignalStats(parRes.resource.address);
      assert(parStats.frameCount === 180 && parStats.minYavg >= 18 && parStats.maxYdif > 0.2,
        `24b-parallel-180f: invalid signalstats ${JSON.stringify(parStats)}`);

      // 24c. Partial cache hit (first 60f cached) + long uncached parallelizable gap (180f) -> parallel work-stealing + lossless splice
      const partialBase = createNleProject({
        id: "p24c-partial-cache-parallel",
        name: "24c-partial-cache-parallel",
        canvas: { width: 640, height: 360 },
      });
      const partialProject = {
        ...partialBase,
        compositions: [{
          ...partialBase.compositions[0],
          picture: {
            ...partialBase.compositions[0].picture,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [
                  mediaItem("c24c-1", assets.classicAv, 0, 2, { frame: { width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c24c-2", assets.classicAv, 2, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c24c-3", assets.classicAv, 5, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                ],
              },
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "c24c-grade", kind: "adjust",
                  start: sec(0), duration: sec(8), enabled: true,
                  processes: [{
                    id: "c24c-p1",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
                    parameters: { exposure: 0.15, contrast: 0.08 },
                  }],
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [
                audioMediaItem("c24c-a1", assets.classicAv, 0, 3),
                audioMediaItem("c24c-a2", assets.classicAv, 3, 3),
                audioMediaItem("c24c-a3", assets.classicAv, 6, 2),
              ],
            }],
            buses: [],
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(partialProject), "utf8");
      const partialComp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: partialProject,
        composition: partialProject.compositions[0].id,
      });
      const partialPlan = partialComp.planSegments({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        quality: "standard",
      });
      const firstPartialSeg = partialPlan.segments[0];
      assert(firstPartialSeg !== undefined && firstPartialSeg.startFrame === 0 && firstPartialSeg.frameCount > 0 && firstPartialSeg.frameCount <= 60,
        `24c-partial-cache-parallel: expected first segment <= 60f, got ${JSON.stringify(firstPartialSeg)}`);
      const partialScope = projectRenderCacheScope(host);
      await renderRuntime.segmentStore.renderImmediate({
        scope: partialScope,
        signature: firstPartialSeg.signature,
        kind: firstPartialSeg.kind === "still" ? "still" : "video",
        width: 640,
        height: 360,
        frameCount: firstPartialSeg.frameCount,
        frameRate: { numerator: 30, denominator: 1 },
        quality: "standard",
        compileProgram: async () => partialComp.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          frames: Array.from({ length: firstPartialSeg.frameCount }, (_, i) => firstPartialSeg.startFrame + i),
          canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        }),
      });
      const partialHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/24c-partial-cache-parallel.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const partialRes = await awaitDelivery(partialHandle, "24c-partial-cache-parallel");
      assert(partialRes.execution.capture === "webcodecs",
        `24c-partial-cache-parallel: expected webcodecs capture, got ${partialRes.execution.capture}`);
      assert((partialRes.execution.timings?.cachedSegmentFrames ?? 0) === firstPartialSeg.frameCount,
        `24c-partial-cache-parallel: expected cachedSegmentFrames=${firstPartialSeg.frameCount}, got ${partialRes.execution.timings?.cachedSegmentFrames}`);
      const partialWorkers = partialRes.execution.timings?.parallelWorkers ?? 1;
      if (process.platform === "darwin" && process.arch === "arm64") {
        const expectedBudget = parallelExportBudget({
          client: localRenderClientProfile(partialRes.execution.gpuRenderer === undefined ? undefined : {
            vendor: "",
            renderer: partialRes.execution.gpuRenderer,
            hardwareAccelerated: partialRes.execution.hardwareGpu ?? true,
          }),
          canvasPixels: 640 * 360,
        });
        const expectedWorkers = Math.min(expectedBudget, 3);
        assert(partialWorkers === expectedWorkers,
          `24c-partial-cache-parallel: expected parallelWorkers=${expectedWorkers} on uncached 180f gap (budget=${expectedBudget}), got ${partialWorkers}`);
      }
      const partialProbe = await probeMedia(partialRes.resource.address);
      assert(Number(partialProbe.video?.nb_read_frames) === 240 && partialProbe.audio !== undefined,
        `24c-partial-cache-parallel: expected 240f + audio, got ${JSON.stringify(partialProbe)}`);
      assert(partialProbe.video?.color_space === "bt709" && partialProbe.video?.color_range === "tv",
        `24c-partial-cache-parallel: expected bt709 tv metadata, got ${partialProbe.video?.color_space}/${partialProbe.video?.color_range}`);
      const partialStats = await probeSignalStats(partialRes.resource.address);
      assert(partialStats.frameCount === 240 && partialStats.minYavg >= 18 && partialStats.maxYdif > 0.2,
        `24c-partial-cache-parallel: invalid signalstats ${JSON.stringify(partialStats)}`);

      // 24d. 180-frame (6s) parallel raw-rgba ProRes 4444 straight-alpha MOV + single-pass audio concat
      const parAlphaBase = createNleProject({
        id: "p24d-parallel-prores-alpha",
        name: "24d-parallel-prores-alpha",
        canvas: { width: 640, height: 360 },
      });
      const parAlphaProject = {
        ...parAlphaBase,
        compositions: [{
          ...parAlphaBase.compositions[0],
          picture: {
            ...parAlphaBase.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [
                mediaItem("c24d-1", assets.classicAv, 0, 3, { frame: { width: 480, height: 270, fit: "fill" }, transform: { x: 80, y: 45 } }),
                mediaItem("c24d-2", assets.classicAv, 3, 3, { frame: { width: 480, height: 270, fit: "fill" }, transform: { x: 80, y: 45 } }),
              ],
            }],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [
                audioMediaItem("c24d-a1", assets.classicAv, 0, 3),
                audioMediaItem("c24d-a2", assets.classicAv, 3, 3),
              ],
            }],
            buses: [],
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(parAlphaProject), "utf8");
      const parAlphaHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/24d-parallel-prores4444.mov",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: "#000000",
            quality: "draft",
            alpha: "straight",
            format: "mov-prores4444",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const parAlphaRes = await awaitDelivery(parAlphaHandle, "24d-parallel-prores-alpha");
      assert(parAlphaRes.execution.capture === "frame-buffer" && parAlphaRes.execution.encoder === "prores_ks",
        `24d-parallel-prores-alpha: expected frame-buffer/prores_ks, got ${parAlphaRes.execution.capture}/${parAlphaRes.execution.encoder}`);
      const parAlphaWorkers = parAlphaRes.execution.timings?.parallelWorkers ?? 1;
      if (process.platform === "darwin" && process.arch === "arm64") {
        const expectedBudget = parallelExportBudget({
          client: localRenderClientProfile(parAlphaRes.execution.gpuRenderer === undefined ? undefined : {
            vendor: "",
            renderer: parAlphaRes.execution.gpuRenderer,
            hardwareAccelerated: parAlphaRes.execution.hardwareGpu ?? true,
          }),
          canvasPixels: 640 * 360,
        });
        const expectedWorkers = Math.min(expectedBudget, 3);
        assert(parAlphaWorkers === expectedWorkers,
          `24d-parallel-prores-alpha: expected parallelWorkers=${expectedWorkers} on Apple Silicon (budget=${expectedBudget}), got ${parAlphaWorkers}`);
      }
      const parAlphaProbe = await probeMedia(parAlphaRes.resource.address);
      assert(Number(parAlphaProbe.video?.nb_read_frames) === 180 && parAlphaProbe.video?.profile === "4444"
        && String(parAlphaProbe.video?.pix_fmt).startsWith("yuva") && parAlphaProbe.audio?.codec_name === "pcm_s24le",
        `24d-parallel-prores-alpha: invalid stream ${JSON.stringify(parAlphaProbe)}`);
      const parAlphaStats = await probeAlphaStats(parAlphaRes.resource.address);
      assert(parAlphaStats.minAlpha === 0 && parAlphaStats.maxAlpha === 255
        && parAlphaStats.transparentPixels > 80_000 && parAlphaStats.opaquePixels > 100_000,
        `24d-parallel-prores-alpha: unexpected alpha stats ${JSON.stringify(parAlphaStats)}`);

      const c24WallMs = Math.round(performance.now() - c24T0);
      console.log(`  PASS 24-parallel-webcodecs-and-smart-render | smartCopy=90f (${smartRes.execution.throughputFps} fps, maxMAD=${maxRoughMad.toFixed(2)}) | parallel=180f (${parRes.execution.throughputFps} fps, workers=${workersUsed}) | partialCacheParallel=240f (cached=${firstPartialSeg.frameCount}f, workers=${partialWorkers}, ${partialRes.execution.throughputFps} fps) | parallelProResAlpha=180f (workers=${parAlphaWorkers}, ${parAlphaRes.execution.throughputFps} fps) | ${(c24WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "24-parallel-webcodecs-and-smart-render",
        frames: 690, wallMs: c24WallMs, fps: partialRes.execution.throughputFps ?? 0,
        capture: partialRes.execution.capture, encoder: `copy+cache+wc/pr(${partialWorkers}w)`,
        decMode: partialRes.execution.timings?.decoderMode ?? "-",
        decodeMs: partialRes.execution.timings?.decodeMs ?? 0,
        renderMs: partialRes.execution.timings?.renderMs ?? 0,
        encodeMs: partialRes.execution.timings?.encodeMs ?? 0,
        resets: partialRes.execution.timings?.decoderResets ?? 0,
        surf: partialRes.execution.timings?.peakSurfaces ?? 0,
        leafRast: 0,
        staticReuse: 0,
        minYavg: partialStats.minYavg, maxYdif: partialStats.maxYdif,
      });
    }

    // Case 25: Track/item `enabled` selects active programme membership (no disabled tail padding,
    // disabled transition participants bypass cleanly, nested compositions with disabled tracks stay valid)
    if (shouldRun("25-enabled-programme-bounds")) {
      const c25T0 = performance.now();
      const base25 = createNleProject({
        id: "p25-enabled-bounds",
        name: "25-enabled-programme-bounds",
        canvas: { width: 640, height: 360 },
      });
      const proj25 = {
        ...base25,
        compositions: [
          {
            id: base25.compositions[0].id,
            name: base25.compositions[0].name,
            picture: {
              canvas: { width: 640, height: 360 },
              tracks: [
                {
                  id: "v1", kind: "picture", enabled: true,
                  items: [
                    mediaItem("c25-active", assets.classicAv, 0, 1, { frame: { width: 640, height: 360, fit: "fill" } }),
                    { ...mediaItem("c25-disabled-tail", assets.classicAv, 1, 2, { frame: { width: 640, height: 360, fit: "fill" } }), enabled: false },
                  ],
                },
                {
                  id: "v-nested", kind: "picture", enabled: true,
                  items: [{
                    id: "c25-nested-off", kind: "present", source: "composition", composition: "c25-sub-off",
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    picture: { frame: { width: 320, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "v-disabled-track", kind: "picture", enabled: false,
                  items: [
                    mediaItem("c25-track-off", assets.classicAv, 0, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                  ],
                },
              ],
              transitions: [{
                id: "c25-xfade", outgoing: "c25-active", incoming: "c25-disabled-tail",
                duration: sec(1, 2),
                operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
                parameters: {},
              }],
            },
            audio: {
              tracks: [
                {
                  kind: "audio", id: "a-disabled-track", enabled: false,
                  items: [
                    audioMediaItem("c25-audio-off", assets.classicAv, 0, 3),
                  ],
                },
              ],
              buses: [],
              crossfades: [],
            },
            groups: [],
          },
          {
            id: "c25-sub-off", name: "Sub Disabled",
            picture: {
              canvas: { width: 640, height: 360 },
              tracks: [{
                id: "sub-v1", kind: "picture", enabled: false,
                items: [
                  mediaItem("c25-sub-clip", assets.classicAv, 0, 2, { frame: { width: 640, height: 360, fit: "fill" } }),
                ],
              }],
              transitions: [],
            },
            audio: { tracks: [], buses: [], crossfades: [] },
            groups: [],
          },
        ],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj25), "utf8");
      const h25 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/25-enabled-bounds.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
          audio: { sampleRate: 48_000, channels: 2 },
        },
      });
      const res25 = await awaitDelivery(h25, "25-enabled-programme-bounds");
      const probe25 = await probeMedia(res25.resource.address);
      assert(Number(probe25.video?.nb_read_frames) === 30,
        `25-enabled-programme-bounds: expected 30 active frames (disabled 3s tracks/items must not extend programme), got ${probe25.video?.nb_read_frames}`);
      assert(probe25.audio === undefined,
        `25-enabled-programme-bounds: expected no audio stream when audio track is disabled, got ${JSON.stringify(probe25.audio)}`);
      const stats25 = await probeSignalStats(res25.resource.address);
      assert(stats25.frameCount === 30 && stats25.minYavg >= 18 && stats25.maxYdif > 0.2,
        `25-enabled-programme-bounds: invalid signalstats ${JSON.stringify(stats25)}`);
      const c25WallMs = Math.round(performance.now() - c25T0);
      console.log(`  PASS 25-enabled-programme-bounds | 30f (disabled 3s tracks excluded, audio=none) | Yavg>=${stats25.minYavg} | ${(c25WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "25-enabled-programme-bounds",
        frames: 30, wallMs: c25WallMs, fps: res25.execution.throughputFps ?? 0,
        capture: res25.execution.capture, encoder: res25.execution.encoder ?? "webcodecs",
        decMode: res25.execution.timings?.decoderMode ?? "-",
        decodeMs: res25.execution.timings?.decodeMs ?? 0,
        renderMs: res25.execution.timings?.renderMs ?? 0,
        encodeMs: res25.execution.timings?.encodeMs ?? 0,
        resets: res25.execution.timings?.decoderResets ?? 0,
        surf: res25.execution.timings?.peakSurfaces ?? 0,
        leafRast: 0,
        staticReuse: res25.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats25.minYavg, maxYdif: stats25.maxYdif,
      });
    }

    // Case 26: Complete blend-mode channels (HSL color/luminosity + source-atop clipping +
    // stencil-alpha multi-layer cutout + silhouette-alpha punch-out + nested composition isolation + Preview/Export parity)
    if (shouldRun("26-blend-modes-hsl-clipping-stencil")) {
      const c26T0 = performance.now();
      const shapeItem = (id, color, x, y, width, height, opts = {}) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start: sec(0),
        duration: sec(1),
        enabled: true,
        sourceTime: linearMap(1, 1),
        parameters: {
          kind: opts.kind ?? "rectangle",
          fill: { color, opacity: 1 },
          stroke: { color: "#000000", width: 0 },
        },
        picture: {
          frame: { width, height, fit: "fill" },
          ...(x === 0 && y === 0 ? {} : { transform: { x, y } }),
          ...(opts.blendMode === undefined ? {} : { blendMode: opts.blendMode }),
          ...(opts.opacity === undefined ? {} : { opacity: opts.opacity }),
        },
      });
      const nestedItem = (id, compositionId, x, y, width, height) => ({
        id,
        kind: "present",
        source: "composition",
        composition: compositionId,
        start: sec(0),
        duration: sec(1),
        enabled: true,
        sourceTime: linearMap(1, 1),
        picture: {
          frame: { width, height, fit: "fill" },
          ...(x === 0 && y === 0 ? {} : { transform: { x, y } }),
        },
      });
      const base26 = createNleProject({
        id: "p26-blend-modes",
        name: "26-blend-modes-hsl-clipping-stencil",
        canvas: { width: 640, height: 360 },
      });
      const proj26 = {
        ...base26,
        compositions: [
          {
            ...base26.compositions[0],
            picture: {
              ...base26.compositions[0].picture,
              tracks: [
                // Global blue backdrop (#103080) verifies nested composition group isolation
                {
                  id: "v-bg", kind: "picture", enabled: true,
                  items: [shapeItem("c26-bg", "#103080", 0, 0, 640, 360)],
                },
                // Top-left: nested source-atop clipping mask
                {
                  id: "v-tl", kind: "picture", enabled: true,
                  items: [nestedItem("c26-tl", "c26-atop", 0, 0, 320, 180)],
                },
                // Top-right: nested stencil-alpha cutting two layers at once
                {
                  id: "v-tr", kind: "picture", enabled: true,
                  items: [nestedItem("c26-tr", "c26-stencil", 320, 0, 320, 180)],
                },
                // Bottom-left: nested silhouette-alpha punching a transparent hole
                {
                  id: "v-bl", kind: "picture", enabled: true,
                  items: [nestedItem("c26-bl", "c26-silhouette", 0, 180, 320, 180)],
                },
                // Bottom-right left half: HSL color blend (red hue/sat on mid-gray luma)
                {
                  id: "v-br-l-base", kind: "picture", enabled: true,
                  items: [shapeItem("c26-hsl-c-base", "#808080", 320, 180, 160, 180)],
                },
                {
                  id: "v-br-l-top", kind: "picture", enabled: true,
                  items: [shapeItem("c26-hsl-c-top", "#ff0000", 320, 180, 160, 180, { blendMode: "color" })],
                },
                // Bottom-right right half: HSL luminosity blend (bright neutral luma on dark red)
                {
                  id: "v-br-r-base", kind: "picture", enabled: true,
                  items: [shapeItem("c26-hsl-l-base", "#661010", 480, 180, 160, 180)],
                },
                {
                  id: "v-br-r-top", kind: "picture", enabled: true,
                  items: [shapeItem("c26-hsl-l-top", "#dcdcdc", 480, 180, 160, 180, { blendMode: "luminosity" })],
                },
              ],
            },
          },
          {
            id: "c26-atop", name: "Source Atop Clipping",
            picture: {
              canvas: { width: 320, height: 180 },
              tracks: [
                { id: "atop-base", kind: "picture", enabled: true, items: [shapeItem("c26-atop-mask", "#ffffff", 60, 40, 200, 100)] },
                { id: "atop-fill", kind: "picture", enabled: true, items: [shapeItem("c26-atop-red", "#ff2020", 0, 0, 320, 180, { blendMode: "source-atop" })] },
              ],
              transitions: [],
            },
            audio: { tracks: [], buses: [], crossfades: [] },
            groups: [],
          },
          {
            id: "c26-stencil", name: "Stencil Alpha Multi-Layer",
            picture: {
              canvas: { width: 320, height: 180 },
              tracks: [
                { id: "st-l1", kind: "picture", enabled: true, items: [shapeItem("c26-st-green", "#10e030", 0, 0, 160, 180)] },
                { id: "st-l2", kind: "picture", enabled: true, items: [shapeItem("c26-st-yellow", "#f0e010", 160, 0, 160, 180)] },
                { id: "st-cut", kind: "picture", enabled: true, items: [shapeItem("c26-st-box", "#ffffff", 60, 40, 200, 100, { blendMode: "stencil-alpha" })] },
              ],
              transitions: [],
            },
            audio: { tracks: [], buses: [], crossfades: [] },
            groups: [],
          },
          {
            id: "c26-silhouette", name: "Silhouette Alpha Punchout",
            picture: {
              canvas: { width: 320, height: 180 },
              tracks: [
                { id: "sil-base", kind: "picture", enabled: true, items: [shapeItem("c26-sil-mag", "#e020d0", 0, 0, 320, 180)] },
                { id: "sil-hole", kind: "picture", enabled: true, items: [shapeItem("c26-sil-cut", "#ffffff", 80, 40, 160, 100, { blendMode: "silhouette-alpha" })] },
              ],
              transitions: [],
            },
            audio: { tracks: [], buses: [], crossfades: [] },
            groups: [],
          },
        ],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj26), "utf8");

      const decodeRawRgb = async (file, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const pxAt = (buf, x, y) => {
        const off = (y * 640 + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const rgbDist = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

      // Preview capture at frame 15
      const comp26 = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj26, composition: proj26.compositions[0].id, pictureOnly: true,
      });
      const prevProg26 = comp26.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [15],
        canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, alpha: "opaque" },
      });
      const prevCap26 = await renderRuntime.video.openCapture({
        program: prevProg26,
        picture: { alpha: "opaque", matte: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
      });
      let prevPng26;
      try {
        [prevPng26] = await prevCap26.captureFrames([0]);
      } finally {
        await prevCap26.close();
      }
      const prevPath26 = join(workDir, "c26-preview-f15.png");
      await writeFile(prevPath26, prevPng26);
      const prevRgb26 = await decodeRawRgb(prevPath26, 0);

      // Export MP4
      const h26 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/26-blend-modes.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      const res26 = await awaitDelivery(h26, "26-blend-modes-hsl-clipping-stencil");
      const probe26 = await probeMedia(res26.resource.address);
      assert(Number(probe26.video?.nb_read_frames) === 30,
        `26-blend-modes: expected 30 frames, got ${probe26.video?.nb_read_frames}`);
      const expRgb26 = await decodeRawRgb(res26.resource.address, 15);

      // Verify exact spatial regions & isolation
      const atopInside = pxAt(expRgb26, 160, 90);
      const atopOutside = pxAt(expRgb26, 20, 20);
      const stGreen = pxAt(expRgb26, 420, 90);
      const stYellow = pxAt(expRgb26, 540, 90);
      const stOutside = pxAt(expRgb26, 340, 20);
      const silEdge = pxAt(expRgb26, 30, 210);
      const silHole = pxAt(expRgb26, 160, 270);
      const hslColor = pxAt(expRgb26, 400, 270);
      const hslLuma = pxAt(expRgb26, 560, 270);

      assert(atopInside[0] > 210 && atopInside[1] < 50 && atopInside[2] < 50,
        `26-blend-modes source-atop inside expected red, got ${JSON.stringify(atopInside)}`);
      assert(atopOutside[2] > 100 && atopOutside[0] < 40 && atopOutside[1] < 70,
        `26-blend-modes source-atop outside expected isolated blue bg, got ${JSON.stringify(atopOutside)}`);
      assert(stGreen[1] > 180 && stGreen[0] < 50,
        `26-blend-modes stencil-alpha left expected green, got ${JSON.stringify(stGreen)}`);
      assert(stYellow[0] > 200 && stYellow[1] > 180 && stYellow[2] < 50,
        `26-blend-modes stencil-alpha right expected yellow, got ${JSON.stringify(stYellow)}`);
      assert(stOutside[2] > 100 && stOutside[0] < 40 && stOutside[1] < 70,
        `26-blend-modes stencil-alpha outside expected isolated blue bg, got ${JSON.stringify(stOutside)}`);
      assert(silEdge[0] > 180 && silEdge[2] > 160 && silEdge[1] < 60,
        `26-blend-modes silhouette-alpha outside hole expected magenta, got ${JSON.stringify(silEdge)}`);
      assert(silHole[2] > 100 && silHole[0] < 40 && silHole[1] < 70,
        `26-blend-modes silhouette-alpha inside hole expected punched blue bg, got ${JSON.stringify(silHole)}`);
      assert(hslColor[0] > 210 && hslColor[1] > 55 && hslColor[1] < 120 && hslColor[2] > 55 && hslColor[2] < 120,
        `26-blend-modes HSL color expected red-tinted mid-luma (~255,73,73), got ${JSON.stringify(hslColor)}`);
      assert(hslLuma[0] > 220 && hslLuma[1] > 170 && hslLuma[2] > 170 && hslLuma[0] > hslLuma[1] + 20,
        `26-blend-modes HSL luminosity expected bright pink (~255,204,204), got ${JSON.stringify(hslLuma)}`);

      // Verify Preview == Export across all 9 probe points
      const probeCoords = [[160, 90], [20, 20], [420, 90], [540, 90], [340, 20], [30, 210], [160, 270], [400, 270], [560, 270]];
      let maxPeDiff26 = 0;
      for (const [x, y] of probeCoords) {
        const d = rgbDist(pxAt(prevRgb26, x, y), pxAt(expRgb26, x, y));
        if (d > maxPeDiff26) maxPeDiff26 = d;
      }
      const maxPeLimit26 = res26.execution.hardwareEncoder ? 8 : 14;
      assert(maxPeDiff26 <= maxPeLimit26, `26-blend-modes preview/export mismatch maxDiff=${maxPeDiff26} (limit=${maxPeLimit26})`);

      const c26WallMs = Math.round(performance.now() - c26T0);
      console.log(`  PASS 26-blend-modes-hsl-clipping-stencil | 30f | atop=${JSON.stringify(atopInside)}/${JSON.stringify(atopOutside)} | stencil=${JSON.stringify(stGreen)}+${JSON.stringify(stYellow)} | silHole=${JSON.stringify(silHole)} | hslC=${JSON.stringify(hslColor)} hslL=${JSON.stringify(hslLuma)} | P-E=${maxPeDiff26} | ${(c26WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "26-blend-modes-hsl-clipping-stencil",
        frames: 30, wallMs: c26WallMs, fps: res26.execution.throughputFps ?? 0,
        capture: res26.execution.capture, encoder: res26.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: 0, renderMs: res26.execution.timings?.renderMs ?? 0,
        encodeMs: res26.execution.timings?.encodeMs ?? 0,
        resets: 0, surf: res26.execution.timings?.peakSurfaces ?? 0,
        leafRast: res26.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res26.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // 27. Phase 1 Slice 1B: First-class animated path, GPU path-mask (morph + boolean + feather + expansion + split),
    //     ordered @hypit/motion-fine#media-matte (<picture-input>), and @hypit/picture-elements#shape (Trim Paths + Repeater + Path).
    if (shouldRun("27-path-mask-media-matte-and-vector-modifiers")) {
      const c27T0 = performance.now();
      const lumaMattePath = join(mediaDir, "c27-luma-half.png");
      await ffmpeg([
        "-f", "lavfi", "-i", "color=c=white:s=128x256:d=0.04",
        "-f", "lavfi", "-i", "color=c=black:s=128x256:d=0.04",
        "-filter_complex", "[0:v][1:v]hstack=inputs=2",
        "-frames:v", "1", lumaMattePath,
      ]);
      const lumaMatteAsset = await adopt(lumaMattePath, "image/png");

      const triPath = {
        closed: true,
        points: [{ p: [0.5, 0.08] }, { p: [0.92, 0.92] }, { p: [0.08, 0.92] }],
      };
      const wideRectPath = {
        closed: true,
        points: [{ p: [0.08, 0.08] }, { p: [0.92, 0.08] }, { p: [0.92, 0.92] }, { p: [0.08, 0.92] }],
      };
      const holePath = {
        closed: true,
        points: [{ p: [0.36, 0.34] }, { p: [0.64, 0.34] }, { p: [0.64, 0.66] }, { p: [0.36, 0.66] }],
      };
      const repTilePath = {
        closed: true,
        points: [{ p: [0.04, 0.32] }, { p: [0.18, 0.32] }, { p: [0.18, 0.68] }, { p: [0.04, 0.68] }],
      };

      const base27 = createNleProject({
        id: "case-27-path-mask-and-vector-modifiers",
        name: "27-path-mask-media-matte-and-vector-modifiers",
        canvas: { width: 640, height: 360 },
      });
      const proj27Raw = {
        ...base27,
        compositions: [{
          ...base27.compositions[0],
          picture: {
            ...base27.compositions[0].picture,
            tracks: [
              // Global dark navy backdrop #102040
              {
                id: "c27-bg", kind: "picture", enabled: true,
                items: [{
                  id: "c27-bg-item", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "rectangle", fill: { color: "#102040", opacity: 1 } },
                  picture: { frame: { width: 640, height: 360, fit: "fill" } },
                }],
              },
              // Q1 (top-left 0..320, 0..180): @hypit/motion-fine#mask (triangle -> rect path morph + subtracted center hole + feather + expansion) ordered BEFORE shadow
              {
                id: "c27-q1", kind: "picture", enabled: true,
                items: [{
                  id: "c27-mask-rect", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "rectangle", fill: { color: "#f02020", opacity: 1 } },
                  picture: {
                    frame: { width: 320, height: 180, fit: "fill" },
                    processes: [
                      {
                        id: "p-vec-mask",
                        operator: { package: "@hypit/motion-fine", symbol: "mask" },
                        enabled: true,
                        parameters: {
                          masks: [
                            { id: "outer", mode: "add", path: triPath, opacity: 100, invert: false },
                            { id: "hole", mode: "subtract", path: holePath, opacity: 100, invert: false },
                          ],
                          feather: 6,
                          expansion: 4,
                          opacity: 100,
                          invert: false,
                        },
                        animations: {
                          "masks.outer.path": {
                            type: "path",
                            keyframes: [
                              { at: sec(0), value: triPath },
                              { edge: "end", at: sec(0), value: wideRectPath },
                            ],
                          },
                        },
                      },
                      {
                        id: "p-shadow-after-mask",
                        operator: { package: "@hypit/motion-fine", symbol: "shadow" },
                        enabled: true,
                        parameters: { color: "#000000", opacity: 90, offset: [0, 8], blur: 6 },
                      },
                    ],
                  },
                }],
              },
              // Q2 (top-right 320..640, 0..180): @hypit/motion-fine#media-matte with luma <picture-input>
              {
                id: "c27-q2", kind: "picture", enabled: true,
                items: [{
                  id: "c27-media-matte-rect", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "rectangle", fill: { color: "#10e040", opacity: 1 } },
                  picture: {
                    frame: { width: 320, height: 180, fit: "fill" }, transform: { x: 320 },
                    processes: [{
                      id: "p-luma-matte",
                      operator: { package: "@hypit/motion-fine", symbol: "media-matte" },
                      enabled: true,
                      pictureInputs: {
                        matte: {
                          source: "media",
                          asset: { path: lumaMatteAsset },
                          sourceTime: linearMap(1, 1),
                          fit: "fill",
                        },
                      },
                      parameters: { channel: "luma", invert: false, feather: 4, opacity: 100 },
                    }],
                  },
                }],
              },
              // Q3 (bottom-left 0..320, 180..360): @hypit/picture-elements#shape animated Trim Paths on circle stroke
              {
                id: "c27-q3", kind: "picture", enabled: true,
                items: [{
                  id: "c27-trim-circle", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {
                    kind: "circle",
                    fill: { color: "#ffffff", opacity: 0 },
                    stroke: { color: "#ffe020", width: 16, lineCap: "butt" },
                    trim: { start: 0, end: 100, offset: 0 },
                  },
                  animations: {
                    "trim.end": {
                      keyframes: [
                        { at: sec(0), value: 25 },
                        { edge: "end", at: sec(0), value: 100 },
                      ],
                    },
                  },
                  picture: { frame: { width: 140, height: 140, fit: "fill" }, transform: { x: 90, y: 200 } },
                }],
              },
              // Q4 (bottom-right 320..640, 180..360): @hypit/picture-elements#shape kind="path" + animated Repeater
              {
                id: "c27-q4", kind: "picture", enabled: true,
                items: [{
                  id: "c27-repeater-path", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {
                    kind: "path",
                    path: repTilePath,
                    fill: { color: "#20e0f0", opacity: 1 },
                    repeater: { copies: 4, offset: 0, position: [70, 0], scale: [1, 1], rotation: 0, startOpacity: 100, endOpacity: 100 },
                  },
                  animations: {
                    "repeater.copies": {
                      keyframes: [
                        { at: sec(0), value: 1 },
                        { edge: "end", at: sec(0), value: 4 },
                      ],
                    },
                  },
                  picture: { frame: { width: 320, height: 180, fit: "fill" }, transform: { x: 320, y: 180 } },
                }],
              },
            ],
          },
        }],
      };

      // Exercise item.split across the animated <animate type="path"> mask mid-morph before rendering through real delivery.start
      const proj27 = applyNleTransaction(proj27Raw, {
        commands: [{ kind: "item.split", id: "c27-mask-rect", at: sec(1, 2), rightId: "c27-mask-rect-r" }],
      });
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj27), "utf8");

      const decodeRawRgb27 = async (file, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const pxAt27 = (buf, x, y) => {
        const off = (y * 640 + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const rgbDist27 = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

      // Preview capture at frame 15 (right on the item.split boundary!)
      const comp27 = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj27, composition: proj27.compositions[0].id, pictureOnly: true,
      });
      const prevProg27 = comp27.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [15],
        canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, alpha: "opaque" },
      });
      const prevCap27 = await renderRuntime.video.openCapture({
        program: prevProg27,
        picture: { alpha: "opaque", matte: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
      });
      let prevPng27;
      try {
        [prevPng27] = await prevCap27.captureFrames([0]);
      } finally {
        await prevCap27.close();
      }
      const prevPath27 = join(workDir, "c27-preview-f15.png");
      await writeFile(prevPath27, prevPng27);
      const prevRgb27 = await decodeRawRgb27(prevPath27, 0);

      // Export MP4
      const h27 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/27-path-mask-and-vector-modifiers.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      const res27 = await awaitDelivery(h27, "27-path-mask-media-matte-and-vector-modifiers");
      const probe27 = await probeMedia(res27.resource.address);
      assert(Number(probe27.video?.nb_read_frames) === 30,
        `27-path-mask: expected 30 frames, got ${probe27.video?.nb_read_frames}`);

      const f0 = await decodeRawRgb27(res27.resource.address, 0);
      const f15 = await decodeRawRgb27(res27.resource.address, 15);
      const f29 = await decodeRawRgb27(res27.resource.address, 29);

      // Q1: Path morphing (triangle -> wide rect) + subtracted center hole
      const q1Corner0 = pxAt27(f0, 55, 35);
      const q1Hole0 = pxAt27(f0, 160, 90);
      const q1Corner29 = pxAt27(f29, 55, 35);
      const q1Hole29 = pxAt27(f29, 160, 90);
      assert(q1Corner0[0] < 45 && q1Corner0[2] > 45, `27 Q1 f0 top-left outside triangle expected navy bg, got ${JSON.stringify(q1Corner0)}`);
      assert(q1Hole0[0] < 45 && q1Hole0[2] > 45, `27 Q1 f0 center hole expected navy bg, got ${JSON.stringify(q1Hole0)}`);
      assert(q1Corner29[0] > 190 && q1Corner29[2] < 60, `27 Q1 f29 top-left inside morphed rect expected red, got ${JSON.stringify(q1Corner29)}`);
      assert(q1Hole29[0] < 45 && q1Hole29[2] > 45, `27 Q1 f29 center hole still punched expected navy bg, got ${JSON.stringify(q1Hole29)}`);

      // Q2: Media matte (left white -> bright green, right black -> navy bg)
      const q2Left = pxAt27(f15, 380, 90);
      const q2Right = pxAt27(f15, 580, 90);
      assert(q2Left[1] > 180 && q2Left[0] < 60, `27 Q2 media-matte left expected green, got ${JSON.stringify(q2Left)}`);
      assert(q2Right[2] > 45 && q2Right[1] < 60, `27 Q2 media-matte right expected navy bg, got ${JSON.stringify(q2Right)}`);

      // Q3: Animated Trim Paths on circle centered at (160, 270), radius r = 62 (stroke 16 -> ring at 54..70)
      // Top-right 45 deg: (160 + 44, 270 - 44) = (204, 226); Bottom-left 225 deg: (160 - 44, 270 + 44) = (116, 314)
      const q3Tr0 = pxAt27(f0, 204, 226);
      const q3Bl0 = pxAt27(f0, 116, 314);
      const q3Bl29 = pxAt27(f29, 116, 314);
      assert(q3Tr0[0] > 180 && q3Tr0[1] > 160 && q3Tr0[2] < 70, `27 Q3 f0 top-right trim arc expected yellow, got ${JSON.stringify(q3Tr0)}`);
      assert(q3Bl0[0] < 50 && q3Bl0[2] > 45, `27 Q3 f0 bottom-left untrimmed arc expected navy bg, got ${JSON.stringify(q3Bl0)}`);
      assert(q3Bl29[0] > 180 && q3Bl29[1] > 160 && q3Bl29[2] < 70, `27 Q3 f29 bottom-left full ring expected yellow, got ${JSON.stringify(q3Bl29)}`);

      // Q4: Custom path + animated Repeater (tile center x = 320 + 0.11*320 + 70*k = 355 + 70*k, y = 270)
      const q4Copy0_f0 = pxAt27(f0, 355, 270);
      const q4Copy3_f0 = pxAt27(f0, 565, 270);
      const q4Copy3_f29 = pxAt27(f29, 565, 270);
      assert(q4Copy0_f0[1] > 180 && q4Copy0_f0[2] > 190, `27 Q4 f0 copy 0 expected cyan, got ${JSON.stringify(q4Copy0_f0)}`);
      assert(q4Copy3_f0[1] < 60 && q4Copy3_f0[2] < 90, `27 Q4 f0 copy 3 absent expected navy bg, got ${JSON.stringify(q4Copy3_f0)}`);
      assert(q4Copy3_f29[1] > 180 && q4Copy3_f29[2] > 190, `27 Q4 f29 copy 3 expected cyan, got ${JSON.stringify(q4Copy3_f29)}`);

      // Preview vs Export parity at frame 15 across all 4 quadrants
      const probe27Coords = [[160, 90], [260, 140], [380, 90], [580, 90], [204, 226], [355, 270], [495, 270]];
      let maxPeDiff27 = 0;
      for (const [x, y] of probe27Coords) {
        const d = rgbDist27(pxAt27(prevRgb27, x, y), pxAt27(f15, x, y));
        if (d > maxPeDiff27) maxPeDiff27 = d;
      }
      const maxPeLimit27 = res27.execution.hardwareEncoder ? 10 : 18;
      assert(maxPeDiff27 <= maxPeLimit27, `27-path-mask preview/export mismatch maxDiff=${maxPeDiff27} (limit=${maxPeLimit27})`);

      const c27WallMs = Math.round(performance.now() - c27T0);
      console.log(`  PASS 27-path-mask-media-matte-and-vector-modifiers | 30f | morph=${JSON.stringify(q1Corner0)}->${JSON.stringify(q1Corner29)} hole=${JSON.stringify(q1Hole29)} | matte=${JSON.stringify(q2Left)}/${JSON.stringify(q2Right)} | trim=${JSON.stringify(q3Bl0)}->${JSON.stringify(q3Bl29)} | rep=${JSON.stringify(q4Copy3_f0)}->${JSON.stringify(q4Copy3_f29)} | P-E=${maxPeDiff27} | ${(c27WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "27-path-mask-media-matte-and-vector-modifiers",
        frames: 30, wallMs: c27WallMs, fps: res27.execution.throughputFps ?? 0,
        capture: res27.execution.capture, encoder: res27.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: 0, renderMs: res27.execution.timings?.renderMs ?? 0,
        encodeMs: res27.execution.timings?.encodeMs ?? 0,
        resets: 0, surf: res27.execution.timings?.peakSurfaces ?? 0,
        leafRast: res27.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res27.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // 28. Phase 1 Slice 1C: Self-contained <mask kind="path|picture"> on <adjust> and Picture <process>
    //     (animated Power Window + add/subtract + feather + item.split, invert with partial active window,
    //      Item <process> local mask + activeRange, picture luma feathered mask, Preview vs Export parity).
    if (shouldRun("28-adjust-process-effect-masks")) {
      const c28T0 = performance.now();
      const lumaMaskPath = join(mediaDir, "c28-luma-half.png");
      await ffmpeg([
        "-f", "lavfi", "-i", "color=c=white:s=128x180:d=0.04",
        "-f", "lavfi", "-i", "color=c=black:s=128x180:d=0.04",
        "-filter_complex", "[0:v][1:v]hstack=inputs=2",
        "-frames:v", "1", lumaMaskPath,
      ]);
      const lumaMaskAsset = await adopt(lumaMaskPath, "image/png");

      const rectPath = (x0, y0, x1, y1) => ({
        closed: true,
        points: [{ p: [x0, y0] }, { p: [x1, y0] }, { p: [x1, y1] }, { p: [x0, y1] }],
      });

      const base28 = createNleProject({
        id: "case-28-adjust-process-effect-masks",
        name: "28-adjust-process-effect-masks",
        canvas: { width: 640, height: 360 },
      });
      const proj28Raw = {
        ...base28,
        compositions: [
          {
            ...base28.compositions[0],
            picture: {
              ...base28.compositions[0].picture,
              tracks: [
                // Q1 backdrop (top-left 0..320, 0..180): crimson #b82020
                {
                  id: "c28-q1-bg", kind: "picture", enabled: true,
                  items: [{
                    id: "c28-q1-bg-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#b82020", opacity: 1 } },
                    picture: { frame: { width: 320, height: 180, fit: "fill" } },
                  }],
                },
                // Q1 <adjust>: animated Power Window (add expanding box + subtract center hole + feather: 2), split at t=0.5s
                {
                  id: "c28-q1-filter", kind: "picture", enabled: true,
                  items: [{
                    id: "c28-q1-adj", kind: "adjust",
                    start: sec(0), duration: sec(1), enabled: true,
                    processes: [{
                      id: "c28-q1-p1",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { exposure: 2.2, saturation: -1 },
                    }],
                    mask: {
                      kind: "path",
                      feather: 2,
                      paths: [
                        { id: "win", path: rectPath(0.04, 0.06, 0.24, 0.44) },
                        { id: "hole", mode: "subtract", path: rectPath(0.09, 0.16, 0.19, 0.34) },
                      ],
                      animations: {
                        "paths.win.path": {
                          type: "path",
                          keyframes: [
                            { at: sec(0), value: rectPath(0.04, 0.06, 0.24, 0.44) },
                            { at: sec(1), value: rectPath(0.04, 0.06, 0.46, 0.44) },
                          ],
                        },
                      },
                    },
                  }],
                },
                // Q2 (top-right 320..640, 0..180): nested comp with inverted path mask <adjust> starting at t=0.2s
                {
                  id: "c28-q2-host", kind: "picture", enabled: true,
                  items: [{
                    id: "c28-q2-comp-item", kind: "present", source: "composition", composition: "c28-q2-comp",
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    picture: { frame: { width: 320, height: 180, fit: "fill" }, transform: { x: 320 } },
                  }],
                },
                // Q3 (bottom-left 0..320, 180..360): blue Item with local masked <process> + activeRange [0.5s, 1.0s]
                {
                  id: "c28-q3-track", kind: "picture", enabled: true,
                  items: [{
                    id: "c28-q3-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#2040d0", opacity: 1 } },
                    picture: {
                      frame: { width: 320, height: 180, fit: "fill" }, transform: { y: 180 },
                      processes: [{
                        id: "c28-q3-proc",
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        enabled: true,
                        parameters: { exposure: 2.4, saturation: -1 },
                        activeRange: { start: sec(1, 2), end: sec(1) },
                        mask: {
                          kind: "path",
                          paths: [{ id: "left", path: rectPath(0, 0, 0.5, 1) }],
                        },
                      }],
                    },
                  }],
                },
                // Q4 (bottom-right 320..640, 180..360): nested comp with media luma feathered <adjust> mask
                {
                  id: "c28-q4-host", kind: "picture", enabled: true,
                  items: [{
                    id: "c28-q4-comp-item", kind: "present", source: "composition", composition: "c28-q4-comp",
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    picture: { frame: { width: 320, height: 180, fit: "fill" }, transform: { x: 320, y: 180 } },
                  }],
                },
              ],
            },
          },
          {
            id: "c28-q2-comp", name: "Q2 Inverted Adjust Window",
            picture: {
              canvas: { width: 320, height: 180 },
              tracks: [
                {
                  id: "q2-bg", kind: "picture", enabled: true,
                  items: [{
                    id: "q2-bg-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#b82020", opacity: 1 } },
                    picture: { frame: { width: 320, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "q2-adj-track", kind: "picture", enabled: true,
                  items: [{
                    id: "c28-q2-adj", kind: "adjust",
                    start: sec(1, 5), duration: sec(4, 5), enabled: true,
                    processes: [{
                      id: "c28-q2-p1",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { exposure: 2.2, saturation: -1 },
                    }],
                    mask: {
                      kind: "path",
                      invert: true,
                      paths: [{ id: "center", path: rectPath(0.25, 0.25, 0.75, 0.75) }],
                    },
                  }],
                },
              ],
              transitions: [],
            },
            audio: { tracks: [], buses: [], crossfades: [] },
            groups: [],
          },
          {
            id: "c28-q4-comp", name: "Q4 Media Luma Adjust Mask",
            picture: {
              canvas: { width: 320, height: 180 },
              tracks: [
                {
                  id: "q4-bg", kind: "picture", enabled: true,
                  items: [{
                    id: "q4-bg-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#189830", opacity: 1 } },
                    picture: { frame: { width: 320, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "q4-adj-track", kind: "picture", enabled: true,
                  items: [{
                    id: "c28-q4-adj", kind: "adjust",
                    start: sec(0), duration: sec(1), enabled: true,
                    processes: [{
                      id: "c28-q4-p1",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { exposure: 2.4, saturation: -1 },
                    }],
                    mask: {
                      kind: "picture",
                      input: {
                        source: "media",
                        asset: { path: lumaMaskAsset },
                        sourceTime: linearMap(1, 1),
                      },
                      channel: "luma",
                      feather: 4,
                    },
                  }],
                },
              ],
              transitions: [],
            },
            audio: { tracks: [], buses: [], crossfades: [] },
            groups: [],
          },
        ],
      };

      // Exercise item.split across the animated <adjust> Power Window and canonical SVML round-trip.
      const proj28Split = applyNleTransaction(proj28Raw, {
        commands: [{ kind: "item.split", id: "c28-q1-adj", at: sec(1, 2), rightId: "c28-q1-adj-right" }],
      });
      const svml28 = serializeNleProject(proj28Split);
      const proj28 = readNleProject(svml28);
      await writeFile(join(projRoot, "timeline.svml"), svml28, "utf8");

      const comp28 = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: proj28,
        composition: proj28.compositions[0].id,
        pictureOnly: true,
      });
      const prevProg28 = comp28.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [15],
        canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, alpha: "opaque" },
      });
      const prevCap28 = await renderRuntime.video.openCapture({
        program: prevProg28,
        picture: { alpha: "opaque", matte: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
      });
      let prevPng28;
      try {
        const [png] = await prevCap28.captureFrames([0]);
        prevPng28 = png;
      } finally {
        await prevCap28.close();
      }
      const prevPath28 = join(workDir, "c28-preview-f15.png");
      await writeFile(prevPath28, prevPng28);

      const h28 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/28-adjust-process-masks.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      const res28 = await awaitDelivery(h28, "28-adjust-process-effect-masks");
      assert(res28.execution.capture === "webcodecs", `28: expected webcodecs capture, got ${res28.execution.capture}`);

      const decodeRgb28 = async (file, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], { encoding: "buffer", maxBuffer: 10 * 1024 * 1024 });
        return stdout;
      };
      const pxAt28 = (buf, x, y) => {
        const idx = (y * 640 + x) * 3;
        return [buf[idx], buf[idx + 1], buf[idx + 2]];
      };
      const rgbDist28 = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

      const [f0, f15, f29, prevRgb28] = await Promise.all([
        decodeRgb28(res28.resource.address, 0),
        decodeRgb28(res28.resource.address, 15),
        decodeRgb28(res28.resource.address, 29),
        decodeRgb28(prevPath28, 0),
      ]);

      // Q1: Animated <adjust> Power Window split at t=0.5s
      const q1In0 = pxAt28(f0, 42, 90);
      const q1Hole0 = pxAt28(f0, 90, 90);
      const q1Right0 = pxAt28(f0, 240, 90);
      const q1Hole29 = pxAt28(f29, 90, 90);
      const q1Right29 = pxAt28(f29, 240, 90);
      assert(q1In0[0] > 160 && q1In0[1] > 140 && q1In0[2] > 140, `28 Q1 f0 inside window expected graded gray, got ${JSON.stringify(q1In0)}`);
      assert(q1Hole0[0] > 140 && q1Hole0[1] < 65 && q1Hole0[2] < 65, `28 Q1 f0 subtracted hole expected crimson, got ${JSON.stringify(q1Hole0)}`);
      assert(q1Right0[0] > 140 && q1Right0[1] < 65 && q1Right0[2] < 65, `28 Q1 f0 outside initial window expected crimson, got ${JSON.stringify(q1Right0)}`);
      assert(q1Right29[0] > 160 && q1Right29[1] > 140 && q1Right29[2] > 140, `28 Q1 f29 after split inside expanded window expected graded gray, got ${JSON.stringify(q1Right29)}`);
      assert(q1Hole29[0] > 140 && q1Hole29[1] < 65 && q1Hole29[2] < 65, `28 Q1 f29 subtracted hole still crimson, got ${JSON.stringify(q1Hole29)}`);

      // Q2: Inverted <adjust> mask with partial start=0.2s (f0 before start must NOT black out!)
      const q2Outer0 = pxAt28(f0, 340, 20);
      const q2Center0 = pxAt28(f0, 480, 90);
      const q2Outer15 = pxAt28(f15, 340, 20);
      const q2Center15 = pxAt28(f15, 480, 90);
      assert(q2Outer0[0] > 140 && q2Outer0[1] < 65 && q2Outer0[2] < 65, `28 Q2 f0 before adjust start expected ungraded crimson (no blackout), got ${JSON.stringify(q2Outer0)}`);
      assert(q2Center0[0] > 140 && q2Center0[1] < 65 && q2Center0[2] < 65, `28 Q2 f0 center expected crimson, got ${JSON.stringify(q2Center0)}`);
      assert(q2Outer15[0] > 160 && q2Outer15[1] > 140 && q2Outer15[2] > 140, `28 Q2 f15 outer inverted region expected graded gray, got ${JSON.stringify(q2Outer15)}`);
      assert(q2Center15[0] > 140 && q2Center15[1] < 65 && q2Center15[2] < 65, `28 Q2 f15 center inverted cutout expected original crimson, got ${JSON.stringify(q2Center15)}`);

      // Q3: Item <process> local path mask + activeRange [0.5s, 1.0s]
      const q3Left0 = pxAt28(f0, 80, 270);
      const q3Left29 = pxAt28(f29, 80, 270);
      const q3Right29 = pxAt28(f29, 240, 270);
      assert(q3Left0[2] > 160 && q3Left0[0] < 70, `28 Q3 f0 before activeRange expected blue, got ${JSON.stringify(q3Left0)}`);
      assert(q3Left29[0] > 160 && q3Left29[1] > 160 && q3Left29[2] > 170, `28 Q3 f29 inside process mask expected graded white/gray, got ${JSON.stringify(q3Left29)}`);
      assert(q3Right29[2] > 160 && q3Right29[0] < 70, `28 Q3 f29 outside process mask expected original blue, got ${JSON.stringify(q3Right29)}`);

      // Q4: <adjust> media luma feathered mask (left white -> graded, right black -> green)
      const q4Left15 = pxAt28(f15, 380, 270);
      const q4Right15 = pxAt28(f15, 580, 270);
      assert(q4Left15[0] > 160 && q4Left15[1] > 160 && q4Left15[2] > 160, `28 Q4 f15 media luma white side expected graded gray, got ${JSON.stringify(q4Left15)}`);
      assert(q4Right15[1] > 110 && q4Right15[0] < 65 && q4Right15[2] < 80, `28 Q4 f15 media luma black side expected green, got ${JSON.stringify(q4Right15)}`);

      // Preview vs Export parity at frame 15 across all 4 quadrants
      const probe28Coords = [[42, 90], [90, 90], [240, 90], [340, 20], [480, 90], [80, 270], [240, 270], [380, 270], [580, 270]];
      let maxPeDiff28 = 0;
      for (const [x, y] of probe28Coords) {
        const d = rgbDist28(pxAt28(prevRgb28, x, y), pxAt28(f15, x, y));
        if (d > maxPeDiff28) maxPeDiff28 = d;
      }
      const maxPeLimit28 = res28.execution.hardwareEncoder ? 10 : 18;
      assert(maxPeDiff28 <= maxPeLimit28, `28-adjust-process-effect-masks preview/export mismatch maxDiff=${maxPeDiff28} (limit=${maxPeLimit28})`);

      const c28WallMs = Math.round(performance.now() - c28T0);
      console.log(`  PASS 28-adjust-process-effect-masks | 30f | win=${JSON.stringify(q1Right0)}->${JSON.stringify(q1Right29)} | inv=${JSON.stringify(q2Outer0)}->${JSON.stringify(q2Outer15)}/${JSON.stringify(q2Center15)} | proc=${JSON.stringify(q3Left29)}/${JSON.stringify(q3Right29)} | media=${JSON.stringify(q4Left15)}/${JSON.stringify(q4Right15)} | P-E=${maxPeDiff28} | ${(c28WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "28-adjust-process-effect-masks",
        frames: 30, wallMs: c28WallMs, fps: res28.execution.throughputFps ?? 0,
        capture: res28.execution.capture, encoder: res28.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: 0, renderMs: res28.execution.timings?.renderMs ?? 0,
        encodeMs: res28.execution.timings?.encodeMs ?? 0,
        resets: 0, surf: res28.execution.timings?.peakSurfaces ?? 0,
        leafRast: res28.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res28.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 29: Separated <picture> / <audio> domains + first-class acoustic <crossfade> (equal-power vs linear)
    //          + paired Picture <transition> + canonical SVML round-trip + native WebAudio preview plan
    if (shouldRun("29-audio-crossfade-and-av-domains")) {
      const c29T0 = performance.now();
      const toneWavPath = join(mediaDir, "c29-steady-tone.wav");
      await ffmpeg([
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
        "-ac", "2", "-c:a", "pcm_s16le", toneWavPath,
      ]);
      const toneAsset = await adopt(toneWavPath, "audio/wav");

      const base29 = createNleProject({
        id: "case-29-audio-crossfade",
        name: "29-audio-crossfade-and-av-domains",
        canvas: { width: 640, height: 360 },
      });
      const proj29Raw = {
        ...base29,
        compositions: [{
          id: base29.compositions[0].id,
          name: base29.compositions[0].name,
          picture: {
            canvas: { width: 640, height: 360 },
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [
                mediaItem("c29-v1", assets.classicAv, 0, 1, { frame: { width: 640, height: 360, fit: "fill" } }),
                mediaItem("c29-v2", assets.fmp4, 1, 1, { frame: { width: 640, height: 360, fit: "fill" } }),
                mediaItem("c29-v3", assets.classicAv, 2, 1, { frame: { width: 640, height: 360, fit: "fill" } }),
              ],
            }],
            transitions: [{
              id: "c29-tr1",
              outgoing: "c29-v1",
              incoming: "c29-v2",
              duration: sec(1, 2),
              operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
              parameters: {},
            }],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [
                audioMediaItem("c29-a1", toneAsset, 0, 1, { pan: -1, sourceTime: linearMap(1, 1, 1, 2) }),
                audioMediaItem("c29-a2", toneAsset, 1, 1, { pan: 1, sourceTime: linearMap(1, 1, 1, 2) }),
                audioMediaItem("c29-a3", toneAsset, 2, 1, { pan: -1, sourceTime: linearMap(1, 1, 1, 2) }),
              ],
            }],
            buses: [],
            crossfades: [
              { id: "c29-xf-ep", outgoing: "c29-a1", incoming: "c29-a2", duration: sec(1, 2) },
              { id: "c29-xf-lin", outgoing: "c29-a2", incoming: "c29-a3", duration: sec(1, 2), curve: "linear" },
            ],
          },
          groups: [
            { id: "c29-g1", items: ["c29-v1", "c29-a1"] },
            { id: "c29-g2", items: ["c29-v2", "c29-a2"] },
            { id: "c29-g3", items: ["c29-v3", "c29-a3"] },
          ],
        }],
      };
      const svml29 = serializeNleProject(proj29Raw);
      const proj29 = readNleProject(svml29);
      await writeFile(join(projRoot, "timeline.svml"), svml29, "utf8");

      // Verify Studio preview programme compiles <crossfade> natively to zero-FFmpeg WebAudio cues
      // covering ALL 3 clips across [0..3s] (including clips starting at t >= duration).
      const prog29 = new NleStudioProgramme(host, "timeline.svml", renderRuntime.video);
      try {
        const sel29 = prog29.select("p29", proj29.compositions[0].id, proj29, { numerator: 30, denominator: 1 }, 1);
        const plan29 = await prog29.audioPlan(sel29.generation, new AbortController().signal);
        assert(plan29.kind === "webaudio" && plan29.cues.length === 7,
          `29-audio-crossfade: expected 7 WebAudio cues across 3-clip chain (3 visible + 2x2 crossfade), got ${plan29.kind} (${plan29.kind === "webaudio" ? JSON.stringify(plan29.cues.map(c => [c.startSec, c.endSec])) : ""})`);
        const hasEqualPowerOut = plan29.cues.some(cue =>
          Math.abs(cue.startSec - 0.75) < 1e-4 && Math.abs(cue.endSec - 1.25) < 1e-4
          && (cue.gainTracks ?? []).some(track => track.keyframes.some(kf => kf.easing === "equal-power-out")));
        const hasEqualPowerIn = plan29.cues.some(cue =>
          Math.abs(cue.startSec - 0.75) < 1e-4 && Math.abs(cue.endSec - 1.25) < 1e-4
          && (cue.gainTracks ?? []).some(track => track.keyframes.some(kf => kf.easing === "equal-power-in")));
        const hasLinearOut = plan29.cues.some(cue =>
          Math.abs(cue.startSec - 1.75) < 1e-4 && Math.abs(cue.endSec - 2.25) < 1e-4
          && (cue.gainTracks ?? []).some(track => track.keyframes[0]?.value === 1 && track.keyframes[1]?.value === 0 && track.keyframes[0]?.easing === "linear"));
        const hasLinearIn = plan29.cues.some(cue =>
          Math.abs(cue.startSec - 1.75) < 1e-4 && Math.abs(cue.endSec - 2.25) < 1e-4
          && (cue.gainTracks ?? []).some(track => track.keyframes[0]?.value === 0 && track.keyframes[1]?.value === 1 && track.keyframes[0]?.easing === "linear"));
        const hasClip3Tail = plan29.cues.some(cue =>
          Math.abs(cue.startSec - 2.25) < 1e-4 && Math.abs(cue.endSec - 3.0) < 1e-4);
        assert(hasEqualPowerOut && hasEqualPowerIn && hasLinearOut && hasLinearIn && hasClip3Tail,
          `29-audio-crossfade: WebAudio cue coverage mismatch ${JSON.stringify(plan29.cues.map(c => ({ s: c.startSec, e: c.endSec, g: c.gainTracks })))}`);
      } finally {
        await prog29.close();
      }

      // Render real AV MP4 + 48kHz stereo audio and verify equal-power (~0.707) vs linear (~0.50) midpoint levels
      const h29 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/29-audio-crossfade.mp4",
        profile: {
          picture: {
            width: 640, height: 360,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const res29 = await awaitDelivery(h29, "29-audio-crossfade-and-av-domains");
      const probe29 = await probeMedia(res29.resource.address);
      assert(Number(probe29.video?.nb_read_frames) === 90 && probe29.audio !== undefined && Number(probe29.audio.sample_rate) === 48000,
        `29-audio-crossfade: expected 90 frames + 48kHz audio, got ${JSON.stringify(probe29)}`);

      const fullLeft = await probeStereoWindowRms(res29.resource.address, 0.2, 0.5);
      const epMid = await probeStereoWindowRms(res29.resource.address, 0.97, 1.03);
      const fullRight = await probeStereoWindowRms(res29.resource.address, 1.35, 1.65);
      const linMid = await probeStereoWindowRms(res29.resource.address, 1.97, 2.03);
      const tailLeft = await probeStereoWindowRms(res29.resource.address, 2.4, 2.8);

      assert(fullLeft.rmsL > 0.08 && fullLeft.rmsR < 0.01,
        `29-audio-crossfade: expected hard-left clip 1, got L=${fullLeft.rmsL.toFixed(4)} R=${fullLeft.rmsR.toFixed(4)}`);
      assert(fullRight.rmsR > 0.08 && fullRight.rmsL < 0.01,
        `29-audio-crossfade: expected hard-right clip 2, got L=${fullRight.rmsL.toFixed(4)} R=${fullRight.rmsR.toFixed(4)}`);
      assert(tailLeft.rmsL > 0.08 && tailLeft.rmsR < 0.01,
        `29-audio-crossfade: expected hard-left clip 3, got L=${tailLeft.rmsL.toFixed(4)} R=${tailLeft.rmsR.toFixed(4)}`);

      const epRatioL = epMid.rmsL / fullLeft.rmsL;
      const epRatioR = epMid.rmsR / fullRight.rmsR;
      const linRatioL = linMid.rmsL / fullLeft.rmsL;
      const linRatioR = linMid.rmsR / fullRight.rmsR;
      assert(epRatioL > 0.62 && epRatioL < 0.79 && epRatioR > 0.62 && epRatioR < 0.79,
        `29-audio-crossfade: equal-power midpoint ratio expected ~0.707, got L=${epRatioL.toFixed(3)} R=${epRatioR.toFixed(3)}`);
      assert(linRatioL > 0.42 && linRatioL < 0.58 && linRatioR > 0.42 && linRatioR < 0.58,
        `29-audio-crossfade: linear midpoint ratio expected ~0.500, got L=${linRatioL.toFixed(3)} R=${linRatioR.toFixed(3)}`);
      assert(epMid.rms > linMid.rms * 1.25,
        `29-audio-crossfade: expected equal-power midpoint energy > linear midpoint (ep=${epMid.rms.toFixed(4)} lin=${linMid.rms.toFixed(4)})`);

      // 29b. Zero-handle click-free crossfade: two full 1s clips with zero source handles before/after the cut
      //      must clamp fade endpoints to their real media boundary (smooth 1->0 before cut, 0->1 after cut).
      const tone1sPath = join(mediaDir, "c29-1s-tone.wav");
      await ffmpeg([
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
        "-ac", "2", "-c:a", "pcm_s16le", tone1sPath,
      ]);
      const tone1sAsset = await adopt(tone1sPath, "audio/wav");
      const base29b = createNleProject({
        id: "case-29b-zero-handle-crossfade",
        name: "29b-zero-handle-crossfade",
        canvas: { width: 640, height: 360 },
      });
      const proj29b = {
        ...base29b,
        compositions: [{
          id: base29b.compositions[0].id,
          name: base29b.compositions[0].name,
          picture: { canvas: { width: 640, height: 360 }, tracks: [], transitions: [] },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [
                audioMediaItem("c29b-a1", tone1sAsset, 0, 1, { pan: -1 }),
                audioMediaItem("c29b-a2", tone1sAsset, 1, 1, { pan: 1 }),
              ],
            }],
            buses: [],
            crossfades: [
              { id: "c29b-xf", outgoing: "c29b-a1", incoming: "c29b-a2", duration: sec(1, 2) },
            ],
          },
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj29b), "utf8");
      const prog29b = new NleStudioProgramme(host, "timeline.svml", renderRuntime.video);
      try {
        const sel29b = prog29b.select("p29b", proj29b.compositions[0].id, proj29b, { numerator: 30, denominator: 1 }, 1);
        const plan29b = await prog29b.audioPlan(sel29b.generation, new AbortController().signal);
        assert(plan29b.kind === "webaudio" && plan29b.cues.length === 4,
          `29b-zero-handle-crossfade: expected 4 WebAudio cues ([0..0.75], [0.75..1], [1..1.25], [1.25..2]), got ${plan29b.kind} (${plan29b.kind === "webaudio" ? JSON.stringify(plan29b.cues.map(c => [c.startSec, c.endSec])) : ""})`);
        const outCue = plan29b.cues.find(c => Math.abs(c.startSec - 0.75) < 1e-4 && Math.abs(c.endSec - 1.0) < 1e-4);
        const inCue = plan29b.cues.find(c => Math.abs(c.startSec - 1.0) < 1e-4 && Math.abs(c.endSec - 1.25) < 1e-4);
        const tailCue = plan29b.cues.find(c => Math.abs(c.startSec - 1.25) < 1e-4 && Math.abs(c.endSec - 2.0) < 1e-4);
        assert(outCue !== undefined && inCue !== undefined && tailCue !== undefined
          && Math.abs((outCue.gainTracks?.[0]?.keyframes[1]?.time ?? -1) - 1.0) < 1e-4
          && Math.abs((inCue.gainTracks?.[0]?.keyframes[0]?.time ?? -1) - 1.0) < 1e-4,
        `29b-zero-handle-crossfade: unexpected clamped WebAudio cues ${JSON.stringify(plan29b.cues.map(c => ({ s: c.startSec, e: c.endSec, g: c.gainTracks })))}`);
      } finally {
        await prog29b.close();
      }
      const h29b = await delivery.start({
        document: "timeline.svml",
        destination: "exports/29b-zero-handle-crossfade.wav",
        profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
      });
      const res29b = await awaitDelivery(h29b, "29b-zero-handle-crossfade");
      const zhFullL = await probeStereoWindowRms(res29b.resource.address, 0.2, 0.5);
      const zhMidL = await probeStereoWindowRms(res29b.resource.address, 0.85, 0.90);
      const zhBeforeCut = await probeStereoWindowRms(res29b.resource.address, 0.97, 0.998);
      const zhAfterCut = await probeStereoWindowRms(res29b.resource.address, 1.002, 1.03);
      const zhMidR = await probeStereoWindowRms(res29b.resource.address, 1.10, 1.15);
      const zhFullR = await probeStereoWindowRms(res29b.resource.address, 1.5, 1.8);
      const zhPreCutRatio = zhBeforeCut.rmsL / zhFullL.rmsL;
      const zhPostCutRatio = zhAfterCut.rmsR / zhFullR.rmsR;
      const zhMidLRatio = zhMidL.rmsL / zhFullL.rmsL;
      const zhMidRRatio = zhMidR.rmsR / zhFullR.rmsR;
      assert(zhPreCutRatio < 0.22 && zhPostCutRatio < 0.22,
        `29b-zero-handle-crossfade: expected smooth fade to/from 0 at cut (click-free), got pre=${zhPreCutRatio.toFixed(3)} post=${zhPostCutRatio.toFixed(3)}`);
      assert(zhMidLRatio > 0.55 && zhMidLRatio < 0.82 && zhMidRRatio > 0.55 && zhMidRRatio < 0.82,
        `29b-zero-handle-crossfade: expected clamped equal-power midpoint ~0.707, got L=${zhMidLRatio.toFixed(3)} R=${zhMidRRatio.toFixed(3)}`);

      const c29WallMs = Math.round(performance.now() - c29T0);
      console.log(`  PASS 29-audio-crossfade-and-av-domains | 90f | WebAudio=native(7+4 cues) | eqPow=${epRatioL.toFixed(3)}/${epRatioR.toFixed(3)} | linear=${linRatioL.toFixed(3)}/${linRatioR.toFixed(3)} | zeroHandleCut=${zhPreCutRatio.toFixed(3)}/${zhPostCutRatio.toFixed(3)} | ${(c29WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "29-audio-crossfade-and-av-domains",
        frames: 90, wallMs: c29WallMs, fps: res29.execution.throughputFps ?? 0,
        capture: res29.execution.capture, encoder: res29.execution.encoder ?? "webcodecs",
        decMode: res29.execution.timings?.decoderMode ?? "-",
        decodeMs: res29.execution.timings?.decodeMs ?? 0,
        renderMs: res29.execution.timings?.renderMs ?? 0,
        encodeMs: res29.execution.timings?.encodeMs ?? 0,
        resets: res29.execution.timings?.decoderResets ?? 0,
        surf: res29.execution.timings?.peakSurfaces ?? 0,
        leafRast: 0,
        staticReuse: res29.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Shared RGB24 extraction / PSNR helpers for Canvas-leaf and work-stealing verification
    const extractFrameRgb24 = async (mp4Path, frameIndex) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-i", mp4Path,
        "-vf", `select=eq(n\\,${frameIndex})`,
        "-vframes", "1",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "pipe:1",
      ], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
      return stdout;
    };
    const computeRgbPsnr = (a, b) => {
      assert(a.length === b.length && a.length > 0, `RGB buffer length mismatch (${a.length} vs ${b.length})`);
      let mse = 0;
      for (let i = 0; i < a.length; i += 1) {
        const d = a[i] - b[i];
        mse += d * d;
      }
      mse /= a.length;
      return mse === 0 ? 99.99 : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2));
    };

    // Case 30: Worker-native canvas-leaf — sparse no-op caching, 3.5x zoomed vector sharpness,
    //          and animated canvas-leaf motion (with Preview vs Export parity)
    if (shouldRun("30-canvas-leaf-zoom-and-cache")) {
      const c30T0 = performance.now();

      // 30a: Sparse no-op draws (4 phases over 60f) -> returning false skips redundant GPU upload
      const base30a = createNleProject({ id: "case-30a-sparse", name: "30a-sparse-noop", canvas: { width: 1280, height: 720 } });
      const proj30a = {
        ...base30a,
        compositions: [{
          ...base30a.compositions[0],
          picture: {
            ...base30a.compositions[0].picture,
            tracks: [{
              id: "mg-sparse", kind: "picture", enabled: true,
              items: [{
                id: "sparse-card", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-sparse-noop-card" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: {},
                picture: { frame: { width: 640, height: 220, fit: "contain" }, transform: { x: 320, y: 250 } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj30a), "utf8");
      const h30a = await delivery.start({
        document: "timeline.svml",
        destination: "exports/30a-sparse-noop.mp4",
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#090d16", quality: "standard" } },
      });
      const res30a = await awaitDelivery(h30a, "30a-sparse-noop");
      const probe30a = await probeMedia(res30a.resource.address);
      assert(Number(probe30a.video?.nb_read_frames) === 60, `30a-sparse-noop: expected 60 frames, got ${probe30a.video?.nb_read_frames}`);
      const rasts30a = res30a.execution.timings?.leafRasterizations ?? 0;
      assert(rasts30a >= 4 && rasts30a <= 6, `30a-sparse-noop: expected 4..6 leafRast (no-op writes must hit cache), got ${rasts30a}`);
      const [s5, s25, s50] = await Promise.all([
        extractFrameRgb24(res30a.resource.address, 5),
        extractFrameRgb24(res30a.resource.address, 25),
        extractFrameRgb24(res30a.resource.address, 50),
      ]);
      assert(computeRgbPsnr(s5, s25) < 32 && computeRgbPsnr(s25, s50) < 32,
        `30a-sparse-noop: expected visible phase transitions across sparse updates`);

      // 30b: 1.0x -> 3.5x zoom supersampling + animated canvas-leaf + Preview vs Export parity
      const base30b = createNleProject({ id: "case-30b-zoom-nested", name: "30b-zoom-and-nested-canvas", canvas: { width: 1280, height: 720 } });
      const proj30b = {
        ...base30b,
        compositions: [{
          ...base30b.compositions[0],
          picture: {
            ...base30b.compositions[0].picture,
            tracks: [
              {
                id: "mg-zoom", kind: "picture", enabled: true,
                items: [{
                  id: "zoom-badge", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-vector-badge" },
                  start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                  parameters: {},
                  picture: {
                    frame: { width: 240, height: 90, fit: "contain" }, transform: { x: 520, y: 270 },
                    animations: {
                      scale: {
                        type: "vec2",
                        keyframes: [
                          { at: sec(0), value: [1.0, 1.0], easing: "linear" },
                          { edge: "end", at: sec(0), value: [3.5, 3.5] },
                        ],
                      },
                    },
                  },
                }],
              },
              {
                id: "mg-nested", kind: "picture", enabled: true,
                items: [{
                  id: "nested-canvas", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-nested-canvas-leaf" },
                  start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                  parameters: {},
                  picture: { frame: { width: 320, height: 100, fit: "contain" }, transform: { x: 480, y: 580 } },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj30b), "utf8");

      const comp30b = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: proj30b,
        composition: proj30b.compositions[0].id,
        pictureOnly: true,
      });
      const prevProg30b = comp30b.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [42],
        canvas: { width: 1280, height: 720, background: "#090d16", alpha: "opaque" },
      });
      const prevCap30b = await renderRuntime.video.openCapture({
        program: prevProg30b,
        picture: { alpha: "opaque", matte: "#090d16" },
      });
      let prevPng30b;
      try {
        const [png] = await prevCap30b.captureFrames([0]);
        prevPng30b = png;
      } finally {
        await prevCap30b.close();
      }
      const prevPath30b = join(workDir, "c30b-preview-f42.png");
      await writeFile(prevPath30b, prevPng30b);

      const h30b = await delivery.start({
        document: "timeline.svml",
        destination: "exports/30b-zoom-nested-canvas.mp4",
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#090d16", quality: "high" } },
      });
      const res30b = await awaitDelivery(h30b, "30b-zoom-nested-canvas");
      const probe30b = await probeMedia(res30b.resource.address);
      assert(Number(probe30b.video?.nb_read_frames) === 45, `30b-zoom-nested-canvas: expected 45 frames, got ${probe30b.video?.nb_read_frames}`);

      const [z0, z42, prevRgb30b] = await Promise.all([
        extractFrameRgb24(res30b.resource.address, 0),
        extractFrameRgb24(res30b.resource.address, 42),
        extractFrameRgb24(prevPath30b, 0),
      ]);
      // 1) Verify crisp supersampled edge on 3.3x zoomed white vertical bars at frame 42
      let maxHorizGrad = 0;
      for (let y = 215; y < 415; y += 2) {
        for (let x = 220; x < 480; x += 1) {
          const i0 = (y * 1280 + x) * 3;
          const i1 = (y * 1280 + x + 1) * 3;
          const g = Math.abs(z42[i1] - z42[i0]);
          if (g > maxHorizGrad) maxHorizGrad = g;
        }
      }
      assert(maxHorizGrad >= 165,
        `30b-zoom-nested-canvas: zoomed 3.3x badge edge too soft (maxHorizGrad=${maxHorizGrad} < 165)`);
      // 2) Verify nested <canvas> green bar moved from left (f0: x~504) to right (f42: x~686) with zero DOM mutations
      const px30 = (buf, x, y) => { const o = (y * 1280 + x) * 3; return [buf[o], buf[o + 1], buf[o + 2]]; };
      const ncLeft0 = px30(z0, 504, 630);
      const ncRight0 = px30(z0, 686, 630);
      const ncLeft42 = px30(z42, 504, 630);
      const ncRight42 = px30(z42, 686, 630);
      assert(ncLeft0[1] > 140 && ncRight0[1] < 60,
        `30b-zoom-nested-canvas f0: expected nested canvas green bar on left, got L=${JSON.stringify(ncLeft0)} R=${JSON.stringify(ncRight0)}`);
      assert(ncLeft42[1] < 60 && ncRight42[1] > 140,
        `30b-zoom-nested-canvas f42: expected nested canvas green bar moved right (not frozen!), got L=${JSON.stringify(ncLeft42)} R=${JSON.stringify(ncRight42)}`);
      // 3) Verify Preview vs Export parity at frame 42 across both zoomed badge and nested canvas
      const parityPsnr30b = computeRgbPsnr(prevRgb30b, z42);
      const minPsnr30b = res30b.execution.hardwareEncoder ? 34 : 30;
      assert(parityPsnr30b >= minPsnr30b, `30b-zoom-nested-canvas: preview vs export PSNR too low (${parityPsnr30b} dB, min=${minPsnr30b})`);

      const c30WallMs = Math.round(performance.now() - c30T0);
      console.log(`  PASS 30-canvas-leaf-zoom-and-cache | sparseRast=${rasts30a}/60f | zoomGrad=${maxHorizGrad} | canvas=moved | P-E=${parityPsnr30b}dB | ${(c30WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "30-canvas-leaf-zoom-and-cache",
        frames: 105, wallMs: c30WallMs, fps: res30b.execution.throughputFps ?? 0,
        capture: res30b.execution.capture, encoder: res30b.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: res30b.execution.timings?.decodeMs ?? 0,
        renderMs: res30b.execution.timings?.renderMs ?? 0,
        encodeMs: res30b.execution.timings?.encodeMs ?? 0,
        resets: 0, surf: res30b.execution.timings?.peakSurfaces ?? 0,
        leafRast: rasts30a + (res30b.execution.timings?.leafRasterizations ?? 0),
        staticReuse: res30b.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 31: Uneven heavy-MG + light-tail AV work-stealing parallel export + single-pass Raw Annex-B mux
    if (shouldRun("31-uneven-workstealing-av")) {
      const c31T0 = performance.now();
      const tone8sPath = join(mediaDir, "c31-tone-8s.wav");
      await ffmpeg([
        "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=8",
        "-ac", "2", "-c:a", "pcm_s16le", tone8sPath,
      ]);
      const tone8sAsset = await adopt(tone8sPath, "audio/wav");

      const placements = [
        { x: 40, y: 40 },
        { x: 660, y: 40 },
        { x: 40, y: 380 },
        { x: 660, y: 380 },
      ];
      const base31 = createNleProject({ id: "case-31-worksteal-av", name: "31-uneven-workstealing-av", canvas: { width: 1280, height: 720 } });
      const proj31 = {
        ...base31,
        compositions: [{
          ...base31.compositions[0],
          picture: {
            ...base31.compositions[0].picture,
            tracks: [
              ...placements.map((pos, idx) => ({
                id: `ws-ch-${idx}`, kind: "picture", enabled: true,
                items: [{
                  id: `ws-card-${idx}`, kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
                  parameters: { channelIndex: idx },
                  picture: { frame: { width: 580, height: 300, fit: "contain" }, transform: { x: pos.x, y: pos.y } },
                }],
              })),
              {
                id: "ws-tail", kind: "picture", enabled: true,
                items: [{
                  id: "ws-slide", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-static-slide" },
                  start: sec(4), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
                  parameters: {},
                  picture: { frame: { width: 960, height: 240, fit: "contain" }, transform: { x: 160, y: 240 } },
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "ws-a1", enabled: true,
              items: [audioMediaItem("ws-tone", tone8sAsset, 0, 8, { sourceTime: linearMap(8, 1) })],
            }],
            buses: [],
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj31), "utf8");
      const h31 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/31-uneven-workstealing-av.mp4",
        profile: {
          picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#090d16", quality: "standard" },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const res31 = await awaitDelivery(h31, "31-uneven-workstealing-av");
      const probe31 = await probeMedia(res31.resource.address);
      assert(Number(probe31.video?.nb_read_frames) === 240 && probe31.audio !== undefined && Number(probe31.audio.sample_rate) === 48000,
        `31-uneven-workstealing-av: expected 240f + 48kHz audio, got ${JSON.stringify(probe31)}`);
      const rasts31 = res31.execution.timings?.leafRasterizations ?? 0;
      const workers31 = res31.execution.timings?.parallelWorkers ?? 1;
      const maxRasts31 = 480 + Math.max(4, workers31 + 2);
      assert(rasts31 >= 481 && rasts31 <= maxRasts31,
        `31-uneven-workstealing-av: expected 481..${maxRasts31} leafRast for ${workers31} workers (verifies sibling syncDocument + static slide reuse), got ${rasts31}`);
      const [w15, w95, w180, rmsTail] = await Promise.all([
        extractFrameRgb24(res31.resource.address, 15),
        extractFrameRgb24(res31.resource.address, 95),
        extractFrameRgb24(res31.resource.address, 180),
        probeStereoWindowRms(res31.resource.address, 6.0, 7.5),
      ]);
      assert(computeRgbPsnr(w15, w95) < 35 && computeRgbPsnr(w95, w180) < 25,
        `31-uneven-workstealing-av: expected distinct animated heavy chunks and static tail slide`);
      // Center-panned FFmpeg sine (-18 dBFS amplitude 0.125) has stereo RMS ~0.0625 (0.125 / 2).
      assert(rmsTail.rms > 0.05, `31-uneven-workstealing-av: expected single-pass muxed audio audible in tail, got rms=${rmsTail.rms}`);
      const c31WallMs = Math.round(performance.now() - c31T0);
      console.log(`  PASS 31-uneven-workstealing-av | 240f AV | workers=${workers31} | leafRast=${rasts31} | ${res31.execution.throughputFps} fps | ${(c31WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "31-uneven-workstealing-av",
        frames: 240, wallMs: c31WallMs, fps: res31.execution.throughputFps ?? 0,
        capture: res31.execution.capture, encoder: `webcodecs(${workers31}w)`,
        decMode: "-", decodeMs: res31.execution.timings?.decodeMs ?? 0,
        renderMs: res31.execution.timings?.renderMs ?? 0,
        encodeMs: res31.execution.timings?.encodeMs ?? 0,
        resets: 0, surf: res31.execution.timings?.peakSurfaces ?? 0,
        leafRast: rasts31, staticReuse: res31.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 32: Double-buffered async staging readback + ?repeat=N state-machine boundaries (1-frame + static/dynamic alternation in raw-rgba ProRes 4444)
    if (shouldRun("32-raw-rgba-readback-transitions-and-1f")) {
      const c32T0 = performance.now();
      const warmBefore32 = renderRuntime.warmWorkerStats();
      const base32 = createNleProject({ id: "case-32-raw-readback", name: "32-raw-readback-transitions", canvas: { width: 640, height: 360 } });
      // Alternating: [static 15f] -> [dynamic 10f] -> [static 15f] -> [dynamic 10f] = 50f @ 30fps
      const proj32 = {
        ...base32,
        compositions: [{
          ...base32.compositions[0],
          picture: {
            ...base32.compositions[0].picture,
            tracks: [
              {
                id: "v1-media", kind: "picture", enabled: true,
                items: [
                  {
                    ...mediaItem("c32-d1", assets.classicAv, 0, 1, { frame: { width: 440, height: 240, fit: "fill" }, transform: { x: 100, y: 60 } }),
                    start: sec(15, 30), duration: sec(10, 30), sourceTime: linearMap(10, 30, 0, 30),
                  },
                  {
                    ...mediaItem("c32-d2", assets.classicAv, 0, 1, { frame: { width: 440, height: 240, fit: "fill" }, transform: { x: 100, y: 60 } }),
                    start: sec(40, 30), duration: sec(10, 30), sourceTime: linearMap(10, 30, 30, 30),
                  },
                ],
              },
              {
                id: "v1-static", kind: "picture", enabled: true,
                items: [
                  {
                    id: "c32-s1", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(0, 30), duration: sec(15, 30), enabled: true, sourceTime: linearMap(15, 30),
                    parameters: {},
                    picture: { frame: { width: 480, height: 200, fit: "contain" }, transform: { x: 80, y: 80 } },
                  },
                  {
                    id: "c32-s2", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(25, 30), duration: sec(15, 30), enabled: true, sourceTime: linearMap(15, 30),
                    parameters: {},
                    picture: { frame: { width: 480, height: 200, fit: "contain" }, transform: { x: 80, y: 80 } },
                  },
                ],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj32), "utf8");

      // 32a. 1-frame ProRes 4444 straight-alpha export (exercises single-frame post-loop staging drain)
      const h32a = await delivery.start({
        document: "timeline.svml",
        destination: "exports/32a-single-frame.mov",
        range: { start: sec(0, 30), end: sec(1, 30) },
        profile: {
          picture: {
            width: 640, height: 360, frameRate: { numerator: 30, denominator: 1 },
            background: "#000000", quality: "standard", alpha: "straight", format: "mov-prores4444",
          },
        },
      });
      const res32a = await awaitDelivery(h32a, "32a-single-frame");
      const probe32a = await probeMedia(res32a.resource.address);
      assert(Number(probe32a.video?.nb_read_frames) === 1 && probe32a.video?.profile === "4444"
        && String(probe32a.video?.pix_fmt).startsWith("yuva"),
        `32a-single-frame: invalid 1-frame ProRes 4444 stream ${JSON.stringify(probe32a)}`);
      const alpha32a = await probeAlphaStats(res32a.resource.address);
      assert(alpha32a.minAlpha === 0 && alpha32a.maxAlpha === 255 && alpha32a.transparentPixels > 50_000 && alpha32a.opaquePixels > 5_000,
        `32a-single-frame: unexpected 1-frame alpha stats ${JSON.stringify(alpha32a)}`);

      // 32b. 50-frame alternating static/dynamic ProRes 4444 straight alpha
      const h32b = await delivery.start({
        document: "timeline.svml",
        destination: "exports/32b-readback-alternating.mov",
        profile: {
          picture: {
            width: 640, height: 360, frameRate: { numerator: 30, denominator: 1 },
            background: "#000000", quality: "standard", alpha: "straight", format: "mov-prores4444",
          },
        },
      });
      const res32b = await awaitDelivery(h32b, "32b-readback-alternating");
      const probe32b = await probeMedia(res32b.resource.address);
      assert(Number(probe32b.video?.nb_read_frames) === 50,
        `32b-readback-alternating: expected 50 frames, got ${probe32b.video?.nb_read_frames}`);
      const static32b = res32b.execution.timings?.staticReuseFrames ?? 0;
      assert(static32b >= 25,
        `32b-readback-alternating: expected >=25 static repeats across both static islands, got ${static32b}`);
      const warmAfter32 = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore32, warmAfter32, 2, "32-raw-readback");

      const decodeRgba32 = async (fIdx) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error", "-i", res32b.resource.address,
          "-vf", `select=eq(n\\,${fIdx})`, "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
        return stdout;
      };
      const [rf0, rf14, rf15, rf24, rf25, rf39, rf40, rf49] = await Promise.all(
        [0, 14, 15, 24, 25, 39, 40, 49].map(decodeRgba32),
      );
      const rgbaPsnr = (a, b) => {
        let mse = 0;
        for (let i = 0; i < a.length; i += 1) { const d = a[i] - b[i]; mse += d * d; }
        mse /= Math.max(1, a.length);
        return mse === 0 ? 99 : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2));
      };
      // Static islands stay identical end-to-end; exact transition frames switch immediately with zero 1-frame lag.
      assert(rgbaPsnr(rf0, rf14) >= 45 && rgbaPsnr(rf25, rf39) >= 45,
        `32b-readback-alternating: static island drift psnr(0,14)=${rgbaPsnr(rf0, rf14)} psnr(25,39)=${rgbaPsnr(rf25, rf39)}`);
      assert(rgbaPsnr(rf14, rf15) < 25 && rgbaPsnr(rf24, rf25) < 25 && rgbaPsnr(rf39, rf40) < 25,
        `32b-readback-alternating: missed transition boundary psnr(14,15)=${rgbaPsnr(rf14, rf15)} psnr(24,25)=${rgbaPsnr(rf24, rf25)} psnr(39,40)=${rgbaPsnr(rf39, rf40)}`);
      assert(rgbaPsnr(rf15, rf24) < 35 && rgbaPsnr(rf40, rf49) < 35,
        `32b-readback-alternating: dynamic island appeared frozen psnr(15,24)=${rgbaPsnr(rf15, rf24)} psnr(40,49)=${rgbaPsnr(rf40, rf49)}`);
      for (const [label, buf] of [["f0", rf0], ["f15", rf15], ["f25", rf25], ["f49", rf49]]) {
        const cornerAlpha = buf[(5 * 640 + 5) * 4 + 3];
        assert(cornerAlpha === 0, `32b-readback-alternating ${label}: expected transparent corner alpha=0, got ${cornerAlpha}`);
      }
      const c32WallMs = Math.round(performance.now() - c32T0);
      console.log(`  PASS 32-raw-rgba-readback-transitions-and-1f | 1f+50f prores4444 | staticReuse=${static32b} | transitions exact | ${(c32WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "32-raw-rgba-readback-transitions-and-1f",
        frames: 51, wallMs: c32WallMs, fps: res32b.execution.throughputFps ?? 0,
        capture: res32b.execution.capture, encoder: "prores_ks(4444)",
        decMode: res32b.execution.timings?.decoderMode ?? "-",
        decodeMs: res32b.execution.timings?.decodeMs ?? 0,
        renderMs: res32b.execution.timings?.renderMs ?? 0,
        encodeMs: res32b.execution.timings?.encodeMs ?? 0,
        resets: res32b.execution.timings?.decoderResets ?? 0,
        surf: res32b.execution.timings?.peakSurfaces ?? 0,
        leafRast: res32b.execution.timings?.leafRasterizations ?? 0,
        staticReuse: static32b,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 33: Cross-sink equivalence — encoded-h264 (WebCodecs) vs raw-rgba (FFmpeg libx264 fallback)
    if (shouldRun("33-cross-sink-parity-wc-vs-libx264")) {
      const c33T0 = performance.now();
      const base33 = createNleProject({ id: "case-33-cross-sink", name: "33-cross-sink-parity", canvas: { width: 640, height: 360 } });
      const proj33 = {
        ...base33,
        compositions: [{
          ...base33.compositions[0],
          picture: {
            ...base33.compositions[0].picture,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [mediaItem("c33-v", assets.classicAv, 0, 1, { frame: { width: 420, height: 240, fit: "fill" }, transform: { x: 40, y: 30 } })],
              },
              {
                id: "stk1", kind: "picture", enabled: true,
                items: [{
                  id: "c33-logo", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                  picture: { frame: { width: 320, height: 120, fit: "contain" }, transform: { x: 260, y: 180 }, opacity: 0.75 },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj33), "utf8");
      const h33Wc = await delivery.start({
        document: "timeline.svml",
        destination: "exports/33-webcodecs.mp4",
        profile: {
          picture: { width: 640, height: 360, frameRate: { numerator: 30, denominator: 1 }, background: "#183050", quality: "high" },
        },
      });
      const res33Wc = await awaitDelivery(h33Wc, "33-cross-sink-webcodecs");

      const comp33 = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: proj33,
        composition: proj33.compositions[0].id,
      });
      const prog33 = comp33.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 640, height: 360, background: "#183050", alpha: "opaque" },
      });
      const rawLibx264Path = join(workDir, "33-raw-libx264.mp4");
      let raw33Detail;
      const warm33 = new LocalWarmRenderWorker();
      try {
        await renderPictureVisualLocally({
          backend: localChromiumPictureBackend(),
          request: { program: prog33, picture: { alpha: "opaque", matte: "#183050" }, quality: "high" },
          destination: rawLibx264Path,
          options: {
            warmWorker: warm33,
            videoEncoder: "libx264",
            onExecutionDetail: d => { raw33Detail = d; },
          },
        });
      } finally {
        await warm33.close();
      }
      assert(raw33Detail?.capture === "frame-buffer" && raw33Detail?.encoder === "libx264",
        `33-cross-sink: expected frame-buffer/libx264, got ${JSON.stringify(raw33Detail)}`);
      const probe33Raw = await probeMedia(rawLibx264Path);
      assert(Number(probe33Raw.video?.nb_read_frames) === 30
        && probe33Raw.video?.color_space === "bt709" && probe33Raw.video?.color_range === "tv",
        `33-cross-sink: invalid raw libx264 stream ${JSON.stringify(probe33Raw)}`);

      let minPsnr33 = Infinity;
      let maxMad33 = 0;
      for (const fIdx of [0, 15, 29]) {
        const [a, b] = await Promise.all([
          extractFrameRgb24(res33Wc.resource.address, fIdx),
          extractFrameRgb24(rawLibx264Path, fIdx),
        ]);
        const psnr = computeRgbPsnr(a, b);
        let sum = 0;
        for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
        const mad = sum / Math.max(1, a.length);
        if (psnr < minPsnr33) minPsnr33 = psnr;
        if (mad > maxMad33) maxMad33 = mad;
      }
      assert(minPsnr33 >= 30 && maxMad33 < 3.0,
        `33-cross-sink: encoded-h264 vs raw-rgba(libx264) drift minPsnr=${minPsnr33}dB maxMad=${maxMad33.toFixed(2)}`);
      const c33WallMs = Math.round(performance.now() - c33T0);
      console.log(`  PASS 33-cross-sink-parity-wc-vs-libx264 | 30f | minPSNR=${minPsnr33}dB maxMAD=${maxMad33.toFixed(2)} | ${(c33WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "33-cross-sink-parity-wc-vs-libx264",
        frames: 30, wallMs: c33WallMs, fps: res33Wc.execution.throughputFps ?? 0,
        capture: "frame-buffer", encoder: "wc=libx264",
        decMode: raw33Detail?.timings?.decoderMode ?? "-",
        decodeMs: raw33Detail?.timings?.decodeMs ?? 0,
        renderMs: raw33Detail?.timings?.renderMs ?? 0,
        encodeMs: raw33Detail?.timings?.encodeMs ?? 0,
        resets: raw33Detail?.timings?.decoderResets ?? 0,
        surf: raw33Detail?.timings?.peakSurfaces ?? 0,
        leafRast: raw33Detail?.timings?.leafRasterizations ?? 0,
        staticReuse: raw33Detail?.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 34: Mixed 3-kind plan (sequential + cached + parallel), warm cross-resolution/alpha switch, and mid-export cancel recovery
    if (shouldRun("34-mixed-plan-resize-and-cancel-recovery")) {
      const c34T0 = performance.now();
      const warmBefore34 = renderRuntime.warmWorkerStats();
      // 34a. Single DeliveryExecutionPlan combining gpu-sequential-run [0..30) + cached-segment [30..90) + gpu-parallel-chunk [90..270)
      const base34 = createNleProject({ id: "case-34-mixed-plan", name: "34-mixed-plan-and-cancel", canvas: { width: 640, height: 360 } });
      const proj34 = {
        ...base34,
        compositions: [{
          ...base34.compositions[0],
          picture: {
            ...base34.compositions[0].picture,
            tracks: [
              {
                id: "v1-media", kind: "picture", enabled: true,
                items: [
                  mediaItem("c34-mid-cached", assets.classicAv, 1, 2, { frame: { width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c34-tail-1", assets.classicAv, 3, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c34-tail-2", assets.classicAv, 6, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                ],
              },
              {
                id: "v1-seq", kind: "picture", enabled: true,
                items: [{
                  id: "c34-seq", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "sequential-counter" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { frame: { width: 600, height: 120, fit: "fill" }, transform: { x: 20, y: 120 } },
                }],
              },
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "c34-grade", kind: "adjust",
                  start: sec(1), duration: sec(8), enabled: true,
                  processes: [{
                    id: "c34-p1",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
                    parameters: { exposure: 0.12, contrast: 0.06 },
                  }],
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj34), "utf8");
      const comp34 = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: proj34,
        composition: proj34.compositions[0].id,
      });
      const segPlan34 = comp34.planSegments({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        quality: "standard",
      });
      const midSeg34 = segPlan34.segments.find(seg => seg.startFrame === 30 && seg.endFrameExclusive === 90);
      assert(midSeg34 !== undefined, `34a-mixed-plan: expected cached candidate segment [30..90), got ${JSON.stringify(segPlan34.segments)}`);
      const scope34 = projectRenderCacheScope(host);
      await renderRuntime.segmentStore.renderImmediate({
        scope: scope34,
        signature: midSeg34.signature,
        kind: midSeg34.kind === "still" ? "still" : "video",
        width: 640, height: 360,
        frameCount: midSeg34.frameCount,
        frameRate: { numerator: 30, denominator: 1 },
        quality: "standard",
        compileProgram: async () => comp34.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          frames: Array.from({ length: midSeg34.frameCount }, (_, i) => midSeg34.startFrame + i),
          canvas: { width: 640, height: 360, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        }),
      });
      const h34a = await delivery.start({
        document: "timeline.svml",
        destination: "exports/34a-mixed-seq-cache-par.mp4",
        profile: {
          picture: { width: 640, height: 360, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" },
        },
      });
      const res34a = await awaitDelivery(h34a, "34a-mixed-seq-cache-par");
      assert((res34a.execution.timings?.cachedSegmentFrames ?? 0) === 60,
        `34a-mixed-plan: expected cachedSegmentFrames=60, got ${res34a.execution.timings?.cachedSegmentFrames}`);
      const workers34a = res34a.execution.timings?.parallelWorkers ?? 1;
      if (process.platform === "darwin" && process.arch === "arm64") {
        const expectedBudget = parallelExportBudget({
          client: localRenderClientProfile(res34a.execution.gpuRenderer === undefined ? undefined : {
            vendor: "",
            renderer: res34a.execution.gpuRenderer,
            hardwareAccelerated: res34a.execution.hardwareGpu ?? true,
          }),
          canvasPixels: 640 * 360,
        });
        const expectedWorkers = Math.min(expectedBudget, 1 + 3);
        assert(workers34a === expectedWorkers,
          `34a-mixed-plan: expected parallelWorkers=${expectedWorkers} alongside sequential lane (budget=${expectedBudget}), got ${workers34a}`);
      }
      const probe34a = await probeMedia(res34a.resource.address);
      assert(Number(probe34a.video?.nb_read_frames) === 270,
        `34a-mixed-plan: expected 270 frames, got ${probe34a.video?.nb_read_frames}`);
      // Verify sequential-counter monotonic width at f0 (~10px) and f29 (~300px) wasn't disturbed by parallel sibling.
      const measureBar34 = (rgb) => {
        let count = 0;
        for (let x = 20; x < 620; x += 1) {
          const off = (180 * 640 + x) * 3;
          if (rgb[off + 1] > 140 && rgb[off] < 90) count += 1;
        }
        return count;
      };
      const [barF0, barF29] = await Promise.all([
        extractFrameRgb24(res34a.resource.address, 0).then(measureBar34),
        extractFrameRgb24(res34a.resource.address, 29).then(measureBar34),
      ]);
      assert(Math.abs(barF0 - 10) <= 3 && Math.abs(barF29 - 300) <= 4,
        `34a-mixed-plan: sequential-counter width drift f0=${barF0}px f29=${barF29}px`);

      // 34b. Warm worker cross-resolution & alpha-mode switching (640x360 opaque -> 960x540 straight ProRes -> 1280x720 opaque MP4)
      const h34b1 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/34b-resize-960-alpha.mov",
        range: { start: sec(0), end: sec(10, 30) },
        profile: {
          picture: { width: 960, height: 540, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "draft", alpha: "straight", format: "mov-prores4444" },
        },
      });
      const res34b1 = await awaitDelivery(h34b1, "34b-resize-960-alpha");
      const probe34b1 = await probeMedia(res34b1.resource.address);
      assert(probe34b1.video?.width === 960 && probe34b1.video?.height === 540 && Number(probe34b1.video?.nb_read_frames) === 10,
        `34b-resize-960-alpha: unexpected stream ${JSON.stringify(probe34b1)}`);
      const alpha34b1 = await probeAlphaStats(res34b1.resource.address);
      assert(alpha34b1.totalPixels === 960 * 540 && alpha34b1.minAlpha === 0 && alpha34b1.maxAlpha === 255,
        `34b-resize-960-alpha: unexpected alpha stats ${JSON.stringify(alpha34b1)}`);

      const warmAfterResize = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore34, warmAfterResize, 0, "34b-warm-resize");

      // 34c. Mid-export cancellation + immediate recovery on the same delivery service & warm runtime
      const cancelDestRel = "exports/34c-cancelled.mov";
      const cancelDestAbs = join(projRoot, cancelDestRel);
      const h34c = await delivery.start({
        document: "timeline.svml",
        destination: cancelDestRel,
        profile: {
          picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", alpha: "straight", format: "mov-prores4444" },
        },
      });
      let cancelTriggered = false;
      const unsubCancel = delivery.subscribe(h34c, (obs) => {
        if (!cancelTriggered && obs.state === "running" && obs.progress.phase === "visual" && obs.progress.completedFrames > 0) {
          cancelTriggered = true;
          delivery.cancel(h34c);
        }
      });
      const fallbackCancelTimer = setTimeout(() => {
        if (!cancelTriggered) { cancelTriggered = true; delivery.cancel(h34c); }
      }, 250).unref();
      let cancelTerminal;
      try {
        while (true) {
          const obs = delivery.observe(h34c);
          if (obs.state !== "queued" && obs.state !== "running") {
            cancelTerminal = obs;
            break;
          }
          await new Promise(r => setTimeout(r, 20));
        }
      } finally {
        clearTimeout(fallbackCancelTimer);
        unsubCancel();
      }
      assert(cancelTerminal.state === "cancelled",
        `34c-cancel-recovery: expected cancelled state, got ${cancelTerminal.state}`);
      const leftoverExists = await stat(cancelDestAbs).then(() => true, () => false);
      assert(!leftoverExists, `34c-cancel-recovery: cancelled export left partial file at ${cancelDestAbs}`);

      // Immediately run a clean 30f 1280x720 opaque MP4 delivery to prove runtime recovered cleanly.
      const h34d = await delivery.start({
        document: "timeline.svml",
        destination: "exports/34d-post-cancel-recovery.mp4",
        range: { start: sec(1), end: sec(2) },
        profile: {
          picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" },
        },
      });
      const res34d = await awaitDelivery(h34d, "34d-post-cancel-recovery");
      const probe34d = await probeMedia(res34d.resource.address);
      assert(probe34d.video?.width === 1280 && probe34d.video?.height === 720 && Number(probe34d.video?.nb_read_frames) === 30,
        `34d-post-cancel-recovery: invalid recovery export ${JSON.stringify(probe34d)}`);
      const stats34d = await probeSignalStats(res34d.resource.address);
      assert(stats34d.frameCount === 30 && stats34d.minYavg >= 18 && stats34d.maxYdif > 0.2,
        `34d-post-cancel-recovery: invalid signalstats ${JSON.stringify(stats34d)}`);
      assert((res34d.execution.timings?.decodeMs ?? 0) < 50,
        `34d-post-cancel-recovery: post-cancel decode stalled (${res34d.execution.timings?.decodeMs}ms/f)`);
      const warmAfter34d = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmAfterResize, warmAfter34d, 0, "34d-post-cancel-recovery");

      const c34WallMs = Math.round(performance.now() - c34T0);
      console.log(`  PASS 34-mixed-plan-resize-and-cancel-recovery | mixed=270f (seq=[${barF0}..${barF29}px]+cached=60f+par=${workers34a}w) | resize=960x540->1280x720 | cancel+recover OK | ${(c34WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "34-mixed-plan-resize-and-cancel-recovery",
        frames: 310, wallMs: c34WallMs, fps: res34a.execution.throughputFps ?? 0,
        capture: res34a.execution.capture, encoder: `seq+cache+wc(${workers34a}w)`,
        decMode: res34a.execution.timings?.decoderMode ?? "-",
        decodeMs: res34a.execution.timings?.decodeMs ?? 0,
        renderMs: res34a.execution.timings?.renderMs ?? 0,
        encodeMs: res34a.execution.timings?.encodeMs ?? 0,
        resets: res34a.execution.timings?.decoderResets ?? 0,
        surf: res34a.execution.timings?.peakSurfaces ?? 0,
        leafRast: res34a.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res34a.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats34d.minYavg, maxYdif: stats34d.maxYdif,
      });
    }

    // Case 35: Phase 2A — 10-bit HLG HDR + 8-bit Camera Log GPU CST & `asset.reinterpret` invalidation
    //          + Premultiplied Alpha (auto-detect + ProRes 4444) + Multi-Audio-Stream SVML `stream="..."`
    if (shouldRun("35-media-2a-hdr-log-premul-multiaudio")) {
      const c35T0 = performance.now();
      const waitForProxyReady = async (assetPath, profile) => {
        assert(host.assets.proxies !== undefined, "35: host.assets.proxies must be available");
        const first = await host.assets.proxies.resolve({ path: assetPath }, profile);
        if (first.state === "proxy") return { initial: first, final: first };
        assert(first.state === "source" && first.reason === "generating",
          `35: expected proxy generation to start for ${assetPath}, got ${JSON.stringify(first)}`);
        await new Promise((resolveDone, rejectDone) => {
          const timer = setTimeout(() => {
            unsub();
            rejectDone(new Error(`35: timed out waiting for proxy ${assetPath} (${profile.id})`));
          }, 30_000).unref();
          const check = () => {
            const obs = host.assets.proxies.observe({ path: assetPath }, profile);
            if (obs.state === "ready") {
              clearTimeout(timer);
              unsub();
              resolveDone();
            } else if (obs.state === "failed") {
              clearTimeout(timer);
              unsub();
              rejectDone(new Error(`35: proxy generation failed for ${assetPath}: ${obs.diagnostic}`));
            }
          };
          const unsub = host.assets.proxies.subscribe((change) => {
            if (change.reference.path === assetPath && change.profile.id === profile.id) check();
          });
          check();
        });
        const final = await host.assets.proxies.resolve({ path: assetPath }, profile);
        assert(final.state === "proxy", `35: expected ready proxy after completion, got ${JSON.stringify(final)}`);
        return { initial: first, final };
      };
      const sampleRgb = (buf, w, x, y) => {
        const off = (y * w + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const probeZeroCrossingHz = async (file, startSec, endSec) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-af", `atrim=start=${startSec}:end=${endSec}`,
          "-f", "f32le", "-ar", "48000", "-ac", "1", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
        const view = new DataView(stdout.buffer, stdout.byteOffset, stdout.byteLength);
        const samples = Math.floor(stdout.byteLength / 4);
        assert(samples > 1000, `35d: too few audio samples (${samples}) in [${startSec}, ${endSec}]`);
        let crossings = 0;
        let prev = view.getFloat32(0, true);
        for (let i = 1; i < samples; i += 1) {
          const cur = view.getFloat32(i * 4, true);
          if (prev <= 0 && cur > 0) crossings += 1;
          prev = cur;
        }
        return crossings / (samples / 48000);
      };

      // Synthesize 4 temporary Phase 2A media inputs in parallel
      const hlg10Path = join(mediaDir, encoders.hasLibx265 ? "media-2a-hlg10.mp4" : "media-2a-hlg10.mov");
      const hlg10MediaType = encoders.hasLibx265 ? "video/mp4" : "video/quicktime";
      const slog3RawPath = join(mediaDir, "media-2a-slog3.rgb");
      const slog3Path = join(mediaDir, "media-2a-slog3-untagged.mp4");
      const premulAutoPath = join(mediaDir, "media-2a-premul-auto.mkv");
      const premulProresPath = join(mediaDir, "media-2a-premul-prores.mov");
      const multiAudioPath = join(mediaDir, "media-2a-multiaudio.mkv");

      await Promise.all([
        // 35a input: 10-bit HLG BT.2020 HDR (iPhone-style HEVC 10-bit, or ProRes 422 HQ 10-bit fallback)
        ffmpeg(encoders.hasLibx265
          ? [
              "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1",
              "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p10le",
              "-x265-params", "log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
              "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-color_range", "tv",
              hlg10Path,
            ]
          : [
              "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1",
              "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le",
              "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-color_range", "tv",
              hlg10Path,
            ]),
        // 35b input: 8-bit untagged Camera Log MP4 (S-Log3 18% grey TL=[105,105,105], warm TR=[132,108,88])
        (async () => {
          const w = 320, h = 180;
          const buf = Buffer.alloc(w * h * 3);
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              let rgb;
              if (x < 160 && y < 90) rgb = [105, 105, 105];
              else if (x >= 160 && y < 90) rgb = [132, 108, 88];
              else if (x < 160 && y >= 90) rgb = [72, 92, 118];
              else rgb = [105, 105, 105];
              const off = (y * w + x) * 3;
              buf[off] = rgb[0]; buf[off + 1] = rgb[1]; buf[off + 2] = rgb[2];
            }
          }
          await writeFile(slog3RawPath, buf);
          await ffmpeg([
            "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "320x180", "-r", "30", "-i", slog3RawPath,
            "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
            "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
            "-movflags", "+faststart", slog3Path,
          ]);
        })(),
        // 35c-1 input: Premultiplied alpha MKV with explicit ALPHA_MODE=premultiplied tag
        ffmpeg([
          "-f", "lavfi", "-i", "nullsrc=s=160x90:r=30:d=0.5,format=rgba,geq=r=100:g=50:b=20:a=128",
          "-c:v", "ffv1", "-pix_fmt", "bgra",
          "-metadata:s:v:0", "alpha_mode=premultiplied",
          premulAutoPath,
        ]),
        // 35c-2 input: Untagged QuickTime ProRes 4444 MOV carrying premultiplied pixels (100,50,20,128)
        ffmpeg([
          "-f", "lavfi", "-i", "nullsrc=s=160x90:r=30:d=0.5,format=rgba,geq=r=100:g=50:b=20:a=128",
          "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
          "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16",
          "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
          premulProresPath,
        ]),
        // 35d input: OBS-style dual-default multi-audio-stream MKV (stream 1 = 440Hz Mic, stream 2 = 1760Hz Game)
        ffmpeg([
          "-f", "lavfi", "-i", "color=c=0x204060:s=160x90:r=30:d=1",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
          "-f", "lavfi", "-i", "sine=frequency=1760:sample_rate=48000:duration=1",
          "-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
          "-disposition:a:0", "default", "-disposition:a:1", "default",
          "-metadata:s:a:0", "language=eng", "-metadata:s:a:0", "title=Mic",
          "-metadata:s:a:1", "language=jpn", "-metadata:s:a:1", "title=Game",
          multiAudioPath,
        ]),
      ]);

      // --- 35a: 10-bit HLG BT.2020 HDR adoption, Tier A BT.709 CST transcode, SDR proxy parity ---
      const hlgAsset = await adopt(hlg10Path, hlg10MediaType);
      const hlgDoc = await host.assets.open({ path: hlgAsset });
      const hlgPic = hlgDoc.media.interpretation.picture?.interpretation.picture;
      assert(hlgPic?.bitDepth === 10 && hlgPic.colorPrimaries === "bt2020"
        && hlgPic.colorTransfer === "arib-std-b67" && hlgPic.colorMatrix === "bt2020nc",
        `35a-hlg10: unexpected adopted picture interpretation ${JSON.stringify(hlgPic)}`);
      const hlgDeliveryRendition = await host.assets.renditions.resolveVideo({
        reference: { path: hlgAsset },
        intent: "delivery",
      });
      assert(hlgDeliveryRendition.transport === "container-stream" && hlgDeliveryRendition.origin === "transcode",
        `35a-hlg10: expected container-stream transcode for 10-bit HLG delivery, got ${JSON.stringify(hlgDeliveryRendition)}`);

      const hlgProxyProfile = { id: "verify-2a-hlg", maxWidth: 640, maxHeight: 360 };
      const hlgProxy = (await waitForProxyReady(hlgAsset, hlgProxyProfile)).final;
      const hlgProxyPic = hlgProxy.media.interpretation.picture?.interpretation.picture;
      assert(hlgProxyPic?.bitDepth === 8 && hlgProxyPic.colorPrimaries === "bt709" && hlgProxyPic.colorTransfer === "bt709",
        `35a-hlg10: expected 8-bit SDR BT.709 proxy, got ${JSON.stringify(hlgProxyPic)}`);

      const base35a = createNleProject({ id: "case-35a-hlg10", name: "Case 35a HLG 10-bit", canvas: { width: 320, height: 180 } });
      const proj35a = {
        ...base35a,
        compositions: [{
          ...base35a.compositions[0],
          picture: {
            ...base35a.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [mediaItem("clip-hlg", hlgAsset, 0, 1, { frame: { width: 320, height: 180, fit: "fill" } })],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj35a), "utf8");
      const h35a = await delivery.start({
        document: "timeline.svml",
        destination: "exports/35a-hlg10-sdr.mp4",
        profile: {
          picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" },
        },
      });
      const res35a = await awaitDelivery(h35a, "35a-hlg10-sdr");
      assert((res35a.execution.timings?.decoderResets ?? 0) === 0,
        `35a-hlg10: unexpected decoderResets=${res35a.execution.timings?.decoderResets}`);
      const probe35a = await probeMedia(res35a.resource.address);
      assert(Number(probe35a.video?.nb_read_frames) === 30 && probe35a.video?.color_primaries === "bt709",
        `35a-hlg10: unexpected delivery output ${JSON.stringify(probe35a.video)}`);
      const stats35a = await probeSignalStats(res35a.resource.address);
      assert(stats35a.frameCount === 30 && stats35a.minYavg >= 15 && stats35a.maxYdif > 0.2,
        `35a-hlg10: unexpected signalstats ${JSON.stringify(stats35a)}`);
      const [hlgDeliveredF15, hlgProxyF15] = await Promise.all([
        extractFrameRgb24(res35a.resource.address, 15),
        extractFrameRgb24(hlgProxy.media.resource.address, 15),
      ]);
      assert(hlgDeliveredF15.length === hlgProxyF15.length && hlgDeliveredF15.length === 320 * 180 * 3,
        `35a-hlg10: frame buffer length mismatch ${hlgDeliveredF15.length} vs ${hlgProxyF15.length}`);
      let hlgAbsSum = 0;
      for (let i = 0; i < hlgDeliveredF15.length; i += 1) hlgAbsSum += Math.abs(hlgDeliveredF15[i] - hlgProxyF15[i]);
      const hlgMeanAbsDiff = Number((hlgAbsSum / hlgDeliveredF15.length).toFixed(2));
      assert(hlgMeanAbsDiff <= 6, `35a-hlg10: HLG delivery vs SDR proxy meanAbsDiff=${hlgMeanAbsDiff} > 6`);

      // --- 35b: 8-bit Camera Log GPU CST + `asset.reinterpret` + proxy/segment cache invalidation + GPU vs FFmpeg parity ---
      const logAsset = await adopt(slog3Path, "video/mp4");
      const logProxyProfile = { id: "verify-2a-log", maxWidth: 160, maxHeight: 160 };
      const logProxyBefore = (await waitForProxyReady(logAsset, logProxyProfile)).final;
      const logProxyBeforeInterp = logProxyBefore.media.interpretation.picture?.interpretation;
      assert(logProxyBeforeInterp?.codedWidth === 160 && logProxyBeforeInterp?.codedHeight === 90,
        `35b-log: expected unrotated 160x90 proxy before reinterpret, got ${JSON.stringify(logProxyBeforeInterp)}`);

      const base35b = createNleProject({ id: "case-35b-slog3", name: "Case 35b S-Log3", canvas: { width: 320, height: 180 } });
      const proj35b = {
        ...base35b,
        compositions: [{
          ...base35b.compositions[0],
          picture: {
            ...base35b.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [mediaItem("clip-log", logAsset, 0, 1, { frame: { width: 320, height: 180, fit: "fill" } })],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj35b), "utf8");
      const comp35bBefore = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj35b, composition: proj35b.compositions[0].id,
      });
      const segPlan35bBefore = comp35bBefore.planSegments({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        quality: "standard",
      });

      const h35bBefore = await delivery.start({
        document: "timeline.svml",
        destination: "exports/35b-log-before.mp4",
        range: { start: sec(0), end: sec(10, 30) },
        profile: {
          picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" },
        },
      });
      const res35bBefore = await awaitDelivery(h35bBefore, "35b-log-before");
      const rawBeforeF5 = await extractFrameRgb24(res35bBefore.resource.address, 5);
      const beforeGrey = sampleRgb(rawBeforeF5, 320, 60, 45);
      const beforeWarm = sampleRgb(rawBeforeF5, 320, 240, 45);
      assert(Math.abs(beforeGrey[0] - 105) <= 6 && Math.abs(beforeWarm[0] - 132) <= 6,
        `35b-log-before: unexpected baseline untagged RGB grey=${beforeGrey} warm=${beforeWarm}`);

      // Execute `asset.reinterpret` while asset IS referenced by timeline.svml; assertUnused must NOT be called.
      const catBeforeLog = await host.assets.observe();
      const logDocBefore = await host.assets.open({ path: logAsset });
      let assertUnusedCalled = false;
      await host.assets.editAsset({
        kind: "asset.reinterpret",
        expectedGeneration: catBeforeLog.generation,
        asset: { path: logAsset },
        patch: { colorPreset: "s-log3", rotationDegrees: 90 },
      }, async () => {
        assertUnusedCalled = true;
        throw new Error("assertUnused must not be called for non-temporal asset.reinterpret");
      });
      assert(!assertUnusedCalled, "35b-log: asset.reinterpret must not invoke assertUnused");
      const logDocAfter = await host.assets.open({ path: logAsset });
      assert(logDocAfter.media.interpretation.picture?.interpretation.picture.colorPrimaries === "s-gamut3-cine"
        && logDocAfter.media.interpretation.picture?.interpretation.picture.colorTransfer === "s-log3"
        && logDocAfter.media.interpretation.picture?.interpretation.rotationDegrees === 90
        && JSON.stringify(logDocAfter.media.interpretation.domain) === JSON.stringify(logDocBefore.media.interpretation.domain),
        `35b-log: unexpected reinterpreted media doc ${JSON.stringify(logDocAfter.media.interpretation.picture)}`);

      // Segment plan signature must change after asset.reinterpret
      const comp35bAfter = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj35b, composition: proj35b.compositions[0].id,
      });
      const segPlan35bAfter = comp35bAfter.planSegments({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        quality: "standard",
      });
      assert(segPlan35bAfter.segments[0]?.signature !== segPlan35bBefore.segments[0]?.signature,
        "35b-log: segment signature did not change after asset.reinterpret");

      // Proxy cache must invalidate and regenerate with 90deg rotation + 16-bit S-Log3 CST
      const { initial: logProxyInvalidated, final: logProxyAfter } = await waitForProxyReady(logAsset, logProxyProfile);
      assert(logProxyInvalidated.state === "source" && logProxyInvalidated.reason === "generating",
        `35b-log: stale proxy was not invalidated after asset.reinterpret: ${JSON.stringify(logProxyInvalidated)}`);
      const logProxyAfterInterp = logProxyAfter.media.interpretation.picture?.interpretation;
      assert(logProxyAfterInterp?.codedWidth === 90 && logProxyAfterInterp?.codedHeight === 160,
        `35b-log: expected rotated 90x160 proxy after reinterpret, got ${JSON.stringify(logProxyAfterInterp)}`);

      // Update composition canvas to portrait 180x320 matching 90deg rotated video for 1:1 GPU CST parity check
      const base35bPort = createNleProject({ id: "case-35b-slog3-rot", name: "Case 35b S-Log3 Rotated", canvas: { width: 180, height: 320 } });
      const proj35bPort = {
        ...base35bPort,
        compositions: [{
          ...base35bPort.compositions[0],
          picture: {
            ...base35bPort.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [mediaItem("clip-log", logAsset, 0, 1, { frame: { width: 180, height: 320, fit: "fill" } })],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj35bPort), "utf8");

      // Deliver 8-bit S-Log3 via WebGPU CST with smartRender: "auto" (must NOT passthrough-copy!)
      const h35bAfter = await delivery.start({
        document: "timeline.svml",
        destination: "exports/35b-log-after.mp4",
        range: { start: sec(0), end: sec(10, 30) },
        smartRender: { mode: "auto" },
        profile: {
          picture: { width: 180, height: 320, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" },
        },
      });
      const res35bAfter = await awaitDelivery(h35bAfter, "35b-log-after");
      assert((res35bAfter.execution.timings?.smartCopyFrames ?? 0) === 0,
        `35b-log: Smart Render must not passthrough-copy S-Log3/rotated media (smartCopyFrames=${res35bAfter.execution.timings?.smartCopyFrames})`);
      const [rawAfterF5, proxyAfterF5] = await Promise.all([
        extractFrameRgb24(res35bAfter.resource.address, 5),
        extractFrameRgb24(logProxyAfter.media.resource.address, 5),
      ]);
      // After 90deg clockwise rotation of 320x180 -> 180x320:
      // coded TL (60,45) -> displayed TR (135, 60); coded TR (240,45) -> displayed BR (135, 240).
      const afterGreyGpu = sampleRgb(rawAfterF5, 180, 135, 60);
      const afterWarmGpu = sampleRgb(rawAfterF5, 180, 135, 240);
      const afterGreyProxy = sampleRgb(proxyAfterF5, 90, 68, 30);
      const afterWarmProxy = sampleRgb(proxyAfterF5, 90, 68, 120);
      assert(afterGreyGpu[0] >= 113 && afterGreyGpu[0] <= 125 && Math.abs(afterGreyGpu[0] - afterGreyGpu[1]) <= 4,
        `35b-log-after: expected S-Log3 18% grey ~118 on GPU, got ${afterGreyGpu}`);
      assert(afterWarmGpu[0] >= 200 && afterWarmGpu[0] <= 235 && afterWarmGpu[0] - afterWarmGpu[2] >= 120,
        `35b-log-after: expected lifted vivid warm patch on GPU, got ${afterWarmGpu}`);
      const maxGpuProxyDiff = Math.max(
        Math.abs(afterGreyGpu[0] - afterGreyProxy[0]),
        Math.abs(afterGreyGpu[1] - afterGreyProxy[1]),
        Math.abs(afterGreyGpu[2] - afterGreyProxy[2]),
        Math.abs(afterWarmGpu[0] - afterWarmProxy[0]),
        Math.abs(afterWarmGpu[1] - afterWarmProxy[1]),
        Math.abs(afterWarmGpu[2] - afterWarmProxy[2]),
      );
      // Allow <= 8 LSBs to absorb independent OpenH264 SW WebCodecs vs libx264 draft proxy quantization
      // on the ~3x-gain S-Log3 curve (untagged warm baseline is R~132 vs lifted S-Log3 R~205..212).
      assert(maxGpuProxyDiff <= 8,
        `35b-log: GPU CST vs FFmpeg 16-bit .cube CST mismatch maxDiff=${maxGpuProxyDiff} (gpu=${afterGreyGpu}/${afterWarmGpu} vs proxy=${afterGreyProxy}/${afterWarmProxy})`);

      // --- 35c: Premultiplied alpha (auto-detected MKV + reinterpreted ProRes 4444 MOV) ---
      const premulAutoAsset = await adopt(premulAutoPath, "video/x-matroska");
      const premulAutoDoc = await host.assets.open({ path: premulAutoAsset });
      assert(premulAutoDoc.media.interpretation.picture?.interpretation.picture.alphaMode === "premultiplied",
        `35c-premul: expected auto-detected alphaMode=premultiplied, got ${premulAutoDoc.media.interpretation.picture?.interpretation.picture.alphaMode}`);

      const premulProresAsset = await adopt(premulProresPath, "video/quicktime");
      const catBeforePremul = await host.assets.observe();
      await host.assets.editAsset({
        kind: "asset.reinterpret",
        expectedGeneration: catBeforePremul.generation,
        asset: { path: premulProresAsset },
        patch: { alphaMode: "premultiplied" },
      }, async () => { throw new Error("unexpected assertUnused"); });
      const premulProresDoc = await host.assets.open({ path: premulProresAsset });
      assert(premulProresDoc.media.interpretation.picture?.interpretation.picture.alphaMode === "premultiplied",
        `35c-premul: expected ProRes alphaMode=premultiplied after reinterpret`);

      const base35c = createNleProject({ id: "case-35c-premul", name: "Case 35c Premul", canvas: { width: 160, height: 90 } });
      const proj35c = {
        ...base35c,
        compositions: [{
          ...base35c.compositions[0],
          picture: {
            ...base35c.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [
                {
                  id: "clip-premul-auto", kind: "present", source: "media",
                  asset: { path: premulAutoAsset },
                  start: sec(0), duration: sec(1, 2), enabled: true,
                  sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                  picture: { frame: { width: 160, height: 90, fit: "fill" } },
                },
                {
                  id: "clip-premul-prores", kind: "present", source: "media",
                  asset: { path: premulProresAsset },
                  start: sec(1, 2), duration: sec(1, 2), enabled: true,
                  sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                  picture: { frame: { width: 160, height: 90, fit: "fill" } },
                },
              ],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj35c), "utf8");
      const h35c = await delivery.start({
        document: "timeline.svml",
        destination: "exports/35c-premul-over-black.mp4",
        profile: {
          picture: { width: 160, height: 90, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" },
        },
      });
      const res35c = await awaitDelivery(h35c, "35c-premul-over-black");
      const [premulAutoF5, premulProresF20] = await Promise.all([
        extractFrameRgb24(res35c.resource.address, 5),
        extractFrameRgb24(res35c.resource.address, 20),
      ]);
      const pxAuto = sampleRgb(premulAutoF5, 160, 80, 45);
      const pxProres = sampleRgb(premulProresF20, 160, 80, 45);
      // Must remain ~(100, 50, 20) over black, NOT double-premultiplied ~(50, 25, 10)
      for (const [label, px] of [["auto-mkv", pxAuto], ["prores-4444", pxProres]]) {
        assert(Math.abs(px[0] - 100) <= 6 && Math.abs(px[1] - 50) <= 6 && Math.abs(px[2] - 20) <= 6,
          `35c-premul (${label}): expected ~(100,50,20) over black, got (${px.join(",")})`);
      }

      // --- 35d: Multi-audio-stream OBS MKV + SVML `stream="..."` round-trip + `asset.reinterpret` default switch ---
      const multiAudioAsset = await adopt(multiAudioPath, "video/x-matroska");
      const multiDoc = await host.assets.open({ path: multiAudioAsset });
      assert(multiDoc.media.interpretation.audio?.streamIndex === 1,
        `35d-multiaudio: expected deterministic lowest-index default streamIndex=1, got ${multiDoc.media.interpretation.audio?.streamIndex}`);
      assert(multiDoc.media.interpretation.audioStreams?.length === 2,
        `35d-multiaudio: expected 2 audioStreams imported, got ${multiDoc.media.interpretation.audioStreams?.length}`);
      assert(multiDoc.media.interpretation.audioStreams[0]?.language === "eng" && multiDoc.media.interpretation.audioStreams[0]?.title === "Mic"
        && multiDoc.media.interpretation.audioStreams[1]?.language === "jpn" && multiDoc.media.interpretation.audioStreams[1]?.title === "Game",
        `35d-multiaudio: unexpected stream metadata ${JSON.stringify(multiDoc.media.interpretation.audioStreams)}`);

      const base35d = createNleProject({ id: "case-35d-multiaudio", name: "Case 35d Multi-Audio", canvas: { width: 160, height: 90 } });
      const proj35d = {
        ...base35d,
        compositions: [{
          ...base35d.compositions[0],
          audio: {
            ...base35d.compositions[0].audio,
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [
                {
                  id: "a-default", kind: "present", source: "media",
                  asset: { path: multiAudioAsset },
                  start: sec(0), duration: sec(1, 2), enabled: true,
                  sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                },
                {
                  id: "a-pinned-stream2", kind: "present", source: "media",
                  asset: { path: multiAudioAsset },
                  audioStream: 2,
                  start: sec(1, 2), duration: sec(1, 2), enabled: true,
                  sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                },
              ],
            }],
          },
        }],
      };
      const svml35d = serializeNleProject(proj35d);
      assert(svml35d.includes('stream="2"'), `35d-multiaudio: serialized SVML missing stream="2":\n${svml35d}`);
      const reparsed35d = readNleProject(svml35d);
      const reparsedItems = reparsed35d.compositions[0].audio.tracks[0].items;
      assert(reparsedItems[0].audioStream === undefined && reparsedItems[1].audioStream === 2,
        `35d-multiaudio: SVML round-trip lost audioStream: ${JSON.stringify(reparsedItems)}`);
      await writeFile(join(projRoot, "timeline.svml"), svml35d, "utf8");

      const h35dBefore = await delivery.start({
        document: "timeline.svml",
        destination: "exports/35d-dual-stream.wav",
        profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
      });
      const res35dBefore = await awaitDelivery(h35dBefore, "35d-dual-stream");
      const hzDefaultBefore = await probeZeroCrossingHz(res35dBefore.resource.address, 0.05, 0.45);
      const hzPinnedBefore = await probeZeroCrossingHz(res35dBefore.resource.address, 0.55, 0.95);
      assert(Math.abs(hzDefaultBefore - 440) <= 30 && Math.abs(hzPinnedBefore - 1760) <= 60,
        `35d-multiaudio: expected 440Hz/1760Hz dual stream export, got ${hzDefaultBefore.toFixed(1)}Hz / ${hzPinnedBefore.toFixed(1)}Hz`);

      // Switch asset default audio stream from 1 -> 2 via asset.reinterpret without editing SVML!
      const catBeforeAudioSwitch = await host.assets.observe();
      await host.assets.editAsset({
        kind: "asset.reinterpret",
        expectedGeneration: catBeforeAudioSwitch.generation,
        asset: { path: multiAudioAsset },
        patch: { audioStreamIndex: 2 },
      }, async () => { throw new Error("unexpected assertUnused"); });
      const multiDocAfter = await host.assets.open({ path: multiAudioAsset });
      assert(multiDocAfter.media.interpretation.audio?.streamIndex === 2 && multiDocAfter.media.interpretation.audioStreams?.length === 2,
        `35d-multiaudio: unexpected post-reinterpret audio streams ${JSON.stringify(multiDocAfter.media.interpretation)}`);

      const h35dAfter = await delivery.start({
        document: "timeline.svml",
        destination: "exports/35d-after-reinterpret.wav",
        profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
      });
      const res35dAfter = await awaitDelivery(h35dAfter, "35d-after-reinterpret");
      const hzDefaultAfter = await probeZeroCrossingHz(res35dAfter.resource.address, 0.05, 0.45);
      const hzPinnedAfter = await probeZeroCrossingHz(res35dAfter.resource.address, 0.55, 0.95);
      assert(Math.abs(hzDefaultAfter - 1760) <= 60 && Math.abs(hzPinnedAfter - 1760) <= 60,
        `35d-multiaudio: expected default stream switch to 1760Hz, got ${hzDefaultAfter.toFixed(1)}Hz / ${hzPinnedAfter.toFixed(1)}Hz`);

      const c35WallMs = Math.round(performance.now() - c35T0);
      console.log(`  PASS 35-media-2a-hdr-log-premul-multiaudio | hlg10(diff=${hlgMeanAbsDiff}) | slog3(gpu=${afterWarmGpu.join(",")},maxDiff=${maxGpuProxyDiff}) | premul(auto=${pxAuto.join(",")},prores=${pxProres.join(",")}) | audio(${Math.round(hzDefaultBefore)}->${Math.round(hzDefaultAfter)}Hz,stream2=${Math.round(hzPinnedBefore)}Hz) | ${(c35WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "35-media-2a-hdr-log-premul-multiaudio",
        frames: 80, wallMs: c35WallMs, fps: res35a.execution.throughputFps ?? 0,
        capture: res35a.execution.capture, encoder: "cst+premul+audio",
        decMode: res35a.execution.timings?.decoderMode ?? "-",
        decodeMs: res35a.execution.timings?.decodeMs ?? 0,
        renderMs: res35a.execution.timings?.renderMs ?? 0,
        encodeMs: res35a.execution.timings?.encodeMs ?? 0,
        resets: res35a.execution.timings?.decoderResets ?? 0,
        surf: res35a.execution.timings?.peakSurfaces ?? 0,
        leafRast: res35a.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res35a.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats35a.minYavg, maxYdif: stats35a.maxYdif,
      });
    }

    // Case 36: Phase 2D — New @hypit/audio-fine operators (channel-map, deesser, delay, pitch) & animated filter/reverb
    //          + Linear multi-format delivery over dual sinks (mov-prores422hq, mp4-hevc, gif opaque/alpha, png opaque/alpha, jpg, optional webp)
    if (shouldRun("36-audio-2d-operators-and-multiformat-delivery")) {
      const c36T0 = performance.now();
      const warmBefore36 = renderRuntime.warmWorkerStats();
      const probeMonoZeroCrossingHz = async (file, startSec, endSec) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-af", `atrim=start=${startSec}:end=${endSec}`,
          "-f", "f32le", "-ar", "48000", "-ac", "1", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
        const view = new DataView(stdout.buffer, stdout.byteOffset, stdout.byteLength);
        const samples = Math.floor(stdout.byteLength / 4);
        assert(samples > 1000, `36a: too few samples (${samples}) in [${startSec}, ${endSec}]`);
        let crossings = 0;
        let prev = view.getFloat32(0, true);
        for (let i = 1; i < samples; i += 1) {
          const cur = view.getFloat32(i * 4, true);
          if (prev <= 0 && cur > 0) crossings += 1;
          prev = cur;
        }
        return crossings / (samples / 48000);
      };

      // --- 36a: Synthesize deterministic audio probes in parallel ---
      const leftOnlyPath = join(mediaDir, "audio-2d-left-only.wav");
      const sibilantPath = join(mediaDir, "audio-2d-sibilant.wav");
      const impulsePath = join(mediaDir, "audio-2d-impulse.wav");
      const doubleBurstPath = join(mediaDir, "audio-2d-double-burst.wav");
      const sweep2kPath = join(mediaDir, "audio-2d-2k.wav");

      await Promise.all([
        // Left = 440Hz tone (-6 dBFS, rms~0.354), Right = silence (0.5s)
        ffmpeg([
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
          "-af", "volume=4,pan=stereo|c0=c0|c1=0*c0",
          "-c:a", "pcm_s16le", leftOnlyPath,
        ]),
        // 7000Hz stereo sibilance tone (-6 dBFS, 0.5s)
        ffmpeg([
          "-f", "lavfi", "-i", "sine=frequency=7000:sample_rate=48000:duration=0.5",
          "-af", "volume=4",
          "-ac", "2", "-c:a", "pcm_s16le", sibilantPath,
        ]),
        // Short 0.12s 880Hz burst (-6 dBFS) at t=0..0.12s followed by silence (1.0s) for ping-pong delay verification
        ffmpeg([
          "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=0.12",
          "-af", "volume=4,apad=whole_dur=1.0",
          "-ac", "2", "-c:a", "pcm_s16le", impulsePath,
        ]),
        // Two bursts (-6 dBFS, 0.04..0.10s and 0.54..0.60s) for animated reverb mix (0% -> 100%)
        ffmpeg([
          "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=1.0",
          "-af", "volume='if(between(t,0.04,0.10)+between(t,0.54,0.60),4,0)':eval=frame",
          "-ac", "2", "-c:a", "pcm_s16le", doubleBurstPath,
        ]),
        // Steady 2000Hz sine (-6 dBFS, 1.0s) for animated lowpass frequency sweep (300Hz -> 6000Hz)
        ffmpeg([
          "-f", "lavfi", "-i", "sine=frequency=2000:sample_rate=48000:duration=1.0",
          "-af", "volume=4",
          "-ac", "2", "-c:a", "pcm_s16le", sweep2kPath,
        ]),
      ]);

      const [leftOnlyAsset, sibilantAsset, impulseAsset, doubleBurstAsset, sweep2kAsset] = await Promise.all([
        adopt(leftOnlyPath, "audio/wav"),
        adopt(sibilantPath, "audio/wav"),
        adopt(impulsePath, "audio/wav"),
        adopt(doubleBurstPath, "audio/wav"),
        adopt(sweep2kPath, "audio/wav"),
      ]);

      const runAudioOpTest = async (label, assetPath, durTicks, durDen, processes, destName) => {
        const base = createNleProject({ id: `case-36a-${label}`, name: `36a-${label}`, canvas: { width: 160, height: 90 } });
        const proj = {
          ...base,
          compositions: [{
            ...base.compositions[0],
            audio: {
              ...base.compositions[0].audio,
              tracks: [{
                kind: "audio", id: "a1", enabled: true,
                items: [{
                  id: `item-${label}`, kind: "present", source: "media",
                  asset: { path: assetPath },
                  start: sec(0), duration: sec(durTicks, durDen), enabled: true,
                  sourceTime: linearMap(durTicks, durDen, 0, 1, 1, 1),
                  processes,
                }],
              }],
            },
          }],
        };
        const svml = serializeNleProject(proj);
        // Verify strict canonical SVML round-trip for every new audio operator & animation
        readNleProject(svml);
        await writeFile(join(projRoot, "timeline.svml"), svml, "utf8");
        const handle = await delivery.start({
          document: "timeline.svml",
          destination: `exports/36a-${destName}.wav`,
          profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
        });
        return await awaitDelivery(handle, `36a-${label}`);
      };

      // 36a-1: channel-map (fill-left copies left 440Hz tone to right channel)
      const rawLeftRms = await probeStereoWindowRms(leftOnlyPath, 0.05, 0.45);
      assert(rawLeftRms.rmsL > 0.2 && rawLeftRms.rmsR < 0.001, `36a-channel-map: bad probe input ${JSON.stringify(rawLeftRms)}`);
      const resFillLeft = await runAudioOpTest("channel-map", leftOnlyAsset, 1, 2, [{
        id: "op-chmap", operator: { package: "@hypit/audio-fine", symbol: "channel-map" }, enabled: true,
        parameters: { mode: "fill-left", invertLeft: false, invertRight: false, width: 100 },
      }], "channel-map");
      const fillLeftRms = await probeStereoWindowRms(resFillLeft.resource.address, 0.05, 0.45);
      assert(fillLeftRms.rmsL > 0.2 && fillLeftRms.rmsR > 0.2 && Math.abs(fillLeftRms.rmsL - fillLeftRms.rmsR) < 0.02,
        `36a-channel-map: expected symmetric L/R after fill-left, got L=${fillLeftRms.rmsL.toFixed(3)} R=${fillLeftRms.rmsR.toFixed(3)}`);

      // 36a-2: deesser (attenuates 7kHz sibilance band)
      const rawSibRms = await probeStereoWindowRms(sibilantPath, 0.05, 0.45);
      const resDeess = await runAudioOpTest("deesser", sibilantAsset, 1, 2, [{
        id: "op-deess", operator: { package: "@hypit/audio-fine", symbol: "deesser" }, enabled: true,
        parameters: { intensity: 90, maxReduction: 90, frequency: 50, listenSibilance: false },
      }], "deesser");
      const deessRms = await probeStereoWindowRms(resDeess.resource.address, 0.05, 0.45);
      assert(deessRms.rms < rawSibRms.rms * 0.7,
        `36a-deesser: expected 7kHz attenuation (<${(rawSibRms.rms * 0.7).toFixed(3)}), got ${deessRms.rms.toFixed(3)} (raw=${rawSibRms.rms.toFixed(3)})`);

      // 36a-3: delay (ping-pong stereo: 1st echo L @ 250ms, 2nd echo R @ 500ms)
      const resDelay = await runAudioOpTest("delay", impulseAsset, 1, 1, [{
        id: "op-delay", operator: { package: "@hypit/audio-fine", symbol: "delay" }, enabled: true,
        parameters: { timeMs: 250, feedback: 50, dampingHz: 12000, pingPong: true, mix: 50 },
      }], "delay-pingpong");
      const delayTap1 = await probeStereoWindowRms(resDelay.resource.address, 0.27, 0.35);
      const delayTap2 = await probeStereoWindowRms(resDelay.resource.address, 0.52, 0.60);
      assert(delayTap1.rmsL > 0.05 && delayTap1.rmsL > delayTap1.rmsR * 2,
        `36a-delay: expected Left ping-pong echo @ 250ms, got L=${delayTap1.rmsL.toFixed(3)} R=${delayTap1.rmsR.toFixed(3)}`);
      assert(delayTap2.rmsR > 0.02 && delayTap2.rmsR > delayTap2.rmsL * 1.5,
        `36a-delay: expected Right ping-pong echo @ 500ms, got L=${delayTap2.rmsL.toFixed(3)} R=${delayTap2.rmsR.toFixed(3)}`);

      // 36a-4: pitch (+12 semitones doubles 440Hz -> 880Hz while preserving 0.5s duration)
      const resPitch = await runAudioOpTest("pitch", leftOnlyAsset, 1, 2, [{
        id: "op-pitch", operator: { package: "@hypit/audio-fine", symbol: "pitch" }, enabled: true,
        parameters: { semitones: 12, cents: 0 },
      }], "pitch-up12");
      const pitchHz = await probeMonoZeroCrossingHz(resPitch.resource.address, 0.08, 0.42);
      const pitchProbe = await probeMedia(resPitch.resource.address);
      assert(Math.abs(pitchHz - 880) <= 50 && Math.abs(Number(pitchProbe.audio?.duration) - 0.5) <= 0.05,
        `36a-pitch: expected ~880Hz @ 0.5s, got ${pitchHz.toFixed(1)}Hz @ ${pitchProbe.audio?.duration}s`);

      // 36a-5: animated filter.frequency (lowpass sweeps 300Hz -> 6000Hz on 2000Hz sine)
      const resFilterAnim = await runAudioOpTest("filter-anim", sweep2kAsset, 1, 1, [{
        id: "op-filt", operator: { package: "@hypit/audio-fine", symbol: "filter" }, enabled: true,
        parameters: { mode: "lowpass", frequency: 300, width: 1200 },
        animations: {
          frequency: {
            type: "number",
            keyframes: [
              { at: sec(0), value: 300, easing: "linear" },
              { at: sec(9, 10), value: 6000 },
            ],
          },
        },
      }], "filter-sweep");
      const sweepEarly = await probeStereoWindowRms(resFilterAnim.resource.address, 0.04, 0.16);
      const sweepLate = await probeStereoWindowRms(resFilterAnim.resource.address, 0.78, 0.94);
      assert(sweepEarly.rms < 0.06 && sweepLate.rms > 0.20 && sweepLate.rms > sweepEarly.rms * 5,
        `36a-filter-anim: expected lowpass sweep early<0.06 late>0.20 (5x ratio), got early=${sweepEarly.rms.toFixed(3)} late=${sweepLate.rms.toFixed(3)}`);

      // 36a-6: animated reverb.mix (0% on first burst -> 100% on second burst)
      const resReverbAnim = await runAudioOpTest("reverb-anim", doubleBurstAsset, 1, 1, [{
        id: "op-rev", operator: { package: "@hypit/audio-fine", symbol: "reverb" }, enabled: true,
        parameters: { size: 70, decay: 65, damping: 8000, mix: 0 },
        animations: {
          mix: {
            type: "number",
            keyframes: [
              { at: sec(0), value: 0, easing: "hold" },
              { at: sec(4, 10), value: 100 },
            ],
          },
        },
      }], "reverb-anim");
      const revDryTail = await probeStereoWindowRms(resReverbAnim.resource.address, 0.16, 0.24);
      const revWetTail = await probeStereoWindowRms(resReverbAnim.resource.address, 0.66, 0.76);
      assert(revDryTail.rms < 0.005 && revWetTail.rms > 0.015,
        `36a-reverb-anim: expected dry tail <0.005 and wet tail >0.015, got dry=${revDryTail.rms.toFixed(4)} wet=${revWetTail.rms.toFixed(4)}`);

      // --- 36b: Multi-format linear delivery over dual sinks (mov-prores422hq, mp4-hevc, gif, png, jpg, optional webp) ---
      const base36b = createNleProject({ id: "case-36b-multiformat", name: "36b-multiformat", canvas: { width: 160, height: 90 } });
      const proj36b = {
        ...base36b,
        compositions: [{
          ...base36b.compositions[0],
          picture: {
            ...base36b.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [{
                id: "c36-box", kind: "present", source: "component",
                component: { package: "@hypit/picture-elements", symbol: "shape" },
                start: sec(0), duration: sec(1, 2), enabled: true,
                sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                parameters: { kind: "rectangle", fill: { color: "#22ee44", opacity: 1 }, stroke: { color: "#000000", width: 0 } },
                picture: {
                  frame: { width: 40, height: 40, fit: "fill" }, transform: { x: 10, y: 25 },
                  animations: {
                    x: {
                      type: "number",
                      keyframes: [
                        { at: sec(0), value: 10, easing: "linear" },
                        { at: sec(1, 2), value: 110 },
                      ],
                    },
                  },
                },
              }],
            }],
          },
          audio: {
            ...base36b.compositions[0].audio,
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [{
                id: "c36-a", kind: "present", source: "media",
                asset: { path: leftOnlyAsset },
                start: sec(0), duration: sec(1, 2), enabled: true,
                sourceTime: linearMap(1, 2, 0, 1, 1, 1),
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj36b), "utf8");

      const basePic36b = { width: 160, height: 90, frameRate: { numerator: 30, denominator: 1 }, background: "#102030", quality: "standard" };
      const baseAud36b = { sampleRate: 48000, channels: 2 };

      // 36b-1: mov-prores422hq (opaque intermediate MOV + PCM 24-bit)
      const h36Pr422 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/36b-prores422hq.mov",
        profile: { picture: { ...basePic36b, format: "mov-prores422hq" }, audio: baseAud36b },
      });
      const res36Pr422 = await awaitDelivery(h36Pr422, "36b-prores422hq");
      assert(res36Pr422.resource.mediaType === "video/quicktime", `36b-prores422hq: bad mediaType ${res36Pr422.resource.mediaType}`);
      const probePr422 = await probeMedia(res36Pr422.resource.address);
      assert(probePr422.video?.codec_name === "prores" && probePr422.video?.pix_fmt === "yuv422p10le"
        && Number(probePr422.video?.nb_read_frames) === 15 && probePr422.audio?.codec_name === "pcm_s24le",
        `36b-prores422hq: unexpected stream ${JSON.stringify(probePr422)}`);
      const statsPr422 = await probeSignalStats(res36Pr422.resource.address);
      assert(statsPr422.frameCount === 15 && statsPr422.maxYdif > 0.2,
        `36b-prores422hq: expected moving pixels ${JSON.stringify(statsPr422)}`);

      // 36b-2: mp4-hevc (H.265 hvc1 + AAC)
      let hevcEncoderLabel = "skip";
      if (encoders.hasHevcVideotoolbox || encoders.hasLibx265) {
        const h36Hevc = await delivery.start({
          document: "timeline.svml",
          destination: "exports/36b-hevc.mp4",
          profile: { picture: { ...basePic36b, format: "mp4-hevc" }, audio: baseAud36b },
        });
        const res36Hevc = await awaitDelivery(h36Hevc, "36b-hevc");
        hevcEncoderLabel = `${res36Hevc.execution.encoder}(${res36Hevc.execution.hardwareEncoder ? "hw" : "sw"})`;
        assert(res36Hevc.resource.mediaType === "video/mp4", `36b-hevc: bad mediaType ${res36Hevc.resource.mediaType}`);
        const probeHevc = await probeMedia(res36Hevc.resource.address);
        assert(probeHevc.video?.codec_name === "hevc" && Number(probeHevc.video?.nb_read_frames) === 15
          && probeHevc.video?.color_primaries === "bt709" && probeHevc.audio?.codec_name === "aac",
          `36b-hevc: unexpected stream ${JSON.stringify(probeHevc)}`);
        const statsHevc = await probeSignalStats(res36Hevc.resource.address);
        assert(statsHevc.frameCount === 15 && statsHevc.maxYdif > 0.2,
          `36b-hevc: expected moving pixels ${JSON.stringify(statsHevc)}`);
      }

      // 36b-3: gif (opaque + transparent straight-alpha, 2-pass palette, no audio)
      const h36GifOpaque = await delivery.start({
        document: "timeline.svml",
        destination: "exports/36b-opaque.gif",
        profile: { picture: { ...basePic36b, format: "gif", loop: 0 } },
      });
      const res36GifOpaque = await awaitDelivery(h36GifOpaque, "36b-gif-opaque");
      assert(res36GifOpaque.resource.mediaType === "image/gif", `36b-gif-opaque: bad mediaType ${res36GifOpaque.resource.mediaType}`);
      const probeGifOpaque = await probeMedia(res36GifOpaque.resource.address);
      assert(probeGifOpaque.video?.codec_name === "gif" && Number(probeGifOpaque.video?.nb_read_frames) === 15 && probeGifOpaque.audio === undefined,
        `36b-gif-opaque: unexpected stream ${JSON.stringify(probeGifOpaque)}`);

      const h36GifAlpha = await delivery.start({
        document: "timeline.svml",
        destination: "exports/36b-alpha.gif",
        profile: { picture: { ...basePic36b, format: "gif", alpha: "straight", loop: 1 } },
      });
      const res36GifAlpha = await awaitDelivery(h36GifAlpha, "36b-gif-alpha");
      const probeGifAlpha = await probeMedia(res36GifAlpha.resource.address);
      assert(probeGifAlpha.video?.codec_name === "gif" && Number(probeGifAlpha.video?.nb_read_frames) === 15,
        `36b-gif-alpha: unexpected stream ${JSON.stringify(probeGifAlpha)}`);
      const gifAlphaStats = await probeAlphaStats(res36GifAlpha.resource.address);
      assert(gifAlphaStats.minAlpha === 0 && gifAlphaStats.maxAlpha === 255 && gifAlphaStats.transparentPixels > 5000 && gifAlphaStats.opaquePixels > 1000,
        `36b-gif-alpha: expected transparent+opaque pixels, got ${JSON.stringify(gifAlphaStats)}`);

      // 36b-4: png still image (single frame @ f:5, straight alpha)
      const h36Png = await delivery.start({
        document: "timeline.svml",
        destination: "exports/36b-still-f5.png",
        range: { start: sec(5, 30), end: sec(1, 2) },
        profile: { picture: { ...basePic36b, format: "png", alpha: "straight" } },
      });
      const res36Png = await awaitDelivery(h36Png, "36b-png-still");
      assert(res36Png.resource.mediaType === "image/png", `36b-png: bad mediaType ${res36Png.resource.mediaType}`);
      const probePng = await probeMedia(res36Png.resource.address);
      assert(probePng.video?.codec_name === "png" && probePng.video?.width === 160 && probePng.video?.height === 90
        && Number(probePng.video?.nb_read_frames) === 1 && probePng.audio === undefined,
        `36b-png: unexpected stream ${JSON.stringify(probePng)}`);
      const pngAlpha = await probeAlphaStats(res36Png.resource.address);
      assert(pngAlpha.minAlpha === 0 && pngAlpha.maxAlpha === 255, `36b-png: unexpected alpha ${JSON.stringify(pngAlpha)}`);
      const pngBox = await probeFrameGreenBBox(res36Png.resource.address, 0, 160, 90);
      // At frame 5 of 15 (t = 1/3), box x = 10 + 100*(5/15) = 43.3 -> center cx ~ 63.3
      assert(pngBox.count > 1200 && Math.abs(pngBox.cx - 63.3) <= 4,
        `36b-png: expected box center cx~63.3 at f:5, got ${JSON.stringify(pngBox)}`);

      // 36b-5: jpg still image (single frame @ f:10, opaque)
      const h36Jpg = await delivery.start({
        document: "timeline.svml",
        destination: "exports/36b-still-f10.jpg",
        range: { start: sec(10, 30), end: sec(1, 2) },
        profile: { picture: { ...basePic36b, format: "jpg", quality: "high" } },
      });
      const res36Jpg = await awaitDelivery(h36Jpg, "36b-jpg-still");
      assert(res36Jpg.resource.mediaType === "image/jpeg", `36b-jpg: bad mediaType ${res36Jpg.resource.mediaType}`);
      const probeJpg = await probeMedia(res36Jpg.resource.address);
      assert(probeJpg.video?.codec_name === "mjpeg" && probeJpg.video?.width === 160 && probeJpg.video?.height === 90
        && Number(probeJpg.video?.nb_read_frames) === 1 && probeJpg.audio === undefined,
        `36b-jpg: unexpected stream ${JSON.stringify(probeJpg)}`);
      const jpgBox = await probeFrameGreenBBox(res36Jpg.resource.address, 0, 160, 90);
      // At frame 10 of 15 (t = 2/3), box x = 10 + 100*(10/15) = 76.7 -> center cx ~ 96.7
      assert(jpgBox.count > 1200 && Math.abs(jpgBox.cx - 96.7) <= 4,
        `36b-jpg: expected box center cx~96.7 at f:10, got ${JSON.stringify(jpgBox)}`);

      // 36b-5b: in-Worker paginated contact sheet (2x2 labeled JPG)
      const expectedSheetGeom = computeContactSheetGeometry({
        columns: 2, rows: 2, cellWidth: 160, cellHeight: 90, labels: true,
      });
      const h36Sheet = await delivery.start({
        document: "timeline.svml",
        destination: "exports/36b-sheet.jpg",
        profile: {
          picture: {
            ...basePic36b,
            format: "jpg",
            quality: "high",
            frames: [0, 4, 8, 12],
            sheet: { columns: 2, rows: 2, labels: true },
          },
        },
      });
      const res36Sheet = await awaitDelivery(h36Sheet, "36b-contact-sheet");
      assert(res36Sheet.outputs?.length === 1 && res36Sheet.outputs[0].page === 1 && res36Sheet.outputs[0].pages === 1
        && res36Sheet.outputs[0].frames?.length === 4,
        `36b-sheet: unexpected sheet outputs ${JSON.stringify(res36Sheet.outputs)}`);
      const probeSheet = await probeMedia(res36Sheet.resource.address);
      assert(probeSheet.video?.codec_name === "mjpeg"
        && probeSheet.video?.width === expectedSheetGeom.sheetWidth
        && probeSheet.video?.height === expectedSheetGeom.sheetHeight,
        `36b-sheet: unexpected sheet stream ${JSON.stringify(probeSheet.video)} vs expected ${expectedSheetGeom.sheetWidth}x${expectedSheetGeom.sheetHeight}`);
      const sheetRgb = await extractFrameRgb24(res36Sheet.resource.address, 0);
      assert(sheetRgb.length === expectedSheetGeom.sheetWidth * expectedSheetGeom.sheetHeight * 3,
        `36b-sheet: unexpected RGB length ${sheetRgb.length}`);
      let sheetGreenPixels = 0;
      for (let i = 0; i < sheetRgb.length; i += 3) {
        if (sheetRgb[i + 1] > 180 && sheetRgb[i] < 80 && sheetRgb[i + 2] < 80) sheetGreenPixels += 1;
      }
      assert(sheetGreenPixels > 4000,
        `36b-sheet: expected 4 moving green tiles on contact sheet, got only ${sheetGreenPixels} green pixels`);

      // 36b-6: optional animated WebP (only when host FFmpeg ships libwebp_anim)
      if (encoders.hasLibwebpAnim) {
        const h36Webp = await delivery.start({
          document: "timeline.svml",
          destination: "exports/36b-alpha.webp",
          profile: { picture: { ...basePic36b, format: "webp", alpha: "straight", loop: 0 } },
        });
        const res36Webp = await awaitDelivery(h36Webp, "36b-webp");
        assert(res36Webp.resource.mediaType === "image/webp" && (res36Webp.resource.size ?? 0) > 100,
          `36b-webp: invalid webp output ${JSON.stringify(res36Webp.resource)}`);
      }

      // 36b-7: Verify opaque-only formats reject alpha="straight" cleanly
      for (const opaqueFmt of ["mp4-hevc", "mov-prores422hq", "jpg"]) {
        const badHandle = await delivery.start({
          document: "timeline.svml",
          destination: `exports/36b-bad-${opaqueFmt}.out`,
          profile: { picture: { ...basePic36b, format: opaqueFmt, alpha: "straight" } },
        });
        let badFailed = false;
        try {
          await awaitDelivery(badHandle, `36b-bad-${opaqueFmt}`);
        } catch {
          badFailed = true;
        }
        assert(badFailed, `36b-guard: expected straight alpha on ${opaqueFmt} to fail`);
      }

      // Warm Chromium worker must NOT have relaunched across all 6 new formats
      const warmAfter36 = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore36, warmAfter36, 0, "36b-warm-reuse");

      const c36WallMs = Math.round(performance.now() - c36T0);
      console.log(`  PASS 36-audio-2d-operators-and-multiformat-delivery | audio(fillL=${fillLeftRms.rmsR.toFixed(2)},deess=${deessRms.rms.toFixed(2)},pp=${delayTap1.rmsL.toFixed(2)}/${delayTap2.rmsR.toFixed(2)},pitch=${Math.round(pitchHz)}Hz,sweep=${sweepEarly.rms.toFixed(2)}->${sweepLate.rms.toFixed(2)},rev=${revDryTail.rms.toFixed(3)}->${revWetTail.rms.toFixed(3)}) | formats(pr422+hevc[${hevcEncoderLabel}]+gif[o+a]+png[cx=${pngBox.cx.toFixed(1)}]+jpg[cx=${jpgBox.cx.toFixed(1)}]) | ${(c36WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "36-audio-2d-operators-and-multiformat-delivery",
        frames: 62, wallMs: c36WallMs, fps: res36Pr422.execution.throughputFps ?? 0,
        capture: res36Pr422.execution.capture, encoder: `pr422+${hevcEncoderLabel}+gif+img`,
        decMode: res36Pr422.execution.timings?.decoderMode ?? "-",
        decodeMs: res36Pr422.execution.timings?.decodeMs ?? 0,
        renderMs: res36Pr422.execution.timings?.renderMs ?? 0,
        encodeMs: res36Pr422.execution.timings?.encodeMs ?? 0,
        resets: res36Pr422.execution.timings?.decoderResets ?? 0,
        surf: res36Pr422.execution.timings?.peakSurfaces ?? 0,
        leafRast: res36Pr422.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res36Pr422.execution.timings?.staticReuseFrames ?? 0,
        minYavg: statsPr422.minYavg, maxYdif: statsPr422.maxYdif,
      });
    }

    // Case 37: Source video `averageFrameRate` persistence (.media.json + catalog + reinterpret)
    //          & exact rational 120fps -> 24fps 1:1 slow-motion retime
    if (shouldRun("37-media-avg-fps-and-120fps-slowmo")) {
      const c37T0 = performance.now();
      const w37 = 160, h37 = 90, frames37 = 30;
      const raw120Path = join(mediaDir, "media-120fps.rgb");
      const mp4120Path = join(mediaDir, "media-120fps.mp4");
      const rawBuf = Buffer.alloc(frames37 * w37 * h37 * 3, 16);
      for (let f = 0; f < frames37; f += 1) {
        const x0 = 10 + f * 4;
        const x1 = x0 + 24;
        for (let y = 30; y < 60; y += 1) {
          for (let x = x0; x < x1; x += 1) {
            const off = ((f * h37 + y) * w37 + x) * 3;
            rawBuf[off] = 0;
            rawBuf[off + 1] = 255;
            rawBuf[off + 2] = 0;
          }
        }
      }
      await writeFile(raw120Path, rawBuf);
      await ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w37}x${h37}`, "-r", "120", "-i", raw120Path,
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-g", "15", "-bf", "0",
        "-pix_fmt", "yuv420p",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
        "-movflags", "+faststart",
        mp4120Path,
      ]);

      const asset120 = await adopt(mp4120Path, "video/mp4");
      const doc120 = await host.assets.open({ path: asset120 });
      assert(doc120.media.interpretation.picture?.kind === "signal",
        `37: expected signal picture member, got ${JSON.stringify(doc120.media.interpretation.picture)}`);
      const avgFps = doc120.media.interpretation.picture.averageFrameRate;
      assert(avgFps !== undefined && avgFps.numerator === 120 && avgFps.denominator === 1,
        `37: expected .media.json averageFrameRate=120/1, got ${JSON.stringify(avgFps)}`);

      const cat120 = await host.assets.observe();
      const catEntry120 = cat120.entries.find(e => e.reference.path === asset120);
      assert(catEntry120 !== undefined && catEntry120.state === "available"
        && catEntry120.picture?.averageFrameRate?.numerator === 120
        && catEntry120.picture?.averageFrameRate?.denominator === 1,
        `37: expected catalog picture.averageFrameRate=120/1, got ${JSON.stringify(catEntry120)}`);

      // Verify asset.reinterpret preserves averageFrameRate
      await host.assets.editAsset({
        kind: "asset.reinterpret",
        expectedGeneration: cat120.generation,
        asset: { path: asset120 },
        patch: { colorTransfer: "srgb" },
      }, async () => { throw new Error("unexpected assertUnused"); });
      const doc120After = await host.assets.open({ path: asset120 });
      assert(doc120After.media.interpretation.picture?.kind === "signal"
        && doc120After.media.interpretation.picture.averageFrameRate?.numerator === 120
        && doc120After.media.interpretation.picture.averageFrameRate?.denominator === 1,
        `37: asset.reinterpret dropped averageFrameRate: ${JSON.stringify(doc120After.media.interpretation.picture)}`);

      // Conform 120fps -> 24fps using exact rational rate = editRate / sourceAvgFps = 24 / 120 = 1 / 5
      const base37 = createNleProject({
        id: "case-37-120fps-slowmo",
        name: "Case 37 120fps to 24fps",
        canvas: { width: w37, height: h37 },
        editRate: { numerator: 24, denominator: 1 },
      });
      const proj37 = {
        ...base37,
        compositions: [{
          ...base37.compositions[0],
          picture: {
            ...base37.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [{
                id: "clip-120", kind: "present", source: "media",
                asset: { path: asset120 },
                start: sec(0), duration: sec(5, 4), enabled: true,
                sourceTime: linearMap(5, 4, 0, 1, 1, 5),
                picture: { frame: { width: w37, height: h37, fit: "fill" } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj37), "utf8");
      const handle37 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/37-120fps-24fps-slowmo.mp4",
        profile: {
          picture: {
            width: w37, height: h37,
            frameRate: { numerator: 24, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
          },
        },
      });
      const res37 = await awaitDelivery(handle37, "37-120fps-slowmo");
      const probe37 = await probeMedia(res37.resource.address);
      assert(probe37.video?.width === w37 && probe37.video?.height === h37
        && Number(probe37.video?.nb_read_frames) === frames37,
        `37: expected 30 frames @ 160x90, got ${JSON.stringify(probe37.video)}`);
      const stats37 = await probeSignalStats(res37.resource.address);
      const sampleFrames37 = [0, 5, 10, 15, 20, 25, 29];
      const boxes37 = [];
      for (const fIdx of sampleFrames37) {
        const box = await probeFrameGreenBBox(res37.resource.address, fIdx, w37, h37);
        const expectedCx = 22 + fIdx * 4;
        assert(box.count > 400 && Math.abs(box.cx - expectedCx) <= 2.5,
          `37: frame ${fIdx} expected cx~${expectedCx}, got ${JSON.stringify(box)}`);
        if (boxes37.length > 0) {
          assert(box.cx > boxes37[boxes37.length - 1].cx + 10,
            `37: non-monotonic slow-motion frame ${fIdx}: prev=${boxes37[boxes37.length - 1].cx}, cur=${box.cx}`);
        }
        boxes37.push(box);
      }
      const c37WallMs = Math.round(performance.now() - c37T0);
      console.log(`  PASS 37-media-avg-fps-and-120fps-slowmo | avgFps=${avgFps.numerator}/${avgFps.denominator} | cx=${boxes37[0].cx.toFixed(1)}->${boxes37[boxes37.length - 1].cx.toFixed(1)} (${frames37}f@24fps) | ${(c37WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "37-media-avg-fps-and-120fps-slowmo",
        frames: frames37, wallMs: c37WallMs, fps: res37.execution.throughputFps ?? 0,
        capture: res37.execution.capture, encoder: res37.execution.encoder ?? "h264",
        decMode: res37.execution.timings?.decoderMode ?? "-",
        decodeMs: res37.execution.timings?.decodeMs ?? 0,
        renderMs: res37.execution.timings?.renderMs ?? 0,
        encodeMs: res37.execution.timings?.encodeMs ?? 0,
        resets: res37.execution.timings?.decoderResets ?? 0,
        surf: res37.execution.timings?.peakSurfaces ?? 0,
        leafRast: res37.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res37.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats37.minYavg, maxYdif: stats37.maxYdif,
      });
    }

    // Case 38: WebGPU kernel primitives (clipRadius, border, shadow, blur, dissolve) + remaining 3 custom WGSL shaders
    // (chromatic, pixelate, wipe) + non-uniform spatial scale under outer clipRadius + segment-plan invalidation.
    if (shouldRun("38-kernel-primitives-wgsl-and-segment-plan")) {
      const c38T0 = performance.now();
      const w38 = 640;
      const h38 = 360;
      const frames38 = 45;

      const decodeRgb38 = async (file, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", file,
          "-vf", `select=eq(n\\,${frameIndex})`, "-fps_mode", "passthrough", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
        assert(stdout.length === w38 * h38 * 3, `38: unexpected rgb24 bytes ${stdout.length}`);
        return stdout;
      };
      const px38 = (buf, x, y) => {
        const o = (y * w38 + x) * 3;
        return [buf[o], buf[o + 1], buf[o + 2]];
      };
      const shapeRect = (id, color, startSec, durSec, rect, extra = {}) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start: sec(Math.round(startSec * 10), 10),
        duration: sec(Math.round(durSec * 10), 10),
        enabled: true,
        sourceTime: linearMap(Math.round(durSec * 10), 10),
        parameters: { kind: "rectangle", fill: { color, opacity: 1 } },
        picture: {
          frame: { width: rect.width, height: rect.height, fit: "fill" },
          ...((rect.x ?? 0) === 0 && (rect.y ?? 0) === 0 ? {} : { transform: { x: rect.x ?? 0, y: rect.y ?? 0 } }),
          ...extra,
        },
      });

      const base38 = createNleProject({
        id: "case-38-kernel-primitives-and-wgsl",
        name: "Case 38 Kernel Primitives + WGSL",
        canvas: { width: w38, height: h38 },
        editRate: { numerator: 30, denominator: 1 },
      });
      const nestedScaleComp = {
        id: "c38-nonuniform",
        name: "Non-Uniform Scale Child",
        picture: {
          canvas: { width: 100, height: 120 },
          tracks: [{
            id: "nu-v1", kind: "picture", enabled: true,
            items: [shapeRect("nu-rect", "#ff2020", 0, 1.5, { x: 0, y: 0, width: 100, height: 120 }, {
              animations: {
                scaleX: { keyframes: [{ at: sec(0), value: 1.6 }, { edge: "end", at: sec(0), value: 1.6 }] },
                scaleY: { keyframes: [{ at: sec(0), value: 1.2 }, { edge: "end", at: sec(0), value: 1.2 }] },
              },
            })],
          }],
          transitions: [],
        },
        audio: { tracks: [], buses: [], crossfades: [] },
        groups: [],
      };
      const nestedFxComp = {
        id: "c38-fx",
        name: "Effects Quadrant",
        picture: {
          canvas: { width: 280, height: 140 },
          tracks: [
            {
              id: "fx-base", kind: "picture", enabled: true,
              items: [
                // 0..0.5s: sharp red/blue split at x=140 for Gaussian blur verification
                shapeRect("fx-blur-l", "#ff0000", 0, 0.5, { x: 0, y: 0, width: 140, height: 140 }),
                // 0.5..1.0s: opaque black canvas for chromatic aberration fringes
                shapeRect("fx-chroma-bg", "#000000", 0.5, 0.5, { x: 0, y: 0, width: 280, height: 140 }),
                // 1.0..1.5s: red/green step at x=136 for pixelate cell-snap verification (cell [120..160) snaps to x=140 green)
                shapeRect("fx-pix-l", "#ff0000", 1.0, 0.5, { x: 0, y: 0, width: 136, height: 140 }),
              ],
            },
            {
              id: "fx-base-r", kind: "picture", enabled: true,
              items: [
                shapeRect("fx-blur-r", "#0000ff", 0, 0.5, { x: 140, y: 0, width: 140, height: 140 }),
                // 0.5..1.0s: narrow white bar at x=132..148 over black canvas for chromatic aberration verification
                shapeRect("fx-chroma-bar", "#ffffff", 0.5, 0.5, { x: 132, y: 0, width: 16, height: 140 }),
                shapeRect("fx-pix-r", "#00ff00", 1.0, 0.5, { x: 136, y: 0, width: 144, height: 140 }),
              ],
            },
            {
              id: "fx-adj", kind: "picture", enabled: true,
              items: [
                {
                  id: "adj-blur", kind: "adjust",
                  start: sec(0), duration: sec(1, 2), enabled: true,
                  processes: [{
                    id: "p-blur",
                    operator: { package: "@hypit/motion-fine", symbol: "blur" },
                    enabled: true,
                    parameters: { radius: 22 },
                  }],
                },
                {
                  id: "adj-chromatic", kind: "adjust",
                  start: sec(1, 2), duration: sec(1, 2), enabled: true,
                  processes: [{
                    id: "p-chromatic",
                    operator: { package: "@hypit/motion-fine", symbol: "chromatic" },
                    enabled: true,
                    parameters: { offset: 20, angle: 0, intensity: 100 },
                  }],
                },
                {
                  id: "adj-pixelate", kind: "adjust",
                  start: sec(1, 1), duration: sec(1, 2), enabled: true,
                  processes: [{
                    id: "p-pixelate",
                    operator: { package: "@hypit/motion-fine", symbol: "pixelate" },
                    enabled: true,
                    parameters: { cellSize: 40 },
                  }],
                },
              ],
            },
          ],
          transitions: [],
        },
        audio: { tracks: [], buses: [], crossfades: [] },
        groups: [],
      };

      const proj38 = {
        ...base38,
        compositions: [
          {
            ...base38.compositions[0],
            picture: {
              ...base38.compositions[0].picture,
              tracks: [
                {
                  id: "c38-tl", kind: "picture", enabled: true,
                  items: [
                    shapeRect("c38-card", "#ff2020", 0, 1.5, { x: 30, y: 20, width: 140, height: 120 }, {
                      processes: [
                        { id: "p-border", operator: { package: "@hypit/motion-fine", symbol: "border" }, enabled: true, parameters: { color: "#00ff40", width: 10 } },
                        { id: "p-round", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 40 } },
                        { id: "p-shadow", operator: { package: "@hypit/motion-fine", symbol: "shadow" }, enabled: true, parameters: { color: "#2060ff", opacity: 100, offset: [24, 18], blur: 10 } },
                      ],
                    }),
                  ],
                },
                {
                  id: "c38-tm", kind: "picture", enabled: true,
                  items: [{
                    id: "c38-nu-host", kind: "present", source: "composition", composition: "c38-nonuniform",
                    start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                    picture: {
                      frame: { width: 100, height: 120, fit: "fill" }, transform: { x: 200, y: 20 },
                      processes: [
                        { id: "p-nu-round", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 36 } },
                      ],
                    },
                  }],
                },
                {
                  id: "c38-tr", kind: "picture", enabled: true,
                  items: [{
                    id: "c38-fx-host", kind: "present", source: "composition", composition: "c38-fx",
                    start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                    picture: { frame: { width: 280, height: 140, fit: "fill" }, transform: { x: 340, y: 20 } },
                  }],
                },
                {
                  id: "c38-bot", kind: "picture", enabled: true,
                  items: [
                    shapeRect("c38-b1", "#ff0000", 0, 0.5, { x: 20, y: 195, width: 600, height: 150 }),
                    shapeRect("c38-b2", "#00ff00", 0.5, 0.5, { x: 20, y: 195, width: 600, height: 150 }),
                    shapeRect("c38-b3", "#0000ff", 1.0, 0.5, { x: 20, y: 195, width: 600, height: 150 }),
                  ],
                },
              ],
              transitions: [
                {
                  id: "tr-dissolve", outgoing: "c38-b1", incoming: "c38-b2", duration: sec(2, 5),
                  operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
                  parameters: { easing: "linear" },
                },
                {
                  id: "tr-wipe", outgoing: "c38-b2", incoming: "c38-b3", duration: sec(2, 5),
                  operator: { package: "@hypit/motion-fine", symbol: "wipe" },
                  parameters: { direction: "right", softness: 4, easing: "linear" },
                },
              ],
            },
          },
          nestedScaleComp,
          nestedFxComp,
        ],
      };

      const svml38 = serializeNleProject(proj38);
      readNleProject(svml38);
      await writeFile(join(projRoot, "timeline.svml"), svml38, "utf8");
      const handle38 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/38-kernel-primitives-wgsl.mp4",
        profile: {
          picture: {
            width: w38, height: h38,
            frameRate: { numerator: 30, denominator: 1 },
            background: "#000000",
            quality: "high",
          },
        },
      });
      const res38 = await awaitDelivery(handle38, "38-kernel-primitives-wgsl");
      const probe38 = await probeMedia(res38.resource.address);
      assert(Number(probe38.video?.nb_read_frames) === frames38,
        `38: expected ${frames38} frames, got ${probe38.video?.nb_read_frames}`);

      const [f7, f15, f22, f30, f37] = await Promise.all([
        decodeRgb38(res38.resource.address, 7),
        decodeRgb38(res38.resource.address, 15),
        decodeRgb38(res38.resource.address, 22),
        decodeRgb38(res38.resource.address, 30),
        decodeRgb38(res38.resource.address, 37),
      ]);

      // 1) Top-left: border + rounding + shadow
      const tlCenter = px38(f7, 100, 80);
      const tlCorner = px38(f7, 35, 25);
      const tlBorder = px38(f7, 165, 80);
      const tlShadow = px38(f7, 110, 148);
      assert(tlCenter[0] > 200 && tlCenter[1] < 55 && tlCenter[2] < 55,
        `38 TL center expected red, got ${JSON.stringify(tlCenter)}`);
      assert(tlCorner[0] < 35 && tlCorner[1] < 35 && tlCorner[2] < 35,
        `38 TL corner expected clipped by rounding, got ${JSON.stringify(tlCorner)}`);
      assert(tlBorder[1] > 170 && tlBorder[0] < 70,
        `38 TL border expected green rim, got ${JSON.stringify(tlBorder)}`);
      assert(tlShadow[2] > 70 && tlShadow[2] > tlShadow[0] + 35,
        `38 TL shadow expected blue drop shadow, got ${JSON.stringify(tlShadow)}`);

      // 2) Top-mid: non-uniform animated spatial scale inside outer clipRadius=36
      const tmCenter = px38(f7, 250, 80);
      const tmCorner = px38(f7, 204, 24);
      assert(tmCenter[0] > 200 && tmCenter[1] < 55 && tmCenter[2] < 55,
        `38 TM center expected red, got ${JSON.stringify(tmCenter)}`);
      assert(tmCorner[0] < 35 && tmCorner[1] < 35 && tmCorner[2] < 35,
        `38 TM corner expected outer clipRadius preserved across non-uniform scale, got ${JSON.stringify(tmCorner)}`);

      // 3) Top-right: kernel Gaussian blur (f7), WGSL chromatic (f22), WGSL pixelate (f37)
      const blurSeam = px38(f7, 480, 90);
      assert(blurSeam[0] > 70 && blurSeam[2] > 70 && blurSeam[1] < 40,
        `38 TR blur seam expected purple blend, got ${JSON.stringify(blurSeam)}`);
      const chromaLeft = px38(f22, 460, 90);
      const chromaRight = px38(f22, 500, 90);
      assert(chromaLeft[0] > 180 && chromaLeft[1] < 45 && chromaLeft[2] < 45,
        `38 TR chromatic left fringe expected red, got ${JSON.stringify(chromaLeft)}`);
      assert(chromaRight[2] > 180 && chromaRight[0] < 45 && chromaRight[1] < 45,
        `38 TR chromatic right fringe expected blue, got ${JSON.stringify(chromaRight)}`);
      const pixSnapped = px38(f37, 466, 90); // local x=126 inside red (<136), snapped to cell [120..160) center x=140 green!
      assert(pixSnapped[1] > 180 && pixSnapped[0] < 45,
        `38 TR pixelate cell snap expected green at local x=126, got ${JSON.stringify(pixSnapped)}`);

      // 4) Bottom: kernel dissolve midpoint (f15) + WGSL wipe midpoint (f30)
      const disLeft = px38(f15, 100, 270);
      const disRight = px38(f15, 540, 270);
      assert(disLeft[0] > 80 && disLeft[0] < 175 && disLeft[1] > 80 && disLeft[1] < 175 && disLeft[2] < 35
        && disRight[0] > 80 && disRight[0] < 175 && disRight[1] > 80 && disRight[1] < 175 && disRight[2] < 35,
        `38 Bot dissolve midpoint expected 50/50 R+G blend, got L=${JSON.stringify(disLeft)} R=${JSON.stringify(disRight)}`);
      const wipeLeft = px38(f30, 100, 270);
      const wipeRight = px38(f30, 540, 270);
      assert(wipeLeft[2] > 190 && wipeLeft[1] < 45 && wipeRight[1] > 190 && wipeRight[2] < 45,
        `38 Bot wipe midpoint expected left=blue right=green, got L=${JSON.stringify(wipeLeft)} R=${JSON.stringify(wipeRight)}`);

      // 5) Segment cache signature invalidation for blur/border/shadow/dissolve
      const plan38Opts = {
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w38, height: h38, background: "#000000" },
        quality: "high",
      };
      const planSigsFor = async (snapshot) => {
        const comp = await prepareNleCompilation({
          host,
          document: "timeline.svml",
          snapshot,
          composition: snapshot.compositions[0].id,
        });
        return comp.planSegments(plan38Opts).segments.map(s => s.signature).join(",");
      };
      const sig38Base = await planSigsFor(proj38);
      const proj38MutBlur = structuredClone(proj38);
      proj38MutBlur.compositions[2].picture.tracks[2].items[0].processes[0].parameters.radius = 48;
      const proj38MutShadow = structuredClone(proj38);
      proj38MutShadow.compositions[0].picture.tracks[0].items[0].picture.processes[2].parameters.opacity = 35;
      const proj38MutBorder = structuredClone(proj38);
      proj38MutBorder.compositions[0].picture.tracks[0].items[0].picture.processes[0].parameters.width = 24;
      const proj38MutDissolve = structuredClone(proj38);
      proj38MutDissolve.compositions[0].picture.transitions[0].parameters.easing = "ease-in-out";
      const [sigMutBlur, sigMutShadow, sigMutBorder, sigMutDissolve] = await Promise.all([
        planSigsFor(proj38MutBlur),
        planSigsFor(proj38MutShadow),
        planSigsFor(proj38MutBorder),
        planSigsFor(proj38MutDissolve),
      ]);
      assert(sig38Base !== sigMutBlur, "38: mutating blur.radius failed to invalidate segment signature");
      assert(sig38Base !== sigMutShadow, "38: mutating shadow.opacity failed to invalidate segment signature");
      assert(sig38Base !== sigMutBorder, "38: mutating border.width failed to invalidate segment signature");
      assert(sig38Base !== sigMutDissolve, "38: mutating dissolve.easing failed to invalidate segment signature");

      const c38WallMs = Math.round(performance.now() - c38T0);
      console.log(`  PASS 38-kernel-primitives-wgsl-and-segment-plan | round+border+shadow+nonUniformScale+blur+chromatic+pixelate+dissolve+wipe+4xSegSig | ${(c38WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "38-kernel-primitives-wgsl-and-segment-plan",
        frames: frames38, wallMs: c38WallMs, fps: res38.execution.throughputFps ?? 0,
        capture: res38.execution.capture, encoder: res38.execution.encoder ?? "webcodecs",
        decMode: "-",
        decodeMs: res38.execution.timings?.decodeMs ?? 0,
        renderMs: res38.execution.timings?.renderMs ?? 0,
        encodeMs: res38.execution.timings?.encodeMs ?? 0,
        resets: res38.execution.timings?.decoderResets ?? 0,
        surf: res38.execution.timings?.peakSurfaces ?? 0,
        leafRast: res38.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res38.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 39: First-class <present> 2.5D perspective pose (rotation-x/y/z, perspective, backface-visible),
    //          SVML canonical round-trip + obsolete rotation-degrees rejection, perspective foreshortening,
    //          analytical backface culling (including mirrored front-face preservation), and Preview vs Export parity
    if (shouldRun("39-present-25d-pose-and-backface")) {
      const c39T0 = performance.now();
      const w39 = 640, h39 = 360, frames39 = 30;
      const sampleRgb39 = (buf, x, y) => {
        const off = (y * w39 + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const isYellow39 = ([r, g, b]) => r > 180 && g > 150 && b < 80;
      const card25dPath = join(mediaDir, "card-25d-yellow.png");
      await ffmpeg([
        "-f", "lavfi", "-i", "color=c=#ffe000:s=240x180:d=0.1",
        "-frames:v", "1", card25dPath,
      ]);
      const card25dAsset = await adopt(card25dPath, "image/png");

      const base39 = createNleProject({ id: "case-39-present-25d", name: "Case 39 2.5D Pose", canvas: { width: w39, height: h39 } });
      const proj39 = {
        ...base39,
        compositions: [{
          ...base39.compositions[0],
          picture: {
            ...base39.compositions[0].picture,
            tracks: [
              {
                id: "v1", kind: "picture", enabled: true,
                items: [{
                  id: "card-tilt-static", kind: "present", source: "media",
                  asset: { path: card25dAsset },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1),
                  picture: {
                    frame: { width: 240, height: 180, fit: "fill" },
                    transform: {
                      x: 40, y: 90,
                      rotationY: 50, perspective: 450, backfaceVisible: false,
                    },
                  },
                }],
              },
              {
                id: "v2", kind: "picture", enabled: true,
                items: [{
                  id: "card-flip-anim", kind: "present", source: "media",
                  asset: { path: card25dAsset },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1),
                  picture: {
                    frame: { width: 240, height: 180, fit: "fill" },
                    transform: {
                      x: 340, y: 90,
                      perspective: 600, backfaceVisible: false,
                    },
                    animations: {
                      rotationY: {
                        type: "number",
                        keyframes: [
                          { at: sec(0), value: 0, easing: "linear" },
                          { at: sec(1), value: 180 },
                        ],
                      },
                    },
                  },
                }],
              },
              {
                id: "v3", kind: "picture", enabled: true,
                items: [{
                  id: "card-mirrored-front", kind: "present", source: "media",
                  asset: { path: card25dAsset },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1),
                  picture: {
                    frame: { width: 80, height: 50, fit: "fill" },
                    transform: {
                      x: 540, y: 15,
                      mirrored: true, rotationZ: 15, backfaceVisible: false,
                    },
                  },
                }],
              },
            ],
          },
        }],
      };

      const svml39 = serializeNleProject(proj39);
      assert(svml39.includes("<frame ") && svml39.includes("<transform ")
        && svml39.includes('rotation-y="50"') && svml39.includes('perspective="450"')
        && svml39.includes('backface-visible="false"') && svml39.includes('rotation-z="15"')
        && svml39.includes('property="rotationY"') && !svml39.includes("rotation-degrees"),
      `39-25d: unexpected canonical SVML output:\n${svml39}`);
      const reparsed39 = readNleProject(svml39);
      const rItems39 = reparsed39.compositions[0].picture.tracks.map(t => t.items[0]);
      assert(rItems39[0].picture.transform?.rotationY === 50 && rItems39[0].picture.transform?.perspective === 450
        && rItems39[0].picture.transform?.backfaceVisible === false
        && rItems39[1].picture.animations?.rotationY?.keyframes.length === 2
        && rItems39[2].picture.transform?.rotationZ === 15 && rItems39[2].picture.transform?.mirrored === true,
      `39-25d: SVML round-trip mismatch: ${JSON.stringify(rItems39.map(i => i.picture))}`);
      let obsoleteRejected = false;
      try {
        readNleProject(svml39.replace('rotation-z="15"', 'rotation-degrees="15"'));
      } catch {
        obsoleteRejected = true;
      }
      assert(obsoleteRejected, "39-25d: obsolete rotation-degrees attribute was not rejected structurally");

      await writeFile(join(projRoot, "timeline.svml"), svml39, "utf8");

      // Preview capture on frames 3 (front-facing flip) and 24 (culled back-facing flip)
      const comp39 = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: reparsed39,
        composition: reparsed39.compositions[0].id,
        pictureOnly: true,
      });
      const prevProg39 = comp39.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [3, 24],
        canvas: { width: w39, height: h39, background: "#000000", alpha: "opaque" },
      });
      const prevCap39 = await renderRuntime.video.openCapture({
        program: prevProg39,
        picture: { alpha: "opaque", matte: "#000000" },
      });
      let prevPng39F3, prevPng39F24;
      try {
        [prevPng39F3, prevPng39F24] = await prevCap39.captureFrames([0, 1]);
      } finally {
        await prevCap39.close();
      }
      const prevPath39F3 = join(workDir, "c39-preview-f3.png");
      const prevPath39F24 = join(workDir, "c39-preview-f24.png");
      await Promise.all([writeFile(prevPath39F3, prevPng39F3), writeFile(prevPath39F24, prevPng39F24)]);

      const h39Export = await delivery.start({
        document: "timeline.svml",
        destination: "exports/39-present-25d-pose.mp4",
        profile: {
          picture: { width: w39, height: h39, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" },
        },
      });
      const res39 = await awaitDelivery(h39Export, "39-present-25d-pose");
      const probe39 = await probeMedia(res39.resource.address);
      assert(probe39.video?.width === w39 && probe39.video?.height === h39 && Number(probe39.video?.nb_read_frames) === frames39,
        `39-25d: expected ${frames39} frames @ ${w39}x${h39}, got ${JSON.stringify(probe39.video)}`);
      const stats39 = await probeSignalStats(res39.resource.address);

      const [expF3, expF24, prevRgb39F3, prevRgb39F24] = await Promise.all([
        extractFrameRgb24(res39.resource.address, 3),
        extractFrameRgb24(res39.resource.address, 24),
        extractFrameRgb24(prevPath39F3, 0),
        extractFrameRgb24(prevPath39F24, 0),
      ]);

      // 1) True perspective foreshortening on static rotationY=50deg card: left column taller than right column
      const columnYellowSpan = (buf, x) => {
        let minY = h39, maxY = -1;
        for (let y = 0; y < h39; y += 1) {
          if (isYellow39(sampleRgb39(buf, x, y))) {
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
        return maxY >= minY ? (maxY - minY + 1) : 0;
      };
      const leftSpan39 = columnYellowSpan(expF3, 80);
      const rightSpan39 = columnYellowSpan(expF3, 210);
      assert(leftSpan39 >= 180 && rightSpan39 >= 120 && leftSpan39 - rightSpan39 >= 35,
        `39-25d: expected projective foreshortening (leftSpan=${leftSpan39}, rightSpan=${rightSpan39})`);

      // 2) Animated flip card: visible front-face at frame 3 (18deg), analytically culled back-face at frame 24 (144deg)
      const flipFrontPx = sampleRgb39(expF3, 460, 180);
      assert(isYellow39(flipFrontPx), `39-25d: expected front-facing animated card at frame 3, got ${flipFrontPx}`);
      let flipBackMax = 0;
      for (let y = 95; y <= 265; y += 4) {
        for (let x = 345; x <= 575; x += 4) {
          const px = sampleRgb39(expF24, x, y);
          flipBackMax = Math.max(flipBackMax, px[0], px[1], px[2]);
        }
      }
      assert(flipBackMax <= 10, `39-25d: expected culled back-facing card at frame 24 (max=${flipBackMax})`);

      // 3) Mirrored front-facing card with backfaceVisible=false stays visible on both frames
      const mirF3 = sampleRgb39(expF3, 580, 40);
      const mirF24 = sampleRgb39(expF24, 580, 40);
      assert(isYellow39(mirF3) && isYellow39(mirF24),
        `39-25d: expected mirrored front-face visible (f3=${mirF3}, f24=${mirF24})`);

      // 4) Preview vs Export parity
      const psnr39F3 = computeRgbPsnr(expF3, prevRgb39F3);
      const psnr39F24 = computeRgbPsnr(expF24, prevRgb39F24);
      assert(psnr39F3 >= 34 && psnr39F24 >= 34,
        `39-25d: Preview vs Export PSNR mismatch (f3=${psnr39F3}dB, f24=${psnr39F24}dB)`);
      assert((res39.execution.timings?.decoderResets ?? 0) === 0,
        `39-25d: unexpected decoder resets (${res39.execution.timings?.decoderResets})`);
      assert((res39.execution.timings?.float16Surfaces ?? 0) === 0,
        `39-25d: expected zero float16 surfaces on plain 8-bit 2.5D pipeline, got ${res39.execution.timings?.float16Surfaces}`);

      const c39WallMs = Math.round(performance.now() - c39T0);
      console.log(`  PASS 39-present-25d-pose-and-backface | foreshorten(${leftSpan39}px>${rightSpan39}px) | backface(front=${flipFrontPx.join(",")},backMax=${flipBackMax}) | mirror=ok | psnr=${psnr39F3}/${psnr39F24}dB | ${(c39WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "39-present-25d-pose-and-backface",
        frames: frames39, wallMs: c39WallMs, fps: res39.execution.throughputFps ?? 0,
        capture: res39.execution.capture, encoder: res39.execution.encoder ?? "h264",
        decMode: res39.execution.timings?.decoderMode ?? "-",
        decodeMs: res39.execution.timings?.decodeMs ?? 0,
        renderMs: res39.execution.timings?.renderMs ?? 0,
        encodeMs: res39.execution.timings?.encodeMs ?? 0,
        resets: res39.execution.timings?.decoderResets ?? 0,
        surf: res39.execution.timings?.peakSurfaces ?? 0,
        leafRast: res39.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res39.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats39.minYavg, maxYdif: stats39.maxYdif,
      });
    }

    // Case 40: NleComponentScene recursive group + offscreen + multi-consumer Canvas2D layerInputs DAG sharing
    if (shouldRun("40-component-scene-group-and-layer-inputs")) {
      const c40T0 = performance.now();
      const w40 = 480, h40 = 270, frames40 = 10;
      const sampleRgb40 = (buf, x, y) => {
        const off = (y * w40 + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };

      // 1) Verify forward/unknown layerInputs references fail deterministically during compilation
      const base40Bad = createNleProject({ id: "case-40-bad-ref", name: "Case 40 Bad Ref", canvas: { width: w40, height: h40 } });
      const proj40Bad = {
        ...base40Bad,
        compositions: [{
          ...base40Bad.compositions[0],
          picture: {
            ...base40Bad.compositions[0].picture,
            tracks: [{
              id: "c1", kind: "picture", enabled: true,
              items: [{
                id: "bad-scene", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "scene-group-dag" },
                start: sec(0), duration: sec(1, 3), enabled: true,
                sourceTime: linearMap(1, 3),
                parameters: { badForwardRef: true },
                picture: { frame: { width: w40, height: h40, fit: "fill" } },
              }],
            }],
          },
        }],
      };
      let badRefRejected = false;
      try {
        await prepareNleCompilation({
          host,
          document: "timeline.svml",
          snapshot: proj40Bad,
          composition: proj40Bad.compositions[0].id,
          pictureOnly: true,
        });
      } catch (err) {
        badRefRejected = String(err?.message ?? err).includes("non-preceding scene layer");
      }
      assert(badRefRejected, "40-scene-dag: expected forward layerInputs reference to be rejected");

      // 2) Render real scene with offscreen clipped group + visible shared layer + two Canvas2D layerInputs consumers
      const base40 = createNleProject({ id: "case-40-scene-dag", name: "Case 40 Scene DAG", canvas: { width: w40, height: h40 } });
      const proj40 = {
        ...base40,
        compositions: [{
          ...base40.compositions[0],
          picture: {
            ...base40.compositions[0].picture,
            tracks: [{
              id: "c1", kind: "picture", enabled: true,
              items: [{
                id: "dag-scene", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "scene-group-dag" },
                start: sec(0), duration: sec(1, 3), enabled: true,
                sourceTime: linearMap(1, 3),
                parameters: {},
                picture: { frame: { width: w40, height: h40, fit: "fill" } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj40), "utf8");
      const h40Export = await delivery.start({
        document: "timeline.svml",
        destination: "exports/40-component-scene-dag.mp4",
        profile: {
          picture: { width: w40, height: h40, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" },
        },
      });
      const res40 = await awaitDelivery(h40Export, "40-component-scene-dag");
      const probe40 = await probeMedia(res40.resource.address);
      assert(probe40.video?.width === w40 && probe40.video?.height === h40 && Number(probe40.video?.nb_read_frames) === frames40,
        `40-scene-dag: expected ${frames40} frames @ ${w40}x${h40}, got ${JSON.stringify(probe40.video)}`);
      const stats40 = await probeSignalStats(res40.resource.address);
      const f40 = await extractFrameRgb24(res40.resource.address, 5);

      const offscreenSpot = sampleRgb40(f40, 50, 50);
      const sharedDirect = sampleRgb40(f40, 70, 200);
      const canvasABlue = sampleRgb40(f40, 250, 80);
      const canvasARed = sampleRgb40(f40, 315, 80);
      const canvasABadge = sampleRgb40(f40, 400, 80);
      const canvasBFlipYellow = sampleRgb40(f40, 228, 205);
      const canvasBFlipRed = sampleRgb40(f40, 280, 205);
      const canvasBFlipBlue = sampleRgb40(f40, 370, 205);

      assert(offscreenSpot[0] <= 10 && offscreenSpot[1] <= 10 && offscreenSpot[2] <= 10,
        `40-scene-dag: offscreen group leaked onto canvas at (50,50): ${offscreenSpot}`);
      assert(sharedDirect[1] >= 180 && sharedDirect[0] <= 60 && sharedDirect[2] <= 80,
        `40-scene-dag: expected visible green shared-badge at (70,200), got ${sharedDirect}`);
      assert(canvasABlue[2] >= 180 && canvasABlue[0] <= 60,
        `40-scene-dag: expected consumer-a sampled group blue at (250,80), got ${canvasABlue}`);
      assert(canvasARed[0] >= 180 && canvasARed[2] <= 60,
        `40-scene-dag: expected consumer-a sampled group red at (315,80), got ${canvasARed}`);
      assert(canvasABadge[1] >= 180 && canvasABadge[0] <= 60,
        `40-scene-dag: expected consumer-a sampled shared-badge green at (400,80), got ${canvasABadge}`);
      assert(canvasBFlipYellow[0] >= 180 && canvasBFlipYellow[1] >= 160 && canvasBFlipYellow[2] <= 70,
        `40-scene-dag: expected consumer-b flipped clipped yellow edge at (228,205), got ${canvasBFlipYellow}`);
      assert(canvasBFlipRed[0] >= 180 && canvasBFlipRed[2] <= 60,
        `40-scene-dag: expected consumer-b flipped group red at (280,205), got ${canvasBFlipRed}`);
      assert(canvasBFlipBlue[2] >= 180 && canvasBFlipBlue[0] <= 60,
        `40-scene-dag: expected consumer-b flipped group blue at (370,205), got ${canvasBFlipBlue}`);
      assert((res40.execution.timings?.decoderResets ?? 0) === 0,
        `40-scene-dag: unexpected decoder resets (${res40.execution.timings?.decoderResets})`);

      const c40WallMs = Math.round(performance.now() - c40T0);
      console.log(`  PASS 40-component-scene-group-and-layer-inputs | offscreen=hidden | sharedBadge=${sharedDirect.join(",")} | canvasA(B/R/G) | canvasB-flip(Y/R/B) | ${(c40WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "40-component-scene-group-and-layer-inputs",
        frames: frames40, wallMs: c40WallMs, fps: res40.execution.throughputFps ?? 0,
        capture: res40.execution.capture, encoder: res40.execution.encoder ?? "h264",
        decMode: res40.execution.timings?.decoderMode ?? "-",
        decodeMs: res40.execution.timings?.decodeMs ?? 0,
        renderMs: res40.execution.timings?.renderMs ?? 0,
        encodeMs: res40.execution.timings?.encodeMs ?? 0,
        resets: res40.execution.timings?.decoderResets ?? 0,
        surf: res40.execution.timings?.peakSurfaces ?? 0,
        leafRast: res40.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res40.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats40.minYavg, maxYdif: stats40.maxYdif,
      });
    }

    // Case 41: On-demand WebGPU rgba16float intermediate precision
    //          (1) Chained rgb-transfer +2.5 EV -> -2.5 EV highlight recovery (no >1.0 clipping)
    //          (2) Chained rgb-transfer -4.0 EV -> +4.0 EV dark-end precision recovery (no 8-bit banding)
    //          (3) Explicit precision: "rgba16f" WGSL shader >1.0 HDR values surviving into downstream shader
    //          (4) Preview vs Export parity + float16Surfaces telemetry > 0
    if (shouldRun("41-webgpu-rgba16f-precision")) {
      const c41T0 = performance.now();
      const w41 = 640, h41 = 360, frames41 = 10;
      const sampleRgb41 = (buf, x, y) => {
        const off = (y * w41 + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const midGreyPath = join(mediaDir, "mid-grey-808080.png");
      await ffmpeg([
        "-f", "lavfi", "-i", "color=c=#808080:s=210x360:d=0.1",
        "-frames:v", "1", midGreyPath,
      ]);
      const midGreyAsset = await adopt(midGreyPath, "image/png");

      const base41 = createNleProject({ id: "case-41-rgba16f", name: "Case 41 WebGPU rgba16f", canvas: { width: w41, height: h41 } });
      const proj41 = {
        ...base41,
        compositions: [{
          ...base41.compositions[0],
          picture: {
            ...base41.compositions[0].picture,
            tracks: [
              // Left panel: #808080 -> +2.5 EV -> -2.5 EV (must recover ~128 instead of clipped ~116)
              {
                id: "v1-highlight", kind: "picture", enabled: true,
                items: [{
                  id: "c41-highlight", kind: "present", source: "media",
                  asset: { path: midGreyAsset },
                  start: sec(0), duration: sec(1, 3), enabled: true,
                  sourceTime: linearMap(1, 3),
                  picture: {
                    frame: { width: 210, height: 360, fit: "fill" },
                    processes: [
                      { id: "p-ev-up", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: 2.5 } },
                      { id: "p-ev-down", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: -2.5 } },
                    ],
                  },
                }],
              },
              // Middle panel: smooth ramp [32..224] -> -4.0 EV -> +4.0 EV (must recover smooth ramp without 8-bit dark banding)
              {
                id: "v2-shadow-ramp", kind: "picture", enabled: true,
                items: [{
                  id: "c41-ramp", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "hdr-ramp" },
                  start: sec(0), duration: sec(1, 3), enabled: true,
                  sourceTime: linearMap(1, 3),
                  parameters: {},
                  picture: {
                    frame: { width: 210, height: 360, fit: "fill" }, transform: { x: 215 },
                    processes: [
                      { id: "p-dark-down", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: -4.0 } },
                      { id: "p-dark-up", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: 4.0 } },
                    ],
                  },
                }],
              },
              // Right panel: explicit precision="rgba16f" shader (2.0, 1.5, 0.5) -> downstream *0.5 shader -> ~(255, 191, 64)
              {
                id: "v3-hdr-shader", kind: "picture", enabled: true,
                items: [{
                  id: "c41-shader", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "hdr-shader-chain" },
                  start: sec(0), duration: sec(1, 3), enabled: true,
                  sourceTime: linearMap(1, 3),
                  parameters: {},
                  picture: { frame: { width: 210, height: 360, fit: "fill" }, transform: { x: 430 } },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj41), "utf8");

      // Preview capture
      const comp41 = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: proj41,
        composition: proj41.compositions[0].id,
        pictureOnly: true,
      });
      const prevProg41 = comp41.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [4],
        canvas: { width: w41, height: h41, background: "#000000", alpha: "opaque" },
      });
      const prevCap41 = await renderRuntime.video.openCapture({
        program: prevProg41,
        picture: { alpha: "opaque", matte: "#000000" },
      });
      let prevPng41;
      try {
        [prevPng41] = await prevCap41.captureFrames([0]);
      } finally {
        await prevCap41.close();
      }
      const prevPath41 = join(workDir, "c41-preview-f4.png");
      await writeFile(prevPath41, prevPng41);

      const h41Export = await delivery.start({
        document: "timeline.svml",
        destination: "exports/41-webgpu-rgba16f.mp4",
        profile: {
          picture: { width: w41, height: h41, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" },
        },
      });
      const res41 = await awaitDelivery(h41Export, "41-webgpu-rgba16f-precision");
      const probe41 = await probeMedia(res41.resource.address);
      assert(probe41.video?.width === w41 && probe41.video?.height === h41 && Number(probe41.video?.nb_read_frames) === frames41,
        `41-rgba16f: expected ${frames41} frames @ ${w41}x${h41}, got ${JSON.stringify(probe41.video)}`);
      assert((res41.execution.timings?.float16Surfaces ?? 0) > 0,
        `41-rgba16f: expected float16Surfaces > 0, got ${res41.execution.timings?.float16Surfaces}`);

      const [exp41, prev41] = await Promise.all([
        extractFrameRgb24(res41.resource.address, 4),
        extractFrameRgb24(prevPath41, 0),
      ]);

      // 1) Highlight recovery (+2.5 EV -> -2.5 EV on #808080): exact preview ~128, NOT clipped ~116
      const hlPrev = sampleRgb41(prev41, 105, 180);
      const hlExp = sampleRgb41(exp41, 105, 180);
      assert(Math.abs(hlPrev[0] - 128) <= 2 && Math.abs(hlPrev[1] - 128) <= 2 && Math.abs(hlPrev[2] - 128) <= 2,
        `41-rgba16f: highlight recovery failed in preview (expected ~128, clipped=116, got ${hlPrev})`);
      assert(Math.abs(hlExp[0] - 128) <= 4 && Math.abs(hlExp[1] - 128) <= 4 && Math.abs(hlExp[2] - 128) <= 4,
        `41-rgba16f: highlight recovery failed in export (expected ~128, clipped=116, got ${hlExp})`);

      // 2) Dark-end precision recovery (-4.0 EV -> +4.0 EV on ramp [32..224]): check dark half smoothness in preview PNG
      const darkHalfUnique = new Set();
      let maxRampErr = 0;
      for (let dx = 4; dx < 104; dx += 1) {
        const u = (dx + 0.5) / 210;
        const expected = Math.round((0.125 + 0.75 * u) * 255);
        const px = sampleRgb41(prev41, 215 + dx, 180);
        darkHalfUnique.add(px[0]);
        maxRampErr = Math.max(maxRampErr, Math.abs(px[0] - expected));
      }
      assert(darkHalfUnique.size >= 45 && maxRampErr <= 3,
        `41-rgba16f: dark-end -4/+4 EV ramp lost precision (unique=${darkHalfUnique.size}, maxErr=${maxRampErr})`);

      // 3) Explicit precision="rgba16f" shader (2.0, 1.5, 0.5) -> *0.5 -> ~(255, 191, 64)
      const shPrev = sampleRgb41(prev41, 535, 180);
      const shExp = sampleRgb41(exp41, 535, 180);
      assert(shPrev[0] >= 252 && Math.abs(shPrev[1] - 191) <= 3 && Math.abs(shPrev[2] - 64) <= 3,
        `41-rgba16f: shader f16 HDR values clamped in preview (expected ~[255,191,64], clamped=[128,128,64], got ${shPrev})`);
      assert(shExp[0] >= 242 && Math.abs(shExp[1] - 191) <= 10 && Math.abs(shExp[2] - 64) <= 10,
        `41-rgba16f: shader f16 HDR values clamped in export (expected ~[255,191,64], got ${shExp})`);

      // 4) Preview vs Export parity
      const psnr41 = computeRgbPsnr(exp41, prev41);
      assert(psnr41 >= 36, `41-rgba16f: Preview vs Export PSNR too low (${psnr41}dB)`);

      // 5) Cross-primitive & cross-sink precision: rgba16f -> Gaussian blur -> -2.5 EV -> raw-rgba straight-alpha PNG
      // Verifies blur intermediate surfaces stay rgba16float (center stays ~128 instead of clipped ~116)
      // and pipeRgbaPack unpremultiplies rgba16float cleanly into straight alpha with zero NaN or dark halo.
      const w41b = 320, h41b = 180;
      const midGreyAlphaPath = join(mediaDir, "mid-grey-alpha-sq.png");
      await ffmpeg([
        "-f", "lavfi", "-i", `color=c=black@0.0:s=${w41b}x${h41b}:d=0.1,format=rgba`,
        "-f", "lavfi", "-i", "color=c=#808080:s=80x80:d=0.1,format=rgba",
        "-filter_complex", "[0:v][1:v]overlay=120:50:format=auto",
        "-frames:v", "1", midGreyAlphaPath,
      ]);
      const midGreyAlphaAsset = await adopt(midGreyAlphaPath, "image/png");
      const base41b = createNleProject({ id: "case-41b-f16-blur-alpha", name: "Case 41B f16 Blur Raw-RGBA", canvas: { width: w41b, height: h41b } });
      const proj41b = {
        ...base41b,
        compositions: [{
          ...base41b.compositions[0],
          picture: {
            ...base41b.compositions[0].picture,
            tracks: [{
              id: "v1-f16-blur-alpha", kind: "picture", enabled: true,
              items: [{
                id: "c41b-sq", kind: "present", source: "media",
                asset: { path: midGreyAlphaAsset },
                start: sec(0), duration: sec(1, 30), enabled: true,
                sourceTime: linearMap(1, 30),
                picture: {
                  frame: { width: w41b, height: h41b, fit: "fill" },
                  processes: [
                    { id: "p-b-up", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: 2.5 } },
                    { id: "p-b-blur", enabled: true, operator: { package: "@hypit/motion-fine", symbol: "blur" }, parameters: { radius: 8 } },
                    { id: "p-b-down", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: -2.5 } },
                  ],
                },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj41b), "utf8");
      const handle41b = await delivery.start({
        document: "timeline.svml",
        destination: "exports/41b-f16-blur-alpha.png",
        profile: {
          picture: { width: w41b, height: h41b, frameRate: { numerator: 30, denominator: 1 }, format: "png", alpha: "straight", background: "transparent", quality: "high" },
        },
      });
      const res41b = await awaitDelivery(handle41b, "41b-f16-blur-alpha");
      assert((res41b.execution.timings?.float16Surfaces ?? 0) > 0,
        `41b-f16-blur-alpha: expected float16Surfaces > 0 through blur + raw-rgba pack, got ${res41b.execution.timings?.float16Surfaces}`);
      const comp41b = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj41b, composition: proj41b.compositions[0].id, pictureOnly: true,
      });
      const prevProg41b = comp41b.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [0],
        canvas: { width: w41b, height: h41b, background: "transparent", alpha: "straight" },
      });
      const prevCap41b = await renderRuntime.video.openCapture({ program: prevProg41b, picture: { alpha: "straight" } });
      let prevPng41b;
      try {
        [prevPng41b] = await prevCap41b.captureFrames([0]);
      } finally {
        await prevCap41b.close();
      }
      const prevPath41b = join(workDir, "c41b-prev.png");
      await writeFile(prevPath41b, prevPng41b);
      const decodeRgba = async (path) => (await execFileAsync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
      ], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024, timeout: 30_000 })).stdout;
      const [expRgba41b, prevRgba41b] = await Promise.all([decodeRgba(res41b.resource.address), decodeRgba(prevPath41b)]);
      const rgba41bAt = (buf, x, y) => {
        const off = (y * w41b + x) * 4;
        return [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]];
      };
      const center41b = rgba41bAt(expRgba41b, 160, 90);
      const corner41b = rgba41bAt(expRgba41b, 10, 10);
      const edge41b = rgba41bAt(expRgba41b, 120, 90);
      assert(center41b[3] === 255 && Math.abs(center41b[0] - 128) <= 3 && Math.abs(center41b[1] - 128) <= 3 && Math.abs(center41b[2] - 128) <= 3,
        `41b-f16-blur-alpha: +2.5EV->blur->-2.5EV center clipped or corrupted (expected ~[128,128,128,255], clipped=116, got ${center41b})`);
      assert(corner41b[3] === 0,
        `41b-f16-blur-alpha: expected transparent corner alpha=0, got ${corner41b}`);
      assert(edge41b[3] > 40 && edge41b[3] < 220 && Math.abs(edge41b[0] - 128) <= 12,
        `41b-f16-blur-alpha: feathered straight-alpha edge corrupted or premul-darkened (expected ~[128,128,128,midA], got ${edge41b})`);
      const psnr41b = computeRgbPsnr(expRgba41b, prevRgba41b);
      assert(psnr41b >= 42, `41b-f16-blur-alpha: raw-rgba PNG vs Preview RGBA PSNR too low (${psnr41b}dB)`);

      const c41WallMs = Math.round(performance.now() - c41T0);
      console.log(`  PASS 41-webgpu-rgba16f-precision | f16Surfaces=${res41.execution.timings?.float16Surfaces}+${res41b.execution.timings?.float16Surfaces} | +2.5/-2.5EV=${hlPrev.join(",")} | blurAlpha=${center41b.join(",")}/edge=${edge41b.join(",")} | -4/+4EV(uniq=${darkHalfUnique.size},err=${maxRampErr}) | shaderHDR=${shPrev.join(",")} | psnr=${psnr41}/${psnr41b}dB | ${(c41WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "41-webgpu-rgba16f-precision",
        frames: frames41, wallMs: c41WallMs, fps: res41.execution.throughputFps ?? 0,
        capture: res41.execution.capture, encoder: res41.execution.encoder ?? "h264",
        decMode: res41.execution.timings?.decoderMode ?? "-",
        decodeMs: res41.execution.timings?.decodeMs ?? 0,
        renderMs: res41.execution.timings?.renderMs ?? 0,
        encodeMs: res41.execution.timings?.encodeMs ?? 0,
        resets: res41.execution.timings?.decoderResets ?? 0,
        surf: res41.execution.timings?.peakSurfaces ?? 0,
        leafRast: res41.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res41.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 42: canvas-leaf zero-CPU-readback WebGPU bridge (f16 -> Canvas2D + WebGL2 texImage2D)
    //          AND multi-instance 3D WebGL2 Context governance (<= 4 cap, checkpoint eviction, fresh-canvas remount)
    if (shouldRun("42-canvas-leaf-zero-readback-and-3d-context-governance")) {
      const c42T0 = performance.now();

      // Part A: Zero-CPU-readback WebGPU bridge canvas feeding Canvas2D + WebGL2 from animated rgba16f offscreen layer
      const w42a = 480, h42a = 270, frames42a = 10;
      const sampleRgb42a = (buf, x, y) => {
        const off = (y * w42a + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const base42a = createNleProject({ id: "case-42a-canvas-bridge", name: "Case 42A Canvas Bridge", canvas: { width: w42a, height: h42a } });
      const proj42a = {
        ...base42a,
        compositions: [{
          ...base42a.compositions[0],
          picture: {
            ...base42a.compositions[0].picture,
            tracks: [{
              id: "c1", kind: "picture", enabled: true,
              items: [{
                id: "bridge-scene", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "canvas-bridge-scene" },
                start: sec(0), duration: sec(1, 3), enabled: true,
                sourceTime: linearMap(1, 3),
                parameters: {},
                picture: { frame: { width: w42a, height: h42a, fit: "fill" } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj42a), "utf8");
      const handle42a = await delivery.start({
        document: "timeline.svml",
        destination: "exports/42a-canvas-bridge.mp4",
        profile: {
          picture: { width: w42a, height: h42a, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" },
        },
      });
      const res42a = await awaitDelivery(handle42a, "42a-canvas-bridge");
      if (res42a.execution.hardwareGpu) {
        assert((res42a.execution.timings?.canvasInputCpuReadbacks ?? 0) === 0,
          `42a-canvas-bridge: expected zero CPU readbacks on hardware WebGPU, got ${res42a.execution.timings?.canvasInputCpuReadbacks}`);
      }
      assert((res42a.execution.timings?.float16Surfaces ?? 0) > 0,
        `42a-canvas-bridge: expected float16Surfaces > 0 from rgba16f offscreen layer, got ${res42a.execution.timings?.float16Surfaces}`);
      const [f42a0, f42a8] = await Promise.all([
        extractFrameRgb24(res42a.resource.address, 0),
        extractFrameRgb24(res42a.resource.address, 8),
      ]);
      const c2dF0 = sampleRgb42a(f42a0, 120, 135);
      const c2dF8 = sampleRgb42a(f42a8, 120, 135);
      const gl2F0 = sampleRgb42a(f42a0, 360, 135);
      const gl2F8 = sampleRgb42a(f42a8, 360, 135);
      assert(c2dF0[2] >= 190 && c2dF0[0] <= 60, `42a-canvas-bridge: 2D consumer f0 expected blue-dominant, got ${c2dF0}`);
      assert(c2dF8[0] >= 220 && c2dF8[2] <= 90, `42a-canvas-bridge: 2D consumer f8 expected red-dominant, got ${c2dF8}`);
      assert(gl2F0[2] >= 190 && gl2F0[1] <= 60, `42a-canvas-bridge: WebGL2 consumer f0 expected blue-dominant, got ${gl2F0}`);
      assert(gl2F8[1] >= 220 && gl2F8[0] <= 80 && gl2F8[2] <= 90,
        `42a-canvas-bridge: WebGL2 R<->G swapped consumer f8 expected green-dominant, got ${gl2F8}`);

      // Part B: 6 sequential WebGL2 clips (clip 0 is checkpointable sequential) + 2 Canvas2D clips
      // Verify peakWebGlCanvasContexts <= 4 during export AND eviction + fresh-canvas remount + checkpoint restore on scrub-back!
      const w42b = 480, h42b = 270, frames42b = 60;
      const sampleRgb42b = (buf, x, y) => {
        const off = (y * w42b + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const measureBar42b = (buf) => {
        let greenPx = 0;
        for (let x = 80; x < 400; x += 1) {
          const [r, g, b] = sampleRgb42b(buf, x, 135);
          if (g >= 180 && r <= 70 && b <= 110) greenPx += 1;
        }
        return greenPx;
      };
      const base42b = createNleProject({ id: "case-42b-webgl-gov", name: "Case 42B WebGL2 Governance", canvas: { width: w42b, height: h42b } });
      const webglItems42b = [
        {
          id: "gl-clip-0-seq", kind: "present", source: "component",
          component: { package: customPkgName, symbol: "webgl2-checkpoint-leaf" },
          start: sec(0), duration: sec(1, 3), enabled: true,
          sourceTime: linearMap(1, 3),
          parameters: {},
          picture: { frame: { width: 320, height: 180, fit: "fill" }, transform: { x: 80, y: 45 } },
        },
        ...[1, 2, 3, 4, 5].map(idx => ({
          id: `gl-clip-${idx}`, kind: "present", source: "component",
          component: { package: customPkgName, symbol: "webgl2-governed-leaf" },
          start: sec(idx, 3), duration: sec(1, 3), enabled: true,
          sourceTime: linearMap(1, 3),
          parameters: { colorIndex: idx },
          picture: { frame: { width: 320, height: 180, fit: "fill" }, transform: { x: 80, y: 45 } },
        })),
      ];
      const proj42b = {
        ...base42b,
        compositions: [{
          ...base42b.compositions[0],
          picture: {
            ...base42b.compositions[0].picture,
            tracks: [
              { id: "v1-webgl", kind: "picture", enabled: true, items: webglItems42b },
              {
                id: "v2-2d-coexist", kind: "picture", enabled: true,
                items: [
                  {
                    id: "c2d-co-0", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "pure-canvas" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1),
                    parameters: {},
                    picture: { frame: { width: 60, height: 24, fit: "fill" }, transform: { x: 8, y: 8 } },
                  },
                  {
                    id: "c2d-co-1", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "pure-canvas" },
                    start: sec(1), duration: sec(1), enabled: true, sourceTime: linearMap(1),
                    parameters: {},
                    picture: { frame: { width: 60, height: 24, fit: "fill" }, transform: { x: 8, y: 8 } },
                  },
                ],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj42b), "utf8");

      const handle42b = await delivery.start({
        document: "timeline.svml",
        destination: "exports/42b-webgl-governance.mp4",
        profile: {
          picture: { width: w42b, height: h42b, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" },
        },
      });
      const res42b = await awaitDelivery(handle42b, "42b-webgl-governance");
      const peakGl42b = res42b.execution.timings?.peakWebGlCanvasContexts ?? 0;
      assert(peakGl42b >= 1 && peakGl42b <= 4,
        `42b-webgl-governance: expected 1 <= peakWebGlCanvasContexts <= 4 across 6 WebGL2 clips, got ${peakGl42b}`);
      const [exp42bF8, exp42bF15, exp42bF25, exp42bF35, exp42bF45, exp42bF55] = await Promise.all([
        extractFrameRgb24(res42b.resource.address, 8),
        extractFrameRgb24(res42b.resource.address, 15),
        extractFrameRgb24(res42b.resource.address, 25),
        extractFrameRgb24(res42b.resource.address, 35),
        extractFrameRgb24(res42b.resource.address, 45),
        extractFrameRgb24(res42b.resource.address, 55),
      ]);
      const barExpF8 = measureBar42b(exp42bF8);
      assert(Math.abs(barExpF8 - 216) <= 6, `42b-webgl-governance: clip 0 bar width at f8 expected ~216px, got ${barExpF8}px`);
      const pxC1 = sampleRgb42b(exp42bF15, 240, 135); // green
      const pxC2 = sampleRgb42b(exp42bF25, 240, 135); // blue
      const pxC3 = sampleRgb42b(exp42bF35, 240, 135); // yellow
      const pxC4 = sampleRgb42b(exp42bF45, 240, 135); // magenta
      const pxC5 = sampleRgb42b(exp42bF55, 240, 135); // cyan
      assert(pxC1[1] >= 180 && pxC1[0] <= 60 && pxC1[2] <= 60, `42b: clip 1 expected green, got ${pxC1}`);
      assert(pxC2[2] >= 180 && pxC2[0] <= 60, `42b: clip 2 expected blue, got ${pxC2}`);
      assert(pxC3[0] >= 180 && pxC3[1] >= 180 && pxC3[2] <= 60, `42b: clip 3 expected yellow, got ${pxC3}`);
      assert(pxC4[0] >= 180 && pxC4[2] >= 180 && pxC4[1] <= 60, `42b: clip 4 expected magenta, got ${pxC4}`);
      assert(pxC5[1] >= 180 && pxC5[2] >= 180 && pxC5[0] <= 60, `42b: clip 5 expected cyan, got ${pxC5}`);

      // Single-page interactive eviction + fresh-canvas remount + checkpoint restore test:
      // Advance clip 0 frames 0..8 -> visit clips 1..5 (evicting clip 0 & clip 1!) -> scrub back to clip 0 frame 9 & clip 1 frame 15!
      const comp42b = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: proj42b,
        composition: proj42b.compositions[0].id,
        pictureOnly: true,
      });
      const scrubProg42b = comp42b.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w42b, height: h42b, background: "#000000", alpha: "opaque" },
      });
      const scrubCap42b = await renderRuntime.video.openCapture({
        program: scrubProg42b,
        picture: { alpha: "opaque", matte: "#000000" },
      });
      let remountF9Png, remountF15Png;
      try {
        const seqPngs = await scrubCap42b.captureFrames([0, 1, 2, 3, 4, 5, 6, 7, 8, 15, 25, 35, 45, 55, 9, 15]);
        remountF9Png = seqPngs[14];
        remountF15Png = seqPngs[15];
      } finally {
        await scrubCap42b.close();
      }
      const remountF9Path = join(workDir, "c42b-remount-f9.png");
      const remountF15Path = join(workDir, "c42b-remount-f15.png");
      await Promise.all([writeFile(remountF9Path, remountF9Png), writeFile(remountF15Path, remountF15Png)]);
      const [remountF9Rgb, remountF15Rgb] = await Promise.all([
        extractFrameRgb24(remountF9Path, 0),
        extractFrameRgb24(remountF15Path, 0),
      ]);
      // Frame 9 after eviction + checkpoint restore must have step=10 -> barW=240px (vs preroll-only ~72px)!
      const remountBarF9 = measureBar42b(remountF9Rgb);
      assert(Math.abs(remountBarF9 - 240) <= 4,
        `42b-webgl-governance: evicted checkpointable WebGL2 clip 0 failed checkpoint restore on remount (expected ~240px, got ${remountBarF9}px)`);
      const remountPxC1 = sampleRgb42b(remountF15Rgb, 240, 135);
      assert(remountPxC1[1] >= 180 && remountPxC1[0] <= 60 && remountPxC1[2] <= 60,
        `42b-webgl-governance: evicted WebGL2 clip 1 failed fresh-canvas remount (expected green, got ${remountPxC1})`);

      const c42WallMs = Math.round(performance.now() - c42T0);
      console.log(`  PASS 42-canvas-leaf-zero-readback-and-3d-context-governance | cpuReadbacks=${res42a.execution.timings?.canvasInputCpuReadbacks ?? 0} | 2D+WebGL2-bridge=ok | peakWebGL=${peakGl42b}/4 | remount(cpBar=${remountBarF9}px,clip1=${remountPxC1.join(",")}) | ${(c42WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "42-canvas-leaf-zero-readback-and-3d-context-governance",
        frames: frames42a + frames42b, wallMs: c42WallMs, fps: res42b.execution.throughputFps ?? 0,
        capture: res42b.execution.capture, encoder: res42b.execution.encoder ?? "h264",
        decMode: res42b.execution.timings?.decoderMode ?? "-",
        decodeMs: res42b.execution.timings?.decodeMs ?? 0,
        renderMs: res42b.execution.timings?.renderMs ?? 0,
        encodeMs: res42b.execution.timings?.encodeMs ?? 0,
        resets: res42b.execution.timings?.decoderResets ?? 0,
        surf: res42b.execution.timings?.peakSurfaces ?? 0,
        leafRast: res42b.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res42b.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 43: Dual-constraint multi-renderer concurrency budget, Factoring Self-Scheduling (FSS)
    // GOP lane partitioning, and double-buffered WebCodecs render/encode pipeline parity.
    if (shouldRun("43-fss-budget-and-pipelining")) {
      const c43T0 = performance.now();

      // 1. Verify published dual-constraint CPU + RAM + universal auto ceiling (+ runtime learnedCeiling)
      //    computed strictly from RenderClientProfile (including remote browsers independent of host OS/RAM).
      assert(parallelExportBudget({ client: { clientId: "c1", locality: "remote", platform: "darwin", arch: "arm64", hardwareConcurrency: 10, deviceMemoryGiB: 32 }, canvasPixels: 1920 * 1080 }) === 4,
        "FSS budget: remote 10-core/32GiB 1080p must yield min(5, 60, 4) = 4");
      assert(parallelExportBudget({ client: { clientId: "c2", locality: "remote", platform: "darwin", arch: "arm64", hardwareConcurrency: 16, deviceMemoryGiB: 64 }, canvasPixels: 1920 * 1080 }) === 4,
        "FSS budget: remote 16-core/64GiB 1080p must cap at universal auto ceiling 4");
      assert(parallelExportBudget({ client: { clientId: "c3", locality: "remote", platform: "darwin", arch: "arm64", hardwareConcurrency: 16, deviceMemoryGiB: 4 }, canvasPixels: 3840 * 2160 }) === 1,
        "FSS budget: remote 4GiB 4K client must cap by RAM floor((4096-2048)/1536) = 1");
      assert(parallelExportBudget({ client: { clientId: "c3b", locality: "remote", platform: "darwin", arch: "arm64", hardwareConcurrency: 16, deviceMemoryGiB: 6 }, canvasPixels: 3840 * 2160 }) === 2,
        "FSS budget: remote 6GiB 4K client must cap by RAM floor((6144-2048)/1536) = 2");
      assert(parallelExportBudget({ client: { clientId: "c4", locality: "remote", platform: "win32", arch: "x64", gpuRenderer: "NVIDIA GeForce RTX 4080", hardwareConcurrency: 16, deviceMemoryGiB: 32 }, learnedCeiling: 3 }) === 3,
        "FSS budget: runtime learnedCeiling=3 must bound auto budget to 3");
      assert(parallelExportBudget({ client: { clientId: "c5", locality: "remote", platform: "win32", arch: "x64", gpuRenderer: "NVIDIA GeForce RTX 4080", hardwareConcurrency: 4, deviceMemoryGiB: 16 } }) === 2,
        "FSS budget: remote 4-core client must cap by CPU floor(4/2) = 2");
      assert(parallelExportBudget({ client: { clientId: "c6", locality: "remote", platform: "linux", arch: "x64", gpuRenderer: "Google SwiftShader", hardwareConcurrency: 16, deviceMemoryGiB: 32 } }) === 1,
        "FSS budget: remote SwiftShader software GPU must stay at 1 worker");
      assert(parallelExportBudget({ client: { clientId: "c7", locality: "remote", platform: "darwin", arch: "arm64", hardwareGpu: false, hardwareConcurrency: 16, deviceMemoryGiB: 64 } }) === 1,
        "FSS budget: client with hardwareGpu=false must stay at 1 worker");
      assert(parallelExportBudget({ requested: 5 }) === 5 && parallelExportBudget({ requested: 99 }) === 8 && parallelExportBudget({ requested: 0 }) === 1,
        "FSS budget: explicit requested override must clamp to [1, 8]");

      // 2. Verify Factoring Self-Scheduling (Hummel et al. 1992) lane partition invariants.
      for (const [span, fps, workers] of [
        [{ startFrame: 0, endFrameExclusive: 240 }, 30, 4],
        [{ startFrame: 0, endFrameExclusive: 900 }, 30, 5],
        [{ startFrame: 30, endFrameExclusive: 3650 }, 30, 5],
        [{ startFrame: 0, endFrameExclusive: 1397 }, 24, 5],
        [{ startFrame: 0, endFrameExclusive: 120 }, 24, 5],
      ]) {
        const plan = planWorkStealingGopLanes(span, fps, workers);
        const flat = splitWorkStealingGopChunks(span, fps, workers);
        assert(plan.chunks.length === flat.length, "FSS plan chunks must match splitWorkStealingGopChunks");
        assert(plan.chunks[0].startFrame === span.startFrame && plan.chunks.at(-1).endFrameExclusive === span.endFrameExclusive,
          `FSS partition endpoints mismatch for ${JSON.stringify(span)}`);
        for (let i = 1; i < plan.chunks.length; i += 1) {
          assert(plan.chunks[i - 1].endFrameExclusive === plan.chunks[i].startFrame,
            `FSS partition gap/overlap at chunk ${i}`);
        }
        assert(plan.lanes.length >= 1 && plan.lanes.length <= workers, "FSS lane count must be bounded by workers");
        let cursor = 0;
        for (let l = 0; l < plan.lanes.length; l += 1) {
          const lane = plan.lanes[l];
          assert(lane.head === cursor && lane.tail > lane.head, `FSS lane ${l} bounds invalid`);
          cursor = lane.tail;
          // Within every non-final lane (and up to the penultimate chunk of the final lane),
          // FSS chunk durations must be monotonically non-increasing.
          const checkLimit = l === plan.lanes.length - 1 ? lane.tail - 1 : lane.tail;
          for (let i = lane.head + 1; i < checkLimit; i += 1) {
            const prevLen = plan.chunks[i - 1].endFrameExclusive - plan.chunks[i - 1].startFrame;
            const curLen = plan.chunks[i].endFrameExclusive - plan.chunks[i].startFrame;
            assert(curLen <= prevLen, `FSS lane ${l} must decay monotonically (${prevLen} -> ${curLen})`);
          }
        }
        assert(cursor === plan.chunks.length, "FSS lanes must cover all chunks");
      }

      // 3. End-to-end parity check: 240-frame multi-GOP animated MG + video sequence through
      // FSS multi-renderer sharding + double-buffered render/encode pipeline.
      const base43 = createNleProject({ id: "case-43-fss-pipelining", name: "43-fss-budget-and-pipelining", canvas: { width: 1280, height: 720 } });
      const proj43 = {
        ...base43,
        compositions: [{
          ...base43.compositions[0],
          picture: {
            ...base43.compositions[0].picture,
            tracks: [
              {
                id: "fss-v1",
                kind: "picture",
                enabled: true,
                items: [
                  mediaItem("fss-clip-a", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("fss-clip-b", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("fss-clip-c", assets.classicAv, 6, 2, { sourceTime: linearMap(2, 1) }),
                ],
              },
              {
                id: "fss-mg",
                kind: "picture",
                enabled: true,
                items: [{
                  id: "fss-counter",
                  kind: "present",
                  source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0),
                  duration: sec(8),
                  enabled: true,
                  sourceTime: linearMap(8, 1),
                  parameters: { channelIndex: 0 },
                  picture: { frame: { width: 960, height: 480, fit: "contain" }, transform: { x: 160, y: 120 } },
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "fss-a1", enabled: true,
              items: [
                audioMediaItem("fss-tone-a", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                audioMediaItem("fss-tone-b", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                audioMediaItem("fss-tone-c", assets.classicAv, 6, 2, { sourceTime: linearMap(2, 1) }),
              ],
            }],
            buses: [],
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj43), "utf8");
      const h43 = await delivery.start({
        document: "timeline.svml",
        destination: "exports/43-fss-budget-and-pipelining.mp4",
        profile: {
          picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#0b1120", quality: "standard" },
          audio: { sampleRate: 48000, channels: 2 },
        },
      });
      const res43 = await awaitDelivery(h43, "43-fss-budget-and-pipelining");
      const probe43 = await probeMedia(res43.resource.address);
      assert(Number(probe43.video?.nb_read_frames) === 240 && probe43.audio !== undefined,
        `43-fss-budget-and-pipelining: expected 240f + audio, got ${JSON.stringify(probe43)}`);
      // Compare frames spanning every GOP boundary (0, 59, 60, 120, 180, 239) directly against
      // single-frame preview capture truth to verify zero dropped, duplicated, or reordered frames.
      const probeFrames43 = [0, 59, 60, 120, 180, 239];
      const comp43 = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: proj43,
        composition: proj43.compositions[0].id,
        pictureOnly: true,
      });
      const prevProg43 = comp43.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: probeFrames43,
        canvas: { width: 1280, height: 720, background: "#0b1120", alpha: "opaque" },
      });
      const prevCap43 = await renderRuntime.video.openCapture({
        program: prevProg43,
        picture: { alpha: "opaque", matte: "#0b1120" },
      });
      let prevPngs43;
      try {
        prevPngs43 = await prevCap43.captureFrames(probeFrames43.map((_, i) => i));
      } finally {
        await prevCap43.close();
      }
      const minPsnrLimit43 = res43.execution.hardwareEncoder ? 32 : 28;
      let minBoundaryPsnr43 = Number.POSITIVE_INFINITY;
      for (let i = 0; i < probeFrames43.length; i += 1) {
        const f = probeFrames43[i];
        const pngPath = join(workDir, `c43-prev-f${f}.png`);
        await writeFile(pngPath, prevPngs43[i]);
        const [expRgb, prevRgb] = await Promise.all([
          extractFrameRgb24(res43.resource.address, f),
          extractFrameRgb24(pngPath, 0),
        ]);
        const psnr = computeRgbPsnr(expRgb, prevRgb);
        minBoundaryPsnr43 = Math.min(minBoundaryPsnr43, psnr);
        assert(psnr >= minPsnrLimit43,
          `43-fss-budget-and-pipelining: GOP boundary frame ${f} export vs preview mismatch (PSNR=${psnr.toFixed(2)} dB < ${minPsnrLimit43})`);
      }
      const workers43 = res43.execution.timings?.parallelWorkers ?? 1;
      const c43WallMs = Math.round(performance.now() - c43T0);
      console.log(`  PASS 43-fss-budget-and-pipelining | 240f AV | workers=${workers43} | minBoundaryPsnr=${minBoundaryPsnr43.toFixed(1)}dB | ${res43.execution.throughputFps} fps | ${(c43WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "43-fss-budget-and-pipelining",
        frames: 240, wallMs: c43WallMs, fps: res43.execution.throughputFps ?? 0,
        capture: res43.execution.capture, encoder: `webcodecs(${workers43}w)`,
        decMode: res43.execution.timings?.decoderMode ?? "-",
        decodeMs: res43.execution.timings?.decodeMs ?? 0,
        renderMs: res43.execution.timings?.renderMs ?? 0,
        encodeMs: res43.execution.timings?.encodeMs ?? 0,
        resets: res43.execution.timings?.decoderResets ?? 0,
        surf: res43.execution.timings?.peakSurfaces ?? 0,
        leafRast: res43.execution.timings?.leafRasterizations ?? 0,
        staticReuse: res43.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 44: Warm-vs-Cold State-Transition Gauntlet (Frame-0 pixel equivalence across non-integer scale,
    //          portrait 9:16 orientation flip, WebGL2+rgba16f -> Canvas-leaf, and encoded-h264 <-> raw-rgba sinks)
    if (shouldRun("44-warm-state-transition-gauntlet")) {
      const c44T0 = performance.now();
      const warmBefore44 = renderRuntime.warmWorkerStats();
      const decodeRgba44 = async (filePath) => (await execFileAsync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-i", filePath, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
      ], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024, timeout: 30_000 })).stdout;

      // Hop A: 480x270 small 16:9 with WebGL2 canvas leaf + rgba16f HDR grade
      const base44a = createNleProject({ id: "case-44a-small-gl-f16", name: "44A Small GL+f16", canvas: { width: 480, height: 270 } });
      const proj44a = {
        ...base44a,
        compositions: [{
          ...base44a.compositions[0],
          picture: {
            ...base44a.compositions[0].picture,
            tracks: [
              {
                id: "v1-gl", kind: "picture", enabled: true,
                items: [{
                  id: "c44a-gl", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "webgl2-governed-leaf" },
                  start: sec(0), duration: sec(1, 3), enabled: true, sourceTime: linearMap(1, 3),
                  parameters: { colorIndex: 2 },
                  picture: { frame: { width: 240, height: 270, fit: "fill" } },
                }],
              },
              {
                id: "v2-f16", kind: "picture", enabled: true,
                items: [{
                  id: "c44a-hdr", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "hdr-ramp" },
                  start: sec(0), duration: sec(1, 3), enabled: true, sourceTime: linearMap(1, 3),
                  parameters: {},
                  picture: {
                    frame: { width: 240, height: 270, fit: "fill" }, transform: { x: 240 },
                    processes: [
                      { id: "p44-up", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: 2.5 } },
                      { id: "p44-dn", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: -2.5 } },
                    ],
                  },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj44a), "utf8");
      const res44a = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/44a-small-gl-f16.mp4",
        profile: { picture: { width: 480, height: 270, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
      }), "44a-small-gl-f16");
      assert((res44a.execution.timings?.float16Surfaces ?? 0) > 0, "44a: expected float16Surfaces > 0");

      // Hop B: Non-integer ratio (480/1280 = 3/8) jump to 1280x720 Canvas + Video (encoded-h264)
      const base44b = createNleProject({ id: "case-44b-landscape-canvas", name: "44B Landscape Canvas", canvas: { width: 1280, height: 720 } });
      const proj44b = {
        ...base44b,
        compositions: [{
          ...base44b.compositions[0],
          picture: {
            ...base44b.compositions[0].picture,
            tracks: [
              { id: "v1", kind: "picture", enabled: true, items: [mediaItem("c44b-vid", assets.classicAv, 0, 1, { sourceTime: linearMap(1, 1) })] },
              {
                id: "v2", kind: "picture", enabled: true,
                items: [{
                  id: "c44b-mg", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { channelIndex: 0 },
                  picture: { frame: { width: 960, height: 480, fit: "contain" }, transform: { x: 160, y: 120 } },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj44b), "utf8");
      const res44b = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/44b-landscape-canvas.mp4",
        range: { start: sec(0), end: sec(1, 2) },
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#0b1120", quality: "standard" } },
      }), "44b-landscape-canvas");
      const comp44b = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj44b, composition: proj44b.compositions[0].id, pictureOnly: true,
      });
      const prevCap44b = await renderRuntime.video.openCapture({
        program: comp44b.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: [0], canvas: { width: 1280, height: 720, background: "#0b1120", alpha: "opaque" } }),
        picture: { alpha: "opaque", matte: "#0b1120" },
      });
      let prevPng44b;
      try { [prevPng44b] = await prevCap44b.captureFrames([0]); } finally { await prevCap44b.close(); }
      const prevPath44b = join(workDir, "c44b-prev-f0.png");
      await writeFile(prevPath44b, prevPng44b);
      const [exp44bF0, prev44bF0] = await Promise.all([extractFrameRgb24(res44b.resource.address, 0), extractFrameRgb24(prevPath44b, 0)]);
      const psnr44b = computeRgbPsnr(exp44bF0, prev44bF0);
      const minH264Psnr44 = res44b.execution.hardwareEncoder ? 32 : 28;
      assert(psnr44b >= minH264Psnr44,
        `44b-warm-transition (480x270->1280x720): frame 0 warm export vs cold preview mismatch (PSNR=${psnr44b} dB < ${minH264Psnr44})`);

      // Hop C: Portrait 9:16 orientation flip (1280x720 -> 540x960) + raw-rgba straight-alpha ProRes 4444 with Canvas
      const base44c = createNleProject({ id: "case-44c-portrait-alpha", name: "44C Portrait Alpha Canvas", canvas: { width: 540, height: 960 } });
      const proj44c = {
        ...base44c,
        compositions: [{
          ...base44c.compositions[0],
          picture: {
            ...base44c.compositions[0].picture,
            tracks: [{
              id: "v1-portrait", kind: "picture", enabled: true,
              items: [{
                id: "c44c-mg", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-dashboard-card" },
                start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5),
                parameters: { channelIndex: 2 },
                picture: { frame: { width: 500, height: 360, fit: "contain" }, transform: { x: 20, y: 300 } },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj44c), "utf8");
      const res44c = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/44c-portrait-alpha.mov",
        profile: { picture: { width: 540, height: 960, frameRate: { numerator: 30, denominator: 1 }, format: "mov-prores4444", alpha: "straight", background: "transparent", quality: "high" } },
      }), "44c-portrait-alpha");
      const probe44c = await probeMedia(res44c.resource.address);
      assert(probe44c.video?.width === 540 && probe44c.video?.height === 960 && Number(probe44c.video?.nb_read_frames) === 6,
        `44c-portrait-alpha: expected 6f @ 540x960, got ${JSON.stringify(probe44c.video)}`);
      const alpha44c = await probeAlphaStats(res44c.resource.address);
      assert(alpha44c.minAlpha === 0 && alpha44c.maxAlpha === 255,
        `44c-portrait-alpha: expected transparent+opaque alpha range, got ${JSON.stringify(alpha44c)}`);
      const comp44c = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj44c, composition: proj44c.compositions[0].id, pictureOnly: true,
      });
      const prevCap44c = await renderRuntime.video.openCapture({
        program: comp44c.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: [0], canvas: { width: 540, height: 960, background: "transparent", alpha: "straight" } }),
        picture: { alpha: "straight" },
      });
      let prevPng44c;
      try { [prevPng44c] = await prevCap44c.captureFrames([0]); } finally { await prevCap44c.close(); }
      const prevPath44c = join(workDir, "c44c-prev-f0.png");
      await writeFile(prevPath44c, prevPng44c);
      const [exp44cRgba, prev44cRgba] = await Promise.all([decodeRgba44(res44c.resource.address), decodeRgba44(prevPath44c)]);
      const psnr44c = computeRgbPsnr(exp44cRgba, prev44cRgba);
      assert(psnr44c >= 38,
        `44c-portrait-alpha (1280x720->540x960 raw-rgba): frame 0 warm export vs cold preview RGBA mismatch (PSNR=${psnr44c} dB < 38)`);

      // Hop D: Portrait-to-landscape flip back (540x960 raw-rgba -> 1280x720 encoded-h264)
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj44b), "utf8");
      const res44d = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/44d-back-to-landscape.mp4",
        range: { start: sec(0), end: sec(1, 2) },
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#0b1120", quality: "standard" } },
      }), "44d-back-to-landscape");
      const exp44dF0 = await extractFrameRgb24(res44d.resource.address, 0);
      const psnr44d = computeRgbPsnr(exp44dF0, prev44bF0);
      assert(psnr44d >= minH264Psnr44,
        `44d-warm-transition (540x960->1280x720): frame 0 warm export vs cold preview mismatch (PSNR=${psnr44d} dB < ${minH264Psnr44})`);

      const warmAfter44 = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore44, warmAfter44, 0, "44-warm-state-transition-gauntlet");
      const c44WallMs = Math.round(performance.now() - c44T0);
      console.log(`  PASS 44-warm-state-transition-gauntlet | 480x270(gl+f16)->1280x720(${psnr44b}dB)->540x960-portrait-prores(${psnr44c}dB)->1280x720(${psnr44d}dB) | warmReuses=+${warmAfter44.reuses - warmBefore44.reuses} | ${(c44WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "44-warm-state-transition-gauntlet",
        frames: 46, wallMs: c44WallMs, fps: res44d.execution.throughputFps ?? 0,
        capture: res44d.execution.capture, encoder: "warm-gauntlet(wc+prores)",
        decMode: res44d.execution.timings?.decoderMode ?? "-",
        decodeMs: res44d.execution.timings?.decodeMs ?? 0,
        renderMs: res44d.execution.timings?.renderMs ?? 0,
        encodeMs: res44d.execution.timings?.encodeMs ?? 0,
        resets: 0, surf: res44d.execution.timings?.peakSurfaces ?? 0,
        leafRast: res44d.execution.timings?.leafRasterizations ?? 0,
        staticReuse: 0, minYavg: 0, maxYdif: 0,
      });
    }

    // Case 45: Fractional Broadcast FPS (30000/1001 = 29.97fps) FSS multi-worker AV parity
    //          + Multi-Worker FSS encoded-h264 mid-export cancellation & zero-leak recovery
    if (shouldRun("45-fractional-fps-fss-and-cancel")) {
      const c45T0 = performance.now();
      const fps2997 = { numerator: 30000, denominator: 1001 };
      // Exact 240 frames at 30000/1001 fps = 240 * 1001 / 30000 = 1001/125 s (8.008 s) = 3s + 3s + 251/125s
      const base45 = createNleProject({ id: "case-45-2997-fss", name: "45 Fractional 29.97 FSS", canvas: { width: 1280, height: 720 } });
      const proj45 = {
        ...base45,
        compositions: [{
          ...base45.compositions[0],
          picture: {
            ...base45.compositions[0].picture,
            tracks: [
              {
                id: "v1-2997", kind: "picture", enabled: true,
                items: [
                  mediaItem("c45-a", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45-b", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                  {
                    id: "c45-c", kind: "present", source: "media", asset: { path: assets.classicAv },
                    start: sec(6), duration: sec(251, 125), enabled: true,
                    sourceTime: linearMap(251, 125),
                    picture: { frame: fullFrame(1280, 720) },
                  },
                ],
              },
              {
                id: "v2-2997-mg", kind: "picture", enabled: true,
                items: [{
                  id: "c45-mg", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(1001, 125), enabled: true,
                  sourceTime: linearMap(1001, 125),
                  parameters: { channelIndex: 1 },
                  picture: { frame: { width: 960, height: 480, fit: "contain" }, transform: { x: 160, y: 120 } },
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "a1-2997", enabled: true,
              items: [
                audioMediaItem("c45-aa", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                audioMediaItem("c45-ab", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                {
                  id: "c45-ac", kind: "present", source: "media", asset: { path: assets.classicAv },
                  start: sec(6), duration: sec(251, 125), enabled: true,
                  sourceTime: linearMap(251, 125),
                },
              ],
            }],
            buses: [],
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj45), "utf8");
      const res45a = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/45a-2997-fss.mp4",
        profile: {
          picture: { width: 1280, height: 720, frameRate: fps2997, background: "#0b1120", quality: "standard" },
          audio: { sampleRate: 48000, channels: 2 },
        },
      }), "45a-2997-fss");
      const probe45a = await probeMedia(res45a.resource.address);
      assert(Number(probe45a.video?.nb_read_frames) === 240 && probe45a.audio !== undefined,
        `45a-2997-fss: expected exact 240f + audio, got ${JSON.stringify(probe45a)}`);
      const parseRate = (rateStr) => {
        const [num, den = "1"] = String(rateStr ?? "0/1").split("/");
        return Number(num) / Math.max(1, Number(den));
      };
      const avgFps45a = parseRate(probe45a.video?.avg_frame_rate);
      assert(Math.abs(avgFps45a - (30000 / 1001)) < 0.05,
        `45a-2997-fss: expected ~29.97fps avg_frame_rate, got ${probe45a.video?.avg_frame_rate} (${avgFps45a})`);
      const avDriftSec = Math.abs(Number(probe45a.video?.duration ?? 0) - Number(probe45a.audio?.duration ?? 0));
      assert(avDriftSec < 0.05,
        `45a-2997-fss: A/V duration drift too large (${avDriftSec.toFixed(4)}s; v=${probe45a.video?.duration}, a=${probe45a.audio?.duration})`);
      const expectedBudget45 = parallelExportBudget({
        client: localRenderClientProfile(res45a.execution.gpuRenderer === undefined ? undefined : {
          vendor: "",
          renderer: res45a.execution.gpuRenderer,
          hardwareAccelerated: res45a.execution.hardwareGpu ?? true,
        }),
        canvasPixels: 1280 * 720,
      });
      const expectedWorkers45 = planWorkStealingGopLanes(
        { startFrame: 0, endFrameExclusive: 240 },
        fps2997.numerator / fps2997.denominator,
        expectedBudget45,
      ).lanes.length;
      const workers45a = res45a.execution.timings?.parallelWorkers ?? 1;
      assert(workers45a === expectedWorkers45,
        `45a-2997-fss: expected ${expectedWorkers45} FSS workers (budget=${expectedBudget45}), got ${workers45a}`);

      const probeFrames45 = [0, 59, 60, 120, 180, 239];
      const comp45 = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj45, composition: proj45.compositions[0].id, pictureOnly: true,
      });
      const prevCap45 = await renderRuntime.video.openCapture({
        program: comp45.compilePicture({ frameRate: fps2997, frames: probeFrames45, canvas: { width: 1280, height: 720, background: "#0b1120", alpha: "opaque" } }),
        picture: { alpha: "opaque", matte: "#0b1120" },
      });
      let prevPngs45;
      try { prevPngs45 = await prevCap45.captureFrames(probeFrames45.map((_, i) => i)); } finally { await prevCap45.close(); }
      const minPsnr45 = res45a.execution.hardwareEncoder ? 32 : 28;
      let minBoundaryPsnr45 = Number.POSITIVE_INFINITY;
      for (let i = 0; i < probeFrames45.length; i += 1) {
        const f = probeFrames45[i];
        const pngPath = join(workDir, `c45-prev-f${f}.png`);
        await writeFile(pngPath, prevPngs45[i]);
        const [expRgb, prevRgb] = await Promise.all([
          extractFrameRgb24(res45a.resource.address, f),
          extractFrameRgb24(pngPath, 0),
        ]);
        const psnr = computeRgbPsnr(expRgb, prevRgb);
        minBoundaryPsnr45 = Math.min(minBoundaryPsnr45, psnr);
        assert(psnr >= minPsnr45,
          `45a-2997-fss: GOP boundary frame ${f} mismatch (PSNR=${psnr} dB < ${minPsnr45})`);
      }

      // Part B: Multi-worker FSS encoded-h264 mid-export cancellation + immediate clean recovery
      // Extend to 360f (12s) so 4 concurrent workers + double-buffered encodePump are guaranteed mid-flight when cancelled.
      const base45b = createNleProject({ id: "case-45b-fss-cancel", name: "45B FSS Cancel", canvas: { width: 1280, height: 720 } });
      const proj45b = {
        ...base45b,
        compositions: [{
          ...base45b.compositions[0],
          picture: {
            ...base45b.compositions[0].picture,
            tracks: [
              {
                id: "v1-cancel", kind: "picture", enabled: true,
                items: [
                  mediaItem("c45b-1", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45b-2", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45b-3", assets.classicAv, 6, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45b-4", assets.classicAv, 9, 3, { sourceTime: linearMap(3, 1) }),
                ],
              },
              {
                id: "v2-cancel-mg", kind: "picture", enabled: true,
                items: [{
                  id: "c45b-mg", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(12), enabled: true, sourceTime: linearMap(12, 1),
                  parameters: { channelIndex: 3 },
                  picture: { frame: { width: 960, height: 480, fit: "contain" }, transform: { x: 160, y: 120 } },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj45b), "utf8");
      const warmBefore45b = renderRuntime.warmWorkerStats();
      const cancelRel45 = "exports/45b-fss-cancelled.mp4";
      const cancelAbs45 = join(projRoot, cancelRel45);
      const h45b = await delivery.start({
        document: "timeline.svml",
        destination: cancelRel45,
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#0b1120", quality: "high" } },
      });
      let cancelSent45 = false;
      const unsub45b = delivery.subscribe(h45b, (obs) => {
        if (!cancelSent45 && obs.state === "running" && obs.progress.phase === "visual" && obs.progress.completedFrames > 0) {
          cancelSent45 = true;
          delivery.cancel(h45b);
        }
      });
      const fallbackTimer45 = setTimeout(() => {
        if (!cancelSent45) { cancelSent45 = true; delivery.cancel(h45b); }
      }, 220).unref();
      let cancelTerm45;
      try {
        while (true) {
          const obs = delivery.observe(h45b);
          if (obs.state !== "queued" && obs.state !== "running") { cancelTerm45 = obs; break; }
          await new Promise(r => setTimeout(r, 20));
        }
      } finally {
        clearTimeout(fallbackTimer45);
        unsub45b();
      }
      assert(cancelTerm45.state === "cancelled",
        `45b-fss-cancel: expected cancelled state, got ${cancelTerm45.state}`);
      const leftover45b = await stat(cancelAbs45).then(() => true, () => false);
      assert(!leftover45b, `45b-fss-cancel: cancelled multi-worker MP4 left partial output at ${cancelAbs45}`);

      // Immediate post-cancel recovery on the exact same delivery & warm worker (re-running 240f 29.97fps export)
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj45), "utf8");
      const res45c = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/45c-post-fss-cancel-recovery.mp4",
        range: { start: sec(0), end: sec(2) },
        profile: { picture: { width: 1280, height: 720, frameRate: fps2997, background: "#0b1120", quality: "standard" } },
      }), "45c-post-fss-cancel-recovery");
      const probe45c = await probeMedia(res45c.resource.address);
      assert(Number(probe45c.video?.nb_read_frames) === 60,
        `45c-post-fss-cancel-recovery: expected 60f, got ${JSON.stringify(probe45c.video)}`);
      const recRgb45 = await extractFrameRgb24(res45c.resource.address, 0);
      const prevF0Rgb45 = await extractFrameRgb24(join(workDir, "c45-prev-f0.png"), 0);
      const recPsnr45 = computeRgbPsnr(recRgb45, prevF0Rgb45);
      assert(recPsnr45 >= minPsnr45,
        `45c-post-fss-cancel-recovery: frame 0 recovery PSNR mismatch (${recPsnr45} dB < ${minPsnr45})`);
      assert((res45c.execution.timings?.decodeMs ?? 0) < 50,
        `45c-post-fss-cancel-recovery: post-cancel decode stalled (${res45c.execution.timings?.decodeMs}ms/f)`);
      const warmAfter45b = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore45b, warmAfter45b, 0, "45b-fss-cancel");

      const c45WallMs = Math.round(performance.now() - c45T0);
      console.log(`  PASS 45-fractional-fps-fss-and-cancel | 240f@29.97fps(${workers45a}w,drift=${(avDriftSec * 1000).toFixed(1)}ms,minPsnr=${minBoundaryPsnr45.toFixed(1)}dB) | fssCancel+recover(${recPsnr45}dB) | ${(c45WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "45-fractional-fps-fss-and-cancel",
        frames: 300, wallMs: c45WallMs, fps: res45a.execution.throughputFps ?? 0,
        capture: res45a.execution.capture, encoder: `29.97-fss(${workers45a}w)+cancel`,
        decMode: res45a.execution.timings?.decoderMode ?? "-",
        decodeMs: res45a.execution.timings?.decodeMs ?? 0,
        renderMs: res45a.execution.timings?.renderMs ?? 0,
        encodeMs: res45a.execution.timings?.encodeMs ?? 0,
        resets: res45a.execution.timings?.decoderResets ?? 0,
        surf: res45a.execution.timings?.peakSurfaces ?? 0,
        leafRast: res45a.execution.timings?.leafRasterizations ?? 0,
        staticReuse: 0, minYavg: 0, maxYdif: 0,
      });
    }

    // Case 46: Persistent rendered picture preview disk cache (#610) & content-addressed invalidation (#615)
    //          through real NleStudioProductSession across session close/reopen, unrelated edits, and target edits
    if (shouldRun("46-persistent-preview-cache-and-invalidation")) {
      const c46T0 = performance.now();
      const previewCacheDir46 = renderRuntime.picturePreviewDirectory(reg.id);
      await rm(previewCacheDir46, { recursive: true, force: true });

      const badgeItem46 = {
        id: "c46-badge", kind: "present", source: "component",
        component: { package: customPkgName, symbol: "anim-badge" },
        start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
        parameters: { color: "#00ff44", scale: 1 },
        picture: { frame: { width: 220, height: 110, fit: "contain" }, transform: { x: 100, y: 80 } },
      };
      const otherItem46 = {
        id: "c46-other", kind: "present", source: "component",
        component: { package: customPkgName, symbol: "mg-static-slide" },
        start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
        parameters: {},
        picture: { frame: { width: 640, height: 360, fit: "contain" } },
      };
      const base46 = createNleProject({ id: "case-46-preview-cache", name: "46 Preview Disk Cache", canvas: { width: 640, height: 360 } });
      const proj46 = {
        ...base46,
        compositions: [{
          ...base46.compositions[0],
          picture: {
            ...base46.compositions[0].picture,
            tracks: [
              { id: "t1-badge", kind: "picture", enabled: true, items: [badgeItem46] },
              { id: "t2-other", kind: "picture", enabled: true, items: [otherItem46] },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj46), "utf8");

      const awaitSessionPreview = async (session, picSource) => {
        const result = await session.readRenderedPreview({
          kind: "picture.slot",
          target: picSource.target,
          version: picSource.version,
          samplesPerSecond: 2,
          slot: 0,
        }, new AbortController().signal);
        const block = result.blocks?.[0];
        assert(block?.mediaType === "image/png" && block.bytes instanceof Uint8Array && block.bytes.byteLength > 100,
          `46-preview-cache: unexpected rendered preview block ${JSON.stringify(result)}`);
        const files = (await readdir(previewCacheDir46, { recursive: true }))
          .filter(file => typeof file === "string" && file.endsWith(".png"))
          .map(file => join(previewCacheDir46, file))
          .sort();
        return { bytes: Buffer.from(block.bytes), files };
      };

      // 1) Session 1: cold render -> must populate persistent disk cache under previewCacheDir46
      let openCaptureCalls1 = 0;
      const countedExec1 = {
        ...renderRuntime.video,
        openCapture: (...args) => { openCaptureCalls1 += 1; return renderRuntime.video.openCapture(...args); },
      };
      const session1 = await openNleStudioProductSession({
        project: host,
        document: "timeline.svml",
        frameExecutor: countedExec1,
        delivery,
        picturePreviewCacheDir: previewCacheDir46,
        autoSave: false,
      });
      let badgeSource1, diskPath1, bytes1;
      try {
        const tl1 = await session1.observe({ kind: "timeline" });
        badgeSource1 = tl1.value.previewSources["c46-badge"]?.picture;
        assert(badgeSource1?.target?.kind === "component" && typeof badgeSource1?.version === "string",
          `46-preview-cache: expected rendered picture preview source, got ${JSON.stringify(badgeSource1)}`);
        const res1 = await awaitSessionPreview(session1, badgeSource1);
        assert(res1.files.length === 1 && res1.files[0].startsWith(previewCacheDir46),
          `46-preview-cache: preview PNG was not stored in persistent cache dir (${JSON.stringify(res1.files)} vs ${previewCacheDir46})`);
        diskPath1 = res1.files[0];
        bytes1 = await readFile(diskPath1);
        assert(bytes1.length > 100 && bytes1.equals(res1.bytes) && openCaptureCalls1 === 1,
          `46-preview-cache: expected 1 cold capture and non-empty PNG, got calls=${openCaptureCalls1}, bytes=${bytes1.length}`);
      } finally {
        await session1.close();
      }

      // 2) Session 2 (fresh session after close): must hit persistent disk cache with ZERO openCapture calls
      let openCaptureCalls2 = 0;
      const countedExec2 = {
        ...renderRuntime.video,
        openCapture: (...args) => { openCaptureCalls2 += 1; return renderRuntime.video.openCapture(...args); },
      };
      const session2 = await openNleStudioProductSession({
        project: host,
        document: "timeline.svml",
        frameExecutor: countedExec2,
        delivery,
        picturePreviewCacheDir: previewCacheDir46,
        autoSave: false,
      });
      try {
        const tl2 = await session2.observe({ kind: "timeline" });
        const badgeSource2 = tl2.value.previewSources["c46-badge"]?.picture;
        assert(badgeSource2?.target?.kind === "component" && badgeSource2.version === badgeSource1.version,
          `46-preview-cache: content-addressed version changed across clean reopen (${badgeSource1.version} vs ${badgeSource2?.version})`);
        const res2 = await awaitSessionPreview(session2, badgeSource2);
        assert(openCaptureCalls2 === 0,
          `46-preview-cache: reopened session missed persistent disk cache (openCaptureCalls=${openCaptureCalls2})`);
        assert(res2.files.length === 1 && res2.files[0] === diskPath1 && res2.bytes.equals(bytes1),
          `46-preview-cache: reopened session did not reuse exact disk file (${JSON.stringify(res2.files)} vs ${diskPath1})`);

        // 3) Unrelated edit on Track 2 -> c46-badge version MUST remain stable and avoid re-render (#615)
        const stBeforeUnrelated = (await session2.observe({ kind: "status" })).value;
        await session2.command({
          kind: "project.transact",
          expectedProjectRevision: stBeforeUnrelated.projectRevision,
          commands: [{ kind: "item.update", id: "c46-other", enabled: false }],
        });
        const tl3 = await session2.observe({ kind: "timeline" });
        const badgeSource3 = tl3.value.previewSources["c46-badge"]?.picture;
        assert(badgeSource3?.version === badgeSource1.version,
          `46-preview-cache: unrelated track edit busted c46-badge preview version (${badgeSource1.version} -> ${badgeSource3?.version})`);
        await awaitSessionPreview(session2, badgeSource3);
        assert(openCaptureCalls2 === 0,
          `46-preview-cache: unrelated edit triggered unnecessary capture (calls=${openCaptureCalls2})`);

        // 4) Target edit on c46-badge (#00ff44 green -> #ff1133 red) -> version MUST change, re-render, and update pixels
        const stBeforeTarget = (await session2.observe({ kind: "status" })).value;
        await session2.command({
          kind: "project.transact",
          expectedProjectRevision: stBeforeTarget.projectRevision,
          commands: [{
            kind: "picture-item.replace",
            item: { ...badgeItem46, parameters: { color: "#ff1133", scale: 1 } },
          }],
        });
        const tl4 = await session2.observe({ kind: "timeline" });
        const badgeSource4 = tl4.value.previewSources["c46-badge"]?.picture;
        assert(badgeSource4?.target?.kind === "component" && badgeSource4.version !== badgeSource1.version,
          `46-preview-cache: target parameter edit failed to invalidate content-addressed version`);
        const res4 = await awaitSessionPreview(session2, badgeSource4);
        const diskPath4 = res4.files.find(file => file !== diskPath1);
        assert(openCaptureCalls2 === 1 && diskPath4 !== undefined && diskPath4.startsWith(previewCacheDir46),
          `46-preview-cache: target edit did not re-render into a new disk cache entry (calls=${openCaptureCalls2}, files=${JSON.stringify(res4.files)})`);
        const [rgb1, rgb4] = await Promise.all([extractFrameRgb24(diskPath1, 0), extractFrameRgb24(diskPath4, 0)]);
        const diffPsnr46 = computeRgbPsnr(rgb1, rgb4);
        assert(diffPsnr46 < 20,
          `46-preview-cache: edited red badge pixels did not change vs cached green badge (PSNR=${diffPsnr46} dB)`);

        const c46WallMs = Math.round(performance.now() - c46T0);
        console.log(`  PASS 46-persistent-preview-cache-and-invalidation | cold(1)->reopenHit(0)->unrelatedStable(0)->targetEdit(1,psnr=${diffPsnr46}dB) | ${(c46WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "46-persistent-preview-cache-and-invalidation",
          frames: 2, wallMs: c46WallMs, fps: 0,
          capture: "openCapture+diskCache", encoder: "png-preview",
          decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0,
          resets: 0, surf: 0, leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await session2.close();
      }
    }

    // Case 47: Unified physical rotary-shutter motion blur (Stage 2-4 shared engine + Entrance A & B):
    //   1. SVML <motion-blur /> canonical round-trip, invalid rejection, and item.split preservation
    //   2. <present><motion-blur /> transform + 2.5D fast path (rgba16float single-pass), heavy invariant
    //      subtree caching (@hypit/color-fine + shadow), visible mid-flight smear, and stationary zero-cost bypass
    //   3. Boundary fractional-frame extrapolation parity: full MP4 vs mid-flight chunk start vs single-frame PNG still
    //   4. Entrance A (NleComponentSceneLayer.motionBlur), @hypit/text-fine GPU sprite fractional-frame blur,
    //      sequential canvas-leaf once-per-frame freeze protection, and nested <composition> shutter collapse
    //   5. Optimizer static shutter folding preserving Smart Render 100% stream-copy passthrough
    if (shouldRun("47-physical-shutter-motion-blur")) {
      const c47T0 = performance.now();
      const w47 = 640, h47 = 360;
      const fps47 = 30;
      const totalFrames47 = 30;
      const flightFrames47 = 15; // 0..0.5s active flight, 0.5s..1.0s stationary rest
      const cardW47 = 80, cardH47 = 110, cardY47 = 120;
      const flightStartX47 = 40, flightEndX47 = 480;
      const defaultShutterFrac47 = 180 / 360;
      const flightSampleFrame47 = 8;
      const restSampleFrame47 = 22;

      // Helper: measure horizontal extent + intermediate trail pixel count of bright pixels in a vertical band
      const analyzeRowSmear47 = (rgb, yStart, yEnd, isBright, isTrail) => {
        let minX = w47, maxX = -1, brightCount = 0, trailCount = 0;
        for (let y = yStart; y < yEnd; y += 1) {
          for (let x = 0; x < w47; x += 1) {
            const off = (y * w47 + x) * 3;
            const r = rgb[off], g = rgb[off + 1], b = rgb[off + 2];
            if (isBright(r, g, b)) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              brightCount += 1;
            }
            if (isTrail(r, g, b)) trailCount += 1;
          }
        }
        return {
          spanX: maxX >= minX ? maxX - minX + 1 : 0,
          minX,
          maxX,
          brightCount,
          trailCount,
        };
      };

      // Helper: ROI-scoped RGB PSNR (eliminates dilution from unrelated static background area)
      const computeRoiRgbPsnr47 = (a, b, x0, y0, x1, y1) => {
        const rx0 = Math.max(0, Math.floor(x0)), ry0 = Math.max(0, Math.floor(y0));
        const rx1 = Math.min(w47, Math.ceil(x1)), ry1 = Math.min(h47, Math.ceil(y1));
        let mse = 0, count = 0;
        for (let y = ry0; y < ry1; y += 1) {
          for (let x = rx0; x < rx1; x += 1) {
            const off = (y * w47 + x) * 3;
            const dr = a[off] - b[off];
            const dg = a[off + 1] - b[off + 1];
            const db = a[off + 2] - b[off + 2];
            mse += dr * dr + dg * dg + db * db;
            count += 3;
          }
        }
        assert(count > 0, `47-roi-psnr: empty ROI (${rx0},${ry0})..(${rx1},${ry1})`);
        mse /= count;
        return mse === 0 ? 99.99 : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2));
      };

      // 47.1 SVML canonical serialization, round-trip, structural validation, and item.split preservation
      const card47Path = join(mediaDir, "card-47-yellow.png");
      await ffmpeg([
        "-f", "lavfi", "-i", `color=c=#ffe000:s=${cardW47}x${cardH47}:d=0.1`,
        "-frames:v", "1", card47Path,
      ]);
      const card47Asset = await adopt(card47Path, "image/png");

      const makeFlightProject47 = (id, motionBlur) => {
        const base = createNleProject({ id, name: id, canvas: { width: w47, height: h47 } });
        return {
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              tracks: [{
                id: "v1", kind: "picture", enabled: true,
                items: [{
                  id: "fly-card", kind: "present", source: "media",
                  asset: { path: card47Asset },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1),
                  picture: {
                    frame: { width: cardW47, height: cardH47, fit: "fill" }, transform: { x: flightStartX47, y: cardY47, perspective: 600 },
                    ...(motionBlur === undefined ? {} : { motionBlur }),
                    animations: {
                      x: {
                        type: "number",
                        keyframes: [
                          { at: sec(0), value: flightStartX47, easing: "linear" },
                          { at: sec(flightFrames47, fps47), value: flightEndX47, easing: "linear" },
                          { at: sec(totalFrames47, fps47), value: flightEndX47 },
                        ],
                      },
                      rotationY: {
                        type: "number",
                        keyframes: [
                          { at: sec(0), value: -35, easing: "linear" },
                          { at: sec(flightFrames47, fps47), value: 35, easing: "linear" },
                          { at: sec(totalFrames47, fps47), value: 35 },
                        ],
                      },
                    },
                    processes: [
                      {
                        id: "grade47",
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        enabled: true,
                        parameters: { exposure: 0.08, saturation: 0.12 },
                      },
                      {
                        id: "shadow47",
                        operator: { package: "@hypit/motion-fine", symbol: "shadow" },
                        enabled: true,
                        parameters: { offsetX: 6, offsetY: 8, blur: 10, opacity: 45, color: "#000000" },
                      },
                    ],
                  },
                }],
              }],
            },
          }],
        };
      };

      const proj47Default = makeFlightProject47("case-47-shutter-default", {});
      const svml47Default = serializeNleProject(proj47Default);
      assert(svml47Default.includes("<motion-blur />") && !svml47Default.includes("shutter-angle=") && !svml47Default.includes("anchor="),
        `47.1-svml: expected canonical default <motion-blur /> omitting defaults, got:\n${svml47Default}`);
      const reparsed47Default = readNleProject(svml47Default);
      assert(reparsed47Default.compositions[0].picture.tracks[0].items[0].picture.motionBlur !== undefined,
        "47.1-svml: round-trip lost default <motion-blur />");

      const proj47Custom = makeFlightProject47("case-47-shutter-custom", { shutterAngle: 360, anchor: "trailing" });
      const svml47Custom = serializeNleProject(proj47Custom);
      assert(svml47Custom.includes('<motion-blur shutter-angle="360" anchor="trailing" />'),
        `47.1-svml: unexpected custom <motion-blur> SVML:\n${svml47Custom}`);
      const reparsed47Custom = readNleProject(svml47Custom);
      const customMb = reparsed47Custom.compositions[0].picture.tracks[0].items[0].picture.motionBlur;
      assert(customMb?.shutterAngle === 360 && customMb?.anchor === "trailing",
        `47.1-svml: custom motionBlur round-trip mismatch: ${JSON.stringify(customMb)}`);

      for (const badTag of [
        '<motion-blur shutter-angle="0" />',
        '<motion-blur shutter-angle="400" />',
        '<motion-blur anchor="bogus" />',
        '<motion-blur samples="11" />',
      ]) {
        let rejected = false;
        try { readNleProject(svml47Default.replace("<motion-blur />", badTag)); } catch { rejected = true; }
        assert(rejected, `47.1-svml: invalid ${badTag} was not rejected structurally`);
      }

      const split47 = applyNleTransaction(reparsed47Custom, {
        commands: [{ kind: "item.split", id: "fly-card", at: sec(1, 2), rightId: "fly-card-r" }],
      });
      const splitItems47 = split47.compositions[0].picture.tracks[0].items;
      assert(splitItems47.length === 2
        && splitItems47[0].picture.motionBlur?.shutterAngle === 360
        && splitItems47[0].picture.motionBlur?.anchor === "trailing"
        && splitItems47[1].picture.motionBlur?.shutterAngle === 360
        && splitItems47[1].picture.motionBlur?.anchor === "trailing",
        `47.1-svml: item.split did not preserve motionBlur on both halves: ${JSON.stringify(splitItems47.map(i => i.picture.motionBlur))}`);

      // 47.2 Transform + 2.5D fast path, heavy invariant caching, mid-flight smear, and stationary bypass
      const proj47NoBlur = makeFlightProject47("case-47-no-blur", undefined);
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj47NoBlur), "utf8");
      const h47a = await delivery.start({
        document: "timeline.svml",
        destination: "exports/47a-no-blur.mp4",
        profile: { picture: { width: w47, height: h47, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
      });
      const res47a = await awaitDelivery(h47a, "47a-no-blur");

      await writeFile(join(projRoot, "timeline.svml"), svml47Default, "utf8");
      const h47b = await delivery.start({
        document: "timeline.svml",
        destination: "exports/47b-shutter-180.mp4",
        profile: { picture: { width: w47, height: h47, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
      });
      const res47b = await awaitDelivery(h47b, "47b-shutter-180");

      const t47b = res47b.execution.timings ?? {};
      // Frames 0..14 move; centered shutter on frame 15 ([14.75, 15.25]) still overlaps the ramp; frames 16..29 are 100% stationary.
      const expectedBypassFrames47 = totalFrames47 - flightFrames47 - 1;
      assert((t47b.temporalShutterFastDraws ?? 0) > 0,
        `47.2-shutter: expected transform-only fast path (temporalShutterFastDraws > 0), got ${JSON.stringify(t47b)}`);
      assert((t47b.temporalShutterBypassed ?? 0) === expectedBypassFrames47,
        `47.2-shutter: expected exactly ${expectedBypassFrames47} stationary resting frames (16..29) to bypass shutter, got ${t47b.temporalShutterBypassed}`);
      assert((t47b.float16Surfaces ?? 0) > 0,
        `47.2-shutter: expected rgba16float HDR accumulation (float16Surfaces > 0), got ${t47b.float16Surfaces}`);

      const [f8Sharp, f8Blur, f22Sharp, f22Blur] = await Promise.all([
        extractFrameRgb24(res47a.resource.address, flightSampleFrame47),
        extractFrameRgb24(res47b.resource.address, flightSampleFrame47),
        extractFrameRgb24(res47a.resource.address, restSampleFrame47),
        extractFrameRgb24(res47b.resource.address, restSampleFrame47),
      ]);
      const yellowBright = (r, g, b) => r > 35 && g > 25 && b < 45;
      const yellowTrail = (r, g, b) => r > 22 && r < 210 && g > 18 && g < 195 && b < 45;
      const expectedFlightSmearPx47 = ((flightEndX47 - flightStartX47) / flightFrames47) * defaultShutterFrac47; // ~14.67px
      const cardXAtFlight47 = flightStartX47 + (flightSampleFrame47 / flightFrames47) * (flightEndX47 - flightStartX47);
      const smearSharp8 = analyzeRowSmear47(f8Sharp, cardY47 - 10, cardY47 + cardH47 + 10, yellowBright, yellowTrail);
      const smearBlur8 = analyzeRowSmear47(f8Blur, cardY47 - 10, cardY47 + cardH47 + 10, yellowBright, yellowTrail);
      const psnr47Flight = computeRoiRgbPsnr47(
        f8Sharp, f8Blur,
        cardXAtFlight47 - expectedFlightSmearPx47 - 16, cardY47 - 10,
        cardXAtFlight47 + cardW47 + expectedFlightSmearPx47 + 24, cardY47 + cardH47 + 20,
      );
      const psnr47Rest = computeRoiRgbPsnr47(
        f22Sharp, f22Blur,
        flightEndX47 - 16, cardY47 - 10,
        flightEndX47 + cardW47 + 24, cardY47 + cardH47 + 20,
      );
      const minFlightSmearGain47 = Math.floor(expectedFlightSmearPx47 * 0.5);
      assert(smearBlur8.spanX >= smearSharp8.spanX + minFlightSmearGain47 && smearBlur8.trailCount > smearSharp8.trailCount * 2,
        `47.2-shutter: expected >=${minFlightSmearGain47}px horizontal motion smear on f${flightSampleFrame47} (expected ~${expectedFlightSmearPx47.toFixed(1)}px; sharp span=${smearSharp8.spanX} trail=${smearSharp8.trailCount}, blur span=${smearBlur8.spanX} trail=${smearBlur8.trailCount})`);
      assert(psnr47Flight < 24,
        `47.2-shutter: card ROI on f${flightSampleFrame47} barely differed from sharp baseline (ROI PSNR=${psnr47Flight} dB)`);
      assert(psnr47Rest >= 38 && psnr47Rest - psnr47Flight >= 14,
        `47.2-shutter: resting f${restSampleFrame47} card ROI drifted from sharp baseline (ROI PSNR=${psnr47Rest} dB vs flight=${psnr47Flight} dB)`);

      // 47.3 Boundary fractional-frame extrapolation parity: full MP4 vs chunk range starting at f8 vs single-frame PNG still (frameCount === 1)
      const h47c = await delivery.start({
        document: "timeline.svml",
        destination: "exports/47c-chunk-start-f8.mp4",
        range: { start: sec(flightSampleFrame47, fps47), end: sec(flightSampleFrame47 + 8, fps47) },
        profile: { picture: { width: w47, height: h47, frameRate: { numerator: fps47, denominator: 1 }, background: "#000000", quality: "standard" } },
      });
      const res47c = await awaitDelivery(h47c, "47c-chunk-start-f8");
      const chunkStartRgb = await extractFrameRgb24(res47c.resource.address, 0);
      const psnr47Chunk = computeRgbPsnr(f8Blur, chunkStartRgb);
      assert(psnr47Chunk >= 36,
        `47.3-boundary: mid-flight chunk start f0 diverged from full-export f${flightSampleFrame47} (PSNR=${psnr47Chunk} dB < 36)`);

      const comp47 = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: reparsed47Default,
        composition: reparsed47Default.compositions[0].id,
        pictureOnly: true,
      });
      const stillProg47 = comp47.compilePicture({
        frameRate: { numerator: fps47, denominator: 1 },
        frames: [flightSampleFrame47],
        canvas: { width: w47, height: h47, background: "#000000", alpha: "opaque" },
        quality: "standard",
      });
      const stillCap47 = await renderRuntime.video.openCapture({
        program: stillProg47,
        picture: { alpha: "opaque", matte: "#000000" },
      });
      let stillPng47;
      try {
        [stillPng47] = await stillCap47.captureFrames([0]);
      } finally {
        await stillCap47.close();
      }
      const stillPath47 = join(workDir, "c47-still-f8.png");
      await writeFile(stillPath47, stillPng47);
      const stillRgb47 = await extractFrameRgb24(stillPath47, 0);
      const psnr47Still = computeRgbPsnr(f8Blur, stillRgb47);
      assert(psnr47Still >= 34,
        `47.3-boundary: single-frame PNG (frameCount=1) diverged from full-export f8 (PSNR=${psnr47Still} dB < 34)`);

      // 47.4 Entrance A (NleComponentSceneLayer.motionBlur) + @hypit/text-fine GPU sprite fractional-frame blur
      const sceneTravelPx47 = 440; // matches shutter-scene moving-bar spatial evaluate (0 -> 440 over 0.5s)
      const sceneFlightFrames47 = 15;
      const spriteTravelPx47 = 360;
      const spriteFlightFrames47 = 10;
      const spriteShutterAngle47 = 270;
      const spriteBox47 = { x: 20, y: 195, width: 600, height: 145 };
      const makeSceneAndSprite47 = (id, enableBlur) => {
        const base = createNleProject({ id, name: id, canvas: { width: w47, height: h47 } });
        return {
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              tracks: [
                {
                  id: "t-scene", kind: "picture", enabled: true,
                  items: [{
                    id: "scene-mb", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "shutter-scene" },
                    start: sec(0), duration: sec(2, 3), enabled: true, sourceTime: linearMap(2, 3),
                    parameters: { blur: enableBlur },
                    picture: { frame: { width: 640, height: 160, fit: "fill" } },
                  }],
                },
                {
                  id: "t-sprite", kind: "picture", enabled: true,
                  items: [{
                    id: "text-sprite-mb", kind: "present", source: "component",
                    component: { package: "@hypit/text-fine", symbol: "fine" },
                    start: sec(0), duration: sec(2, 3), enabled: true, sourceTime: linearMap(2, 3),
                    picture: {
                      frame: { width: spriteBox47.width, height: spriteBox47.height, fit: "fill" },
                      transform: { x: spriteBox47.x, y: spriteBox47.y },
                      ...(enableBlur ? { motionBlur: { shutterAngle: spriteShutterAngle47 } } : {}),
                    },
                    parameters: {
                      typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 54, fontWeight: 900 },
                      paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
                      placement: {
                        kind: "point",
                        size: { width: spriteBox47.width, height: spriteBox47.height },
                        x: 40,
                        y: Math.round(spriteBox47.height / 2),
                        anchorInline: "start",
                        anchorBlock: "center",
                      },
                      children: [{ kind: "text", id: "zip", text: "HI" }],
                      motionRate: { numerator: fps47, denominator: 1 },
                      sequences: [{
                        id: "zip-x",
                        unit: "node",
                        order: "forward",
                        startFrame: 0,
                        durationFrames: spriteFlightFrames47,
                        staggerFrames: 0,
                        cycles: 1,
                        keyframes: [
                          { atProgress: 0, state: { translateXPx: 0 } },
                          { atProgress: 1, easing: "linear", state: { translateXPx: spriteTravelPx47 } },
                        ],
                      }],
                    },
                  }],
                },
              ],
            },
          }],
        };
      };

      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(makeSceneAndSprite47("case-47d-sharp", false)), "utf8");
      const res47dSharp = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/47d-scene-sprite-sharp.mp4",
        profile: { picture: { width: w47, height: h47, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
      }), "47d-scene-sprite-sharp");

      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(makeSceneAndSprite47("case-47d-blur", true)), "utf8");
      const res47dBlur = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/47d-scene-sprite-blur.mp4",
        profile: { picture: { width: w47, height: h47, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
      }), "47d-scene-sprite-blur");

      const [f6SceneSharp, f6SceneBlur] = await Promise.all([
        extractFrameRgb24(res47dSharp.resource.address, 6),
        extractFrameRgb24(res47dBlur.resource.address, 6),
      ]);
      // Top band (y=35..125): Entrance A scene layer moving yellow bar over static blue background
      const sceneYellowBright = (r, g, b) => r > 38 && g > 70;
      const sceneYellowTrail = (r, g, b) => r > 35 && r < 220 && g > 45 && b > 20 && b < 170;
      const expectedSceneSmearPx47 = (sceneTravelPx47 / sceneFlightFrames47) * defaultShutterFrac47; // ~14.67px
      const minSceneSmearGain47 = Math.floor(expectedSceneSmearPx47 * 0.5);
      const sceneSmearSharp = analyzeRowSmear47(f6SceneSharp, 40, 120, sceneYellowBright, sceneYellowTrail);
      const sceneSmearBlur = analyzeRowSmear47(f6SceneBlur, 40, 120, sceneYellowBright, sceneYellowTrail);
      assert(sceneSmearBlur.spanX >= sceneSmearSharp.spanX + minSceneSmearGain47 && sceneSmearBlur.trailCount > sceneSmearSharp.trailCount * 2,
        `47.4-scene: Entrance A NleComponentSceneLayer.motionBlur failed to smear >=${minSceneSmearGain47}px (sharp span=${sceneSmearSharp.spanX} trail=${sceneSmearSharp.trailCount}, blur span=${sceneSmearBlur.spanX} trail=${sceneSmearBlur.trailCount})`);
      // Static blue background strip (y=0..28, above moving-bar y=35) must remain completely untouched
      const staticBgPsnr47 = computeRoiRgbPsnr47(f6SceneSharp, f6SceneBlur, 0, 0, w47, 28);
      const bgOff = (10 * w47 + 10) * 3;
      assert(staticBgPsnr47 >= 42 && f6SceneBlur[bgOff] < 45 && f6SceneBlur[bgOff + 2] > 140,
        `47.4-scene: static blue background distorted (strip PSNR=${staticBgPsnr47}dB, corner rgb=${f6SceneBlur[bgOff]},${f6SceneBlur[bgOff + 1]},${f6SceneBlur[bgOff + 2]})`);

      // Bottom band (spriteBox47): @hypit/text-fine GPU sprite fractional-frame shutter (1:1 point placement -> zero font-width scaling or clipping)
      const whiteBright = (r, g, b) => r > 40 && g > 40 && b > 40;
      const grayTrail = (r, g, b) => r > 22 && r < 210 && Math.abs(r - g) < 20 && Math.abs(g - b) < 20;
      const expectedSpriteSmearPx47 = (spriteTravelPx47 / spriteFlightFrames47) * (spriteShutterAngle47 / 360); // 27px
      const minSpriteSmearGain47 = Math.floor(expectedSpriteSmearPx47 * 0.5);
      const spriteSmearSharp = analyzeRowSmear47(f6SceneSharp, spriteBox47.y, spriteBox47.y + spriteBox47.height, whiteBright, grayTrail);
      const spriteSmearBlur = analyzeRowSmear47(f6SceneBlur, spriteBox47.y, spriteBox47.y + spriteBox47.height, whiteBright, grayTrail);
      const spriteRoiPsnr47 = computeRoiRgbPsnr47(
        f6SceneSharp, f6SceneBlur,
        spriteBox47.x, spriteBox47.y,
        spriteBox47.x + spriteBox47.width, spriteBox47.y + spriteBox47.height,
      );
      const spriteLeafRast = res47dBlur.execution.timings?.leafRasterizations ?? 0;
      const expectedStaticLeaves47d = 3; // static-bg + moving-bar + text-fine glyph atlas
      assert(spriteSmearBlur.spanX >= spriteSmearSharp.spanX + minSpriteSmearGain47 && spriteSmearBlur.trailCount > spriteSmearSharp.trailCount * 1.5 && spriteRoiPsnr47 < 32,
        `47.4-sprite: @hypit/text-fine GPU sprite failed fractional-frame shutter blur >=${minSpriteSmearGain47}px (expected ~${expectedSpriteSmearPx47.toFixed(1)}px; sharp span=${spriteSmearSharp.spanX} trail=${spriteSmearSharp.trailCount}, blur span=${spriteSmearBlur.spanX} trail=${spriteSmearBlur.trailCount}, roiPsnr=${spriteRoiPsnr47}dB)`);
      assert(spriteLeafRast > 0 && spriteLeafRast <= expectedStaticLeaves47d * 2,
        `47.4-sprite: expected GPU sprite atlas to cache across subframes (1..${expectedStaticLeaves47d * 2} leafRast for ${expectedStaticLeaves47d} leaves), got ${spriteLeafRast}`);

      // 47.5 Sequential canvas-leaf once-per-frame freeze + nested <composition> shutter collapse
      const innerCardW47 = 60, innerCardH47 = 90;
      const innerCardArea47 = innerCardW47 * innerCardH47;
      const innerFlightFrames47 = 15;
      const innerTravelX47 = 220; // 10 -> 230
      const outerTravelX47 = 240; // 20 -> 260
      const seqCanvasW47 = 600;
      const seqSampleFrame47 = 10;
      const base47e = createNleProject({ id: "case-47e-seq-nested", name: "47e Seq & Nested Shutter", canvas: { width: w47, height: h47 } });
      const innerComp47e = {
        id: "inner-shutter-comp",
        name: "Inner Shutter Comp",
        picture: {
          canvas: { width: 320, height: 180 },
          tracks: [{
            id: "iv1", kind: "picture", enabled: true,
            items: [{
              id: "inner-card", kind: "present", source: "media",
              asset: { path: card47Asset },
              start: sec(0), duration: sec(innerFlightFrames47, fps47), enabled: true,
              sourceTime: linearMap(innerFlightFrames47, fps47),
              picture: {
                frame: { width: innerCardW47, height: innerCardH47, fit: "fill" }, transform: { x: 10, y: 35 },
                motionBlur: {},
                animations: {
                  x: {
                    type: "number",
                    keyframes: [
                      { at: sec(0), value: 10, easing: "linear" },
                      { at: sec(innerFlightFrames47, fps47), value: 10 + innerTravelX47 },
                    ],
                  },
                },
              },
            }],
          }],
          transitions: [],
        },
        audio: { tracks: [], buses: [], crossfades: [] },
        groups: [],
      };
      const proj47e = {
        ...base47e,
        compositions: [
          {
            ...base47e.compositions[0],
            picture: {
              ...base47e.compositions[0].picture,
              tracks: [
                {
                  id: "t-seq", kind: "picture", enabled: true,
                  items: [{
                    id: "seq-counter-mb", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "sequential-counter" },
                    start: sec(0), duration: sec(innerFlightFrames47, fps47), enabled: true, sourceTime: linearMap(innerFlightFrames47, fps47),
                    parameters: {},
                    picture: {
                      frame: { width: seqCanvasW47, height: 100, fit: "fill" }, transform: { x: 20, y: 10 },
                      motionBlur: {},
                      animations: {
                        y: {
                          type: "number",
                          keyframes: [
                            { at: sec(0), value: 10, easing: "linear" },
                            { at: sec(innerFlightFrames47, fps47), value: 70 },
                          ],
                        },
                      },
                    },
                  }],
                },
                {
                  id: "t-nested", kind: "picture", enabled: true,
                  items: [{
                    id: "outer-comp-mb", kind: "present", source: "composition",
                    composition: innerComp47e.id,
                    start: sec(0), duration: sec(innerFlightFrames47, fps47), enabled: true,
                    sourceTime: linearMap(innerFlightFrames47, fps47),
                    picture: {
                      frame: { width: 320, height: 180, fit: "fill" }, transform: { x: 40, y: 170 },
                      motionBlur: {},
                      animations: {
                        x: {
                          type: "number",
                          keyframes: [
                            { at: sec(0), value: 20, easing: "linear" },
                            { at: sec(innerFlightFrames47, fps47), value: 20 + outerTravelX47 },
                          ],
                        },
                      },
                    },
                  }],
                },
              ],
            },
          },
          innerComp47e,
        ],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj47e), "utf8");
      const res47e = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/47e-seq-nested-shutter.mp4",
        profile: { picture: { width: w47, height: h47, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
      }), "47e-seq-nested-shutter");
      const f10SeqNested = await extractFrameRgb24(res47e.resource.address, seqSampleFrame47);
      // Measure green sequential-counter bar width at f10:
      // sequential-counter renders width = step * (canvas.width / 60). With 1x/frame freeze at f10 -> (10+1)*10 = 110px (broken 11x subframes saturates at 600px).
      let seqMaxGreenX = -1, seqMinGreenX = w47;
      for (let y = 30; y < 160; y += 1) {
        for (let x = 0; x < w47; x += 1) {
          const off = (y * w47 + x) * 3;
          if (f10SeqNested[off + 1] > 100 && f10SeqNested[off] < 60) {
            if (x < seqMinGreenX) seqMinGreenX = x;
            if (x > seqMaxGreenX) seqMaxGreenX = x;
          }
        }
      }
      const seqBarWidth = seqMaxGreenX >= seqMinGreenX ? seqMaxGreenX - seqMinGreenX + 1 : 0;
      const expectedSeqBarWidth47 = (seqSampleFrame47 + 1) * (seqCanvasW47 / 60);
      assert(Math.abs(seqBarWidth - expectedSeqBarWidth47) <= 20,
        `47.5-sequential: sequential-counter bar width at f${seqSampleFrame47}=${seqBarWidth}px (expected ${expectedSeqBarWidth47}±20px for 1x/frame freeze, not ${seqCanvasW47}px 11x multi-step)`);
      // Verify nested shutter composition produced visible yellow smear in lower half (combined velocity = inner + outer)
      const expectedNestedSmearPx47 = ((innerTravelX47 + outerTravelX47) / innerFlightFrames47) * defaultShutterFrac47; // ~15.33px
      const nestedSmear = analyzeRowSmear47(f10SeqNested, 175, 345, yellowBright, yellowTrail);
      assert(
        nestedSmear.spanX >= innerCardW47 + Math.floor(expectedNestedSmearPx47 * 0.5)
        && nestedSmear.brightCount >= innerCardArea47 * 0.35
        && nestedSmear.trailCount >= innerCardArea47 * 0.08,
        `47.5-nested: nested composition shutter produced insufficient moving/blurred pixels: ${JSON.stringify(nestedSmear)}`,
      );

      // 47.6 Optimizer static shutter folding preserves Smart Render 100% stream-copy passthrough
      const classicAvGopSec47 = 2; // matches classic-av.mp4 -g 60 @ 30fps IDR alignment
      const smartFoldFrames47 = fps47;
      const base47Smart = createNleProject({ id: "case-47f-smart-fold", name: "47f Static Shutter Fold", canvas: { width: 1280, height: 720 } });
      const baseSmartItem47 = mediaItem("c47-static-mb", assets.classicAv, 0, 1, { sourceStart: classicAvGopSec47 });
      const proj47Smart = {
        ...base47Smart,
        compositions: [{
          ...base47Smart.compositions[0],
          picture: {
            ...base47Smart.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [{
                ...baseSmartItem47,
                picture: { ...baseSmartItem47.picture, motionBlur: {} },
              }],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj47Smart), "utf8");
      const res47Smart = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/47f-static-shutter-smart-copy.mp4",
        profile: {
          picture: {
            width: 1280, height: 720,
            frameRate: { numerator: fps47, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
        },
      }), "47f-static-shutter-smart-copy");
      assert(res47Smart.execution.capture === "stream-copy" && (res47Smart.execution.timings?.passthroughFrames ?? 0) === smartFoldFrames47,
        `47.6-smart-fold: static <motion-blur /> broke Smart Render stream-copy (capture=${res47Smart.execution.capture}, passthrough=${res47Smart.execution.timings?.passthroughFrames})`);

      const c47WallMs = Math.round(performance.now() - c47T0);
      console.log(`  PASS 47-physical-shutter-motion-blur | flight(span ${smearSharp8.spanX}->${smearBlur8.spanX}px,roiPsnr=${psnr47Flight}dB,rest=${psnr47Rest}dB,fast=${t47b.temporalShutterFastDraws},bypass=${t47b.temporalShutterBypassed}) | parity(chunk=${psnr47Chunk}dB,still=${psnr47Still}dB) | scene(${sceneSmearSharp.spanX}->${sceneSmearBlur.spanX}px,bg=${staticBgPsnr47}dB)+sprite(${spriteSmearSharp.spanX}->${spriteSmearBlur.spanX}px,roiPsnr=${spriteRoiPsnr47}dB,rast=${spriteLeafRast}) | seq(${seqBarWidth}px)+nested(${nestedSmear.spanX}px) | smartFold=${smartFoldFrames47}f | ${(c47WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "47-physical-shutter-motion-blur",
        frames: totalFrames47, wallMs: c47WallMs, fps: res47b.execution.throughputFps ?? 0,
        capture: res47b.execution.capture, encoder: "shutter+fast+smart",
        decMode: t47b.decoderMode ?? "-",
        decodeMs: t47b.decodeMs ?? 0,
        renderMs: t47b.renderMs ?? 0,
        encodeMs: t47b.encodeMs ?? 0,
        resets: t47b.decoderResets ?? 0,
        surf: t47b.peakSurfaces ?? 0,
        leafRast: spriteLeafRast,
        staticReuse: t47b.temporalShutterBypassed ?? 0, minYavg: 0, maxYdif: 0,
      });
    }

    // Case 48: Project-local component browser ESM bundle (`components/<slug>/{index.ts, scene.ts}` -> `client.mjs`):
    //   1. esbuild multi-file TS browser bundling (`scene.ts` importing `./helper.ts`) + `clientModule()` + `packageAsset("palette.json")`
    //   2. Async `export async function prepare()` fetching JSON asset via `context.resource("palette")` + sync `default()` canvas render
    //   3. Real Studio preview HTTP server (`nleStudioNodeProductAdapter`) CSP `script-src` + CORS `text/javascript` + `application/json` serving
    //   4. Export vs Preview capture pixel parity + hot-reload on `scene.ts` edit busting both Studio preview generation and export cache
    if (shouldRun("48-component-client-bundle-scene")) {
      const c48T0 = performance.now();
      const w48 = 640, h48 = 360;
      const fps48 = 30;
      const barW48 = 120, barPadY48 = 60;
      const sweepDurSec48 = 0.5;
      const totalFrames48 = Math.round(sweepDurSec48 * fps48);
      const probeFrameA48 = 0;
      const probeFrameB48 = 12;
      const sweepXAt48 = (frame) => Math.round(Math.min(1, Math.max(0, (frame / fps48) / sweepDurSec48)) * (w48 - barW48));
      const probeXA48 = sweepXAt48(probeFrameA48) + Math.floor(barW48 / 2);
      const probeXB48 = sweepXAt48(probeFrameB48) + Math.floor(barW48 / 2);
      const probeY48 = Math.floor(h48 / 2);
      const compDir48 = join(projRoot, "components", "bundle-demo");
      await mkdir(compDir48, { recursive: true });
      try {
        await writeFile(join(compDir48, "palette.json"), JSON.stringify({ accent: "#00ee66" }), "utf8");
        await writeFile(join(compDir48, "helper.ts"), [
          "export function computeSweepX(sec: number, width: number): number {",
          `  const p = Math.min(1, Math.max(0, sec / ${sweepDurSec48}));`,
          `  return Math.round(p * (width - ${barW48}));`,
          "}",
        ].join("\n"), "utf8");
        const makeSceneTs48 = (overrideColor) => [
          'import { computeSweepX } from "./helper.js";',
          "export async function prepare(_data: unknown, context: { resource(id: string): string }) {",
          '  const response = await fetch(context.resource("palette"));',
          "  if (!response.ok) throw new Error(`Failed to fetch palette: ${response.status}`);",
          "  return await response.json();",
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
          "    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;",
          "    ctx.fillStyle = data.bg;",
          "    ctx.fillRect(0, 0, canvas.width, canvas.height);",
          "    const x = computeSweepX(sec, canvas.width);",
          "    ctx.fillStyle = accent;",
          `    ctx.fillRect(x, ${barPadY48}, ${barW48}, canvas.height - ${barPadY48 * 2});`,
          "  };",
          "}",
        ].join("\n");
        await writeFile(join(compDir48, "scene.ts"), makeSceneTs48(undefined), "utf8");
        await writeFile(join(compDir48, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "bundle-demo",',
          '  title: "Bundle Demo",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    bg: p.color({ label: "Background", default: "#102040" }),',
          "  },",
          "  render: ({ props, clientModule, packageAsset }) => {",
          "    const client = clientModule();",
          '    const palette = packageAsset("palette.json", { id: "palette" });',
          "    return {",
          `      region: { x: 0, y: 0, width: ${w48}, height: ${h48} },`,
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "pure" },',
          "        dependencies: [client.dependency, palette.dependency],",
          "        data: { bg: props.bg },",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        const diags48 = host.components.diagnostics();
        assert(diags48.length === 0, `48-client-bundle: unexpected component diagnostics: ${JSON.stringify(diags48)}`);
        const bundlePath48 = host.components.clientBundle?.("local/bundle-demo");
        assert(typeof bundlePath48 === "string" && bundlePath48.endsWith("client.mjs"),
          `48-client-bundle: expected clientBundle path ending in client.mjs, got ${String(bundlePath48)}`);

        const base48 = createNleProject({ id: "case-48-client-bundle", name: "48 Client Bundle", canvas: { width: w48, height: h48 } });
        const proj48 = {
          ...base48,
          compositions: [{
            ...base48.compositions[0],
            picture: {
              ...base48.compositions[0].picture,
              tracks: [{
                id: "t-bundle", kind: "picture", enabled: true,
                items: [{
                  id: "bundle-item", kind: "present", source: "component",
                  component: { package: "local/bundle-demo", symbol: "bundle-demo" },
                  start: sec(0), duration: sec(totalFrames48, fps48), enabled: true, sourceTime: linearMap(totalFrames48, fps48),
                  parameters: { bg: "#102040" },
                  picture: { frame: { width: w48, height: h48, fit: "fill" } },
                }],
              }],
            },
          }],
        };
        const doc48 = "timeline-c48.svml";
        await writeFile(join(projRoot, doc48), serializeNleProject(proj48), "utf8");

        // 48.1 Export via real NleDeliveryService -> verify bundled ESM + async prepare(palette.json) + sweep animation
        const res48a = await awaitDelivery(await delivery.start({
          document: doc48,
          destination: "exports/48a-client-bundle.mp4",
          profile: { picture: { width: w48, height: h48, frameRate: { numerator: fps48, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "48a-client-bundle");

        const sampleRgb48 = (buf, x, y) => {
          const off = (y * w48 + x) * 3;
          return [buf[off], buf[off + 1], buf[off + 2]];
        };
        const [f0Rgb48a, f12Rgb48a] = await Promise.all([
          extractFrameRgb24(res48a.resource.address, probeFrameA48),
          extractFrameRgb24(res48a.resource.address, probeFrameB48),
        ]);
        const f0Left = sampleRgb48(f0Rgb48a, probeXA48, probeY48);
        const f0Right = sampleRgb48(f0Rgb48a, probeXB48, probeY48);
        const f12Left = sampleRgb48(f12Rgb48a, probeXA48, probeY48);
        const f12Right = sampleRgb48(f12Rgb48a, probeXB48, probeY48);
        assert(f0Left[1] > 180 && f0Left[0] < 45 && f0Right[2] > 40 && f0Right[1] < 60,
          `48.1-export: f${probeFrameA48} expected green at x=${probeXA48} & dark-blue at x=${probeXB48}, got left=${JSON.stringify(f0Left)} right=${JSON.stringify(f0Right)}`);
        assert(f12Left[2] > 40 && f12Left[1] < 60 && f12Right[1] > 180 && f12Right[0] < 45,
          `48.1-export: f${probeFrameB48} expected swept green at x=${probeXB48} & dark-blue at x=${probeXA48}, got left=${JSON.stringify(f12Left)} right=${JSON.stringify(f12Right)}`);

        // 48.2 Preview capture parity (compilePicture + openCapture)
        const comp48 = await prepareNleCompilation({
          host,
          document: doc48,
          snapshot: proj48,
          composition: proj48.compositions[0].id,
          pictureOnly: true,
        });
        const prevProg48 = comp48.compilePicture({
          frameRate: { numerator: fps48, denominator: 1 },
          frames: [probeFrameA48, probeFrameB48],
          canvas: { width: w48, height: h48, background: "#000000", alpha: "opaque" },
          quality: "standard",
        });
        const prevCap48 = await renderRuntime.video.openCapture({
          program: prevProg48,
          picture: { alpha: "opaque", matte: "#000000" },
        });
        let prevPng48F0, prevPng48F12;
        try {
          [prevPng48F0, prevPng48F12] = await prevCap48.captureFrames([0, 1]);
        } finally {
          await prevCap48.close();
        }
        const prevPath48F0 = join(workDir, "c48-prev-f0.png");
        const prevPath48F12 = join(workDir, "c48-prev-f12.png");
        await Promise.all([writeFile(prevPath48F0, prevPng48F0), writeFile(prevPath48F12, prevPng48F12)]);
        const [prevRgb48F0, prevRgb48F12] = await Promise.all([
          extractFrameRgb24(prevPath48F0, 0),
          extractFrameRgb24(prevPath48F12, 0),
        ]);
        const psnr48F0 = computeRgbPsnr(f0Rgb48a, prevRgb48F0);
        const psnr48F12 = computeRgbPsnr(f12Rgb48a, prevRgb48F12);
        assert(psnr48F0 >= 35 && psnr48F12 >= 35,
          `48.2-preview: export vs capture PSNR mismatch f0=${psnr48F0}dB f12=${psnr48F12}dB`);

        // 48.3 Real Studio HTTP Preview adapter CSP + CORS ESM/JSON asset serving + hot-reload generation bump
        const session48 = await openNleStudioProductSession({
          project: host,
          document: doc48,
          frameExecutor: renderRuntime.video,
          delivery,
          autoSave: false,
        });
        const httpServer48 = createServer((req, res) => {
          const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${httpServer48.address().port}`);
          const ac = new AbortController();
          res.once("close", () => ac.abort());
          void nleStudioNodeProductAdapter.handle({
            request: req,
            response: res,
            session: session48,
            pathname: parsedUrl.pathname,
            url: parsedUrl,
            signal: ac.signal,
          }).then((handled) => {
            if (!handled && !res.writableEnded) res.writeHead(404).end();
          }, (err) => {
            if (!res.writableEnded) res.writeHead(500).end(String(err));
          });
        });
        try {
          await new Promise((resolveListen) => httpServer48.listen(0, "127.0.0.1", resolveListen));
          const baseUrl48 = `http://127.0.0.1:${httpServer48.address().port}`;
          const prevObs1 = await session48.observe({ kind: "preview" });
          const gen1 = prevObs1.value.programme?.generation;
          assert(typeof gen1 === "string" && gen1.length > 0, `48.3-http: expected preview programme generation, got ${JSON.stringify(prevObs1)}`);

          const stateRes = await fetch(`${baseUrl48}/api/programme/${gen1}/state.json?frame=0`);
          assert(stateRes.status === 200, `48.3-http: preview state.json failed with ${stateRes.status}`);
          const stateText = await stateRes.text();
          const statePayload = JSON.parse(stateText);
          assert(statePayload.generation === gen1 && statePayload.state?.document?.compositor?.root,
            `48.3-http: preview state.json missing generation/compositor: ${stateText.slice(0, 500)}`);

          const workerRes = await fetch(`${baseUrl48}/api/programme-runtime/picture-worker.js`);
          assert(workerRes.status === 200 && (workerRes.headers.get("content-type") ?? "").includes("text/javascript"),
            `48.3-http: picture-worker.js failed status=${workerRes.status} ct=${workerRes.headers.get("content-type")}`);
          const cspHeader = workerRes.headers.get("content-security-policy") ?? "";
          const expectedAssetPrefix = `${baseUrl48}/api/programme-assets/`;
          assert(cspHeader.includes(`script-src 'self' 'unsafe-eval' ${expectedAssetPrefix}`),
            `48.3-http: worker CSP did not allow programme-assets script-src: ${cspHeader}`);
          const workerJs = await workerRes.text();
          assert(workerJs.length > 10_000, `48.3-http: picture-worker.js unexpectedly short (${workerJs.length})`);

          const assetMatches = [...stateText.matchAll(/\.\.\/\.\.\/programme-assets\/([a-f0-9]{64})/gu)].map(m => m[1]);
          const uniqueAssetHashes = [...new Set(assetMatches)];
          assert(uniqueAssetHashes.length >= 2,
            `48.3-http: expected >=2 programme-assets (client.mjs + palette.json), got ${uniqueAssetHashes.length}`);

          let sawJsBundle = false;
          let sawJsonPalette = false;
          for (const hash of uniqueAssetHashes) {
            const aRes = await fetch(`${baseUrl48}/api/programme-assets/${hash}`);
            assert(aRes.status === 200 && aRes.headers.get("access-control-allow-origin") === "*",
              `48.3-http: asset ${hash} failed status=${aRes.status} acao=${aRes.headers.get("access-control-allow-origin")}`);
            const ct = aRes.headers.get("content-type") ?? "";
            const bodyText = await aRes.text();
            if (ct.includes("text/javascript") && bodyText.includes("computeSweepX")) sawJsBundle = true;
            if (ct.includes("application/json") && bodyText.includes("#00ee66")) sawJsonPalette = true;
          }
          assert(sawJsBundle && sawJsonPalette,
            `48.3-http: expected bundled JS & JSON palette assets (js=${sawJsBundle}, json=${sawJsonPalette})`);

          // 48.4 Hot-reload edit on `scene.ts` -> refreshes bundle (size changes deterministically), bumps preview generation, updates export pixels
          await writeFile(join(compDir48, "scene.ts"), makeSceneTs48("#ff2020"), "utf8");
          await host.components.refresh();
          assert(host.components.diagnostics().length === 0,
            `48.4-hotreload: diagnostics after scene.ts edit: ${JSON.stringify(host.components.diagnostics())}`);
          const prevObs2 = await session48.observe({ kind: "preview" });
          const gen2 = prevObs2.value.programme?.generation;
          assert(typeof gen2 === "string" && gen2 !== gen1,
            `48.4-hotreload: preview programme generation did not bump after scene.ts edit (${gen1} -> ${gen2})`);

          const res48b = await awaitDelivery(await delivery.start({
            document: doc48,
            destination: "exports/48b-client-bundle-edited.mp4",
            profile: { picture: { width: w48, height: h48, frameRate: { numerator: fps48, denominator: 1 }, background: "#000000", quality: "standard" } },
          }), "48b-client-bundle-edited");
          const f0Rgb48b = await extractFrameRgb24(res48b.resource.address, probeFrameA48);
          const f0LeftEdited = sampleRgb48(f0Rgb48b, probeXA48, probeY48);
          assert(f0LeftEdited[0] > 200 && f0LeftEdited[1] < 60 && f0LeftEdited[2] < 60,
            `48.4-hotreload: edited scene.ts expected vivid red at f${probeFrameA48} x=${probeXA48}, got ${JSON.stringify(f0LeftEdited)}`);

          const c48WallMs = Math.round(performance.now() - c48T0);
          console.log(`  PASS 48-component-client-bundle-scene | export(f${probeFrameA48}=${JSON.stringify(f0Left)}->f${probeFrameB48}=${JSON.stringify(f12Right)}) | previewParity(${psnr48F0}/${psnr48F12}dB) | csp+cors(js+json) | hotReload(${JSON.stringify(f0LeftEdited)}) | ${(c48WallMs / 1000).toFixed(2)}s`);
          results.push({
            name: "48-component-client-bundle-scene",
            frames: totalFrames48, wallMs: c48WallMs, fps: res48a.execution.throughputFps ?? 0,
            capture: res48a.execution.capture, encoder: "client.mjs+csp+hot",
            decMode: "-", decodeMs: res48a.execution.timings?.decodeMs ?? 0,
            renderMs: res48a.execution.timings?.renderMs ?? 0,
            encodeMs: res48a.execution.timings?.encodeMs ?? 0,
            resets: 0, surf: res48a.execution.timings?.peakSurfaces ?? 0,
            leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
          });
        } finally {
          await new Promise((resolveClose) => httpServer48.close(resolveClose));
          await session48.close();
        }
      } finally {
        await rm(join(projRoot, "timeline-c48.svml"), { force: true });
        await rm(compDir48, { recursive: true, force: true });
        await host.components.refresh();
      }
    }

    // Case 49: S2 Picture Signal Tracks (<signal>), Unified PictureRead (<picture-input> / <mask kind="picture">),
    //          SDK p.picture() across Process / Component / Transition, and Session Deletion Protection
    if (shouldRun("49-picture-signals-and-picture-inputs")) {
      const c49T0 = performance.now();
      const w49 = 320;
      const h49 = 180;
      const fps49 = 30;
      const doc49a = "timeline-c49a.svml";
      const doc49b = "timeline-c49b.svml";
      const compDir49 = join(projRoot, "components", "s2-custom");
      const sampleRgb49 = (buf, x, y) => {
        const off = (y * w49 + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const maxDiff49 = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
      const shapeRect49 = (id, start, dur, fill, rect) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start,
        duration: dur,
        enabled: true,
        sourceTime: linearMap(Number(dur.ticks), dur.timeBase.denominator),
        parameters: { kind: "rectangle", fill: { color: fill, opacity: 1 } },
        picture: {
          frame: { width: rect.width, height: rect.height, fit: "fill" },
          ...((rect.x ?? 0) === 0 && (rect.y ?? 0) === 0 ? {} : { transform: { x: rect.x ?? 0, y: rect.y ?? 0 } }),
        },
      });

      try {
        // 49.1 Offscreen <signal> track matte + in-track dissolve + item.split + DAG fan-out + offscreen & duration invariants
        const base49a = createNleProject({ id: "case-49a-signal-matte", name: "49a Signal Matte", canvas: { width: w49, height: h49 } });
        let proj49a = {
          ...base49a,
          compositions: [{
            ...base49a.compositions[0],
            picture: {
              ...base49a.compositions[0].picture,
              signals: [{
                id: "sig-matte",
                name: "Offscreen Matte",
                enabled: true,
                items: [
                  shapeRect49("m-left", sec(0), sec(1), "#ffffff", { x: 0, y: 0, width: w49 / 2, height: h49 }),
                  { ...shapeRect49("m-right", sec(1), sec(1), "#ffffff", { x: w49 / 2, y: 0, width: w49 / 2, height: h49 }), sourceTime: linearMap(1, 1, 1, 1) },
                  // Extra 2..4s signal tail must NOT extend programmeEnd beyond 2s
                  shapeRect49("m-extra", sec(2), sec(2), "#ffffff", { x: 0, y: 0, width: w49, height: h49 }),
                ],
              }],
              transitions: [{
                id: "tr-sig-dissolve",
                outgoing: "m-left",
                incoming: "m-right",
                duration: sec(1, 2),
                enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
                parameters: {},
              }],
              tracks: [
                {
                  id: "v-bg",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect49("bg-navy", sec(0), sec(2), "#101830", { x: 0, y: 0, width: w49, height: h49 })],
                },
                {
                  id: "v-fg",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    ...shapeRect49("fg-green", sec(0), sec(2), "#20e050", { x: 0, y: 0, width: w49, height: h49 }),
                    picture: {
                      frame: { width: w49, height: h49, fit: "fill" },
                      processes: [{
                        id: "p-sig-matte",
                        operator: { package: "@hypit/motion-fine", symbol: "media-matte" },
                        enabled: true,
                        parameters: { channel: "alpha", invert: false },
                        pictureInputs: {
                          matte: { source: "signal", signal: "sig-matte", fit: "fill" },
                        },
                      }],
                    },
                  }],
                },
                {
                  id: "v-adj",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "adj-cool",
                    kind: "adjust",
                    start: sec(0),
                    duration: sec(2),
                    enabled: true,
                    processes: [{
                      id: "adj-cool-p1",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { exposure: 0.35 },
                    }],
                    mask: {
                      kind: "picture",
                      input: { source: "signal", signal: "sig-matte", fit: "fill" },
                      channel: "alpha",
                      feather: 0,
                      opacity: 1,
                      invert: true,
                    },
                  }],
                },
              ],
            },
          }],
        };
        // Split fg-green at 1s to verify signal binding stays linked across split
        proj49a = applyNleTransaction(proj49a, {
          commands: [{
            kind: "item.split",
            id: "fg-green",
            at: sec(1),
            rightId: "fg-green-r",
          }],
        });
        const svml49a = serializeNleProject(proj49a);
        const reparsed49a = readNleProject(svml49a);
        assert(reparsed49a.compositions[0].picture.signals?.length === 1, "49.1: signal track lost across SVML round-trip");
        await writeFile(join(projRoot, doc49a), svml49a, "utf8");

        const res49a = await awaitDelivery(await delivery.start({
          document: doc49a,
          destination: "exports/49a-signal-matte.mp4",
          profile: { picture: { width: w49, height: h49, frameRate: { numerator: fps49, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "49a-signal-matte");
        const probe49a = await probeMedia(res49a.resource.address);
        assert(Number(probe49a.video?.nb_read_frames) === 60,
          `49.1: offscreen signal tail must not extend programmeEnd (expected 60f, got ${probe49a.video?.nb_read_frames})`);
        const [rgb49aF6, rgb49aF30, rgb49aF48] = await Promise.all([
          extractFrameRgb24(res49a.resource.address, 6),
          extractFrameRgb24(res49a.resource.address, 30),
          extractFrameRgb24(res49a.resource.address, 48),
        ]);
        const f6L = sampleRgb49(rgb49aF6, 80, 90);
        const f6R = sampleRgb49(rgb49aF6, 240, 90);
        const f30L = sampleRgb49(rgb49aF30, 80, 90);
        const f30R = sampleRgb49(rgb49aF30, 240, 90);
        const f48L = sampleRgb49(rgb49aF48, 80, 90);
        const f48R = sampleRgb49(rgb49aF48, 240, 90);
        // Left masked green at F6; right unmasked exposed-navy (never white from offscreen signal)
        assert(f6L[1] > 180 && f6L[0] < 70 && f6R[2] > f6R[0] && f6R[0] < 80 && f6R[1] < 80,
          `49.1: F6 expected green left & dark-blue right, got L=${JSON.stringify(f6L)} R=${JSON.stringify(f6R)}`);
        // Mid-dissolve symmetry at F30 (t = 1.0s)
        assert(maxDiff49(f30L, f30R) <= 8 && f30L[1] > 90 && f30L[1] < 190,
          `49.1: F30 mid-dissolve expected symmetric blended halves, got L=${JSON.stringify(f30L)} R=${JSON.stringify(f30R)}`);
        // Right masked green after split at F48; left unmasked exposed-navy
        assert(f48R[1] > 180 && f48R[0] < 70 && f48L[2] > f48L[0] && f48L[0] < 80 && f48L[1] < 80,
          `49.1: F48 expected dark-blue left & green right, got L=${JSON.stringify(f48L)} R=${JSON.stringify(f48R)}`);

        // Sparse preview parity check on signal-driven frames
        const comp49a = await prepareNleCompilation({
          host, document: doc49a, snapshot: reparsed49a, composition: reparsed49a.compositions[0].id, pictureOnly: true,
        });
        const prevProg49a = comp49a.compilePicture({
          frameRate: { numerator: fps49, denominator: 1 },
          frames: [6, 30, 48],
          canvas: { width: w49, height: h49, background: "#000000", alpha: "opaque" },
          quality: "standard",
        });
        const prevCap49a = await renderRuntime.video.openCapture({
          program: prevProg49a,
          picture: { alpha: "opaque", matte: "#000000" },
        });
        let prevPng49a;
        try {
          prevPng49a = await prevCap49a.captureFrames([0, 1, 2]);
        } finally {
          await prevCap49a.close();
        }
        const prevPath49a = join(workDir, "c49a-prev-f30.png");
        await writeFile(prevPath49a, prevPng49a[1]);
        const prevRgb49aF30 = await extractFrameRgb24(prevPath49a, 0);
        const psnr49aF30 = computeRgbPsnr(rgb49aF30, prevRgb49aF30);
        assert(psnr49aF30 >= 35, `49.1: sparse preview vs export PSNR mismatch at F30 (${psnr49aF30}dB)`);

        // 49.2 Custom @hypit/sdk p.picture() Process + Component + Transition + <picture-input source="composition"> 2x reversed loop + 180° shutter
        await mkdir(compDir49, { recursive: true });
        await writeFile(join(compDir49, "package.json"), JSON.stringify({
          name: "local/s2-custom",
          version: "0.1.0",
          type: "module",
        }, null, 2), "utf8");
        await writeFile(join(compDir49, "index.ts"), [
          'import { defineComponent, definePack, defineProcess, defineTransition, p } from "@hypit/sdk";',
          "export const overlayFeed = defineProcess({",
          '  id: "overlay-feed",',
          '  title: "Overlay Feed",',
          '  medium: "picture",',
          "  props: {",
          '    feed: p.picture({ label: "Feed", required: true, defaultFit: "fill" }),',
          "  },",
          "  render: ({ pictures }) => {",
          "    if (!pictures.feed.bound) return null;",
          "    return {",
          "      shader: {",
          "        passes: [{",
          '          id: "main",',
          '          inputs: { signal: "signal", feed: "feed" },',
          "          fragment: [",
          "            '@fragment fn main(in: FullOut) -> @location(0) vec4f {',",
          "            '  let base = textureSample(signal, samp, in.uv);',",
          "            '  let ov = textureSample(feed, samp, in.uv);',",
          "            '  return vec4f(clamp(base.r + ov.r * 0.9, 0.0, 1.0), base.g * (1.0 - ov.r * 0.7), base.b * (1.0 - ov.r * 0.7), 1.0);',",
          "            '}',",
          '          ].join("\\n"),',
          "        }],",
          "      },",
          "    };",
          "  },",
          "});",
          "export const pipFrame = defineComponent({",
          '  id: "pip-frame",',
          '  title: "PiP Frame",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    feed: p.picture({ label: "Live Feed", required: true, defaultFit: "fill" }),',
          "  },",
          "  render: () => ({",
          `    region: { x: 0, y: 0, width: ${w49}, height: ${h49} },`,
          '    kind: "scene",',
          "    layers: [{",
          '      id: "feed-layer",',
          `      rect: { x: 0, y: 0, width: ${w49}, height: ${h49} },`,
          '      content: { kind: "picture-input", input: "feed", fit: "fill" },',
          "    }],",
          "  }),",
          "});",
          "export const lumaWipe = defineTransition({",
          '  id: "luma-wipe",',
          '  title: "Luma Wipe",',
          "  props: {",
          '    mask: p.picture({ label: "Wipe Mask", required: true, defaultFit: "fill" }),',
          "  },",
          "  render: ({ pictures }) => {",
          "    if (!pictures.mask.bound) return null;",
          "    return {",
          "      shader: {",
          "        passes: [{",
          '          id: "main",',
          '          inputs: { outgoing: "outgoing", incoming: "incoming", mask: "mask" },',
          "          fragment: [",
          "            '@fragment fn main(in: FullOut) -> @location(0) vec4f {',",
          "            '  let a = textureSample(outgoing, samp, in.uv);',",
          "            '  let b = textureSample(incoming, samp, in.uv);',",
          "            '  let m = textureSample(mask, samp, in.uv).r;',",
          "            '  return mix(a, b, step(0.5, m));',",
          "            '}',",
          '          ].join("\\n"),',
          "        }],",
          "      },",
          "    };",
          "  },",
          "});",
          "export default definePack({ entries: [overlayFeed, pipFrame, lumaWipe] });",
        ].join("\n"), "utf8");
        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `49.2: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        const base49b = createNleProject({ id: "case-49b-picture-inputs", name: "49b Picture Inputs", canvas: { width: w49, height: h49 } });
        const proj49b = {
          ...base49b,
          compositions: [
            {
              ...base49b.compositions[0],
              picture: {
                ...base49b.compositions[0].picture,
                signals: [{
                  id: "sig-wipe",
                  name: "Transition Wipe Mask",
                  enabled: true,
                  items: [
                    shapeRect49("wipe-right", sec(0), sec(1), "#ffffff", { x: (w49 * 3) / 4, y: 0, width: w49 / 4, height: h49 }),
                  ],
                }],
                transitions: [{
                  id: "tr-wipe",
                  outgoing: "tr-a",
                  incoming: "tr-b",
                  duration: sec(1, 2),
                  enabled: true,
                  operator: { package: "local/s2-custom", symbol: "luma-wipe" },
                  parameters: {},
                  pictureInputs: {
                    mask: { source: "signal", signal: "sig-wipe", fit: "fill" },
                  },
                }],
                tracks: [
                  {
                    id: "v-top",
                    kind: "picture",
                    enabled: true,
                    items: [{
                      ...shapeRect49("top-base", sec(0), sec(1), "#102030", { x: 0, y: 0, width: w49, height: h49 / 2 }),
                      picture: {
                        frame: { width: w49, height: h49 / 2, fit: "fill" },
                        processes: [{
                          id: "p-rev2x",
                          operator: { package: "local/s2-custom", symbol: "overlay-feed" },
                          enabled: true,
                          parameters: {},
                          pictureInputs: {
                            feed: {
                              source: "composition",
                              composition: "sub",
                              fit: "fill",
                              sourceTime: {
                                pieces: [{
                                  target: { start: sec(0), end: sec(1) },
                                  sourceAtStart: sec(1),
                                  rate: { numerator: -2, denominator: 1 },
                                  wrap: { start: sec(0), end: sec(1) },
                                }],
                              },
                            },
                          },
                        }],
                      },
                    }],
                  },
                  {
                    id: "v-pip",
                    kind: "picture",
                    enabled: true,
                    items: [{
                      id: "pip-item",
                      kind: "present",
                      source: "component",
                      component: { package: "local/s2-custom", symbol: "pip-frame" },
                      start: sec(0),
                      duration: sec(1),
                      enabled: true,
                      sourceTime: linearMap(1, 1),
                      parameters: {},
                      pictureInputs: {
                        feed: {
                          source: "composition",
                          composition: "sub",
                          fit: "fill",
                          sourceTime: linearMap(1, 1),
                        },
                      },
                      picture: { frame: { width: w49 / 2, height: h49 / 2, fit: "fill" }, transform: { y: h49 / 2 } },
                    }],
                  },
                  {
                    id: "v-tr",
                    kind: "picture",
                    enabled: true,
                    items: [
                      shapeRect49("tr-a", sec(0), sec(1, 2), "#c020e0", { x: w49 / 2, y: h49 / 2, width: w49 / 2, height: h49 / 2 }),
                      { ...shapeRect49("tr-b", sec(1, 2), sec(1, 2), "#e0c010", { x: w49 / 2, y: h49 / 2, width: w49 / 2, height: h49 / 2 }), sourceTime: linearMap(1, 2, 1, 2) },
                    ],
                  },
                ],
              },
            },
            {
              id: "sub",
              name: "Sweep Subcomp",
              picture: {
                canvas: { width: w49, height: h49 },
                tracks: [{
                  id: "sub-v1",
                  kind: "picture",
                  enabled: true,
                  items: [
                    shapeRect49("sub-bg", sec(0), sec(1), "#000000", { x: 0, y: 0, width: w49, height: h49 }),
                  ],
                }, {
                  id: "sub-v2",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    ...shapeRect49("sub-bar", sec(0), sec(1), "#ffffff", { x: 0, y: 0, width: 64, height: h49 }),
                    picture: {
                      frame: { width: 64, height: h49, fit: "fill" },
                      motionBlur: { shutterAngle: 180, anchor: "centered" },
                      animations: {
                        x: {
                          type: "number",
                          keyframes: [
                            { at: sec(0), value: 0, easing: "linear" },
                            { at: sec(1), value: w49 - 64 },
                          ],
                        },
                      },
                    },
                  }],
                }],
                transitions: [],
              },
              audio: base49b.compositions[0].audio,
              groups: [],
            },
          ],
        };
        const svml49b = serializeNleProject(proj49b);
        await writeFile(join(projRoot, doc49b), svml49b, "utf8");

        const res49b = await awaitDelivery(await delivery.start({
          document: doc49b,
          destination: "exports/49b-picture-inputs.mp4",
          profile: { picture: { width: w49, height: h49, frameRate: { numerator: fps49, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "49b-picture-inputs");
        const [rgb49bF3, rgb49bF9, rgb49bF15] = await Promise.all([
          extractFrameRgb24(res49b.resource.address, 3),
          extractFrameRgb24(res49b.resource.address, 9),
          extractFrameRgb24(res49b.resource.address, 15),
        ]);
        // Top half: 2x reversed loop of sub sweep bar (at t=0.1s -> sub t=0.8s -> bar near right; at t=0.3s -> sub t=0.4s -> bar near left-mid)
        const topF3Right = sampleRgb49(rgb49bF3, 236, 45);
        const topF3Left = sampleRgb49(rgb49bF3, 60, 45);
        const topF9Mid = sampleRgb49(rgb49bF9, 134, 45);
        assert(topF3Right[0] > 180 && topF3Left[0] < 60 && topF9Mid[0] > 180,
          `49.2: rev2x subcomp feed mismatch f3R=${JSON.stringify(topF3Right)} f3L=${JSON.stringify(topF3Left)} f9M=${JSON.stringify(topF9Mid)}`);
        // Bottom-left quadrant: Component p.picture() live PiP feed (forward 1x sub sweep bar)
        const pipF3Left = sampleRgb49(rgb49bF3, 28, 135);
        const pipF15Mid = sampleRgb49(rgb49bF15, 80, 135);
        assert(pipF3Left[0] > 160 && pipF15Mid[0] > 160,
          `49.2: component p.picture() PiP feed mismatch f3=${JSON.stringify(pipF3Left)} f15=${JSON.stringify(pipF15Mid)}`);
        // Bottom-right quadrant at F15 (midpoint of tr-wipe): x<240 -> tr-a purple, x>=240 -> tr-b yellow
        const trMidLeft = sampleRgb49(rgb49bF15, 200, 135);
        const trMidRight = sampleRgb49(rgb49bF15, 280, 135);
        assert(trMidLeft[0] > 150 && trMidLeft[1] < 70 && trMidLeft[2] > 170
          && trMidRight[0] > 180 && trMidRight[1] > 150 && trMidRight[2] < 60,
          `49.2: transition p.picture() luma-wipe expected purple left & yellow right, got L=${JSON.stringify(trMidLeft)} R=${JSON.stringify(trMidRight)}`);

        // 49.3 Session deletion protection + track.{create,update,remove} (kind="signal") lifecycle
        const session49 = await openNleStudioProductSession({
          project: host,
          document: doc49b,
          frameExecutor: renderRuntime.video,
          delivery,
          autoSave: false,
        });
        try {
          let sigBlocked = false;
          try {
            await session49.applyBatch({ operations: [{ kind: "track.remove", track: "sig-wipe" }] });
          } catch (err) {
            sigBlocked = String(err?.message ?? err).includes("sig-wipe");
          }
          assert(sigBlocked, "49.3: expected deletion of referenced signal track 'sig-wipe' to be blocked");

          let compBlocked = false;
          try {
            await session49.applyBatch({ operations: [{ kind: "composition.remove", target: "sub" }] });
          } catch (err) {
            compBlocked = String(err?.message ?? err).includes("sub");
          }
          assert(compBlocked, "49.3: expected deletion of referenced composition 'sub' to be blocked");

          const lifecycle = await session49.applyBatch({
            operations: [
              { kind: "track.create", trackKind: "signal", id: "sig-temp", name: "Temp Matte" },
              { kind: "track.update", track: "sig-temp", name: "Temp Matte 2", enabled: false },
              { kind: "track.remove", track: "sig-temp" },
            ],
          });
          assert(lifecycle.steps.length === 3, `49.3: expected 3 signal lifecycle steps, got ${lifecycle.steps.length}`);
        } finally {
          await session49.close();
        }

        const c49WallMs = Math.round(performance.now() - c49T0);
        console.log(`  PASS 49-picture-signals-and-picture-inputs | signal(60f,f6L=${JSON.stringify(f6L)},f30=${JSON.stringify(f30L)},psnr=${psnr49aF30}dB) | rev2x+pip+wipe | delGuard | ${(c49WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "49-picture-signals-and-picture-inputs",
          frames: 90, wallMs: c49WallMs, fps: res49a.execution.throughputFps ?? 0,
          capture: res49a.execution.capture, encoder: "signal+comp+sdk",
          decMode: "-", decodeMs: res49a.execution.timings?.decodeMs ?? 0,
          renderMs: res49a.execution.timings?.renderMs ?? 0,
          encodeMs: res49a.execution.timings?.encodeMs ?? 0,
          resets: 0, surf: res49a.execution.timings?.peakSurfaces ?? 0,
          leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await rm(join(projRoot, doc49a), { force: true });
        await rm(join(projRoot, doc49b), { force: true });
        await rm(compDir49, { recursive: true, force: true });
        await host.components.refresh();
      }
    }

    // Case 50: Stage S3 — Multi-process <adjust> (S3a), Null <rig> parent chains (S3b),
    //          Coaxial <stack isolate="false|true"> (S3c), and 3D <space> + <camera> BSP depth (S3d)
    if (shouldRun("50-s3-adjust-rig-stack-space")) {
      const c50T0 = performance.now();
      const w50 = 320;
      const h50 = 180;
      const fps50 = 30;
      const doc50a = "timeline-c50a.svml";
      const doc50b = "timeline-c50b.svml";
      const doc50c = "timeline-c50c.svml";
      const doc50d = "timeline-c50d.svml";
      const sampleRgb50 = (buf, x, y) => {
        const off = (y * w50 + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const shapeRect50 = (id, start, dur, fill, { width, height, ...transform }) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start,
        duration: dur,
        enabled: true,
        sourceTime: linearMap(Number(dur.ticks), dur.timeBase.denominator),
        parameters: { kind: "rectangle", fill: { color: fill, opacity: 1 } },
        picture: {
          frame: { width, height, fit: "fill" },
          ...(Object.keys(transform).length === 0 ? {} : { transform }),
        },
      });

      try {
        // 50.1 S3a: Multi-process <adjust> Orton Glow (blur -> grade -> screen + animated opacity + path mask + split)
        const base50a = createNleProject({ id: "case-50a-multi-adjust", name: "50a Multi Adjust", canvas: { width: w50, height: h50 } });
        let proj50a = {
          ...base50a,
          compositions: [{
            ...base50a.compositions[0],
            picture: {
              ...base50a.compositions[0].picture,
              tracks: [
                {
                  id: "v-bg",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect50("bg50", sec(0), sec(1), "#102030", { x: 0, y: 0, width: w50, height: h50 })],
                },
                {
                  id: "v-bars",
                  kind: "picture",
                  enabled: true,
                  items: [
                    // Left crisp white bar (inside mask)
                    shapeRect50("bar-l", sec(0), sec(1), "#f03030", { x: 70, y: 50, width: 20, height: 80 }),
                  ],
                },
                {
                  id: "v-bars-r",
                  kind: "picture",
                  enabled: true,
                  items: [
                    // Right identical crisp red bar (outside mask)
                    shapeRect50("bar-r", sec(0), sec(1), "#f03030", { x: 230, y: 50, width: 20, height: 80 }),
                  ],
                },
                {
                  id: "v-adj",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "adj-orton",
                    kind: "adjust",
                    name: "Orton Glow",
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    opacity: 1,
                    blendMode: "screen",
                    animations: {
                      opacity: {
                        type: "number",
                        keyframes: [
                          { at: sec(0), value: 0, easing: "linear" },
                          { at: sec(1), value: 0.85 },
                        ],
                      },
                    },
                    mask: {
                      kind: "path",
                      paths: [{
                        id: "left-half",
                        path: {
                          closed: true,
                          points: [{ p: [0, 0] }, { p: [0.5, 0] }, { p: [0.5, 1] }, { p: [0, 1] }],
                        },
                      }],
                    },
                    processes: [
                      {
                        id: "p-blur",
                        operator: { package: "@hypit/motion-fine", symbol: "blur" },
                        enabled: true,
                        parameters: { radius: 18 },
                      },
                      {
                        id: "p-grade",
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        enabled: true,
                        parameters: { exposure: 1.5 },
                      },
                    ],
                  }],
                },
              ],
            },
          }],
        };
        // Split multi-process adjust at 0.5s & verify SVML round-trip
        proj50a = applyNleTransaction(proj50a, {
          commands: [{ kind: "item.split", id: "adj-orton", at: sec(1, 2), rightId: "adj-orton-r" }],
        });
        const svml50a = serializeNleProject(proj50a);
        const reparsed50a = readNleProject(svml50a);
        assert(reparsed50a.compositions[0].picture.tracks[3].items.length === 2,
          "50.1: multi-process adjust split failed across SVML round-trip");
        assert(reparsed50a.compositions[0].picture.tracks[3].items[1].processes.length === 2,
          "50.1: split right adjust lost processes[]");
        await writeFile(join(projRoot, doc50a), svml50a, "utf8");

        const res50a = await awaitDelivery(await delivery.start({
          document: doc50a,
          destination: "exports/50a-multi-adjust.mp4",
          profile: { picture: { width: w50, height: h50, frameRate: { numerator: fps50, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "50a-multi-adjust");
        const [rgb50aF0, rgb50aF29] = await Promise.all([
          extractFrameRgb24(res50a.resource.address, 0),
          extractFrameRgb24(res50a.resource.address, 29),
        ]);
        // Halo probe 6px left of each red bar edge (x=70 / x=230): (64, 90) vs (224, 90)
        const f0HaloL = sampleRgb50(rgb50aF0, 64, 90);
        const f29HaloL = sampleRgb50(rgb50aF29, 64, 90);
        const f29HaloR = sampleRgb50(rgb50aF29, 224, 90);
        const f29BarL = sampleRgb50(rgb50aF29, 80, 90);
        // At F0 (opacity=0), left halo equals raw navy (~[16,32,48])
        assert(f0HaloL[0] < 35 && f0HaloL[2] > f0HaloL[0],
          `50.1: F0 opacity=0 expected raw navy halo, got ${JSON.stringify(f0HaloL)}`);
        // At F29 (opacity≈0.85 + screen), left halo has strong red Orton bloom while right halo outside mask remains raw navy
        assert(f29HaloL[0] > 95 && f29HaloR[0] < 35 && f29BarL[0] > 235,
          `50.1: F29 Orton multi-process adjust mismatch haloL=${JSON.stringify(f29HaloL)} haloR=${JSON.stringify(f29HaloR)} barL=${JSON.stringify(f29BarL)}`);

        // 50.2 S3b: Null <rig> parent DAG (rig-root -> rig-child -> split clips), z depth scaling,
        //          parent-driven <motion-blur />, static cycle rejection, and session rig lifecycle + deletion guard
        const base50b = createNleProject({ id: "case-50b-rigs", name: "50b Null Rigs", canvas: { width: w50, height: h50 } });
        const proj50b = {
          ...base50b,
          compositions: [{
            ...base50b.compositions[0],
            picture: {
              ...base50b.compositions[0].picture,
              rigs: [
                {
                  id: "rig-root",
                  name: "Root Rig",
                  enabled: true,
                  items: [{
                    id: "xf-root",
                    kind: "rig",
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    transform: { x: 0, y: 0 },
                    animations: {
                      x: {
                        type: "number",
                        keyframes: [
                          { at: sec(0), value: 0, easing: "linear" },
                          { at: sec(1), value: 120 },
                        ],
                      },
                    },
                  }],
                },
                {
                  id: "rig-child",
                  name: "Child Rig",
                  enabled: true,
                  items: [{
                    id: "xf-child",
                    kind: "rig",
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    transform: { x: 0, y: 0, parent: "rig-root" },
                    animations: {
                      y: {
                        type: "number",
                        keyframes: [
                          { at: sec(0), value: 0, easing: "linear" },
                          { at: sec(1), value: 40 },
                        ],
                      },
                    },
                  }],
                },
                {
                  id: "rig-fast",
                  name: "Fast Shutter Rig",
                  enabled: true,
                  items: [{
                    id: "xf-fast",
                    kind: "rig",
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    transform: { x: 0, y: 0 },
                    animations: {
                      x: {
                        type: "number",
                        keyframes: [
                          { at: sec(0), value: 0, easing: "linear" },
                          { at: sec(1), value: 240 },
                        ],
                      },
                    },
                  }],
                },
              ],
              tracks: [
                {
                  id: "v-bg50b",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect50("bg50b", sec(0), sec(1), "#080c14", { x: 0, y: 0, width: w50, height: h50 })],
                },
                {
                  id: "v-z",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    ...shapeRect50("z-card", sec(0), sec(1), "#f0b020", { x: 140, y: 70, width: 40, height: 40 }),
                    picture: {
                      frame: { width: 40, height: 40, fit: "fill" },
                      transform: { x: 140, y: 70, z: 600, perspective: 1200 },
                    },
                  }],
                },
                {
                  id: "v-crosscut",
                  kind: "picture",
                  enabled: true,
                  items: [
                    {
                      ...shapeRect50("cut-a", sec(0), sec(1, 2), "#20e040", { x: 20, y: 20, width: 40, height: 40 }),
                      picture: { frame: { width: 40, height: 40, fit: "fill" }, transform: { x: 20, y: 20, parent: "rig-child" } },
                    },
                    {
                      ...shapeRect50("cut-b", sec(1, 2), sec(1, 2), "#2080f0", { x: 20, y: 20, width: 40, height: 40 }),
                      picture: { frame: { width: 40, height: 40, fit: "fill" }, transform: { x: 20, y: 20, parent: "rig-child" } },
                    },
                  ],
                },
                {
                  id: "v-mb",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    ...shapeRect50("mb-bar", sec(0), sec(1), "#ffffff", { x: 20, y: 140, width: 12, height: 20 }),
                    picture: {
                      frame: { width: 12, height: 20, fit: "fill" },
                      transform: { x: 20, y: 140, parent: "rig-fast" },
                      motionBlur: { shutterAngle: 360, anchor: "centered" },
                    },
                  }],
                },
              ],
            },
          }],
        };
        const svml50b = serializeNleProject(proj50b);
        const reparsed50b = readNleProject(svml50b);
        assert((reparsed50b.compositions[0].picture.rigs?.length ?? 0) === 3,
          "50.2: SVML round-trip lost <rig> tracks");
        assert(reparsed50b.compositions[0].picture.tracks[1].items[0].picture.transform?.z === 600
          && reparsed50b.compositions[0].picture.tracks[2].items[0].picture.transform?.parent === "rig-child",
          "50.2: SVML round-trip lost transform z or parent");

        // Static cycle rejection test
        let rigCycleRejected = false;
        try {
          const cyclic = structuredClone(proj50b);
          cyclic.compositions[0].picture.rigs[0].items[0].transform.parent = "rig-child";
          serializeNleProject(cyclic);
        } catch (err) {
          rigCycleRejected = String(err?.message ?? err).includes("cycle");
        }
        assert(rigCycleRejected, "50.2: expected cyclic <rig> parent chain to be statically rejected");

        await writeFile(join(projRoot, doc50b), svml50b, "utf8");
        const res50b = await awaitDelivery(await delivery.start({
          document: doc50b,
          destination: "exports/50b-rigs.mp4",
          profile: { picture: { width: w50, height: h50, frameRate: { numerator: fps50, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "50b-rigs");
        const [rgb50bF0, rgb50bF15, rgb50bF29] = await Promise.all([
          extractFrameRgb24(res50b.resource.address, 0),
          extractFrameRgb24(res50b.resource.address, 15),
          extractFrameRgb24(res50b.resource.address, 29),
        ]);
        // Cross-cut child tracking: F0 green at (40,40), F15 blue at (100,60), F29 blue at (156,79)
        const rigF0 = sampleRgb50(rgb50bF0, 40, 40);
        const rigF15 = sampleRgb50(rgb50bF15, 100, 60);
        const rigF29 = sampleRgb50(rgb50bF29, 156, 79);
        assert(rigF0[1] > 180 && rigF0[0] < 70, `50.2: F0 green cut-a expected at (40,40), got ${JSON.stringify(rigF0)}`);
        assert(rigF15[2] > 180 && rigF15[0] < 70, `50.2: F15 blue cut-b expected at (100,60), got ${JSON.stringify(rigF15)}`);
        assert(rigF29[2] > 180 && rigF29[0] < 70, `50.2: F29 blue cut-b expected at (156,79), got ${JSON.stringify(rigF29)}`);
        // Depth z=600 scaling (2x around canvas center => [120,200]x[50,130]): probe (126, 90) outside unscaled [140,180]
        const zScaled = sampleRgb50(rgb50bF0, 126, 90);
        const zOutside = sampleRgb50(rgb50bF0, 114, 90);
        assert(zScaled[0] > 190 && zScaled[1] > 140 && zScaled[2] < 70 && zOutside[0] < 35,
          `50.2: z=600 2x depth scaling mismatch scaled=${JSON.stringify(zScaled)} outside=${JSON.stringify(zOutside)}`);
        // Parent-driven motion blur on locally static child: at F15, bar is [140..152], 360° shutter smears to [136..156]
        const mbEdge = sampleRgb50(rgb50bF15, 138, 150);
        const mbCenter = sampleRgb50(rgb50bF15, 146, 150);
        assert(mbEdge[0] > 45 && mbEdge[0] < 235 && mbCenter[0] > 210,
          `50.2: parent-rig motion blur mismatch edge=${JSON.stringify(mbEdge)} center=${JSON.stringify(mbCenter)}`);

        // Session rig lifecycle & deletion protection
        const session50b = await openNleStudioProductSession({
          project: host,
          document: doc50b,
          frameExecutor: renderRuntime.video,
          delivery,
          autoSave: false,
        });
        try {
          let rigBlocked = false;
          try {
            await session50b.applyBatch({ operations: [{ kind: "track.remove", track: "rig-root" }] });
          } catch (err) {
            rigBlocked = String(err?.message ?? err).includes("rig-root");
          }
          assert(rigBlocked, "50.2: expected deletion of referenced rig 'rig-root' to be blocked");

          const rigLifecycle = await session50b.applyBatch({
            operations: [
              { kind: "track.create", trackKind: "rig", id: "rig-temp", name: "Temp Rig" },
              { kind: "track.update", track: "rig-temp", name: "Temp Rig 2" },
              { kind: "rig-item.create", id: "xf-temp", rig: "rig-temp", start: sec(0), duration: sec(1), x: 10, y: 20 },
              { kind: "rig-item.update", item: "xf-temp", z: 50, rotationZ: 30 },
              { kind: "animate.set", target: { kind: "item", item: "xf-temp" }, property: "rotationZ", keyframes: [{ at: sec(0), value: 0 }, { at: sec(1), value: 90 }] },
              { kind: "timeline.remove", items: ["xf-temp"] },
              { kind: "track.remove", track: "rig-temp" },
            ],
          });
          assert(rigLifecycle.steps.length === 7, `50.2: expected 7 rig lifecycle steps, got ${rigLifecycle.steps.length}`);
        } finally {
          await session50b.close();
        }

        // 50.3 S3c: Coaxial <stack isolate="false|true"> — shared transform over outer B,
        // isolated opacity without seam bleed, isolated backdrop blocking, decoupled <clip>,
        // post-transform unbounded blur bloom, isolated <motion-blur>, SVML round-trip & session lifecycle.
        const base50c = createNleProject({ id: "case-50c-stacks", name: "50c Coaxial Stacks", canvas: { width: w50, height: h50 } });
        const nonIsoGreen = shapeRect50("noniso-green", sec(0), sec(1), "#00d040", { x: 20, y: 20, width: 40, height: 40 });
        nonIsoGreen.picture.blendMode = "add";
        const isoAddGreen = shapeRect50("iso-add-green", sec(0), sec(1), "#00d040", { x: 255, y: 20, width: 40, height: 40 });
        isoAddGreen.picture.blendMode = "add";
        const proj50c = {
          ...base50c,
          compositions: [{
            ...base50c.compositions[0],
            picture: {
              ...base50c.compositions[0].picture,
              tracks: [
                // Background red panels for non-isolated vs isolated add-blend contrast
                {
                  id: "v-bg",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect50("bg-red-l", sec(0), sec(1), "#d00000", { x: 0, y: 0, width: 120, height: 80 })],
                },
                {
                  id: "v-bg-r",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect50("bg-red-r", sec(0), sec(1), "#d00000", { x: 240, y: 10, width: 70, height: 60 })],
                },
                // (a) Non-isolated stack: animated x 0->40, green add-blend square blends directly onto outer red bg-red-l
                {
                  kind: "stack",
                  id: "stk-noniso",
                  name: "Non-Isolated Shared Xform",
                  enabled: true,
                  isolate: false,
                  animations: {
                    x: {
                      type: "number",
                      keyframes: [
                        { at: sec(0), value: 0, easing: "linear" },
                        { at: sec(1), value: 40 },
                      ],
                    },
                  },
                  tracks: [{
                    id: "v-noniso-green",
                    kind: "picture",
                    enabled: true,
                    items: [nonIsoGreen],
                  }],
                },
                // (b1) Isolated stack: uniform opacity=0.5 over overlapping opaque red+blue cards -> zero red seam bleed
                {
                  kind: "stack",
                  id: "stk-iso-op",
                  name: "Isolated Opacity",
                  enabled: true,
                  isolate: true,
                  opacity: 0.5,
                  tracks: [
                    {
                      id: "v-iso-red",
                      kind: "picture",
                      enabled: true,
                      items: [shapeRect50("iso-red", sec(0), sec(1), "#f00000", { x: 140, y: 10, width: 50, height: 60 })],
                    },
                    {
                      id: "v-iso-blue",
                      kind: "picture",
                      enabled: true,
                      items: [shapeRect50("iso-blue", sec(0), sec(1), "#0000f0", { x: 165, y: 10, width: 50, height: 60 })],
                    },
                  ],
                },
                // (b2) Isolated stack blocking outer backdrop B: green add-blend card over outer red stays pure green (NOT yellow!)
                {
                  kind: "stack",
                  id: "stk-iso-blend",
                  name: "Isolated Blend Barrier",
                  enabled: true,
                  isolate: true,
                  tracks: [{
                    id: "v-iso-add",
                    kind: "picture",
                    enabled: true,
                    items: [isoAddGreen],
                  }],
                },
                // (c1) Isolated unclipped stack: child overhangs x=[-30..30], translated +60 -> [30..90] WITHOUT clipping x<0,
                // PLUS post-transform blur blooming outside [30..90]
                {
                  kind: "stack",
                  id: "stk-unclipped",
                  name: "Unclipped Isolated + Blur",
                  enabled: true,
                  isolate: true,
                  transform: { x: 60 },
                  processes: [{
                    id: "stk-blur",
                    operator: { package: "@hypit/motion-fine", symbol: "blur" },
                    enabled: true,
                    parameters: { radius: 10 },
                  }],
                  tracks: [{
                    id: "v-overhang",
                    kind: "picture",
                    enabled: true,
                    items: [shapeRect50("overhang-yellow", sec(0), sec(1), "#f0e020", { x: -30, y: 100, width: 60, height: 50 })],
                  }],
                },
                // (c2) Isolated stack WITH explicit <clip x=190 y=100 w=40 h=50> + translate +20 -> [210..250]
                {
                  kind: "stack",
                  id: "stk-clipped",
                  name: "Clipped Isolated",
                  enabled: true,
                  isolate: true,
                  clip: { x: 190, y: 100, width: 40, height: 50 },
                  transform: { x: 20 },
                  tracks: [{
                    id: "v-wide-cyan",
                    kind: "picture",
                    enabled: true,
                    items: [shapeRect50("wide-cyan", sec(0), sec(1), "#20d0e0", { x: 170, y: 100, width: 80, height: 50 })],
                  }],
                },
                // (d) Isolated stack with group <motion-blur> (8 px/frame -> +-4px smear at F15)
                {
                  kind: "stack",
                  id: "stk-mb",
                  name: "Isolated Motion Blur",
                  enabled: true,
                  isolate: true,
                  motionBlur: { shutterAngle: 360 },
                  animations: {
                    x: {
                      type: "number",
                      keyframes: [
                        { at: sec(0), value: 0, easing: "linear" },
                        { at: sec(1), value: 240 },
                      ],
                    },
                  },
                  tracks: [{
                    id: "v-mb-bar",
                    kind: "picture",
                    enabled: true,
                    items: [shapeRect50("mb-bar-mag", sec(0), sec(1), "#f020d0", { x: 20, y: 164, width: 12, height: 12 })],
                  }],
                },
              ],
            },
          }],
        };

        // SVML round-trip + static rejection of opacity on isolate=false
        const svml50c = serializeNleProject(proj50c);
        const reparsed50c = readNleProject(svml50c);
        const stacks50c = reparsed50c.compositions[0].picture.tracks.filter(l => l.kind === "stack");
        assert(stacks50c.length === 6, `50.3: expected 6 <stack> layers after SVML round-trip, got ${stacks50c.length}`);
        assert(stacks50c[0].isolate === false && stacks50c[1].isolate === true && stacks50c[1].opacity === 0.5,
          "50.3: SVML round-trip lost stack isolate/opacity");
        assert(stacks50c[4].clip?.x === 190 && stacks50c[4].clip?.width === 40 && stacks50c[5].motionBlur?.shutterAngle === 360,
          "50.3: SVML round-trip lost stack clip or motionBlur");

        let nonIsoRejected = false;
        try {
          const invalidStack = structuredClone(proj50c);
          invalidStack.compositions[0].picture.tracks[2].opacity = 0.5;
          serializeNleProject(invalidStack);
        } catch (err) {
          nonIsoRejected = String(err?.message ?? err).includes("opacity");
        }
        assert(nonIsoRejected, "50.3: expected non-isolated stack with opacity to be statically rejected");

        await writeFile(join(projRoot, doc50c), svml50c, "utf8");
        const res50c = await awaitDelivery(await delivery.start({
          document: doc50c,
          destination: "exports/50c-stacks.mp4",
          profile: { picture: { width: w50, height: h50, frameRate: { numerator: fps50, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "50c-stacks");
        const rgb50cF15 = await extractFrameRgb24(res50c.resource.address, 15);

        // (a) Non-isolated stack at F15: x=20 => green [40..80]x[20..60] adds onto red bg => yellow at (60,40), pure red at (25,40)
        const nonIsoYellow = sampleRgb50(rgb50cF15, 60, 40);
        const nonIsoRed = sampleRgb50(rgb50cF15, 25, 40);
        assert(nonIsoYellow[0] > 180 && nonIsoYellow[1] > 180 && nonIsoYellow[2] < 80
          && nonIsoRed[0] > 180 && nonIsoRed[1] < 40,
          `50.3: non-isolated add-blend/xform mismatch yellow=${JSON.stringify(nonIsoYellow)} red=${JSON.stringify(nonIsoRed)}`);

        // (b1) Isolated opacity=0.5 over overlapping opaque red [140..190] & blue [165..215]:
        // overlap (178,40) must be pure half-blue (ZERO red seam bleed!), red-only (150,40) half-red
        const isoOverlap = sampleRgb50(rgb50cF15, 178, 40);
        const isoRedOnly = sampleRgb50(rgb50cF15, 150, 40);
        assert(isoOverlap[0] < 18 && isoOverlap[1] < 18 && isoOverlap[2] > 95 && isoOverlap[2] < 150
          && isoRedOnly[0] > 95 && isoRedOnly[0] < 150 && isoRedOnly[2] < 18,
          `50.3: isolated opacity seam mismatch overlap=${JSON.stringify(isoOverlap)} redOnly=${JSON.stringify(isoRedOnly)}`);

        // (b2) Isolated blend barrier over outer red [240..310]: add-blend green inside isolate=true stays pure green (NOT yellow!)
        const isoBarrierGreen = sampleRgb50(rgb50cF15, 275, 40);
        assert(isoBarrierGreen[0] < 30 && isoBarrierGreen[1] > 180,
          `50.3: isolated blend barrier leaked outer red backdrop: ${JSON.stringify(isoBarrierGreen)}`);

        // (c1) Unclipped overhang: originally x=[-30..0] survives isolation & shifts to [30..60]; blur halo blooms to x=94
        const overhangInside = sampleRgb50(rgb50cF15, 45, 125);
        const blurHalo = sampleRgb50(rgb50cF15, 94, 125);
        assert(overhangInside[0] > 200 && overhangInside[1] > 185 && overhangInside[2] < 60
          && blurHalo[0] > 25 && blurHalo[0] < 225,
          `50.3: unclipped overhang/blur mismatch inside=${JSON.stringify(overhangInside)} halo=${JSON.stringify(blurHalo)}`);

        // (c2) Explicit <clip x=190 w=40> + translate +20 => [210..250] bright cyan; outside [202] & [258] black
        const clipInside = sampleRgb50(rgb50cF15, 230, 125);
        const clipOutL = sampleRgb50(rgb50cF15, 202, 125);
        const clipOutR = sampleRgb50(rgb50cF15, 258, 125);
        assert(clipInside[0] < 60 && clipInside[1] > 180 && clipInside[2] > 190
          && clipOutL[1] < 20 && clipOutL[2] < 20 && clipOutR[1] < 20 && clipOutR[2] < 20,
          `50.3: explicit stack clip mismatch inside=${JSON.stringify(clipInside)} outL=${JSON.stringify(clipOutL)} outR=${JSON.stringify(clipOutR)}`);

        // (d) Isolated group motion blur at F15: bar at [140..152], 360° shutter smears edge (138, 170)
        const stkMbEdge = sampleRgb50(rgb50cF15, 138, 170);
        const stkMbCenter = sampleRgb50(rgb50cF15, 146, 170);
        assert(stkMbEdge[0] > 40 && stkMbEdge[0] < 235 && stkMbCenter[0] > 190,
          `50.3: isolated stack motion blur mismatch edge=${JSON.stringify(stkMbEdge)} center=${JSON.stringify(stkMbCenter)}`);

        // (e) Session stack lifecycle: create -> child track -> update -> animate -> remove
        const session50c = await openNleStudioProductSession({
          project: host,
          document: doc50c,
          frameExecutor: renderRuntime.video,
          delivery,
          autoSave: false,
        });
        try {
          const stackLifecycle = await session50c.applyBatch({
            operations: [
              { kind: "picture-container.create", containerKind: "stack", id: "stk-temp", name: "Temp Stack", isolate: true, opacity: 0.75 },
              { kind: "track.create", trackKind: "picture", id: "trk-in-stk", parentStack: "stk-temp" },
              { kind: "picture-container.update", container: "stk-temp", clip: { x: 10, y: 10, width: 100, height: 80 }, opacity: 0.5 },
              { kind: "process.materialize", target: { kind: "stack", stack: "stk-temp" }, id: "stk-blur", package: "@hypit/motion-fine", offering: "blur", parameters: { radius: 8 } },
              { kind: "process.update", target: { kind: "stack", stack: "stk-temp" }, process: "stk-blur", enabled: false, parameters: { radius: 12 } },
              { kind: "process.remove", target: { kind: "stack", stack: "stk-temp" }, process: "stk-blur" },
              { kind: "animate.set", target: { kind: "stack", stack: "stk-temp" }, property: "opacity", keyframes: [{ at: sec(0), value: 0 }, { at: sec(1), value: 1 }] },
              { kind: "track.remove", track: "trk-in-stk" },
              { kind: "picture-container.remove", container: "stk-temp" },
            ],
          });
          assert(stackLifecycle.steps.length === 9, `50.3: expected 9 stack lifecycle steps, got ${stackLifecycle.steps.length}`);
        } finally {
          await session50c.close();
        }

        // 50.4 S3d: Shared 3D <space> + <camera>/<shot> + WebGPU analytical BSP depth intersection,
        // alpha signal-matte window behind intersecting seam, camera parallax & hard shot cut,
        // static rejection of <adjust> inside <space>, SVML round-trip & session lifecycle.
        const base50d = createNleProject({ id: "case-50d-space3d", name: "50d 3D Space BSP", canvas: { width: w50, height: h50 } });
        const redCard50d = shapeRect50("card-red-45", sec(0), sec(1), "#e02020", { x: 100, y: 40, width: 120, height: 100, rotationY: 45 });
        redCard50d.picture.processes = [{
          id: "proc-red-matte",
          operator: { package: "@hypit/motion-fine", symbol: "media-matte" },
          enabled: true,
          parameters: { channel: "alpha" },
          pictureInputs: {
            matte: { source: "signal", signal: "sig-window", fit: "fill" },
          },
        }];
        const blueCard50d = shapeRect50("card-blue-m45", sec(0), sec(1), "#2040f0", { x: 100, y: 40, width: 120, height: 100, rotationY: -45 });
        const fgMarker50d = shapeRect50("fg-green-z300", sec(0), sec(1), "#20d040", { x: 145, y: 26, width: 30, height: 20, z: 300 });
        const proj50d = {
          ...base50d,
          compositions: [{
            ...base50d.compositions[0],
            picture: {
              ...base50d.compositions[0].picture,
              // Offscreen <signal> matte with top & bottom solid bands and transparent middle window [70..110]
              signals: [{
                id: "sig-window",
                name: "Middle Window Matte",
                enabled: true,
                items: [
                  shapeRect50("sig-top", sec(0), sec(1), "#ffffff", { x: 0, y: 0, width: w50, height: 70 }),
                ],
              }],
              tracks: [{
                kind: "space",
                id: "stage-3d",
                name: "3D Stage",
                enabled: true,
                camera: {
                  id: "cam-main",
                  name: "Main Camera",
                  enabled: true,
                  items: [
                    {
                      id: "shot-orbit",
                      kind: "camera",
                      name: "Orbit Right",
                      start: sec(0),
                      duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
                      enabled: true,
                      camera: { x: 160, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 0 },
                      animations: {
                        x: {
                          type: "number",
                          keyframes: [
                            { at: sec(0), value: 160, easing: "linear" },
                            { at: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } }, value: 360 },
                          ],
                        },
                      },
                    },
                    {
                      id: "shot-left",
                      kind: "camera",
                      name: "Cut Left",
                      start: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
                      duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
                      enabled: true,
                      camera: { x: 0, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 0 },
                    },
                  ],
                },
                tracks: [
                  { id: "v-3d-red", kind: "picture", enabled: true, items: [redCard50d] },
                  { id: "v-3d-blue", kind: "picture", enabled: true, items: [blueCard50d] },
                  { id: "v-3d-fg", kind: "picture", enabled: true, items: [fgMarker50d] },
                ],
              }],
            },
          }],
        };

        // SVML round-trip + static rejection of <adjust> inside <space>
        const svml50d = serializeNleProject(proj50d);
        const reparsed50d = readNleProject(svml50d);
        const space50d = reparsed50d.compositions[0].picture.tracks[0];
        assert(space50d.kind === "space" && space50d.camera?.items.length === 2 && space50d.tracks.length === 3,
          "50.4: SVML round-trip lost <space> / <camera> / <shot> structure");
        assert(space50d.camera.items[0].camera.targetX === 160 && space50d.camera.items[1].camera.x === 0,
          "50.4: SVML round-trip lost camera shot coordinates");

        let adjustInSpaceRejected = false;
        try {
          const invalidSpace = structuredClone(proj50d);
          invalidSpace.compositions[0].picture.tracks[0].tracks.push({
            id: "v-bad-adj",
            kind: "picture",
            enabled: true,
            items: [{
              id: "bad-adj",
              kind: "adjust",
              start: sec(0),
              duration: sec(1),
              enabled: true,
              processes: [{
                id: "p-bad",
                operator: { package: "@hypit/motion-fine", symbol: "blur" },
                enabled: true,
                parameters: { radius: 4 },
              }],
            }],
          });
          serializeNleProject(invalidSpace);
        } catch (err) {
          adjustInSpaceRejected = String(err?.message ?? err).includes("Adjust");
        }
        assert(adjustInSpaceRejected, "50.4: expected <adjust> inside <space> to be statically rejected");

        await writeFile(join(projRoot, doc50d), svml50d, "utf8");
        const res50d = await awaitDelivery(await delivery.start({
          document: doc50d,
          destination: "exports/50d-space3d.mp4",
          profile: { picture: { width: w50, height: h50, frameRate: { numerator: fps50, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "50d-space3d");
        const [rgb50dF0, rgb50dF12, rgb50dF15] = await Promise.all([
          extractFrameRgb24(res50d.resource.address, 0),
          extractFrameRgb24(res50d.resource.address, 12),
          extractFrameRgb24(res50d.resource.address, 15),
        ]);

        // At F0 (symmetric straight-on camera at (160,90,1200)):
        // (1) True 3D BSP depth intersection across x=160:
        //     - Left-top (140, 62): +45° Red card is IN FRONT of -45° Blue card (despite Red being on bottom track!)
        //     - Right-top (180, 62): -45° Blue card is IN FRONT of +45° Red card
        // (2) Alpha transparency through BSP split seam:
        //     - Left-bottom (140, 110): Red card is masked transparent by sig-window (only y=[0..70] solid!),
        //       so Blue card behind Red shows cleanly through at (140, 110)!
        const bspLeftTop = sampleRgb50(rgb50dF0, 140, 62);
        const bspRightTop = sampleRgb50(rgb50dF0, 180, 62);
        const bspLeftMatteHole = sampleRgb50(rgb50dF0, 140, 110);
        const bspRightBot = sampleRgb50(rgb50dF0, 180, 110);
        assert(bspLeftTop[0] > 180 && bspLeftTop[2] < 60,
          `50.4: F0 left-top expected Red in front of Blue via BSP, got Ltop=${JSON.stringify(bspLeftTop)} Rtop=${JSON.stringify(bspRightTop)} Lbot=${JSON.stringify(bspLeftMatteHole)} Rbot=${JSON.stringify(bspRightBot)}`);
        assert(bspRightTop[2] > 180 && bspRightTop[0] < 60,
          `50.4: F0 right-top expected Blue in front of Red via BSP, got ${JSON.stringify(bspRightTop)}`);
        assert(bspLeftMatteHole[2] > 180 && bspLeftMatteHole[0] < 60,
          `50.4: F0 left-bottom expected Blue visible through Red's signal matte hole, got ${JSON.stringify(bspLeftMatteHole)}`);

        // (3) Camera parallax shift (F0 -> F12) and instant <shot> cut (F12 -> F15) on z=+300 foreground green marker:
        //     - F0 (cam x=160): marker centered at x=160
        //     - F12 (cam x=320 looking at 160): marker shifts left to ~x=108
        //     - F15 (shot-left cam x=0 looking at 160): marker jumps right to ~x=212
        const fgF0Center = sampleRgb50(rgb50dF0, 160, 18);
        const fgF12Left = sampleRgb50(rgb50dF12, 108, 18);
        const fgF12Center = sampleRgb50(rgb50dF12, 160, 18);
        const fgF15Right = sampleRgb50(rgb50dF15, 212, 18);
        const fgF15Left = sampleRgb50(rgb50dF15, 108, 18);
        assert(fgF0Center[1] > 170 && fgF12Left[1] > 170 && fgF12Center[1] < 35
          && fgF15Right[1] > 170 && fgF15Left[1] < 35,
          `50.4: camera parallax/cut mismatch f0=${JSON.stringify(fgF0Center)} f12L=${JSON.stringify(fgF12Left)} f12C=${JSON.stringify(fgF12Center)} f15R=${JSON.stringify(fgF15Right)} f15L=${JSON.stringify(fgF15Left)}`);

        // (4) Session lifecycle: picture-container.{create,update,remove}, track.create(parentSpace), camera-shot.{create,update}, timeline.remove, animate.set(space & camera shot)
        const session50d = await openNleStudioProductSession({
          project: host,
          document: doc50d,
          frameExecutor: renderRuntime.video,
          delivery,
          autoSave: false,
        });
        try {
          const spaceLifecycle = await session50d.applyBatch({
            operations: [
              { kind: "picture-container.create", containerKind: "space", id: "space-temp", name: "Temp 3D Space" },
              { kind: "track.create", trackKind: "picture", id: "trk-in-space", parentSpace: "space-temp" },
              { kind: "camera-shot.create", id: "shot-temp", space: "space-temp", start: sec(0), duration: sec(1), x: 160, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 0 },
              { kind: "camera-shot.update", item: "shot-temp", fov: 45, roll: 5 },
              { kind: "animate.set", target: { kind: "item", item: "shot-temp" }, property: "fov", keyframes: [{ at: sec(0), value: 35 }, { at: sec(1), value: 55 }] },
              { kind: "picture-container.update", container: "space-temp", opacity: 0.8 },
              { kind: "animate.set", target: { kind: "space", space: "space-temp" }, property: "opacity", keyframes: [{ at: sec(0), value: 0 }, { at: sec(1), value: 1 }] },
              { kind: "timeline.remove", items: ["shot-temp"] },
              { kind: "track.remove", track: "trk-in-space" },
              { kind: "picture-container.remove", container: "space-temp" },
            ],
          });
          assert(spaceLifecycle.steps.length === 10, `50.4: expected 10 space lifecycle steps, got ${spaceLifecycle.steps.length}`);
        } finally {
          await session50d.close();
        }

        const c50WallMs = Math.round(performance.now() - c50T0);
        console.log(`  PASS 50-s3-adjust-rig-stack-space | s3a(f0=${JSON.stringify(f0HaloL)}->f29=${JSON.stringify(f29HaloL)}/unmasked=${JSON.stringify(f29HaloR)}) | s3b(rigF15=${JSON.stringify(rigF15)},z2x=${JSON.stringify(zScaled)},mbEdge=${mbEdge[0]}) | s3c(nonIso=${JSON.stringify(nonIsoYellow)},isoOp=${JSON.stringify(isoOverlap)},overhang=${JSON.stringify(overhangInside)},halo=${blurHalo[0]},mb=${stkMbEdge[0]}) | s3d(bspL=${JSON.stringify(bspLeftTop)},bspR=${JSON.stringify(bspRightTop)},hole=${JSON.stringify(bspLeftMatteHole)},camCut=${JSON.stringify(fgF15Right)}) | ${(c50WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "50-s3-adjust-rig-stack-space",
          frames: 120, wallMs: c50WallMs, fps: res50a.execution.throughputFps ?? 0,
          capture: res50a.execution.capture, encoder: "s3a+s3b+s3c+s3d",
          decMode: "-", decodeMs: res50a.execution.timings?.decodeMs ?? 0,
          renderMs: res50a.execution.timings?.renderMs ?? 0,
          encodeMs: res50a.execution.timings?.encodeMs ?? 0,
          resets: 0, surf: res50a.execution.timings?.peakSurfaces ?? 0,
          leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await rm(join(projRoot, doc50a), { force: true });
        await rm(join(projRoot, doc50b), { force: true });
        await rm(join(projRoot, doc50c), { force: true });
        await rm(join(projRoot, doc50d), { force: true });
      }
    }

    // -------------------------------------------------------------------------
    // Case 51: Stage S4 completeness closure
    //   51.1 (S4a): Shared Composition <val> channels across Picture & Audio,
    //               pure-GPU dynamic framing (width/height/size/content/crop/anchor + dynamic border),
    //               and deterministic 3D -> 2D point projection (project-space/target/point + behind-camera hide).
    // -------------------------------------------------------------------------
    if (shouldRun("51-s4-val-framing-time-linear")) {
      console.log("[Case 51] S4 completeness closure (S4a + S4b + S4c: <val>, framing, 3D->2D, posterize, echo, frame-blend, linear-srgb)...");
      const c51T0 = performance.now();
      const fps51 = 30;
      const doc51a = "case51a-val.svml";
      const doc51b = "case51b-framing.svml";
      const doc51c = "case51c-proj3d.svml";
      const doc51d = "case51d-posterize.svml";
      const doc51e = "case51e-echo.svml";
      const doc51f = "case51f-frame-blend.svml";
      const doc51g = "case51g-srgb-seam.svml";
      const doc51h = "case51h-linear-seam.svml";
      const doc51i = "case51i-linear-hdr.svml";
      const doc51j = "case51j-mixed-srgb-in-linear.svml";
      const doc51k = "case51k-mixed-linear-in-srgb.svml";
      const s4bMovingMp4 = join(mediaDir, "s4b-moving.mp4");
      const s4bAltMp4 = join(mediaDir, "s4b-alt.mp4");
      const sampleRgb51 = (buf, w, h, x, y) => {
        const px = Math.max(0, Math.min(w - 1, Math.round(x)));
        const py = Math.max(0, Math.min(h - 1, Math.round(y)));
        const off = (py * w + px) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const shapeRect51 = (id, color, rect, extras = {}) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start: extras.start ?? sec(0),
        duration: extras.duration ?? sec(1),
        enabled: true,
        sourceTime: linearMap(extras.durNum ?? 1, extras.durDen ?? 1, 0, 1, 1, 1),
        parameters: { kind: "rectangle", fill: { color, opacity: 1 }, stroke: { color: "#000000", width: 0 } },
        picture: {
          frame: {
            width: rect.width,
            height: rect.height,
            fit: rect.fit ?? "fill",
            ...(rect.contentX === undefined ? {} : { contentX: rect.contentX }),
            ...(rect.contentY === undefined ? {} : { contentY: rect.contentY }),
          },
          ...((rect.x ?? 0) === 0 && (rect.y ?? 0) === 0 && (rect.z ?? 0) === 0
            && (rect.scaleX ?? 1) === 1 && (rect.scaleY ?? 1) === 1
            && (rect.rotationX ?? 0) === 0 && (rect.rotationY ?? 0) === 0 && (rect.rotationZ ?? 0) === 0
            && rect.anchorX === undefined && rect.anchorY === undefined && rect.parent === undefined
            ? {}
            : {
                transform: {
                  ...(rect.x === undefined ? {} : { x: rect.x }),
                  ...(rect.y === undefined ? {} : { y: rect.y }),
                  ...(rect.z === undefined ? {} : { z: rect.z }),
                  ...(rect.scaleX === undefined ? {} : { scaleX: rect.scaleX }),
                  ...(rect.scaleY === undefined ? {} : { scaleY: rect.scaleY }),
                  ...(rect.rotationX === undefined ? {} : { rotationX: rect.rotationX }),
                  ...(rect.rotationY === undefined ? {} : { rotationY: rect.rotationY }),
                  ...(rect.rotationZ === undefined ? {} : { rotationZ: rect.rotationZ }),
                  ...(rect.anchorX === undefined ? {} : { anchorX: rect.anchorX }),
                  ...(rect.anchorY === undefined ? {} : { anchorY: rect.anchorY }),
                  ...(rect.parent === undefined ? {} : { parent: rect.parent }),
                },
              }),
          ...(extras.opacity === undefined ? {} : { opacity: extras.opacity }),
          ...(extras.blendMode === undefined ? {} : { blendMode: extras.blendMode }),
          ...(extras.animations === undefined ? {} : { animations: extras.animations }),
          ...(extras.processes === undefined ? {} : { processes: extras.processes }),
        },
      });
      const tone51Path = join(workDir, "s4-tone440.wav");
      const vBandsPath = join(workDir, "s4-vertical-4bands.png");
      const hSplitPath = join(workDir, "s4-horizontal-2split.png");
      await Promise.all([
        ffmpeg([
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.0",
          "-af", "volume=2",
          "-ac", "2", "-c:a", "pcm_s16le", tone51Path,
        ]),
        // 180x320 vertical 4-band image: [0..80) RED, [80..160) GREEN, [160..240) BLUE, [240..320) YELLOW
        ffmpeg([
          "-f", "lavfi", "-i", "color=c=#ff0000:s=180x80:d=1",
          "-f", "lavfi", "-i", "color=c=#00ff00:s=180x80:d=1",
          "-f", "lavfi", "-i", "color=c=#0000ff:s=180x80:d=1",
          "-f", "lavfi", "-i", "color=c=#ffff00:s=180x80:d=1",
          "-filter_complex", "[0:v][1:v][2:v][3:v]vstack=inputs=4",
          "-frames:v", "1", vBandsPath,
        ]),
        // 360x180 horizontal 2-half image: [0..180) MAGENTA, [180..360) CYAN
        ffmpeg([
          "-f", "lavfi", "-i", "color=c=#ff00ff:s=180x180:d=1",
          "-f", "lavfi", "-i", "color=c=#00ffff:s=180x180:d=1",
          "-filter_complex", "[0:v][1:v]hstack=inputs=2",
          "-frames:v", "1", hSplitPath,
        ]),
      ]);
      const [tone51Asset, vBandsAsset, hSplitAsset] = await Promise.all([
        adopt(tone51Path, "audio/wav"),
        adopt(vBandsPath, "image/png"),
        adopt(hSplitPath, "image/png"),
      ]);

      try {
        // --- 51.1a: Shared Composition <val> channels across Picture & Audio ---
        const w51a = 240, h51a = 120;
        const base51a = createNleProject({ id: "case-51a-val", name: "51a-val", canvas: { width: w51a, height: h51a } });
        const proj51a = {
          ...base51a,
          compositions: [{
            ...base51a.compositions[0],
            values: [
              {
                id: "beat",
                name: "Beat Pulse",
                track: {
                  loop: "cycle",
                  keyframes: [
                    { at: sec(0), value: 0 },
                    { at: sec(1, 2), value: 1 },
                    { at: sec(1), value: 0 },
                  ],
                },
              },
              {
                id: "mover",
                name: "3D Mover",
                track: {
                  type: "vec3",
                  keyframes: [
                    { at: sec(0), value: [20, 40, 0] },
                    { at: sec(1), value: [180, 40, 0] },
                  ],
                },
              },
            ],
            picture: {
              ...base51a.compositions[0].picture,
              tracks: [
                {
                  id: "v-val",
                  kind: "picture",
                  enabled: true,
                  items: [
                    shapeRect51("box-val", "#ff0000", { x: 20, y: 40, width: 40, height: 40 }, {
                      animations: {
                        // Extract X from vec3 <val id="mover">!
                        x: { ref: "mover", component: "x" },
                      },
                    }),
                  ],
                },
                {
                  id: "v-val-adj",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "adj-val-blur",
                    kind: "adjust",
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    processes: [{
                      id: "p-blur-val",
                      operator: { package: "@hypit/motion-fine", symbol: "blur" },
                      enabled: true,
                      parameters: { radius: 0 },
                      animations: {
                        // Scale beat [0..1] -> blur radius [0..24] across canvas
                        radius: { ref: "beat", scale: 24, min: 0, max: 24 },
                      },
                    }],
                  }],
                },
              ],
            },
            audio: {
              ...base51a.compositions[0].audio,
              tracks: [{
                kind: "audio", id: "a-val",
                enabled: true,
                animations: {
                  // Inverted ducking from the SAME <val id="beat">: gain = 1 - 0.85 * beat -> 1.0 @ t=0, 0.15 @ t=0.5
                  gain: { ref: "beat", scale: -0.85, offset: 1, min: 0.05 },
                },
                items: [{
                  id: "tone-val",
                  kind: "present",
                  source: "media",
                  asset: { path: tone51Asset },
                  start: sec(0),
                  duration: sec(1),
                  enabled: true,
                  sourceTime: linearMap(1, 1, 0, 1, 1, 1),
                }],
              }],
            },
          }],
        };

        // Verify SVML round-trip for <val> & <animate ref="...">
        const svml51a = serializeNleProject(proj51a);
        assert(svml51a.includes('<val id="beat"') && svml51a.includes('ref="beat"') && svml51a.includes('component="x"'),
          "51.1a: serialized SVML missing <val> or <animate ref>");
        const reparsed51a = readNleProject(svml51a);
        assert(reparsed51a.compositions[0].values?.length === 2, "51.1a: SVML round-trip lost <val> channels");

        // Verify static validation rejects missing <val> ref & type mismatch
        let badValRejected = false;
        try {
          const bad = structuredClone(proj51a);
          bad.compositions[0].picture.tracks[0].items[0].picture.animations.x = { ref: "missing-val" };
          serializeNleProject(bad);
        } catch (err) {
          badValRejected = String(err?.message ?? err).includes("missing-val");
        }
        assert(badValRejected, "51.1a: expected missing <val> ref to be statically rejected");

        await writeFile(join(projRoot, doc51a), svml51a, "utf8");
        const res51a = await awaitDelivery(await delivery.start({
          document: doc51a,
          destination: "exports/51a-val.mp4",
          profile: {
            picture: { width: w51a, height: h51a, frameRate: { numerator: fps51, denominator: 1 }, background: "#000000", quality: "standard" },
            audio: { sampleRate: 48000, channels: 2 },
          },
        }), "51a-val");
        const [rgb51aF0, rgb51aF15] = await Promise.all([
          extractFrameRgb24(res51a.resource.address, 0),
          extractFrameRgb24(res51a.resource.address, 15),
        ]);
        // At F0 (t=0): box at x=20..60, beat=0 -> blur=0 (sharp edge: center red >220, outside at x=12 black <15)
        const valF0In = sampleRgb51(rgb51aF0, w51a, h51a, 40, 60);
        const valF0Out = sampleRgb51(rgb51aF0, w51a, h51a, 12, 60);
        // At F15 (t=0.5): box at x=100..140, beat=1 -> blur=24 (red halo bleeds out to x=92: >30, while old x=40 is dark)
        const valF15Halo = sampleRgb51(rgb51aF15, w51a, h51a, 92, 60);
        const valF15Old = sampleRgb51(rgb51aF15, w51a, h51a, 40, 60);
        assert(valF0In[0] > 210 && valF0Out[0] < 15 && valF15Halo[0] > 30 && valF15Old[0] < 20,
          `51.1a: <val> picture mismatch f0In=${JSON.stringify(valF0In)} f0Out=${JSON.stringify(valF0Out)} f15Halo=${JSON.stringify(valF15Halo)} f15Old=${JSON.stringify(valF15Old)}`);
        // Audio ducking from the SAME <val id="beat">: loud near t=0.05..0.15, ducked near t=0.45..0.55!
        const aud51Start = await probeStereoWindowRms(res51a.resource.address, 0.04, 0.14);
        const aud51Mid = await probeStereoWindowRms(res51a.resource.address, 0.45, 0.55);
        assert(aud51Start.rms > 0.08 && aud51Mid.rms < aud51Start.rms * 0.35,
          `51.1a: <val> cross-domain audio ducking mismatch startRms=${aud51Start.rms.toFixed(3)} midRms=${aud51Mid.rms.toFixed(3)}`);

        // Session batch lifecycle for val.{create,update,remove} + deletion guard
        const session51 = await openNleStudioProductSession({
          project: host,
          document: doc51a,
          frameExecutor: renderRuntime.video,
          delivery,
          autoSave: false,
        });
        try {
          const valCreateRes = await session51.applyBatch({
            operations: [
              { kind: "val.create", id: "val-temp", name: "Temp", keyframes: [{ at: sec(0), value: 0.2 }, { at: sec(1), value: 0.9 }] },
              { kind: "val.update", val: "val-temp", name: "Temp Renamed", loop: "pingpong" },
              { kind: "animate.set", target: { kind: "item", item: "box-val" }, property: "opacity", ref: "val-temp", min: 0, max: 1 },
            ],
          });
          assert(valCreateRes.steps.length === 3, `51.1a: expected 3 val session steps, got ${valCreateRes.steps.length}`);
          let removeBlocked = false;
          try {
            await session51.applyBatch({ operations: [{ kind: "val.remove", val: "val-temp" }] });
          } catch (err) {
            removeBlocked = String(err?.message ?? err).includes("referenced");
          }
          assert(removeBlocked, "51.1a: expected val.remove while referenced to fail");
          await session51.applyBatch({
            operations: [
              { kind: "animate.remove", target: { kind: "item", item: "box-val" }, property: "opacity" },
              { kind: "val.remove", val: "val-temp" },
            ],
          });
        } finally {
          await session51.close();
        }

        // --- 51.1b: Dynamic framing & anchor (vertical fullscreen -> top-half 25%-75% cover + horizontal contentX pan + crop + dynamic border) ---
        const w51b = 180, h51b = 320;
        const base51b = createNleProject({ id: "case-51b-framing", name: "51b-framing", canvas: { width: w51b, height: h51b } });
        const proj51b = {
          ...base51b,
          compositions: [{
            ...base51b.compositions[0],
            picture: {
              ...base51b.compositions[0].picture,
              tracks: [
                {
                  id: "v-portrait",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "portrait-item",
                    kind: "present",
                    source: "media",
                    asset: { path: vBandsAsset },
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    sourceTime: linearMap(1, 1, 0, 1, 1, 1),
                    picture: {
                      // Fullscreen 180x320 -> top-half 180x160 with fit="cover" & contentY=0.5 -> exact 25%-75% middle band!
                      frame: { width: 180, height: 320, fit: "cover", contentY: 0.5 },
                      animations: {
                        height: {
                          keyframes: [
                            { at: sec(0), value: 320 },
                            { at: sec(29, 30), value: 160 },
                          ],
                        },
                      },
                      processes: [{
                        id: "p-border-dyn",
                        operator: { package: "@hypit/motion-fine", symbol: "border" },
                        enabled: true,
                        parameters: { width: 6, color: "#ffffff", radius: 0 },
                      }],
                    },
                  }],
                },
                {
                  id: "v-pan",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "pan-item",
                    kind: "present",
                    source: "media",
                    asset: { path: hSplitAsset },
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    sourceTime: linearMap(1, 1, 0, 1, 1, 1),
                    picture: {
                      // Bottom half [180..300]: 180x120 window covering 360x180 (left MAGENTA, right CYAN), panning contentX 0 -> 1
                      frame: { width: 180, height: 120, fit: "cover", contentX: 0 }, transform: { y: 180 },
                      animations: {
                        contentX: {
                          keyframes: [
                            { at: sec(0), value: 0 },
                            { at: sec(29, 30), value: 1 },
                          ],
                        },
                      },
                    },
                  }],
                },
              ],
            },
          }],
        };
        const svml51b = serializeNleProject(proj51b);
        assert(svml51b.includes('property="height"') && svml51b.includes('property="contentX"'),
          "51.1b: SVML missing height/contentX framing animations");
        readNleProject(svml51b);
        await writeFile(join(projRoot, doc51b), svml51b, "utf8");
        const res51b = await awaitDelivery(await delivery.start({
          document: doc51b,
          destination: "exports/51b-framing.mp4",
          profile: { picture: { width: w51b, height: h51b, frameRate: { numerator: fps51, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "51b-framing");
        const [rgb51bF0, rgb51bF29] = await Promise.all([
          extractFrameRgb24(res51b.resource.address, 0),
          extractFrameRgb24(res51b.resource.address, 29),
        ]);
        // At F0 (H=320): y=40 is RED (0..80), y=120 is GREEN (80..160), pan at y=240 shows MAGENTA (contentX=0)
        const f0TopBand = sampleRgb51(rgb51bF0, w51b, h51b, 90, 40);
        const f0MidBand = sampleRgb51(rgb51bF0, w51b, h51b, 90, 120);
        const f0Pan = sampleRgb51(rgb51bF0, w51b, h51b, 90, 240);
        assert(f0TopBand[0] > 200 && f0TopBand[1] < 40 && f0MidBand[1] > 200 && f0MidBand[0] < 40
          && f0Pan[0] > 200 && f0Pan[2] > 200 && f0Pan[1] < 40,
          `51.1b: F0 bands mismatch top=${JSON.stringify(f0TopBand)} mid=${JSON.stringify(f0MidBand)} pan=${JSON.stringify(f0Pan)}`);
        // At F29 (H=160, fit="cover", contentY=0.5):
        //   - y=40 must now be GREEN (25%-50% of original vertical video!)
        //   - y=120 must now be BLUE (50%-75% of original vertical video!)
        //   - y=157 must be WHITE dynamic border tightly hugging H=160!
        //   - y=170 (gap between portrait H=160 and pan y=180) must be BLACK background!
        //   - y=240 (pan contentX=1) must now be CYAN!
        const f29Upper = sampleRgb51(rgb51bF29, w51b, h51b, 90, 40);
        const f29Lower = sampleRgb51(rgb51bF29, w51b, h51b, 90, 120);
        const f29Border = sampleRgb51(rgb51bF29, w51b, h51b, 90, 157);
        const f29Gap = sampleRgb51(rgb51bF29, w51b, h51b, 90, 170);
        const f29Pan = sampleRgb51(rgb51bF29, w51b, h51b, 90, 240);
        assert(f29Upper[1] > 200 && f29Upper[0] < 40 && f29Lower[2] > 200 && f29Lower[0] < 40
          && f29Border[0] > 200 && f29Border[1] > 200 && f29Border[2] > 200
          && f29Gap[0] < 20 && f29Gap[1] < 20 && f29Gap[2] < 20
          && f29Pan[1] > 200 && f29Pan[2] > 200 && f29Pan[0] < 40,
          `51.1b: F29 dynamic framing mismatch upper=${JSON.stringify(f29Upper)} lower=${JSON.stringify(f29Lower)} border=${JSON.stringify(f29Border)} gap=${JSON.stringify(f29Gap)} pan=${JSON.stringify(f29Pan)}`);

        // --- 51.1c: Deterministic 3D -> 2D Point Projection (rotating card + camera cut + behind-camera hide) ---
        const w51c = 320, h51c = 180;
        const base51c = createNleProject({ id: "case-51c-proj3d", name: "51c-proj3d", canvas: { width: w51c, height: h51c } });
        const proj51c = {
          ...base51c,
          compositions: [{
            ...base51c.compositions[0],
            picture: {
              ...base51c.compositions[0].picture,
              tracks: [
                {
                  kind: "space",
                  id: "stage-s4",
                  name: "Stage S4",
                  enabled: true,
                  camera: {
                    id: "cam-s4",
                    enabled: true,
                    items: [
                      // [0, 0.5s): straight-on default camera at (160, 90, 1200) looking at (160, 90, 0)
                      {
                        id: "shot-front",
                        kind: "camera",
                        start: sec(0),
                        duration: sec(1, 2),
                        enabled: true,
                        camera: { x: 160, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 0 },
                      },
                      // [0.5s, 1.0s): side camera at (0, 90, 1200) looking at (160, 90, 0)
                      {
                        id: "shot-side",
                        kind: "camera",
                        start: sec(1, 2),
                        duration: sec(1, 2),
                        enabled: true,
                        camera: { x: 0, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 0 },
                      },
                      // [1.0s, 1.5s): camera behind card looking AWAY (+Z -> +2Z) so card is behind near plane!
                      {
                        id: "shot-behind",
                        kind: "camera",
                        start: sec(1),
                        duration: sec(1, 2),
                        enabled: true,
                        camera: { x: 160, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 2400 },
                      },
                    ],
                  },
                  tracks: [{
                    id: "v-card-3d",
                    kind: "picture",
                    enabled: true,
                    items: [
                      // Blue 100x80 card centered at (160, 90, 0), rotating Y: 0 -> 60 deg over [0, 0.5s), then held at 0 deg
                      shapeRect51("card-3d", "#2244ff", { x: 110, y: 50, width: 100, height: 80, z: 0 }, {
                        duration: sec(3, 2),
                        durNum: 3,
                        durDen: 2,
                        animations: {
                          rotationY: {
                            keyframes: [
                              { at: sec(0), value: 0 },
                              { at: sec(12, 30), value: 60 },
                              { at: sec(1, 2), value: 0, easing: "hold" },
                            ],
                          },
                        },
                      }),
                    ],
                  }],
                },
                {
                  id: "v-callout-2d",
                  kind: "picture",
                  enabled: true,
                  items: [
                    // Crisp 2D 20x20 yellow badge pinned to card's right edge midpoint (100, 40, 0), offset by (-10, -10) to center badge on point!
                    shapeRect51("badge-2d", "#ffee00", { x: 0, y: 0, width: 20, height: 20 }, {
                      duration: sec(3, 2),
                      durNum: 3,
                      durDen: 2,
                      animations: {
                        position: {
                          projectSpace: "stage-s4",
                          projectTarget: "card-3d",
                          projectPoint: [100, 40, 0],
                          offset: [-10, -10],
                        },
                      },
                    }),
                  ],
                },
              ],
            },
          }],
        };

        const svml51c = serializeNleProject(proj51c);
        assert(svml51c.includes('project-space="stage-s4"') && svml51c.includes('project-target="card-3d"') && svml51c.includes('project-point="100,40,0"'),
          "51.1c: SVML missing project-space/target/point attributes");
        readNleProject(svml51c);

        // Verify static validation rejects self-projection cycle (item inside stage-s4 projecting onto stage-s4)
        let cycleRejected = false;
        try {
          const cyclic = structuredClone(proj51c);
          cyclic.compositions[0].picture.tracks[0].tracks[0].items[0].picture.animations.x = {
            projectSpace: "stage-s4",
            projectTarget: "card-3d",
            component: "x",
          };
          serializeNleProject(cyclic);
        } catch (err) {
          cycleRejected = String(err?.message ?? err).includes("cycle");
        }
        assert(cycleRejected, "51.1c: expected self-projection cycle inside <space> to be statically rejected");

        await writeFile(join(projRoot, doc51c), svml51c, "utf8");
        const res51c = await awaitDelivery(await delivery.start({
          document: doc51c,
          destination: "exports/51c-proj3d.mp4",
          profile: { picture: { width: w51c, height: h51c, frameRate: { numerator: fps51, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "51c-proj3d");
        const [rgb51cF0, rgb51cF12, rgb51cF18, rgb51cF36] = await Promise.all([
          extractFrameRgb24(res51c.resource.address, 0),
          extractFrameRgb24(res51c.resource.address, 12),
          extractFrameRgb24(res51c.resource.address, 18),
          extractFrameRgb24(res51c.resource.address, 36),
        ]);
        // F0 (rotY=0, front cam): right edge (100, 40, 0) projects to (210, 90)
        const pF0At210 = sampleRgb51(rgb51cF0, w51c, h51c, 210, 90);
        // F12 (rotY=60°, front cam): world point = (160 + 50*cos60, 90, -50*sin60) = (185, 90, -43.3) -> screen x = 160 + 25*(1200/1243.3) ≈ 184.1!
        const pF12At184 = sampleRgb51(rgb51cF12, w51c, h51c, 184, 90);
        const pF12At210 = sampleRgb51(rgb51cF12, w51c, h51c, 210, 90);
        // F18 (rotY=0, side cam at (0, 90, 1200) looking at (160, 90, 0)):
        //   forward = norm(160, 0, -1200), right = norm(1200, 0, 160), wp = (210, 90, 0) -> v = (210, 0, -1200)
        //   vx*right = 210*(1200/L) - 1200*(160/L) = 60000/L = 49.56!
        //   screenX = 160 + 1200 * (49.56 / 1217.24) = 208.9!
        const pF18At209 = sampleRgb51(rgb51cF18, w51c, h51c, 209, 90);
        // F36 (shot-behind: camera looks +Z away from card): badge must be hidden (black everywhere around center & 210)!
        const pF36At210 = sampleRgb51(rgb51cF36, w51c, h51c, 210, 90);
        const pF36At160 = sampleRgb51(rgb51cF36, w51c, h51c, 160, 90);
        assert(pF0At210[0] > 200 && pF0At210[1] > 200 && pF0At210[2] < 40,
          `51.1c: F0 expected yellow badge at (210,90), got ${JSON.stringify(pF0At210)}`);
        assert(pF12At184[0] > 200 && pF12At184[1] > 200 && pF12At184[2] < 40 && pF12At210[0] < 40,
          `51.1c: F12 expected foreshortened yellow badge at (184,90) not (210,90), got at184=${JSON.stringify(pF12At184)} at210=${JSON.stringify(pF12At210)}`);
        assert(pF18At209[0] > 200 && pF18At209[1] > 200 && pF18At209[2] < 40,
          `51.1c: F18 expected yellow badge at (209,90) under side camera, got ${JSON.stringify(pF18At209)}`);
        assert(pF36At210[0] < 20 && pF36At210[1] < 20 && pF36At160[0] < 20 && pF36At160[1] < 20,
          `51.1c: F36 expected badge hidden behind camera, got at210=${JSON.stringify(pF36At210)} at160=${JSON.stringify(pF36At160)}`);

        // --- 51.2 (S4b): Temporal Functor Closure (posterize, multi-frame video echo, frame-blend) ---
        await Promise.all([
          ffmpeg([
            "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=1",
            "-f", "lavfi", "-i", "color=c=0x00ff00:s=24x100:r=30:d=1",
            "-filter_complex", "[0][1]overlay=x='n*8':y=40:shortest=1",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "30",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            s4bMovingMp4,
          ]),
          ffmpeg([
            "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=15:d=0.4",
            "-vf", "drawbox=x=0:y=0:w=320:h=180:color=red@1:t=fill:enable='eq(mod(n,2),0)'",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "15",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            s4bAltMp4,
          ]),
        ]);
        const s4bMovingAsset = await adopt(s4bMovingMp4, "video/mp4");
        const s4bAltAsset = await adopt(s4bAltMp4, "video/mp4");

        // 51.2a: <source-time posterize="6/1"> on 30fps moving video + <control-time posterize="6/1"> on animated blur
        const base51d = createNleProject({ id: "case-51d-posterize", name: "51d-posterize", canvas: { width: 320, height: 180 } });
        const proj51d = {
          ...base51d,
          compositions: [{
            ...base51d.compositions[0],
            picture: {
              ...base51d.compositions[0].picture,
              tracks: [
                {
                  id: "v-posterize",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "vid-post",
                    kind: "present",
                    source: "media",
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    asset: { path: s4bMovingAsset },
                    sourceTime: {
                      posterize: { numerator: 6, denominator: 1 },
                      pieces: linearMap(1, 1, 0, 1, 1, 1).pieces,
                    },
                    picture: { frame: { width: 320, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "v-ctrl-post",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect51("ctrl-bar", "#ff0000", { x: 260, y: 20, width: 30, height: 30 })],
                },
                {
                  id: "v-ctrl-adj",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "adj-post-blur",
                    kind: "adjust",
                    start: sec(0),
                    duration: sec(1),
                    enabled: true,
                    processes: [{
                      id: "p-post-blur",
                      operator: { package: "@hypit/motion-fine", symbol: "blur" },
                      parameters: { radius: 0 },
                      enabled: true,
                      controlTime: {
                        posterize: { numerator: 6, denominator: 1 },
                        pieces: linearMap(1, 1, 0, 1, 1, 1).pieces,
                      },
                      animations: {
                        radius: {
                          type: "number",
                          keyframes: [
                            { at: sec(0), value: 0 },
                            { at: sec(1), value: 60 },
                          ],
                        },
                      },
                    }],
                  }],
                },
              ],
            },
          }],
        };
        const svml51d = serializeNleProject(proj51d);
        assert(svml51d.includes('posterize="6/1"'), "51.2a: SVML missing posterize attribute");
        const reparsed51d = readNleProject(svml51d);
        assert(reparsed51d.compositions[0].picture.tracks[0].items[0].sourceTime.posterize?.numerator === 6,
          "51.2a: SVML round-trip lost source-time posterize");
        assert(reparsed51d.compositions[0].picture.tracks[2].items[0].processes[0].controlTime?.posterize?.numerator === 6,
          "51.2a: SVML round-trip lost control-time posterize");
        await writeFile(join(projRoot, doc51d), svml51d, "utf8");
        const res51d = await awaitDelivery(await delivery.start({
          document: doc51d,
          destination: "exports/51d-posterize.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "51d-posterize");
        const [p51dF0, p51dF4, p51dF5, p51dF9] = await Promise.all([
          extractFrameRgb24(res51d.resource.address, 0),
          extractFrameRgb24(res51d.resource.address, 4),
          extractFrameRgb24(res51d.resource.address, 5),
          extractFrameRgb24(res51d.resource.address, 9),
        ]);
        // At 6 Hz posterize on 30fps: F0..F4 hold source t=0 (green bar at x=0..24), F5..F9 jump to source t=5/30 (bar at x=40..64)
        const postBarF0 = sampleRgb51(p51dF0, 320, 180, 12, 90);
        const postBarF4 = sampleRgb51(p51dF4, 320, 180, 12, 90);
        const postBarF5Old = sampleRgb51(p51dF5, 320, 180, 12, 90);
        const postBarF5New = sampleRgb51(p51dF5, 320, 180, 52, 90);
        const postBarF9New = sampleRgb51(p51dF9, 320, 180, 52, 90);
        assert(postBarF0[1] > 200 && postBarF4[1] > 200,
          `51.2a: F0..F4 should hold green bar at x=12, got F0=${JSON.stringify(postBarF0)} F4=${JSON.stringify(postBarF4)}`);
        assert(postBarF5Old[1] < 25 && postBarF5New[1] > 200 && postBarF9New[1] > 200,
          `51.2a: F5..F9 should jump green bar to x=52, got F5old=${JSON.stringify(postBarF5Old)} F5new=${JSON.stringify(postBarF5New)} F9new=${JSON.stringify(postBarF9New)}`);
        // Control-time posterize on red box blur: halo at (256, 35) is 0 at F0 & F4 (held radius=0), jumps > 15 at F5 & F9 (radius=10)!
        const postCtrlF0 = sampleRgb51(p51dF0, 320, 180, 256, 35);
        const postCtrlF4 = sampleRgb51(p51dF4, 320, 180, 256, 35);
        const postCtrlF5 = sampleRgb51(p51dF5, 320, 180, 256, 35);
        const postCtrlF9 = sampleRgb51(p51dF9, 320, 180, 256, 35);
        assert(postCtrlF0[0] < 10 && postCtrlF4[0] < 10 && postCtrlF5[0] > 15 && Math.abs(postCtrlF5[0] - postCtrlF9[0]) < 8,
          `51.2a: control-time posterize blur halo mismatch F0=${postCtrlF0[0]} F4=${postCtrlF4[0]} F5=${postCtrlF5[0]} F9=${postCtrlF9[0]}`);

        // 51.2b: Multi-frame video echo (@hypit/motion-fine#echo over moving video, 0 decoder resets)
        const base51e = createNleProject({ id: "case-51e-echo", name: "51e-echo", canvas: { width: 320, height: 180 } });
        const proj51e = {
          ...base51e,
          compositions: [{
            ...base51e.compositions[0],
            picture: {
              ...base51e.compositions[0].picture,
              tracks: [{
                id: "v-echo",
                kind: "picture",
                enabled: true,
                items: [{
                  id: "vid-echo",
                  kind: "present",
                  source: "media",
                  start: sec(0),
                  duration: sec(1),
                  enabled: true,
                  asset: { path: s4bMovingAsset },
                  sourceTime: linearMap(1, 1, 0, 1, 1, 1),
                  picture: {
                    frame: { width: 320, height: 180, fit: "fill" },
                    processes: [{
                      id: "p-echo",
                      operator: { package: "@hypit/motion-fine", symbol: "echo" },
                      parameters: { samples: 5, spanFrames: 8, decay: 0.9, anchor: "trailing", mode: "max" },
                      enabled: true,
                    }],
                  },
                }],
              }],
            },
          }],
        };
        await writeFile(join(projRoot, doc51e), serializeNleProject(proj51e), "utf8");
        const res51e = await awaitDelivery(await delivery.start({
          document: doc51e,
          destination: "exports/51e-echo.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "51e-echo");
        const rgb51eF15 = await extractFrameRgb24(res51e.resource.address, 15);
        // At F15 with trailing echo (samples=5, span=8 -> frames 7,9,11,13,15):
        //   F7 bar is at x=56..80 (sample x=68), F15 bar is at x=120..144 (sample x=132), x=200 is black!
        const echoTrail = sampleRgb51(rgb51eF15, 320, 180, 68, 90);
        const echoHead = sampleRgb51(rgb51eF15, 320, 180, 132, 90);
        const echoAhead = sampleRgb51(rgb51eF15, 320, 180, 200, 90);
        const echoResets = res51e.execution.timings?.decoderResets ?? 0;
        assert(echoTrail[1] > 180 && echoHead[1] > 180 && echoAhead[1] < 20,
          `51.2b: multi-frame video echo trail missing trail=${JSON.stringify(echoTrail)} head=${JSON.stringify(echoHead)} ahead=${JSON.stringify(echoAhead)}`);
        assert(echoResets === 0, `51.2b: expected 0 decoder resets for video echo, got ${echoResets}`);

        // 51.2c: frame-blend vs nearest reconstruction on 0.5x slow-mo alternating RED/BLUE video
        const base51f = createNleProject({ id: "case-51f-frame-blend", name: "51f-frame-blend", canvas: { width: 320, height: 180 } });
        const proj51f = {
          ...base51f,
          compositions: [{
            ...base51f.compositions[0],
            picture: {
              ...base51f.compositions[0].picture,
              tracks: [
                {
                  id: "v-nearest",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "vid-nearest",
                    kind: "present",
                    source: "media",
                    start: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } },
                    duration: { ticks: "12", timeBase: { numerator: 1, denominator: 30 } },
                    enabled: true,
                    asset: { path: s4bAltAsset },
                    reconstruction: { using: { package: "@hypit/motion-fine", symbol: "nearest" }, parameters: {} },
                    sourceTime: {
                      pieces: [{
                        target: {
                          start: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } },
                          end: { ticks: "12", timeBase: { numerator: 1, denominator: 30 } },
                        },
                        sourceAtStart: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } },
                        rate: { numerator: 1, denominator: 2 },
                      }],
                    },
                    picture: { frame: { width: 160, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "v-blend",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "vid-blend",
                    kind: "present",
                    source: "media",
                    start: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } },
                    duration: { ticks: "12", timeBase: { numerator: 1, denominator: 30 } },
                    enabled: true,
                    asset: { path: s4bAltAsset },
                    reconstruction: { using: { package: "@hypit/motion-fine", symbol: "frame-blend" }, parameters: {} },
                    sourceTime: {
                      pieces: [{
                        target: {
                          start: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } },
                          end: { ticks: "12", timeBase: { numerator: 1, denominator: 30 } },
                        },
                        sourceAtStart: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } },
                        rate: { numerator: 1, denominator: 2 },
                      }],
                    },
                    picture: { frame: { width: 160, height: 180, fit: "fill" }, transform: { x: 160 } },
                  }],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc51f), serializeNleProject(proj51f), "utf8");
        const res51f = await awaitDelivery(await delivery.start({
          document: doc51f,
          destination: "exports/51f-frame-blend.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "51f-frame-blend");
        const [fbF0, fbF2, fbF4] = await Promise.all([
          extractFrameRgb24(res51f.resource.address, 0),
          extractFrameRgb24(res51f.resource.address, 2),
          extractFrameRgb24(res51f.resource.address, 4),
        ]);
        const fbF0Right = sampleRgb51(fbF0, 320, 180, 240, 90);
        const fbF2Left = sampleRgb51(fbF2, 320, 180, 80, 90);
        const fbF2Right = sampleRgb51(fbF2, 320, 180, 240, 90);
        const fbF4Right = sampleRgb51(fbF4, 320, 180, 240, 90);
        const fbResets = res51f.execution.timings?.decoderResets ?? 0;
        assert(fbF0Right[0] > 200 && fbF0Right[2] < 25, `51.2c: F0 expected RED, got ${JSON.stringify(fbF0Right)}`);
        assert(fbF4Right[2] > 200 && fbF4Right[0] < 25, `51.2c: F4 expected BLUE, got ${JSON.stringify(fbF4Right)}`);
        assert((fbF2Left[0] > 200 && fbF2Left[2] < 25) || (fbF2Left[2] > 200 && fbF2Left[0] < 25),
          `51.2c: F2 nearest side must stay unblended primary color, got ${JSON.stringify(fbF2Left)}`);
        assert(fbF2Right[0] >= 100 && fbF2Right[0] <= 155 && fbF2Right[2] >= 100 && fbF2Right[2] <= 155 && fbF2Right[1] < 25,
          `51.2c: F2 frame-blend side must blend 50/50 RED+BLUE, got ${JSON.stringify(fbF2Right)}`);
        assert(fbResets === 0, `51.2c: expected 0 decoder resets for frame-blend, got ${fbResets}`);

        // --- 51.3 (S4c): Explicit Linear-Light Working Space (color-space="linear-srgb" / float16) ---
        const dur51c = { ticks: "6", timeBase: { numerator: 1, denominator: 30 } };
        const makeSeamTracks = () => [
          {
            id: "v-seam-shapes",
            kind: "picture",
            enabled: true,
            items: [
              shapeRect51("seam-red", "#ff0000", { x: 0, y: 0, width: 160, height: 180 }, { duration: dur51c, durNum: 6, durDen: 30 }),
            ],
          },
          {
            id: "v-seam-green",
            kind: "picture",
            enabled: true,
            items: [
              shapeRect51("seam-green", "#00ff00", { x: 160, y: 0, width: 160, height: 180 }, { duration: dur51c, durNum: 6, durDen: 30 }),
            ],
          },
          {
            id: "v-seam-blur",
            kind: "picture",
            enabled: true,
            items: [{
              id: "adj-seam-blur",
              kind: "adjust",
              start: sec(0),
              duration: dur51c,
              enabled: true,
              processes: [{
                id: "p-seam-blur",
                operator: { package: "@hypit/motion-fine", symbol: "blur" },
                parameters: { radius: 24 },
                enabled: true,
              }],
            }],
          },
        ];

        // 51.3a: Red + Green blurred seam in default srgb vs linear-srgb
        const base51g = createNleProject({ id: "case-51g-srgb", name: "51g-srgb", canvas: { width: 320, height: 180 } });
        const proj51g = {
          ...base51g,
          compositions: [{
            ...base51g.compositions[0],
            picture: { ...base51g.compositions[0].picture, tracks: makeSeamTracks() },
          }],
        };
        const svml51g = serializeNleProject(proj51g);
        assert(!svml51g.includes('color-space='), "51.3a: default srgb should omit color-space attribute in SVML");
        await writeFile(join(projRoot, doc51g), svml51g, "utf8");

        const base51h = createNleProject({ id: "case-51h-linear", name: "51h-linear", canvas: { width: 320, height: 180 } });
        const proj51h = {
          ...base51h,
          compositions: [{
            ...base51h.compositions[0],
            picture: { ...base51h.compositions[0].picture, colorSpace: "linear-srgb", tracks: makeSeamTracks() },
          }],
        };
        const svml51h = serializeNleProject(proj51h);
        assert(svml51h.includes('color-space="linear-srgb"'), "51.3a: SVML missing color-space=\"linear-srgb\"");
        const reparsed51h = readNleProject(svml51h);
        assert(reparsed51h.compositions[0].picture.colorSpace === "linear-srgb", "51.3a: SVML round-trip lost color-space");
        await writeFile(join(projRoot, doc51h), svml51h, "utf8");

        const [res51g, res51h] = await Promise.all([
          awaitDelivery(await delivery.start({
            document: doc51g,
            destination: "exports/51g-srgb-seam.mp4",
            profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
          }), "51g-srgb-seam"),
          awaitDelivery(await delivery.start({
            document: doc51h,
            destination: "exports/51h-linear-seam.mp4",
            profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
          }), "51h-linear-seam"),
        ]);
        const [rgb51g, rgb51h] = await Promise.all([
          extractFrameRgb24(res51g.resource.address, 2),
          extractFrameRgb24(res51h.resource.address, 2),
        ]);
        const seamSrgb = sampleRgb51(rgb51g, 320, 180, 160, 90);
        const seamLin = sampleRgb51(rgb51h, 320, 180, 160, 90);
        assert(seamSrgb[0] >= 105 && seamSrgb[0] <= 145 && seamSrgb[1] >= 105 && seamSrgb[1] <= 145 && seamSrgb[2] < 20,
          `51.3a: srgb seam midpoint expected ~[128,128,0], got ${JSON.stringify(seamSrgb)}`);
        assert(seamLin[0] >= 172 && seamLin[1] >= 172 && seamLin[2] < 20 && seamLin[0] - seamSrgb[0] >= 40,
          `51.3a: linear-srgb seam midpoint expected bright yellow ~[188,188,0] (>> srgb ${JSON.stringify(seamSrgb)}), got ${JSON.stringify(seamLin)}`);

        // 51.3b: Unclamped > 1.0 float16 HDR preservation across +2 EV -> blur -> -2 EV
        const base51i = createNleProject({ id: "case-51i-hdr", name: "51i-hdr", canvas: { width: 320, height: 180 } });
        const proj51i = {
          ...base51i,
          compositions: [{
            ...base51i.compositions[0],
            picture: {
              ...base51i.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [
                {
                  id: "v-hdr-src",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect51("hdr-patch", "#d0d0d0", { x: 0, y: 0, width: 320, height: 180 }, { duration: dur51c, durNum: 6, durDen: 30 })],
                },
                {
                  id: "v-hdr-chain",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "adj-hdr-chain",
                    kind: "adjust",
                    start: sec(0),
                    duration: dur51c,
                    enabled: true,
                    processes: [
                      { id: "p-boost", operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: 2 }, enabled: true },
                      { id: "p-hdr-blur", operator: { package: "@hypit/motion-fine", symbol: "blur" }, parameters: { radius: 6 }, enabled: true },
                      { id: "p-recover", operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: -2 }, enabled: true },
                    ],
                  }],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc51i), serializeNleProject(proj51i), "utf8");
        const res51i = await awaitDelivery(await delivery.start({
          document: doc51i,
          destination: "exports/51i-linear-hdr.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "51i-linear-hdr");
        const rgb51i = await extractFrameRgb24(res51i.resource.address, 2);
        const hdrRecovered = sampleRgb51(rgb51i, 320, 180, 160, 90);
        // #d0d0d0 = 208; +2 EV = 2.524 linear (>1.0); blur; -2 EV -> must recover ~208 (not clipped to ~137)!
        assert(hdrRecovered[0] >= 194 && hdrRecovered[0] <= 220 && hdrRecovered[1] >= 194 && hdrRecovered[2] >= 194,
          `51.3b: unclamped HDR +2EV->blur->-2EV expected recovery ~[208,208,208], got ${JSON.stringify(hdrRecovered)}`);

        // 51.3c: Mixed nested compositions automatic boundary conversion (BOTH srgb-in-linear AND linear-in-srgb)
        const makeChildComp = (id, name, cs) => ({
          id,
          name,
          picture: {
            canvas: { width: 320, height: 180 },
            ...(cs === "linear-srgb" ? { colorSpace: "linear-srgb" } : {}),
            tracks: [
              {
                id: `${id}-t-left`,
                kind: "picture",
                enabled: true,
                items: [shapeRect51(`${id}-red`, "#ff0000", { x: 0, y: 0, width: 160, height: 180 }, { duration: dur51c, durNum: 6, durDen: 30 })],
              },
              {
                id: `${id}-t-right`,
                kind: "picture",
                enabled: true,
                items: [shapeRect51(`${id}-green`, "#00ff00", { x: 160, y: 0, width: 160, height: 180 }, { duration: dur51c, durNum: 6, durDen: 30 })],
              },
              {
                id: `${id}-t-blur`,
                kind: "picture",
                enabled: true,
                items: [{
                  id: `${id}-adj`,
                  kind: "adjust",
                  start: sec(0),
                  duration: dur51c,
                  enabled: true,
                  processes: [{ id: `${id}-p-blur`, operator: { package: "@hypit/motion-fine", symbol: "blur" }, parameters: { radius: 24 }, enabled: true }],
                }],
              },
              {
                id: `${id}-t-gray`,
                kind: "picture",
                enabled: true,
                items: [shapeRect51(`${id}-gray`, "#808080", { x: 10, y: 10, width: 50, height: 50 }, { duration: dur51c, durNum: 6, durDen: 30 })],
              },
            ],
            transitions: [],
          },
          audio: { tracks: [], buses: [{ id: "master", name: "Master", enabled: true, gain: 1, pan: 0, processes: [] }], crossfades: [] },
          groups: [],
        });

        // Direction 1: sRGB child inside linear-srgb parent
        const base51j = createNleProject({ id: "case-51j-mixed1", name: "51j-mixed1", canvas: { width: 320, height: 180 } });
        const proj51j = {
          ...base51j,
          compositions: [
            {
              ...base51j.compositions[0],
              picture: {
                ...base51j.compositions[0].picture,
                colorSpace: "linear-srgb",
                tracks: [{
                  id: "v-nest-srgb",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "nest-srgb",
                    kind: "present",
                    source: "composition",
                    composition: "child-srgb",
                    start: sec(0),
                    duration: dur51c,
                    enabled: true,
                    sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                    picture: { frame: { width: 320, height: 180, fit: "fill" } },
                  }],
                }],
              },
            },
            makeChildComp("child-srgb", "Child sRGB", "srgb"),
          ],
        };
        await writeFile(join(projRoot, doc51j), serializeNleProject(proj51j), "utf8");

        // Direction 2: linear-srgb child inside sRGB parent
        const base51k = createNleProject({ id: "case-51k-mixed2", name: "51k-mixed2", canvas: { width: 320, height: 180 } });
        const proj51k = {
          ...base51k,
          compositions: [
            {
              ...base51k.compositions[0],
              picture: {
                ...base51k.compositions[0].picture,
                tracks: [{
                  id: "v-nest-lin",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "nest-lin",
                    kind: "present",
                    source: "composition",
                    composition: "child-linear",
                    start: sec(0),
                    duration: dur51c,
                    enabled: true,
                    sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                    picture: { frame: { width: 320, height: 180, fit: "fill" } },
                  }],
                }],
              },
            },
            makeChildComp("child-linear", "Child Linear", "linear-srgb"),
          ],
        };
        await writeFile(join(projRoot, doc51k), serializeNleProject(proj51k), "utf8");

        const [res51j, res51k] = await Promise.all([
          awaitDelivery(await delivery.start({
            document: doc51j,
            destination: "exports/51j-srgb-in-linear.mp4",
            profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
          }), "51j-srgb-in-linear"),
          awaitDelivery(await delivery.start({
            document: doc51k,
            destination: "exports/51k-linear-in-srgb.mp4",
            profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
          }), "51k-linear-in-srgb"),
        ]);
        const [rgb51j, rgb51k] = await Promise.all([
          extractFrameRgb24(res51j.resource.address, 2),
          extractFrameRgb24(res51k.resource.address, 2),
        ]);
        const mix1Gray = sampleRgb51(rgb51j, 320, 180, 35, 35);
        const mix1Seam = sampleRgb51(rgb51j, 320, 180, 160, 90);
        const mix2Gray = sampleRgb51(rgb51k, 320, 180, 35, 35);
        const mix2Seam = sampleRgb51(rgb51k, 320, 180, 160, 90);
        assert(mix1Gray[0] >= 116 && mix1Gray[0] <= 140 && mix1Seam[0] >= 105 && mix1Seam[0] <= 145,
          `51.3c (srgb-in-linear): expected gray ~128 & srgb child seam ~128 (zero double-gamma), got gray=${JSON.stringify(mix1Gray)} seam=${JSON.stringify(mix1Seam)}`);
        assert(mix2Gray[0] >= 116 && mix2Gray[0] <= 140 && mix2Seam[0] >= 172 && mix2Seam[1] >= 172,
          `51.3c (linear-in-srgb): expected gray ~128 & linear child seam ~188 (zero double-gamma), got gray=${JSON.stringify(mix2Gray)} seam=${JSON.stringify(mix2Seam)}`);

        const c51WallMs = Math.round(performance.now() - c51T0);
        console.log(`  PASS 51-s4-val-framing-time-linear | s4a(valHalo=${valF15Halo[0]},audDuck=${aud51Start.rms.toFixed(2)}->${aud51Mid.rms.toFixed(2)},frame25_75=${JSON.stringify(f29Upper)}/${JSON.stringify(f29Lower)},border=${f29Border[0]},proj3dF12=${JSON.stringify(pF12At184)},behind=${pF36At210[0]}) s4b(postJump=${postBarF4[1]}->${postBarF5Old[1]}/${postBarF5New[1]},ctrlPost=${postCtrlF4[0]}->${postCtrlF5[0]},echoTrail=${echoTrail[1]},fbMid=${JSON.stringify(fbF2Right)},resets=${echoResets}/${fbResets}) s4c(seam=${seamSrgb[0]}->${seamLin[0]},hdr=${hdrRecovered[0]},mix1=${mix1Gray[0]}/${mix1Seam[0]},mix2=${mix2Gray[0]}/${mix2Seam[0]}) | ${(c51WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "51-s4-val-framing-time-linear",
          frames: 207, wallMs: c51WallMs, fps: res51b.execution.throughputFps ?? 0,
          capture: res51b.execution.capture, encoder: "s4a+s4b+s4c",
          decMode: res51e.execution.timings?.decoderMode ?? "-", decodeMs: res51e.execution.timings?.decodeMs ?? 0,
          renderMs: res51e.execution.timings?.renderMs ?? 0,
          encodeMs: res51e.execution.timings?.encodeMs ?? 0,
          resets: echoResets + fbResets, surf: res51e.execution.timings?.peakSurfaces ?? 0,
          leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await rm(join(projRoot, doc51a), { force: true });
        await rm(join(projRoot, doc51b), { force: true });
        await rm(join(projRoot, doc51c), { force: true });
        await rm(join(projRoot, doc51d), { force: true });
        await rm(join(projRoot, doc51e), { force: true });
        await rm(join(projRoot, doc51f), { force: true });
        await rm(join(projRoot, doc51g), { force: true });
        await rm(join(projRoot, doc51h), { force: true });
        await rm(join(projRoot, doc51i), { force: true });
        await rm(join(projRoot, doc51j), { force: true });
        await rm(join(projRoot, doc51k), { force: true });
      }
    }

    // Case 52: C2 Stage 2 DAG CSE, Bidirectional DOD/ROI Culling & Expansion, and Precomputed Precision/ColorSpace
    //          End-to-end verification through real NLE compilation & delivery paths:
    //          - 52a: Off-screen shadow caster & blur source bleed accurately into visible viewport while
    //                 far-off-screen static Canvas leaf is statically ROI-culled in Stage 2 (0 rasterizations)
    //          - 52b: Two identical pure Canvas leaves placed at distinct canvas positions deduplicate via Stage 2 DAG CSE
    //                 into 1 canonical shared node (`sharedNodes` non-empty, 1 pictureLeafRasterization, 100% pixel parity)
    //                 with Stage 2 precomputed `nodeColorSpaces` / `nodeSurfaceFormats` (`rgba16f` in `linear-srgb`)
    if (shouldRun("52-c2-dag-cse-dod-roi-and-precision")) {
      const c52T0 = performance.now();
      const doc52a = "case-52a-dod-roi.svml";
      const doc52b = "case-52b-cse-precision.svml";
      const dur52 = sec(6, 30);
      const sampleRgb52 = (buf, w, h, x, y) => {
        const px = Math.max(0, Math.min(w - 1, Math.round(x)));
        const py = Math.max(0, Math.min(h - 1, Math.round(y)));
        const off = (py * w + px) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const shapeRect52 = (id, color, rect, processes) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start: sec(0),
        duration: dur52,
        enabled: true,
        sourceTime: linearMap(6, 30, 0, 1, 1, 1),
        parameters: { kind: "rectangle", fill: { color, opacity: 1 }, stroke: { color: "#000000", width: 0 } },
        picture: {
          frame: { width: rect.width, height: rect.height, fit: "fill" },
          transform: { x: rect.x, y: rect.y },
          ...(processes === undefined ? {} : { processes }),
        },
      });
      try {
        // --- 52a: Bidirectional DOD / ROI expansion (off-screen shadow & blur bleed) + static ROI culling ---
        const base52a = createNleProject({ id: "case-52a-dod-roi", name: "52a-dod-roi", canvas: { width: 320, height: 180 } });
        const proj52a = {
          ...base52a,
          compositions: [{
            ...base52a.compositions[0],
            picture: {
              ...base52a.compositions[0].picture,
              tracks: [
                {
                  id: "v-offscreen-shadow",
                  kind: "picture",
                  enabled: true,
                  items: [
                    shapeRect52(
                      "left-caster",
                      "#ff0000",
                      { x: -120, y: 40, width: 120, height: 100 },
                      [{
                        id: "p-shadow-52a",
                        operator: { package: "@hypit/motion-fine", symbol: "shadow" },
                        enabled: true,
                        parameters: { color: "#00ff44", opacity: 100, offset: [48, 0], blur: 10 },
                      }],
                    ),
                  ],
                },
                {
                  id: "s-offscreen-blur",
                  kind: "stack",
                  enabled: true,
                  isolate: true,
                  processes: [{
                    id: "p-blur-52a",
                    operator: { package: "@hypit/motion-fine", symbol: "blur" },
                    enabled: true,
                    parameters: { radius: 28 },
                  }],
                  tracks: [{
                    id: "v-offscreen-blur",
                    kind: "picture",
                    enabled: true,
                    items: [
                      shapeRect52(
                        "right-blur",
                        "#0044ff",
                        { x: 320, y: 40, width: 120, height: 100 },
                      ),
                    ],
                  }],
                },
                {
                  id: "v-far-offscreen-leaf",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "far-offscreen-slide",
                    kind: "present",
                    source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(0),
                    duration: dur52,
                    enabled: true,
                    sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                    parameters: {},
                    picture: {
                      frame: { width: 200, height: 100, fit: "fill" },
                      transform: { x: 1200, y: 40 },
                    },
                  }],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc52a), serializeNleProject(proj52a), "utf8");
        const prep52a = await prepareNleCompilation({ host, document: doc52a, snapshot: proj52a, pictureOnly: true });
        const prog52a = prep52a.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: "#000000" },
        });
        assert(prog52a.document.entries.length === 2
          && !prog52a.document.entries.some(e => e.data?.label === "WORK-STEALING TAIL SLIDE"),
          `52a: expected far-off-screen static canvas slide to be statically ROI-culled in Stage 2 (leaving only 2 shape leaves), got ${prog52a.document.entries.length} leaf node(s)`);
        const res52a = await awaitDelivery(await delivery.start({
          document: doc52a,
          destination: "exports/52a-dod-roi.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "52a-dod-roi");
        const rgb52a = await extractFrameRgb24(res52a.resource.address, 2);
        const shadowBleed = sampleRgb52(rgb52a, 320, 180, 20, 90);
        const blurBleed = sampleRgb52(rgb52a, 320, 180, 315, 90);
        const centerDark = sampleRgb52(rgb52a, 320, 180, 160, 90);
        assert(shadowBleed[1] >= 120 && shadowBleed[0] < 40,
          `52a: off-screen left shadow caster did not bleed green shadow into x=20 (${JSON.stringify(shadowBleed)})`);
        assert(blurBleed[2] >= 35 && blurBleed[0] < 35,
          `52a: off-screen right blur source did not bleed blue halo into x=315 (${JSON.stringify(blurBleed)})`);
        assert(centerDark[0] < 12 && centerDark[1] < 12 && centerDark[2] < 12,
          `52a: expected black center at x=160, got ${JSON.stringify(centerDark)}`);
        assert((res52a.execution.timings?.leafRasterizations ?? 0) === 2,
          `52a: expected exactly 2 Canvas leaf rasterizations (off-screen slide culled, 2 shape casters kept), got ${res52a.execution.timings?.leafRasterizations}`);

        // --- 52b: Stage 2 DAG CSE deduplication + sharedNodes + precomputed linear-srgb / rgba16f metadata ---
        const base52b = createNleProject({ id: "case-52b-cse-precision", name: "52b-cse-precision", canvas: { width: 320, height: 180 } });
        const proj52b = {
          ...base52b,
          compositions: [{
            ...base52b.compositions[0],
            picture: {
              ...base52b.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [
                {
                  id: "v-cse-left",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "slide-left",
                    kind: "present",
                    source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(0),
                    duration: dur52,
                    enabled: true,
                    sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                    parameters: {},
                    picture: {
                      frame: { width: 160, height: 180, fit: "fill" },
                      transform: { x: 0, y: 0 },
                    },
                  }],
                },
                {
                  id: "v-cse-right",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "slide-right",
                    kind: "present",
                    source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(0),
                    duration: dur52,
                    enabled: true,
                    sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                    parameters: {},
                    picture: {
                      frame: { width: 160, height: 180, fit: "fill" },
                      transform: { x: 160, y: 0 },
                    },
                  }],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc52b), serializeNleProject(proj52b), "utf8");
        const prep52b = await prepareNleCompilation({ host, document: doc52b, snapshot: proj52b, pictureOnly: true });
        const prog52b = prep52b.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: "#000000" },
        });
        const comp52b = prog52b.document.compositor;
        assert(prog52b.document.entries.length === 1,
          `52b: expected Stage 2 DAG CSE to merge two identical static canvas slides into 1 leaf, got ${prog52b.document.entries.length}`);
        assert((comp52b.sharedNodes?.length ?? 0) >= 1,
          `52b: expected Stage 2 sharedNodes to report CSE-merged shared subgraph, got ${JSON.stringify(comp52b.sharedNodes)}`);
        assert(comp52b.nodeColorSpaces?.[comp52b.root] === "linear-srgb" && comp52b.nodeSurfaceFormats?.[comp52b.root] === "rgba16f",
          `52b: expected Stage 2 precomputed linear-srgb / rgba16f metadata at root, got space=${comp52b.nodeColorSpaces?.[comp52b.root]} fmt=${comp52b.nodeSurfaceFormats?.[comp52b.root]}`);

        const res52b = await awaitDelivery(await delivery.start({
          document: doc52b,
          destination: "exports/52b-cse-precision.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "52b-cse-precision");
        const rgb52b = await extractFrameRgb24(res52b.resource.address, 2);
        const leftPx = sampleRgb52(rgb52b, 320, 180, 80, 90);
        const rightPx = sampleRgb52(rgb52b, 320, 180, 240, 90);
        assert((leftPx[0] + leftPx[1] + leftPx[2]) > 60,
          `52b: expected visible CSE slide on left half, got ${JSON.stringify(leftPx)}`);
        assert(Math.abs(leftPx[0] - rightPx[0]) <= 8 && Math.abs(leftPx[1] - rightPx[1]) <= 8 && Math.abs(leftPx[2] - rightPx[2]) <= 8,
          `52b: expected symmetric CSE shared slide parity left=${JSON.stringify(leftPx)} vs right=${JSON.stringify(rightPx)}`);
        assert((res52b.execution.timings?.leafRasterizations ?? 0) === 1,
          `52b: expected 1 shared Canvas leaf rasterization across both placements, got ${res52b.execution.timings?.leafRasterizations}`);

        const c52WallMs = Math.round(performance.now() - c52T0);
        console.log(`  PASS 52-c2-dag-cse-dod-roi-and-precision | 52a(shadowG=${shadowBleed[1]},blurB=${blurBleed[2]},culledLeafRast=0) 52b(cseLeaves=1,shared=${comp52b.sharedNodes.length},leafRast=1,parity=${JSON.stringify(leftPx)}/${JSON.stringify(rightPx)}) | ${(c52WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "52-c2-dag-cse-dod-roi-and-precision",
          frames: 12, wallMs: c52WallMs, fps: res52b.execution.throughputFps ?? 0,
          capture: res52b.execution.capture, encoder: "c2-cse+dod-roi",
          decMode: "-", decodeMs: 0,
          renderMs: res52b.execution.timings?.renderMs ?? 0,
          encodeMs: res52b.execution.timings?.encodeMs ?? 0,
          resets: 0, surf: res52b.execution.timings?.peakSurfaces ?? 0,
          leafRast: res52b.execution.timings?.leafRasterizations ?? 0,
          staticReuse: res52b.execution.timings?.staticReuseFrames ?? 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await rm(join(projRoot, doc52a), { force: true });
        await rm(join(projRoot, doc52b), { force: true });
      }
    }

    // Case 53: C3 (DOD/linear-aware Stage 3 Subtree Cache + Stage 2 Temporal Ring Budget + Smart Render S3 stack)
    //          & C4 (Stage 4 3D <space> Non-Intersecting Fast Path + color-space-convert <-> rgb-transfer Fusion)
    if (shouldRun("53-c3-c4-subtree-ring-smart-render-and-3d-fusion")) {
      const c53T0 = performance.now();
      const cacheScope53 = projectRenderCacheScope(host);
      const doc53a = "case-53a-subtree-dod-linear.svml";
      const doc53b1 = "case-53b1-temporal-ring.svml";
      const doc53b2 = "case-53b2-smart-stack.svml";
      const doc53c1 = "case-53c1-space3d-fast.svml";
      const doc53c2 = "case-53c2-csc-rgb-fusion.svml";
      const dur53 = sec(6, 30);
      const sampleRgb53 = (buf, w, h, x, y) => {
        const px = Math.max(0, Math.min(w - 1, Math.round(x)));
        const py = Math.max(0, Math.min(h - 1, Math.round(y)));
        const off = (py * w + px) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const shapeRect53 = (id, color, rect, processes, extras = {}) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start: sec(0),
        duration: dur53,
        enabled: true,
        sourceTime: linearMap(6, 30, 0, 1, 1, 1),
        parameters: { kind: "rectangle", fill: { color, opacity: 1 }, stroke: { color: "#000000", width: 0 } },
        picture: {
          frame: { width: rect.width, height: rect.height, fit: "fill" },
          transform: {
            x: rect.x,
            y: rect.y,
            ...(rect.z === undefined ? {} : { z: rect.z }),
          },
          ...(processes === undefined ? {} : { processes }),
          ...extras,
        },
      });
      try {
        // --- 53a (C3-A): DOD-aware & linear-srgb-aware Stage 3 Subtree Cache (vertical-stack H.264 MP4) ---
        const base53a = createNleProject({ id: "case-53a-subtree-dod", name: "53a-subtree-dod", canvas: { width: 320, height: 180 } });
        const proj53a = {
          ...base53a,
          compositions: [{
            ...base53a.compositions[0],
            picture: {
              ...base53a.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [
                {
                  id: "stk-53a",
                  kind: "stack",
                  enabled: true,
                  isolate: true,
                  tracks: [
                    {
                      id: "v-53a-card",
                      kind: "picture",
                      enabled: true,
                      items: [
                        shapeRect53(
                          "card-53a",
                          "#ff0000",
                          { x: 80, y: 40, width: 100, height: 100 },
                          [{
                            id: "p-shadow-53a",
                            operator: { package: "@hypit/motion-fine", symbol: "shadow" },
                            enabled: true,
                            parameters: { color: "#00ff44", opacity: 100, offset: [48, 0], blur: 10 },
                          }],
                        ),
                      ],
                    },
                    {
                      id: "v-53a-badge",
                      kind: "picture",
                      enabled: true,
                      items: [shapeRect53("badge-53a", "#ffff00", { x: 88, y: 48, width: 16, height: 16 }, undefined, { blendMode: "screen" })],
                    },
                  ],
                },
                {
                  id: "v-53a-corner",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect53("corner-53a", "#0044ff", { x: 8, y: 8, width: 20, height: 20 })],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc53a), serializeNleProject(proj53a), "utf8");
        const prep53a = await prepareNleCompilation({ host, document: doc53a, snapshot: proj53a, pictureOnly: true });
        const prog53a = prep53a.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: "#000000" },
        });
        const candidates53a = selectCacheableSubtreeCandidates(prog53a);
        assert(candidates53a.some(c => c.reason === "heavy-stack"),
          `53a: expected selectCacheableSubtreeCandidates to identify isolated heavy stack, got ${JSON.stringify(candidates53a)}`);
        const shadowEntry53a = Object.entries(prog53a.document.compositor.nodes).find(([, n]) => n.kind === "shadow");
        assert(shadowEntry53a !== undefined, "53a: missing shadow node in compiled compositor graph");
        const [shadowNodeId53a, shadowNode53a] = shadowEntry53a;

        const res53aUncached = await awaitDelivery(await delivery.start({
          document: doc53a,
          destination: "exports/53a-uncached.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "53a-uncached");
        const rgb53aUncached = await extractFrameRgb24(res53aUncached.resource.address, 2);
        const refCard53a = sampleRgb53(rgb53aUncached, 320, 180, 130, 90);
        const refShadow53a = sampleRgb53(rgb53aUncached, 320, 180, 200, 90);
        assert(refCard53a[0] >= 200 && refCard53a[1] < 40 && refShadow53a[1] >= 180 && refShadow53a[0] < 40,
          `53a: unexpected baseline pixels card=${JSON.stringify(refCard53a)} shadow=${JSON.stringify(refShadow53a)}`);

        const hit53a = await renderRuntime.segmentStore.cacheSubtree(cacheScope53, prog53a, shadowNodeId53a);
        assert(hit53a.interpretation.picture.bitDepth === 8
          && hit53a.interpretation.picture.alphaMode === "straight"
          && hit53a.packedAlpha === "vertical-stack"
          && hit53a.resource.mediaType === "video/mp4",
          `53a: expected 8-bit vertical-stack H.264 MP4 straight-alpha subtree cache, got ${JSON.stringify(hit53a)}`);
        assert(hit53a.reference !== undefined && hit53a.reference.width > shadowNode53a.reference.width + 50,
          `53a: expected DOD-expanded subtree reference (> ${shadowNode53a.reference.width + 50}px), got ${JSON.stringify(hit53a.reference)} vs node.reference ${JSON.stringify(shadowNode53a.reference)}`);

        const res53aCached = await awaitDelivery(await delivery.start({
          document: doc53a,
          destination: "exports/53a-cached.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "53a-cached");
        assert((res53aCached.execution.timings?.subtreeCacheHits ?? 0) >= 1,
          `53a: expected subtreeCacheHits >= 1, got ${res53aCached.execution.timings?.subtreeCacheHits}`);
        const rgb53aCached = await extractFrameRgb24(res53aCached.resource.address, 2);
        const cachedCard53a = sampleRgb53(rgb53aCached, 320, 180, 130, 90);
        const cachedShadow53a = sampleRgb53(rgb53aCached, 320, 180, 200, 90);
        assert(
          Math.abs(cachedCard53a[0] - refCard53a[0]) <= 14
          && Math.abs(cachedShadow53a[1] - refShadow53a[1]) <= 14
          && cachedShadow53a[1] >= 180,
          `53a: DOD/linear subtree cache parity mismatch ref(card=${JSON.stringify(refCard53a)},shadow=${JSON.stringify(refShadow53a)}) vs cached(card=${JSON.stringify(cachedCard53a)},shadow=${JSON.stringify(cachedShadow53a)})`,
        );

        // --- 53b1 (C3-B): Stage 2 videoTemporalBudgets + dynamic WebCodecs ring sizing (24f echo, 0 resets) ---
        const base53b1 = createNleProject({ id: "case-53b1-ring", name: "53b1-ring", canvas: { width: 320, height: 180 } });
        const proj53b1 = {
          ...base53b1,
          compositions: [{
            ...base53b1.compositions[0],
            picture: {
              ...base53b1.compositions[0].picture,
              tracks: [{
                id: "v-53b1-echo",
                kind: "picture",
                enabled: true,
                items: [{
                  id: "vid-53b1-echo",
                  kind: "present",
                  source: "media",
                  start: sec(0),
                  duration: sec(2),
                  enabled: true,
                  asset: { path: assets.classicAv },
                  sourceTime: linearMap(2, 1, 0, 1, 1, 1),
                  picture: {
                    frame: { width: 320, height: 180, fit: "fill" },
                    processes: [{
                      id: "p-echo-53b1",
                      operator: { package: "@hypit/motion-fine", symbol: "echo" },
                      parameters: { samples: 10, spanFrames: 24, decay: 0.85, anchor: "trailing", mode: "max" },
                      enabled: true,
                    }],
                  },
                }],
              }],
            },
          }],
        };
        await writeFile(join(projRoot, doc53b1), serializeNleProject(proj53b1), "utf8");
        const prep53b1 = await prepareNleCompilation({ host, document: doc53b1, snapshot: proj53b1, pictureOnly: true });
        const prog53b1 = prep53b1.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: "#000000" },
        });
        const budgets53b1 = Object.values(prog53b1.document.compositor.videoTemporalBudgets ?? {});
        assert(budgets53b1.length >= 1 && budgets53b1.some(b => b.maxSampleSpanFrames >= 24 && b.requiredRingFrames >= 36),
          `53b1: expected Stage 2 videoTemporalBudgets with span>=24 & ring>=36, got ${JSON.stringify(prog53b1.document.compositor.videoTemporalBudgets)}`);
        const res53b1 = await awaitDelivery(await delivery.start({
          document: doc53b1,
          destination: "exports/53b1-echo-ring.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "53b1-echo-ring");
        assert((res53b1.execution.timings?.decoderResets ?? 0) === 0,
          `53b1: expected 0 decoder resets across 24f video echo window, got ${res53b1.execution.timings?.decoderResets}`);

        // --- 53b2 (C3-B): Smart Render passthrough through S3 non-isolated <stack> wrapper ---
        const base53b2 = createNleProject({ id: "case-53b2-smart-stack", name: "53b2-smart-stack", canvas: { width: 1280, height: 720 } });
        const proj53b2 = {
          ...base53b2,
          compositions: [{
            ...base53b2.compositions[0],
            picture: {
              ...base53b2.compositions[0].picture,
              tracks: [{
                id: "stk-53b2-pass",
                kind: "stack",
                enabled: true,
                isolate: false,
                tracks: [{
                  id: "v-53b2-pass",
                  kind: "picture",
                  enabled: true,
                  items: [mediaItem("c53b2-clip", assets.classicAv, 0, 2, { sourceStart: 0 })],
                }],
              }],
            },
          }],
        };
        await writeFile(join(projRoot, doc53b2), serializeNleProject(proj53b2), "utf8");
        const res53b2 = await awaitDelivery(await delivery.start({
          document: doc53b2,
          destination: "exports/53b2-smart-stack.mp4",
          profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" } },
        }), "53b2-smart-stack");
        assert(res53b2.execution.capture === "stream-copy" && (res53b2.execution.timings?.passthroughFrames ?? 0) === 60,
          `53b2: expected stream-copy passthroughFrames=60 through S3 <stack>, got capture=${res53b2.execution.capture} passthrough=${res53b2.execution.timings?.passthroughFrames}`);

        // --- 53c1 (C4-A): Stage 4 3D <space> non-intersecting parallel fast path (0 BSP splits) ---
        const base53c1 = createNleProject({ id: "case-53c1-space3d-fast", name: "53c1-space3d-fast", canvas: { width: 320, height: 180 } });
        const proj53c1 = {
          ...base53c1,
          compositions: [{
            ...base53c1.compositions[0],
            picture: {
              ...base53c1.compositions[0].picture,
              tracks: [{
                id: "space-53c1",
                kind: "space",
                enabled: true,
                camera: {
                  id: "cam-53c1",
                  enabled: true,
                  items: [{
                    id: "shot-53c1",
                    kind: "camera",
                    name: "Front",
                    start: sec(0),
                    duration: dur53,
                    enabled: true,
                    camera: { x: 160, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 0 },
                  }],
                },
                tracks: [
                  // Bottom track is CLOSER (z=0) than top track (z=-150): 3D depth must put Red in front of Green!
                  { id: "v-53c1-red", kind: "picture", enabled: true, items: [shapeRect53("red-53c1", "#ff0000", { x: 80, y: 40, z: 0, width: 120, height: 100 })] },
                  { id: "v-53c1-green", kind: "picture", enabled: true, items: [shapeRect53("green-53c1", "#00ff00", { x: 130, y: 40, z: -150, width: 130, height: 100 })] },
                ],
              }],
            },
          }],
        };
        await writeFile(join(projRoot, doc53c1), serializeNleProject(proj53c1), "utf8");
        const res53c1 = await awaitDelivery(await delivery.start({
          document: doc53c1,
          destination: "exports/53c1-space3d-fast.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "53c1-space3d-fast");
        const fastDraws53c1 = res53c1.execution.timings?.space3dFastDraws ?? 0;
        const bspDraws53c1 = res53c1.execution.timings?.space3dBspDraws ?? 0;
        assert(fastDraws53c1 >= 6 && bspDraws53c1 === 0,
          `53c1: expected 3D parallel fast path (>=6 fastDraws, 0 bspDraws), got fast=${fastDraws53c1} bsp=${bspDraws53c1}`);
        const rgb53c1 = await extractFrameRgb24(res53c1.resource.address, 2);
        const overlap53c1 = sampleRgb53(rgb53c1, 320, 180, 165, 90);
        const backRight53c1 = sampleRgb53(rgb53c1, 320, 180, 225, 90);
        assert(overlap53c1[0] > 180 && overlap53c1[1] < 50 && backRight53c1[1] > 160 && backRight53c1[0] < 50,
          `53c1: 3D fast-path depth ordering mismatch overlap=${JSON.stringify(overlap53c1)} right=${JSON.stringify(backRight53c1)}`);

        // --- 53c2 (C4-B): Bidirectional color-space-convert <-> rgb-transfer point-pass fusion ---
        const make53Child = (id, x, withGrade) => ({
          id,
          name: id,
          picture: {
            canvas: { width: 320, height: 180 },
            tracks: [{
              id: `${id}-t`,
              kind: "picture",
              enabled: true,
              items: [shapeRect53(
                `${id}-gray`,
                "#808080",
                { x, y: 0, width: 160, height: 180 },
                withGrade ? [{ id: `${id}-p`, operator: { package: "@hypit/color-fine", symbol: "grade" }, enabled: true, parameters: { exposure: 0.5 } }] : undefined,
              )],
            }],
            transitions: [],
          },
          audio: { tracks: [], buses: [{ id: "master", name: "Master", enabled: true, gain: 1, pan: 0, processes: [] }], crossfades: [] },
          groups: [],
        });
        const base53c2 = createNleProject({ id: "case-53c2-fusion", name: "53c2-fusion", canvas: { width: 320, height: 180 } });
        const proj53c2 = {
          ...base53c2,
          compositions: [
            {
              ...base53c2.compositions[0],
              picture: {
                ...base53c2.compositions[0].picture,
                colorSpace: "linear-srgb",
                tracks: [
                  // Left: color-space-convert(rgb-transfer(x)) fusion (grade inside sRGB child -> convert to linear parent)
                  {
                    id: "v-53c2-left",
                    kind: "picture",
                    enabled: true,
                    items: [{
                      id: "nest-53c2-left",
                      kind: "present",
                      source: "composition",
                      composition: "child-53c2-graded",
                      start: sec(0),
                      duration: dur53,
                      enabled: true,
                      sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                      picture: { frame: { width: 320, height: 180, fit: "fill" } },
                    }],
                  },
                  // Right: rgb-transfer(color-space-convert(x)) fusion (plain sRGB child -> convert -> grade in linear parent)
                  {
                    id: "v-53c2-right",
                    kind: "picture",
                    enabled: true,
                    items: [{
                      id: "nest-53c2-right",
                      kind: "present",
                      source: "composition",
                      composition: "child-53c2-plain",
                      start: sec(0),
                      duration: dur53,
                      enabled: true,
                      sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                      picture: {
                        frame: { width: 320, height: 180, fit: "fill" },
                        processes: [{ id: "p-53c2-right", operator: { package: "@hypit/color-fine", symbol: "grade" }, enabled: true, parameters: { exposure: 0.5 } }],
                      },
                    }],
                  },
                ],
              },
            },
            make53Child("child-53c2-graded", 0, true),
            make53Child("child-53c2-plain", 160, false),
          ],
        };
        await writeFile(join(projRoot, doc53c2), serializeNleProject(proj53c2), "utf8");
        const res53c2 = await awaitDelivery(await delivery.start({
          document: doc53c2,
          destination: "exports/53c2-fusion.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "53c2-fusion");
        const fused53c2 = res53c2.execution.timings?.fusedColorTransferPasses ?? 0;
        assert(fused53c2 >= 2,
          `53c2: expected both color-space-convert<->rgb-transfer fusion passes to fire (>=2), got ${fused53c2}`);
        const rgb53c2 = await extractFrameRgb24(res53c2.resource.address, 2);
        const fuseLeft53 = sampleRgb53(rgb53c2, 320, 180, 80, 90);
        const fuseRight53 = sampleRgb53(rgb53c2, 320, 180, 240, 90);
        // #808080 (linear 0.2159) * 2^0.5 = 0.3053 linear -> sRGB ~150 on BOTH sides!
        assert(
          fuseLeft53[0] >= 140 && fuseLeft53[0] <= 162
          && fuseRight53[0] >= 140 && fuseRight53[0] <= 162
          && Math.abs(fuseLeft53[0] - fuseRight53[0]) <= 6,
          `53c2: fused color-space-convert/rgb-transfer mismatch expected ~150 both sides, got L=${JSON.stringify(fuseLeft53)} R=${JSON.stringify(fuseRight53)}`,
        );

        const c53WallMs = Math.round(performance.now() - c53T0);
        console.log(`  PASS 53-c3-c4-subtree-ring-smart-render-and-3d-fusion | 53a(dodW=${hit53a.reference.width},vstack-h264,hits=${res53aCached.execution.timings?.subtreeCacheHits},shadowG=${cachedShadow53a[1]}) 53b(ring=${budgets53b1[0].requiredRingFrames},resets=0,smartStack=60f) 53c(fast3d=${fastDraws53c1}/bsp=0,fusedCsc=${fused53c2},L=${fuseLeft53[0]}/R=${fuseRight53[0]}) | ${(c53WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "53-c3-c4-subtree-ring-smart-render-and-3d-fusion",
          frames: 144, wallMs: c53WallMs, fps: res53b1.execution.throughputFps ?? 0,
          capture: res53b1.execution.capture, encoder: "c3+c4",
          decMode: res53b1.execution.timings?.decoderMode ?? "-",
          decodeMs: res53b1.execution.timings?.decodeMs ?? 0,
          renderMs: res53b1.execution.timings?.renderMs ?? 0,
          encodeMs: res53b1.execution.timings?.encodeMs ?? 0,
          resets: res53b1.execution.timings?.decoderResets ?? 0,
          surf: res53b1.execution.timings?.peakSurfaces ?? 0,
          leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await rm(join(projRoot, doc53a), { force: true });
        await rm(join(projRoot, doc53b1), { force: true });
        await rm(join(projRoot, doc53b2), { force: true });
        await rm(join(projRoot, doc53c1), { force: true });
        await rm(join(projRoot, doc53c2), { force: true });
      }
    }

    // Case 54: C5 (Idle Subtree Pre-rendering + Preview Subtree Reuse, Native Typed Built-in Evaluators with
    //          Zero JS eval & nle-opacity Static DOD Culling, Stage 4 Deferred clearTarget Fusion & Direct rgb-transfer Handoff)
    if (shouldRun("54-c5-idle-subtree-declarative-eval-and-batch-pass")) {
      const c54T0 = performance.now();
      const cacheScope54 = projectRenderCacheScope(host);
      const doc54a = "case-54a-idle-subtree.svml";
      const doc54b = "case-54b-builtin-eval.svml";
      const doc54c = "case-54c-clear-direct-handoff.svml";
      const dur54 = sec(6, 30);
      const sampleRgb54 = (buf, w, h, x, y) => {
        const px = Math.max(0, Math.min(w - 1, Math.round(x)));
        const py = Math.max(0, Math.min(h - 1, Math.round(y)));
        const off = (py * w + px) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const shapeRect54 = (id, color, rect, processes, extras = {}) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start: sec(0),
        duration: dur54,
        enabled: true,
        sourceTime: linearMap(6, 30, 0, 1, 1, 1),
        parameters: { kind: "rectangle", fill: { color, opacity: 1 }, stroke: { color: "#000000", width: 0 } },
        picture: {
          frame: { width: rect.width, height: rect.height, fit: "fill" },
          transform: {
            x: rect.x,
            y: rect.y,
            ...(rect.z === undefined ? {} : { z: rect.z }),
            ...(rect.perspective === undefined ? {} : { perspective: rect.perspective }),
          },
          ...(processes === undefined ? {} : { processes }),
          ...extras,
        },
      });
      try {
        // --- 54a (C5-A): Background idle enqueueSubtree + automatic Preview & Export subtree cache reuse ---
        const base54a = createNleProject({ id: "case-54a-idle-sub", name: "54a-idle-sub", canvas: { width: 320, height: 180 } });
        const proj54a = {
          ...base54a,
          compositions: [{
            ...base54a.compositions[0],
            picture: {
              ...base54a.compositions[0].picture,
              tracks: [
                {
                  id: "stk-54a",
                  kind: "stack",
                  enabled: true,
                  isolate: true,
                  tracks: [
                    {
                      id: "v-54a-card",
                      kind: "picture",
                      enabled: true,
                      items: [
                        shapeRect54(
                          "card-54a",
                          "#dd2222",
                          { x: 60, y: 40, width: 120, height: 100 },
                          [{
                            id: "p-shadow-54a",
                            operator: { package: "@hypit/motion-fine", symbol: "shadow" },
                            enabled: true,
                            parameters: { color: "#22ff66", opacity: 100, offset: [36, 0], blur: 8 },
                          }],
                        ),
                      ],
                    },
                    {
                      id: "v-54a-accent",
                      kind: "picture",
                      enabled: true,
                      items: [shapeRect54("accent-54a", "#ffff00", { x: 70, y: 50, width: 20, height: 20 }, undefined, { blendMode: "screen" })],
                    },
                  ],
                },
                {
                  id: "v-54a-corner",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect54("corner-54a", "#0066ff", { x: 8, y: 8, width: 20, height: 20 })],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc54a), serializeNleProject(proj54a), "utf8");
        const prep54a = await prepareNleCompilation({ host, document: doc54a, snapshot: proj54a, pictureOnly: true });
        const prog54a = prep54a.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: "#000000" },
        });
        const cands54a = selectCacheableSubtreeCandidates(prog54a);
        const stackCand54a = cands54a.find(c => c.reason === "heavy-stack");
        assert(stackCand54a !== undefined, `54a: expected heavy-stack candidate, got ${JSON.stringify(cands54a)}`);

        const idleHit54a = await renderRuntime.segmentStore.enqueueSubtree({
          scope: cacheScope54,
          subtreeSignature: stackCand54a.subtreeSignature,
          priority: "playhead",
          order: 0,
          compileSubtree: async () => ({ program: prog54a, nodeId: stackCand54a.nodeId }),
        });
        assert(idleHit54a.interpretation.picture.bitDepth === 8
          && idleHit54a.packedAlpha === "vertical-stack"
          && idleHit54a.resource.mediaType === "video/mp4"
          && idleHit54a.frameCount === 6,
          `54a: unexpected idle-baked subtree artifact ${JSON.stringify(idleHit54a)}`);

        // Verify Preview NleStudioProgramme automatically substitutes the cached subtree without needing to re-bake!
        const preview54a = new NleStudioProgramme(host, doc54a, renderRuntime.video, undefined, undefined, undefined, {
          store: renderRuntime.segmentStore,
          scope: cacheScope54,
        });
        try {
          const synced54a = preview54a.select("c54a-key", proj54a.compositions[0].id, proj54a, { numerator: 30, denominator: 1 }, 1, undefined, "full");
          const state54a = await preview54a.state(synced54a.generation, 0);
          assert(JSON.stringify(state54a.state).includes("source-sub-"),
            "54a: expected NleStudioProgramme preview to automatically substitute cached subtree video leaf");
        } finally {
          await preview54a.close();
        }

        const res54a = await awaitDelivery(await delivery.start({
          document: doc54a,
          destination: "exports/54a-idle-subtree-reuse.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "54a-idle-subtree-reuse");
        assert((res54a.execution.timings?.subtreeCacheHits ?? 0) >= 1,
          `54a: expected export subtreeCacheHits >= 1 from idle-baked subtree, got ${res54a.execution.timings?.subtreeCacheHits}`);

        // --- 54b (C5-B): Native typed built-in evaluators (0 JS evaluators[]) + nle-opacity static DOD ROI culling ---
        const base54b = createNleProject({ id: "case-54b-builtin-eval", name: "54b-builtin-eval", canvas: { width: 320, height: 180 } });
        const proj54b = {
          ...base54b,
          compositions: [{
            ...base54b.compositions[0],
            picture: {
              ...base54b.compositions[0].picture,
              tracks: [
                // 1) Animated spatial (x + rotationY) + animated color-fine grade (exposure 0 -> +1.5 EV)
                {
                  id: "v-54b-mover",
                  kind: "picture",
                  enabled: true,
                  items: [
                    shapeRect54(
                      "mover-54b",
                      "#606060",
                      { x: 20, y: 20, width: 80, height: 60, perspective: 600 },
                      [{
                        id: "p-grade-54b",
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        enabled: true,
                        parameters: { exposure: 0 },
                        animations: {
                          exposure: {
                            type: "number",
                            keyframes: [
                              { at: sec(0), value: 0, easing: "linear" },
                              { at: sec(5, 30), value: 1.5 },
                            ],
                          },
                        },
                      }],
                      {
                        animations: {
                          x: {
                            type: "number",
                            keyframes: [
                              { at: sec(0), value: 20, easing: "linear" },
                              { at: sec(5, 30), value: 200 },
                            ],
                          },
                          rotationY: {
                            type: "number",
                            keyframes: [
                              { at: sec(0), value: 0, easing: "linear" },
                              { at: sec(5, 30), value: 25 },
                            ],
                          },
                        },
                      },
                    ),
                  ],
                },
                // 2) Animated opacity fade-in (nle-opacity)
                {
                  id: "v-54b-fade",
                  kind: "picture",
                  enabled: true,
                  items: [
                    shapeRect54(
                      "fade-54b",
                      "#00dd44",
                      { x: 20, y: 105, width: 80, height: 55 },
                      undefined,
                      {
                        opacity: 1,
                        animations: {
                          opacity: {
                            type: "number",
                            keyframes: [
                              { at: sec(0), value: 0, easing: "linear" },
                              { at: sec(5, 30), value: 1 },
                            ],
                          },
                        },
                      },
                    ),
                  ],
                },
                // 3) Far-off-screen animated-opacity Canvas slide (nle-opacity preserves static DOD -> statically ROI-culled!)
                {
                  id: "v-54b-offscreen-fade",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "offscreen-fade-slide",
                    kind: "present",
                    source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(0),
                    duration: dur54,
                    enabled: true,
                    sourceTime: linearMap(6, 30, 0, 1, 1, 1),
                    parameters: {},
                    picture: {
                      frame: { width: 160, height: 80, fit: "fill" },
                      transform: { x: 1200, y: 40 },
                      opacity: 1,
                      animations: {
                        opacity: {
                          type: "number",
                          keyframes: [
                            { at: sec(0), value: 0, easing: "linear" },
                            { at: sec(5, 30), value: 1 },
                          ],
                        },
                      },
                    },
                  }],
                },
                // 4) 3D <space> using native nle-space-3d evaluator
                {
                  id: "space-54b",
                  kind: "space",
                  enabled: true,
                  camera: {
                    id: "cam-54b",
                    enabled: true,
                    items: [{
                      id: "shot-54b",
                      kind: "camera",
                      name: "Front",
                      start: sec(0),
                      duration: dur54,
                      enabled: true,
                      camera: { x: 160, y: 90, z: 1200, targetX: 160, targetY: 90, targetZ: 0 },
                    }],
                  },
                  tracks: [
                    { id: "v-54b-3d", kind: "picture", enabled: true, items: [shapeRect54("card3d-54b", "#2266ff", { x: 200, y: 105, z: 0, width: 90, height: 55 })] },
                  ],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc54b), serializeNleProject(proj54b), "utf8");
        const prep54b = await prepareNleCompilation({ host, document: doc54b, snapshot: proj54b, pictureOnly: true });
        const prog54b = prep54b.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: "#000000" },
        });
        assert(prog54b.document.compositor.evaluators.length === 0,
          `54b: expected 0 JS-string evaluators for built-in NLE/color-fine nodes, got ${prog54b.document.compositor.evaluators.length}`);
        assert(!prog54b.document.entries.some(e => e.data?.label === "WORK-STEALING TAIL SLIDE"),
          "54b: expected off-screen nle-opacity static canvas slide to be statically ROI-culled via exact DOD");

        const res54b = await awaitDelivery(await delivery.start({
          document: doc54b,
          destination: "exports/54b-builtin-eval.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "54b-builtin-eval");
        const builtinCalls54b = res54b.execution.timings?.builtinEvaluatorCalls ?? 0;
        assert(builtinCalls54b >= 24,
          `54b: expected builtinEvaluatorCalls >= 24 across 6f x 4 native evaluators, got ${builtinCalls54b}`);
        const [rgb54bF0, rgb54bF5] = await Promise.all([
          extractFrameRgb24(res54b.resource.address, 0),
          extractFrameRgb24(res54b.resource.address, 5),
        ]);
        const moverF0 = sampleRgb54(rgb54bF0, 320, 180, 60, 50);
        const moverF5 = sampleRgb54(rgb54bF5, 320, 180, 240, 50);
        const fadeF0 = sampleRgb54(rgb54bF0, 320, 180, 60, 130);
        const fadeF5 = sampleRgb54(rgb54bF5, 320, 180, 60, 130);
        const space3dPx = sampleRgb54(rgb54bF5, 320, 180, 245, 130);
        assert(moverF0[0] >= 80 && moverF0[0] <= 112 && moverF5[0] >= 145 && moverF5[0] - moverF0[0] >= 45,
          `54b: native spatial+grade evaluator mismatch f0=${JSON.stringify(moverF0)} f5=${JSON.stringify(moverF5)}`);
        assert(fadeF0[1] <= 12 && fadeF5[1] >= 180,
          `54b: native nle-opacity fade mismatch f0=${JSON.stringify(fadeF0)} f5=${JSON.stringify(fadeF5)}`);
        assert(space3dPx[2] >= 180 && space3dPx[0] <= 70,
          `54b: native nle-space-3d pixel mismatch got ${JSON.stringify(space3dPx)}`);

        // --- 54c (C5-C): Stage 4 deferred clearTarget fusion + direct-surface rgb-transfer handoff ---
        const base54c = createNleProject({ id: "case-54c-batch-handoff", name: "54c-batch-handoff", canvas: { width: 320, height: 180 } });
        const proj54c = {
          ...base54c,
          compositions: [{
            ...base54c.compositions[0],
            picture: {
              ...base54c.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [
                {
                  id: "stk-54c",
                  kind: "stack",
                  enabled: true,
                  isolate: true,
                  processes: [
                    { id: "p-54c-blur", operator: { package: "@hypit/motion-fine", symbol: "blur" }, enabled: true, parameters: { radius: 10 } },
                    { id: "p-54c-up", operator: { package: "@hypit/color-fine", symbol: "grade" }, enabled: true, parameters: { exposure: 1.0 } },
                    { id: "p-54c-down", operator: { package: "@hypit/color-fine", symbol: "grade" }, enabled: true, parameters: { exposure: -1.0 } },
                  ],
                  tracks: [
                    { id: "v-54c-red", kind: "picture", enabled: true, items: [shapeRect54("red-54c", "#ff0000", { x: 0, y: 0, width: 160, height: 180 })] },
                    { id: "v-54c-blue", kind: "picture", enabled: true, items: [shapeRect54("blue-54c", "#0000ff", { x: 160, y: 0, width: 160, height: 180 })] },
                  ],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc54c), serializeNleProject(proj54c), "utf8");
        const res54c = await awaitDelivery(await delivery.start({
          document: doc54c,
          destination: "exports/54c-batch-handoff.mp4",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "54c-batch-handoff");
        const fusedClears54c = res54c.execution.timings?.fusedClearPasses ?? 0;
        const directHandoffs54c = res54c.execution.timings?.directSurfaceHandoffs ?? 0;
        assert(fusedClears54c >= 1,
          `54c: expected deferred clearTarget fusion (fusedClearPasses >= 1), got ${fusedClears54c}`);
        assert(directHandoffs54c >= 2,
          `54c: expected directSurfaceHandoffs >= 2 for blur->grade->grade chain, got ${directHandoffs54c}`);
        const rgb54c = await extractFrameRgb24(res54c.resource.address, 2);
        const leftRed54c = sampleRgb54(rgb54c, 320, 180, 60, 90);
        const seam54c = sampleRgb54(rgb54c, 320, 180, 160, 90);
        const rightBlue54c = sampleRgb54(rgb54c, 320, 180, 260, 90);
        assert(leftRed54c[0] >= 200 && leftRed54c[2] <= 30 && rightBlue54c[2] >= 200 && rightBlue54c[0] <= 30
          && seam54c[0] >= 150 && seam54c[2] >= 150 && seam54c[1] <= 30,
          `54c: blurred +1/-1 EV linear recovery mismatch L=${JSON.stringify(leftRed54c)} seam=${JSON.stringify(seam54c)} R=${JSON.stringify(rightBlue54c)}`);

        const c54WallMs = Math.round(performance.now() - c54T0);
        console.log(`  PASS 54-c5-idle-subtree-declarative-eval-and-batch-pass | 54a(idleSub=vstack-h264,previewSub=ok,hits=${res54a.execution.timings?.subtreeCacheHits}) 54b(jsEval=0,builtinCalls=${builtinCalls54b},grade=${moverF0[0]}->${moverF5[0]},fade=${fadeF0[1]}->${fadeF5[1]},culledFadeSlide=ok) 54c(fusedClears=${fusedClears54c},directHandoffs=${directHandoffs54c},seam=${seam54c[0]}/${seam54c[2]}) | ${(c54WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "54-c5-idle-subtree-declarative-eval-and-batch-pass",
          frames: 18, wallMs: c54WallMs, fps: res54c.execution.throughputFps ?? 0,
          capture: res54c.execution.capture, encoder: "c5-sub+eval+batch",
          decMode: "-", decodeMs: 0,
          renderMs: res54c.execution.timings?.renderMs ?? 0,
          encodeMs: res54c.execution.timings?.encodeMs ?? 0,
          resets: 0, surf: res54c.execution.timings?.peakSurfaces ?? 0,
          leafRast: res54c.execution.timings?.leafRasterizations ?? 0,
          staticReuse: res54c.execution.timings?.staticReuseFrames ?? 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await rm(join(projRoot, doc54a), { force: true });
        await rm(join(projRoot, doc54b), { force: true });
        await rm(join(projRoot, doc54c), { force: true });
      }
    }

    // Case 55: W3 Stage 4 four orthogonal ports, dual HostCpuGate / RenderClientGpuGate isolation,
    // dual HostMediaProfile / RenderClientProfile, same-origin RenderStage mounting on ApplicationHost,
    // and headless (`disableLocalBrowser: true`) audio + Smart Render passthrough + NO_RENDER_CLIENT_CONNECTED.
    if (shouldRun("55-stage4-ports-same-origin-and-headless-isolation")) {
      const c55T0 = performance.now();
      const doc55Passthrough = "timeline-55-passthrough.svml";
      const doc55Gpu = "timeline-55-gpu.svml";
      try {
        // 55a. Same-origin RenderStage mounted on ApplicationHost (`/__render-stage/:stageId/*`, zero extra port).
        assert(renderRuntime.stageRegistry.mountedOrigin() === undefined,
          "55a: stageRegistry should be unbound before ApplicationServer listens");
        const appServer = openNodeHypitApplicationServer({
          application: app,
          renderRuntime,
          port: 0,
          requireAuth: false,
        });
        try {
          const addr = await appServer.listen();
          assert(renderRuntime.stageRegistry.mountedOrigin() === addr.origin,
            `55a: expected stageRegistry origin ${addr.origin}, got ${renderRuntime.stageRegistry.mountedOrigin()}`);

          const unknownRes = await fetch(`${addr.origin}/__render-stage/${"0".repeat(32)}/__hypit_runtime/state.json`);
          assert(unknownRes.status === 404,
            `55a: expected 404 for unknown stageId, got ${unknownRes.status}`);

          const hwRes = await fetch(`${addr.origin}/api/application/hardware`, {
            headers: { Authorization: `Bearer ${addr.token}` },
          });
          assert(hwRes.status === 200, `55a: expected 200 on /api/application/hardware, got ${hwRes.status}`);
          const hwJson = await hwRes.json();
          assert(hwJson.host !== undefined && typeof hwJson.host.availableCores === "number" && hwJson.host.totalMemoryBytes > 0,
            `55a: hardware profile missing host sub-profile: ${JSON.stringify(hwJson)}`);
          assert(hwJson.client !== undefined && hwJson.client.locality === "loopback",
            `55a: hardware profile missing loopback client sub-profile: ${JSON.stringify(hwJson)}`);

          const proj55Stage = createNleProject({ id: "case-55a-stage", name: "55a-stage", canvas: { width: 320, height: 180 } });
          const proj55StageDoc = {
            ...proj55Stage,
            compositions: [{
              ...proj55Stage.compositions[0],
              picture: {
                ...proj55Stage.compositions[0].picture,
                tracks: [{
                  id: "v1", kind: "picture", enabled: true,
                  items: [mediaItem("c55a-clip", assets.classicAv, 0, 1, { frame: { width: 320, height: 180, fit: "fill" } })],
                }],
              },
            }],
          };
          const comp55a = await prepareNleCompilation({
            host, document: "timeline.svml", snapshot: proj55StageDoc,
            composition: proj55StageDoc.compositions[0].id, pictureOnly: true,
          });
          const prog55a = comp55a.compilePicture({
            frameRate: { numerator: 30, denominator: 1 },
            frames: [0],
            canvas: { width: 320, height: 180, background: "#000000", alpha: "opaque" },
          });
          const cap55a = await renderRuntime.picture.openCapture({
            program: prog55a,
            picture: { alpha: "opaque", matte: "#000000" },
          });
          try {
            assert(renderRuntime.stageRegistry.activeStageCount() === 1,
              `55a: expected 1 active same-origin stage while openCapture is live, got ${renderRuntime.stageRegistry.activeStageCount()}`);
            const [pngBytes] = await cap55a.captureFrames([0]);
            assert(pngBytes.byteLength > 256 && pngBytes[0] === 0x89 && pngBytes[1] === 0x50,
              `55a: expected valid PNG over same-origin RenderStage, got ${pngBytes.byteLength} bytes`);
          } finally {
            await cap55a.close();
          }
          assert(renderRuntime.stageRegistry.activeStageCount() === 0,
            `55a: expected 0 active stages after close, got ${renderRuntime.stageRegistry.activeStageCount()}`);
        } finally {
          await appServer.close();
        }
        assert(renderRuntime.stageRegistry.mountedOrigin() === undefined,
          "55a: stageRegistry must unbind origin after ApplicationServer.close()");

        // 55b. Headless runtime (`disableLocalBrowser: true`): MediaToolchain + AudioExecutor + Smart Render passthrough
        //      succeed with ZERO Chromium, while GPU delivery and frame capture fail cleanly with NO_RENDER_CLIENT_CONNECTED.
        const headlessCache = join(workDir, "cache-55-headless");
        const headlessRuntime = openLocalRenderRuntime({
          cacheRoot: headlessCache,
          disableLocalBrowser: true,
        });
        const headlessDelivery = openNleDeliveryService({ host, executor: headlessRuntime.video });
        try {
          const hostProf = await headlessRuntime.hostMediaProfile();
          assert(hostProf.availableCores >= 1 && hostProf.totalMemoryBytes > 0 && typeof hostProf.videoEncoder === "string",
            `55b: invalid HostMediaProfile ${JSON.stringify(hostProf)}`);
          assert(headlessRuntime.renderClientProfile() === undefined,
            `55b: expected undefined renderClientProfile when disableLocalBrowser=true`);

          const caps = await headlessRuntime.video.observeCapabilities();
          assert(caps.defaultRenderer === undefined && caps.renderers[0]?.state === "unavailable"
            && String(caps.renderers[0]?.diagnostic).includes(NO_RENDER_CLIENT_CONNECTED_CODE),
            `55b: expected NO_RENDER_CLIENT_CONNECTED capability diagnostic, got ${JSON.stringify(caps)}`);
          assert(caps.hardware?.host !== undefined && caps.hardware?.client === undefined,
            `55b: expected host hardware profile without client profile, got ${JSON.stringify(caps.hardware)}`);

          const inspected = await headlessRuntime.media.inspectMedia(classicAvPath, "video/mp4");
          assert(inspected.streams.some(s => s.kind === "picture") && inspected.streams.some(s => s.kind === "audio"),
            `55b: MediaToolchain.inspectMedia failed in headless mode: ${JSON.stringify(inspected)}`);

          // Build clean 100% Smart Render passthrough timeline (exact native 1280x720 30fps classicAv + audio).
          const base55Pass = createNleProject({ id: "case-55b-pass", name: "55b-pass", canvas: { width: 1280, height: 720 } });
          const proj55Pass = {
            ...base55Pass,
            compositions: [{
              ...base55Pass.compositions[0],
              picture: {
                ...base55Pass.compositions[0].picture,
                tracks: [{
                  id: "v1", kind: "picture", enabled: true,
                  items: [mediaItem("c55b-pass-v", assets.classicAv, 0, 3, { frame: { width: 1280, height: 720, fit: "fill" } })],
                }],
              },
              audio: {
                tracks: [{
                  kind: "audio", id: "a1", enabled: true,
                  items: [audioMediaItem("c55b-pass-a", assets.classicAv, 0, 3)],
                }],
                buses: [],
                crossfades: [],
              },
            }],
          };
          await writeFile(join(projRoot, doc55Passthrough), serializeNleProject(proj55Pass), "utf8");

          // Pure AudioExecutor WAV delivery (zero Chrome).
          const audioHandle55 = await headlessDelivery.start({
            document: doc55Passthrough,
            destination: "exports/55b-headless-audio.wav",
            profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-16" } },
          });
          const audioRes55 = await new Promise((resolveDone, rejectDone) => {
            const unsub = headlessDelivery.subscribe(audioHandle55, (obs) => {
              if (obs.state === "complete") { unsub(); resolveDone(obs.result); }
              else if (obs.state === "failed" || obs.state === "cancelled") {
                unsub(); rejectDone(new Error(`55b-audio ${obs.state}: ${obs.diagnostic ?? ""}`));
              }
            });
          });
          const audioProbe55 = await probeMedia(audioRes55.resource.address);
          assert(audioProbe55.audio?.codec_name === "pcm_s16le" && Number(audioProbe55.audio?.duration ?? 0) >= 2.8,
            `55b: headless AudioExecutor WAV invalid: ${JSON.stringify(audioProbe55)}`);

          // Pure Smart Render passthrough-copy MP4 delivery (ContainerMuxer + AudioExecutor, zero Chrome).
          const passHandle55 = await headlessDelivery.start({
            document: doc55Passthrough,
            destination: "exports/55b-headless-passthrough.mp4",
            profile: {
              picture: {
                width: 1280, height: 720,
                frameRate: { numerator: 30, denominator: 1 },
                background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
                quality: "standard",
                smartRender: true,
              },
              audio: { sampleRate: 48000, channels: 2 },
            },
          });
          const passRes55 = await new Promise((resolveDone, rejectDone) => {
            const unsub = headlessDelivery.subscribe(passHandle55, (obs) => {
              if (obs.state === "complete") { unsub(); resolveDone(obs.result); }
              else if (obs.state === "failed" || obs.state === "cancelled") {
                unsub(); rejectDone(new Error(`55b-passthrough ${obs.state}: ${obs.diagnostic ?? ""}`));
              }
            });
          });
          assert(passRes55.execution.capture === "stream-copy" && passRes55.execution.encoder === "stream-copy",
            `55b: expected headless stream-copy passthrough, got ${JSON.stringify(passRes55.execution)}`);
          const passProbe55 = await probeMedia(passRes55.resource.address);
          assert(Number(passProbe55.video?.nb_read_frames) === 90 && passProbe55.audio !== undefined,
            `55b: headless passthrough MP4 invalid: ${JSON.stringify(passProbe55)}`);

          // GPU-requiring delivery must fail deterministically with NO_RENDER_CLIENT_CONNECTED.
          const base55Gpu = createNleProject({ id: "case-55b-gpu", name: "55b-gpu", canvas: { width: 640, height: 360 } });
          const proj55Gpu = {
            ...base55Gpu,
            compositions: [{
              ...base55Gpu.compositions[0],
              picture: {
                ...base55Gpu.compositions[0].picture,
                tracks: [{
                  id: "v1", kind: "picture", enabled: true,
                  items: [{
                    id: "c55b-logo", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { variant: "mark", color: "#ffffff", accent: "#e4434d" },
                    picture: { frame: { width: 200, height: 200, fit: "contain" }, transform: { x: 220, y: 80 } },
                  }],
                }],
              },
            }],
          };
          await writeFile(join(projRoot, doc55Gpu), serializeNleProject(proj55Gpu), "utf8");
          const gpuHandle55 = await headlessDelivery.start({
            document: doc55Gpu,
            destination: "exports/55b-headless-gpu.mp4",
            profile: {
              picture: {
                width: 640, height: 360,
                frameRate: { numerator: 30, denominator: 1 },
                background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
                quality: "standard",
              },
            },
          });
          const gpuObs55 = await new Promise((resolveDone) => {
            const unsub = headlessDelivery.subscribe(gpuHandle55, (obs) => {
              if (obs.state === "complete" || obs.state === "failed" || obs.state === "cancelled") {
                unsub(); resolveDone(obs);
              }
            });
          });
          assert(gpuObs55.state === "failed" && String(gpuObs55.diagnostic).includes(NO_RENDER_CLIENT_CONNECTED_CODE),
            `55b: expected failed with NO_RENDER_CLIENT_CONNECTED on GPU delivery, got ${JSON.stringify(gpuObs55)}`);

          const comp55Gpu = await prepareNleCompilation({
            host, document: doc55Gpu, snapshot: proj55Gpu,
            composition: proj55Gpu.compositions[0].id, pictureOnly: true,
          });
          let captureErrCode;
          try {
            await headlessRuntime.picture.capture({
              program: comp55Gpu.compilePicture({
                frameRate: { numerator: 30, denominator: 1 },
                frames: [0],
                canvas: { width: 640, height: 360, background: "#000000", alpha: "opaque" },
              }),
              picture: { alpha: "opaque", matte: "#000000" },
              frames: [0],
            });
          } catch (err) {
            captureErrCode = err?.code;
          }
          assert(captureErrCode === NO_RENDER_CLIENT_CONNECTED_CODE,
            `55b: expected capture error code ${NO_RENDER_CLIENT_CONNECTED_CODE}, got ${captureErrCode}`);
          assert(headlessRuntime.warmWorkerStats().launches === 0,
            `55b: expected 0 warm worker launches in headless runtime, got ${JSON.stringify(headlessRuntime.warmWorkerStats())}`);
        } finally {
          headlessDelivery.close();
          await headlessRuntime.close();
        }

        // 55c. Dual gate decoupling: loopback runtime yields HostCpuGate on GPU busy,
        //      whereas remote backend runtime keeps HostCpuGate independent of RenderClientGpuGate.
        renderRuntime.gpuGate.setForegroundBusy("verify-55c-loopback", true, 50);
        assert(!renderRuntime.cpuGate.canRunBackground(),
          "55c: loopback runtime must preempt HostCpuGate when co-located GPU client is foreground-busy");
        renderRuntime.gpuGate.releaseForegroundLease("verify-55c-loopback");
        assert(renderRuntime.cpuGate.canRunBackground(),
          "55c: loopback runtime must restore HostCpuGate when GPU foreground lease is released");

        const remoteStubRuntime = openLocalRenderRuntime({
          backend: {
            id: "hypit.picture.remote-probe",
            locality: "remote",
            observeAvailability: async () => ({ available: false, diagnostic: "probe" }),
            clientProfile: () => ({
              clientId: "remote-browser-1",
              locality: "remote",
              platform: "darwin",
              arch: "arm64",
              gpuRenderer: "Apple M3 Max",
              hardwareGpu: true,
              hardwareConcurrency: 10,
              deviceMemoryGiB: 32,
            }),
            createWorker: async () => { throw new Error("not used"); },
          },
        });
        try {
          assert(remoteStubRuntime.gpuGate.clientId === "remote-browser-1",
            `55c: expected gpuGate.clientId=remote-browser-1, got ${remoteStubRuntime.gpuGate.clientId}`);
          remoteStubRuntime.gpuGate.setForegroundBusy("remote-scrub", true, 50);
          assert(remoteStubRuntime.cpuGate.canRunBackground(),
            "55c: remote GPU foreground activity must NOT stall HostCpuGate background proxies");
          assert(!remoteStubRuntime.gpuGate.canRunBackground(),
            "55c: remote RenderClientGpuGate itself must block background GPU work while foreground-busy");
          remoteStubRuntime.gpuGate.releaseForegroundLease("remote-scrub");
          assert(remoteStubRuntime.gpuGate.canRunBackground(),
            "55c: remote RenderClientGpuGate must return to idle after lease release");
        } finally {
          await remoteStubRuntime.close();
        }

        const c55WallMs = Math.round(performance.now() - c55T0);
        console.log(`  PASS 55-stage4-ports-same-origin-and-headless-isolation | sameOriginStage=ok headless(inspect+audio+passthrough=90f+NO_RENDER_CLIENT_CONNECTED) dualGate(loopback=linked,remote=isolated) | ${(c55WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "55-stage4-ports-same-origin-and-headless-isolation",
          frames: 91, wallMs: c55WallMs, fps: 0,
          capture: "stream-copy", encoder: "w3-ports+stage",
          decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0,
          resets: 0, surf: 0, leafRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await rm(join(projRoot, doc55Passthrough), { force: true });
        await rm(join(projRoot, doc55Gpu), { force: true });
      }
    }

    // Case 56: W4 RemoteBrowserBackend (`/api/render-worker`) + real built Studio Dedicated Web Worker pool
    // over same-origin `/__render-stage/:stageId/*` on a `disableLocalBrowser: true` Host (ZERO host Chrome).
    if (shouldRun("56-remote-browser-backend-and-studio-worker-pool")) {
      const c56T0 = performance.now();
      const doc56 = "timeline-56-remote.svml";
      const remoteCacheDir = join(workDir, "cache-56-remote");
      const remoteDataDir = join(workDir, "data-56-remote");
      const externalProfileDir = join(workDir, "chrome-56-external");
      const remoteRuntime = openLocalRenderRuntime({
        cacheRoot: remoteCacheDir,
        disableLocalBrowser: true,
      });
      const remoteApp = openNodeHypitApplication({
        dataRoot: remoteDataDir,
        cacheRoot: remoteCacheDir,
        renderRuntime: remoteRuntime,
      });
      const remoteServer = openNodeHypitApplicationServer({
        application: remoteApp,
        renderRuntime: remoteRuntime,
        port: 0,
        requireAuth: false,
      });
      const remoteDelivery = openNleDeliveryService({ host, executor: remoteRuntime.video });
      let externalBrowser;
      const awaitRemoteObs = (handle) => new Promise((resolveDone) => {
        const unsub = remoteDelivery.subscribe(handle, (obs) => {
          if (obs.state === "complete" || obs.state === "failed" || obs.state === "cancelled") {
            unsub();
            resolveDone(obs);
          }
        });
      });
      const waitForRemoteClient = (expectedConnected, timeoutMs = 45_000) => new Promise((resolveWait, rejectWait) => {
        if (remoteRuntime.remoteBridge.hasConnectedClient() === expectedConnected) {
          resolveWait();
          return;
        }
        const timer = setTimeout(() => {
          unsub();
          rejectWait(new Error(`56: timed out waiting for remoteBridge.hasConnectedClient() === ${expectedConnected}`));
        }, timeoutMs);
        const unsub = remoteRuntime.remoteBridge.onTopologyChanged(() => {
          if (remoteRuntime.remoteBridge.hasConnectedClient() === expectedConnected) {
            clearTimeout(timer);
            unsub();
            resolveWait();
          }
        });
      });

      try {
        const remoteAddr = await remoteServer.listen();
        assert(!remoteRuntime.remoteBridge.hasConnectedClient(),
          "56: expected 0 remote clients before Studio browser opens");
        const offlineCaps = await remoteRuntime.video.observeCapabilities();
        assert(offlineCaps.defaultRenderer === undefined
          && String(offlineCaps.renderers[0]?.diagnostic).includes(NO_RENDER_CLIENT_CONNECTED_CODE),
          `56: expected offline NO_RENDER_CLIENT_CONNECTED, got ${JSON.stringify(offlineCaps)}`);

        // Build a real 180f timeline combining video, GPU color grade, canvas-leaf component (tests Worker CSP!), and audio.
        const base56 = createNleProject({ id: "case-56-remote", name: "56-remote", canvas: { width: 640, height: 360 } });
        const proj56 = {
          ...base56,
          compositions: [{
            ...base56.compositions[0],
            picture: {
              ...base56.compositions[0].picture,
              tracks: [
                {
                  id: "v1", kind: "picture", enabled: true,
                  items: [
                    mediaItem("c56-v1", assets.classicAv, 0, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                    mediaItem("c56-v2", assets.classicAv, 3, 3, { frame: { width: 640, height: 360, fit: "fill" } }),
                  ],
                },
                {
                  id: "v2-logo", kind: "picture", enabled: true,
                  items: [{
                    id: "c56-logo", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                    start: sec(0), duration: sec(6), enabled: true, sourceTime: linearMap(6, 1),
                    parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                    picture: { frame: { width: 220, height: 70, fit: "contain" }, transform: { x: 24, y: 20 } },
                  }],
                },
                {
                  id: "adj1", kind: "picture", enabled: true,
                  items: [{
                    id: "c56-grade", kind: "adjust",
                    start: sec(0), duration: sec(6), enabled: true,
                    processes: [{
                      id: "c56-p1",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { exposure: 0.12, contrast: 0.06 },
                    }],
                  }],
                },
              ],
            },
            audio: {
              tracks: [{
                kind: "audio", id: "a1", enabled: true,
                items: [
                  audioMediaItem("c56-a1", assets.classicAv, 0, 3),
                  audioMediaItem("c56-a2", assets.classicAv, 3, 3),
                ],
              }],
              buses: [],
              crossfades: [],
            },
          }],
        };
        await writeFile(join(projRoot, doc56), serializeNleProject(proj56), "utf8");

        // Launch an independent external browser pointed at the real built Studio SPA (`/projects`).
        // The Host itself has `disableLocalBrowser: true` and ZERO CDP control over this browser!
        const chromeExe = await resolveDefaultChromiumPath();
        await mkdir(externalProfileDir, { recursive: true });
        externalBrowser = spawn(chromeExe, [
          "--headless=new",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-networking",
          "--disable-sync",
          "--disable-extensions",
          "--remote-debugging-port=0",
          `--user-data-dir=${externalProfileDir}`,
          ...chromiumGpuLaunchArgs(),
          `${remoteAddr.origin}/projects`,
        ], { stdio: "ignore", windowsHide: true });

        await waitForRemoteClient(true, 45_000);
        const remoteProfile = remoteRuntime.renderClientProfile();
        assert(remoteProfile !== undefined && remoteProfile.locality === "remote"
          && remoteProfile.clientId.startsWith("studio_")
          && (remoteProfile.hardwareConcurrency ?? 0) >= 1,
          `56: unexpected remote RenderClientProfile: ${JSON.stringify(remoteProfile)}`);
        const onlineCaps = await remoteRuntime.video.observeCapabilities();
        assert(onlineCaps.defaultRenderer === "chromium" && onlineCaps.hardware?.client?.locality === "remote",
          `56: expected online remote capabilities, got ${JSON.stringify(onlineCaps)}`);

        // 56a. Multi-slot parallel WebCodecs H.264 MP4 export (+ audio + canvas-leaf) via real Studio Worker pool.
        const mp4Obs56 = await awaitRemoteObs(await remoteDelivery.start({
          document: doc56,
          destination: "exports/56a-remote-studio-parallel.mp4",
          profile: {
            picture: {
              width: 640, height: 360,
              frameRate: { numerator: 30, denominator: 1 },
              background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
              quality: "standard",
            },
            audio: { sampleRate: 48000, channels: 2 },
          },
        }));
        assert(mp4Obs56.state === "complete",
          `56a: remote Studio MP4 export failed: ${JSON.stringify(mp4Obs56)}`);
        const mp4Res56 = mp4Obs56.result;
        assert(mp4Res56.execution.capture === "webcodecs" && mp4Res56.execution.encoder === "webcodecs",
          `56a: expected webcodecs capture/encoder via remote browser, got ${JSON.stringify(mp4Res56.execution)}`);
        const remoteWorkers56 = mp4Res56.execution.timings?.parallelWorkers ?? 1;
        const expectedBudget56 = parallelExportBudget({
          ...(onlineCaps.hardware?.client === undefined ? {} : { client: onlineCaps.hardware.client }),
          canvasPixels: 640 * 360,
        });
        if (expectedBudget56 >= 2) {
          assert(remoteWorkers56 >= 2,
            `56a: expected multi-slot parallel Dedicated Web Workers (>=2, budget=${expectedBudget56}) on remote browser, got ${remoteWorkers56}`);
        }
        const probe56a = await probeMedia(mp4Res56.resource.address);
        assert(Number(probe56a.video?.nb_read_frames) === 180 && probe56a.audio !== undefined,
          `56a: expected 180 frames + audio, got ${JSON.stringify(probe56a)}`);
        assert(probe56a.video?.color_space === "bt709" && probe56a.video?.color_range === "tv",
          `56a: expected bt709 tv metadata, got ${probe56a.video?.color_space}/${probe56a.video?.color_range}`);
        const stats56a = await probeSignalStats(mp4Res56.resource.address);
        assert(stats56a.frameCount === 180 && stats56a.minYavg >= 18 && stats56a.maxYdif > 0.2,
          `56a: invalid remote MP4 signalstats ${JSON.stringify(stats56a)}`);

        // 56b. Single-frame PNG capture & 2x2 Contact Sheet over remote Studio Worker pool.
        const comp56 = await prepareNleCompilation({
          host, document: doc56, snapshot: proj56,
          composition: proj56.compositions[0].id, pictureOnly: true,
        });
        const png56 = await remoteRuntime.picture.capture({
          program: comp56.compilePicture({
            frameRate: { numerator: 30, denominator: 1 },
            frames: [15],
            canvas: { width: 320, height: 180, background: "#000000", alpha: "opaque" },
          }),
          picture: { alpha: "opaque", matte: "#000000" },
          frames: [0],
        });
        assert(png56.byteLength > 256 && png56[0] === 0x89 && png56[1] === 0x50,
          `56b: remote single-frame capture returned invalid PNG (${png56.byteLength} bytes)`);

        const sheetObs56 = await awaitRemoteObs(await remoteDelivery.start({
          document: doc56,
          destination: "exports/56b-remote-sheet.png",
          profile: {
            picture: {
              width: 320, height: 180,
              frameRate: { numerator: 30, denominator: 1 },
              background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
              quality: "standard",
              format: "png",
              frames: [0, 45, 90, 150],
              sheet: { columns: 2, rows: 2, labels: true, cellWidth: 160, cellHeight: 90 },
            },
          },
        }));
        assert(sheetObs56.state === "complete" && sheetObs56.result.outputs?.length === 1,
          `56b: remote 2x2 contact sheet failed: ${JSON.stringify(sheetObs56)}`);
        const sheetProbe56 = await probeMedia(sheetObs56.result.outputs[0].resource.address);
        const expectedGeom56 = computeContactSheetGeometry({ columns: 2, rows: 2, cellWidth: 160, cellHeight: 90, labels: true });
        assert(sheetProbe56.video?.width === expectedGeom56.sheetWidth
          && sheetProbe56.video?.height === expectedGeom56.sheetHeight,
          `56b: contact sheet dimensions mismatch ${sheetProbe56.video?.width}x${sheetProbe56.video?.height} vs ${expectedGeom56.sheetWidth}x${expectedGeom56.sheetHeight}`);

        // 56c. `locality: "remote"` bandwidth guardrail MUST reject raw-rgba formats deterministically.
        const rawBlockedObs56 = await awaitRemoteObs(await remoteDelivery.start({
          document: doc56,
          destination: "exports/56c-remote-prores-blocked.mov",
          profile: {
            picture: {
              width: 320, height: 180,
              frameRate: { numerator: 30, denominator: 1 },
              background: "#000000",
              quality: "draft",
              alpha: "straight",
              format: "mov-prores4444",
            },
          },
        }));
        assert(rawBlockedObs56.state === "failed"
          && String(rawBlockedObs56.diagnostic).includes(REMOTE_RAW_RGBA_DISALLOWED_CODE),
          `56c: expected REMOTE_RAW_RGBA_DISALLOWED for remote mov-prores4444, got ${JSON.stringify(rawBlockedObs56)}`);

        // 56d. Disconnect external browser -> Host detects disconnect, clears remote client, returns to NO_RENDER_CLIENT_CONNECTED.
        externalBrowser.kill("SIGTERM");
        await waitForRemoteClient(false, 10_000);
        assert(remoteRuntime.renderClientProfile() === undefined,
          "56d: expected undefined renderClientProfile after remote browser disconnect");
        const postDisconnectCaps = await remoteRuntime.video.observeCapabilities();
        assert(postDisconnectCaps.defaultRenderer === undefined
          && String(postDisconnectCaps.renderers[0]?.diagnostic).includes(NO_RENDER_CLIENT_CONNECTED_CODE),
          `56d: expected NO_RENDER_CLIENT_CONNECTED after disconnect, got ${JSON.stringify(postDisconnectCaps)}`);

        const c56WallMs = Math.round(performance.now() - c56T0);
        console.log(`  PASS 56-remote-browser-backend-and-studio-worker-pool | 180f AV (${remoteWorkers56}w ${mp4Res56.execution.throughputFps}fps) + png + 2x2 sheet + rawRgbaBlocked + disconnectRecovery | ${(c56WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "56-remote-browser-backend-and-studio-worker-pool",
          frames: 185, wallMs: c56WallMs, fps: mp4Res56.execution.throughputFps ?? 0,
          capture: mp4Res56.execution.capture, encoder: `remote-studio(${remoteWorkers56}w)`,
          decMode: mp4Res56.execution.timings?.decoderMode ?? "-",
          decodeMs: mp4Res56.execution.timings?.decodeMs ?? 0,
          renderMs: mp4Res56.execution.timings?.renderMs ?? 0,
          encodeMs: mp4Res56.execution.timings?.encodeMs ?? 0,
          resets: mp4Res56.execution.timings?.decoderResets ?? 0,
          surf: mp4Res56.execution.timings?.peakSurfaces ?? 0,
          leafRast: mp4Res56.execution.timings?.leafRasterizations ?? 0,
          staticReuse: mp4Res56.execution.timings?.staticReuseFrames ?? 0,
          minYavg: stats56a.minYavg, maxYdif: stats56a.maxYdif,
        });
      } finally {
        if (externalBrowser !== undefined && externalBrowser.exitCode === null && externalBrowser.signalCode === null) {
          externalBrowser.kill("SIGKILL");
        }
        remoteDelivery.close();
        await remoteServer.close().catch(() => undefined);
        await remoteApp.close().catch(() => undefined);
        await remoteRuntime.close().catch(() => undefined);
        await rm(join(projRoot, doc56), { force: true });
        await rm(externalProfileDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    // Case 57: W5 — (57a) Remote vertical-stack H.264 Alpha Subtree Cache in browser OPFS,
    // (57b) Single-authority client-opfs segment cache + HTTP `POST/DELETE /api/delivery/client-download`
    // + zero-dependency `Mp4Muxer` (`faststart` & O(1)-RAM `streaming` layouts) with mixed OPFS/passthrough/GPU + ADTS AAC,
    // (57c) On-demand `opfs.upload` materialization for Host/CLI export, and (57d) disconnect eviction without split-brain.
    if (shouldRun("57-w5-opfs-cache-alpha-subtree-and-client-download")) {
      const c57T0 = performance.now();
      const doc57Sub = "timeline-57a-remote-subtree.svml";
      const doc57Av = "timeline-57b-opfs-client-download.svml";
      const doc57Pass = "timeline-57b2-passthrough-download.svml";
      const remoteCacheDir57 = join(workDir, "cache-57-w5");
      const remoteDataDir57 = join(workDir, "data-57-w5");
      const externalProfileDir57 = join(workDir, "chrome-57-external");
      const tmpDownloadDir57 = join(workDir, "tmp-57-download");
      await mkdir(tmpDownloadDir57, { recursive: true });

      const remoteRuntime57 = openLocalRenderRuntime({
        cacheRoot: remoteCacheDir57,
        disableLocalBrowser: true,
      });
      const remoteApp57 = openNodeHypitApplication({
        dataRoot: remoteDataDir57,
        cacheRoot: remoteCacheDir57,
        renderRuntime: remoteRuntime57,
      });
      const remoteToken57 = "verify-w5-client-download-token-0123456789abcdef";
      const remoteServer57 = openNodeHypitApplicationServer({
        application: remoteApp57,
        renderRuntime: remoteRuntime57,
        port: 0,
        token: remoteToken57,
        requireAuth: false,
      });
      const remoteDelivery57 = openNleDeliveryService({ host, executor: remoteRuntime57.video });
      const scope57 = projectRenderCacheScope(host);
      let externalBrowser57;
      let remoteProjLease57;
      let nleLease57;

      const awaitRemoteObs57 = (handle) => new Promise((resolveDone) => {
        const unsub = remoteDelivery57.subscribe(handle, (obs) => {
          if (obs.state === "complete" || obs.state === "failed" || obs.state === "cancelled") {
            unsub();
            resolveDone(obs);
          }
        });
      });
      const waitForRemoteClient57 = (expectedConnected, timeoutMs = 45_000) => new Promise((resolveWait, rejectWait) => {
        if (remoteRuntime57.remoteBridge.hasConnectedClient() === expectedConnected) {
          resolveWait();
          return;
        }
        const timer = setTimeout(() => {
          unsub();
          rejectWait(new Error(`57: timed out waiting for remoteBridge.hasConnectedClient() === ${expectedConnected}`));
        }, timeoutMs);
        const unsub = remoteRuntime57.remoteBridge.onTopologyChanged(() => {
          if (remoteRuntime57.remoteBridge.hasConnectedClient() === expectedConnected) {
            clearTimeout(timer);
            unsub();
            resolveWait();
          }
        });
      });
      const countMediaFilesRecursive = async (dir) => {
        let count = 0;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return 0;
        }
        for (const ent of entries) {
          const full = join(dir, ent.name);
          if (ent.isDirectory()) count += await countMediaFilesRecursive(full);
          else if (ent.isFile() && (ent.name.endsWith(".mp4") || ent.name.endsWith(".mov"))) count += 1;
        }
        return count;
      };
      const sampleRgb57 = (buf, w, h, x, y) => {
        const px = Math.max(0, Math.min(w - 1, Math.round(x)));
        const py = Math.max(0, Math.min(h - 1, Math.round(y)));
        const off = (py * w + px) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };

      try {
        const remoteAddr57 = await remoteServer57.listen();
        const chromeExe57 = await resolveDefaultChromiumPath();
        await mkdir(externalProfileDir57, { recursive: true });
        externalBrowser57 = spawn(chromeExe57, [
          "--headless=new",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-networking",
          "--disable-sync",
          "--disable-extensions",
          "--remote-debugging-port=0",
          `--user-data-dir=${externalProfileDir57}`,
          ...chromiumGpuLaunchArgs(),
          `${remoteAddr57.origin}/projects`,
        ], { stdio: "ignore", windowsHide: true });

        await waitForRemoteClient57(true, 45_000);
        const profile57 = remoteRuntime57.renderClientProfile();
        assert(profile57 !== undefined && profile57.locality === "remote" && profile57.opfsAvailable === true,
          `57: expected remote RenderClientProfile with opfsAvailable=true, got ${JSON.stringify(profile57)}`);

        // --- 57a (W5b): Remote compressed vertical-stack H.264 Alpha subtree cache in browser OPFS ---
        const dur57a = sec(6, 30);
        const shapeRect57 = (id, color, rect, processes) => ({
          id,
          kind: "present",
          source: "component",
          component: { package: "@hypit/picture-elements", symbol: "shape" },
          start: sec(0),
          duration: dur57a,
          enabled: true,
          sourceTime: linearMap(6, 30, 0, 1, 1, 1),
          parameters: { kind: "rectangle", fill: { color, opacity: 1 }, stroke: { color: "#000000", width: 0 } },
          picture: {
            frame: { width: rect.width, height: rect.height, fit: "fill" },
            transform: { x: rect.x, y: rect.y },
            ...(processes === undefined ? {} : { processes }),
          },
        });
        const base57a = createNleProject({ id: "case-57a-sub", name: "57a-sub", canvas: { width: 320, height: 180 } });
        const proj57a = {
          ...base57a,
          compositions: [{
            ...base57a.compositions[0],
            picture: {
              ...base57a.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [
                {
                  id: "stk-57a",
                  kind: "stack",
                  enabled: true,
                  isolate: true,
                  tracks: [{
                    id: "v-57a-card",
                    kind: "picture",
                    enabled: true,
                    items: [shapeRect57(
                      "card-57a",
                      "#ff0000",
                      { x: 80, y: 40, width: 100, height: 100 },
                      [{
                        id: "p-shadow-57a",
                        operator: { package: "@hypit/motion-fine", symbol: "shadow" },
                        enabled: true,
                        parameters: { color: "#00ff44", opacity: 100, offset: [48, 0], blur: 10 },
                      }],
                    )],
                  }],
                },
                {
                  id: "v-57a-upper",
                  kind: "picture",
                  enabled: true,
                  items: [shapeRect57("corner-57a", "#0066ff", { x: 10, y: 10, width: 32, height: 32 })],
                },
              ],
            },
          }],
        };
        await writeFile(join(projRoot, doc57Sub), serializeNleProject(proj57a), "utf8");
        const prep57a = await prepareNleCompilation({ host, document: doc57Sub, snapshot: proj57a, pictureOnly: true });
        const prog57a = prep57a.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: "#000000" },
        });
        const shadowEntry57a = Object.entries(prog57a.document.compositor.nodes).find(([, n]) => n.kind === "shadow");
        assert(shadowEntry57a !== undefined, "57a: missing shadow node in compiled graph");
        const [shadowNodeId57a] = shadowEntry57a;
        const shadowSig57a = prog57a.document.compositor.subtreeSignatures?.[shadowNodeId57a];
        assert(typeof shadowSig57a === "string", "57a: missing shadow subtree signature");

        const subHit57a = await remoteRuntime57.segmentStore.cacheSubtree(scope57, prog57a, shadowNodeId57a);
        assert(subHit57a.packedAlpha === "vertical-stack"
          && subHit57a.interpretation.picture.alphaMode === "straight"
          && subHit57a.interpretation.picture.bitDepth === 8
          && subHit57a.location?.kind === "client-opfs"
          && subHit57a.location.clientId === profile57.clientId
          && subHit57a.resource.address.startsWith("hypit-opfs://"),
          `57a: expected remote client-opfs vertical-stack H.264 subtree cache, got ${JSON.stringify(subHit57a)}`);
        const hostDiskFilesAfter57a = await countMediaFilesRecursive(join(remoteCacheDir57, "render-segments"));
        assert(hostDiskFilesAfter57a === 0,
          `57a: expected 0 host-disk media files after remote OPFS subtree bake, found ${hostDiskFilesAfter57a}`);

        const subExpObs57a = await awaitRemoteObs57(await remoteDelivery57.start({
          document: doc57Sub,
          destination: "exports/57a-remote-opfs-subtree.mp4",
          profile: {
            picture: {
              width: 320, height: 180,
              frameRate: { numerator: 30, denominator: 1 },
              background: "#000000",
              quality: "standard",
            },
          },
        }));
        assert(subExpObs57a.state === "complete", `57a: remote subtree export failed: ${JSON.stringify(subExpObs57a)}`);
        assert((subExpObs57a.result.execution.timings?.subtreeCacheHits ?? 0) >= 1,
          `57a: expected subtreeCacheHits >= 1 from client-opfs, got ${subExpObs57a.result.execution.timings?.subtreeCacheHits}`);
        const rgb57a = await extractFrameRgb24(subExpObs57a.result.resource.address, 2);
        const card57a = sampleRgb57(rgb57a, 320, 180, 130, 90);
        const shadow57a = sampleRgb57(rgb57a, 320, 180, 200, 90);
        const corner57a = sampleRgb57(rgb57a, 320, 180, 24, 24);
        assert(card57a[0] >= 200 && card57a[1] < 40
          && shadow57a[1] >= 180 && shadow57a[0] < 40
          && corner57a[2] >= 180 && corner57a[0] < 50,
          `57a: remote OPFS vertical-stack alpha compositing mismatch card=${JSON.stringify(card57a)} shadow=${JSON.stringify(shadow57a)} corner=${JSON.stringify(corner57a)}`);

        // --- 57b (W5a + W5c): 210f 1280x720 AV timeline (60f OPFS + 90f passthrough + 60f GPU + 7s stereo AAC) ---
        const base57b = createNleProject({ id: "case-57b-av", name: "57b-av", canvas: { width: 1280, height: 720 } });
        const proj57b = {
          ...base57b,
          compositions: [{
            ...base57b.compositions[0],
            picture: {
              ...base57b.compositions[0].picture,
              tracks: [{
                id: "v1", kind: "picture", enabled: true,
                items: [
                  mediaItem("c57-v0-opfs", assets.classicAv, 0, 2, {
                    frame: { width: 1280, height: 720, fit: "fill" },
                    processes: [{
                      id: "c57-p0",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { exposure: 0.14 },
                    }],
                  }),
                  mediaItem("c57-v1-pass", assets.classicAv, 2, 3, {
                    frame: { width: 1280, height: 720, fit: "fill" },
                  }),
                  mediaItem("c57-v2-gpu", assets.classicAv, 5, 2, {
                    frame: { width: 1280, height: 720, fit: "fill" },
                    processes: [{
                      id: "c57-p2",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { exposure: -0.14 },
                    }],
                  }),
                ],
              }],
            },
            audio: {
              tracks: [{
                kind: "audio", id: "a1", enabled: true,
                items: [
                  audioMediaItem("c57-a0", assets.classicAv, 0, 2),
                  audioMediaItem("c57-a1", assets.classicAv, 2, 3),
                  audioMediaItem("c57-a2", assets.classicAv, 5, 2),
                ],
              }],
              buses: [],
              crossfades: [],
            },
          }],
        };
        await writeFile(join(projRoot, doc57Av), serializeNleProject(proj57b), "utf8");
        const comp57b = await prepareNleCompilation({
          host, document: doc57Av, snapshot: proj57b,
          composition: proj57b.compositions[0].id, pictureOnly: true,
        });
        const segPlan57b = comp57b.planSegments({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 1280, height: 720, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
          quality: "standard",
        });
        const seg0Plan57 = segPlan57b.segments.find(s => s.startFrame === 0 && s.frameCount === 60);
        assert(seg0Plan57 !== undefined,
          `57b: expected [0..60) segment in planSegments, got ${JSON.stringify(segPlan57b.segments)}`);

        // Enqueue segment 0 into remote OPFS cache (ZERO video upload to Host disk!)
        const opfsSeg0 = await remoteRuntime57.segmentStore.enqueue({
          scope: scope57,
          signature: seg0Plan57.signature,
          priority: "playhead",
          order: 0,
          kind: "video",
          width: 1280,
          height: 720,
          frameCount: 60,
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
          spanKey: seg0Plan57.spanKey,
          compileProgram: async () => comp57b.compilePicture({
            frameRate: { numerator: 30, denominator: 1 },
            frames: Array.from({ length: 60 }, (_, idx) => idx),
            canvas: { width: 1280, height: 720, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
          }),
        });
        assert(opfsSeg0.location?.kind === "client-opfs"
          && opfsSeg0.location.clientId === profile57.clientId
          && opfsSeg0.resource.address.startsWith("hypit-opfs://"),
          `57b: expected client-opfs segment artifact, got ${JSON.stringify(opfsSeg0)}`);
        const hostDiskFilesAfter57b = await countMediaFilesRecursive(join(remoteCacheDir57, "render-segments"));
        assert(hostDiskFilesAfter57b === 0,
          `57b: expected 0 host-disk media files after remote OPFS segment pre-render, found ${hostDiskFilesAfter57b}`);

        // Hit real HTTP POST /sessions/:handle/api/delivery/client-download
        const remoteReg57 = await remoteApp57.registerProject(projRoot);
        remoteProjLease57 = await remoteApp57.openProject({ id: remoteReg57.id });
        nleLease57 = await remoteApp57.launchProduct({
          project: remoteProjLease57.handle,
          product: nleStudioNodeProductAdapter.product,
          input: { document: doc57Av },
        });
        const sessionBase57 = remoteServer57.sessionUrl(nleLease57.handle);
        const dlPrepRes = await fetch(`${sessionBase57}api/delivery/client-download`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${remoteToken57}`,
          },
          body: JSON.stringify({
            expectedProjectRevision: 0,
            clientId: profile57.clientId,
            profile: {
              picture: {
                width: 1280, height: 720,
                frameRate: { numerator: 30, denominator: 1 },
                background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
                quality: "standard",
                format: "mp4",
              },
              audio: { sampleRate: 48000, channels: 2 },
            },
          }),
        });
        if (!dlPrepRes.ok) {
          throw new Error(`57b: POST /api/delivery/client-download failed (${dlPrepRes.status}): ${await dlPrepRes.text()}`);
        }
        const dlPlan57 = await dlPrepRes.json();
        assert(dlPlan57.totalFrames === 210
          && dlPlan57.cachedOpfsFrames === 60
          && dlPlan57.passthroughFrames === 0
          && dlPlan57.gpuFrames === 150
          && typeof dlPlan57.stagePath === "string"
          && typeof dlPlan57.audioUrl === "string"
          && dlPlan57.segments.length === 2
          && dlPlan57.segments[0].kind === "client-opfs"
          && dlPlan57.segments[1].kind === "gpu-render",
          `57b: unexpected PictureClientDownloadPlan: ${JSON.stringify(dlPlan57)}`);

        // Gather the 2 MP4 video chunks + Host ADTS AAC stream:
        //  - seg0: OPFS MP4 produced by remote browser ([0..60))
        //  - seg1: GPU-rendered MP4 produced on remote browser against dlPlan57.stagePath ([60..210))
        const seg0TmpPath = join(tmpDownloadDir57, "seg0-opfs.mp4");
        await remoteRuntime57.remoteBridge.uploadOpfsToFile({
          clientId: profile57.clientId,
          opfsKey: dlPlan57.segments[0].opfsKey,
          destinationPath: seg0TmpPath,
          stageRegistry: remoteRuntime57.stageRegistry,
        });
        const seg0Bytes = new Uint8Array(await readFile(seg0TmpPath));
        assert(extractMp4H264Track(seg0Bytes).samples.length === 60,
          `57b: expected 60 H.264 samples in OPFS seg0 MP4`);

        const audioResp = await fetch(new URL(dlPlan57.audioUrl, remoteAddr57.origin));
        assert(audioResp.ok, `57b: fetch Host ADTS AAC failed (${audioResp.status})`);
        const adtsBytes57 = new Uint8Array(await audioResp.arrayBuffer());
        const parsedAac57 = parseAdtsStream(adtsBytes57);
        assert(parsedAac57.sampleRate === 48000 && parsedAac57.channels === 2 && parsedAac57.frames.length >= 300,
          `57b: unexpected Host ADTS AAC stream sr=${parsedAac57.sampleRate} ch=${parsedAac57.channels} frames=${parsedAac57.frames.length}`);

        const seg1OpfsKey = "w5-verify/seg1-gpu.mp4";
        const seg1Worker = await remoteRuntime57.remoteBridge.createWorker(
          {
            program: { frameCount: 210, canvas: { width: dlPlan57.width, height: dlPlan57.height } },
            range: { startFrame: 60, endFrameExclusive: 210 },
          },
          { url: new URL(dlPlan57.stagePath, remoteAddr57.origin).href },
          {},
        );
        try {
          const seg1Res = await seg1Worker.exportVisualRange({
            sink: "encoded-h264",
            startFrame: 60,
            endFrameExclusive: 210,
            width: dlPlan57.width,
            height: dlPlan57.height,
            fps: 30,
            frameRate: dlPlan57.frameRate,
            bitrate: dlPlan57.bitrate,
            gopFrames: dlPlan57.gopFrames,
            opfsKey: seg1OpfsKey,
          });
          assert(seg1Res.encodedFrames === 150 && seg1Res.opfsKey === seg1OpfsKey,
            `57b: unexpected remote GPU seg1 export result ${JSON.stringify(seg1Res)}`);
        } finally {
          await seg1Worker.close();
        }
        const seg1TmpPath = join(tmpDownloadDir57, "seg1-gpu.mp4");
        await remoteRuntime57.remoteBridge.uploadOpfsToFile({
          clientId: profile57.clientId,
          opfsKey: seg1OpfsKey,
          destinationPath: seg1TmpPath,
          stageRegistry: remoteRuntime57.stageRegistry,
        });
        remoteRuntime57.remoteBridge.deleteOpfs({ clientId: profile57.clientId, opfsKey: seg1OpfsKey });
        const seg1Bytes = new Uint8Array(await readFile(seg1TmpPath));
        assert(extractMp4H264Track(seg1Bytes).samples.length === 150,
          `57b: expected 150 H.264 samples in GPU seg1 MP4`);

        // Mux BOTH faststart (in-memory Blob path) AND streaming (O(1)-RAM FileSystemWritableFileStream path) via Mp4Muxer!
        const muxConfig57 = {
          video: {
            width: 1280,
            height: 720,
            frameRate: { numerator: 30, denominator: 1 },
            colorimetry: { primaries: "bt709", transfer: "bt709", matrix: "bt709", range: "limited", bitDepth: 8 },
          },
          audio: {
            sampleRate: parsedAac57.sampleRate,
            channels: parsedAac57.channels,
            audioSpecificConfig: parsedAac57.audioSpecificConfig,
          },
        };

        // 1) faststart layout
        const faststartMux = new Mp4Muxer({ ...muxConfig57, layout: "faststart" });
        await faststartMux.spliceMp4VideoTrack(seg0Bytes);
        await faststartMux.spliceMp4VideoTrack(seg1Bytes);
        for (const aacFrame of parsedAac57.frames) await faststartMux.addAacAudioFrame(aacFrame);
        const faststartMp4 = await faststartMux.finalize();
        assert(faststartMp4 !== undefined && faststartMp4.byteLength > 16_000, "57b: faststart Mp4Muxer returned empty buffer");
        const faststartPath57 = join(tmpDownloadDir57, "client-faststart.mp4");
        await writeFile(faststartPath57, faststartMp4);

        // 2) streaming layout (random-access FileHandle sink: write + patch + close)
        const streamingPath57 = join(tmpDownloadDir57, "client-streaming.mp4");
        const streamFh = await open(streamingPath57, "w+");
        let streamCursor = 0;
        let patchCalls57 = 0;
        const streamingMux = new Mp4Muxer({
          ...muxConfig57,
          layout: "streaming",
          sink: {
            async write(chunk) {
              await streamFh.write(chunk, 0, chunk.byteLength, streamCursor);
              streamCursor += chunk.byteLength;
            },
            async patch(position, chunk) {
              patchCalls57 += 1;
              await streamFh.write(chunk, 0, chunk.byteLength, position);
            },
            async close() {
              await streamFh.close();
            },
          },
        });
        await streamingMux.spliceMp4VideoTrack(seg0Bytes);
        await streamingMux.spliceMp4VideoTrack(seg1Bytes);
        for (const aacFrame of parsedAac57.frames) await streamingMux.addAacAudioFrame(aacFrame);
        const streamRet = await streamingMux.finalize();
        assert(streamRet === undefined && patchCalls57 >= 1 && streamCursor > 16_000,
          `57b: streaming Mp4Muxer failed (patchCalls=${patchCalls57}, bytes=${streamCursor})`);

        // Verify BOTH muxed MP4 files with ffprobe + signalstats!
        for (const [label, mp4File] of [["faststart", faststartPath57], ["streaming", streamingPath57]]) {
          const probe = await probeMedia(mp4File);
          assert(Number(probe.video?.nb_read_frames) === 210
            && probe.video?.width === 1280
            && probe.video?.height === 720
            && probe.video?.codec_name === "h264"
            && probe.video?.color_space === "bt709"
            && probe.video?.color_primaries === "bt709"
            && probe.video?.color_transfer === "bt709"
            && probe.video?.color_range === "tv"
            && probe.audio?.codec_name === "aac"
            && Number(probe.audio?.sample_rate) === 48000
            && Number(probe.audio?.channels) === 2,
            `57b(${label}): unexpected muxed MP4 probe ${JSON.stringify(probe)}`);
          const stats = await probeSignalStats(mp4File);
          assert(stats.frameCount === 210 && stats.minYavg >= 18 && stats.maxYdif > 0.2,
            `57b(${label}): invalid muxed MP4 signalstats ${JSON.stringify(stats)}`);
        }

        // Release download session via HTTP DELETE -> stage & audioUrl must return 404
        const dlDelRes = await fetch(`${sessionBase57}api/delivery/client-download/${encodeURIComponent(dlPlan57.sessionId)}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${remoteToken57}` },
        });
        assert(dlDelRes.status === 204, `57b: DELETE client-download expected 204, got ${dlDelRes.status}`);
        const postReleaseAudio = await fetch(new URL(dlPlan57.audioUrl, remoteAddr57.origin));
        assert(postReleaseAudio.status === 404,
          `57b: expected 404 for audioUrl after DELETE release, got ${postReleaseAudio.status}`);

        // --- 57b2 (W5c Smart Render passthrough host-mp4 with B-frame ctts + Host AAC via Mp4Muxer) ---
        const base57Pass = createNleProject({ id: "case-57-pass", name: "57-pass", canvas: { width: 1280, height: 720 } });
        const proj57Pass = {
          ...base57Pass,
          compositions: [{
            ...base57Pass.compositions[0],
            picture: {
              ...base57Pass.compositions[0].picture,
              tracks: [{
                id: "v1", kind: "picture", enabled: true,
                items: [mediaItem("c57-pass", assets.classicAv, 0, 3, { frame: { width: 1280, height: 720, fit: "fill" } })],
              }],
            },
            audio: {
              tracks: [{ kind: "audio", id: "a1", enabled: true, items: [audioMediaItem("c57-pass-a", assets.classicAv, 0, 3)] }],
              buses: [],
              crossfades: [],
            },
          }],
        };
        await writeFile(join(projRoot, doc57Pass), serializeNleProject(proj57Pass), "utf8");
        const passDlSession57 = await remoteDelivery57.prepareClientDownload({
          document: doc57Pass,
          clientId: profile57.clientId,
          profile: {
            picture: {
              width: 1280, height: 720,
              frameRate: { numerator: 30, denominator: 1 },
              background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
              quality: "standard",
              format: "mp4",
            },
            audio: { sampleRate: 48000, channels: 2 },
          },
        });
        try {
          const passPlan = passDlSession57.plan;
          assert(passPlan.totalFrames === 90
            && passPlan.passthroughFrames === 90
            && passPlan.gpuFrames === 0
            && passPlan.stagePath === undefined
            && passPlan.segments.length === 1
            && passPlan.segments[0].kind === "host-mp4"
            && typeof passPlan.audioUrl === "string",
            `57b2: unexpected passthrough PictureClientDownloadPlan: ${JSON.stringify(passPlan)}`);
          const passMp4Resp = await fetch(new URL(passPlan.segments[0].url, remoteAddr57.origin));
          assert(passMp4Resp.ok, `57b2: fetch passthrough host-mp4 failed (${passMp4Resp.status})`);
          const passMp4Bytes = new Uint8Array(await passMp4Resp.arrayBuffer());
          const passAudioResp = await fetch(new URL(passPlan.audioUrl, remoteAddr57.origin));
          assert(passAudioResp.ok, `57b2: fetch passthrough AAC failed (${passAudioResp.status})`);
          const passAac = parseAdtsStream(new Uint8Array(await passAudioResp.arrayBuffer()));
          const passMux = new Mp4Muxer({
            video: {
              width: 1280, height: 720,
              frameRate: { numerator: 30, denominator: 1 },
              colorimetry: { primaries: "bt709", transfer: "bt709", matrix: "bt709", range: "limited", bitDepth: 8 },
            },
            audio: {
              sampleRate: passAac.sampleRate,
              channels: passAac.channels,
              audioSpecificConfig: passAac.audioSpecificConfig,
            },
            layout: "faststart",
          });
          await passMux.spliceMp4VideoTrack(passMp4Bytes);
          for (const frame of passAac.frames) await passMux.addAacAudioFrame(frame);
          const passFinalMp4 = await passMux.finalize();
          const passFinalPath = join(tmpDownloadDir57, "client-passthrough-bframes.mp4");
          await writeFile(passFinalPath, passFinalMp4);
          const passProbe = await probeMedia(passFinalPath);
          assert(Number(passProbe.video?.nb_read_frames) === 90
            && passProbe.video?.codec_name === "h264"
            && passProbe.video?.color_space === "bt709"
            && passProbe.video?.color_range === "tv"
            && passProbe.audio?.codec_name === "aac",
            `57b2: unexpected B-frame passthrough muxed MP4 probe ${JSON.stringify(passProbe)}`);
          const passStats = await probeSignalStats(passFinalPath);
          assert(passStats.frameCount === 90 && passStats.minYavg >= 18 && passStats.maxYdif > 0.2,
            `57b2: invalid B-frame passthrough muxed MP4 signalstats ${JSON.stringify(passStats)}`);
        } finally {
          await passDlSession57.close();
        }

        // --- 57c (W5a on-demand opfs.upload for Host/CLI delivery) ---
        // Segment 0 is STILL purely in client-opfs (0 host-disk segment files before delivery!).
        assert((await countMediaFilesRecursive(join(remoteCacheDir57, "render-segments"))) === 0,
          "57c: expected 0 host-disk files before Host/CLI delivery triggers opfs.upload");
        const hostExpObs57 = await awaitRemoteObs57(await remoteDelivery57.start({
          document: doc57Av,
          destination: "exports/57c-host-cli-opfs-materialize.mp4",
          profile: {
            picture: {
              width: 1280, height: 720,
              frameRate: { numerator: 30, denominator: 1 },
              background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
              quality: "standard",
            },
            audio: { sampleRate: 48000, channels: 2 },
          },
        }));
        assert(hostExpObs57.state === "complete", `57c: Host/CLI delivery failed: ${JSON.stringify(hostExpObs57)}`);
        const hostRes57 = hostExpObs57.result;
        assert((hostRes57.execution.timings?.cachedSegmentFrames ?? 0) === 60,
          `57c: expected 60 opfs-materialized cached frames, got ${JSON.stringify(hostRes57.execution.timings)}`);
        const probe57c = await probeMedia(hostRes57.resource.address);
        assert(Number(probe57c.video?.nb_read_frames) === 210 && probe57c.audio !== undefined
          && probe57c.video?.color_space === "bt709" && probe57c.video?.color_range === "tv",
          `57c: unexpected Host/CLI export probe ${JSON.stringify(probe57c)}`);
        const stats57c = await probeSignalStats(hostRes57.resource.address);
        assert(stats57c.frameCount === 210 && stats57c.minYavg >= 18 && stats57c.maxYdif > 0.2,
          `57c: invalid Host/CLI export signalstats ${JSON.stringify(stats57c)}`);

        // --- 57d (W5a disconnect eviction without split-brain) ---
        // Unmaterialized OPFS subtree entry MUST vanish on browser disconnect, while Host-materialized seg0 persists on host-disk!
        externalBrowser57.kill("SIGTERM");
        await waitForRemoteClient57(false, 10_000);
        const subtreeAfterDisconnect = await remoteRuntime57.segmentStore.lookupSubtree(scope57, shadowSig57a, {
          targetClientId: profile57.clientId,
        });
        assert(subtreeAfterDisconnect === undefined,
          `57d: expected unmaterialized client-opfs subtree to be evicted on disconnect, got ${JSON.stringify(subtreeAfterDisconnect)}`);
        const materializedSeg0 = await remoteRuntime57.segmentStore.lookup(scope57, seg0Plan57.signature);
        assert(materializedSeg0 !== undefined && materializedSeg0.location?.kind === "host-disk",
          `57d: expected Host-materialized seg0 to remain available on host-disk after disconnect, got ${JSON.stringify(materializedSeg0)}`);

        const c57WallMs = Math.round(performance.now() - c57T0);
        console.log(`  PASS 57-w5-opfs-cache-alpha-subtree-and-client-download | 57a(remoteVStackSub=opfs,hits=1,shadowG=${shadow57a[1]}) 57b(clientDl=60opfs+150gpu,passBf=90f,faststart+streaming=210f,aac=${parsedAac57.frames.length}f) 57c(opfsUpload=60f) 57d(disconnectEvict=ok) | ${(c57WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "57-w5-opfs-cache-alpha-subtree-and-client-download",
          frames: 426, wallMs: c57WallMs, fps: hostRes57.execution.throughputFps ?? 0,
          capture: hostRes57.execution.capture, encoder: "w5(opfs+vstack+mux)",
          decMode: hostRes57.execution.timings?.decoderMode ?? "-",
          decodeMs: hostRes57.execution.timings?.decodeMs ?? 0,
          renderMs: hostRes57.execution.timings?.renderMs ?? 0,
          encodeMs: hostRes57.execution.timings?.encodeMs ?? 0,
          resets: hostRes57.execution.timings?.decoderResets ?? 0,
          surf: hostRes57.execution.timings?.peakSurfaces ?? 0,
          leafRast: hostRes57.execution.timings?.leafRasterizations ?? 0,
          staticReuse: hostRes57.execution.timings?.staticReuseFrames ?? 0,
          minYavg: stats57c.minYavg, maxYdif: stats57c.maxYdif,
        });
      } finally {
        if (externalBrowser57 !== undefined && externalBrowser57.exitCode === null && externalBrowser57.signalCode === null) {
          externalBrowser57.kill("SIGKILL");
        }
        await nleLease57?.close().catch(() => undefined);
        await remoteProjLease57?.close().catch(() => undefined);
        remoteDelivery57.close();
        await remoteServer57.close().catch(() => undefined);
        await remoteApp57.close().catch(() => undefined);
        await remoteRuntime57.close().catch(() => undefined);
        await rm(join(projRoot, doc57Sub), { force: true });
        await rm(join(projRoot, doc57Av), { force: true });
        await rm(join(projRoot, doc57Pass), { force: true });
        await rm(externalProfileDir57, { recursive: true, force: true }).catch(() => undefined);
        await rm(tmpDownloadDir57, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    delivery.close();
    await lease.close();

    console.log("[5/5] Verifying ApplicationHost unregisterProject orphan cache cleanup...");
    const fakeProxyDir = join(cacheRoot, "media-proxies", reg.id);
    const fakeSegDir = join(cacheRoot, "render-segments", reg.id);
    const fakePreviewDir = join(cacheRoot, "picture-previews", reg.id);
    await mkdir(fakeProxyDir, { recursive: true });
    await mkdir(fakeSegDir, { recursive: true });
    await mkdir(fakePreviewDir, { recursive: true });
    await writeFile(join(fakeProxyDir, "proxy.mp4"), "x");
    await writeFile(join(fakeSegDir, "seg.mp4"), "x");
    await writeFile(join(fakePreviewDir, "thumb.png"), "x");
    await app.unregisterProject(reg.id);
    const proxyExists = await stat(fakeProxyDir).then(() => true, () => false);
    const segExists = await stat(fakeSegDir).then(() => true, () => false);
    const previewExists = await stat(fakePreviewDir).then(() => true, () => false);
    assert(!proxyExists && !segExists && !previewExists,
      `Orphan caches survived unregisterProject (proxy=${proxyExists}, seg=${segExists}, preview=${previewExists})`);

    // Format summary table (console + optional GitHub Actions Step Summary)
    const header = "| Case | Frames | Wall | FPS | Encoder | Dec | decMs | rndMs | encMs | Resets | Surf | LeafRast | Static |";
    const sep = "| --- | ---: | ---: | ---: | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";
    const rows = results.map(r =>
      `| ${r.name} | ${r.frames} | ${(r.wallMs / 1000).toFixed(2)}s | ${r.fps} | ${r.encoder} | ${r.decMode} | ${r.decodeMs} | ${r.renderMs} | ${r.encodeMs} | ${r.resets} | ${r.surf} | ${r.leafRast} | ${r.staticReuse} |`,
    );
    const finalWarmStats = renderRuntime.warmWorkerStats();
    const markdown = [
      `### Hypit Render Matrix (${process.platform}/${process.arch}) — Warm Worker: ${finalWarmStats.launches} launch, ${finalWarmStats.reuses} reuses`,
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
    console.log(isFiltered
      ? `ALL ${results.length} SELECTED RENDER VERIFICATION CASE(S) PASSED!`
      : `ALL ${results.length} ORTHOGONAL RENDER VERIFICATION CASES PASSED!`);
  } finally {
    await app.close();
    await renderRuntime.close();
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
