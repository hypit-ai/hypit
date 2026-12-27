#!/usr/bin/env node
/**
 * End-to-end black-box audiovisual render verification matrix.
 *
 * Synthesizes minimal temporary media on demand with FFmpeg, executes real Hypit production
 * delivery paths (`ApplicationHost` -> `ProjectHost` -> `NleDeliveryService` -> `LocalRenderRuntime`),
 * and asserts:
 *   1. Observable output media facts (exact frame count, dimensions, BT.709 color metadata, audio presence,
 *      non-black moving pixels, and three-way Preview vs Export vs FFmpeg Reference Oracle pixel parity).
 *   2. Deterministic runtime workload invariants (decoderMode, decoderResets, bounded peakSurfaces,
 *      leafRasterizations, warmWorker single-launch reuse, remux/transcode cache, Smart Render passthrough,
 *      single-worker warm reuse, remote/loopback Studio Worker OPFS bridge, multi-track loop reuse,
 *      block-window reverse decoding, and project unregister cache cleanup).
 *
 * Flags:
 *   --require-hw        Fail if hardware GPU/encoder/decoder acceleration is not active (for real GPU machines/runners).
 *   --case <filter>     Run only matching case(s) (repeatable or comma-separated; matches case number prefix, id, or substring).
 *   --list              Print all selectable case IDs and exit without running FFmpeg or Chromium.
 */
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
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
  { id: "02-mkv-ts-remux", media: ["mkv", "ts"] },
  { id: "03-dual-gpu-ops", media: ["classicAv", "fmp4", "fmp460"] },
  { id: "04-transcode-60fps-resize", media: ["mpeg4Mov"] },
  { id: "05-official-components", media: ["fmp4", "overlayPng"] },
  { id: "06-av-sep-bus-nested", media: ["classicAv"] },
  { id: "07-audio-only-and-stems", media: ["classicAv"] },
  { id: "08-alpha-overlay", media: ["classicAv"] },
  { id: "09-reference-oracle-color-geometry", media: ["oracle"] },
  { id: "10-smart-render-and-cache-splice", media: ["classicAv"] },
  { id: "11-component-client-bundle-scene" },
  { id: "12-remote-studio-worker", media: ["classicAv"] },
  { id: "13-multitrack-loop-and-reverse", media: ["fmp4", "classicAv"] },
  { id: "14-r1-render-truth-contracts", media: ["classicAv", "r2HighFps"] },
  { id: "15-r2-spacetime-optical-flow", media: ["r2Flow", "r2HighFps"] },
  { id: "16-r30a-slotless-sample-instant", media: ["r2Flow", "r2HighFps", "overlayPng"] },
  { id: "17-r30b-media-bigint-ticks" },
  { id: "18-r30c-temporal-span-and-studio-clock" },
  { id: "19-r31a-orthogonal-shader-primitives", media: ["r2Flow"] },
  { id: "20-r31b-compute-and-feedback", media: ["r2Flow"] },
  { id: "21-r31c-aov-morph-and-bokeh", media: ["r2Flow"] },
  { id: "22-r35-architecture-closure-regressions", media: ["r2Flow"] },
  { id: "23-r40-display-transform-dither-and-grade-anim" },
  { id: "24-r41-true-10bit-readback-and-masters" },
  { id: "25-r42-non-destructive-10bit-hdr-log-ingest" },
  { id: "26-r43-linear-bloom-halation-dispersion" },
  { id: "27-r45-batch1-p0-regressions" },
  { id: "28-r45-batch2-single-truth-and-3d-continuity" },
  { id: "29-r45-batch3-sequential-ledger-and-dag" },
  { id: "30-r45-batch4-linear-container-and-declarative-ops" },
  { id: "31-r45-closure-invariants" },
  { id: "32-m1c-unified-pack-shelf-asset-protocol" },
  { id: "33-r46a-color-data-and-optics-hardening" },
  { id: "34-r46-compositor-audio-and-bframe-smart-render" },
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
      throw new Error(`Missing value after ${arg}. Example: --case 09 or --case 01,09,12`);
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

function matchesCaseToken(entry, rawToken) {
  const token = rawToken.toLowerCase();
  const name = entry.id.toLowerCase();
  const numTag = /^0*(\d+)([a-z]?)$/u.exec(token);
  if (numTag !== null) {
    const [, digits, suffix] = numTag;
    const m = /^0*(\d+)([a-z]?)(?=-|$)/u.exec(name);
    return m !== null && m[1] === digits && (suffix === "" || m[2] === suffix);
  }
  return name.includes(token);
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
  console.log(`[filter] Selected ${selectedCases.size} case(s): ${[...selectedCases].join(", ")}`);
}

const selectedMedia = new Set();
for (const id of selectedCases) {
  for (const key of catalogById.get(id)?.media ?? []) {
    selectedMedia.add(key);
  }
}
const shouldRun = (id) => selectedCases.has(id);
const needsMedia = (key) => selectedMedia.has(key);

function assert(condition, message) {
  if (!condition) throw new Error(`INVARIANT FAILED: ${message}`);
}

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
const { PackNotInstalledError } = await import(pathToFileURL(join(repoRoot, "packages/application/dist/index.js")).href);
const { openNodeApplicationPacks } = await import(pathToFileURL(join(repoRoot, "packages/application/dist/node/index.js")).href);
const {
  assertPictureAnimatedParams,
  assertPictureShaderProgram,
  assertPictureTemporalOffset,
  assertPictureTemporalProgram,
  assertPictureTemporalSpan,
  collectFrameTemporalFootprint,
  computeContactSheetGeometry,
  DEFAULT_MOTION_AOV_DIRECTION,
  DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  diffPictureProgramState,
  extractMp4H264Track,
  Mp4Muxer,
  PictureCompilation,
  pictureElementId,
} = await import(pathToFileURL(join(repoRoot, "packages/picture-program/dist/index.js")).href);
const { preimageTemporalMap, rational, sealLocalTemporalDomain, sealTemporalMap } = await import(pathToFileURL(join(repoRoot, "packages/temporal/dist/algebra.js")).href);
const { NleCompilationCache, openNleDeliveryService, prepareNleCompilation, projectRenderCacheScope } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { openNleStudioProductSession } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/host.js")).href);
const { nleStudioNodeProductAdapter } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/node-adapter.js")).href);
const { applyNleTransaction, compileNleAnimatedTrack, createNleProject, evaluateNleAnimatedTrack, readNleProject, serializeNleProject, sliceNleAnimatedTrack, snapshotNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const {
  chromiumGpuLaunchArgs,
  createRenderStageRegistry,
  NO_RENDER_CLIENT_CONNECTED_CODE,
  openLocalRenderRuntime,
  REMOTE_RAW_RGBA_DISALLOWED_CODE,
  resolveDefaultChromiumPath,
} = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);
const { previewCanvas } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/programme.js")).href);
const { parseMediaContainerIndex } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/media/probe.js")).href);
const { verifyMediaInspection } = await import(pathToFileURL(join(repoRoot, "packages/media/dist/index.js")).href);
const { editStyle: editCaptionStyle } = await import(pathToFileURL(join(repoRoot, "packages/text-fine/dist/caption/style-inspector.js")).href);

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
    hasLibvpxVp9: /\blibvpx-vp9\b/u.test(stdout),
  };
}

async function probeMedia(file) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-count_frames",
    "-show_entries", "stream=codec_type,codec_name,profile,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,color_primaries,color_transfer,color_space,color_range,sample_rate,channels,duration,start_time:stream_tags=alpha_mode",
    "-of", "json", file,
  ], { timeout: 45_000, maxBuffer: 4 * 1024 * 1024 });
  const parsed = JSON.parse(stdout);
  const video = parsed.streams.find(s => s.codec_type === "video");
  const audio = parsed.streams.find(s => s.codec_type === "audio");
  return { video, audio };
}

function isValidBt709ColorRange(colorRange, hardwareEncoder = false) {
  return colorRange === "tv" || (hardwareEncoder === true && colorRange === "pc");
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

async function probeSignalStats(file) {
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

async function decodeAudioF32Mono(file, sampleRate = 48000) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-ac", "1", "-ar", String(sampleRate),
    "-f", "f32le", "pipe:1",
  ], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
}

async function decodeFrameRgb24(file, frameIndex, extraVf) {
  const vf = extraVf ? `${extraVf},select=eq(n\\,${frameIndex})` : `select=eq(n\\,${frameIndex})`;
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-vf", vf,
    "-fps_mode", "passthrough", "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  return stdout;
}

function computeRgbPsnr(a, b) {
  assert(a.length === b.length && a.length > 0, `RGB buffer length mismatch (${a.length} vs ${b.length})`);
  let mse = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = a[i] - b[i];
    mse += d * d;
  }
  mse /= a.length;
  return mse === 0 ? 99.99 : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2));
}

function meanAbsRgbDiff(a, b) {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / Math.max(1, n);
}

const results = [];
function recordCaseResult(name, wallMs, detail = {}) {
  results.push({
    name,
    frames: detail.frames ?? 0,
    wallMs,
    fps: detail.fps ?? 0,
    capture: detail.capture ?? "verify",
    encoder: detail.encoder ?? "verify",
    decMode: detail.decMode ?? "-",
    decodeMs: detail.decodeMs ?? 0,
    renderMs: detail.renderMs ?? 0,
    encodeMs: detail.encodeMs ?? 0,
    resets: detail.resets ?? 0,
    surf: detail.surf ?? 0,
    leafRast: detail.leafRast ?? 0,
    staticReuse: detail.staticReuse ?? 0,
  });
}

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
  const mpeg4MovPath = join(mediaDir, "mpeg4-60fps.mov");
  const overlayPngPath = join(mediaDir, "badge-alpha.png");
  const oracleRot90Path = join(mediaDir, "oracle-rot90.mp4");
  const oracleSar43Path = join(mediaDir, "oracle-sar43.mp4");
  const oracleColrBt601Path = join(mediaDir, "oracle-colr-bt601.mp4");
  const oracleFullRangePcPath = join(mediaDir, "oracle-fullrange-pc.mp4");
  const r2MovingBoxPath = join(mediaDir, "r2-moving-box.mp4");
  const r2FastBarsPath = join(mediaDir, "r2-fast-bars.mp4");
  const r2HighFps120Path = join(mediaDir, "r2-highfps-120.mp4");
  const r2Bars24Path = join(mediaDir, "r2-bars-24.mp4");
  const r2OpposingPath = join(mediaDir, "r2-opposing-fast.mp4");
  const r2FlashDarkCutPath = join(mediaDir, "r2-flash-dark-cut.mp4");

  const synthJobs = [];
  if (needsMedia("classicAv")) {
    // Classic MP4 (moov-at-end, -bf 2, -g 60) + 48kHz stereo audio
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
    // Fragmented MP4 (empty_moov + default_base_moof, -bf 3)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-g", "60",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      fmp4Path,
    ]));
  }
  if (needsMedia("fmp460")) {
    // 60fps Fragmented MP4
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=60:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "120",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      fmp460Path,
    ]));
  }
  if (needsMedia("mkv")) {
    // MKV (H.264 B-frames -> lossless remux cache)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      mkvPath,
    ]));
  }
  if (needsMedia("ts")) {
    // MPEG-TS (H.264 -> lossless remux cache)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "30",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-f", "mpegts",
      tsPath,
    ]));
  }
  if (needsMedia("mpeg4Mov")) {
    // Non-WebCodecs MPEG-4 (.mov, 60fps -> cached Tier A H.264 MP4 transcode)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=60:d=1",
      "-c:v", "mpeg4", "-q:v", "4", "-pix_fmt", "yuv420p",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      mpeg4MovPath,
    ]));
  }
  if (needsMedia("overlayPng")) {
    // Transparent PNG still overlay
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x22cc88@0.85:s=240x80:d=1",
      "-frames:v", "1", "-pix_fmt", "rgba",
      overlayPngPath,
    ]));
  }
  if (needsMedia("oracle")) {
    // Reference Oracle synthetic streams (exact sRGB patches + 90deg tkhd rotation + SAR 4:3 + colr BT.601 + Full-Range PC)
    synthJobs.push((async () => {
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
  if (needsMedia("r2Flow")) {
    synthJobs.push((async () => {
      // 15a/15b: 320x180 30fps (30f): frames 0..19 have a 48x48 textured bright box moving +12px/frame
      // horizontally over a dark slate background; frames 20..29 hard-cut to warm orange.
      const w = 320;
      const h = 180;
      const boxRaw = join(mediaDir, "r2-moving-box.rgb");
      const boxFrames = 30;
      const boxBuf = Buffer.alloc(boxFrames * w * h * 3);
      for (let f = 0; f < boxFrames; f += 1) {
        const base = f * w * h * 3;
        if (f < 20) {
          const cx = 44 + 12 * f;
          const cy = 90;
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const off = base + (y * w + x) * 3;
              const dx = x - cx;
              const dy = y - cy;
              if (Math.abs(dx) < 24 && Math.abs(dy) < 24) {
                if (Math.abs(dx) < 11 && Math.abs(dy) < 11) {
                  boxBuf[off] = 250; boxBuf[off + 1] = 212; boxBuf[off + 2] = 64;
                } else {
                  boxBuf[off] = 240; boxBuf[off + 1] = 246; boxBuf[off + 2] = 250;
                }
              } else {
                boxBuf[off] = 24; boxBuf[off + 1] = 34; boxBuf[off + 2] = 52;
              }
            }
          }
        } else {
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const off = base + (y * w + x) * 3;
              if (x >= 200 && x < 280 && y >= 100 && y < 156) {
                boxBuf[off] = 24; boxBuf[off + 1] = 64; boxBuf[off + 2] = 88;
              } else {
                boxBuf[off] = 224; boxBuf[off + 1] = 122; boxBuf[off + 2] = 42;
              }
            }
          }
        }
      }
      await writeFile(boxRaw, boxBuf);
      await ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "30", "-i", boxRaw,
        "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-movflags", "+faststart", r2MovingBoxPath,
      ]);

      // 15c/15g: 320x180 30fps (60f, -bf 2): bright 10px vertical bar moving +4px/frame for 4x forward & -4x reverse shutter fusion.
      const barsRaw = join(mediaDir, "r2-fast-bars.rgb");
      const barsFrames = 60;
      const barsBuf = Buffer.alloc(barsFrames * w * h * 3);
      for (let f = 0; f < barsFrames; f += 1) {
        const base = f * w * h * 3;
        const x0 = 20 + 4 * f;
        const x1 = x0 + 10;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const off = base + (y * w + x) * 3;
            if (x >= x0 && x < x1 && y >= 24 && y < 156) {
              barsBuf[off] = 242; barsBuf[off + 1] = 246; barsBuf[off + 2] = 250;
            } else {
              barsBuf[off] = 24; barsBuf[off + 1] = 34; barsBuf[off + 2] = 52;
            }
          }
        }
      }
      await writeFile(barsRaw, barsBuf);
      await ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "30", "-i", barsRaw,
        "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "2",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-movflags", "+faststart", r2FastBarsPath,
      ]);

      // 15f: 320x180 24fps (24f): bright 10px vertical bar jumping +12px/frame for 24->30fps shutter centering check.
      const bars24Raw = join(mediaDir, "r2-bars-24.rgb");
      const bars24Frames = 24;
      const bars24Buf = Buffer.alloc(bars24Frames * w * h * 3);
      for (let f = 0; f < bars24Frames; f += 1) {
        const base = f * w * h * 3;
        const x0 = 16 + 12 * f;
        const x1 = x0 + 10;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const off = base + (y * w + x) * 3;
            if (x >= x0 && x < x1 && y >= 24 && y < 156) {
              bars24Buf[off] = 244; bars24Buf[off + 1] = 246; bars24Buf[off + 2] = 250;
            } else {
              bars24Buf[off] = 24; bars24Buf[off + 1] = 34; bars24Buf[off + 2] = 52;
            }
          }
        }
      }
      await writeFile(bars24Raw, bars24Buf);
      await ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "24", "-i", bars24Raw,
        "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "24", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-movflags", "+faststart", r2Bars24Path,
      ]);

      // 15i/15l: 320x180 30fps (12f): opposing fast textured red (+48px/f = 15% width) & blue (-48px/f) boxes
      // separated by only 2px vertically (sharing tile row 5) and passing horizontally at f=2..3.
      const oppRaw = join(mediaDir, "r2-opposing-fast.rgb");
      const oppFrames = 12;
      const oppBuf = Buffer.alloc(oppFrames * w * h * 3);
      for (let f = 0; f < oppFrames; f += 1) {
        const base = f * w * h * 3;
        const step = Math.min(f, 5);
        const redCx = 42 + 48 * step;
        const blueCx = 278 - 48 * step;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const off = base + (y * w + x) * 3;
            const inRed = Math.abs(x - redCx) < 18 && y >= 52 && y < 88;
            const inBlue = Math.abs(x - blueCx) < 18 && y >= 90 && y < 126;
            if (inRed) {
              const stripe = ((x - redCx + 18) % 6) < 3;
              oppBuf[off] = stripe ? 242 : 205; oppBuf[off + 1] = stripe ? 44 : 26; oppBuf[off + 2] = stripe ? 38 : 24;
            } else if (inBlue) {
              const stripe = ((x - blueCx + 18) % 6) < 3;
              oppBuf[off] = stripe ? 32 : 20; oppBuf[off + 1] = stripe ? 105 : 78; oppBuf[off + 2] = stripe ? 244 : 205;
            } else {
              oppBuf[off] = 22; oppBuf[off + 1] = 28; oppBuf[off + 2] = 40;
            }
          }
        }
      }
      await writeFile(oppRaw, oppBuf);
      await ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "30", "-i", oppRaw,
        "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "12", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-movflags", "+faststart", r2OpposingPath,
      ]);

      // 15j: 320x180 30fps (16f): frames 0..5 moving box (+20px/f) with global brightness flash (+70 RGB) on frame 3;
      // frames 8..11 dark low-luma scene A -> frames 12..15 dark low-luma scene B (hard cut at 11->12).
      const fdRaw = join(mediaDir, "r2-flash-dark-cut.rgb");
      const fdFrames = 16;
      const fdBuf = Buffer.alloc(fdFrames * w * h * 3);
      for (let f = 0; f < fdFrames; f += 1) {
        const base = f * w * h * 3;
        if (f < 8) {
          const step = Math.min(f, 5);
          const cx = 60 + 20 * step;
          const cy = 90;
          const flash = f === 3 ? 70 : 0;
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const off = base + (y * w + x) * 3;
              const dx = x - cx;
              const dy = y - cy;
              let r = 24, g = 34, b = 52;
              if (Math.abs(dx) < 24 && Math.abs(dy) < 24) {
                if (Math.abs(dx) < 11 && Math.abs(dy) < 11) { r = 185; g = 160; b = 54; }
                else { r = 175; g = 180; b = 184; }
              }
              fdBuf[off] = Math.min(255, r + flash);
              fdBuf[off + 1] = Math.min(255, g + flash);
              fdBuf[off + 2] = Math.min(255, b + flash);
            }
          }
        } else if (f < 12) {
          // Dark scene A (very low luma ~0.13)
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const off = base + (y * w + x) * 3;
              if (x >= 20 && x < 124 && y >= 20 && y < 160) {
                const pat = ((x + y) & 8) === 0;
                fdBuf[off] = pat ? 52 : 40; fdBuf[off + 1] = pat ? 62 : 48; fdBuf[off + 2] = pat ? 76 : 62;
              } else {
                fdBuf[off] = 14; fdBuf[off + 1] = 18; fdBuf[off + 2] = 26;
              }
            }
          }
        } else {
          // Dark scene B (very low luma ~0.12, orthogonal layout)
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const off = base + (y * w + x) * 3;
              if (x >= 176 && x < 300 && y >= 96 && y < 162) {
                const pat = ((x * 2 + y) & 8) === 0;
                fdBuf[off] = pat ? 72 : 56; fdBuf[off + 1] = pat ? 52 : 40; fdBuf[off + 2] = pat ? 42 : 32;
              } else {
                fdBuf[off] = 18; fdBuf[off + 1] = 16; fdBuf[off + 2] = 14;
              }
            }
          }
        }
      }
      await writeFile(fdRaw, fdBuf);
      await ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "30", "-i", fdRaw,
        "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "16", "-bf", "0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-movflags", "+faststart", r2FlashDarkCutPath,
      ]);
    })());
  }
  if (needsMedia("r2HighFps")) {
    synthJobs.push((async () => {
      // 14c/15e/15h: 320x180 120fps (60f = 0.5s, -bf 2): bright 8px vertical bar moving +3px per 120fps frame.
      const w = 320;
      const h = 180;
      const raw = join(mediaDir, "r2-highfps-120.rgb");
      const frames = 60;
      const buf = Buffer.alloc(frames * w * h * 3);
      for (let f = 0; f < frames; f += 1) {
        const base = f * w * h * 3;
        const x0 = 20 + 3 * f;
        const x1 = x0 + 8;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const off = base + (y * w + x) * 3;
            if (x >= x0 && x < x1 && y >= 24 && y < 156) {
              buf[off] = 244; buf[off + 1] = 246; buf[off + 2] = 250;
            } else {
              buf[off] = 24; buf[off + 1] = 34; buf[off + 2] = 52;
            }
          }
        }
      }
      await writeFile(raw, buf);
      await ffmpeg([
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "120", "-i", raw,
        "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
        "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "60", "-bf", "2",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-movflags", "+faststart", r2HighFps120Path,
      ]);
    })());
  }
  await Promise.all(synthJobs);

  console.log("[2/5] Opening ApplicationHost & ProjectHost...");
  const renderRuntime = openLocalRenderRuntime({ cacheRoot });
  const app = openNodeHypitApplication({ dataRoot, cacheRoot, renderRuntime });

  const projRoot = join(workDir, "project");
  const reg = await app.createProject({ root: projRoot, name: "VerifyRenderMatrix" });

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
      "@hypit/ranking-board": "1.0.0",
    },
  }, null, 2));

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;

  // Adopt core `hypit` Pack components into `<project>/components/packs/hypit/` through the pure-local batch Pack flow.
  await app.packs.adopt({
    project: host,
    items: ["text-fine", "picture-elements", "color-fine", "motion-fine", "audio-fine"].map(slug => ({
      kind: "component",
      packId: "hypit",
      slug,
    })),
  });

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
      mpeg4Mov: needsMedia("mpeg4Mov") ? await adopt(mpeg4MovPath, "video/quicktime") : undefined,
      overlayPng: needsMedia("overlayPng") ? await adopt(overlayPngPath, "image/png") : undefined,
      oracleRot90: needsMedia("oracle") ? await adopt(oracleRot90Path, "video/mp4") : undefined,
      oracleSar43: needsMedia("oracle") ? await adopt(oracleSar43Path, "video/mp4") : undefined,
      oracleColrBt601: needsMedia("oracle") ? await adopt(oracleColrBt601Path, "video/mp4") : undefined,
      oracleFullRangePc: needsMedia("oracle") ? await adopt(oracleFullRangePcPath, "video/mp4") : undefined,
      r2MovingBox: needsMedia("r2Flow") ? await adopt(r2MovingBoxPath, "video/mp4") : undefined,
      r2FastBars: needsMedia("r2Flow") ? await adopt(r2FastBarsPath, "video/mp4") : undefined,
      r2HighFps120: needsMedia("r2HighFps") ? await adopt(r2HighFps120Path, "video/mp4") : undefined,
      r2Bars24: needsMedia("r2Flow") ? await adopt(r2Bars24Path, "video/mp4") : undefined,
      r2Opposing: needsMedia("r2Flow") ? await adopt(r2OpposingPath, "video/mp4") : undefined,
      r2FlashDarkCut: needsMedia("r2Flow") ? await adopt(r2FlashDarkCutPath, "video/mp4") : undefined,
    };

    const delivery = openNleDeliveryService({ host, executor: renderRuntime.video });

    async function awaitDeliveryObservation(handle, label) {
      while (true) {
        const obs = delivery.observe(handle);
        if (obs.state !== "queued" && obs.state !== "running") {
          if (obs.state !== "complete") {
            throw new Error(`Case "${label}" failed (${obs.state}): ${obs.diagnostic ?? "unknown"}`);
          }
          return obs;
        }
        await new Promise(r => setTimeout(r, 60));
      }
    }

    async function awaitDelivery(handle, label) {
      return (await awaitDeliveryObservation(handle, label)).result;
    }

    async function runExportCase({
      name,
      pictureTracks = [],
      transitions = [],
      audioTracks = [],
      audioBuses = [],
      crossfades = [],
      groups = [],
      extraCompositions = [],
      width = 1280,
      height = 720,
      fps = 30,
      frameRate,
      colorSpace,
      withAudio = false,
      smartRender,
      range,
      expectedFrames,
      expectAudio = false,
      expectMoving = true,
      minYavg = 18,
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
          id: project.compositions[0].id,
          name: project.compositions[0].name,
          picture: {
            canvas: { width, height },
            ...(colorSpace === undefined ? {} : { colorSpace }),
            tracks: pictureTracks,
            transitions,
          },
          audio: { tracks: audioTracks, buses: audioBuses, crossfades },
          groups,
        }, ...extraCompositions],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(updated), "utf8");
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
            frameRate: frameRate ?? { numerator: fps, denominator: 1 },
            background: "#101418",
            quality: "standard",
            ...(smartRender === undefined ? {} : { smartRender }),
          },
          ...(withAudio ? { audio: { sampleRate: 48000, channels: 2 } } : {}),
        },
      });
      const obs = await awaitDeliveryObservation(handle, name);
      const res = obs.result;
      const wallMs = Math.round(performance.now() - startedAt);
      const outPath = res.resource.address;
      const probed = await probeMedia(outPath);
      const pixels = await probeSignalStats(outPath);
      const exec = res.execution;

      assert(probed.video !== undefined, `${name}: missing video stream`);
      assert(probed.video.width === width && probed.video.height === height,
        `${name}: expected ${width}x${height}, got ${probed.video.width}x${probed.video.height}`);
      assert(Number(probed.video.nb_read_frames) === expectedFrames,
        `${name}: expected ${expectedFrames} frames, got ${probed.video.nb_read_frames}`);
      assert(probed.video.color_space === "bt709" && isValidBt709ColorRange(probed.video.color_range, exec.hardwareEncoder),
        `${name}: expected bt709 color metadata, got ${probed.video.color_space}/${probed.video.color_range}`);
      if (expectAudio) {
        assert(probed.audio !== undefined && Number(probed.audio.sample_rate) === 48000,
          `${name}: expected 48kHz audio stream, got ${JSON.stringify(probed.audio)}`);
      }
      assert(pixels.frameCount === expectedFrames, `${name}: signalstats frame count mismatch (${pixels.frameCount} vs ${expectedFrames})`);
      assert(pixels.minYavg >= minYavg, `${name}: detected black frame (minYavg=${pixels.minYavg} < ${minYavg})`);
      if (expectMoving) {
        assert(pixels.maxYdif > 0.2, `${name}: video appears frozen (maxYdif=${pixels.maxYdif})`);
      }

      if (requireHw && exec.capture !== "stream-copy") {
        assert(exec.hardwareGpu === true, `${name}: --require-hw set but hardwareGpu=${exec.hardwareGpu}`);
        assert(exec.hardwareEncoder === true, `${name}: --require-hw set but hardwareEncoder=${exec.hardwareEncoder}`);
      }
      await check?.({ exec, probed, pixels, wallMs, outPath, warnings: obs.warnings });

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
      });
      return { exec, probed, pixels, wallMs };
    }

    const fullFrame = (w = 1280, h = 720) => ({ width: w, height: h, fit: "contain" });
    const mediaItem = (id, assetPath, startSec, durSec, opts = {}) => ({
      id,
      kind: "present",
      source: "media",
      asset: { path: assetPath },
      start: typeof startSec === "number" ? sec(startSec) : startSec,
      duration: typeof durSec === "number" ? sec(durSec) : durSec,
      enabled: true,
      sourceTime: opts.sourceTime ?? linearMap(
        typeof durSec === "number" ? durSec : Number(durSec.ticks),
        typeof durSec === "number" ? 1 : durSec.timeBase.denominator,
        opts.sourceStart ?? 0,
        1,
        opts.rateNum ?? 1,
        opts.rateDen ?? 1,
      ),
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
      start: typeof startSec === "number" ? sec(startSec) : startSec,
      duration: typeof durSec === "number" ? sec(durSec) : durSec,
      enabled: true,
      sourceTime: opts.sourceTime ?? linearMap(
        typeof durSec === "number" ? durSec : Number(durSec.ticks),
        typeof durSec === "number" ? 1 : durSec.timeBase.denominator,
        opts.sourceStart ?? 0,
        1,
        opts.rateNum ?? 1,
        opts.rateDen ?? 1,
      ),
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
      if ((exec.hardwareEncoder || requireHw) && !opts.allowSwDecode) {
        assert(t.decoderMode === "hw", `${name}: expected hw decode with hardware video codec engine, got ${t.decoderMode}`);
      }
    };

    console.log("[4/5] Running orthogonal black-box render verification matrix...");

    // -------------------------------------------------------------------------
    // 01: Classic MP4 (-bf 2) with separated Picture + Audio tracks, linked <group>, clip fade & track gain
    // -------------------------------------------------------------------------
    if (shouldRun("01-classic-mp4-av")) await runExportCase({
      name: "01-classic-mp4-av",
      expectedFrames: 60,
      withAudio: true,
      expectAudio: true,
      smartRender: false,
      pictureTracks: [
        {
          id: "v1",
          kind: "picture",
          enabled: true,
          items: [mediaItem("c1-v", assets.classicAv, 0, 2)],
        },
      ],
      audioTracks: [
        {
          kind: "audio", id: "a1",
          enabled: true,
          processes: [
            { id: "at1", operator: { package: "@hypit/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -2 } },
          ],
          items: [audioMediaItem("c1-a", assets.classicAv, 0, 2, {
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

    // -------------------------------------------------------------------------
    // 02: MKV + MPEG-TS lossless remux into WebCodecs-friendly cached MP4
    // -------------------------------------------------------------------------
    const remuxDir = join(cacheRoot, "render-remux");
    if (shouldRun("02-mkv-ts-remux")) await runExportCase({
      name: "02-mkv-ts-remux",
      width: 640,
      height: 360,
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("c2a", assets.mkv, 0, 1, { width: 640, height: 360 }),
          mediaItem("c2b", assets.ts, 1, 1, { width: 640, height: 360 }),
        ],
      }],
      check: async ({ exec }) => {
        enforceWebCodecsDecode("02-mkv-ts-remux", exec);
        const remuxFiles = await readdir(remuxDir).catch(() => []);
        assert(remuxFiles.length >= 2, `02-mkv-ts-remux: expected >=2 cached remux files (mkv+ts), got ${remuxFiles.length}`);
      },
    });

    // -------------------------------------------------------------------------
    // 03: Dual-track video (classicAv + fMP4 -bf 3 + 60fps fMP4 PIP) + dissolve transition + shaders + color grade
    // -------------------------------------------------------------------------
    if (shouldRun("03-dual-gpu-ops")) await runExportCase({
      name: "03-dual-gpu-ops",
      width: 640,
      height: 360,
      expectedFrames: 30,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("c3a", assets.classicAv, sec(0), sec(1, 2), { width: 640, height: 360 }),
            mediaItem("c3b", assets.fmp4, sec(1, 2), sec(1, 2), { width: 640, height: 360 }),
          ],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [
            mediaItem("c3pip", assets.fmp460, 0, 1, {
              frame: { width: 190, height: 107, fit: "cover" }, transform: { x: 430, y: 20 },
              blendMode: "normal",
              processes: [
                { id: "sh1", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 12 } },
                { id: "sh2", operator: { package: "@hypit/motion-fine", symbol: "shadow" }, enabled: true, parameters: { offsetX: 6, offsetY: 8, blur: 12, opacity: 45, color: "#000000" } },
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
            duration: sec(1),
            enabled: true,
            processes: [{
              id: "c3-grade",
              operator: { package: "@hypit/color-fine", symbol: "grade" },
              enabled: true,
              parameters: {
                grade: {
                  exposure: 0.15,
                  contrast: 0.12,
                  saturation: 0.15,
                  temperature: 0.05,
                },
              },
            }],
          }],
        },
      ],
      transitions: [{
        id: "tr1",
        outgoing: "c3a",
        incoming: "c3b",
        duration: sec(1, 5),
        operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
        parameters: {},
      }],
      check: ({ exec }) => enforceWebCodecsDecode("03-dual-gpu-ops", exec),
    });

    // -------------------------------------------------------------------------
    // 04: Non-WebCodecs MPEG-4 (.mov 60->30fps -> cached Tier A MP4) + warm worker canvas resize
    // -------------------------------------------------------------------------
    if (shouldRun("04-transcode-60fps-resize")) await runExportCase({
      name: "04-transcode-60fps-resize",
      width: 640,
      height: 360,
      expectedFrames: 30,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [mediaItem("c4", assets.mpeg4Mov, 0, 1, { width: 640, height: 360 })],
      }],
      check: ({ exec }) => {
        assert(exec.capture === "webcodecs", `04-transcode-60fps-resize: expected webcodecs capture, got ${exec.capture}`);
        assert(exec.fallbackReason === undefined, `04-transcode-60fps-resize: unexpected fallback ${exec.fallbackReason}`);
        assert((exec.timings?.decoderResets ?? 0) === 0, `04-transcode-60fps-resize: unexpected decoderResets=${exec.timings?.decoderResets}`);
        assert(exec.timings?.decoderMode && exec.timings.decoderMode !== "none",
          `04-transcode-60fps-resize: expected WebCodecs decode of Tier A transcoded MP4, got decoderMode=${exec.timings?.decoderMode}`);
      },
    });

    // -------------------------------------------------------------------------
    // 05: Official components (SVG @hypit/picture-elements + @hypit/text-fine + @hypit/ranking-board + alpha PNG)
    //     overlaid on moving fMP4 video -> assert static canvas leaves cache
    // -------------------------------------------------------------------------
    if (shouldRun("05-official-components")) await runExportCase({
      name: "05-official-components",
      expectedFrames: 30,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [mediaItem("c5v", assets.fmp4, 0, 1)],
        },
        {
          id: "img1", kind: "picture", enabled: true,
          items: [mediaItem("c5png", assets.overlayPng, 0, 1, {
            frame: { width: 240, height: 80, fit: "contain" }, transform: { x: 40, y: 40 },
          })],
        },
        {
          id: "stk1", kind: "picture", enabled: true,
          items: [{
            id: "logo1", kind: "present", source: "component",
            component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
            picture: { frame: { width: 300, height: 95, fit: "contain" }, transform: { x: 40, y: 580 } },
          }],
        },
        {
          id: "shp1", kind: "picture", enabled: true,
          items: [{
            id: "shape1", kind: "present", source: "component",
            component: { package: "@hypit/picture-elements", symbol: "shape" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { kind: "capsule", fill: "#2244aa", stroke: "#ffffff", strokeWidth: 3 },
            picture: { frame: { width: 260, height: 80, fit: "contain" }, transform: { x: 960, y: 590 } },
          }],
        },
        {
          id: "txt1", kind: "picture", enabled: true,
          items: [{
            id: "text1", kind: "present", source: "component",
            component: { package: "@hypit/text-fine", symbol: "fine" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: {
              style: {
                typography: {
                  fonts: ["system-ui", "sans-serif"],
                  fontSizePx: 48,
                  fontWeight: 700,
                  lineHeight: 1.15,
                  letterSpacingPx: 0,
                  wordSpacingPx: 0,
                },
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
        enforceWebCodecsDecode("05-official-components", exec);
        const rasts = exec.timings?.leafRasterizations ?? 0;
        assert(rasts > 0 && rasts <= 20,
          `05-official-components: expected static canvas leaves to cache (1..20 rasterizations across 30f x 4+ leaves), got ${rasts}`);
      },
    });

    // -------------------------------------------------------------------------
    // 06: Nested Composition with separated Picture + Audio presents, track processes, sends & bus sidechain
    // -------------------------------------------------------------------------
    if (shouldRun("06-av-sep-bus-nested")) await runExportCase({
      name: "06-av-sep-bus-nested",
      width: 640,
      height: 360,
      expectedFrames: 30,
      withAudio: true,
      expectAudio: true,
      smartRender: false,
      extraCompositions: [{
        id: "sub-av",
        name: "Sub AV",
        picture: {
          canvas: { width: 640, height: 360 },
          tracks: [{
            id: "sub-v1", kind: "picture", enabled: true,
            items: [mediaItem("sub-cv", assets.classicAv, 0, 1, { width: 640, height: 360 })],
          }],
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
              items: [audioMediaItem("sub-ca1", assets.classicAv, 0, 1)],
            },
            {
              kind: "audio", id: "sub-a2", enabled: true,
              audioBus: "music",
              items: [audioMediaItem("sub-ca2", assets.classicAv, 0, 1)],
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
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [{
          id: "root-comp-v", kind: "present", source: "composition", composition: "sub-av",
          start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
          picture: { frame: fullFrame(640, 360) },
        }],
      }],
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        audioBus: "master",
        items: [{
          id: "root-comp-a", kind: "present", source: "composition", composition: "sub-av",
          start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
        }],
      }],
      audioBuses: [{
        id: "master", name: "Master", enabled: true, gain: 0.95,
        processes: [{ id: "m-gain", operator: { package: "@hypit/audio-fine", symbol: "gain" }, enabled: true, parameters: { gainDb: -1 } }],
      }],
      groups: [{ id: "root-g1", items: ["root-comp-v", "root-comp-a"] }],
      check: ({ exec }) => enforceWebCodecsDecode("06-av-sep-bus-nested", exec),
    });

    const webCodecsCases = results.length;
    if (webCodecsCases > 0) {
      const warmStats = renderRuntime.warmWorkerStats();
      console.log("  warmWorkerStats:", JSON.stringify(warmStats));
      assert(warmStats.launches === 1,
        `Expected exactly 1 warm Chromium launch across all ${webCodecsCases} WebCodecs exports, got ${warmStats.launches}`);
      assert(warmStats.reuses >= webCodecsCases - 1,
        `Expected >=${webCodecsCases - 1} warm worker reuses, got ${warmStats.reuses}`);
    }

    // -------------------------------------------------------------------------
    // 07: Pure Audio multi-format (WAV-24, FLAC, MP3, AAC) + Audio DSP + I/O range + Bus Stems (zero Chromium launch)
    // -------------------------------------------------------------------------
    if (shouldRun("07-audio-only-and-stems")) {
      const base07 = createNleProject({ id: "case-07-audio-stems", name: "07-audio-only-and-stems", canvas: { width: 1280, height: 720 } });
      const doc07 = {
        ...base07,
        compositions: [{
          ...base07.compositions[0],
          picture: {
            ...base07.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [mediaItem("c7-v", assets.classicAv, 0, 2)],
            }],
          },
          audio: {
            tracks: [
              {
                kind: "audio", id: "a-voice", enabled: true,
                audioBus: "dialogue",
                gain: 0.9,
                sends: [{ to: "aux-reverb", gain: 0.35 }],
                processes: [
                  { id: "p-denoise", operator: { package: "@hypit/audio-fine", symbol: "denoise" }, enabled: true, parameters: { reductionDb: 10, noiseFloorDb: -48, gateThresholdDb: -60 } },
                  { id: "p-eq", operator: { package: "@hypit/audio-fine", symbol: "eq" }, enabled: true, parameters: { eq: { lowCutHz: 85, lowGainDb: -1.5, midFreqHz: 3200, midGainDb: 3, midQ: 1.4, highGainDb: 2 } } },
                  { id: "p-comp", operator: { package: "@hypit/audio-fine", symbol: "compressor" }, enabled: true, parameters: { compressor: { thresholdDb: -18, ratio: 4, attackMs: 12, releaseMs: 180, makeupDb: 3, mix: 100 } } },
                ],
                items: [audioMediaItem("c7-a1", assets.classicAv, 0, 2)],
              },
              {
                kind: "audio", id: "a-music", enabled: true,
                audioBus: "music",
                gain: 0.5,
                items: [audioMediaItem("c7-a2", assets.classicAv, 0, 2)],
              },
            ],
            buses: [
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
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(doc07), "utf8");

      const beforeAudioWarm = renderRuntime.warmWorkerStats();
      const ioRange = { start: sec(1, 2), end: sec(3, 2) };
      const audioFormats = [
        { format: "wav-24", file: "exports/07-audio-only.wav", codec: "pcm_s24le", mediaType: "audio/wav" },
        { format: "flac", file: "exports/07-audio-only.flac", codec: "flac", mediaType: "audio/flac" },
        { format: "mp3", file: "exports/07-audio-only.mp3", codec: "mp3", mediaType: "audio/mpeg", bitrateKbps: 192 },
        { format: "aac", file: "exports/07-audio-only.m4a", codec: "aac", mediaType: "audio/mp4", bitrateKbps: 192 },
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
        const res = await awaitDelivery(handle, `07-audio-${spec.format}`);
        assert(res.resource.mediaType === spec.mediaType, `07-audio-${spec.format}: expected ${spec.mediaType}, got ${res.resource.mediaType}`);
        const probed = await probeMedia(res.resource.address);
        assert(probed.video === undefined, `07-audio-${spec.format}: unexpected video stream`);
        assert(probed.audio !== undefined && probed.audio.codec_name === spec.codec,
          `07-audio-${spec.format}: expected codec ${spec.codec}, got ${probed.audio?.codec_name}`);
        assert(Number(probed.audio.sample_rate) === 48000 && Number(probed.audio.channels) === 2,
          `07-audio-${spec.format}: expected 48kHz stereo, got ${probed.audio.sample_rate}Hz/${probed.audio.channels}ch`);
        const dur = Number(probed.audio.duration);
        assert(Number.isFinite(dur) && dur >= 0.95 && dur <= 1.15,
          `07-audio-${spec.format}: expected ~1.0s range duration, got ${dur}s`);
        const vol = await probeAudioVolume(res.resource.address);
        assert(vol.maxDb > -50, `07-audio-${spec.format}: audio appears silent (maxDb=${vol.maxDb})`);
      }

      const stemsHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/07-stems",
        range: ioRange,
        profile: {
          stems: true,
          audio: { sampleRate: 48000, channels: 2, format: "wav-24" },
        },
      });
      const stemsRes = await awaitDelivery(stemsHandle, "07-audio-stems");
      const stemBuses = (stemsRes.stems ?? []).map(s => s.bus).sort();
      assert(JSON.stringify(stemBuses) === JSON.stringify(["aux-reverb", "dialogue", "master", "music"]),
        `07-audio-stems: expected 4 stems, got ${JSON.stringify(stemBuses)}`);
      for (const stem of stemsRes.stems ?? []) {
        const probed = await probeMedia(stem.resource.address);
        assert(probed.audio !== undefined && probed.audio.codec_name === "pcm_s24le" && Number(probed.audio.sample_rate) === 48000,
          `07-audio-stems [${stem.bus}]: invalid stem stream ${JSON.stringify(probed.audio)}`);
        const dur = Number(probed.audio.duration);
        assert(Math.abs(dur - 1.0) < 0.02, `07-audio-stems [${stem.bus}]: expected 1.0s duration, got ${dur}s`);
        const vol = await probeAudioVolume(stem.resource.address);
        assert(vol.maxDb > -50, `07-audio-stems [${stem.bus}]: stem appears silent (maxDb=${vol.maxDb})`);
      }
      const afterAudioWarm = renderRuntime.warmWorkerStats();
      assert(afterAudioWarm.launches === beforeAudioWarm.launches,
        `07-audio-only-and-stems: audio-only delivery unexpectedly launched Chromium (before=${beforeAudioWarm.launches} after=${afterAudioWarm.launches})`);
      const wallMs = Math.round(performance.now() - audioStart);
      console.log(`  PASS 07-audio-only-and-stems | 4 formats + 4 bus stems | ${(wallMs / 1000).toFixed(2)}s | zero Chromium`);
      results.push({
        name: "07-audio-only-and-stems",
        frames: 0, wallMs, fps: 0,
        capture: "audio-only", encoder: "audio-only(4fmt+4stems)",
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0,
        resets: 0, surf: 0, leafRast: 0, staticReuse: 0,
      });
    }

    // -------------------------------------------------------------------------
    // 08: Straight-Alpha transparent overlay video delivery (ProRes 4444 MOV + WebM VP9 Alpha, raw-RGBA sink)
    // -------------------------------------------------------------------------
    if (shouldRun("08-alpha-overlay")) {
      const alphaProject = createNleProject({
        id: "case-08-alpha",
        name: "08-alpha-delivery",
        canvas: { width: 640, height: 360 },
      });
      const updated = {
        ...alphaProject,
        compositions: [{
          id: alphaProject.compositions[0].id,
          name: alphaProject.compositions[0].name,
          picture: {
            canvas: { width: 640, height: 360 },
            tracks: [{
              id: "stk1", kind: "picture", enabled: true,
              items: [{
                id: "alpha-logo", kind: "present", source: "component",
                component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                picture: { frame: { width: 400, height: 140, fit: "contain" }, transform: { x: 120, y: 100 } },
              }],
            }],
            transitions: [],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [audioMediaItem("alpha-a1", assets.classicAv, 0, 1)],
            }],
            buses: [],
            crossfades: [],
          },
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(updated), "utf8");

      // 08a. ProRes 4444 MOV (straight alpha + 24-bit PCM audio + PNG oracle parity)
      const warmBefore08 = renderRuntime.warmWorkerStats();
      const movStart = performance.now();
      const movHandle = await delivery.start({
        document: "timeline.svml",
        destination: "exports/08-alpha-prores4444.mov",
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
      const movRes = await awaitDelivery(movHandle, "08a-alpha-prores4444");
      const warmAfter08a = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore08, warmAfter08a, 1, "08a-alpha-prores4444");
      const movProbe = await probeMedia(movRes.resource.address);
      assert(movRes.resource.mediaType === "video/quicktime", `08a-alpha-prores4444: expected video/quicktime, got ${movRes.resource.mediaType}`);
      assert(movProbe.video?.codec_name === "prores" && movProbe.video?.profile === "4444",
        `08a-alpha-prores4444: expected prores 4444, got ${movProbe.video?.codec_name}/${movProbe.video?.profile}`);
      assert(String(movProbe.video?.pix_fmt).startsWith("yuva"),
        `08a-alpha-prores4444: expected yuva pixel format, got ${movProbe.video?.pix_fmt}`);
      assert(Number(movProbe.video?.nb_read_frames) === 30, `08a-alpha-prores4444: expected 30 frames, got ${movProbe.video?.nb_read_frames}`);
      assert(movProbe.audio?.codec_name === "pcm_s24le", `08a-alpha-prores4444: expected pcm_s24le audio, got ${movProbe.audio?.codec_name}`);
      const movAlpha = await probeAlphaStats(movRes.resource.address);
      assert(movAlpha.totalPixels === 640 * 360 && movAlpha.minAlpha === 0 && movAlpha.maxAlpha === 255
        && movAlpha.transparentPixels > 100_000 && movAlpha.opaquePixels > 1_000,
      `08a-alpha-prores4444: expected real transparent+opaque alpha channel, got ${JSON.stringify(movAlpha)}`);
      assert(movRes.execution.timings !== undefined && movRes.execution.timings.staticReuseFrames >= 25,
        `08a-alpha-prores4444: expected raw-rgba staticReuseFrames >= 25 for static logo overlay, got ${JSON.stringify(movRes.execution.timings)}`);

      const oracle08Comp = await prepareNleCompilation({
        host,
        document: "timeline.svml",
        snapshot: updated,
        composition: updated.compositions[0].id,
      });
      const oracle08Prog = oracle08Comp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: [0],
        canvas: { width: 640, height: 360, background: "#000000", alpha: "straight" },
      });
      const oracle08Png = await renderRuntime.video.capture({
        program: oracle08Prog,
        frames: [0],
        picture: { alpha: "straight" },
      });
      const oracle08PngPath = join(workDir, "oracle-08a-f0.png");
      await writeFile(oracle08PngPath, oracle08Png);
      const [{ stdout: oracleRgba }, { stdout: movRgba }] = await Promise.all([
        execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", oracle08PngPath, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }),
        execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", movRes.resource.address, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }),
      ]);
      assert(oracleRgba.length === 640 * 360 * 4 && movRgba.length === oracleRgba.length,
        `08a-alpha-prores4444: RGBA size mismatch oracle=${oracleRgba.length} mov=${movRgba.length}`);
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
        `08a-alpha-prores4444: pixel/alpha parity drift vs PNG oracle (alphaMad=${alphaMad.toFixed(2)}, visibleRgbMad=${visibleRgbMad.toFixed(2)})`);

      const movMs = Math.round(performance.now() - movStart);
      console.log(`  PASS 08a-alpha-prores4444 | 30f | ${(movMs / 1000).toFixed(2)}s | prores_ks(4444/${movProbe.video?.pix_fmt}) | staticReuse=${movRes.execution.timings.staticReuseFrames} | oracleMAD(a=${alphaMad.toFixed(2)},rgb=${visibleRgbMad.toFixed(2)})`);
      results.push({
        name: "08a-alpha-prores4444",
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
      });

      // 08b. WebM VP9 Alpha (straight alpha + Opus audio)
      if (encoders.hasLibvpxVp9) {
        const webmStart = performance.now();
        const webmHandle = await delivery.start({
          document: "timeline.svml",
          destination: "exports/08-alpha-vp9.webm",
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
        const webmRes = await awaitDelivery(webmHandle, "08b-alpha-vp9-webm");
        const warmAfter08b = renderRuntime.warmWorkerStats();
        assertWarmWorkerReused(warmAfter08a, warmAfter08b, 1, "08b-alpha-vp9-webm");
        const webmProbe = await probeMedia(webmRes.resource.address);
        assert(webmRes.resource.mediaType === "video/webm", `08b-alpha-vp9-webm: expected video/webm, got ${webmRes.resource.mediaType}`);
        assert(webmProbe.video?.codec_name === "vp9"
          && (webmProbe.video?.tags?.alpha_mode ?? webmProbe.video?.tags?.ALPHA_MODE) === "1",
        `08b-alpha-vp9-webm: expected vp9 with alpha_mode=1, got ${JSON.stringify(webmProbe.video)}`);
        assert(Number(webmProbe.video?.nb_read_frames) === 30, `08b-alpha-vp9-webm: expected 30 frames, got ${webmProbe.video?.nb_read_frames}`);
        assert(webmProbe.audio?.codec_name === "opus", `08b-alpha-vp9-webm: expected opus audio, got ${webmProbe.audio?.codec_name}`);
        const webmAlpha = await probeAlphaStats(webmRes.resource.address, "libvpx-vp9");
        assert(webmAlpha.totalPixels === 640 * 360 && webmAlpha.minAlpha === 0 && webmAlpha.maxAlpha === 255
          && webmAlpha.transparentPixels > 100_000 && webmAlpha.opaquePixels > 1_000,
        `08b-alpha-vp9-webm: expected real transparent+opaque alpha channel, got ${JSON.stringify(webmAlpha)}`);
        const webmMs = Math.round(performance.now() - webmStart);
        console.log(`  PASS 08b-alpha-vp9-webm | 30f | ${(webmMs / 1000).toFixed(2)}s | libvpx-vp9(alpha_mode=1) | staticReuse=${webmRes.execution.timings?.staticReuseFrames ?? 0}`);
        results.push({
          name: "08b-alpha-vp9-webm",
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
        });
      }
    }

    // -------------------------------------------------------------------------
    // 09: Three-way Reference Oracle pixel parity (FFmpeg ground truth vs Preview WebGPU vs WebCodecs MP4 Export)
    //     Covers: 90deg clockwise tkhd rotation, SAR=4:3 contain geometry, container colr BT.601 normalization,
    //     BT.709 Full-Range (pc) dynamic range, unified default #000000 backdrop, and WebCodecs VUI colorimetry.
    // -------------------------------------------------------------------------
    if (shouldRun("09-reference-oracle-color-geometry")) {
      const oT0 = performance.now();
      const sampleRgb = (buf, w, x, y) => {
        const off = (y * w + x) * 3;
        return [buf[off], buf[off + 1], buf[off + 2]];
      };
      const maxRgbDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

      // Path 1: Live FFmpeg Reference Oracle decoded directly from each source MP4
      const [refRotBuf, refSarBuf, refBt601Buf, refPcBuf] = await Promise.all([
        decodeFrameRgb24(oracleRot90Path, 0),
        decodeFrameRgb24(oracleSar43Path, 0, "scale=240:136:flags=lanczos"),
        decodeFrameRgb24(oracleColrBt601Path, 0, "scale=in_color_matrix=bt601:in_range=tv:out_range=pc"),
        decodeFrameRgb24(oracleFullRangePcPath, 0, "scale=in_color_matrix=bt709:in_range=pc:out_range=pc"),
      ]);
      const oraclePoints = [
        { label: "rot90-TL-blue",   x: 45,  y: 90,  rgb: sampleRgb(refRotBuf, 180, 45, 70) },
        { label: "rot90-TR-red",    x: 135, y: 90,  rgb: sampleRgb(refRotBuf, 180, 135, 70) },
        { label: "rot90-BL-yellow", x: 45,  y: 260, rgb: sampleRgb(refRotBuf, 180, 45, 240) },
        { label: "rot90-BR-green",  x: 135, y: 260, rgb: sampleRgb(refRotBuf, 180, 135, 240) },
        { label: "sar43-top-bar",   x: 320, y: 8,   rgb: [0, 0, 0] },
        { label: "sar43-bot-bar",   x: 320, y: 172, rgb: [0, 0, 0] },
        { label: "sar43-left-cyan", x: 260, y: 90,  rgb: sampleRgb(refSarBuf, 240, 60, 68) },
        { label: "sar43-right-mag", x: 380, y: 90,  rgb: sampleRgb(refSarBuf, 240, 180, 68) },
        { label: "bt601-red",       x: 235, y: 270, rgb: sampleRgb(refBt601Buf, 210, 35, 80) },
        { label: "bt601-green",     x: 305, y: 270, rgb: sampleRgb(refBt601Buf, 210, 105, 80) },
        { label: "bt601-blue",      x: 375, y: 270, rgb: sampleRgb(refBt601Buf, 210, 175, 80) },
        { label: "pc-black",        x: 465, y: 230, rgb: sampleRgb(refPcBuf, 210, 35, 40) },
        { label: "pc-gray",         x: 535, y: 230, rgb: sampleRgb(refPcBuf, 210, 105, 40) },
        { label: "pc-white",        x: 605, y: 230, rgb: sampleRgb(refPcBuf, 210, 175, 40) },
        { label: "pc-red",          x: 535, y: 310, rgb: sampleRgb(refPcBuf, 210, 105, 120) },
        { label: "default-bg",      x: 540, y: 90,  rgb: [0, 0, 0] },
      ];

      const oracleBase = createNleProject({
        id: "p09-oracle",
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
        const [png] = await previewCapture.captureFrames([15]);
        previewPng = png;
      } finally {
        await previewCapture.close();
      }
      const previewPngPath = join(workDir, "oracle-preview-f15.png");
      await writeFile(previewPngPath, previewPng);
      const previewRgbBuf = await decodeFrameRgb24(previewPngPath, 0);

      // Path 3: Live WebCodecs MP4 Export via NleDeliveryService
      const exportDest = "exports/09-reference-oracle.mp4";
      const exportRes = await awaitDelivery(await delivery.start({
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
      }), "09-reference-oracle-color-geometry");
      enforceWebCodecsDecode("09-reference-oracle-color-geometry", exportRes.execution);
      const exportMp4Path = join(projRoot, exportDest);
      const { video: exportVStream } = await probeMedia(exportMp4Path);
      assert(exportVStream !== undefined && exportVStream.color_space === "bt709"
        && isValidBt709ColorRange(exportVStream.color_range, exportRes.execution.hardwareEncoder),
      `09-reference-oracle: unexpected export colorimetry space=${exportVStream?.color_space} range=${exportVStream?.color_range}`);
      const exportRgbBuf = await decodeFrameRgb24(exportMp4Path, 15);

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
        const previewOracleTolerance = exportRes.execution.hardwareGpu ? 6 : 10;
        const exportOracleTolerance = exportRes.execution.hardwareEncoder ? 8 : 14;
        assert(dPO <= previewOracleTolerance, `09-reference-oracle [${pt.label}] preview=${JSON.stringify(prev)} vs oracle=${JSON.stringify(pt.rgb)} (diff=${dPO}, limit=${previewOracleTolerance})`);
        assert(dEO <= exportOracleTolerance, `09-reference-oracle [${pt.label}] export=${JSON.stringify(exp)} vs oracle=${JSON.stringify(pt.rgb)} (diff=${dEO}, limit=${exportOracleTolerance})`);
        assert(dEP <= exportOracleTolerance, `09-reference-oracle [${pt.label}] export=${JSON.stringify(exp)} vs preview=${JSON.stringify(prev)} (diff=${dEP}, limit=${exportOracleTolerance})`);
      }

      const oWallMs = Math.round(performance.now() - oT0);
      console.log(`  PASS 09-reference-oracle-color-geometry | 16 pts (rot90+sar43+colr601+pc+bg) | maxDiff P-O=${maxPreviewVsOracle} E-O=${maxExportVsOracle} E-P=${maxExportVsPreview} | ${(oWallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "09-reference-oracle-color-geometry",
        frames: 30, wallMs: oWallMs, fps: exportRes.execution.throughputFps ?? 0,
        capture: exportRes.execution.capture, encoder: exportRes.execution.encoder ?? "webcodecs",
        decMode: exportRes.execution.timings?.decoderMode ?? "-",
        decodeMs: exportRes.execution.timings?.decodeMs ?? 0,
        renderMs: exportRes.execution.timings?.renderMs ?? 0,
        encodeMs: exportRes.execution.timings?.encodeMs ?? 0,
        resets: exportRes.execution.timings?.decoderResets ?? 0,
        surf: exportRes.execution.timings?.peakSurfaces ?? 0,
        leafRast: exportRes.execution.timings?.leafRasterizations ?? 0,
        staticReuse: exportRes.execution.timings?.staticReuseFrames ?? 0,
      });
    }

    // -------------------------------------------------------------------------
    // 10: Smart Render (-c:v copy rough-cut pass-through) + Partial Segment Cache Hit + Single-Warm-Worker WebCodecs
    // -------------------------------------------------------------------------
    if (shouldRun("10-smart-render-and-cache-splice")) {
      const c10T0 = performance.now();

      // 10a. Reordered 2-clip IDR-aligned H.264 rough-cut: [2s..3s) then [0s..2s) of classicAv (-g 60) + audio
      const roughBase = createNleProject({
        id: "p10a-smart-render",
        name: "10a-smart-render-rough-cut",
        canvas: { width: 1280, height: 720 },
      });
      const roughProject = {
        ...roughBase,
        compositions: [{
          ...roughBase.compositions[0],
          picture: {
            ...roughBase.compositions[0].picture,
            tracks: [{
              id: "v1", kind: "picture", enabled: true,
              items: [
                mediaItem("c10-cut1", assets.classicAv, 0, 1, { sourceStart: 2 }),
                mediaItem("c10-cut2", assets.classicAv, 1, 2, { sourceStart: 0 }),
              ],
            }],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [
                audioMediaItem("c10-acut1", assets.classicAv, 0, 1, { sourceStart: 2 }),
                audioMediaItem("c10-acut2", assets.classicAv, 1, 2, { sourceStart: 0 }),
              ],
            }],
            buses: [],
            crossfades: [],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(roughProject), "utf8");

      const smartRes = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/10a-smart-copy.mp4",
        profile: {
          picture: {
            width: 1280, height: 720,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      }), "10a-smart-copy");
      assert(smartRes.execution.capture === "stream-copy" && smartRes.execution.encoder === "stream-copy",
        `10a-smart-copy: expected stream-copy, got capture=${smartRes.execution.capture} encoder=${smartRes.execution.encoder}`);
      assert((smartRes.execution.timings?.passthroughFrames ?? 0) === 90,
        `10a-smart-copy: expected passthroughFrames=90, got ${smartRes.execution.timings?.passthroughFrames}`);
      const smartProbe = await probeMedia(smartRes.resource.address);
      assert(Number(smartProbe.video?.nb_read_frames) === 90 && smartProbe.audio !== undefined,
        `10a-smart-copy: invalid stream ${JSON.stringify(smartProbe)}`);

      // Reference GPU re-encode with smartRender: false -> verify pixel parity across the cut boundary
      const refRes = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/10a-gpu-ref.mp4",
        profile: {
          picture: {
            width: 1280, height: 720,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "high",
            smartRender: false,
          },
        },
      }), "10a-gpu-ref");
      assert(refRes.execution.capture === "webcodecs",
        `10a-gpu-ref: expected webcodecs when smartRender=false, got ${refRes.execution.capture}`);
      let maxRoughMad = 0;
      for (const fIdx of [0, 29, 30, 89]) {
        const [a, b] = await Promise.all([
          decodeFrameRgb24(smartRes.resource.address, fIdx),
          decodeFrameRgb24(refRes.resource.address, fIdx),
        ]);
        const mad = meanAbsRgbDiff(a, b);
        if (mad > maxRoughMad) maxRoughMad = mad;
        assert(mad < 6, `10a-smart-copy vs gpu-ref mismatch at f${fIdx}: MAD=${mad.toFixed(2)}`);
      }

      // 10a-2. Exact rational cadence gate: 30/1 H.264 clip on 30000/1001 (29.97fps) timeline MUST NOT passthrough.
      const ntscRes = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/10a-ntsc-resample.mp4",
        profile: {
          picture: {
            width: 1280, height: 720,
            frameRate: { numerator: 30000, denominator: 1001 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      }), "10a-ntsc-resample");
      assert(ntscRes.execution.capture !== "stream-copy" && (ntscRes.execution.timings?.passthroughFrames ?? 0) === 0,
        `10a-ntsc-resample: 30fps source on 29.97fps timeline must reject passthrough-copy, got capture=${ntscRes.execution.capture} passthroughFrames=${ntscRes.execution.timings?.passthroughFrames}`);
      const ntscProbe = await probeMedia(ntscRes.resource.address);
      assert(Number(ntscProbe.video?.nb_read_frames) === 90 && ntscProbe.audio !== undefined,
        `10a-ntsc-resample: invalid stream ${JSON.stringify(ntscProbe)}`);

      // 10b. Partial segment cache hit (first 60f cached) + uncached 180f gap -> single warm worker WebCodecs + audio splice
      const partialBase = createNleProject({
        id: "p10b-partial-cache-splice",
        name: "10b-partial-cache-splice",
        canvas: { width: 320, height: 180 },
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
                  mediaItem("c10b-1", assets.classicAv, 0, 2, { frame: { width: 320, height: 180, fit: "fill" } }),
                  mediaItem("c10b-2", assets.classicAv, 2, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
                  mediaItem("c10b-3", assets.classicAv, 5, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
                ],
              },
              {
                id: "adj1", kind: "picture", enabled: true,
                items: [{
                  id: "c10b-grade", kind: "adjust",
                  start: sec(0), duration: sec(8), enabled: true,
                  processes: [{
                    id: "c10b-p1",
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    enabled: true,
                    parameters: { grade: { exposure: 0.15, contrast: 0.08 } },
                  }],
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              kind: "audio", id: "a1", enabled: true,
              items: [
                audioMediaItem("c10b-a1", assets.classicAv, 0, 3),
                audioMediaItem("c10b-a2", assets.classicAv, 3, 3),
                audioMediaItem("c10b-a3", assets.classicAv, 6, 2),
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
        canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        quality: "standard",
      });
      const firstPartialSeg = partialPlan.segments[0];
      assert(firstPartialSeg !== undefined && firstPartialSeg.startFrame === 0 && firstPartialSeg.frameCount > 0 && firstPartialSeg.frameCount <= 60,
        `10b-partial-cache-splice: expected first segment <= 60f, got ${JSON.stringify(firstPartialSeg)}`);
      const partialScope = projectRenderCacheScope(host);
      await renderRuntime.segmentStore.renderImmediate({
        scope: partialScope,
        signature: firstPartialSeg.signature,
        kind: firstPartialSeg.kind === "still" ? "still" : "video",
        width: 320,
        height: 180,
        frameCount: firstPartialSeg.frameCount,
        frameRate: { numerator: 30, denominator: 1 },
        quality: "standard",
        compileProgram: async () => partialComp.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          frames: Array.from({ length: firstPartialSeg.frameCount }, (_, i) => firstPartialSeg.startFrame + i),
          canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        }),
      });
      const partialRes = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/10b-partial-cache-splice.mp4",
        profile: {
          picture: {
            width: 320, height: 180,
            frameRate: { numerator: 30, denominator: 1 },
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: "standard",
          },
          audio: { sampleRate: 48000, channels: 2 },
        },
      }), "10b-partial-cache-splice");
      assert(partialRes.execution.capture === "webcodecs",
        `10b-partial-cache-splice: expected webcodecs capture, got ${partialRes.execution.capture}`);
      assert((partialRes.execution.timings?.cachedSegmentFrames ?? 0) === firstPartialSeg.frameCount,
        `10b-partial-cache-splice: expected cachedSegmentFrames=${firstPartialSeg.frameCount}, got ${partialRes.execution.timings?.cachedSegmentFrames}`);
      const partialProbe = await probeMedia(partialRes.resource.address);
      assert(Number(partialProbe.video?.nb_read_frames) === 240 && partialProbe.audio !== undefined,
        `10b-partial-cache-splice: expected 240f + audio, got ${JSON.stringify(partialProbe)}`);
      assert(partialProbe.video?.color_space === "bt709" && isValidBt709ColorRange(partialProbe.video?.color_range, partialRes.execution.hardwareEncoder),
        `10b-partial-cache-splice: expected bt709 metadata, got ${partialProbe.video?.color_space}/${partialProbe.video?.color_range}`);
      const partialStats = await probeSignalStats(partialRes.resource.address);
      assert(partialStats.frameCount === 240 && partialStats.minYavg >= 18 && partialStats.maxYdif > 0.2,
        `10b-partial-cache-splice: invalid signalstats ${JSON.stringify(partialStats)}`);

      const c10WallMs = Math.round(performance.now() - c10T0);
      console.log(`  PASS 10-smart-render-and-cache-splice | smartCopy=90f (${smartRes.execution.throughputFps} fps, maxMAD=${maxRoughMad.toFixed(2)}) | partialCacheSplice=240f (cached=${firstPartialSeg.frameCount}f, ${partialRes.execution.throughputFps} fps) | ${(c10WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "10-smart-render-and-cache-splice",
        frames: 330, wallMs: c10WallMs, fps: partialRes.execution.throughputFps ?? 0,
        capture: partialRes.execution.capture, encoder: "copy+cache+wc",
        decMode: partialRes.execution.timings?.decoderMode ?? "-",
        decodeMs: partialRes.execution.timings?.decodeMs ?? 0,
        renderMs: partialRes.execution.timings?.renderMs ?? 0,
        encodeMs: partialRes.execution.timings?.encodeMs ?? 0,
        resets: partialRes.execution.timings?.decoderResets ?? 0,
        surf: partialRes.execution.timings?.peakSurfaces ?? 0,
        leafRast: 0,
        staticReuse: 0,
      });
    }

    // -------------------------------------------------------------------------
    // 11: Project-local component browser ESM bundle (`scene.ts` -> `client.mjs`),
    //     Preview vs Export parity, Studio preview HTTP CSP/CORS serving & hot-reload invalidation
    // -------------------------------------------------------------------------
    if (shouldRun("11-component-client-bundle-scene")) {
      const c11T0 = performance.now();
      const w11 = 640, h11 = 360;
      const fps11 = 30;
      const barW11 = 120, barPadY11 = 60;
      const sweepDurSec11 = 0.5;
      const totalFrames11 = Math.round(sweepDurSec11 * fps11);
      const probeFrameA11 = 0;
      const probeFrameB11 = 12;
      const sweepXAt11 = (frame) => Math.round(Math.min(1, Math.max(0, (frame / fps11) / sweepDurSec11)) * (w11 - barW11));
      const probeXA11 = sweepXAt11(probeFrameA11) + Math.floor(barW11 / 2);
      const probeXB11 = sweepXAt11(probeFrameB11) + Math.floor(barW11 / 2);
      const probeY11 = Math.floor(h11 / 2);
      const compDir11 = join(projRoot, "components", "bundle-demo");
      const paletteAssetSrc11 = join(workDir, "palette-11.json");
      await mkdir(compDir11, { recursive: true });
      try {
        await writeFile(paletteAssetSrc11, JSON.stringify({ accent: "#00ee66" }), "utf8");
        const adoptedPalette11 = await host.assets.adoptFile({
          sourcePath: paletteAssetSrc11,
          targetPath: "assets/palette-11.json",
          mediaType: "application/json",
          overwrite: true,
        });
        await writeFile(join(compDir11, "helper.ts"), [
          "export function computeSweepX(sec: number, width: number): number {",
          `  const p = Math.min(1, Math.max(0, sec / ${sweepDurSec11}));`,
          `  return Math.round(p * (width - ${barW11}));`,
          "}",
        ].join("\n"), "utf8");
        const makeSceneTs11 = (overrideColor) => [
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
          `    ctx.fillRect(x, ${barPadY11}, ${barW11}, canvas.height - ${barPadY11 * 2});`,
          "  };",
          "}",
        ].join("\n");
        await writeFile(join(compDir11, "scene.ts"), makeSceneTs11(undefined), "utf8");
        await writeFile(join(compDir11, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "bundle-demo",',
          '  title: "Bundle Demo",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    bg: p.color({ label: "Background", default: "#102040" }),',
          '    palette: p.asset({ label: "Palette", kinds: ["data"], required: true }),',
          "  },",
          "  render: ({ props, assets, clientModule }) => {",
          "    const client = clientModule();",
          '    const palette = assets.palette.asDependency("palette");',
          "    return {",
          `      region: { x: 0, y: 0, width: ${w11}, height: ${h11} },`,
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
        const diags11 = host.components.diagnostics();
        assert(diags11.length === 0, `11-client-bundle: unexpected component diagnostics: ${JSON.stringify(diags11)}`);
        const bundlePath11 = host.components.clientBundle?.("local/bundle-demo");
        assert(typeof bundlePath11 === "string" && bundlePath11.endsWith("client.mjs"),
          `11-client-bundle: expected clientBundle path ending in client.mjs, got ${String(bundlePath11)}`);

        const base11 = createNleProject({ id: "case-11-client-bundle", name: "11 Client Bundle", canvas: { width: w11, height: h11 } });
        const proj11 = {
          ...base11,
          compositions: [{
            ...base11.compositions[0],
            picture: {
              ...base11.compositions[0].picture,
              tracks: [{
                id: "t-bundle", kind: "picture", enabled: true,
                items: [{
                  id: "bundle-item", kind: "present", source: "component",
                  component: { package: "local/bundle-demo", symbol: "bundle-demo" },
                  start: sec(0), duration: sec(totalFrames11, fps11), enabled: true, sourceTime: linearMap(totalFrames11, fps11),
                  parameters: { bg: "#102040" },
                  assets: { palette: adoptedPalette11.reference },
                  picture: { frame: { width: w11, height: h11, fit: "fill" } },
                }],
              }],
            },
          }],
        };
        const doc11 = "timeline-c11.svml";
        await writeFile(join(projRoot, doc11), serializeNleProject(proj11), "utf8");

        const res11a = await awaitDelivery(await delivery.start({
          document: doc11,
          destination: "exports/11a-client-bundle.mp4",
          profile: { picture: { width: w11, height: h11, frameRate: { numerator: fps11, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "11a-client-bundle");

        const sampleRgb11 = (buf, x, y) => {
          const off = (y * w11 + x) * 3;
          return [buf[off], buf[off + 1], buf[off + 2]];
        };
        const [f0Rgb11a, f12Rgb11a] = await Promise.all([
          decodeFrameRgb24(res11a.resource.address, probeFrameA11),
          decodeFrameRgb24(res11a.resource.address, probeFrameB11),
        ]);
        const f0Left = sampleRgb11(f0Rgb11a, probeXA11, probeY11);
        const f0Right = sampleRgb11(f0Rgb11a, probeXB11, probeY11);
        const f12Left = sampleRgb11(f12Rgb11a, probeXA11, probeY11);
        const f12Right = sampleRgb11(f12Rgb11a, probeXB11, probeY11);
        assert(f0Left[1] > 180 && f0Left[0] < 45 && f0Right[2] > 40 && f0Right[1] < 60,
          `11.1-export: f${probeFrameA11} expected green at x=${probeXA11} & dark-blue at x=${probeXB11}, got left=${JSON.stringify(f0Left)} right=${JSON.stringify(f0Right)}`);
        assert(f12Left[2] > 40 && f12Left[1] < 60 && f12Right[1] > 180 && f12Right[0] < 45,
          `11.1-export: f${probeFrameB11} expected swept green at x=${probeXB11} & dark-blue at x=${probeXA11}, got left=${JSON.stringify(f12Left)} right=${JSON.stringify(f12Right)}`);

        // Preview capture parity
        const comp11 = await prepareNleCompilation({
          host,
          document: doc11,
          snapshot: proj11,
          composition: proj11.compositions[0].id,
          pictureOnly: true,
        });
        const prevProg11 = comp11.compilePicture({
          frameRate: { numerator: fps11, denominator: 1 },
          frames: [probeFrameA11, probeFrameB11],
          canvas: { width: w11, height: h11, background: "#000000", alpha: "opaque" },
          quality: "standard",
        });
        const prevCap11 = await renderRuntime.video.openCapture({
          program: prevProg11,
          picture: { alpha: "opaque", matte: "#000000" },
        });
        let prevPng11F0, prevPng11F12;
        try {
          [prevPng11F0, prevPng11F12] = await prevCap11.captureFrames([probeFrameA11, probeFrameB11]);
        } finally {
          await prevCap11.close();
        }
        const prevPath11F0 = join(workDir, "c11-prev-f0.png");
        const prevPath11F12 = join(workDir, "c11-prev-f12.png");
        await Promise.all([writeFile(prevPath11F0, prevPng11F0), writeFile(prevPath11F12, prevPng11F12)]);
        const [prevRgb11F0, prevRgb11F12] = await Promise.all([
          decodeFrameRgb24(prevPath11F0, 0),
          decodeFrameRgb24(prevPath11F12, 0),
        ]);
        const psnr11F0 = computeRgbPsnr(f0Rgb11a, prevRgb11F0);
        const psnr11F12 = computeRgbPsnr(f12Rgb11a, prevRgb11F12);
        assert(psnr11F0 >= 35 && psnr11F12 >= 35,
          `11.2-preview: export vs capture PSNR mismatch f0=${psnr11F0}dB f12=${psnr11F12}dB`);

        // Studio HTTP Preview adapter CSP + CORS ESM/JSON asset serving + hot-reload generation bump
        const session11 = await openNleStudioProductSession({
          project: host,
          document: doc11,
          frameExecutor: renderRuntime.video,
          delivery,
        });
        const httpServer11 = createServer((req, res) => {
          const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${httpServer11.address().port}`);
          const ac = new AbortController();
          res.once("close", () => ac.abort());
          void nleStudioNodeProductAdapter.handle({
            request: req,
            response: res,
            session: session11,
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
          await new Promise((resolveListen) => httpServer11.listen(0, "127.0.0.1", resolveListen));
          const baseUrl11 = `http://127.0.0.1:${httpServer11.address().port}`;
          const prevObs1 = await session11.observe({ kind: "preview" });
          const gen1 = prevObs1.value.programme?.generation;
          assert(typeof gen1 === "string" && gen1.length > 0, `11.3-http: expected preview programme generation, got ${JSON.stringify(prevObs1)}`);

          const stateRes = await fetch(`${baseUrl11}/api/programme/${gen1}/state.json?frame=0`);
          assert(stateRes.status === 200, `11.3-http: preview state.json failed with ${stateRes.status}`);
          const stateText = await stateRes.text();
          const statePayload = JSON.parse(stateText);
          assert(statePayload.generation === gen1 && statePayload.state?.document?.compositor?.root,
            `11.3-http: preview state.json missing generation/compositor: ${stateText.slice(0, 500)}`);

          const workerRes = await fetch(`${baseUrl11}/api/programme-runtime/picture-worker.js`);
          assert(workerRes.status === 200 && (workerRes.headers.get("content-type") ?? "").includes("text/javascript"),
            `11.3-http: picture-worker.js failed status=${workerRes.status} ct=${workerRes.headers.get("content-type")}`);
          const cspHeader = workerRes.headers.get("content-security-policy") ?? "";
          const expectedAssetPrefix = `${baseUrl11}/api/programme-assets/`;
          assert(cspHeader.includes(`script-src 'self' 'unsafe-eval' ${expectedAssetPrefix}`),
            `11.3-http: worker CSP did not allow programme-assets script-src: ${cspHeader}`);
          const workerJs = await workerRes.text();
          assert(workerJs.length > 10_000, `11.3-http: picture-worker.js unexpectedly short (${workerJs.length})`);

          const assetMatches = [...stateText.matchAll(/\.\.\/\.\.\/programme-assets\/([a-f0-9]{64})/gu)].map(m => m[1]);
          const uniqueAssetHashes = [...new Set(assetMatches)];
          assert(uniqueAssetHashes.length >= 2,
            `11.3-http: expected >=2 programme-assets (client.mjs + palette.json), got ${uniqueAssetHashes.length}`);

          let sawJsBundle = false;
          let sawJsonPalette = false;
          for (const hash of uniqueAssetHashes) {
            const aRes = await fetch(`${baseUrl11}/api/programme-assets/${hash}`);
            assert(aRes.status === 200 && aRes.headers.get("access-control-allow-origin") === "*",
              `11.3-http: asset ${hash} failed status=${aRes.status} acao=${aRes.headers.get("access-control-allow-origin")}`);
            const ct = aRes.headers.get("content-type") ?? "";
            const bodyText = await aRes.text();
            if (ct.includes("text/javascript") && bodyText.includes("computeSweepX")) sawJsBundle = true;
            if (ct.includes("application/json") && bodyText.includes("#00ee66")) sawJsonPalette = true;
          }
          assert(sawJsBundle && sawJsonPalette,
            `11.3-http: expected bundled JS & JSON palette assets (js=${sawJsBundle}, json=${sawJsonPalette})`);

          // Hot-reload edit on `scene.ts` -> bumps preview generation and updates export pixels
          await writeFile(join(compDir11, "scene.ts"), makeSceneTs11("#ff2020"), "utf8");
          await host.components.refresh();
          assert(host.components.diagnostics().length === 0,
            `11.4-hotreload: diagnostics after scene.ts edit: ${JSON.stringify(host.components.diagnostics())}`);
          const prevObs2 = await session11.observe({ kind: "preview" });
          const gen2 = prevObs2.value.programme?.generation;
          assert(typeof gen2 === "string" && gen2 !== gen1,
            `11.4-hotreload: preview programme generation did not bump after scene.ts edit (${gen1} -> ${gen2})`);

          const res11b = await awaitDelivery(await delivery.start({
            document: doc11,
            destination: "exports/11b-client-bundle-edited.mp4",
            profile: { picture: { width: w11, height: h11, frameRate: { numerator: fps11, denominator: 1 }, background: "#000000", quality: "standard" } },
          }), "11b-client-bundle-edited");
          const f0Rgb11b = await decodeFrameRgb24(res11b.resource.address, probeFrameA11);
          const f0LeftEdited = sampleRgb11(f0Rgb11b, probeXA11, probeY11);
          assert(f0LeftEdited[0] > 200 && f0LeftEdited[1] < 60 && f0LeftEdited[2] < 60,
            `11.4-hotreload: edited scene.ts expected vivid red at f${probeFrameA11} x=${probeXA11}, got ${JSON.stringify(f0LeftEdited)}`);

          const c11WallMs = Math.round(performance.now() - c11T0);
          console.log(`  PASS 11-component-client-bundle-scene | export(f${probeFrameA11}=${JSON.stringify(f0Left)}->f${probeFrameB11}=${JSON.stringify(f12Right)}) | previewParity(${psnr11F0}/${psnr11F12}dB) | csp+cors(js+json) | hotReload(${JSON.stringify(f0LeftEdited)}) | ${(c11WallMs / 1000).toFixed(2)}s`);
          results.push({
            name: "11-component-client-bundle-scene",
            frames: totalFrames11, wallMs: c11WallMs, fps: res11a.execution.throughputFps ?? 0,
            capture: res11a.execution.capture, encoder: "client.mjs+csp+hot",
            decMode: "-", decodeMs: res11a.execution.timings?.decodeMs ?? 0,
            renderMs: res11a.execution.timings?.renderMs ?? 0,
            encodeMs: res11a.execution.timings?.encodeMs ?? 0,
            resets: 0, surf: res11a.execution.timings?.peakSurfaces ?? 0,
            leafRast: 0, staticReuse: 0,
          });
        } finally {
          await new Promise((resolveClose) => httpServer11.close(resolveClose));
          await session11.close();
        }
      } finally {
        await rm(join(projRoot, "timeline-c11.svml"), { force: true });
        await rm(join(projRoot, "assets", "palette-11.json"), { force: true });
        await rm(compDir11, { recursive: true, force: true });
        await host.components.refresh();
        await host.assets.refresh();
      }
    }

    // -------------------------------------------------------------------------
    // 12: RemoteBrowserBackend (`/api/render-worker`) + real built Studio Dedicated Web Worker pool
    //     over same-origin `/__render-stage/:stageId/*` on a `disableLocalBrowser: true` Host (ZERO host Chrome)
    // -------------------------------------------------------------------------
    if (shouldRun("12-remote-studio-worker")) {
      const c12T0 = performance.now();
      const doc12 = "timeline-12-remote.svml";
      const remoteCacheDir = join(workDir, "cache-12-remote");
      const remoteDataDir = join(workDir, "data-12-remote");
      const externalProfileDir = join(workDir, "chrome-12-external");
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
          rejectWait(new Error(`12: timed out waiting for remoteBridge.hasConnectedClient() === ${expectedConnected}`));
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
          "12: expected 0 remote clients before Studio browser opens");
        const offlineCaps = await remoteRuntime.video.observeCapabilities();
        assert(offlineCaps.defaultRenderer === undefined
          && String(offlineCaps.renderers[0]?.diagnostic).includes(NO_RENDER_CLIENT_CONNECTED_CODE),
        `12: expected offline NO_RENDER_CLIENT_CONNECTED, got ${JSON.stringify(offlineCaps)}`);

        const base12 = createNleProject({ id: "case-12-remote", name: "12-remote", canvas: { width: 320, height: 180 } });
        const proj12 = {
          ...base12,
          compositions: [{
            ...base12.compositions[0],
            picture: {
              ...base12.compositions[0].picture,
              tracks: [
                {
                  id: "v1", kind: "picture", enabled: true,
                  items: [
                    mediaItem("c12-v1", assets.classicAv, 0, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
                    mediaItem("c12-v2", assets.classicAv, 3, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
                  ],
                },
                {
                  id: "v2-logo", kind: "picture", enabled: true,
                  items: [{
                    id: "c12-logo", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                    start: sec(0), duration: sec(6), enabled: true, sourceTime: linearMap(6, 1),
                    parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                    picture: { frame: { width: 110, height: 35, fit: "contain" }, transform: { x: 12, y: 10 } },
                  }],
                },
                {
                  id: "adj1", kind: "picture", enabled: true,
                  items: [{
                    id: "c12-grade", kind: "adjust",
                    start: sec(0), duration: sec(6), enabled: true,
                    processes: [{
                      id: "c12-p1",
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { grade: { exposure: 0.12, contrast: 0.06 } },
                    }],
                  }],
                },
              ],
            },
            audio: {
              tracks: [{
                kind: "audio", id: "a1", enabled: true,
                items: [
                  audioMediaItem("c12-a1", assets.classicAv, 0, 3),
                  audioMediaItem("c12-a2", assets.classicAv, 3, 3),
                ],
              }],
              buses: [],
              crossfades: [],
            },
          }],
        };
        await writeFile(join(projRoot, doc12), serializeNleProject(proj12), "utf8");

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
          && remoteProfile.opfsAvailable === true
          && (remoteProfile.hardwareConcurrency ?? 0) >= 1,
        `12: unexpected remote RenderClientProfile: ${JSON.stringify(remoteProfile)}`);
        const onlineCaps = await remoteRuntime.video.observeCapabilities();
        assert(onlineCaps.defaultRenderer === "chromium" && onlineCaps.hardware?.client?.locality === "remote",
          `12: expected online remote capabilities, got ${JSON.stringify(onlineCaps)}`);

        // 12a. Remote background prerender -> client-opfs commit + cached-segment export splice
        const comp12 = await prepareNleCompilation({
          host, document: doc12, snapshot: proj12,
          composition: proj12.compositions[0].id,
        });
        const plan12 = comp12.planSegments({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
          quality: "standard",
        });
        const firstSeg12 = plan12.segments[0];
        assert(firstSeg12 !== undefined && firstSeg12.startFrame === 0 && firstSeg12.frameCount > 0,
          `12a: expected first segment for doc12, got ${JSON.stringify(firstSeg12)}`);
        const remoteScope12 = projectRenderCacheScope(host);
        const remoteOpfsSeg = await remoteRuntime.segmentStore.enqueue({
          scope: remoteScope12,
          signature: firstSeg12.signature,
          kind: firstSeg12.kind === "still" ? "still" : "video",
          priority: "playhead",
          order: 0,
          width: 320,
          height: 180,
          frameCount: firstSeg12.frameCount,
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
          compileProgram: async () => comp12.compilePicture({
            frameRate: { numerator: 30, denominator: 1 },
            frames: Array.from({ length: firstSeg12.frameCount }, (_, i) => firstSeg12.startFrame + i),
            canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
          }),
        });
        assert(remoteOpfsSeg.location?.kind === "client-opfs"
          && remoteOpfsSeg.location.clientId === remoteProfile.clientId,
        `12a: expected remote background segment in client-opfs(${remoteProfile.clientId}), got ${JSON.stringify(remoteOpfsSeg.location)}`);

        const mp4Obs12 = await awaitRemoteObs(await remoteDelivery.start({
          document: doc12,
          destination: "exports/12a-remote-studio.mp4",
          profile: {
            picture: {
              width: 320, height: 180,
              frameRate: { numerator: 30, denominator: 1 },
              background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
              quality: "standard",
            },
            audio: { sampleRate: 48000, channels: 2 },
          },
        }));
        assert(mp4Obs12.state === "complete", `12a: remote Studio MP4 export failed: ${JSON.stringify(mp4Obs12)}`);
        const mp4Res12 = mp4Obs12.result;
        assert(mp4Res12.execution.capture === "webcodecs" && mp4Res12.execution.encoder === "webcodecs",
          `12a: expected webcodecs capture/encoder via remote browser, got ${JSON.stringify(mp4Res12.execution)}`);
        assert((mp4Res12.execution.timings?.cachedSegmentFrames ?? 0) === firstSeg12.frameCount,
          `12a: expected remote export to reuse client-opfs segment (${firstSeg12.frameCount}f), got cachedSegmentFrames=${mp4Res12.execution.timings?.cachedSegmentFrames}`);
        const probe12a = await probeMedia(mp4Res12.resource.address);
        assert(Number(probe12a.video?.nb_read_frames) === 180 && probe12a.audio !== undefined,
          `12a: expected 180 frames + audio, got ${JSON.stringify(probe12a)}`);
        assert(probe12a.video?.color_space === "bt709" && isValidBt709ColorRange(probe12a.video?.color_range, mp4Res12.execution.hardwareEncoder),
          `12a: expected bt709 metadata, got ${probe12a.video?.color_space}/${probe12a.video?.color_range}`);
        const stats12a = await probeSignalStats(mp4Res12.resource.address);
        assert(stats12a.frameCount === 180 && stats12a.minYavg >= 18 && stats12a.maxYdif > 0.2,
          `12a: invalid remote MP4 signalstats ${JSON.stringify(stats12a)}`);

        // 12b. Single-frame PNG capture & 2x2 Contact Sheet over remote Studio Worker pool
        const png12 = await remoteRuntime.picture.capture({
          program: comp12.compilePicture({
            frameRate: { numerator: 30, denominator: 1 },
            frames: [15],
            canvas: { width: 320, height: 180, background: "#000000", alpha: "opaque" },
          }),
          picture: { alpha: "opaque", matte: "#000000" },
          frames: [15],
        });
        assert(png12.byteLength > 256 && png12[0] === 0x89 && png12[1] === 0x50,
          `12b: remote single-frame capture returned invalid PNG (${png12.byteLength} bytes)`);

        const sheetObs12 = await awaitRemoteObs(await remoteDelivery.start({
          document: doc12,
          destination: "exports/12b-remote-sheet.png",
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
        assert(sheetObs12.state === "complete" && sheetObs12.result.outputs?.length === 1,
          `12b: remote 2x2 contact sheet failed: ${JSON.stringify(sheetObs12)}`);
        const sheetProbe12 = await probeMedia(sheetObs12.result.outputs[0].resource.address);
        const expectedGeom12 = computeContactSheetGeometry({ columns: 2, rows: 2, cellWidth: 160, cellHeight: 90, labels: true });
        assert(sheetProbe12.video?.width === expectedGeom12.sheetWidth
          && sheetProbe12.video?.height === expectedGeom12.sheetHeight,
        `12b: contact sheet dimensions mismatch ${sheetProbe12.video?.width}x${sheetProbe12.video?.height} vs ${expectedGeom12.sheetWidth}x${expectedGeom12.sheetHeight}`);

        // 12c. `locality: "remote"` guardrail rejects raw-rgba formats deterministically
        const rawBlockedObs12 = await awaitRemoteObs(await remoteDelivery.start({
          document: doc12,
          destination: "exports/12c-remote-prores-blocked.mov",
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
        assert(rawBlockedObs12.state === "failed"
          && String(rawBlockedObs12.diagnostic).includes(REMOTE_RAW_RGBA_DISALLOWED_CODE),
        `12c: expected REMOTE_RAW_RGBA_DISALLOWED for remote mov-prores4444, got ${JSON.stringify(rawBlockedObs12)}`);

        // 12d. Disconnect external browser -> Host clears remote client and returns to NO_RENDER_CLIENT_CONNECTED
        externalBrowser.kill("SIGTERM");
        await waitForRemoteClient(false, 10_000);
        assert(remoteRuntime.renderClientProfile() === undefined,
          "12d: expected undefined renderClientProfile after remote browser disconnect");
        const postDisconnectCaps = await remoteRuntime.video.observeCapabilities();
        assert(postDisconnectCaps.defaultRenderer === undefined
          && String(postDisconnectCaps.renderers[0]?.diagnostic).includes(NO_RENDER_CLIENT_CONNECTED_CODE),
        `12d: expected NO_RENDER_CLIENT_CONNECTED after disconnect, got ${JSON.stringify(postDisconnectCaps)}`);

        // 12e. Local loopback Studio parity: `locality === "loopback"` + `opfsAvailable === true` MUST
        //      commit background prerender segments to `client-opfs` (never silently degrade to `host-disk`).
        const loopbackCacheDir = join(workDir, "cache-12e-loopback");
        const loopbackDataDir = join(workDir, "data-12e-loopback");
        const loopbackProfileDir = join(workDir, "chrome-12e-loopback");
        const loopbackRuntime = openLocalRenderRuntime({ cacheRoot: loopbackCacheDir });
        const loopbackApp = openNodeHypitApplication({
          dataRoot: loopbackDataDir,
          cacheRoot: loopbackCacheDir,
          renderRuntime: loopbackRuntime,
        });
        const loopbackServer = openNodeHypitApplicationServer({
          application: loopbackApp,
          renderRuntime: loopbackRuntime,
          port: 0,
          requireAuth: false,
        });
        const loopbackDelivery = openNleDeliveryService({ host, executor: loopbackRuntime.video });
        let loopbackBrowser;
        try {
          const loopbackAddr = await loopbackServer.listen();
          await mkdir(loopbackProfileDir, { recursive: true });
          loopbackBrowser = spawn(chromeExe, [
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-extensions",
            "--remote-debugging-port=0",
            `--user-data-dir=${loopbackProfileDir}`,
            ...chromiumGpuLaunchArgs(),
            `${loopbackAddr.origin}/projects`,
          ], { stdio: "ignore", windowsHide: true });
          await new Promise((resolveWait, rejectWait) => {
            if (loopbackRuntime.remoteBridge.hasConnectedClient()) { resolveWait(); return; }
            const timer = setTimeout(() => {
              unsub();
              rejectWait(new Error("12e: timed out waiting for loopback Studio client"));
            }, 45_000);
            const unsub = loopbackRuntime.remoteBridge.onTopologyChanged(() => {
              if (loopbackRuntime.remoteBridge.hasConnectedClient()) {
                clearTimeout(timer);
                unsub();
                resolveWait();
              }
            });
          });
          const loopbackProfile = loopbackRuntime.renderClientProfile();
          assert(loopbackProfile !== undefined
            && loopbackProfile.locality === "loopback"
            && loopbackProfile.opfsAvailable === true,
          `12e: expected loopback RenderClientProfile with opfsAvailable=true, got ${JSON.stringify(loopbackProfile)}`);
          const loopbackSeg = await loopbackRuntime.segmentStore.enqueue({
            scope: remoteScope12,
            signature: firstSeg12.signature,
            kind: firstSeg12.kind === "still" ? "still" : "video",
            priority: "playhead",
            order: 0,
            width: 320,
            height: 180,
            frameCount: firstSeg12.frameCount,
            frameRate: { numerator: 30, denominator: 1 },
            quality: "standard",
            compileProgram: async () => comp12.compilePicture({
              frameRate: { numerator: 30, denominator: 1 },
              frames: Array.from({ length: firstSeg12.frameCount }, (_, i) => firstSeg12.startFrame + i),
              canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
            }),
          });
          assert(loopbackSeg.location?.kind === "client-opfs"
            && loopbackSeg.location.clientId === loopbackProfile.clientId,
          `12e: loopback Studio must store background segment in client-opfs(${loopbackProfile.clientId}), got ${JSON.stringify(loopbackSeg.location)}`);
          const loopbackObs = await new Promise((resolveDone) => {
            void loopbackDelivery.start({
              document: doc12,
              destination: "exports/12e-loopback-opfs.mp4",
              profile: {
                picture: {
                  width: 320, height: 180,
                  frameRate: { numerator: 30, denominator: 1 },
                  background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
                  quality: "standard",
                },
              },
            }).then((handle) => {
              const unsub = loopbackDelivery.subscribe(handle, (obs) => {
                if (obs.state === "complete" || obs.state === "failed" || obs.state === "cancelled") {
                  unsub();
                  resolveDone(obs);
                }
              });
            });
          });
          assert(loopbackObs.state === "complete"
            && (loopbackObs.result.execution.timings?.cachedSegmentFrames ?? 0) === firstSeg12.frameCount,
          `12e: loopback export failed or missed client-opfs cache (${firstSeg12.frameCount}f): ${JSON.stringify(loopbackObs)}`);
        } finally {
          if (loopbackBrowser !== undefined && loopbackBrowser.exitCode === null && loopbackBrowser.signalCode === null) {
            loopbackBrowser.kill("SIGKILL");
          }
          loopbackDelivery.close();
          await loopbackServer.close().catch(() => undefined);
          await loopbackApp.close().catch(() => undefined);
          await loopbackRuntime.close().catch(() => undefined);
          await rm(loopbackProfileDir, { recursive: true, force: true }).catch(() => undefined);
        }

        const c12WallMs = Math.round(performance.now() - c12T0);
        console.log(`  PASS 12-remote-studio-worker | 180f AV (${mp4Res12.execution.throughputFps}fps, opfsCached=${firstSeg12.frameCount}f) + png + 2x2 sheet + rawRgbaBlocked + loopbackOpfs | ${(c12WallMs / 1000).toFixed(2)}s`);
        results.push({
          name: "12-remote-studio-worker",
          frames: 185, wallMs: c12WallMs, fps: mp4Res12.execution.throughputFps ?? 0,
          capture: mp4Res12.execution.capture, encoder: "remote-studio",
          decMode: mp4Res12.execution.timings?.decoderMode ?? "-",
          decodeMs: mp4Res12.execution.timings?.decodeMs ?? 0,
          renderMs: mp4Res12.execution.timings?.renderMs ?? 0,
          encodeMs: mp4Res12.execution.timings?.encodeMs ?? 0,
          resets: mp4Res12.execution.timings?.decoderResets ?? 0,
          surf: mp4Res12.execution.timings?.peakSurfaces ?? 0,
          leafRast: mp4Res12.execution.timings?.leafRasterizations ?? 0,
          staticReuse: mp4Res12.execution.timings?.staticReuseFrames ?? 0,
        });
      } finally {
        if (externalBrowser !== undefined && externalBrowser.exitCode === null && externalBrowser.signalCode === null) {
          externalBrowser.kill("SIGKILL");
        }
        remoteDelivery.close();
        await remoteServer.close().catch(() => undefined);
        await remoteApp.close().catch(() => undefined);
        await remoteRuntime.close().catch(() => undefined);
        await rm(join(projRoot, doc12), { force: true });
        await rm(externalProfileDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    // -------------------------------------------------------------------------
    // 13: Multi-track same-URL + loop wrap warm-worker reuse & B-frame block-window reverse decoding
    // -------------------------------------------------------------------------
    if (shouldRun("13-multitrack-loop-and-reverse")) {
      const c13T0 = performance.now();
      const warmBefore13 = renderRuntime.warmWorkerStats();
      const multiTrackLoopTracks = [
        {
          id: "v1-loop", kind: "picture", enabled: true,
          items: [
            mediaItem("c13-l1", assets.fmp4, 0, 1, { width: 640, height: 360, sourceTime: linearMap(1, 1, 0, 1) }),
            mediaItem("c13-l2", assets.fmp4, 1, 1, { width: 640, height: 360, sourceTime: linearMap(1, 1, 1, 1) }),
            mediaItem("c13-l3", assets.fmp4, 2, 1, { width: 640, height: 360, sourceTime: linearMap(1, 1, 0, 1) }),
          ],
        },
        {
          id: "v2-pip-a", kind: "picture", enabled: true,
          items: [
            mediaItem("c13-p2", assets.fmp4, 0, 3, {
              frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 16, y: 16 },
              sourceTime: {
                pieces: [
                  { target: { start: sec(0), end: sec(3, 2) }, sourceAtStart: sec(1, 2), rate: { numerator: 1, denominator: 1 } },
                  { target: { start: sec(3, 2), end: sec(3) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } },
                ],
              },
            }),
          ],
        },
        {
          id: "v3-pip-b", kind: "picture", enabled: true,
          items: [
            mediaItem("c13-p3", assets.fmp4, 0, 3, {
              frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 464, y: 16 },
              sourceTime: {
                pieces: [
                  { target: { start: sec(0), end: sec(1) }, sourceAtStart: sec(1), rate: { numerator: 1, denominator: 1 } },
                  { target: { start: sec(1), end: sec(3) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } },
                ],
              },
            }),
          ],
        },
        {
          id: "v4-pip-c", kind: "picture", enabled: true,
          items: [
            mediaItem("c13-p4", assets.fmp4, 0, 3, {
              frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 16, y: 254 },
              sourceTime: {
                pieces: [
                  { target: { start: sec(0), end: sec(7, 4) }, sourceAtStart: sec(1, 4), rate: { numerator: 1, denominator: 1 } },
                  { target: { start: sec(7, 4), end: sec(3) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } },
                ],
              },
            }),
          ],
        },
        {
          id: "v5-classic", kind: "picture", enabled: true,
          items: [
            mediaItem("c13-p5", assets.classicAv, 0, 3, {
              frame: { width: 160, height: 90, fit: "cover" }, transform: { x: 464, y: 254 },
            }),
          ],
        },
      ];

      // 13a: Pass 1 + Pass 2 on the same warm worker (guards P0-2 pendingDecoderSlots + P0-3 per-stream L1 + GpuTextureLedger)
      const check13a = (label) => ({ exec }) => {
        assert(exec.capture === "webcodecs", `${label}: expected webcodecs capture, got ${exec.capture}`);
        assert(exec.fallbackReason === undefined, `${label}: unexpected fallback ${exec.fallbackReason}`);
        assert(exec.timings?.decoderMode && exec.timings.decoderMode !== "none",
          `${label}: expected WebCodecs decode, got ${exec.timings?.decoderMode}`);
        if (requireHw) {
          assert(exec.timings.decoderMode === "hw", `${label}: --require-hw expected hw decode, got ${exec.timings.decoderMode}`);
        }
        assert((exec.timings?.decoderResets ?? 0) <= 10,
          `${label}: excessive decoderResets=${exec.timings?.decoderResets} (per-stream L1 / warm-reuse regression)`);
        assert((exec.timings?.peakSurfaces ?? 0) <= 24,
          `${label}: unbounded peakSurfaces=${exec.timings?.peakSurfaces} (GpuTextureLedger regression)`);
      };

      const p1Res13 = await runExportCase({
        name: "13a-multitrack-loop-p1",
        width: 640,
        height: 360,
        expectedFrames: 90,
        smartRender: false,
        pictureTracks: multiTrackLoopTracks,
        check: check13a("13a-multitrack-loop-p1"),
      });
      const p2Res13 = await runExportCase({
        name: "13a-multitrack-loop-p2",
        width: 640,
        height: 360,
        expectedFrames: 90,
        smartRender: false,
        pictureTracks: multiTrackLoopTracks,
        check: check13a("13a-multitrack-loop-p2"),
      });

      // 13b: Real reverse playback (rate = -1/1) on a 60-frame B-frame GOP (-bf 3 -g 60)
      const revRes13 = await runExportCase({
        name: "13b-reverse-bframe",
        width: 640,
        height: 360,
        expectedFrames: 60,
        smartRender: false,
        pictureTracks: [{
          id: "v1-rev", kind: "picture", enabled: true,
          items: [
            mediaItem("c13-rev", assets.fmp4, 0, 2, {
              width: 640, height: 360,
              sourceTime: linearMap(2, 1, 2, 1, -1, 1),
            }),
          ],
        }],
        check: async ({ exec, outPath }) => {
          assert(exec.capture === "webcodecs", `13b-reverse-bframe: expected webcodecs capture, got ${exec.capture}`);
          assert(exec.fallbackReason === undefined, `13b-reverse-bframe: unexpected fallback ${exec.fallbackReason}`);
          assert(exec.timings?.decoderMode && exec.timings.decoderMode !== "none",
            `13b-reverse-bframe: expected WebCodecs decode, got ${exec.timings?.decoderMode}`);
          if (requireHw) {
            assert(exec.timings.decoderMode === "hw", `13b-reverse-bframe: --require-hw expected hw decode, got ${exec.timings.decoderMode}`);
          }
          // Block-window L2 prefill (B=16) decodes 60f in ~4 sweeps instead of O(G^2) ~59 resets.
          assert((exec.timings?.decoderResets ?? 0) <= 10,
            `13b-reverse-bframe: excessive decoderResets=${exec.timings?.decoderResets} on 60f reverse B-frame GOP (block-window L2 prefill regression)`);
          assert((exec.timings?.peakSurfaces ?? 0) <= 24,
            `13b-reverse-bframe: unbounded peakSurfaces=${exec.timings?.peakSurfaces}`);
          // Verify genuine reverse frame order against the source clip scaled to 640x360.
          const [revF0, revF59, srcF1, srcF59] = await Promise.all([
            decodeFrameRgb24(outPath, 0),
            decodeFrameRgb24(outPath, 59),
            decodeFrameRgb24(fmp4Path, 1, "scale=640:360:flags=bicubic"),
            decodeFrameRgb24(fmp4Path, 59, "scale=640:360:flags=bicubic"),
          ]);
          const madF0VsEnd = meanAbsRgbDiff(revF0, srcF59);
          const madF0VsStart = meanAbsRgbDiff(revF0, srcF1);
          const madF59VsStart = meanAbsRgbDiff(revF59, srcF1);
          const madF59VsEnd = meanAbsRgbDiff(revF59, srcF59);
          assert(madF0VsEnd < madF0VsStart && madF0VsEnd < 12,
            `13b-reverse-bframe: f0 did not match reversed tail (vsEnd=${madF0VsEnd.toFixed(2)}, vsStart=${madF0VsStart.toFixed(2)})`);
          assert(madF59VsStart < madF59VsEnd && madF59VsStart < 12,
            `13b-reverse-bframe: f59 did not match reversed head (vsStart=${madF59VsStart.toFixed(2)}, vsEnd=${madF59VsEnd.toFixed(2)})`);
        },
      });
      const warmAfter13 = renderRuntime.warmWorkerStats();
      assertWarmWorkerReused(warmBefore13, warmAfter13, 3, "13-multitrack-loop-and-reverse");
      const c13WallMs = Math.round(performance.now() - c13T0);
      console.log(`  PASS 13-multitrack-loop-and-reverse | loop5Track(p1Rst=${p1Res13.exec.timings?.decoderResets ?? 0}, p2Rst=${p2Res13.exec.timings?.decoderResets ?? 0}) | reverse60f(rst=${revRes13.exec.timings?.decoderResets ?? 0}, ${revRes13.exec.throughputFps}fps) | ${(c13WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("13-multitrack-loop-and-reverse", c13WallMs, {
        frames: 60,
        fps: revRes13.exec.throughputFps ?? 0,
        resets: revRes13.exec.timings?.decoderResets ?? 0,
        surf: revRes13.exec.timings?.peakSurfaces ?? 0,
      });
    }

    // -------------------------------------------------------------------------
    // 14: R1 Render Truth Foundation Contracts
    //   14a: Exact rational clock & hold keyframe boundary (at="1/3" and edge="end" at="-2/3" -> exact frame 10 at 30fps)
    //   14b: WGSL compile-time structural checks + WebGPU/Dawn fail-loud validation (zero silent black/exit-0 exports)
    //   14c: Objective NLE render fidelity diagnostics (slow-mo frame repeat + stationary video motion-blur)
    //   14d: Core `hypit` Pack seeding, ready projection, and no-downgrade contract
    // -------------------------------------------------------------------------
    if (shouldRun("14-r1-render-truth-contracts")) {
      const c14T0 = performance.now();
      const w14 = 320;
      const h14 = 180;

      // 14a: Rational hold keyframe boundary truth (frame 9 stays red; frame 10 snaps to green left + blue right)
      await runExportCase({
        name: "14a-rational-hold-boundary",
        width: w14,
        height: h14,
        fps: 30,
        expectedFrames: 30,
        smartRender: false,
        pictureTracks: [
          {
            id: "r1-bg",
            kind: "picture",
            enabled: true,
            items: [{
              id: "r1-bg-red",
              kind: "present",
              source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0),
              duration: sec(1),
              enabled: true,
              sourceTime: linearMap(1, 1),
              parameters: { kind: "rectangle", fill: { color: "#d82020", opacity: 1 }, stroke: { width: 0 } },
              picture: { frame: { width: w14, height: h14, fit: "fill" } },
            }],
          },
          {
            id: "r1-left-start-edge",
            kind: "picture",
            enabled: true,
            items: [{
              id: "r1-green-hold",
              kind: "present",
              source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0),
              duration: sec(1),
              enabled: true,
              sourceTime: linearMap(1, 1),
              parameters: { kind: "rectangle", fill: { color: "#18d850", opacity: 1 }, stroke: { width: 0 } },
              picture: {
                frame: { width: w14 / 2, height: h14, fit: "fill" },
                transform: { x: 0, y: 0 },
                animations: {
                  opacity: {
                    keyframes: [
                      { at: sec(0), value: 0, easing: "hold" },
                      { at: sec(1, 3), value: 1, easing: "hold" },
                    ],
                  },
                },
              },
            }],
          },
          {
            id: "r1-right-end-edge",
            kind: "picture",
            enabled: true,
            items: [{
              id: "r1-blue-end-hold",
              kind: "present",
              source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0),
              duration: sec(1),
              enabled: true,
              sourceTime: linearMap(1, 1),
              parameters: { kind: "rectangle", fill: { color: "#2060e8", opacity: 1 }, stroke: { width: 0 } },
              picture: {
                frame: { width: w14 / 2, height: h14, fit: "fill" },
                transform: { x: w14 / 2, y: 0 },
                animations: {
                  opacity: {
                    keyframes: [
                      { at: sec(0), value: 0, easing: "hold" },
                      { at: sec(-2, 3), edge: "end", value: 1, easing: "hold" },
                    ],
                  },
                },
              },
            }],
          },
        ],
        check: async ({ outPath }) => {
          const sampleRgb = (buf, x, y) => {
            const off = (y * w14 + x) * 3;
            return [buf[off], buf[off + 1], buf[off + 2]];
          };
          const [rgbF9, rgbF10] = await Promise.all([
            decodeFrameRgb24(outPath, 9),
            decodeFrameRgb24(outPath, 10),
          ]);
          const f9Left = sampleRgb(rgbF9, 80, 90);
          const f9Right = sampleRgb(rgbF9, 240, 90);
          const f10Left = sampleRgb(rgbF10, 80, 90);
          const f10Right = sampleRgb(rgbF10, 240, 90);
          assert(f9Left[0] > 160 && f9Left[1] < 80 && f9Left[2] < 80,
            `14a: frame 9 left expected red before 1/3s hold, got ${JSON.stringify(f9Left)}`);
          assert(f9Right[0] > 160 && f9Right[1] < 80 && f9Right[2] < 80,
            `14a: frame 9 right expected red before end-edge -2/3s hold, got ${JSON.stringify(f9Right)}`);
          assert(f10Left[1] > 160 && f10Left[0] < 80,
            `14a: frame 10 left drifted 1-frame late (at=1/3 hold expected green), got ${JSON.stringify(f10Left)}`);
          assert(f10Right[2] > 160 && f10Right[0] < 80,
            `14a: frame 10 right drifted 1-frame late (edge=end at=-2/3 hold expected blue), got ${JSON.stringify(f10Right)}`);
        },
      });

      // 14a-long-ntsc: Exact rational clock under 30000/1001 NTSC rate at t = 10,010s (frame 300,000, zero float ULP drift)
      const ntscTick = (frames) => ({ ticks: String(frames), timeBase: { numerator: 1001, denominator: 30000 } });
      await runExportCase({
        name: "14a-long-ntsc-rational-clock",
        width: w14,
        height: h14,
        frameRate: { numerator: 30000, denominator: 1001 },
        range: { start: ntscTick(300000), end: ntscTick(300010) },
        expectedFrames: 10,
        smartRender: false,
        pictureTracks: [
          {
            id: "r1-ntsc-bg",
            kind: "picture",
            enabled: true,
            items: [{
              id: "r1-ntsc-red",
              kind: "present",
              source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: ntscTick(300000),
              duration: ntscTick(10),
              enabled: true,
              sourceTime: {
                pieces: [{
                  target: { start: ntscTick(0), end: ntscTick(10) },
                  sourceAtStart: sec(0),
                  rate: { numerator: 1, denominator: 1 },
                }],
              },
              parameters: { kind: "rectangle", fill: { color: "#d82020", opacity: 1 }, stroke: { width: 0 } },
              picture: { frame: { width: w14, height: h14, fit: "fill" } },
            }],
          },
          {
            id: "r1-ntsc-fg",
            kind: "picture",
            enabled: true,
            items: [{
              id: "r1-ntsc-green-hold",
              kind: "present",
              source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: ntscTick(300000),
              duration: ntscTick(10),
              enabled: true,
              sourceTime: {
                pieces: [{
                  target: { start: ntscTick(0), end: ntscTick(10) },
                  sourceAtStart: sec(0),
                  rate: { numerator: 1, denominator: 1 },
                }],
              },
              parameters: { kind: "rectangle", fill: { color: "#18d850", opacity: 1 }, stroke: { width: 0 } },
              picture: {
                frame: { width: w14, height: h14, fit: "fill" },
                animations: {
                  opacity: {
                    keyframes: [
                      { at: ntscTick(0), value: 0, easing: "hold" },
                      { at: ntscTick(5), value: 1, easing: "hold" },
                    ],
                  },
                },
              },
            }],
          },
        ],
        check: async ({ outPath }) => {
          const [rgbF4, rgbF5] = await Promise.all([
            decodeFrameRgb24(outPath, 4),
            decodeFrameRgb24(outPath, 5),
          ]);
          const off = (90 * w14 + 160) * 3;
          const f4 = [rgbF4[off], rgbF4[off + 1], rgbF4[off + 2]];
          const f5 = [rgbF5[off], rgbF5[off + 1], rgbF5[off + 2]];
          assert(f4[0] > 160 && f4[1] < 80,
            `14a-long-ntsc: frame 300004 expected red before exact 5-tick hold, got ${JSON.stringify(f4)}`);
          assert(f5[1] > 160 && f5[0] < 80,
            `14a-long-ntsc: frame 300005 drifted on 30000/1001 @ 10010s (expected green), got ${JSON.stringify(f5)}`);
        },
      });

      // 14a-audio-hold: Exact BigInt rational audio automation hold boundary at t = 10000 + 1/3s (exact PCM sample 16000 @ 48kHz)
      const audioHoldBase = createNleProject({ id: "case-14a-audio-hold", name: "14a-audio-hold", canvas: { width: w14, height: h14 } });
      const audioHoldProj = {
        ...audioHoldBase,
        compositions: [{
          ...audioHoldBase.compositions[0],
          audio: {
            tracks: [{
              kind: "audio",
              id: "a1-hold",
              enabled: true,
              items: [audioMediaItem("r1-audio-hold", assets.classicAv, sec(10000), sec(1), {
                sourceTime: linearMap(1, 1, 1, 2, 1, 1),
                animations: {
                  gain: {
                    keyframes: [
                      { at: sec(0), value: 0, easing: "hold" },
                      { at: sec(1, 3), value: 1, easing: "hold" },
                    ],
                  },
                },
              })],
            }],
            buses: audioHoldBase.compositions[0].audio.buses,
            crossfades: [],
          },
        }],
      };
      const doc14aAudio = "timeline-14a-audio-hold.svml";
      await writeFile(join(projRoot, doc14aAudio), serializeNleProject(audioHoldProj), "utf8");
      const audioHoldHandle = await delivery.start({
        document: doc14aAudio,
        destination: "exports/14a-audio-hold.wav",
        range: { start: sec(10000), end: sec(10001) },
        profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
      });
      const audioHoldRes = await awaitDelivery(audioHoldHandle, "14a-audio-hold");
      const pcm14a = await decodeAudioF32Mono(audioHoldRes.resource.address, 48000);
      assert(pcm14a.length >= 47900, `14a-audio-hold: unexpected PCM length ${pcm14a.length}`);
      let preMax = 0;
      for (let i = 0; i < 16000; i += 1) {
        const a = Math.abs(pcm14a[i]);
        if (a > preMax) preMax = a;
      }
      let postMax = 0;
      for (let i = 16000; i < 16200; i += 1) {
        const a = Math.abs(pcm14a[i]);
        if (a > postMax) postMax = a;
      }
      assert(preMax < 1e-4, `14a-audio-hold: expected exact silence before sample 16000 (10000+1/3s), got preMax=${preMax}`);
      assert(postMax > 0.1, `14a-audio-hold: expected immediate 440Hz signal at sample 16000 (10000+1/3s), got postMax=${postMax}`);

      // 14a-audio-loop-hold: Looping `cycle` automation with an interior `hold` at t=5/24s inside a 1/2s loop.
      // At 48kHz, cycle 2 hits sample 58000 (58000 % 64 = 16, dead center of a 64-sample block); must snap
      // with zero 64-sample block interpolation smear.
      const audioLoopBase = createNleProject({ id: "case-14a-audio-loop-hold", name: "14a-audio-loop-hold", canvas: { width: w14, height: h14 } });
      const audioLoopProj = {
        ...audioLoopBase,
        compositions: [{
          ...audioLoopBase.compositions[0],
          audio: {
            tracks: [{
              kind: "audio",
              id: "a1-loop-hold",
              enabled: true,
              items: [audioMediaItem("r1-audio-loop-hold", assets.classicAv, sec(0), sec(2), {
                sourceTime: linearMap(2, 1, 0, 1, 1, 1),
                animations: {
                  gain: {
                    loop: "cycle",
                    keyframes: [
                      { at: sec(0), value: 0, easing: "hold" },
                      { at: sec(5, 24), value: 1, easing: "hold" },
                      { at: sec(1, 2), value: 0, easing: "hold" },
                    ],
                  },
                },
              })],
            }],
            buses: audioLoopBase.compositions[0].audio.buses,
            crossfades: [],
          },
        }],
      };
      const doc14aAudioLoop = "timeline-14a-audio-loop-hold.svml";
      await writeFile(join(projRoot, doc14aAudioLoop), serializeNleProject(audioLoopProj), "utf8");
      const audioLoopHandle = await delivery.start({
        document: doc14aAudioLoop,
        destination: "exports/14a-audio-loop-hold.wav",
        profile: { audio: { sampleRate: 48000, channels: 2, format: "wav-24" } },
      });
      const audioLoopRes = await awaitDelivery(audioLoopHandle, "14a-audio-loop-hold");
      const pcm14aLoop = await decodeAudioF32Mono(audioLoopRes.resource.address, 48000);
      assert(pcm14aLoop.length >= 95900, `14a-audio-loop-hold: unexpected PCM length ${pcm14aLoop.length}`);
      let loopWrapMax = 0;
      for (let i = 48000; i < 48100; i += 1) {
        const a = Math.abs(pcm14aLoop[i]);
        if (a > loopWrapMax) loopWrapMax = a;
      }
      let loopPreMax = 0;
      for (let i = 57950; i < 58000; i += 1) {
        const a = Math.abs(pcm14aLoop[i]);
        if (a > loopPreMax) loopPreMax = a;
      }
      let loopPostMax = 0;
      // 58000 = 906 * 64 + 16; checking strictly inside [58000, 58048) ensures the step happened inside
      // the exact 64-sample block rather than lagging to the next block boundary.
      for (let i = 58000; i < 58048; i += 1) {
        const a = Math.abs(pcm14aLoop[i]);
        if (a > loopPostMax) loopPostMax = a;
      }
      assert(loopWrapMax < 1e-4,
        `14a-audio-loop-hold: expected exact silence right after cycle 2 wrap at sample 48000, got ${loopWrapMax}`);
      assert(loopPreMax < 1e-4,
        `14a-audio-loop-hold: interior hold step at cycle 2 sample 58000 smeared across 64-sample block (preMax=${loopPreMax})`);
      assert(loopPostMax > 0.1,
        `14a-audio-loop-hold: expected immediate signal inside [58000, 58048) block at cycle 2, got postMax=${loopPostMax}`);

      // 14b: WGSL compile-time rejection & WebGPU/Dawn fail-loud validation across all entrypoints
      const badWgslDir = join(projRoot, "components", "r1-wgsl-check");
      await mkdir(badWgslDir, { recursive: true });
      try {
        await writeFile(join(badWgslDir, "index.ts"), [
          'import { defineProcess, definePackage } from "@hypit/sdk";',
          "const builtinShadowPass = `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let clamp = 0.5;",
          "  let c = textureSampleLevel(u_signal, samp, in.uv, 0.0);",
          "  return vec4<f32>(clamp(c.r, 0.0, 1.0), c.g, c.b, c.a);",
          "}`;",
          "const badGroupPass = `",
          "@group(0) @binding(9) var bad_tex: texture_2d<f32>;",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  return textureSampleLevel(u_signal, samp, in.uv, 0.0);",
          "}`;",
          "const unclosedNestedCommentPass = `",
          "/* outer /* inner */ still unclosed",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  return textureSampleLevel(u_signal, samp, in.uv, 0.0);",
          "}`;",
          "const moduleShadowBPass = `",
          "var<private> b: f32 = 1.0;",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  return textureSampleLevel(u_signal, samp, in.uv, 0.0) * b;",
          "}`;",
          "const validLocalBPass = `",
          "/* nested /* comment */ ok */",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let c = textureSampleLevel(u_signal, samp, in.uv, 0.0);",
          "  let b = c.b;",
          "  return vec4<f32>(c.r, c.g, b, c.a);",
          "}`;",
          "const mkProc = (id: string, title: string, fragment: string) => defineProcess({",
          "  id, title, scopes: [\"item\"], props: {},",
          "  render: () => ({ shader: { passes: [{ id, fragment, inputs: { u_signal: \"signal\" } }] } }),",
          "});",
          'export default definePackage({ entries: [',
          '  mkProc("r1-dawn-shadow", "R1 Dawn Shadow", builtinShadowPass),',
          '  mkProc("r1-bad-group", "R1 Bad Group", badGroupPass),',
          '  mkProc("r1-unclosed-comment", "R1 Unclosed Comment", unclosedNestedCommentPass),',
          '  mkProc("r1-module-shadow-b", "R1 Module Shadow b", moduleShadowBPass),',
          '  mkProc("r1-valid-local-b", "R1 Valid Local b", validLocalBPass),',
          "] });",
        ].join("\n"), "utf8");
        await host.components.refresh();
        const diags14 = host.components.diagnostics();
        assert(diags14.length === 0, `14b: unexpected component diagnostics: ${JSON.stringify(diags14)}`);

        const makeWgslTestProj = (id, symbol) => {
          const base = createNleProject({ id, name: id, canvas: { width: w14, height: h14 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: "v1", kind: "picture", enabled: true,
                  items: [{
                    id: `${id}-item`, kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1, 3), enabled: true, sourceTime: linearMap(1, 3),
                    parameters: { kind: "rectangle", fill: { color: "#4488cc", opacity: 1 }, stroke: { width: 0 } },
                    picture: {
                      frame: { width: w14, height: h14, fit: "fill" },
                      processes: [{
                        id: `p-${symbol}`,
                        enabled: true,
                        operator: { package: "local/r1-wgsl-check", symbol },
                        parameters: {},
                      }],
                    },
                  }],
                }],
              },
            }],
          };
        };

        // 14b-1: Structural compile-time rejection (@group(0), unclosed nested /* /* */, module-scope `b` shadow)
        for (const checkSpec of [
          { symbol: "r1-bad-group", expectSubstr: "@group(0)" },
          { symbol: "r1-unclosed-comment", expectSubstr: "comment" },
          { symbol: "r1-module-shadow-b", expectSubstr: "redeclare" },
        ]) {
          const badProj = makeWgslTestProj(`case-14b-${checkSpec.symbol}`, checkSpec.symbol);
          let rejectedMsg = "";
          try {
            await prepareNleCompilation({
              host,
              document: `timeline-14b-${checkSpec.symbol}.svml`,
              snapshot: badProj,
              composition: badProj.compositions[0].id,
              pictureOnly: true,
            });
          } catch (err) {
            rejectedMsg = err instanceof Error ? err.message : String(err);
          }
          assert(rejectedMsg.toLowerCase().includes(checkSpec.expectSubstr.toLowerCase()),
            `14b-1 [${checkSpec.symbol}]: expected "${checkSpec.expectSubstr}" diagnostic, got: ${rejectedMsg || "(passed unexpectedly!)"}`);
        }

        // 14b-1-ok: Valid nested /* /* */ */ comment + function-local `let b = c.b;` MUST succeed and render still PNG cleanly!
        const validLocalProj = makeWgslTestProj("case-14b-valid-local", "r1-valid-local-b");
        const doc14bValid = "timeline-14b-valid-local.svml";
        await writeFile(join(projRoot, doc14bValid), serializeNleProject(validLocalProj), "utf8");
        const validStillHandle = await delivery.start({
          document: doc14bValid,
          destination: "exports/14b-valid-local.png",
          profile: {
            picture: {
              width: w14, height: h14, frameRate: { numerator: 30, denominator: 1 },
              background: "#000000", quality: "standard", format: "png", frames: [0],
            },
          },
        });
        const validStillRes = await awaitDelivery(validStillHandle, "14b-valid-local-b");
        const validStillRgb = await decodeFrameRgb24(validStillRes.resource.address, 0);
        const midOff14 = (90 * w14 + 160) * 3;
        assert(validStillRgb[midOff14 + 2] > 170 && validStillRgb[midOff14] < 95,
          `14b-1-ok: valid local \`let b = c.b;\` shader rendered wrong color ${JSON.stringify([validStillRgb[midOff14], validStillRgb[midOff14 + 1], validStillRgb[midOff14 + 2]])}`);

        // 14b-2: Dawn WGSL error on MP4 export (also exercises warm worker `update` RPC precompile!)
        const dawnProj = makeWgslTestProj("case-14b-dawn", "r1-dawn-shadow");
        const doc14b = "timeline-14b-dawn.svml";
        await writeFile(join(projRoot, doc14b), serializeNleProject(dawnProj), "utf8");
        let dawnFailMessage = "";
        try {
          const handle14b = await delivery.start({
            document: doc14b,
            destination: "exports/14b-dawn-should-fail.mp4",
            profile: {
              picture: {
                width: w14,
                height: h14,
                frameRate: { numerator: 30, denominator: 1 },
                background: "#000000",
                quality: "standard",
                smartRender: false,
              },
            },
          });
          await awaitDelivery(handle14b, "14b-dawn-shadow");
        } catch (err) {
          dawnFailMessage = err instanceof Error ? err.message : String(err);
        }
        const lineMatch14b = /\bline (\d+):(\d+)/u.exec(dawnFailMessage);
        assert(
          dawnFailMessage.includes("WGSL shader compilation failed")
            && lineMatch14b !== null
            && Number(lineMatch14b[1]) >= 1
            && Number(lineMatch14b[1]) <= 6,
          `14b-2: expected loud Dawn WGSL compilation error with user-relative line:col (1..6), got: ${dawnFailMessage || "(export silently succeeded!)"}`,
        );

        // 14b-3: Dawn WGSL error on still PNG delivery (`exportStills`) must ALSO fail loudly
        let stillFailMessage = "";
        try {
          const handle14bStill = await delivery.start({
            document: doc14b,
            destination: "exports/14b-dawn-still-should-fail.png",
            profile: {
              picture: {
                width: w14,
                height: h14,
                frameRate: { numerator: 30, denominator: 1 },
                background: "#000000",
                quality: "standard",
                format: "png",
                frames: [0],
              },
            },
          });
          await awaitDelivery(handle14bStill, "14b-dawn-still");
        } catch (err) {
          stillFailMessage = err instanceof Error ? err.message : String(err);
        }
        assert(stillFailMessage.includes("WGSL shader compilation failed") && /\bline [1-6]:\d+/u.test(stillFailMessage),
          `14b-3: still PNG export failed to surface Dawn WGSL error, got: ${stillFailMessage || "(silently succeeded!)"}`);

        // 14b-4: Direct `captureFrames` (`captureFrame` + `waitSubmittedWorkDone`) must preserve structured `code === "FATAL_GPU_RENDER_ERROR"` across Worker -> Page -> CDP -> Node
        const dawnCompiled14b = await prepareNleCompilation({
          host,
          document: doc14b,
          snapshot: dawnProj,
          composition: dawnProj.compositions[0].id,
          pictureOnly: true,
        });
        const dawnProgram14b = dawnCompiled14b.compilePicture({
          canvas: { width: w14, height: h14, background: "#000000", alpha: "opaque" },
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
          frames: [0],
        });
        let captureErr14b;
        try {
          await renderRuntime.video.captureFrames({
            program: dawnProgram14b,
            frames: [0],
            picture: { alpha: "opaque", matte: "#000000" },
          });
        } catch (err) {
          captureErr14b = err;
        }
        assert(
          captureErr14b instanceof Error
            && captureErr14b.code === "FATAL_GPU_RENDER_ERROR"
            && captureErr14b.message.includes("WGSL shader compilation failed"),
          `14b-4: captureFrames did not preserve structured FATAL_GPU_RENDER_ERROR code across CDP, got: ${captureErr14b instanceof Error ? `code=${captureErr14b.code} msg=${captureErr14b.message}` : String(captureErr14b)}`,
        );
      } finally {
        await rm(badWgslDir, { recursive: true, force: true });
        await host.components.refresh();
      }

      // 14c: Render fidelity diagnostics (slow-mo repeat, stationary video motion blur, <stack> motion blur, 120fps@1x no false positive, linear-srgb highlight clipping + rolloff suppression, delivery observation warnings)
      const fidBase = createNleProject({ id: "case-14c-fidelity", name: "14c-fidelity", canvas: { width: 640, height: 360 } });
      const fidProj = {
        ...fidBase,
        compositions: [{
          ...fidBase.compositions[0],
          picture: {
            ...fidBase.compositions[0].picture,
            colorSpace: "linear-srgb",
            tracks: [
              {
                id: "v1-fid",
                kind: "picture",
                enabled: true,
                items: [
                  mediaItem("r1-slowmo-clip", assets.classicAv, 0, 2, {
                    width: 640, height: 360, rateNum: 1, rateDen: 4,
                  }),
                  {
                    ...mediaItem("r1-static-mb-clip", assets.classicAv, 2, 1, { width: 640, height: 360 }),
                    picture: {
                      frame: fullFrame(640, 360),
                      motionBlur: { shutterAngle: 180, anchor: "centered" },
                    },
                  },
                  {
                    ...mediaItem("r1-highfps-120-mb-clip", assets.r2HighFps120, 3, sec(1, 2), { width: 640, height: 360 }),
                    picture: {
                      frame: fullFrame(640, 360),
                      motionBlur: { shutterAngle: 180, anchor: "centered" },
                      processes: [{
                        id: "p-lin-exp",
                        enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: { grade: { exposure: 1.5 } },
                      }],
                    },
                  },
                  {
                    ...mediaItem("r1-frozen-120-mb-clip", assets.r2HighFps120, sec(7, 2), sec(1, 2), {
                      width: 640, height: 360, rateNum: 0, rateDen: 1,
                    }),
                    picture: {
                      frame: fullFrame(640, 360),
                      motionBlur: { shutterAngle: 180, anchor: "centered" },
                    },
                  },
                ],
              },
              {
                id: "s-static-mb",
                kind: "stack",
                enabled: true,
                isolate: true,
                motionBlur: { shutterAngle: 180, anchor: "centered" },
                tracks: [{
                  id: "v-in-stack",
                  kind: "picture",
                  enabled: true,
                  items: [mediaItem("r1-stack-static-vid", assets.classicAv, 0, 1, { width: 640, height: 360 })],
                }],
              },
            ],
          },
        }],
      };
      const doc14c = "timeline-14c-fidelity.svml";
      await writeFile(join(projRoot, doc14c), serializeNleProject(fidProj), "utf8");
      const session14c = await openNleStudioProductSession({
        project: host,
        document: doc14c,
        frameExecutor: renderRuntime.video,
        delivery,
      });
      try {
        const val14c = await session14c.validate();
        assert(val14c.ok === true, `14c: expected ok=true with non-fatal warnings, got diagnostics=${JSON.stringify(val14c.diagnostics)}`);
        const warnCodes14c = new Set((val14c.warnings ?? []).map(w => `${w.code}:${w.itemId ?? ""}`));
        assert(warnCodes14c.has("slow-motion-frame-repeat:r1-slowmo-clip"),
          `14c: missing slow-motion-frame-repeat warning, got ${JSON.stringify(val14c.warnings)}`);
        assert(warnCodes14c.has("motion-blur-static-video:r1-static-mb-clip"),
          `14c: missing motion-blur-static-video warning, got ${JSON.stringify(val14c.warnings)}`);
        assert(!warnCodes14c.has("motion-blur-static-video:r1-highfps-120-mb-clip"),
          `14c: false-positive motion-blur-static-video on 120fps@1x clip! warnings=${JSON.stringify(val14c.warnings)}`);
        assert(warnCodes14c.has("motion-blur-static-video:r1-frozen-120-mb-clip"),
          `14c: missing motion-blur-static-video on 0x frozen 120fps clip! warnings=${JSON.stringify(val14c.warnings)}`);
        assert(warnCodes14c.has("motion-blur-static-video:r1-stack-static-vid"),
          `14c: missing stack-level motion-blur-static-video warning, got ${JSON.stringify(val14c.warnings)}`);
        const linWarn14c = (val14c.warnings ?? []).find(w => w.code === "linear-highlight-clipping");
        assert(linWarn14c !== undefined,
          `14c: missing linear-highlight-clipping warning in unrolled linear-srgb composition, got ${JSON.stringify(val14c.warnings)}`);
        assert(linWarn14c.message.includes("@hypit/color-fine#grade"),
          `14c: linear-highlight-clipping recommended invalid operator instead of @hypit/color-fine#grade: ${linWarn14c.message}`);
      } finally {
        await session14c.close();
      }

      // 14c-rolloff: Verify per-item rolloff only protects that item (never silences an unprotected sibling),
      // while a downstream unmasked <adjust> using the exact recommended operator suppresses the warning.
      const fidProjWithRolloff = structuredClone(fidProj);
      fidProjWithRolloff.compositions[0].picture.tracks[0].items[2].picture.processes[0].parameters.grade.rolloff = 0.4;
      const compiledRolloff = await prepareNleCompilation({
        host,
        document: doc14c,
        snapshot: fidProjWithRolloff,
        composition: fidProjWithRolloff.compositions[0].id,
        pictureOnly: true,
      });
      assert(!compiledRolloff.warnings.some(w => w.code === "linear-highlight-clipping"),
        `14c-rolloff: rolloff=0.4 on the only super-white item did not suppress linear-highlight-clipping: ${JSON.stringify(compiledRolloff.warnings)}`);

      const fidProjMixedRolloff = structuredClone(fidProjWithRolloff);
      fidProjMixedRolloff.compositions[0].picture.tracks[0].items[3].picture.processes = [{
        id: "p-lin-exp-unprotected",
        enabled: true,
        operator: { package: "@hypit/color-fine", symbol: "grade" },
        parameters: { grade: { exposure: 1.5 } },
      }];
      const compiledMixedRolloff = await prepareNleCompilation({
        host,
        document: doc14c,
        snapshot: fidProjMixedRolloff,
        composition: fidProjMixedRolloff.compositions[0].id,
        pictureOnly: true,
      });
      assert(compiledMixedRolloff.warnings.some(w => w.code === "linear-highlight-clipping"),
        `14c-rolloff: local rolloff on item A falsely silenced unprotected super-white item B: ${JSON.stringify(compiledMixedRolloff.warnings)}`);

      const fidProjGlobalAdjustRolloff = structuredClone(fidProjMixedRolloff);
      fidProjGlobalAdjustRolloff.compositions[0].picture.tracks.push({
        id: "v-adj-rolloff",
        kind: "picture",
        enabled: true,
        items: [{
          id: "adj-display-rolloff",
          kind: "adjust",
          start: sec(0),
          duration: sec(4),
          enabled: true,
          processes: [{
            id: "p-adj-grade",
            enabled: true,
            operator: { package: "@hypit/color-fine", symbol: "grade" },
            parameters: { grade: { rolloff: 0.4 } },
          }],
        }],
      });
      const compiledGlobalAdjust = await prepareNleCompilation({
        host,
        document: doc14c,
        snapshot: fidProjGlobalAdjustRolloff,
        composition: fidProjGlobalAdjustRolloff.compositions[0].id,
        pictureOnly: true,
      });
      assert(!compiledGlobalAdjust.warnings.some(w => w.code === "linear-highlight-clipping"),
        `14c-rolloff: downstream unmasked <adjust> @hypit/color-fine#grade(rolloff=0.4) did not suppress warning: ${JSON.stringify(compiledGlobalAdjust.warnings)}`);
      const warnStillHandle = await delivery.start({
        document: doc14c,
        destination: "exports/14c-warn-still.png",
        profile: {
          picture: {
            width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 },
            background: "#000000", quality: "standard", format: "png", frames: [0],
          },
        },
      });
      const warnStillObs = await awaitDeliveryObservation(warnStillHandle, "14c-delivery-warnings");
      assert((warnStillObs.warnings ?? []).some(w => w.code === "slow-motion-frame-repeat"),
        `14c-delivery: completed delivery observation omitted fidelity warnings: ${JSON.stringify(warnStillObs.warnings)}`);

      // 14d: Core `hypit` Pack seeding, ready projection, and no-downgrade contract
      const packTestRoot = join(workDir, "r1-pack-test");
      const packs14 = openNodeApplicationPacks({
        dataRoot: packTestRoot,
        catalogUrl: () => undefined,
        watch: false,
        corePackages: [{
          slug: "motion-fine",
          directory: join(repoRoot, "packages", "motion-fine"),
        }],
        coreManifest: {
          format: "hypit.pack.v1",
          id: "hypit",
          version: "1.0.0",
          title: "Hypit Core",
        },
      });
      try {
        const obs14 = await packs14.observe();
        const core14 = obs14.packs.find(p => p.id === "hypit");
        assert(
          core14?.version === "1.0.0"
          && core14?.state === "ready"
          && core14?.components?.some(c => c.package === "@hypit/motion-fine"),
          `14d: expected core hypit Pack ready with @hypit/motion-fine, got ${JSON.stringify(core14)}`,
        );
        // Bumping disk version simulates a CDN update; re-opening must NEVER downgrade it.
        const diskManifestPath = join(packTestRoot, "packs", "hypit", "pack.json");
        await writeFile(diskManifestPath, JSON.stringify({
          format: "hypit.pack.v1",
          id: "hypit",
          version: "2.0.0",
          title: "Hypit Core",
        }, null, 2));
        const packs14b = openNodeApplicationPacks({
          dataRoot: packTestRoot,
          catalogUrl: () => undefined,
          watch: false,
          corePackages: [{
            slug: "motion-fine",
            directory: join(repoRoot, "packages", "motion-fine"),
          }],
          coreManifest: {
            format: "hypit.pack.v1",
            id: "hypit",
            version: "1.0.0",
            title: "Hypit Core",
          },
        });
        try {
          const obs14b = await packs14b.observe();
          const core14b = obs14b.packs.find(p => p.id === "hypit");
          assert(core14b?.version === "2.0.0",
            `14d: expected core Pack 2.0.0 to be preserved without downgrade, got ${JSON.stringify(core14b)}`);
        } finally {
          await packs14b.close?.();
        }
      } finally {
        await packs14.close?.();
      }

      const c14WallMs = Math.round(performance.now() - c14T0);
      console.log(`  PASS 14-r1-render-truth-contracts | hold(30fps+ntsc@10010s+audio@16000) | wgsl(compile+mp4+still+cdp-code) | fidelity(5 checks+delivery) | corePack(1.0.0->2.0.0) | ${(c14WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("14-r1-render-truth-contracts", c14WallMs);
    }

    // -------------------------------------------------------------------------
    // 15: R2 Continuous Spacetime Video & WebGPU Bidirectional Optical Flow:
    //   15a. 0.25x slow-motion optical-flow reconstruction (zero repeated frames, predicted
    //        centroid trajectory, sharp non-ghosted core/fringe, plus hard scene-cut guard).
    //   15b. In-frame pixel-motion-blur (RSMB-style) on stationary 1x video layer (directional
    //        blur along motion axis, untouched static background).
    //   15c. 4x fast-forward <motion-blur shutter-angle="360"> continuous sub-frame shutter
    //        fusion vs 1x zero-ghost centering, plus R2 fidelity diagnostic suppression.
    // -------------------------------------------------------------------------
    if (shouldRun("15-r2-spacetime-optical-flow")) {
      const c15T0 = performance.now();
      const w15 = 320;
      const h15 = 180;
      const lumaAt = (buf, x, y) => {
        const off = (y * w15 + x) * 3;
        return 0.2126 * buf[off] + 0.7152 * buf[off + 1] + 0.0722 * buf[off + 2];
      };
      const brightCentroidX = (buf, yMin = 56, yMax = 124, thresh = 110) => {
        let sumW = 0;
        let sumX = 0;
        for (let y = yMin; y < yMax; y += 1) {
          for (let x = 0; x < w15; x += 1) {
            const wgt = Math.max(0, lumaAt(buf, x, y) - thresh);
            if (wgt > 0) {
              sumW += wgt;
              sumX += wgt * x;
            }
          }
        }
        return sumW > 0 ? sumX / sumW : NaN;
      };
      const regionMeanLuma = (buf, x0, y0, x1, y1) => {
        let sum = 0;
        let count = 0;
        for (let y = Math.max(0, y0); y < Math.min(h15, y1); y += 1) {
          for (let x = Math.max(0, x0); x < Math.min(w15, x1); x += 1) {
            sum += lumaAt(buf, x, y);
            count += 1;
          }
        }
        return count > 0 ? sum / count : 0;
      };
      const rectMad = (a, b, x0, y0, x1, y1) => {
        let sum = 0;
        let count = 0;
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x < x1; x += 1) {
            const off = (y * w15 + x) * 3;
            sum += Math.abs(a[off] - b[off]) + Math.abs(a[off + 1] - b[off + 1]) + Math.abs(a[off + 2] - b[off + 2]);
            count += 3;
          }
        }
        return sum / Math.max(1, count);
      };

      // 15a: 0.25x slow-motion optical-flow reconstruction
      const slowItem15 = {
        ...mediaItem("r2-of-slow", assets.r2MovingBox, 0, 1, {
          width: w15,
          height: h15,
          rateNum: 1,
          rateDen: 4,
        }),
        reconstruction: {
          using: { package: "@hypit/motion-fine", symbol: "optical-flow" },
          parameters: {},
        },
      };
      await runExportCase({
        name: "15a-r2-optical-flow-slowmo",
        width: w15,
        height: h15,
        expectedFrames: 30,
        pictureTracks: [{ id: "v1-15a", kind: "picture", enabled: true, items: [slowItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15a-r2-optical-flow-slowmo", exec);
          const f4 = await decodeFrameRgb24(outPath, 4);
          const f5 = await decodeFrameRgb24(outPath, 5);
          const f6 = await decodeFrameRgb24(outPath, 6);
          const f7 = await decodeFrameRgb24(outPath, 7);
          const f8 = await decodeFrameRgb24(outPath, 8);
          const d45 = meanAbsRgbDiff(f4, f5);
          const d56 = meanAbsRgbDiff(f5, f6);
          const d67 = meanAbsRgbDiff(f6, f7);
          const d78 = meanAbsRgbDiff(f7, f8);
          assert(d45 > 0.6 && d56 > 0.6 && d67 > 0.6 && d78 > 0.6,
            `15a: optical-flow 0.25x repeated frames detected (MAD=${d45.toFixed(2)},${d56.toFixed(2)},${d67.toFixed(2)},${d78.toFixed(2)})`);
          const c4 = brightCentroidX(f4);
          const c5 = brightCentroidX(f5);
          const c6 = brightCentroidX(f6);
          const c7 = brightCentroidX(f7);
          const c8 = brightCentroidX(f8);
          assert(c4 < c5 && c5 < c6 && c6 < c7 && c7 < c8,
            `15a: non-monotonic optical-flow centroid trajectory (${[c4, c5, c6, c7, c8].map(v => v.toFixed(1)).join(" -> ")})`);
          const expectedMid = (c4 + c8) / 2;
          assert(Math.abs(c6 - expectedMid) <= 3.0,
            `15a: midpoint centroid ${c6.toFixed(2)} deviated from expected ${expectedMid.toFixed(2)}`);
          // Sharpness & anti-ghost check at midpoint f6 (alpha=0.5): core at (c6, 90) stays bright solid,
          // while trailing vacated fringe [c4-23 .. c4-17] (present in f4 but NOT in f6/f8) stays dark background.
          const coreLuma = regionMeanLuma(f6, Math.round(c6) - 8, 82, Math.round(c6) + 8, 98);
          const ghostFringeLuma = regionMeanLuma(f6, Math.round(c4) - 23, 78, Math.round(c4) - 18, 102);
          assert(coreLuma >= 180,
            `15a: midpoint optical-flow object core looks washed out (coreLuma=${coreLuma.toFixed(1)}, expected >= 180)`);
          assert(ghostFringeLuma <= 75,
            `15a: midpoint optical-flow shows double-exposure ghosting at vacated fringe (fringeLuma=${ghostFringeLuma.toFixed(1)}, expected <= 75)`);
        },
      });

      // 15a-cut: scene-cut guard across hard shot boundary (source frame 19 -> 20)
      const cutItem15 = {
        ...mediaItem("r2-of-cut", assets.r2MovingBox, sec(0), sec(1, 3), {
          width: w15,
          height: h15,
          sourceTime: linearMap(1, 3, 19, 30, 1, 4),
        }),
        reconstruction: {
          using: { package: "@hypit/motion-fine", symbol: "optical-flow" },
          parameters: {},
        },
      };
      await runExportCase({
        name: "15a-r2-optical-flow-cut-guard",
        width: w15,
        height: h15,
        expectedFrames: 10,
        pictureTracks: [{ id: "v1-15a-cut", kind: "picture", enabled: true, items: [cutItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15a-r2-optical-flow-cut-guard", exec);
          const f0 = await decodeFrameRgb24(outPath, 0); // source 19.0 (blue shot)
          const f2 = await decodeFrameRgb24(outPath, 2); // source 19.5 (mid-cut)
          const f4 = await decodeFrameRgb24(outPath, 4); // source 20.0 (orange shot)
          const distToA = meanAbsRgbDiff(f2, f0);
          const distToB = meanAbsRgbDiff(f2, f4);
          assert(Math.min(distToA, distToB) < 14,
            `15a-cut: scene-cut guard failed to snap cleanly (distToA=${distToA.toFixed(2)}, distToB=${distToB.toFixed(2)})`);
        },
      });

      // 15b: In-frame pixel-motion-blur on stationary 1x video layer
      const pmbItem15 = mediaItem("r2-pmb-clip", assets.r2MovingBox, sec(0), sec(2, 3), {
        width: w15,
        height: h15,
        processes: [{
          id: "p-r2-pmb",
          enabled: true,
          operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
          parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 48 },
        }],
      });
      await runExportCase({
        name: "15b-r2-pixel-motion-blur",
        width: w15,
        height: h15,
        expectedFrames: 20,
        pictureTracks: [{ id: "v1-15b", kind: "picture", enabled: true, items: [pmbItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15b-r2-pixel-motion-blur", exec);
          const src6 = await decodeFrameRgb24(r2MovingBoxPath, 6);
          const out6 = await decodeFrameRgb24(outPath, 6);
          // Background far from the moving box remains crisp & untouched
          const bgMad = rectMad(src6, out6, 4, 4, 60, 44);
          assert(bgMad < 4.5, `15b: static background was blurred/corrupted (bgMad=${bgMad.toFixed(2)})`);
          // Horizontal bright-pixel span along y=90 widens significantly due to horizontal motion blur
          const spanWidth = (buf) => {
            let count = 0;
            for (let x = 0; x < w15; x += 1) {
              if (lumaAt(buf, x, 90) > 58) count += 1;
            }
            return count;
          };
          const srcSpanX = spanWidth(src6);
          const outSpanX = spanWidth(out6);
          assert(outSpanX >= srcSpanX + 6,
            `15b: pixel-motion-blur did not widen horizontal motion streak (src=${srcSpanX}px, out=${outSpanX}px)`);
          // Vertical span at object center stays tight (proving directional blur along velocity, not isotropic blur)
          const cx = Math.round(brightCentroidX(out6));
          let outSpanY = 0;
          for (let y = 0; y < h15; y += 1) {
            if (lumaAt(out6, cx, y) > 58) outSpanY += 1;
          }
          assert(outSpanY <= 54,
            `15b: vertical extent expanded too much (outSpanY=${outSpanY}px, expected <= 54px for horizontal motion)`);

          // 15b-still & 15b-sheet: Multi-entrypoint equivalence — single still PNG (`frames: [6]`) and
          // 3-frame contact sheet (`frames: [0, 6, 12]`) MUST match MP4 frame 6 PMB blur (zero 0px fallback!).
          const still15bHandle = await delivery.start({
            document: "timeline.svml",
            destination: "exports/15b-pmb-still-f6.png",
            profile: {
              picture: {
                width: w15,
                height: h15,
                frameRate: { numerator: 30, denominator: 1 },
                background: "#101418",
                quality: "standard",
                format: "png",
                frames: [6],
              },
            },
          });
          const still15bRes = await awaitDelivery(still15bHandle, "15b-pmb-still-f6");
          const still6 = await decodeFrameRgb24(still15bRes.resource.address, 0);
          const stillSpanX = spanWidth(still6);
          const stillVsMp4Mad = meanAbsRgbDiff(out6, still6);
          assert(stillSpanX >= srcSpanX + 6,
            `15b-still: single still PNG PMB collapsed (src=${srcSpanX}px, still=${stillSpanX}px, mp4=${outSpanX}px)`);
          assert(stillVsMp4Mad < 6.0,
            `15b-still: single still PNG diverged from MP4 frame 6 (MAD=${stillVsMp4Mad.toFixed(2)}, expected < 6.0)`);

          const sheetSpec15b = { columns: 3, rows: 1, labels: false, cellWidth: w15, cellHeight: h15 };
          const sheet15bHandle = await delivery.start({
            document: "timeline.svml",
            destination: "exports/15b-pmb-sheet.png",
            profile: {
              picture: {
                width: w15,
                height: h15,
                frameRate: { numerator: 30, denominator: 1 },
                background: "#101418",
                quality: "standard",
                format: "png",
                frames: [0, 6, 12],
                sheet: sheetSpec15b,
              },
            },
          });
          const sheet15bRes = await awaitDelivery(sheet15bHandle, "15b-pmb-sheet");
          const geom15b = computeContactSheetGeometry({
            columns: 3,
            rows: 1,
            cellWidth: w15,
            cellHeight: h15,
            labels: false,
          });
          const cell1X = geom15b.outerPad + geom15b.tileWidth + geom15b.gap + geom15b.border;
          const cell1Y = geom15b.outerPad + geom15b.border;
          const sheetCell6 = await decodeFrameRgb24(
            sheet15bRes.resource.address,
            0,
            `crop=${w15}:${h15}:${cell1X}:${cell1Y}`,
          );
          const sheetVsStillMad = meanAbsRgbDiff(still6, sheetCell6);
          assert(sheetVsStillMad < 1.5,
            `15b-sheet: contact sheet frame 6 cell diverged from single still PNG (MAD=${sheetVsStillMad.toFixed(2)})`);
        },
      });

      // 15c: 4x fast-forward <motion-blur shutter-angle="360"> continuous sub-frame shutter fusion
      //      AND 1x <motion-blur shutter-angle="360"> zero-ghost verification
      const fastMbItem15 = {
        ...mediaItem("r2-4x-mb", assets.r2FastBars, sec(0), sec(1, 2), {
          width: w15,
          height: h15,
          rateNum: 4,
          rateDen: 1,
        }),
        picture: {
          frame: fullFrame(w15, h15),
          motionBlur: { shutterAngle: 360, anchor: "centered" },
        },
      };
      await runExportCase({
        name: "15c-r2-fast-shutter-fusion",
        width: w15,
        height: h15,
        expectedFrames: 15,
        pictureTracks: [{ id: "v1-15c", kind: "picture", enabled: true, items: [fastMbItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15c-r2-fast-shutter-fusion", exec);
          const out4 = await decodeFrameRgb24(outPath, 4);
          let litCols = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(out4, x, 90) > 52) litCols += 1;
          }
          assert(litCols >= 18,
            `15c: 4x fast-forward <motion-blur> failed to fuse multi-frame sub-samples (litCols=${litCols}px, expected >= 18px vs 10px bar)`);
        },
      });

      // Helper: top-band red animated marker (y=6..16, 16px/f) inside an isolated <stack motionBlur> so
      // Stage 2 cannot fold the shutter away, proving runtime Voronoi centering on the stationary video below!
      const makeShutterMarkerTrack = (idPrefix) => ({
        id: `${idPrefix}-marker`,
        kind: "picture",
        enabled: true,
        items: [{
          id: `${idPrefix}-marker-item`,
          kind: "present",
          source: "component",
          component: { package: "@hypit/picture-elements", symbol: "shape" },
          start: sec(0),
          duration: sec(1, 2),
          enabled: true,
          sourceTime: linearMap(1, 2),
          parameters: { kind: "rectangle", fill: { color: "#ff2020", opacity: 1 }, stroke: { width: 0 } },
          picture: {
            frame: { width: 10, height: 10, fit: "fill" },
            transform: { x: 20, y: 6 },
            animations: {
              position: {
                type: "vec2",
                keyframes: [
                  { at: sec(0), value: [20, 6] },
                  { at: sec(1, 2), value: [260, 6] },
                ],
              },
            },
          },
        }],
      });
      const countRedMarkerCols = (buf, y = 11) => {
        let cols = 0;
        for (let x = 0; x < w15; x += 1) {
          const off = (y * w15 + x) * 3;
          if (buf[off] - buf[off + 2] > 32) cols += 1;
        }
        return cols;
      };

      // 15c-1x: Verify 1x video inside an ACTIVE <motion-blur shutter-angle="360"> stack does NOT ghost
      // across neighboring frames (animated red marker proves Stage 2 kept the shutter live at runtime).
      const oneXMbItem15 = mediaItem("r2-1x-mb", assets.r2FastBars, sec(0), sec(1, 2), {
        width: w15,
        height: h15,
        rateNum: 1,
        rateDen: 1,
      });
      await runExportCase({
        name: "15c-r2-1x-shutter-no-ghost",
        width: w15,
        height: h15,
        expectedFrames: 15,
        pictureTracks: [{
          id: "s-15c-1x",
          kind: "stack",
          enabled: true,
          isolate: true,
          motionBlur: { shutterAngle: 360, anchor: "centered" },
          tracks: [
            { id: "v1-15c-1x", kind: "picture", enabled: true, items: [oneXMbItem15] },
            makeShutterMarkerTrack("v2-15c-1x"),
          ],
        }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15c-r2-1x-shutter-no-ghost", exec);
          const out4 = await decodeFrameRgb24(outPath, 4);
          const markerCols = countRedMarkerCols(out4);
          assert(markerCols >= 16,
            `15c-1x: stack <motion-blur> was folded or inactive at runtime (red marker width=${markerCols}px, expected >= 16px vs 10px bar)`);
          let litCols = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(out4, x, 90) > 52) litCols += 1;
          }
          assert(litCols <= 13,
            `15c-1x: 1x video under active <motion-blur> ghosted neighboring frames (litCols=${litCols}px, expected <= 13px for 10px bar)`);
        },
      });

      // 15d: R2 fidelity diagnostics: optical-flow slow-mo & 4x fast-forward <motion-blur> emit zero warnings
      const fid15Base = createNleProject({ id: "case-15d-fidelity", name: "15d-fidelity", canvas: { width: w15, height: h15 } });
      const fid15Proj = {
        ...fid15Base,
        compositions: [{
          ...fid15Base.compositions[0],
          picture: {
            ...fid15Base.compositions[0].picture,
            tracks: [{
              id: "v1-fid15",
              kind: "picture",
              enabled: true,
              items: [slowItem15, { ...fastMbItem15, start: sec(1) }],
            }],
          },
        }],
      };
      const doc15d = "timeline-15d-fidelity.svml";
      await writeFile(join(projRoot, doc15d), serializeNleProject(fid15Proj), "utf8");
      const session15d = await openNleStudioProductSession({
        project: host,
        document: doc15d,
        frameExecutor: renderRuntime.video,
        delivery,
      });
      try {
        const val15d = await session15d.validate();
        assert(val15d.ok === true && (val15d.warnings?.length ?? 0) === 0,
          `15d: expected 0 fidelity warnings for optical-flow slow-mo + 4x shutter video, got ${JSON.stringify(val15d.warnings)}`);
      } finally {
        await session15d.close();
      }

      // 15e-1frame: Single-frame 120fps@1x clip with <motion-blur shutter-angle="360"> must NOT be marked static
      // by `isPictureTimeMapConstantOnSpans` (regression for 1-frame moving video shutter stripping).
      const singleFrame120Mb = {
        ...mediaItem("r2-120fps-1f-mb", assets.r2HighFps120, sec(0), sec(1, 30), {
          width: w15,
          height: h15,
          sourceTime: linearMap(1, 30, 4, 30, 1, 1),
        }),
        reconstruction: {
          using: { package: "@hypit/motion-fine", symbol: "nearest" },
          parameters: {},
        },
        picture: {
          frame: fullFrame(w15, h15),
          // Leading 360deg shutter spans [0, +1/30) inside the single 1/30s clip, fusing all 4 120fps sub-frames.
          motionBlur: { shutterAngle: 360, anchor: "leading" },
        },
      };
      await runExportCase({
        name: "15e-r25-120fps-1frame-shutter",
        width: w15,
        height: h15,
        expectedFrames: 1,
        expectMoving: false,
        pictureTracks: [{ id: "v1-15e-1f", kind: "picture", enabled: true, items: [singleFrame120Mb] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15e-r25-120fps-1frame-shutter", exec);
          const out0 = await decodeFrameRgb24(outPath, 0);
          let litCols = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(out0, x, 90) > 52) litCols += 1;
          }
          assert(litCols >= 14,
            `15e-1f: single-frame 120fps@1x <motion-blur> was stripped as static (litCols=${litCols}px, expected >= 14px vs 8px bar)`);
        },
      });

      // 15e: 120fps footage @ 1x on 30fps timeline with <motion-blur shutter-angle="360"> (Stage 2 must NOT prune; 4 sub-frames fuse!)
      const highFpsMbItem15 = {
        ...mediaItem("r2-120fps-1x-mb", assets.r2HighFps120, sec(0), sec(1, 2), {
          width: w15,
          height: h15,
          rateNum: 1,
          rateDen: 1,
        }),
        reconstruction: {
          using: { package: "@hypit/motion-fine", symbol: "nearest" },
          parameters: {},
        },
        picture: {
          frame: fullFrame(w15, h15),
          motionBlur: { shutterAngle: 360, anchor: "centered" },
        },
      };
      await runExportCase({
        name: "15e-r25-120fps-1x-shutter",
        width: w15,
        height: h15,
        expectedFrames: 15,
        pictureTracks: [{ id: "v1-15e", kind: "picture", enabled: true, items: [highFpsMbItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15e-r25-120fps-1x-shutter", exec);
          const out4 = await decodeFrameRgb24(outPath, 4);
          let litCols = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(out4, x, 90) > 52) litCols += 1;
          }
          assert(litCols >= 14,
            `15e: 120fps @ 1x <motion-blur> failed to fuse 4 source sub-frames (litCols=${litCols}px, expected >= 14px vs 8px bar)`);
        },
      });

      // 15f: 24fps -> 30fps @ 1x inside an ACTIVE <motion-blur shutter-angle="180"> stack under both nearest & sided
      // (animated sibling keeps shutter alive at runtime; Voronoi centering keeps both boundary f5 and off-boundary f1 crisp!)
      for (const reconMode of ["nearest", "sided"]) {
        const bars24Item = {
          ...mediaItem(`r2-24to30-${reconMode}`, assets.r2Bars24, sec(0), sec(1, 2), {
            width: w15,
            height: h15,
            rateNum: 1,
            rateDen: 1,
          }),
          ...(reconMode === "nearest" ? {
            reconstruction: {
              using: { package: "@hypit/motion-fine", symbol: "nearest" },
              parameters: {},
            },
          } : {}),
        };
        await runExportCase({
          name: `15f-r25-24to30-shutter-${reconMode}`,
          width: w15,
          height: h15,
          expectedFrames: 15,
          pictureTracks: [{
            id: `s-15f-${reconMode}`,
            kind: "stack",
            enabled: true,
            isolate: true,
            motionBlur: { shutterAngle: 180, anchor: "centered" },
            tracks: [
              { id: `v1-15f-${reconMode}`, kind: "picture", enabled: true, items: [bars24Item] },
              makeShutterMarkerTrack(`v2-15f-${reconMode}`),
            ],
          }],
          check: async ({ exec, outPath }) => {
            enforceWebCodecsDecode(`15f-r25-24to30-shutter-${reconMode}`, exec);
            // Check BOTH off-boundary frame 1 (t=1/30=0.8/24) and exact boundary frame 5 (t=5/30=4/24)
            for (const fIdx of [1, 5]) {
              const outF = await decodeFrameRgb24(outPath, fIdx);
              const markerCols = countRedMarkerCols(outF);
              assert(markerCols >= 13,
                `15f-${reconMode}[f${fIdx}]: stack 180deg <motion-blur> was folded or inactive (marker=${markerCols}px, expected >= 13px)`);
              let litCols = 0;
              for (let x = 0; x < w15; x += 1) {
                if (lumaAt(outF, x, 90) > 52) litCols += 1;
              }
              assert(litCols <= 13,
                `15f-${reconMode}[f${fIdx}]: 24->30fps active 180deg shutter ghosted neighboring frame (litCols=${litCols}px, expected <= 13px for 10px bar)`);
            }
          },
        });
      }

      // 15g: Reverse -4x B-frame playback with <motion-blur shutter-angle="360"> (multi-frame fusion + bounded decoder resets via block-window L2 prefill)
      const revFastMbItem15 = {
        ...mediaItem("r2-rev4x-mb", assets.r2FastBars, sec(0), sec(1, 2), {
          width: w15,
          height: h15,
          sourceTime: linearMap(1, 2, 2, 1, -4, 1),
        }),
        picture: {
          frame: fullFrame(w15, h15),
          motionBlur: { shutterAngle: 360, anchor: "centered" },
        },
      };
      await runExportCase({
        name: "15g-r25-reverse-4x-shutter",
        width: w15,
        height: h15,
        expectedFrames: 15,
        pictureTracks: [{ id: "v1-15g", kind: "picture", enabled: true, items: [revFastMbItem15] }],
        check: async ({ exec, outPath }) => {
          assert(exec.capture === "webcodecs", `15g: expected webcodecs capture, got ${exec.capture}`);
          assert((exec.timings?.decoderResets ?? 0) <= 8,
            `15g: reverse -4x + shutter exceeded reset budget (decoderResets=${exec.timings?.decoderResets}, expected <= 8)`);
          const out4 = await decodeFrameRgb24(outPath, 4);
          let litCols = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(out4, x, 90) > 52) litCols += 1;
          }
          assert(litCols >= 18,
            `15g: reverse -4x <motion-blur> failed to fuse multi-frame sub-samples (litCols=${litCols}px, expected >= 18px)`);
        },
      });

      // 15h: Fractional <echo> (`spanFrames: 1.5, samples: 4`) on 120fps video at 1x (proves echo is no longer Math.round'd to integers!)
      const fracEchoItem15 = mediaItem("r2-frac-echo", assets.r2HighFps120, sec(0), sec(1, 2), {
        width: w15,
        height: h15,
        processes: [{
          id: "p-frac-echo",
          enabled: true,
          operator: { package: "@hypit/motion-fine", symbol: "echo" },
          parameters: { samples: 4, spanFrames: 1.5, anchor: "trailing", decay: 0.9, mode: "max" },
        }],
      });
      await runExportCase({
        name: "15h-r25-fractional-echo",
        width: w15,
        height: h15,
        expectedFrames: 15,
        pictureTracks: [{ id: "v1-15h", kind: "picture", enabled: true, items: [fracEchoItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15h-r25-fractional-echo", exec);
          // At frame 6 (120fps source f=24, x0=92), fractional offsets 0, -0.5, -1.0, -1.5 map to
          // 120fps frames 24 (x=92..100), 22 (x=86..94), 20 (x=80..88), 18 (x=74..82) -> continuous 26px trail!
          // If echo rounded offsets to integers (0,-1,-2), x=86..91 (frame 22) would have a dark gap!
          const out6 = await decodeFrameRgb24(outPath, 6);
          const halfStepLuma = regionMeanLuma(out6, 87, 70, 91, 110);
          let litCols = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(out6, x, 90) > 100) litCols += 1;
          }
          assert(halfStepLuma >= 140 && litCols >= 22,
            `15h: fractional echo (-0.5f gap check) failed (halfStepLuma=${halfStepLuma.toFixed(1)}, litCols=${litCols}px)`);
        },
      });

      // 15h-centered: Even-sample centered <echo> (`samples: 4, spanFrames: 1.5, anchor: "centered"`) has NO
      // root-integer video slot (offsets -0.75, -0.25, +0.25, +0.75); must render cleanly without provisional hold deadlock.
      const centeredEvenEchoItem15 = mediaItem("r2-centered-even-echo", assets.r2HighFps120, sec(0), sec(1, 2), {
        width: w15,
        height: h15,
        processes: [{
          id: "p-centered-even-echo",
          enabled: true,
          operator: { package: "@hypit/motion-fine", symbol: "echo" },
          parameters: { samples: 4, spanFrames: 1.5, anchor: "centered", decay: 0.9, mode: "max" },
        }],
      });
      await runExportCase({
        name: "15h-r25-centered-even-echo",
        width: w15,
        height: h15,
        expectedFrames: 15,
        pictureTracks: [{ id: "v1-15h-centered", kind: "picture", enabled: true, items: [centeredEvenEchoItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15h-r25-centered-even-echo", exec);
          // At frame 6 (120fps f=24, x0=92): offsets -0.75, -0.25, +0.25, +0.75 -> 120fps frames 21 (x=83..91),
          // 23 (x=89..97), 25 (x=95..103), 27 (x=101..109) -> continuous 26px symmetric trail centered at x=96!
          const out6 = await decodeFrameRgb24(outPath, 6);
          const leadLuma = regionMeanLuma(out6, 102, 70, 107, 110);
          const trailLuma = regionMeanLuma(out6, 84, 70, 89, 110);
          let litCols = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(out6, x, 90) > 100) litCols += 1;
          }
          assert(leadLuma >= 140 && trailLuma >= 140 && litCols >= 22,
            `15h-centered: even-sample centered echo failed (trail=${trailLuma.toFixed(1)}, lead=${leadLuma.toFixed(1)}, litCols=${litCols}px)`);
        },
      });

      // 15i: Opposing fast objects (+48px/f Red & -48px/f Blue = 15% frame width, sharing tile row 5)
      // 15i-1: Optical-flow 0.5x tracks >=15% frame-width opposing motion cleanly (6-level pyramid + median)
      const oppFlowItem = {
        ...mediaItem("r2-opp-flow", assets.r2Opposing, sec(0), sec(1, 3), {
          width: w15,
          height: h15,
          sourceTime: linearMap(1, 3, 1, 30, 1, 2),
        }),
        reconstruction: {
          using: { package: "@hypit/motion-fine", symbol: "optical-flow" },
          parameters: {},
        },
      };
      const channelCentroidX = (buf, y0, y1, scoreFn) => {
        let sumW = 0;
        let sumX = 0;
        for (let y = y0; y < y1; y += 1) {
          for (let x = 0; x < w15; x += 1) {
            const off = (y * w15 + x) * 3;
            const wgt = scoreFn(buf[off], buf[off + 1], buf[off + 2]);
            if (wgt > 0) { sumW += wgt; sumX += wgt * x; }
          }
        }
        return sumW > 0 ? sumX / sumW : NaN;
      };
      await runExportCase({
        name: "15i-r25-opposing-large-disp-flow",
        width: w15,
        height: h15,
        expectedFrames: 10,
        pictureTracks: [{ id: "v1-15i-flow", kind: "picture", enabled: true, items: [oppFlowItem] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15i-r25-opposing-large-disp-flow", exec);
          // Output f0 = src 1.0 (Red cx=90, Blue cx=230), f1 = src 1.5 (expected Red=114, Blue=206), f2 = src 2.0 (Red=138, Blue=182)
          const mid = await decodeFrameRgb24(outPath, 1);
          const redX = channelCentroidX(mid, 54, 86, (r, _g, b) => Math.max(0, r - b - 70));
          const blueX = channelCentroidX(mid, 92, 124, (r, _g, b) => Math.max(0, b - r - 70));
          assert(Math.abs(redX - 114) <= 6.5,
            `15i-flow: fast +48px/f (15% width) Red box failed to track midpoint (got ${redX.toFixed(2)}, expected ~114)`);
          assert(Math.abs(blueX - 206) <= 6.5,
            `15i-flow: fast -48px/f (15% width) Blue box failed to track midpoint (got ${blueX.toFixed(2)}, expected ~206)`);
        },
      });

      // 15i-2: Pixel-motion-blur on adjacent opposing objects (zero tile-max cancellation + signed direction anti-bleed)
      const oppPmbItem = mediaItem("r2-opp-pmb", assets.r2Opposing, sec(0), sec(2, 5), {
        width: w15,
        height: h15,
        processes: [{
          id: "p-opp-pmb",
          enabled: true,
          operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
          parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 48 },
        }],
      });
      await runExportCase({
        name: "15i-r25-opposing-pmb-antibleed",
        width: w15,
        height: h15,
        expectedFrames: 12,
        pictureTracks: [{ id: "v1-15i-pmb", kind: "picture", enabled: true, items: [oppPmbItem] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15i-r25-opposing-pmb-antibleed", exec);
          const [src2, out2] = await Promise.all([
            decodeFrameRgb24(r2OpposingPath, 2),
            decodeFrameRgb24(outPath, 2),
          ]);
          const colorSpan = (buf, y, fn) => {
            let n = 0;
            for (let x = 0; x < w15; x += 1) {
              const off = (y * w15 + x) * 3;
              if (fn(buf[off], buf[off + 1], buf[off + 2])) n += 1;
            }
            return n;
          };
          const srcRedSpan = colorSpan(src2, 70, (r, _g, b) => r - b > 40);
          const outRedSpan = colorSpan(out2, 70, (r, _g, b) => r - b > 35);
          const srcBlueSpan = colorSpan(src2, 108, (r, _g, b) => b - r > 40);
          const outBlueSpan = colorSpan(out2, 108, (r, _g, b) => b - r > 35);
          assert(outRedSpan >= srcRedSpan + 10,
            `15i-pmb: Red opposing bar blur collapsed (src=${srcRedSpan}px, out=${outRedSpan}px)`);
          assert(outBlueSpan >= srcBlueSpan + 10,
            `15i-pmb: Blue opposing bar blur collapsed (src=${srcBlueSpan}px, out=${outBlueSpan}px)`);
          // Anti-bleed: at the crossing boundary (Red bottom y=84 over Blue top y=92), check Blue doesn't bleed into Red core & vice versa
          let redBandBlueSum = 0;
          let blueBandRedSum = 0;
          let count = 0;
          for (let x = 126; x < 150; x += 1) {
            const offR = (76 * w15 + x) * 3;
            redBandBlueSum += out2[offR + 2];
            count += 1;
          }
          for (let x = 170; x < 194; x += 1) {
            const offB = (100 * w15 + x) * 3;
            blueBandRedSum += out2[offB];
          }
          assert(redBandBlueSum / count < 65 && blueBandRedSum / count < 65,
            `15i-pmb: opposing object bleed detected (blueInRed=${(redBandBlueSum / count).toFixed(1)}, redInBlue=${(blueBandRedSum / count).toFixed(1)})`);
        },
      });

      // 15j: Global flash resilience (must keep flow continuity!) vs dark low-luma scene cut (must snap!)
      const flashItem15 = {
        ...mediaItem("r2-flash-flow", assets.r2FlashDarkCut, sec(0), sec(1, 3), {
          width: w15,
          height: h15,
          sourceTime: linearMap(1, 3, 2, 30, 1, 2),
        }),
        reconstruction: {
          using: { package: "@hypit/motion-fine", symbol: "optical-flow" },
          parameters: {},
        },
      };
      await runExportCase({
        name: "15j-r25-flash-keeps-flow",
        width: w15,
        height: h15,
        expectedFrames: 10,
        pictureTracks: [{ id: "v1-15j-flash", kind: "picture", enabled: true, items: [flashItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15j-r25-flash-keeps-flow", exec);
          // f0 = src 2.0 (cx=100), f1 = src 2.5 (midpoint between normal f2 & +70 flash f3 -> expected cx=110), f2 = src 3.0 (cx=120)
          const f0 = await decodeFrameRgb24(outPath, 0);
          const f1 = await decodeFrameRgb24(outPath, 1);
          const f2 = await decodeFrameRgb24(outPath, 2);
          const bgLuma = (buf) => regionMeanLuma(buf, 4, 4, 48, 36);
          const boxCentroid = (buf) => brightCentroidX(buf, 56, 124, bgLuma(buf) + 45);
          const c0 = boxCentroid(f0);
          const c1 = boxCentroid(f1);
          const c2 = boxCentroid(f2);
          const expectedMid = (c0 + c2) / 2;
          assert(Math.abs(c1 - expectedMid) <= 4.5,
            `15j-flash: global flash falsely triggered scene-cut snap (c0=${c0.toFixed(1)}, c1=${c1.toFixed(1)}, c2=${c2.toFixed(1)}, expectedMid=${expectedMid.toFixed(1)})`);
          // Reject naive 50/50 blend (which would ALSO have centroid 110!): true warped midpoint [87..133] keeps
          // solid core around x=110 while vacated flanks [78..84] (f0 only) & [136..142] (f2 only) stay near bg1.
          const bg1 = bgLuma(f1);
          const coreLuma = regionMeanLuma(f1, Math.round(expectedMid) - 6, 84, Math.round(expectedMid) + 6, 96);
          const trailFlankLuma = regionMeanLuma(f1, Math.round(c0) - 22, 78, Math.round(c0) - 16, 102);
          const leadFlankLuma = regionMeanLuma(f1, Math.round(c2) + 16, 78, Math.round(c2) + 22, 102);
          assert(coreLuma >= 180 && coreLuma >= bg1 + 85,
            `15j-flash: midpoint box core washed out (coreLuma=${coreLuma.toFixed(1)}, bg1=${bg1.toFixed(1)})`);
          assert(trailFlankLuma <= bg1 + 30 && leadFlankLuma <= bg1 + 30,
            `15j-flash: naive blend ghosting detected on vacated flanks (trail=${trailFlankLuma.toFixed(1)}, lead=${leadFlankLuma.toFixed(1)}, bg1=${bg1.toFixed(1)})`);
        },
      });

      const darkCutItem15 = {
        ...mediaItem("r2-dark-cut", assets.r2FlashDarkCut, sec(0), sec(1, 3), {
          width: w15,
          height: h15,
          sourceTime: linearMap(1, 3, 11, 30, 1, 4),
        }),
        reconstruction: {
          using: { package: "@hypit/motion-fine", symbol: "optical-flow" },
          parameters: {},
        },
      };
      await runExportCase({
        name: "15j-r25-dark-lowluma-cut-guard",
        width: w15,
        height: h15,
        expectedFrames: 10,
        minYavg: 8,
        pictureTracks: [{ id: "v1-15j-dark", kind: "picture", enabled: true, items: [darkCutItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15j-r25-dark-lowluma-cut-guard", exec);
          const f0 = await decodeFrameRgb24(outPath, 0); // dark scene A (src 11.0)
          const f2 = await decodeFrameRgb24(outPath, 2); // mid-cut (src 11.5)
          const f4 = await decodeFrameRgb24(outPath, 4); // dark scene B (src 12.0)
          const distA = meanAbsRgbDiff(f2, f0);
          const distB = meanAbsRgbDiff(f2, f4);
          const distAB = meanAbsRgbDiff(f0, f4);
          assert(Math.min(distA, distB) < distAB * 0.25 && Math.min(distA, distB) < 4.0,
            `15j-dark-cut: dark low-luma scene cut failed to snap (distA=${distA.toFixed(2)}, distB=${distB.toFixed(2)}, distAB=${distAB.toFixed(2)})`);
        },
      });

      // 15k-1: linear-srgb HDR optical-flow slow-motion reconstruction (NF-3 linear output + perceptual flow)
      await runExportCase({
        name: "15k-r25-linear-hdr-flow",
        width: w15,
        height: h15,
        colorSpace: "linear-srgb",
        expectedFrames: 16,
        pictureTracks: [{
          id: "v1-15k-flow",
          kind: "picture",
          enabled: true,
          items: [{
            ...mediaItem("r2-linear-hdr-flow", assets.r2MovingBox, sec(0), sec(8, 15), {
              width: w15,
              height: h15,
              rateNum: 1,
              rateDen: 4,
            }),
            reconstruction: {
              using: { package: "@hypit/motion-fine", symbol: "optical-flow" },
              parameters: {},
            },
          }],
        }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15k-r25-linear-hdr-flow", exec);
          const [f4, f6, f8] = await Promise.all([
            decodeFrameRgb24(outPath, 4),
            decodeFrameRgb24(outPath, 6),
            decodeFrameRgb24(outPath, 8),
          ]);
          const bgMad = rectMad(f4, f6, 4, 4, 60, 44);
          assert(bgMad < 4.5, `15k-flow: linear-srgb optical-flow drifted static dark background (bgMad=${bgMad.toFixed(2)})`);
          const c4 = brightCentroidX(f4);
          const c6 = brightCentroidX(f6);
          const c8 = brightCentroidX(f8);
          const expectedMid = (c4 + c8) / 2;
          assert(Math.abs(c6 - expectedMid) <= 3.0,
            `15k-flow: linear-srgb optical-flow midpoint deviated (c6=${c6.toFixed(2)}, expected=${expectedMid.toFixed(2)})`);
          const coreLuma = regionMeanLuma(f6, Math.round(c6) - 8, 82, Math.round(c6) + 8, 98);
          const fringeLuma = regionMeanLuma(f6, Math.round(c4) - 23, 78, Math.round(c4) - 18, 102);
          assert(coreLuma >= 180 && fringeLuma <= 75,
            `15k-flow: linear-srgb optical-flow core/fringe check failed (core=${coreLuma.toFixed(1)}, fringe=${fringeLuma.toFixed(1)})`);
        },
      });

      // 15k-2: linear-srgb super-white HDR (+2 EV -> PMB -> -2 EV) pixel-motion-blur (NF-3)
      await runExportCase({
        name: "15k-r25-linear-hdr-pmb",
        width: w15,
        height: h15,
        colorSpace: "linear-srgb",
        expectedFrames: 20,
        pictureTracks: [{
          id: "v1-15k",
          kind: "picture",
          enabled: true,
          items: [{
            ...mediaItem("r2-linear-hdr-pmb", assets.r2MovingBox, sec(0), sec(2, 3), {
              width: w15,
              height: h15,
              processes: [
                { id: "p-hdr-up", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { grade: { exposure: 2.0 } } },
                { id: "p-hdr-pmb", enabled: true, operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" }, parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 48 } },
                { id: "p-hdr-down", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { grade: { exposure: -2.0 } } },
              ],
            }),
          }],
        }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15k-r25-linear-hdr-pmb", exec);
          const src6 = await decodeFrameRgb24(r2MovingBoxPath, 6);
          const out6 = await decodeFrameRgb24(outPath, 6);
          const bgMad = rectMad(src6, out6, 4, 4, 60, 44);
          assert(bgMad < 5.5, `15k-pmb: linear-srgb HDR PMB corrupted static background (bgMad=${bgMad.toFixed(2)})`);
          const spanWidth = (buf) => {
            let c = 0;
            for (let x = 0; x < w15; x += 1) if (lumaAt(buf, x, 90) > 58) c += 1;
            return c;
          };
          const srcSpanX = spanWidth(src6);
          const outSpanX = spanWidth(out6);
          assert(outSpanX >= srcSpanX + 6,
            `15k-pmb: linear-srgb super-white HDR PMB failed to widen horizontal streak (src=${srcSpanX}px, out=${outSpanX}px)`);
          // Super-white preservation check: if +2 EV (linear ~3.6) were clamped to 1.0 before -2 EV, sRGB core
          // luma would collapse from ~225 down to ~135! Real float16 round-trip keeps the core bright.
          const cx6 = Math.round(brightCentroidX(src6));
          const srcCoreLuma = regionMeanLuma(src6, cx6 - 6, 84, cx6 + 6, 96);
          const outCoreLuma = regionMeanLuma(out6, cx6 - 6, 84, cx6 + 6, 96);
          assert(outCoreLuma >= srcCoreLuma - 28 && outCoreLuma >= 185,
            `15k-pmb: super-white HDR values were clamped inside PMB pipeline (srcCore=${srcCoreLuma.toFixed(1)}, outCore=${outCoreLuma.toFixed(1)})`);
        },
      });

      // 15l-1: NF-5 PMB automatic `outset` on non-fullscreen 160x120 item (bright box right at right edge x=240 MUST spill cleanly outside x=240!)
      const outsetPmbItem15 = mediaItem("r2-outset-pmb", assets.r2MovingBox, sec(0), sec(2, 3), {
        frame: { width: 160, height: 120, fit: "fill", cropLeft: 0.35, cropRight: 0.115 },
        transform: { x: 80, y: 30 },
        processes: [{
          id: "p-outset-pmb",
          enabled: true,
          operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
          parameters: { shutterAngle: 360, sensitivity: 3, maxRadius: 48 },
        }],
      });
      await runExportCase({
        name: "15l-r25-pmb-item-outset",
        width: w15,
        height: h15,
        expectedFrames: 20,
        pictureTracks: [{ id: "v1-15l-outset", kind: "picture", enabled: true, items: [outsetPmbItem15] }],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("15l-r25-pmb-item-outset", exec);
          // At f=18 (continuous f17->f18->f19), bright 42px box sits at [189..231] inside [80..240) moving right -> PMB streak spills into x=[242..252]!
          const out18 = await decodeFrameRgb24(outPath, 18);
          const bgLuma = regionMeanLuma(out18, 270, 74, 310, 106);
          const outsideLuma = regionMeanLuma(out18, 241, 78, 248, 102);
          assert(outsideLuma >= bgLuma + 28,
            `15l-outset: pixel-motion-blur was hard-clipped at item boundary x=240 (outsideLuma=${outsideLuma.toFixed(1)}, bgLuma=${bgLuma.toFixed(1)})`);
        },
      });

      // 15l-2: NF-2 `requireOwnedCopy` on mutable `canvas-leaf` + nested `<motion-blur>` over `pixel-motion-blur`
      const canvasMoverDir = join(projRoot, "components", "r25-canvas-mover");
      await mkdir(canvasMoverDir, { recursive: true });
      try {
        await writeFile(join(canvasMoverDir, "scene.ts"), [
          "export default function setup(canvas: HTMLCanvasElement) {",
          "  const ctx = canvas.getContext('2d')!;",
          "  return (time: { ticks: string; timeBase: { numerator: number; denominator: number } }) => {",
          "    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;",
          "    ctx.fillStyle = '#182234';",
          "    ctx.fillRect(0, 0, canvas.width, canvas.height);",
          "    const x = Math.round(24 + sec * 30 * 22);",
          "    ctx.fillStyle = '#f2f6fa';",
          "    ctx.fillRect(x, 66, 32, 48);",
          "    ctx.fillStyle = '#fad440';",
          "    ctx.fillRect(x + 8, 78, 16, 24);",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(canvasMoverDir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r25-canvas-mover",',
          '  title: "R2.5 Canvas Mover",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: ({ clientModule }) => {",
          "    const client = clientModule();",
          "    return {",
          `      region: { x: 0, y: 0, width: ${w15}, height: ${h15} },`,
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "pure" },',
          "        dependencies: [client.dependency],",
          "        data: {},",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");
        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `15l-canvas: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        await runExportCase({
          name: "15l-r25-canvas-leaf-pmb-and-shutter",
          width: w15,
          height: h15,
          expectedFrames: 10,
          pictureTracks: [{
            id: "v1-15l-canvas",
            kind: "picture",
            enabled: true,
            items: [{
              id: "r25-canvas-item",
              kind: "present",
              source: "component",
              component: { package: "local/r25-canvas-mover", symbol: "r25-canvas-mover" },
              start: sec(0),
              duration: sec(1, 3),
              enabled: true,
              sourceTime: linearMap(1, 3),
              parameters: {},
              picture: {
                frame: { width: w15, height: h15, fit: "fill" },
                motionBlur: { shutterAngle: 180, anchor: "centered" },
                processes: [{
                  id: "p-canvas-pmb",
                  enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
                  parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 48 },
                }],
              },
            }],
          }],
          check: async ({ outPath }) => {
            const out4 = await decodeFrameRgb24(outPath, 4);
            let litCols = 0;
            for (let x = 0; x < w15; x += 1) {
              if (lumaAt(out4, x, 90) > 58) litCols += 1;
            }
            // Original canvas box is 32px wide; with PMB + 180deg shutter on +22px/f motion, horizontal streak must exceed 48px!
            assert(litCols >= 48,
              `15l-canvas: PMB on mutable canvas-leaf collapsed or aliased (litCols=${litCols}px, expected >= 48px vs 32px box)`);
          },
        });
      } finally {
        await rm(canvasMoverDir, { recursive: true, force: true });
        await host.components.refresh();
      }

      // 15m: NF-2 hot `transfers` fast-path update invalidation on pixel-motion-blur.
      // Frame 6 is first rendered with blown-out solid-white grade (zero spatial gradient -> 0px cached flow),
      // then hot-updated on the SAME warm worker via pure `update.transfers.changes` (no compositor replacement)
      // to normal contrast grade; output must recompute fresh optical flow and match cold reference pixel-for-pixel.
      {
        const hotCache = new NleCompilationCache();
        const makeHotPmbProj = (gradeParams) => {
          const base = createNleProject({ id: "case-15m-hot-transfer", name: "15m-hot-transfer", canvas: { width: w15, height: h15 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: "v1-15m",
                  kind: "picture",
                  enabled: true,
                  items: [mediaItem("r25-hot-pmb", assets.r2MovingBox, sec(0), sec(2, 3), {
                    width: w15,
                    height: h15,
                    processes: [
                      {
                        id: "p-15m-grade",
                        enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: { grade: gradeParams },
                      },
                      {
                        id: "p-15m-pmb",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
                        parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 48 },
                      },
                    ],
                  })],
                }],
              },
            }],
          };
        };
        const projHotCrushed = makeHotPmbProj({
          exposure: -4, contrast: 1, highlights: -1, shadows: -1, whites: -1, blacks: -1,
        });
        const projHotNormal = makeHotPmbProj({ exposure: 0.05 });
        const doc15m = "timeline-15m-hot-transfer.svml";
        const compOpts15m = {
          canvas: { width: w15, height: h15, background: "#101418", alpha: "opaque" },
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
        };
        const prepA = await prepareNleCompilation({
          host, document: doc15m, snapshot: projHotCrushed, composition: projHotCrushed.compositions[0].id, pictureOnly: true, cache: hotCache,
        });
        const progA = prepA.compilePicture(compOpts15m);
        const prepB = await prepareNleCompilation({
          host, document: doc15m, snapshot: projHotNormal, composition: projHotNormal.compositions[0].id, pictureOnly: true, cache: hotCache,
        });
        const progB = prepB.compilePicture(compOpts15m);
        const toState = (prog) => ({
          frameCount: prog.frameCount,
          frameRate: prog.frameRate,
          canvas: prog.canvas,
          document: prog.document,
          sources: [],
        });
        const fastDiff = diffPictureProgramState(toState(progA), toState(progB), 1, 2);
        assert(
          fastDiff.transfers.changes.length > 0
            && fastDiff.document.compositor === undefined
            && fastDiff.document.lutTables === undefined,
          `15m: expected pure transfers fast-path diff (changes=${fastDiff.transfers.changes.length}, compositorChanged=${fastDiff.document.compositor !== undefined}, lutChanged=${fastDiff.document.lutTables !== undefined})`,
        );

        const warmBefore15m = renderRuntime.warmWorkerStats();
        const blownPng = await renderRuntime.captureBackgroundFrame({
          program: progA,
          frames: [6],
          picture: { alpha: "opaque", matte: "#101418" },
        }, { format: "png" });
        const warmUpdatedPng = await renderRuntime.captureBackgroundFrame({
          program: progB,
          frames: [6],
          picture: { alpha: "opaque", matte: "#101418" },
        }, { format: "png" });
        const warmAfter15m = renderRuntime.warmWorkerStats();
        assertWarmWorkerReused(warmBefore15m, warmAfter15m, 2, "15m-hot-transfer");

        const coldRefPng = await renderRuntime.video.capture({
          program: progB,
          frames: [6],
          picture: { alpha: "opaque", matte: "#101418" },
        });

        const blownPath = join(workDir, "15m-blown.png");
        const warmUpdatedPath = join(workDir, "15m-warm-updated.png");
        const coldRefPath = join(workDir, "15m-cold-ref.png");
        await writeFile(blownPath, blownPng);
        await writeFile(warmUpdatedPath, warmUpdatedPng);
        await writeFile(coldRefPath, coldRefPng);

        const blownRgb = await decodeFrameRgb24(blownPath, 0);
        const warmUpdatedRgb = await decodeFrameRgb24(warmUpdatedPath, 0);
        const coldRefRgb = await decodeFrameRgb24(coldRefPath, 0);
        const src6Rgb15m = await decodeFrameRgb24(r2MovingBoxPath, 6);

        const countLit = (buf) => {
          let n = 0;
          for (let x = 0; x < w15; x += 1) {
            if (lumaAt(buf, x, 90) > 58) n += 1;
          }
          return n;
        };
        assert(regionMeanLuma(blownRgb, 0, 0, w15, h15) < 2,
          `15m: crushed-black grade frame was not flat black (meanLuma=${regionMeanLuma(blownRgb, 0, 0, w15, h15).toFixed(1)})`);
        const warmVsColdMad = meanAbsRgbDiff(warmUpdatedRgb, coldRefRgb);
        const srcSpan15m = countLit(src6Rgb15m);
        const warmSpan15m = countLit(warmUpdatedRgb);
        assert(warmSpan15m >= srcSpan15m + 6,
          `15m: stale optical-flow cache served 0px flow after fast-path transfers update (src=${srcSpan15m}px, warmUpdated=${warmSpan15m}px)`);
        assert(warmVsColdMad < 1.5,
          `15m: warm fast-path transfers update diverged from cold reference (MAD=${warmVsColdMad.toFixed(2)})`);
      }

      const c15WallMs = Math.round(performance.now() - c15T0);
      console.log(`  PASS 15-r2-spacetime-optical-flow | flow(0.25x+cut+15%opposing+flash+darkCut) | pmb(dir+still+sheet+opposing+hdr+outset+canvas+hotTransfer) | shutter(4x+1x+120fps+24to30+rev4x) | echo(frac) | ${(c15WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("15-r2-spacetime-optical-flow", c15WallMs);
    }

    // -------------------------------------------------------------------------
    // 16: R3.0-A Slotless SampleInstant, Video Slot Isolation & Sequential Preroll:
    //   16a. Sparse still vs full MP4 equivalence under nested temporal operators
    //        (`echo -> shutter` on 120fps video AND `pixel-motion-blur -> shutter`).
    //   16b. Shared DAG video source (`alpha-mix` masked operators) evaluating the
    //        EXACT same ProgrammeFrame `pf=23/8` simultaneously unshuttered (top half,
    //        coded frame 8) and Voronoi-shuttered hosted at `3` (bottom half, coded
    //        frame 9), verifying zero cross-contamination in `videoSlotKey`.
    //   16c. Stateful `sequential` canvas-leaf with animated `ctx.param(...)` and
    //        checkpoints: full MP4 vs cold sparse still `[10]` (historical preroll
    //        param accuracy), same-worker revisit `[10, 8, 10]` (zero double-stepping),
    //        and `pixel-motion-blur` over the sequential leaf.
    //   16d. Neighbor-active `image` + `canvas-leaf` active ONLY on `[0, 5)` sampled
    //        by trailing `<echo>` on cold sparse still `[5]` (unified NF-1 footprint
    //        across staging, `decodeImages`, and `activeRenders`).
    // -------------------------------------------------------------------------
    if (shouldRun("16-r30a-slotless-sample-instant")) {
      const c16T0 = performance.now();
      const w16 = 320;
      const h16 = 180;
      const lumaAt16 = (buf, x, y) => {
        const off = (y * w16 + x) * 3;
        return 0.2126 * buf[off] + 0.7152 * buf[off + 1] + 0.0722 * buf[off + 2];
      };
      const regionMeanLuma16 = (buf, x0, y0, x1, y1) => {
        let sum = 0;
        let count = 0;
        for (let y = Math.max(0, y0); y < Math.min(h16, y1); y += 1) {
          for (let x = Math.max(0, x0); x < Math.min(w16, x1); x += 1) {
            sum += lumaAt16(buf, x, y);
            count += 1;
          }
        }
        return count > 0 ? sum / count : 0;
      };
      const rectMad16 = (a, b, x0, y0, x1, y1) => {
        let sum = 0;
        let count = 0;
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x < x1; x += 1) {
            const off = (y * w16 + x) * 3;
            sum += Math.abs(a[off] - b[off]) + Math.abs(a[off + 1] - b[off + 1]) + Math.abs(a[off + 2] - b[off + 2]);
            count += 3;
          }
        }
        return sum / Math.max(1, count);
      };

      const writeNle = (doc, proj) => writeFile(join(projRoot, doc), serializeNleProject(proj), "utf8");

      // 16a: Sparse still [6] vs full MP4 frame 6 equivalence under nested temporal operators
      const verifyNestedSparseParity = async (tag, pictureTracks, durationFrames = 15, probeFrame = 6) => {
        const proj = createNleProject({ id: `case-${tag}`, name: tag, canvas: { width: w16, height: h16 } });
        const doc = `timeline-${tag}.svml`;
        await writeNle(doc, {
          ...proj,
          compositions: [{
            ...proj.compositions[0],
            picture: { ...proj.compositions[0].picture, tracks: pictureTracks },
          }],
        });
        const mp4Res = await awaitDelivery(await delivery.start({
          document: doc,
          destination: `exports/${tag}.mp4`,
          profile: {
            picture: {
              width: w16, height: h16,
              frameRate: { numerator: 30, denominator: 1 },
              background: "#101418",
              quality: "standard",
            },
          },
        }), `${tag}-mp4`);
        const stillRes = await awaitDelivery(await delivery.start({
          document: doc,
          destination: `exports/${tag}-still.png`,
          profile: {
            picture: {
              width: w16, height: h16,
              frameRate: { numerator: 30, denominator: 1 },
              background: "#101418",
              quality: "standard",
              format: "png",
              frames: [probeFrame],
            },
          },
        }), `${tag}-still`);
        const mp4Probe = await probeMedia(mp4Res.resource.address);
        assert(Number(mp4Probe.video?.nb_read_frames) === durationFrames,
          `${tag}: expected ${durationFrames}f MP4, got ${mp4Probe.video?.nb_read_frames}`);
        const mp4Rgb = await decodeFrameRgb24(mp4Res.resource.address, probeFrame);
        const stillRgb = await decodeFrameRgb24(stillRes.resource.address, 0);
        const mad = meanAbsRgbDiff(mp4Rgb, stillRgb);
        assert(mad < 2.5,
          `${tag}: sparse still [${probeFrame}] diverged from full MP4 frame ${probeFrame} (MAD=${mad.toFixed(2)})`);
        return { mp4Rgb, stillRgb, mp4Res, stillRes };
      };

      // 16a-1: echo -> shutter (120fps video)
      await verifyNestedSparseParity("16a-echo-over-shutter", [{
        id: "v1-16a-echo",
        kind: "picture",
        enabled: true,
        items: [{
          ...mediaItem("r30a-echo-shutter", assets.r2HighFps120, sec(0), sec(1, 2), {
            width: w16,
            height: h16,
            processes: [{
              id: "p-16a-echo",
              enabled: true,
              operator: { package: "@hypit/motion-fine", symbol: "echo" },
              parameters: { samples: 4, spanFrames: 1.5, anchor: "trailing", decay: 0.9, mode: "max" },
            }],
          }),
          picture: {
            frame: fullFrame(w16, h16),
            motionBlur: { shutterAngle: 360, anchor: "centered" },
            processes: [{
              id: "p-16a-echo",
              enabled: true,
              operator: { package: "@hypit/motion-fine", symbol: "echo" },
              parameters: { samples: 4, spanFrames: 1.5, anchor: "trailing", decay: 0.9, mode: "max" },
            }],
          },
        }],
      }]);

      // 16a-2: pixel-motion-blur -> shutter
      await verifyNestedSparseParity("16a-pmb-over-shutter", [{
        id: "v1-16a-pmb",
        kind: "picture",
        enabled: true,
        items: [{
          ...mediaItem("r30a-pmb-shutter", assets.r2MovingBox, sec(0), sec(1, 2), {
            width: w16,
            height: h16,
          }),
          picture: {
            frame: fullFrame(w16, h16),
            motionBlur: { shutterAngle: 180, anchor: "centered" },
            processes: [{
              id: "p-16a-pmb",
              enabled: true,
              operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
              parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 48 },
            }],
          },
        }],
      }]);

      // 16b: Shared DAG video source (`alpha-mix` masked operators) evaluating pf=5 both unshuttered & Voronoi-shuttered
      const shutterOpDir = join(projRoot, "components", "r30a-shutter-op");
      const seqCounterDir = join(projRoot, "components", "r30a-seq-counter");
      const seqShortPrerollDir = join(projRoot, "components", "r30a-seq-short-preroll");
      const earlyLeafDir = join(projRoot, "components", "r30a-early-leaf");
      await Promise.all([
        mkdir(shutterOpDir, { recursive: true }),
        mkdir(seqCounterDir, { recursive: true }),
        mkdir(seqShortPrerollDir, { recursive: true }),
        mkdir(earlyLeafDir, { recursive: true }),
      ]);
      try {
        await writeFile(join(shutterOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/nle/sdk";',
          "export default defineProcess({",
          '  id: "r30a-shutter-op",',
          '  title: "R3.0-A Physical Shutter",',
          '  scopes: ["item"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    temporal: {",
          '      semantics: "shutter",',
          "      samples: 4,",
          '      span: { kind: "frame", frames: ["1", "1"] },',
          '      anchor: "centered",',
          '      mode: "average",',
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await writeFile(join(seqCounterDir, "scene.ts"), [
          "export default function setup(canvas: HTMLCanvasElement) {",
          "  const ctx = canvas.getContext('2d')!;",
          "  let steps = 0;",
          "  let acc = 0;",
          "  return {",
          "    seek() { steps = 0; acc = 0; },",
          "    captureState() { return { steps, acc }; },",
          "    restoreState(snap: { steps: number; acc: number }) { steps = snap.steps; acc = snap.acc; },",
          "    render(_time: unknown, _density: number, rc: { param: <T>(name: string, fb?: T) => T }) {",
          "      const gain = Number(rc.param('stepGain', 1));",
          "      steps += 1;",
          "      acc += gain;",
          "      const topVal = Math.max(0, Math.min(255, Math.round(steps * 18)));",
          "      const botVal = Math.max(0, Math.min(255, Math.round(acc * 2.5)));",
          "      ctx.fillStyle = `rgb(${topVal}, ${Math.min(255, topVal + 10)}, 40)`;",
          "      ctx.fillRect(0, 0, canvas.width, Math.floor(canvas.height / 2));",
          "      ctx.fillStyle = `rgb(40, ${botVal}, ${Math.min(255, botVal + 10)})`;",
          "      ctx.fillRect(0, Math.floor(canvas.height / 2), canvas.width, Math.ceil(canvas.height / 2));",
          "      // Moving bar keyed by steps so PMB has real horizontal optical flow too",
          "      const bx = Math.min(canvas.width - 36, 12 + steps * 16);",
          "      ctx.fillStyle = '#ffffff';",
          "      ctx.fillRect(bx, 68, 28, 44);",
          "    },",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(seqCounterDir, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r30a-seq-counter",',
          '  title: "R3.0-A Sequential Counter",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          "    stepGain: p.number({ label: 'Step Gain', default: 1, min: 0, max: 50, animatable: true }),",
          "  },",
          "  render: ({ clientModule, animated }) => {",
          "    const client = clientModule();",
          "    return {",
          `      region: { x: 0, y: 0, width: ${w16}, height: ${h16} },`,
          "      ...(animated.any ? { animatedParams: animated.compilePictureParams(['stepGain']) } : {}),",
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "sequential", preroll: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } },',
          "        dependencies: [client.dependency],",
          "        data: {},",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");

        await writeFile(join(seqShortPrerollDir, "scene.ts"), [
          "export default function setup(canvas: HTMLCanvasElement) {",
          "  const ctx = canvas.getContext('2d')!;",
          "  let steps = 0;",
          "  return {",
          "    seek() { steps = 0; },",
          "    captureState() { return { steps }; },",
          "    restoreState(snap: { steps: number }) { steps = snap.steps; },",
          "    render() {",
          "      steps += 1;",
          "      const v = Math.max(0, Math.min(255, Math.round(steps * 18)));",
          "      ctx.fillStyle = `rgb(${v}, ${v}, 40)`;",
          "      ctx.fillRect(0, 0, canvas.width, canvas.height);",
          "    },",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(seqShortPrerollDir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r30a-seq-short-preroll",',
          '  title: "R3.0-A Short Preroll Sequential",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: ({ clientModule }) => {",
          "    const client = clientModule();",
          "    return {",
          `      region: { x: 0, y: 0, width: ${w16}, height: ${h16} },`,
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "sequential", preroll: { ticks: "3", timeBase: { numerator: 1, denominator: 30 } } },',
          "        dependencies: [client.dependency],",
          "        data: {},",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");

        await writeFile(join(earlyLeafDir, "scene.ts"), [
          "export default function setup(canvas: HTMLCanvasElement) {",
          "  const ctx = canvas.getContext('2d')!;",
          "  return () => {",
          "    ctx.clearRect(0, 0, canvas.width, canvas.height);",
          "    ctx.fillStyle = '#20f080';",
          "    ctx.fillRect(190, 40, 96, 100);",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(earlyLeafDir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r30a-early-leaf",',
          '  title: "R3.0-A Early Leaf",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: ({ clientModule }) => {",
          "    const client = clientModule();",
          "    return {",
          `      region: { x: 0, y: 0, width: ${w16}, height: ${h16} },`,
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "pure" },',
          "        dependencies: [client.dependency],",
          "        data: {},",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `16-r30a: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // 16b: Masked echo (top half, unshuttered pf=23/8 -> coded f8) + masked physical shutter
        // (bottom half, pf=23/8 hosted at 3/1 -> Voronoi-centered coded f9) on the SAME video source at frame 3.
        const topMask16b = {
          kind: "path",
          paths: [{
            id: "top-half",
            path: { closed: true, points: [{ p: [0, 0] }, { p: [1, 0] }, { p: [1, 0.5] }, { p: [0, 0.5] }] },
          }],
        };
        const botMask16b = {
          kind: "path",
          paths: [{
            id: "bot-half",
            path: { closed: true, points: [{ p: [0, 0.5] }, { p: [1, 0.5] }, { p: [1, 1] }, { p: [0, 1] }] },
          }],
        };
        const sharedSlotItem16b = mediaItem("r30a-shared-slot", assets.r2MovingBox, sec(0), sec(1, 5), {
          width: w16,
          height: h16,
          rateNum: 3,
          rateDen: 1,
          processes: [
            {
              id: "p-16b-top-echo",
              enabled: true,
              operator: { package: "@hypit/motion-fine", symbol: "echo" },
              parameters: { samples: 2, spanFrames: 0.125, anchor: "trailing", decay: 1, mode: "average" },
              mask: topMask16b,
            },
            {
              id: "p-16b-bot-shutter",
              enabled: true,
              operator: { package: "local/r30a-shutter-op", symbol: "r30a-shutter-op" },
              parameters: {},
              mask: botMask16b,
            },
          ],
        });
        const soloEchoItem16b = mediaItem("r30a-solo-echo", assets.r2MovingBox, sec(0), sec(1, 5), {
          width: w16,
          height: h16,
          rateNum: 3,
          rateDen: 1,
          processes: [{
            id: "p-16b-solo-echo",
            enabled: true,
            operator: { package: "@hypit/motion-fine", symbol: "echo" },
            parameters: { samples: 2, spanFrames: 0.125, anchor: "trailing", decay: 1, mode: "average" },
          }],
        });
        const soloShutterItem16b = mediaItem("r30a-solo-shutter", assets.r2MovingBox, sec(0), sec(1, 5), {
          width: w16,
          height: h16,
          rateNum: 3,
          rateDen: 1,
          processes: [{
            id: "p-16b-solo-shutter",
            enabled: true,
            operator: { package: "local/r30a-shutter-op", symbol: "r30a-shutter-op" },
            parameters: {},
          }],
        });
        const renderStillAt = async (tag, pictureTracks, frameIdx) => {
          const base = createNleProject({ id: `case-${tag}`, name: tag, canvas: { width: w16, height: h16 } });
          const doc = `timeline-${tag}.svml`;
          await writeNle(doc, {
            ...base,
            compositions: [{ ...base.compositions[0], picture: { ...base.compositions[0].picture, tracks: pictureTracks } }],
          });
          const res = await awaitDelivery(await delivery.start({
            document: doc,
            destination: `exports/${tag}.png`,
            profile: {
              picture: {
                width: w16, height: h16,
                frameRate: { numerator: 30, denominator: 1 },
                background: "#101418",
                quality: "standard",
                format: "png",
                frames: [frameIdx],
              },
            },
          }), tag);
          return await decodeFrameRgb24(res.resource.address, 0);
        };
        const [sharedRgb16b, soloEchoRgb16b, soloShutterRgb16b] = await Promise.all([
          renderStillAt("16b-shared-slot", [{ id: "v1-16b-shared", kind: "picture", enabled: true, items: [sharedSlotItem16b] }], 3),
          renderStillAt("16b-solo-echo", [{ id: "v1-16b-solo", kind: "picture", enabled: true, items: [soloEchoItem16b] }], 3),
          renderStillAt("16b-solo-shutter", [{ id: "v1-16b-solo-sh", kind: "picture", enabled: true, items: [soloShutterItem16b] }], 3),
        ]);
        const topVsSoloMad16b = rectMad16(sharedRgb16b, soloEchoRgb16b, 0, 0, w16, 86);
        const botVsSoloMad16b = rectMad16(sharedRgb16b, soloShutterRgb16b, 0, 94, w16, h16);
        const topF8OnlyLuma = regionMeanLuma16(sharedRgb16b, 118, 70, 127, 86);
        const topF10OnlyLuma = regionMeanLuma16(sharedRgb16b, 177, 70, 185, 86);
        const botF8OnlyLuma = regionMeanLuma16(sharedRgb16b, 118, 94, 127, 110);
        const botF10OnlyLuma = regionMeanLuma16(sharedRgb16b, 177, 94, 185, 110);
        assert(topVsSoloMad16b < 2.0 && botVsSoloMad16b < 2.0,
          `16b: shared video slot cross-contaminated unshuttered vs shuttered branches (topMad=${topVsSoloMad16b.toFixed(2)}, botMad=${botVsSoloMad16b.toFixed(2)})`);
        assert(topF8OnlyLuma >= 100 && topF10OnlyLuma <= 45,
          `16b: unshuttered top half lost coded frame 8 or leaked frame 10 (f8=${topF8OnlyLuma.toFixed(1)}, f10=${topF10OnlyLuma.toFixed(1)})`);
        assert(botF8OnlyLuma >= 60 && botF8OnlyLuma <= 110 && botF10OnlyLuma >= 65,
          `16b: Voronoi-shuttered bottom half failed to isolate pf=23/8 or elided shutter (f8=${botF8OnlyLuma.toFixed(1)}, f10=${botF10OnlyLuma.toFixed(1)})`);

        // 16c: Stateful `sequential` canvas-leaf preroll with animated `ctx.param(...)`, revisit zero double-step, and PMB
        const makeSeqItem16c = (withPmb) => ({
          id: withPmb ? "r30a-seq-pmb" : "r30a-seq-plain",
          kind: "present",
          source: "component",
          component: { package: "local/r30a-seq-counter", symbol: "r30a-seq-counter" },
          start: sec(0),
          duration: sec(1, 2),
          enabled: true,
          sourceTime: linearMap(1, 2),
          parameters: { stepGain: 1 },
          animations: {
            stepGain: {
              keyframes: [
                { at: sec(0), value: 1 },
                { at: sec(1, 2), value: 20 },
              ],
            },
          },
          picture: {
            frame: fullFrame(w16, h16),
            ...(withPmb ? {
              processes: [{
                id: "p-16c-pmb",
                enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
                parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: 48 },
              }],
            } : {}),
          },
        });

        const seqPlainTracks = [{ id: "v1-16c-plain", kind: "picture", enabled: true, items: [makeSeqItem16c(false)] }];
        const { mp4Rgb: seqMp4F10 } = await verifyNestedSparseParity("16c-seq-preroll-param", seqPlainTracks, 15, 10);
        // Verify bottom half reflects exact historical triangle sum (~74 * 2.5 = 185, NOT 11 * 13.7 * 2.5 = 255!)
        const seqBotG10 = seqMp4F10[(135 * w16 + 160) * 3 + 1];
        assert(seqBotG10 >= 150 && seqBotG10 <= 220,
          `16c: sequential leaf accumulated unexpected historical sum (botG=${seqBotG10}, expected ~180..195)`);

        // 16c-2: Same open worker revisit & backward seek `[10, 8, 10]` must not double-step!
        const seqProj16c = createNleProject({ id: "case-16c-revisit", name: "16c-revisit", canvas: { width: w16, height: h16 } });
        const seqSnap16c = {
          ...seqProj16c,
          compositions: [{ ...seqProj16c.compositions[0], picture: { ...seqProj16c.compositions[0].picture, tracks: seqPlainTracks } }],
        };
        const seqDoc16c = "timeline-16c-revisit.svml";
        await writeNle(seqDoc16c, seqSnap16c);
        const seqComp16c = await prepareNleCompilation({
          host,
          document: seqDoc16c,
          snapshot: seqSnap16c,
          composition: seqSnap16c.compositions[0].id,
          pictureOnly: true,
        });
        const seqProg16c = seqComp16c.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: w16, height: h16, background: "#101418", alpha: "opaque" },
          quality: "standard",
        });
        const seqCap16c = await renderRuntime.video.openCapture({
          program: seqProg16c,
          picture: { alpha: "opaque", matte: "#101418" },
        });
        let seqPng10A, seqPng8, seqPng10B;
        try {
          [seqPng10A, seqPng8, seqPng10B] = await seqCap16c.captureFrames([10, 8, 10]);
        } finally {
          await seqCap16c.close();
        }
        const p10a = join(workDir, "16c-10a.png");
        const p8 = join(workDir, "16c-8.png");
        const p10b = join(workDir, "16c-10b.png");
        await Promise.all([writeFile(p10a, seqPng10A), writeFile(p8, seqPng8), writeFile(p10b, seqPng10B)]);
        const [rgb10A, rgb8, rgb10B] = await Promise.all([
          decodeFrameRgb24(p10a, 0),
          decodeFrameRgb24(p8, 0),
          decodeFrameRgb24(p10b, 0),
        ]);
        const revisitMad16c = meanAbsRgbDiff(rgb10A, rgb10B);
        const revisitVsMp4Mad16c = meanAbsRgbDiff(seqMp4F10, rgb10B);
        assert(revisitMad16c < 1.0 && revisitVsMp4Mad16c < 2.0,
          `16c-revisit: backward seek / revisit double-stepped sequential leaf (revisitMad=${revisitMad16c.toFixed(2)}, vsMp4=${revisitVsMp4Mad16c.toFixed(2)})`);
        assert(meanAbsRgbDiff(rgb10A, rgb8) > 10,
          `16c-revisit: frame 8 and frame 10 did not differ as expected`);

        // 16c-3: pixel-motion-blur over sequential leaf (evaluates curr=8, prev=7, next=9 inside one frame!)
        const { stillRgb: seqPmbStillF8 } = await verifyNestedSparseParity(
          "16c-seq-pmb",
          [{ id: "v1-16c-pmb", kind: "picture", enabled: true, items: [makeSeqItem16c(true)] }],
          15,
          8,
        );
        // Verify horizontal blur widened the 28px moving white bar at y=86 (bar moves +16px/frame!)
        let seqPmbBarCols = 0;
        for (let x = 0; x < w16; x += 1) {
          if (lumaAt16(seqPmbStillF8, x, 86) > 155) seqPmbBarCols += 1;
        }
        assert(seqPmbBarCols >= 34,
          `16c-seq-pmb: PMB over sequential leaf failed to widen moving bar (litCols=${seqPmbBarCols}, expected >= 34 vs 28px bar)`);

        // 16c-4: Partial preroll must NOT flip fullHistoryValid=true or poison checkpoints at cpInterval (frame 15)
        const shortPreProj = createNleProject({ id: "case-16c-partial-cp", name: "16c-partial-cp", canvas: { width: w16, height: h16 } });
        const shortPreSnap = {
          ...shortPreProj,
          compositions: [{
            ...shortPreProj.compositions[0],
            picture: {
              ...shortPreProj.compositions[0].picture,
              tracks: [{
                id: "v1-16c-partial-cp",
                kind: "picture",
                enabled: true,
                items: [{
                  id: "r30a-short-pre-item",
                  kind: "present",
                  source: "component",
                  component: { package: "local/r30a-seq-short-preroll", symbol: "r30a-seq-short-preroll" },
                  start: sec(0),
                  duration: sec(1),
                  enabled: true,
                  sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { frame: fullFrame(w16, h16) },
                }],
              }],
            },
          }],
        };
        const shortPreDoc = "timeline-16c-partial-cp.svml";
        await writeNle(shortPreDoc, shortPreSnap);
        const shortPreComp = await prepareNleCompilation({
          host,
          document: shortPreDoc,
          snapshot: shortPreSnap,
          composition: shortPreSnap.compositions[0].id,
          pictureOnly: true,
        });
        const shortPreProg = shortPreComp.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: w16, height: h16, background: "#101418", alpha: "opaque" },
          quality: "standard",
        });
        const shortPreCap = await renderRuntime.video.openCapture({
          program: shortPreProg,
          picture: { alpha: "opaque", matte: "#101418" },
        });
        let spPng14, spPng15, spPng18;
        try {
          [spPng14, spPng15, spPng18] = await shortPreCap.captureFrames([14, 15, 18]);
        } finally {
          await shortPreCap.close();
        }
        const sp14Path = join(workDir, "16c-sp14.png");
        const sp15Path = join(workDir, "16c-sp15.png");
        const sp18Path = join(workDir, "16c-sp18.png");
        await Promise.all([writeFile(sp14Path, spPng14), writeFile(sp15Path, spPng15), writeFile(sp18Path, spPng18)]);
        const [spRgb14, spRgb15, spRgb18] = await Promise.all([
          decodeFrameRgb24(sp14Path, 0),
          decodeFrameRgb24(sp15Path, 0),
          decodeFrameRgb24(sp18Path, 0),
        ]);
        const spR14 = spRgb14[(90 * w16 + 160) * 3]; // preroll 11..14 => 4 steps => ~72
        const spR15 = spRgb15[(90 * w16 + 160) * 3]; // sequential advance from 14 => 5 steps => ~90 (fullHistoryValid stays false!)
        const spR18 = spRgb18[(90 * w16 + 160) * 3]; // jump to 18 => no polluted cp@15 => fresh preroll 15..18 => 4 steps => ~72 (NOT 8 steps = 144!)
        assert(Math.abs(spR14 - 72) <= 6 && Math.abs(spR15 - 90) <= 6 && Math.abs(spR18 - 72) <= 6,
          `16c-partial-cp: partial preroll poisoned checkpoint at frame 15 (R14=${spR14} exp~72, R15=${spR15} exp~90, R18=${spR18} exp~72)`);

        // 16d: Neighbor-active image + canvas-leaf active ONLY on [0, 5) sampled by trailing <echo> at cold sparse still [5]
        const earlyTracks16d = [{
          id: "s-16d-echo-stack",
          kind: "stack",
          enabled: true,
          isolate: true,
          processes: [{
            id: "p-16d-echo",
            enabled: true,
            operator: { package: "@hypit/motion-fine", symbol: "echo" },
            parameters: { samples: 4, spanFrames: 3, anchor: "trailing", decay: 0.95, mode: "max" },
          }],
          tracks: [
            {
              id: "v1-16d-img",
              kind: "picture",
              enabled: true,
              items: [mediaItem("r30a-early-img", assets.overlayPng, sec(0), sec(5, 30), {
                frame: { width: 96, height: 96, fit: "contain" },
                transform: { x: 24, y: 42 },
              })],
            },
            {
              id: "v2-16d-leaf",
              kind: "picture",
              enabled: true,
              items: [{
                id: "r30a-early-leaf-item",
                kind: "present",
                source: "component",
                component: { package: "local/r30a-early-leaf", symbol: "r30a-early-leaf" },
                start: sec(0),
                duration: sec(5, 30),
                enabled: true,
                sourceTime: linearMap(5, 30),
                parameters: {},
                picture: { frame: fullFrame(w16, h16) },
              }],
            },
            {
              id: "v3-16d-anchor",
              kind: "picture",
              enabled: true,
              items: [mediaItem("r30a-keep-alive", assets.r2MovingBox, sec(0), sec(10, 30), {
                frame: { width: 16, height: 16, fit: "fill" },
                transform: { x: 0, y: 0 },
              })],
            },
          ],
        }];
        const { stillRgb: still16dF5 } = await verifyNestedSparseParity("16d-neighbor-active-img-leaf", earlyTracks16d, 10, 5);
        const imgLuma16d = regionMeanLuma16(still16dF5, 36, 54, 108, 126);
        const leafLuma16d = regionMeanLuma16(still16dF5, 200, 50, 276, 130);
        assert(imgLuma16d >= 60,
          `16d: neighbor-active image (active [0,5)) failed to stage/decode for trailing echo at sparse frame 5 (imgLuma=${imgLuma16d.toFixed(1)})`);
        assert(leafLuma16d >= 120,
          `16d: neighbor-active canvas-leaf (active [0,5)) failed to initialize for trailing echo at sparse frame 5 (leafLuma=${leafLuma16d.toFixed(1)})`);
      } finally {
        await Promise.all([
          rm(shutterOpDir, { recursive: true, force: true }),
          rm(seqCounterDir, { recursive: true, force: true }),
          rm(seqShortPrerollDir, { recursive: true, force: true }),
          rm(earlyLeafDir, { recursive: true, force: true }),
        ]);
        await host.components.refresh();
      }

      const c16WallMs = Math.round(performance.now() - c16T0);
      console.log(`  PASS 16-r30a-slotless-sample-instant | sparse-nested(echo+pmb) | slot-iso(pf=23/8) | seq(preroll+revisit+pmb+partial-cp) | neighbor(img+leaf) | ${(c16WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("16-r30a-slotless-sample-instant", c16WallMs);
    }

    // -------------------------------------------------------------------------
    // 17: R3.0-B Media Canonical Timescale, presentationStart / elst Alignment,
    //     Probe Hardening, Exact BigInt WebCodecs Ticks & NLE Segment/Preview Support:
    //   17a. NTSC 24000/1001 & 60000/1001 canonical timescale (proxy + delivery +
    //        zero off-by-1 bigint frame selection in forward & reverse playback).
    //   17b. Non-zero start_pts MPEG-TS remux alignment & MP4 elst empty-edit
    //        delay alignment (zero double-counting of presentationStart / elst).
    //   17c. MKV 1ms-timebase AAC decoded-unit probe & "0/1" avg_frame_rate adoption.
    //   17d. NLE segment-plan vs compilePicture half-open boundary parity (t=1.4f -> 2)
    //        + 15s Studio preview window temporal support across window boundary (f=450).
    // -------------------------------------------------------------------------
    if (shouldRun("17-r30b-media-bigint-ticks")) {
      const c17T0 = performance.now();
      const w17 = 320;
      const h17 = 180;
      const writeNle17 = (doc, proj) => writeFile(join(projRoot, doc), serializeNleProject(proj), "utf8");
      const brightBarCentroidX17 = (buf) => {
        let sumW = 0;
        let sumX = 0;
        for (let y = 40; y < 140; y += 1) {
          for (let x = 0; x < w17; x += 1) {
            const off = (y * w17 + x) * 3;
            const lum = 0.2126 * buf[off] + 0.7152 * buf[off + 1] + 0.0722 * buf[off + 2];
            if (lum > 170) {
              sumW += lum;
              sumX += lum * x;
            }
          }
        }
        return sumW > 0 ? sumX / sumW : NaN;
      };
      const probeTimebaseAndDurations = async (file) => {
        const { stdout } = await execFileAsync("ffprobe", [
          "-v", "error", "-select_streams", "v:0",
          "-show_entries", "stream=time_base,start_pts,avg_frame_rate:packet=duration",
          "-of", "json", file,
        ], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
        const parsed = JSON.parse(stdout);
        return {
          stream: parsed.streams?.[0],
          durations: (parsed.packets ?? []).map(p => Number(p.duration)),
        };
      };

      // Synthesize Case 17 adversarial media assets on demand.
      const r30bNtsc24Raw = join(mediaDir, "r30b-ntsc24.rgb");
      const r30bNtsc24Path = join(mediaDir, "r30b-ntsc24.mp4");
      const r30bBars15Raw = join(mediaDir, "r30b-bars15.rgb");
      const r30bBars15Mp4 = join(mediaDir, "r30b-bars15-base.mp4");
      const r30bOffsetTsPath = join(mediaDir, "r30b-offset.ts");
      const r30bElstMp4Path = join(mediaDir, "r30b-elst-delay.mp4");
      const r30bMkvAacPath = join(mediaDir, "r30b-mkv-aac.mkv");

      const writeBarsRaw = async (path, frames, x0OfFrame, barW = 8) => {
        const buf = Buffer.alloc(frames * w17 * h17 * 3);
        for (let f = 0; f < frames; f += 1) {
          const base = f * w17 * h17 * 3;
          const x0 = x0OfFrame(f);
          const x1 = x0 + barW;
          for (let y = 0; y < h17; y += 1) {
            for (let x = 0; x < w17; x += 1) {
              const off = base + (y * w17 + x) * 3;
              if (x >= x0 && x < x1 && y >= 24 && y < 156) {
                buf[off] = 246; buf[off + 1] = 248; buf[off + 2] = 250;
              } else {
                buf[off] = 22; buf[off + 1] = 30; buf[off + 2] = 44;
              }
            }
          }
        }
        await writeFile(path, buf);
      };

      await Promise.all([
        writeBarsRaw(r30bNtsc24Raw, 24, f => 16 + 10 * f, 8),
        writeBarsRaw(r30bBars15Raw, 15, f => 20 + 18 * f, 8),
      ]);
      await Promise.all([
        ffmpeg([
          "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w17}x${h17}`, "-r", "24000/1001", "-i", r30bNtsc24Raw,
          "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
          "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "24", "-bf", "0",
          "-video_track_timescale", "24000",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
          "-movflags", "+faststart", r30bNtsc24Path,
        ]),
        ffmpeg([
          "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w17}x${h17}`, "-r", "30", "-i", r30bBars15Raw,
          "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
          "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "2",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
          "-output_ts_offset", "5.0", "-f", "mpegts", r30bOffsetTsPath,
        ]),
        (async () => {
          await ffmpeg([
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w17}x${h17}`, "-r", "30", "-i", r30bBars15Raw,
            "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
            "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "2",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
            "-movflags", "+faststart", r30bBars15Mp4,
          ]);
          await ffmpeg([
            "-itsoffset", "0.5", "-i", r30bBars15Mp4,
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.0",
            "-c:v", "copy", "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
            "-movflags", "+faststart", r30bElstMp4Path,
          ]);
        })(),
        ffmpeg([
          "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w17}x${h17}`, "-r", "30", "-i", r30bBars15Raw,
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
          "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
          r30bMkvAacPath,
        ]),
      ]);
      const elstInputMeta = await probeTimebaseAndDurations(r30bElstMp4Path);
      assert(Number(elstInputMeta.stream?.start_pts) > 0,
        `17b-setup: expected positive start_pts on elst empty-edit MP4, got ${JSON.stringify(elstInputMeta.stream)}`);

      const [ntsc24Asset, offsetTsAsset, elstMp4Asset, mkvAacAsset] = await Promise.all([
        adopt(r30bNtsc24Path, "video/mp4"),
        adopt(r30bOffsetTsPath, "video/mp2t"),
        adopt(r30bElstMp4Path, "video/mp4"),
        adopt(r30bMkvAacPath, "video/x-matroska"),
      ]);

      // 17a-1: NTSC 24000/1001 proxy generation preserves exact canonical timescale (1/24000, 1001 ticks/frame) & media domain!
      assert(host.assets.proxies !== undefined, "17a-proxy: host.assets.proxies is unavailable");
      const proxyProfile17 = { id: "r30b-ntsc24-90p", maxWidth: 160, maxHeight: 90 };
      const waitProxyReady = async (assetPath, profile) => {
        const ref = { path: assetPath };
        const initial = await host.assets.proxies.resolve(ref, profile);
        if (initial.state === "proxy") return initial.media;
        assert(initial.reason === "generating", `17a-proxy: expected proxy generation to start, got ${JSON.stringify(initial)}`);
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const obs = host.assets.proxies.observe(ref, profile);
          if (obs.state === "ready") return obs.media;
          if (obs.state === "failed" || obs.state === "not-applicable") {
            throw new Error(`17a-proxy ${obs.state}: ${obs.diagnostic ?? "unknown"}`);
          }
          await new Promise(r => setTimeout(r, 50));
        }
        throw new Error("17a-proxy: timed out waiting for NTSC 24000/1001 proxy");
      };
      const ntsc24Proxy = await waitProxyReady(ntsc24Asset, proxyProfile17);
      const ntsc24ProxyMeta = await probeTimebaseAndDurations(ntsc24Proxy.resource.address);
      assert(ntsc24ProxyMeta.stream?.time_base === "1/24000",
        `17a-proxy: expected canonical time_base=1/24000, got ${ntsc24ProxyMeta.stream?.time_base}`);
      assert(ntsc24ProxyMeta.durations.length === 24 && ntsc24ProxyMeta.durations.every(d => d === 1001),
        `17a-proxy: expected 24 uniform 1001-tick packets, got ${JSON.stringify(ntsc24ProxyMeta.durations.slice(0, 6))}`);

      // 17a-2: NTSC 24000/1001 forward & reverse export + 60000/1001 canonical timescale export
      const ntscDur = sec(24 * 1001, 24000); // exact 24 frames @ 24000/1001
      const ntscFwdProj = createNleProject({ id: "case-17a-ntsc24-fwd", name: "17a-ntsc24-fwd", canvas: { width: w17, height: h17 } });
      await writeNle17("timeline-17a-fwd.svml", {
        ...ntscFwdProj,
        compositions: [{
          ...ntscFwdProj.compositions[0],
          picture: {
            ...ntscFwdProj.compositions[0].picture,
            tracks: [{
              id: "v1-17a-fwd", kind: "picture", enabled: true,
              items: [mediaItem("r30b-ntsc-fwd", ntsc24Asset, sec(0), ntscDur, { width: w17, height: h17 })],
            }],
          },
        }],
      });
      const ntscFwdRes = await awaitDelivery(await delivery.start({
        document: "timeline-17a-fwd.svml",
        destination: "exports/17a-ntsc24-fwd.mp4",
        profile: {
          picture: { width: w17, height: h17, frameRate: { numerator: 24000, denominator: 1001 }, background: "#101418", quality: "standard", smartRender: false },
        },
      }), "17a-ntsc24-fwd");
      assert(ntscFwdRes.execution.capture === "webcodecs",
        `17a-fwd: expected webcodecs decode/encode path (not ${ntscFwdRes.execution.capture})`);
      const ntscFwdMeta = await probeTimebaseAndDurations(ntscFwdRes.resource.address);
      assert(ntscFwdMeta.stream?.time_base === "1/24000" && ntscFwdMeta.durations.length === 24 && ntscFwdMeta.durations.every(d => d === 1001),
        `17a-fwd: expected canonical 1/24000 timescale with 24x1001 ticks, got tb=${ntscFwdMeta.stream?.time_base}, n=${ntscFwdMeta.durations.length}`);
      for (const f of [0, 1, 7, 15, 23]) {
        const rgb = await decodeFrameRgb24(ntscFwdRes.resource.address, f);
        const cx = brightBarCentroidX17(rgb);
        const expectedCx = 16 + 10 * f + 3.5;
        assert(Math.abs(cx - expectedCx) <= 2.2,
          `17a-fwd: NTSC 24000/1001 frame ${f} selected wrong coded frame (cx=${cx.toFixed(1)}, expected=${expectedCx.toFixed(1)})`);
      }

      // 17a-3: NTSC 24000/1001 reverse (-1x) exact boundary frame selection
      const ntscRevProj = createNleProject({ id: "case-17a-ntsc24-rev", name: "17a-ntsc24-rev", canvas: { width: w17, height: h17 } });
      await writeNle17("timeline-17a-rev.svml", {
        ...ntscRevProj,
        compositions: [{
          ...ntscRevProj.compositions[0],
          picture: {
            ...ntscRevProj.compositions[0].picture,
            tracks: [{
              id: "v1-17a-rev", kind: "picture", enabled: true,
              items: [mediaItem("r30b-ntsc-rev", ntsc24Asset, sec(0), ntscDur, {
                width: w17,
                height: h17,
                sourceTime: {
                  pieces: [{
                    target: { start: sec(0), end: ntscDur },
                    sourceAtStart: ntscDur,
                    rate: { numerator: -1, denominator: 1 },
                  }],
                },
              })],
            }],
          },
        }],
      });
      const ntscRevRes = await awaitDelivery(await delivery.start({
        document: "timeline-17a-rev.svml",
        destination: "exports/17a-ntsc24-rev.mp4",
        profile: {
          picture: { width: w17, height: h17, frameRate: { numerator: 24000, denominator: 1001 }, background: "#101418", quality: "standard" },
        },
      }), "17a-ntsc24-rev");
      for (const f of [0, 5, 12, 23]) {
        const rgb = await decodeFrameRgb24(ntscRevRes.resource.address, f);
        const cx = brightBarCentroidX17(rgb);
        const expectedCx = 16 + 10 * (23 - f) + 3.5;
        assert(Math.abs(cx - expectedCx) <= 2.2,
          `17a-rev: NTSC 24000/1001 reverse frame ${f} selected wrong coded frame (cx=${cx.toFixed(1)}, expected=${expectedCx.toFixed(1)})`);
      }

      // 17a-4: NTSC 60000/1001 canonical timescale export (1/60000, 1001 ticks/frame)
      const ntsc60Res = await awaitDelivery(await delivery.start({
        document: "timeline-17a-fwd.svml",
        destination: "exports/17a-ntsc60.mp4",
        profile: {
          picture: { width: w17, height: h17, frameRate: { numerator: 60000, denominator: 1001 }, background: "#101418", quality: "standard" },
        },
      }), "17a-ntsc60");
      const ntsc60Meta = await probeTimebaseAndDurations(ntsc60Res.resource.address);
      assert(ntsc60Meta.stream?.time_base === "1/60000" && ntsc60Meta.durations.length === 60 && ntsc60Meta.durations.every(d => d === 1001),
        `17a-ntsc60: expected canonical 1/60000 timescale with 60x1001 ticks, got tb=${ntsc60Meta.stream?.time_base}, n=${ntsc60Meta.durations.length}`);

      // 17b: Non-zero start_pts MPEG-TS remux + MP4 elst empty-edit alignment (P0-5)
      const verify15fBarsAlignment = async (tag, assetPath) => {
        const base = createNleProject({ id: `case-${tag}`, name: tag, canvas: { width: w17, height: h17 } });
        const doc = `timeline-${tag}.svml`;
        await writeNle17(doc, {
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              tracks: [{
                id: `v1-${tag}`, kind: "picture", enabled: true,
                items: [mediaItem(`item-${tag}`, assetPath, sec(0), sec(1, 2), { width: w17, height: h17 })],
              }],
            },
          }],
        });
        const res = await awaitDelivery(await delivery.start({
          document: doc,
          destination: `exports/${tag}.mp4`,
          profile: { picture: { width: w17, height: h17, frameRate: { numerator: 30, denominator: 1 }, background: "#101418", quality: "standard" } },
        }), tag);
        assert(res.execution.capture === "webcodecs",
          `${tag}: expected webcodecs decode path (start_pts > 0 must bypass Smart Render, got ${res.execution.capture})`);
        for (const f of [0, 7, 14]) {
          const rgb = await decodeFrameRgb24(res.resource.address, f);
          const cx = brightBarCentroidX17(rgb);
          const expectedCx = 20 + 18 * f + 3.5;
          assert(Math.abs(cx - expectedCx) <= 2.5,
            `${tag}: frame ${f} misaligned (cx=${cx.toFixed(1)}, expected=${expectedCx.toFixed(1)})`);
        }
      };
      await verify15fBarsAlignment("17b-offset-ts-remux", offsetTsAsset);
      await verify15fBarsAlignment("17b-elst-empty-edit", elstMp4Asset);
      const remuxedTsRendition = await host.assets.renditions.resolveVideo({
        reference: { path: offsetTsAsset },
        intent: "delivery",
      });
      assert(remuxedTsRendition.origin === "remux" && remuxedTsRendition.presentationStart.ticks === "0",
        `17b-ts-rendition: expected remux presentationStart=0, got origin=${remuxedTsRendition.origin} start=${JSON.stringify(remuxedTsRendition.presentationStart)}`);

      // 17c: MKV 1ms-timebase AAC decoded-unit adoption + "0/1" avg_frame_rate probe safety (P0-7)
      const mkvAacMedia = await host.assets.resolveMedia({ path: mkvAacAsset });
      assert(mkvAacMedia.interpretation.picture?.kind === "signal" && mkvAacMedia.interpretation.audio !== undefined,
        `17c-mkv-aac: MKV 1ms-timebase AAC track lost during decoded-unit adoption (pic=${mkvAacMedia.interpretation.picture?.kind}, audio=${Boolean(mkvAacMedia.interpretation.audio)})`);
      const zeroRateInspection = parseMediaContainerIndex({
        streams: [{
          index: 0, codec_type: "video", codec_name: "mjpeg", width: 320, height: 180,
          time_base: "1/25", start_pts: 0, duration_ts: 1, avg_frame_rate: "0/1",
          pix_fmt: "yuvj420p", disposition: { default: 1, attached_pic: 0 },
        }],
        pixel_formats: [{ name: "yuvj420p", flags: { alpha: 0, rgb: 0 }, components: [{ bit_depth: 8 }] }],
      }, { constantPicture: true });
      verifyMediaInspection(zeroRateInspection);
      assert(zeroRateInspection.streams[0]?.kind === "picture" && zeroRateInspection.streams[0].averageFrameRate === undefined,
        `17c-zero-rate: expected "0/1" avg_frame_rate to be omitted cleanly, got ${JSON.stringify(zeroRateInspection.streams[0])}`);

      // 17d-1: NLE segment-plan vs compilePicture half-open boundary parity at t=31.4 frames (157/150s @ 30fps -> ceil=32!)
      const cutProj17d = createNleProject({ id: "case-17d-boundary", name: "17d-boundary", canvas: { width: w17, height: h17 } });
      const cutSnap17d = {
        ...cutProj17d,
        compositions: [{
          ...cutProj17d.compositions[0],
          picture: {
            ...cutProj17d.compositions[0].picture,
            tracks: [{
              id: "v1-17d", kind: "picture", enabled: true,
              items: [
                {
                  id: "shape-before-cut", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(157, 150), enabled: true, sourceTime: linearMap(157, 150),
                  parameters: { kind: "rectangle", fill: { color: "#ff3030", opacity: 1 }, stroke: { width: 0 } },
                  picture: { frame: fullFrame(w17, h17) },
                },
                {
                  id: "shape-after-cut", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(157, 150), duration: sec(153, 150), enabled: true, sourceTime: linearMap(153, 150),
                  parameters: { kind: "rectangle", fill: { color: "#3060ff", opacity: 1 }, stroke: { width: 0 } },
                  picture: { frame: fullFrame(w17, h17) },
                },
              ],
            }],
          },
        }],
      };
      const cutDoc17d = "timeline-17d-boundary.svml";
      await writeNle17(cutDoc17d, cutSnap17d);
      const cutComp17d = await prepareNleCompilation({
        host, document: cutDoc17d, snapshot: cutSnap17d, composition: cutSnap17d.compositions[0].id, pictureOnly: true,
      });
      const cutRate17d = { numerator: 30, denominator: 1 };
      const cutCanvas17d = { width: w17, height: h17, background: "#101418", alpha: "opaque" };
      const cutSegPlan17d = cutComp17d.planSegments({ frameRate: cutRate17d, canvas: cutCanvas17d, quality: "standard" });
      const cutProg17d = cutComp17d.compilePicture({ frameRate: cutRate17d, canvas: cutCanvas17d, quality: "standard" });
      const segStarts17d = cutSegPlan17d.segments.map(s => s.startFrame);
      const compiledSpans17d = Object.values(cutProg17d.document.spans).flat();
      assert(segStarts17d.includes(32) && !segStarts17d.includes(31),
        `17d-boundary: segment-plan rounded t=31.4f to frame 31 instead of ceil=32 (starts=${JSON.stringify(segStarts17d)})`);
      assert(compiledSpans17d.some(s => s.startFrame === 32 && s.endFrameExclusive === 62),
        `17d-boundary: compilePicture spans did not match ceil=32 boundary (${JSON.stringify(compiledSpans17d)})`);

      // 17d-2: 15s Studio preview window temporal support across window boundary (frame 450 samples frames 447..449 via trailing echo)
      const prevWinProj = createNleProject({ id: "case-17d-preview-win", name: "17d-preview-win", canvas: { width: w17, height: h17 } });
      const prevWinSnap = {
        ...prevWinProj,
        compositions: [{
          ...prevWinProj.compositions[0],
          picture: {
            ...prevWinProj.compositions[0].picture,
            tracks: [{
              id: "s-17d-echo", kind: "stack", enabled: true, isolate: true,
              processes: [{
                id: "p-17d-echo", enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "echo" },
                parameters: { samples: 4, spanFrames: 3, anchor: "trailing", decay: 0.95, mode: "max" },
              }],
              tracks: [
                {
                  id: "v1-17d-pre-boundary", kind: "picture", enabled: true,
                  items: [{
                    id: "r30b-ends-at-450", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(15), enabled: true, sourceTime: linearMap(15, 1),
                    parameters: { kind: "rectangle", fill: { color: "#18e870", opacity: 1 }, stroke: { width: 0 } },
                    picture: { frame: fullFrame(w17, h17) },
                  }],
                },
                {
                  id: "v2-17d-keep-alive", kind: "picture", enabled: true,
                  items: [{
                    id: "r30b-full-16s", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(16), enabled: true, sourceTime: linearMap(16, 1),
                    parameters: { kind: "rectangle", fill: { color: "#101824", opacity: 1 }, stroke: { width: 0 } },
                    picture: { frame: { width: 16, height: 16, fit: "fill" } },
                  }],
                },
              ],
            }],
          },
        }],
      };
      const prevWinDoc = "timeline-17d-preview-win.svml";
      await writeNle17(prevWinDoc, prevWinSnap);
      const session17d = await openNleStudioProductSession({
        project: host,
        document: prevWinDoc,
        frameExecutor: renderRuntime.video,
        delivery,
      });
      try {
        const obs17d = await session17d.observe({ kind: "preview" });
        const gen17d = obs17d.value.programme?.generation;
        assert(typeof gen17d === "string" && gen17d.length > 0, `17d-preview-win: missing programme generation`);
        const state450 = await session17d.programme.state(gen17d, 450);
        const spans450 = Object.values(state450.state.document.spans).flat();
        const hasBackwardSupport = spans450.some(s => s.startFrame <= 447 && s.endFrameExclusive >= 450);
        assert(state450.presentation.start === 450 && hasBackwardSupport,
          `17d-preview-win: 15s preview window [450..480) omitted backward temporal support frames 447..449 (start=${state450.presentation.start}, spans=${JSON.stringify(spans450.slice(0, 8))})`);
      } finally {
        await session17d.close();
      }

      const c17WallMs = Math.round(performance.now() - c17T0);
      console.log(`  PASS 17-r30b-media-bigint-ticks | ntsc(proxy+24+rev+60) | pts-elst(ts+mp4) | probe(mkvAac+0/1) | nle(ceil+15sWin) | ${(c17WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("17-r30b-media-bigint-ticks", c17WallMs);
    }

    // -------------------------------------------------------------------------
    // 18: R3.0-C Orthogonal Frame vs Physical-Time Temporal Semantics, Validators & Rational Captions
    //     18a: Physical-time `<echo>` (`spanUnit: "seconds", spanSeconds: 0.2`) frame-rate invariance
    //          (30fps vs 60fps identical trail span + decay weights) + 15s Studio preview window support
    //     18b: Orthogonal single-track validator rejection gates (`span`, `offset`, `kf.t` ExactRationalWire)
    //     18c: `@hypit/text-fine#caption` NTSC rational `motionRate` (`30000/1001`) via inspector op & export
    // -------------------------------------------------------------------------
    if (shouldRun("18-r30c-temporal-span-and-studio-clock")) {
      const c18T0 = performance.now();
      const w18 = 320;
      const h18 = 180;
      const writeNle18 = async (fileName, project) => {
        await writeFile(join(projRoot, fileName), serializeNleProject(project), "utf8");
      };

      // 18a-1: Physical-time `<echo>` exported at 30fps vs 60fps — identical physical trail at t = 0.5s
      const echoBase18 = createNleProject({ id: "case-18a-echo-seconds", name: "18a-echo-seconds", canvas: { width: w18, height: h18 } });
      const echoSnap18 = {
        ...echoBase18,
        compositions: [{
          ...echoBase18.compositions[0],
          picture: {
            ...echoBase18.compositions[0].picture,
            tracks: [{
              id: "s-18a-echo", kind: "stack", enabled: true, isolate: true,
              processes: [{
                id: "p-18a-echo-sec", enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "echo" },
                parameters: {
                  samples: 4,
                  spanUnit: "seconds",
                  spanSeconds: 0.2,
                  anchor: "trailing",
                  decay: 0.75,
                  mode: "average",
                },
              }],
              tracks: [{
                id: "v1-18a-box", kind: "picture", enabled: true,
                items: [{
                  id: "r30c-moving-box", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "rectangle", fill: { color: "#f8fafc", opacity: 1 }, stroke: { width: 0 } },
                  picture: {
                    frame: { width: 20, height: 48, fit: "fill" },
                    transform: { x: 20, y: 66 },
                    animations: {
                      x: {
                        keyframes: [
                          { at: sec(0), value: 20 },
                          { at: sec(1), value: 260 },
                        ],
                      },
                    },
                  },
                }],
              }],
            }],
          },
        }],
      };
      await writeNle18("timeline-18a-echo-sec.svml", echoSnap18);
      const echo30Res = await awaitDelivery(await delivery.start({
        document: "timeline-18a-echo-sec.svml",
        destination: "exports/18a-echo-30fps.mp4",
        profile: { picture: { width: w18, height: h18, frameRate: { numerator: 30, denominator: 1 }, background: "#080c12", quality: "standard" } },
      }), "18a-echo-30fps");
      const echo60Res = await awaitDelivery(await delivery.start({
        document: "timeline-18a-echo-sec.svml",
        destination: "exports/18a-echo-60fps.mp4",
        profile: { picture: { width: w18, height: h18, frameRate: { numerator: 60, denominator: 1 }, background: "#080c12", quality: "standard" } },
      }), "18a-echo-60fps");

      const rgb30AtHalfSec = await decodeFrameRgb24(echo30Res.resource.address, 15);
      const rgb60AtHalfSec = await decodeFrameRgb24(echo60Res.resource.address, 30);
      const measureTrail18 = (rgb) => {
        let minX = w18;
        let maxX = -1;
        let sumW = 0;
        let sumWX = 0;
        for (let y = 68; y < 112; y += 1) {
          for (let x = 0; x < w18; x += 1) {
            const off = (y * w18 + x) * 3;
            const lum = (rgb[off] + rgb[off + 1] + rgb[off + 2]) / 3;
            if (lum > 42) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              sumW += lum;
              sumWX += lum * x;
            }
          }
        }
        return {
          minX,
          maxX,
          width: maxX >= minX ? maxX - minX + 1 : 0,
          centroidX: sumW > 0 ? sumWX / sumW : -1,
        };
      };
      const t30 = measureTrail18(rgb30AtHalfSec);
      const t60 = measureTrail18(rgb60AtHalfSec);
      let absDiffSum = 0;
      for (let i = 0; i < rgb30AtHalfSec.length; i += 1) {
        absDiffSum += Math.abs(rgb30AtHalfSec[i] - rgb60AtHalfSec[i]);
      }
      const echoMad = absDiffSum / rgb30AtHalfSec.length;
      assert(t30.width >= 55 && t60.width >= 55,
        `18a-echo-seconds: expected >=55px physical trail at t=0.5s, got 30fps=${t30.width}px 60fps=${t60.width}px`);
      assert(Math.abs(t30.width - t60.width) <= 3 && Math.abs(t30.centroidX - t60.centroidX) <= 1.2 && echoMad <= 3.5,
        `18a-echo-seconds: 30fps vs 60fps physical-time echo diverged (30=${JSON.stringify(t30)}, 60=${JSON.stringify(t60)}, MAD=${echoMad.toFixed(2)})`);

      // 18a-2: 15s Studio preview window temporal demand expansion for `spanUnit: "seconds"`
      const prevSecBase = createNleProject({ id: "case-18a-win", name: "18a-win", canvas: { width: w18, height: h18 } });
      const prevSecSnap = {
        ...prevSecBase,
        compositions: [{
          ...prevSecBase.compositions[0],
          picture: {
            ...prevSecBase.compositions[0].picture,
            tracks: [{
              id: "s-18a-win", kind: "stack", enabled: true, isolate: true,
              processes: [{
                id: "p-18a-win-sec", enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "echo" },
                parameters: { samples: 4, spanUnit: "seconds", spanSeconds: 0.2, anchor: "trailing", decay: 0.9, mode: "max" },
              }],
              tracks: [
                {
                  id: "v1-18a-win", kind: "picture", enabled: true,
                  items: [{
                    id: "r30c-ends-450", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(15), enabled: true, sourceTime: linearMap(15, 1),
                    parameters: { kind: "rectangle", fill: { color: "#22d3ee", opacity: 1 }, stroke: { width: 0 } },
                    picture: { frame: fullFrame(w18, h18) },
                  }],
                },
                {
                  id: "v2-18a-win", kind: "picture", enabled: true,
                  items: [{
                    id: "r30c-full-16s", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(16), enabled: true, sourceTime: linearMap(16, 1),
                    parameters: { kind: "rectangle", fill: { color: "#0f172a", opacity: 1 }, stroke: { width: 0 } },
                    picture: { frame: { width: 16, height: 16, fit: "fill" } },
                  }],
                },
              ],
            }],
          },
        }],
      };
      await writeNle18("timeline-18a-win.svml", prevSecSnap);
      const session18a = await openNleStudioProductSession({
        project: host,
        document: "timeline-18a-win.svml",
        frameExecutor: renderRuntime.video,
        delivery,
      });
      try {
        const obs18a = await session18a.observe({ kind: "preview" });
        const gen18a = obs18a.value.programme?.generation;
        const st450 = await session18a.programme.state(gen18a, 450);
        const spans450 = Object.values(st450.state.document.spans).flat();
        assert(st450.presentation.start === 450 && spans450.some(s => s.startFrame <= 444 && s.endFrameExclusive >= 450),
          `18a-win: expected 0.2s@30fps=6f backward support (444..449) across 15s boundary, got ${JSON.stringify(spans450.slice(0, 8))}`);
      } finally {
        await session18a.close();
      }

      // 18b: Orthogonal temporal schema & animated-param validator consistency gates
      const expectThrows18 = (fn, label) => {
        let threw = false;
        try { fn(); } catch { threw = true; }
        assert(threw, `18b: expected validator to reject ${label}`);
      };
      assertPictureTemporalProgram({ semantics: "echo", samples: 5, span: { kind: "time", duration: sec(1, 5) }, anchor: "trailing" });
      assertPictureTemporalSpan({ kind: "frame", frames: ["1", "3"] });
      assertPictureTemporalOffset({ kind: "frame", offset: ["-3", "2"] });
      assertPictureTemporalOffset({ kind: "time", offset: sec(-1, 10) });
      assertPictureAnimatedParams({ x: { type: "number", keyframes: [{ t: ["1", "3"], v: 10 }] } });
      expectThrows18(() => assertPictureTemporalProgram({
        semantics: "shutter", samples: 5, span: { kind: "time", duration: sec(1, 10) },
      }), "physical shutter with time span");
      expectThrows18(() => assertPictureTemporalProgram({
        semantics: "shutter", samples: 5, span: { kind: "frame", frames: ["3", "2"] },
      }), "physical shutter with frame span > 1");
      expectThrows18(() => assertPictureTemporalProgram({
        semantics: "echo", samples: 5, span: { kind: "frame", frames: ["0", "1"] },
      }), "zero frame span");
      expectThrows18(() => assertPictureTemporalProgram({
        semantics: "echo", samples: 4, span: { kind: "frame", frames: ["61", "1"] },
      }), "frame span > 60");
      expectThrows18(() => assertPictureAnimatedParams({
        x: { type: "number", keyframes: [{ t: 1, v: 10 }] },
      }), "non-rational float keyframe time");
      expectThrows18(() => assertPictureTemporalOffset({
        kind: "frame", offset: ["1", "0"],
      }), "zero denominator temporal offset");

      // 18c: Caption NTSC rational `motionRate` (`30000/1001`) via style inspector op + end-to-end export
      const ntscCaptionStyle = editCaptionStyle(
        { kind: "motion-rate.set", value: { numerator: 30000, denominator: 1001 } },
        {
          typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 42, fontWeight: 800, lineHeight: 1.2 },
          color: "#ffffff",
          activeBox: { mode: "current", continuity: "isolated", background: "#ffd54a", paddingX: 10, paddingY: 6, borderRadius: 8 },
          karaoke: { mode: "current", transition: "step", activeColor: "#0b0f19" },
          atom: { reveal: "all", enter: "pop", exit: "none", enterFrames: 3, exitFrames: 0 },
          activeResponse: { kind: "scale", scale: 1.15, frames: 4 },
        },
        "c18-cap",
      );
      assert(ntscCaptionStyle.motionRate?.numerator === 30000 && ntscCaptionStyle.motionRate?.denominator === 1001,
        `18c-inspector: expected rational motionRate 30000/1001, got ${JSON.stringify(ntscCaptionStyle.motionRate)}`);
      const ntscFromFloat = editCaptionStyle({ kind: "motion-rate.set", value: 29.97 }, ntscCaptionStyle, "c18-cap");
      assert(ntscFromFloat.motionRate?.numerator === 30000 && ntscFromFloat.motionRate?.denominator === 1001,
        `18c-inspector-float: expected 29.97 to normalize to 30000/1001, got ${JSON.stringify(ntscFromFloat.motionRate)}`);

      const capDur18 = { ticks: "20020", timeBase: { numerator: 1, denominator: 30000 } }; // 20 frames @ 30000/1001
      const capCut18 = { ticks: "10010", timeBase: { numerator: 1, denominator: 30000 } }; // exact frame 10 boundary
      const capBase18 = createNleProject({ id: "case-18c-caption-ntsc", name: "18c-caption-ntsc", canvas: { width: w18, height: h18 } });
      await writeNle18("timeline-18c-caption.svml", {
        ...capBase18,
        compositions: [{
          ...capBase18.compositions[0],
          picture: {
            ...capBase18.compositions[0].picture,
            tracks: [{
              id: "v1-18c-cap", kind: "picture", enabled: true,
              items: [{
                id: "r30c-ntsc-caption", kind: "present", source: "component",
                component: { package: "@hypit/text-fine", symbol: "caption" },
                start: sec(0), duration: capDur18, enabled: true,
                sourceTime: {
                  pieces: [{
                    target: { start: sec(0), end: capDur18 },
                    sourceAtStart: sec(0),
                    rate: { numerator: 1, denominator: 1 },
                  }],
                },
                parameters: {
                  caption: {
                    parts: [
                      { text: "ALPHA", segment: "w1" },
                      { text: " " },
                      { text: "BETA", segment: "w2" },
                    ],
                    timings: {
                      w1: { start: sec(0), end: capCut18 },
                      w2: { start: capCut18, end: capDur18 },
                    },
                  },
                  style: ntscCaptionStyle,
                },
                picture: { frame: fullFrame(w18, h18) },
              }],
            }],
          },
        }],
      });
      const capRes18 = await awaitDelivery(await delivery.start({
        document: "timeline-18c-caption.svml",
        destination: "exports/18c-caption-ntsc.mp4",
        profile: { picture: { width: w18, height: h18, frameRate: { numerator: 30000, denominator: 1001 }, background: "#0b1020", quality: "standard" } },
      }), "18c-caption-ntsc");
      const capF5 = await decodeFrameRgb24(capRes18.resource.address, 5);
      const capF15 = await decodeFrameRgb24(capRes18.resource.address, 15);
      let capDiff = 0;
      let capBright5 = 0;
      let capBright15 = 0;
      for (let i = 0; i < capF5.length; i += 3) {
        if (capF5[i] > 180 || capF5[i + 1] > 180) capBright5 += 1;
        if (capF15[i] > 180 || capF15[i + 1] > 180) capBright15 += 1;
        capDiff += Math.abs(capF5[i] - capF15[i]) + Math.abs(capF5[i + 1] - capF15[i + 1]) + Math.abs(capF5[i + 2] - capF15[i + 2]);
      }
      const capMad = capDiff / capF5.length;
      assert(capBright5 > 100 && capBright15 > 100 && capMad > 1.0,
        `18c-caption-ntsc: expected visible active-word switch across exact NTSC boundary (bright5=${capBright5}, bright15=${capBright15}, MAD=${capMad.toFixed(2)})`);

      const c18WallMs = Math.round(performance.now() - c18T0);
      console.log(`  PASS 18-r30c-temporal-span-and-studio-clock | echo(30v60 MAD=${echoMad.toFixed(2)}, w=${t30.width}/${t60.width}px) | validators(6) | caption(30000/1001 MAD=${capMad.toFixed(2)}) | ${(c18WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("18-r30c-temporal-span-and-studio-clock", c18WallMs);
    }

    // -------------------------------------------------------------------------
    // 19: R3.1-A Orthogonal Shader Primitives
    //     19a: Declarative `temporalInputs` (`kind: "frame"` vs `kind: "time"`, `boundary: "transparent"` vs `"clamp"`,
    //          30fps vs 60fps physical invariance + real video WebCodecs zero-reset footprint)
    //     19b: First-class hardware samplers (`mirror-repeat`, `repeat`, `transparent-border`) via `@hypit/motion-fine#motion-tile`
    //     19c: Automatic GPU Mipmap pyramid (`pass.mipmapped: true` + `filter: "mipmap-linear"`) & `@hypit/motion-fine#radial-blur`
    //     19d: `Builtins` spacetime velocities (`u_source_velocity`, `u_spatial_velocity`), NF-5 `inputMargin`, & validator gates
    // -------------------------------------------------------------------------
    if (shouldRun("19-r31a-orthogonal-shader-primitives")) {
      const c19T0 = performance.now();
      const w19 = 320;
      const h19 = 180;
      const writeNle19 = async (fileName, project) => {
        await writeFile(join(projRoot, fileName), serializeNleProject(project), "utf8");
      };
      const compRoot19 = join(projRoot, "components");
      const tapsOpDir = join(compRoot19, "r31a-taps-op");
      const mipOpDir = join(compRoot19, "r31a-mip-op");
      const velOpDir = join(compRoot19, "r31a-vel-op");
      const marginOpDir = join(compRoot19, "r31a-margin-op");
      await Promise.all([
        mkdir(tapsOpDir, { recursive: true }),
        mkdir(mipOpDir, { recursive: true }),
        mkdir(velOpDir, { recursive: true }),
        mkdir(marginOpDir, { recursive: true }),
      ]);

      try {
        await writeFile(join(tapsOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r31a-taps-op",',
          '  title: "R3.1-A Temporal Taps Probe",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      temporalInputs: {",
          '        prevFrame: { input: "signal", offset: { kind: "frame", offset: ["-2", "1"] }, boundary: "transparent" },',
          '        prevSec: { input: "signal", offset: { kind: "time", offset: { ticks: "-1", timeBase: { numerator: 1, denominator: 10 } } }, boundary: "clamp" },',
          "      },",
          "      passes: [{",
          '        id: "taps",',
          '        inputs: { u_curr: "signal", u_prev_f: "prevFrame", u_prev_s: "prevSec" },',
          "        fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let c = textureSampleLevel(u_curr, samp, in.uv, 0.0);",
          "  let pf = textureSampleLevel(u_prev_f, samp, in.uv, 0.0);",
          "  let ps = textureSampleLevel(u_prev_s, samp, in.uv, 0.0);",
          "  let r = max(c.r, max(c.g, c.b));",
          "  let g = max(pf.r, max(pf.g, pf.b));",
          "  let bl = max(ps.r, max(ps.g, ps.b));",
          "  return vec4<f32>(r, g, bl, 1.0);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await writeFile(join(mipOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r31a-mip-op",',
          '  title: "R3.1-A Mipmap Pyramid Probe",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      passes: [",
          "        {",
          '          id: "checker",',
          '          inputs: { u_signal: "signal" },',
          "          mipmapped: true,",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let cell = vec2<i32>(floor(in.pos.xy * 0.5));",
          "  let parity = f32((cell.x + cell.y) & 1);",
          "  return vec4<f32>(parity, parity, parity, 1.0);",
          "}`,",
          "        },",
          "        {",
          '          id: "sample_lod",',
          '          inputs: { u_p1: "checker" },',
          '          samplers: { u_p1: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } },',
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  return sample_u_p1(in.uv, 4.0);",
          "}`,",
          "        },",
          "      ],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await writeFile(join(velOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r31a-vel-op",',
          '  title: "R3.1-A Velocity Builtins Probe",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      passes: [{",
          '        id: "vel",',
          '        inputs: { u_signal: "signal" },',
          "        fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let r = clamp(b.u_source_velocity / 4.0, 0.0, 1.0);",
          "  let g = clamp(b.u_spatial_velocity.x / 480.0, 0.0, 1.0);",
          "  let bl = clamp(b.u_frame_duration * 15.0, 0.0, 1.0);",
          "  return vec4<f32>(r, g, bl, 1.0);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await writeFile(join(marginOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r31a-margin-op",',
          '  title: "R3.1-A InputMargin Probe",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      inputMargin: { top: 32, right: 32, bottom: 32, left: 32 },",
          '      evaluate: `return () => ({ spatial: { clip: "reference", clipInset: [0.25, 0.25, 0.25, 0.25] } });`,',
          "      passes: [{",
          '        id: "margin",',
          '        inputs: { u_signal: "signal" },',
          "        fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let px = vec2<f32>(20.0 / max(b.u_region.z, 1.0), 0.0);",
          "  let leftSample = textureSampleLevel(u_signal, samp, clamp(in.uv - px, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);",
          "  let rightSample = textureSampleLevel(u_signal, samp, clamp(in.uv + px, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);",
          "  return max(leftSample, rightSample);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `19-r31a: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // 19a-1: Temporal Taps (frame-step vs physical-time) at 30fps vs 60fps
        const tapsBase19 = createNleProject({ id: "case-19a-taps", name: "19a-taps", canvas: { width: w19, height: h19 } });
        await writeNle19("timeline-19a-taps.svml", {
          ...tapsBase19,
          compositions: [{
            ...tapsBase19.compositions[0],
            picture: {
              ...tapsBase19.compositions[0].picture,
              tracks: [{
                id: "s-19a-taps", kind: "stack", enabled: true, isolate: true,
                processes: [{
                  id: "p-19a-taps", enabled: true,
                  operator: { package: "local/r31a-taps-op", symbol: "r31a-taps-op" },
                  parameters: {},
                }],
                tracks: [{
                  id: "v1-19a-box", kind: "picture", enabled: true,
                  items: [{
                    id: "r31a-moving-box", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
                    picture: {
                      frame: { width: 20, height: 48, fit: "fill" },
                      transform: { x: 20, y: 66 },
                      animations: {
                        x: { keyframes: [{ at: sec(0), value: 20 }, { at: sec(1), value: 260 }] },
                      },
                    },
                  }],
                }],
              }],
            },
          }],
        });
        const taps30 = await awaitDelivery(await delivery.start({
          document: "timeline-19a-taps.svml",
          destination: "exports/19a-taps-30fps.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19a-taps-30fps");
        const taps60 = await awaitDelivery(await delivery.start({
          document: "timeline-19a-taps.svml",
          destination: "exports/19a-taps-60fps.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 60, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19a-taps-60fps");

        const channelStats19 = (rgb, ch) => {
          let maxV = 0;
          let sumW = 0;
          let sumWX = 0;
          for (let y = 70; y < 110; y += 1) {
            for (let x = 0; x < w19; x += 1) {
              const v = rgb[(y * w19 + x) * 3 + ch];
              if (v > maxV) maxV = v;
              if (v > 120) {
                sumW += v;
                sumWX += v * x;
              }
            }
          }
          return { maxV, centroidX: sumW > 0 ? sumWX / sumW : -1 };
        };
        const taps30F0 = await decodeFrameRgb24(taps30.resource.address, 0);
        const f0G = channelStats19(taps30F0, 1);
        const f0B = channelStats19(taps30F0, 2);
        assert(f0G.maxV <= 10 && f0B.maxV >= 200,
          `19a-boundary: expected boundary=transparent G<=10 and boundary=clamp B>=200 at f0, got G=${f0G.maxV} B=${f0B.maxV}`);

        const taps30Half = await decodeFrameRgb24(taps30.resource.address, 15);
        const taps60Half = await decodeFrameRgb24(taps60.resource.address, 30);
        const r30 = channelStats19(taps30Half, 0);
        const r60 = channelStats19(taps60Half, 0);
        const g30 = channelStats19(taps30Half, 1);
        const g60 = channelStats19(taps60Half, 1);
        const b30 = channelStats19(taps30Half, 2);
        const b60 = channelStats19(taps60Half, 2);
        assert(Math.abs(r30.centroidX - r60.centroidX) <= 1.2 && Math.abs(b30.centroidX - b60.centroidX) <= 1.2,
          `19a-time-tap: physical -0.1s tap must be fps-invariant across 30/60fps (R=${r30.centroidX.toFixed(1)}/${r60.centroidX.toFixed(1)}, B=${b30.centroidX.toFixed(1)}/${b60.centroidX.toFixed(1)})`);
        assert(r30.centroidX - b30.centroidX >= 20 && g60.centroidX - g30.centroidX >= 5.5,
          `19a-frame-vs-time: expected -2f tap to be fps-dependent while -0.1s is invariant (G30=${g30.centroidX.toFixed(1)}, G60=${g60.centroidX.toFixed(1)}, R-B=${(r30.centroidX - b30.centroidX).toFixed(1)})`);

        // 19a-2: Temporal Taps over real video asset -> WebCodecs zero-reset footprint
        const tapsVidBase = createNleProject({ id: "case-19a-vid", name: "19a-vid", canvas: { width: w19, height: h19 } });
        await writeNle19("timeline-19a-vid.svml", {
          ...tapsVidBase,
          compositions: [{
            ...tapsVidBase.compositions[0],
            picture: {
              ...tapsVidBase.compositions[0].picture,
              tracks: [{
                id: "v1-19a-vid", kind: "picture", enabled: true,
                items: [mediaItem("r31a-vid-taps", assets.r2MovingBox, sec(0), sec(2, 3), {
                  width: w19, height: h19,
                  processes: [{
                    id: "p-19a-vid-taps", enabled: true,
                    operator: { package: "local/r31a-taps-op", symbol: "r31a-taps-op" },
                    parameters: {},
                  }],
                })],
              }],
            },
          }],
        });
        const tapsVidRes = await awaitDelivery(await delivery.start({
          document: "timeline-19a-vid.svml",
          destination: "exports/19a-taps-video.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19a-taps-video");
        assert(tapsVidRes.execution.capture === "webcodecs" && (tapsVidRes.execution.timings?.decoderResets ?? 0) === 0,
          `19a-vid: expected zero-reset WebCodecs decode for video temporal taps, got ${JSON.stringify(tapsVidRes.execution)}`);

        // 19b: First-class hardware samplers via `@hypit/motion-fine#motion-tile`
        const runMotionTile19 = async (edgeMode) => {
          const base = createNleProject({ id: `case-19b-${edgeMode}`, name: `19b-${edgeMode}`, canvas: { width: w19, height: h19 } });
          const doc = `timeline-19b-${edgeMode}.svml`;
          await writeNle19(doc, {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: `s-19b-${edgeMode}`, kind: "stack", enabled: true, isolate: true,
                  processes: [{
                    id: `p-19b-${edgeMode}`, enabled: true,
                    operator: { package: "@hypit/motion-fine", symbol: "motion-tile" },
                    parameters: { tileWidth: 50, tileHeight: 100, offsetX: 0, offsetY: 0, edgeMode },
                  }],
                  tracks: [
                    {
                      id: `v1-19b-${edgeMode}`, kind: "picture", enabled: true,
                      items: [{
                        id: `left-red-${edgeMode}`, kind: "present", source: "component",
                        component: { package: "@hypit/picture-elements", symbol: "shape" },
                        start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                        parameters: { kind: "rectangle", fill: { color: "#f02020", opacity: 1 }, stroke: { width: 0 } },
                        picture: { frame: { width: w19 / 2, height: h19, fit: "fill" }, transform: { x: 0, y: 0 } },
                      }],
                    },
                    {
                      id: `v2-19b-${edgeMode}`, kind: "picture", enabled: true,
                      items: [{
                        id: `right-blue-${edgeMode}`, kind: "present", source: "component",
                        component: { package: "@hypit/picture-elements", symbol: "shape" },
                        start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                        parameters: { kind: "rectangle", fill: { color: "#2050f0", opacity: 1 }, stroke: { width: 0 } },
                        picture: { frame: { width: w19 / 2, height: h19, fit: "fill" }, transform: { x: w19 / 2, y: 0 } },
                      }],
                    },
                  ],
                }],
              },
            }],
          });
          const res = await awaitDelivery(await delivery.start({
            document: doc,
            destination: `exports/19b-tile-${edgeMode}.mp4`,
            profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#080c12", quality: "standard" } },
          }), `19b-tile-${edgeMode}`);
          return decodeFrameRgb24(res.resource.address, 1);
        };
        const pxAt19 = (rgb, x, y) => {
          const o = (y * w19 + x) * 3;
          return [rgb[o], rgb[o + 1], rgb[o + 2]];
        };
        const tileMirror = await runMotionTile19("mirror-repeat");
        const tileRepeat = await runMotionTile19("repeat");
        const tileBorder = await runMotionTile19("transparent-border");
        const mL = pxAt19(tileMirror, 60, 90);
        const mR = pxAt19(tileMirror, 260, 90);
        assert(mL[0] > 180 && mL[2] < 70 && mR[2] > 180 && mR[0] < 70,
          `19b-mirror: expected mirrored left=red right=blue, got L=${JSON.stringify(mL)} R=${JSON.stringify(mR)}`);
        const repL = pxAt19(tileRepeat, 60, 90);
        const repR = pxAt19(tileRepeat, 260, 90);
        assert(repL[2] > 180 && repL[0] < 70 && repR[0] > 180 && repR[2] < 70,
          `19b-repeat: expected periodic wrap left=blue right=red, got L=${JSON.stringify(repL)} R=${JSON.stringify(repR)}`);
        const bdrL = pxAt19(tileBorder, 40, 90);
        const bdrR = pxAt19(tileBorder, 280, 90);
        const bdrMidL = pxAt19(tileBorder, 120, 90);
        const bdrMidR = pxAt19(tileBorder, 200, 90);
        assert(Math.max(...bdrL) < 35 && Math.max(...bdrR) < 35 && bdrMidL[0] > 180 && bdrMidR[2] > 180,
          `19b-transparent-border: expected transparent exterior & bright center, got L=${JSON.stringify(bdrL)} R=${JSON.stringify(bdrR)} midL=${JSON.stringify(bdrMidL)} midR=${JSON.stringify(bdrMidR)}`);

        // 19c: Automatic GPU Mipmap pyramid (`pass.mipmapped: true` + `filter: "mipmap-linear"`) & `@hypit/motion-fine#radial-blur`
        const mipBase = createNleProject({ id: "case-19c-mip", name: "19c-mip", canvas: { width: w19, height: h19 } });
        await writeNle19("timeline-19c-mip.svml", {
          ...mipBase,
          compositions: [{
            ...mipBase.compositions[0],
            picture: {
              ...mipBase.compositions[0].picture,
              tracks: [{
                id: "v1-19c-mip", kind: "picture", enabled: true,
                items: [{
                  id: "r31a-mip-src", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                  parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
                  picture: {
                    frame: { width: w19, height: h19, fit: "fill" },
                    processes: [{
                      id: "p-19c-mip", enabled: true,
                      operator: { package: "local/r31a-mip-op", symbol: "r31a-mip-op" },
                      parameters: {},
                    }],
                  },
                }],
              }],
            },
          }],
        });
        const mipRes = await awaitDelivery(await delivery.start({
          document: "timeline-19c-mip.svml",
          destination: "exports/19c-mipmap.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19c-mipmap");
        const mipRgb = await decodeFrameRgb24(mipRes.resource.address, 1);
        let mipSum = 0;
        let mipSq = 0;
        let mipCount = 0;
        for (let y = 30; y < h19 - 30; y += 2) {
          for (let x = 40; x < w19 - 40; x += 2) {
            const v = mipRgb[(y * w19 + x) * 3];
            mipSum += v;
            mipSq += v * v;
            mipCount += 1;
          }
        }
        const mipMean = mipSum / mipCount;
        const mipStd = Math.sqrt(Math.max(0, mipSq / mipCount - mipMean * mipMean));
        assert(mipMean >= 95 && mipMean <= 165 && mipStd < 12,
          `19c-mipmap: expected LOD 4 checkerboard to average to smooth mid-gray, got mean=${mipMean.toFixed(1)} std=${mipStd.toFixed(2)}`);

        const radialBase = createNleProject({ id: "case-19c-radial", name: "19c-radial", canvas: { width: w19, height: h19 } });
        await writeNle19("timeline-19c-radial.svml", {
          ...radialBase,
          compositions: [{
            ...radialBase.compositions[0],
            picture: {
              ...radialBase.compositions[0].picture,
              tracks: [{
                id: "s-19c-radial", kind: "stack", enabled: true, isolate: true,
                processes: [{
                  id: "p-19c-radial", enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "radial-blur" },
                  parameters: { mode: "zoom", amount: 70, centerX: 50, centerY: 50, samples: 17 },
                }],
                tracks: [{
                  id: "v1-19c-dot", kind: "picture", enabled: true,
                  items: [{
                    id: "r31a-dot", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                    parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
                    picture: { frame: { width: 32, height: 32, fit: "fill" }, transform: { x: 144, y: 74 } },
                  }],
                }],
              }],
            },
          }],
        });
        const radialRes = await awaitDelivery(await delivery.start({
          document: "timeline-19c-radial.svml",
          destination: "exports/19c-radial-blur.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19c-radial-blur");
        const radialRgb = await decodeFrameRgb24(radialRes.resource.address, 1);
        const radCenter = pxAt19(radialRgb, 160, 90)[0];
        const radStreak = pxAt19(radialRgb, 184, 90)[0];
        assert(radCenter > 220 && radStreak > 25,
          `19c-radial-blur: expected bright center and outward zoom streak, got center=${radCenter} streak=${radStreak}`);

        // 19d-1: `u_source_velocity` (2x retimed video) & `u_spatial_velocity` (+240 px/s box)
        const srcVelBase = createNleProject({ id: "case-19d-srcvel", name: "19d-srcvel", canvas: { width: w19, height: h19 } });
        await writeNle19("timeline-19d-srcvel.svml", {
          ...srcVelBase,
          compositions: [{
            ...srcVelBase.compositions[0],
            picture: {
              ...srcVelBase.compositions[0].picture,
              tracks: [{
                id: "v1-19d-srcvel", kind: "picture", enabled: true,
                items: [mediaItem("r31a-2x-vid", assets.r2MovingBox, sec(0), sec(1, 3), {
                  width: w19, height: h19, rateNum: 2, rateDen: 1,
                  processes: [{
                    id: "p-19d-srcvel", enabled: true,
                    operator: { package: "local/r31a-vel-op", symbol: "r31a-vel-op" },
                    parameters: {},
                  }],
                })],
              }],
            },
          }],
        });
        const srcVelRes = await awaitDelivery(await delivery.start({
          document: "timeline-19d-srcvel.svml",
          destination: "exports/19d-srcvel.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19d-srcvel");
        const srcVelPx = pxAt19(await decodeFrameRgb24(srcVelRes.resource.address, 4), 160, 90);
        assert(srcVelPx[0] >= 116 && srcVelPx[0] <= 140 && srcVelPx[2] >= 116 && srcVelPx[2] <= 140,
          `19d-srcvel: expected u_source_velocity=2.0 (R~128) and u_frame_duration=1/30 (B~128), got ${JSON.stringify(srcVelPx)}`);

        const spVelBase = createNleProject({ id: "case-19d-spvel", name: "19d-spvel", canvas: { width: w19, height: h19 } });
        await writeNle19("timeline-19d-spvel.svml", {
          ...spVelBase,
          compositions: [{
            ...spVelBase.compositions[0],
            picture: {
              ...spVelBase.compositions[0].picture,
              tracks: [{
                id: "s-19d-spvel", kind: "stack", enabled: true, isolate: true,
                processes: [{
                  id: "p-19d-spvel", enabled: true,
                  operator: { package: "local/r31a-vel-op", symbol: "r31a-vel-op" },
                  parameters: {},
                }],
                tracks: [{
                  id: "v1-19d-spvel", kind: "picture", enabled: true,
                  items: [{
                    id: "r31a-fast-box", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
                    picture: {
                      frame: { width: 60, height: 60, fit: "fill" },
                      transform: { x: 20, y: 60 },
                      animations: { x: { keyframes: [{ at: sec(0), value: 20 }, { at: sec(1), value: 260 }] } },
                    },
                  }],
                }],
              }],
            },
          }],
        });
        const spVelRes = await awaitDelivery(await delivery.start({
          document: "timeline-19d-spvel.svml",
          destination: "exports/19d-spvel.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19d-spvel");
        const spVelPx = pxAt19(await decodeFrameRgb24(spVelRes.resource.address, 15), 160, 90);
        assert(spVelPx[1] >= 116 && spVelPx[1] <= 140,
          `19d-spvel: expected u_spatial_velocity.x=+240px/s (G~128), got ${JSON.stringify(spVelPx)}`);

        // 19d-2: NF-5 `inputMargin` samples real pixels outside `clipInset` while cropping output back to clip
        const marginBase = createNleProject({ id: "case-19d-margin", name: "19d-margin", canvas: { width: w19, height: h19 } });
        await writeNle19("timeline-19d-margin.svml", {
          ...marginBase,
          compositions: [{
            ...marginBase.compositions[0],
            picture: {
              ...marginBase.compositions[0].picture,
              tracks: [{
                id: "s-19d-margin", kind: "stack", enabled: true, isolate: true,
                processes: [{
                  id: "p-19d-margin", enabled: true,
                  operator: { package: "local/r31a-margin-op", symbol: "r31a-margin-op" },
                  parameters: {},
                }],
                tracks: [
                  {
                    id: "v1-19d-bg", kind: "picture", enabled: true,
                    items: [{
                      id: "r31a-green-outer", kind: "present", source: "component",
                      component: { package: "@hypit/picture-elements", symbol: "shape" },
                      start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                      parameters: { kind: "rectangle", fill: { color: "#18f060", opacity: 1 }, stroke: { width: 0 } },
                      picture: { frame: { width: w19, height: h19, fit: "fill" } },
                    }],
                  },
                  {
                    id: "v2-19d-inner", kind: "picture", enabled: true,
                    items: [{
                      id: "r31a-black-inner", kind: "present", source: "component",
                      component: { package: "@hypit/picture-elements", symbol: "shape" },
                      start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                      parameters: { kind: "rectangle", fill: { color: "#000000", opacity: 1 }, stroke: { width: 0 } },
                      picture: { frame: { width: w19 / 2, height: h19 / 2, fit: "fill" }, transform: { x: w19 / 4, y: h19 / 4 } },
                    }],
                  },
                ],
              }],
            },
          }],
        });
        const marginRes = await awaitDelivery(await delivery.start({
          document: "timeline-19d-margin.svml",
          destination: "exports/19d-margin.mp4",
          profile: { picture: { width: w19, height: h19, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" } },
        }), "19d-margin");
        const marginRgb = await decodeFrameRgb24(marginRes.resource.address, 1);
        const insideNearEdge = pxAt19(marginRgb, 88, 90);
        const outsideClip = pxAt19(marginRgb, 40, 90);
        assert(insideNearEdge[1] > 180 && outsideClip[1] < 30,
          `19d-inputMargin: expected clipped interior near edge to sample green exterior via inputMargin & exterior cropped, got in=${JSON.stringify(insideNearEdge)} out=${JSON.stringify(outsideClip)}`);

        // 19d-3: Negative validator gates for `assertPictureShaderProgram`
        const expectShaderThrows = (prog, inputs, label) => {
          let threw = false;
          try { assertPictureShaderProgram(prog, inputs); } catch { threw = true; }
          assert(threw, `19d-validator: expected rejection for ${label}`);
        };
        const minFrag = "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }";
        expectShaderThrows({ passes: [{ id: "p", fragment: minFrag, inputs: { u_signal: "signal" }, samplers: { u_missing: { addressMode: "repeat" } } }] }, ["signal"], "sampler for undeclared binding");
        expectShaderThrows({ passes: [{ id: "p", fragment: minFrag, inputs: { u_signal: "signal" }, samplers: { u_signal: { addressMode: "bogus" } } }] }, ["signal"], "invalid sampler addressMode");
        expectShaderThrows({ temporalInputs: { prev: { input: "missing", offset: { kind: "frame", offset: ["-1", "1"] } } }, passes: [{ id: "p", fragment: minFrag, inputs: { u_signal: "signal" } }] }, ["signal"], "temporal input referencing unknown input");
        expectShaderThrows({ temporalInputs: { signal: { input: "signal", offset: { kind: "frame", offset: ["-1", "1"] } } }, passes: [{ id: "p", fragment: minFrag, inputs: { u_signal: "signal" } }] }, ["signal"], "temporal input colliding with base input");
        expectShaderThrows({ temporalInputs: { prev: { input: "signal", offset: { kind: "frame", offset: ["-100", "1"] } } }, passes: [{ id: "p", fragment: minFrag, inputs: { u_signal: "signal" } }] }, ["signal"], "temporal frame offset out of [-60, 60]");
        expectShaderThrows({ passes: [{ id: "p", fragment: `const samp_u_signal: i32 = 1;\n${minFrag}`, inputs: { u_signal: "signal" }, samplers: { u_signal: { addressMode: "mirror-repeat" } } }] }, ["signal"], "redeclaring auto-injected samp_u_signal");

        const c19WallMs = Math.round(performance.now() - c19T0);
        console.log(`  PASS 19-r31a-orthogonal-shader-primitives | taps(30v60+vid rst=0) | samplers(mirror+repeat+border) | mip(mean=${mipMean.toFixed(0)} std=${mipStd.toFixed(1)})+radial | vel(src=${srcVelPx[0]} sp=${spVelPx[1]})+margin+val(6) | ${(c19WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("19-r31a-orthogonal-shader-primitives", c19WallMs);
      } finally {
        await Promise.all([
          rm(tapsOpDir, { recursive: true, force: true }),
          rm(mipOpDir, { recursive: true, force: true }),
          rm(velOpDir, { recursive: true, force: true }),
          rm(marginOpDir, { recursive: true, force: true }),
        ]);
        await host.components.refresh();
      }
    }

    // -----------------------------------------------------------------------
    // Case 20: R3.1 块 B — Orthogonal Compute Pass (workgroupBarrier + rgba16f
    //          storage texture + Params + mipmap handoff + Fail-Loud Dawn rejection)
    //          + GPU-Native rgba16f Persistent Feedback (`@hypit/motion-fine#trail-feedback`)
    //          sequential vs random-seek PNG vs sparse contact-sheet determinism
    // -----------------------------------------------------------------------
    if (shouldRun("20-r31b-compute-and-feedback")) {
      const c20T0 = performance.now();
      const w20 = 320;
      const h20 = 180;
      const writeNle20 = async (docName, proj) => {
        await writeFile(join(projRoot, docName), serializeNleProject(proj), "utf8");
      };
      const pxAt20 = (rgb, x, y) => {
        const o = (y * w20 + x) * 3;
        return [rgb[o], rgb[o + 1], rgb[o + 2]];
      };

      const computeOpDir = join(projRoot, "components", "r31b-compute-op");
      const badComputeOpDir = join(projRoot, "components", "r31b-bad-compute");
      await Promise.all([
        mkdir(computeOpDir, { recursive: true }),
        mkdir(badComputeOpDir, { recursive: true }),
      ]);
      try {
        // 20a operator: fragment checkerboard -> compute 8x8 workgroupBarrier tile average * HDR gain(4.0) into rgba16f + mipmapped -> fragment LOD1 / 4.0
        await writeFile(join(computeOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r31b-compute-op",',
          '  title: "R3.1-B Compute Workgroup HDR Probe",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          '      precision: "rgba16f",',
          "      uniforms: { u_gain: 4.0 },",
          "      passes: [",
          "        {",
          '          id: "rb_checker",',
          '          inputs: { u_signal: "signal" },',
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let cell = vec2<i32>(floor(in.pos.xy * 0.5));",
          "  let odd = ((cell.x + cell.y) & 1) == 1;",
          "  return select(vec4<f32>(0.8, 0.0, 0.0, 1.0), vec4<f32>(0.0, 0.0, 0.8, 1.0), odd);",
          "}`,",
          "        },",
          "        {",
          '          id: "tile_reduce",',
          '          kind: "compute",',
          "          workgroupSize: [8, 8],",
          '          precision: "rgba16f",',
          "          mipmapped: true,",
          '          inputs: { u_in: "rb_checker" },',
          "          compute: `",
          "struct Params {",
          "  u_gain: f32,",
          "};",
          "var<workgroup> shTile: array<vec4<f32>, 64>;",
          "@compute @workgroup_size(8, 8, 1)",
          "fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {",
          "  let dims = vec2<i32>(textureDimensions(u_out));",
          "  let inDims = vec2<i32>(textureDimensions(u_in, 0));",
          "  let coord = vec2<i32>(gid.xy);",
          "  let idx = lid.y * 8u + lid.x;",
          "  let clamped = clamp(coord, vec2<i32>(0), max(inDims - vec2<i32>(1), vec2<i32>(0)));",
          "  shTile[idx] = textureLoad(u_in, clamped, 0);",
          "  workgroupBarrier();",
          "  for (var stride: u32 = 32u; stride > 0u; stride = stride >> 1u) {",
          "    if (idx < stride) {",
          "      shTile[idx] = shTile[idx] + shTile[idx + stride];",
          "    }",
          "    workgroupBarrier();",
          "  }",
          "  if (coord.x < dims.x && coord.y < dims.y) {",
          "    let avg = shTile[0] / 64.0;",
          "    textureStore(u_out, coord, vec4<f32>(avg.rgb * u.u_gain, 1.0));",
          "  }",
          "}`,",
          "        },",
          "        {",
          '          id: "tone",',
          '          inputs: { u_c: "tile_reduce" },',
          '          samplers: { u_c: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } },',
          "          fragment: `",
          "struct Params {",
          "  u_gain: f32,",
          "};",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let hdr = sample_u_c(in.uv, 1.0);",
          "  return vec4<f32>(hdr.rgb / max(u.u_gain, 1.0), 1.0);",
          "}`,",
          "        },",
          "      ],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // 20a-bad operator: valid static compute signature, invalid Dawn type in textureStore -> MUST fail loudly!
        await writeFile(join(badComputeOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r31b-bad-compute",',
          '  title: "R3.1-B Bad Compute WGSL Probe",',
          '  scopes: ["item"],',
          "  processTiming: false,",
          "  duration: 1,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      passes: [{",
          '        id: "bad_cs",',
          '        kind: "compute",',
          "        workgroupSize: [8, 8],",
          '        inputs: { u_signal: "signal" },',
          "        compute: `",
          "@compute @workgroup_size(8, 8, 1)",
          "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
          "  textureStore(u_out, vec2<i32>(gid.xy), 1.0);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `20-r31b: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // 20a-1: Custom Compute Pass workgroupBarrier + rgba16f HDR + Params + mipmap handoff
        const compBase20 = createNleProject({ id: "case-20a-compute", name: "20a-compute", canvas: { width: w20, height: h20 } });
        await writeNle20("timeline-20a-compute.svml", {
          ...compBase20,
          compositions: [{
            ...compBase20.compositions[0],
            picture: {
              ...compBase20.compositions[0].picture,
              tracks: [{
                id: "v1-20a", kind: "picture", enabled: true,
                items: [{
                  id: "r31b-comp-src", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                  parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
                  picture: {
                    frame: { width: w20, height: h20, fit: "fill" },
                    processes: [{
                      id: "p-20a-compute", enabled: true,
                      operator: { package: "local/r31b-compute-op", symbol: "r31b-compute-op" },
                      parameters: {},
                    }],
                  },
                }],
              }],
            },
          }],
        });
        const comp20Res = await awaitDelivery(await delivery.start({
          document: "timeline-20a-compute.svml",
          destination: "exports/20a-compute.png",
          profile: {
            picture: {
              width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 },
              background: "#000000", quality: "standard", format: "png", frames: [1],
            },
          },
        }), "20a-compute");
        const comp20Rgb = await decodeFrameRgb24(comp20Res.resource.address, 0);
        let rSum20 = 0, gSum20 = 0, bSum20 = 0, rSq20 = 0, cnt20 = 0;
        for (let y = 32; y < h20 - 32; y += 2) {
          for (let x = 40; x < w20 - 40; x += 2) {
            const [r, g, b] = pxAt20(comp20Rgb, x, y);
            rSum20 += r; gSum20 += g; bSum20 += b; rSq20 += r * r; cnt20 += 1;
          }
        }
        const rMean20 = rSum20 / cnt20;
        const gMean20 = gSum20 / cnt20;
        const bMean20 = bSum20 / cnt20;
        const rStd20 = Math.sqrt(Math.max(0, rSq20 / cnt20 - rMean20 * rMean20));
        // 0.4 * 4.0 = 1.6 in rgba16f, then / 4.0 -> 0.4 (~102). If clamped to rgba8, 1.0 / 4.0 -> 0.25 (~64)!
        assert(rMean20 >= 92 && rMean20 <= 112 && bMean20 >= 92 && bMean20 <= 112 && gMean20 < 8 && rStd20 < 6,
          `20a-compute: expected HDR rgba16f workgroup-reduced purple (~102,0,102 std<6), got (${rMean20.toFixed(1)}, ${gMean20.toFixed(1)}, ${bMean20.toFixed(1)}) std=${rStd20.toFixed(2)}`);

        // 20a-2: Negative compile-time validator gates (Compute + TDR + Feedback)
        const expectShaderThrows20 = (prog, inputs, label) => {
          let threw = false;
          try { assertPictureShaderProgram(prog, inputs); } catch { threw = true; }
          assert(threw, `20a-validator: expected rejection for ${label}`);
        };
        const minComp20 = "@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) gid: vec3<u32>) { textureStore(u_out, vec2<i32>(gid.xy), vec4<f32>(1.0)); }";
        const minFrag20 = "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }";
        expectShaderThrows20({ passes: [{ id: "c", kind: "compute", workgroupSize: [32, 16], compute: "@compute @workgroup_size(32, 16, 1) fn main() {}", inputs: { u_signal: "signal" } }] }, ["signal"], "workgroupSize > 256");
        expectShaderThrows20({ passes: [{ id: "c", kind: "compute", workgroupSize: [4, 4], compute: minComp20, inputs: { u_signal: "signal" } }] }, ["signal"], "workgroupSize mismatch");
        expectShaderThrows20({ passes: [{ id: "c", kind: "compute", fragment: minFrag20, compute: minComp20, inputs: { u_signal: "signal" } }] }, ["signal"], "compute pass with fragment");
        expectShaderThrows20({ passes: [{ id: "f", kind: "fragment", fragment: minFrag20, compute: minComp20, inputs: { u_signal: "signal" } }] }, ["signal"], "fragment pass with compute");
        expectShaderThrows20({ passes: Array.from({ length: 17 }, (_, i) => ({ id: `p${i}`, fragment: minFrag20, inputs: { u_signal: "signal" } })) }, ["signal"], "passes.length > 16 TDR cap");
        expectShaderThrows20({ feedback: { buffers: { prev: { source: "missing_pass" } } }, passes: [{ id: "p", fragment: minFrag20, inputs: { u_signal: "signal" } }] }, ["signal"], "feedback unknown source pass");
        expectShaderThrows20({ feedback: { buffers: { a: { source: "p" }, b1: { source: "p" }, c: { source: "p" }, d: { source: "p" }, e: { source: "p" } } }, passes: [{ id: "p", fragment: minFrag20, inputs: { u_signal: "signal" } }] }, ["signal"], "feedback > 4 buffers");
        expectShaderThrows20({ passes: [{ id: "c", kind: "compute", compute: `const u_out: i32 = 1;\n${minComp20}`, inputs: { u_signal: "signal" } }] }, ["signal"], "compute redeclaring u_out");

        // 20a-3: WebGPU/Dawn Fail-Loud runtime rejection of invalid compute WGSL across MP4 + PNG
        const badCompBase = createNleProject({ id: "case-20a-bad-compute", name: "20a-bad-compute", canvas: { width: w20, height: h20 } });
        await writeNle20("timeline-20a-bad-compute.svml", {
          ...badCompBase,
          compositions: [{
            ...badCompBase.compositions[0],
            picture: {
              ...badCompBase.compositions[0].picture,
              tracks: [{
                id: "v1-20a-bad", kind: "picture", enabled: true,
                items: [{
                  id: "r31b-bad-src", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                  parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
                  picture: {
                    frame: { width: w20, height: h20, fit: "fill" },
                    processes: [{
                      id: "p-20a-bad-cs", enabled: true,
                      operator: { package: "local/r31b-bad-compute", symbol: "r31b-bad-compute" },
                      parameters: {},
                    }],
                  },
                }],
              }],
            },
          }],
        });
        let badCompMp4Err = "";
        try {
          await awaitDelivery(await delivery.start({
            document: "timeline-20a-bad-compute.svml",
            destination: "exports/20a-bad-compute.mp4",
            profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
          }), "20a-bad-compute-mp4");
        } catch (err) {
          badCompMp4Err = err instanceof Error ? err.message : String(err);
        }
        assert(badCompMp4Err.includes("WGSL shader compilation failed") && /\bline \d+:\d+/u.test(badCompMp4Err),
          `20a-fail-loud-mp4: expected Dawn compute WGSL diagnostic with line number, got: ${badCompMp4Err || "(silently succeeded!)"}`);
        let badCompPngErr = "";
        try {
          await awaitDelivery(await delivery.start({
            document: "timeline-20a-bad-compute.svml",
            destination: "exports/20a-bad-compute.png",
            profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
          }), "20a-bad-compute-png");
        } catch (err) {
          badCompPngErr = err instanceof Error ? err.message : String(err);
        }
        assert(badCompPngErr.includes("WGSL shader compilation failed") && /\bline \d+:\d+/u.test(badCompPngErr),
          `20a-fail-loud-png: expected Dawn compute WGSL diagnostic on still PNG, got: ${badCompPngErr || "(silently succeeded!)"}`);

        // 20c: GPU-Native rgba16f Persistent Feedback (`@hypit/motion-fine#trail-feedback`)
        //      Determinism across Sequential MP4, Cold Single-Frame PNG Seek, and Sparse Contact-Sheet!
        const makeTrailProj = (id, decay) => {
          const base = createNleProject({ id, name: id, canvas: { width: w20, height: h20 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: "s-20c-trail", kind: "stack", enabled: true, isolate: true,
                  processes: [{
                    id: "p-20c-trail", enabled: true,
                    operator: { package: "@hypit/motion-fine", symbol: "trail-feedback" },
                    parameters: { decay, mixMode: "lighten", prerollSeconds: 2 },
                  }],
                  tracks: [{
                    id: "v1-20c-dot", kind: "picture", enabled: true,
                    items: [{
                      id: "r31b-sweep-dot", kind: "present", source: "component",
                      component: { package: "@hypit/picture-elements", symbol: "shape" },
                      start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                      parameters: { kind: "rectangle", fill: { color: "#ffaa22", opacity: 1 }, stroke: { width: 0 } },
                      picture: {
                        frame: { width: 24, height: 24, fit: "fill" },
                        transform: { x: 20, y: 78 },
                        animations: {
                          x: { keyframes: [{ at: sec(0), value: 20 }, { at: sec(1), value: 260 }] },
                        },
                      },
                    }],
                  }],
                }],
              },
            }],
          };
        };

        const trailHighProj = makeTrailProj("case-20c-trail-high", 0.88);
        await writeNle20("timeline-20c-trail-high.svml", trailHighProj);

        // Verify compiler + segment planner classify feedback shader as `sequential`!
        const trailComp = await prepareNleCompilation({
          host,
          document: "timeline-20c-trail-high.svml",
          snapshot: trailHighProj,
          composition: trailHighProj.compositions[0].id,
          pictureOnly: true,
        });
        const trailSegPlan = trailComp.planSegments({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: w20, height: h20, background: "#000000" },
          quality: "standard",
        });
        assert(trailSegPlan.segments.length > 0 && trailSegPlan.segments.every(s => s.hasSequential),
          `20c-contract: expected trail-feedback segments to be marked hasSequential=true, got ${JSON.stringify(trailSegPlan.segments)}`);

        // 1. Full sequential MP4 export (frames 0..29)
        const trailMp4Res = await awaitDelivery(await delivery.start({
          document: "timeline-20c-trail-high.svml",
          destination: "exports/20c-trail-seq.mp4",
          profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "20c-trail-seq");
        assert((trailMp4Res.execution.timings?.peakSurfaces ?? 0) <= 24,
          `20c-surfaces: peakSurfaces exceeded 24 (${trailMp4Res.execution.timings?.peakSurfaces})`);
        const trailSeqF18 = await decodeFrameRgb24(trailMp4Res.resource.address, 18);

        // At frame 18 (t = 18/30 = 0.6s), x = 20 + 0.6 * 240 = 164..188, y = 78..102
        const headR = pxAt20(trailSeqF18, 176, 90)[0];
        const nearTrailR = pxAt20(trailSeqF18, 136, 90)[0];
        const farTrailR = pxAt20(trailSeqF18, 96, 90)[0];
        const aheadR = pxAt20(trailSeqF18, 240, 90)[0];
        assert(headR > 210 && nearTrailR > 95 && farTrailR > 30 && nearTrailR > farTrailR + 20 && aheadR < 10,
          `20c-trail-profile: expected decaying trail behind moving square at f18, got head=${headR} near=${nearTrailR} far=${farTrailR} ahead=${aheadR}`);

        // 2. Cold single-frame PNG capture at frame 18 (random-seek GPU preroll!)
        const trailStillRes = await awaitDelivery(await delivery.start({
          document: "timeline-20c-trail-high.svml",
          destination: "exports/20c-trail-still-f18.png",
          profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [18] } },
        }), "20c-trail-still-f18");
        const trailStillF18 = await decodeFrameRgb24(trailStillRes.resource.address, 0);
        const seqVsStillMad20 = meanAbsRgbDiff(trailSeqF18, trailStillF18);
        assert(seqVsStillMad20 < 3.5,
          `20c-random-seek-determinism: single-frame PNG seek at f18 diverged from sequential MP4 (MAD=${seqVsStillMad20.toFixed(2)}, expected < 3.5)`);

        // 3. Sparse 3-frame contact-sheet [0, 10, 18] (forward incremental step reuse: 0 -> 1..10 -> 11..18)
        const sheetSpec20 = { columns: 3, rows: 1, labels: false, cellWidth: w20, cellHeight: h20 };
        const trailSheetRes = await awaitDelivery(await delivery.start({
          document: "timeline-20c-trail-high.svml",
          destination: "exports/20c-trail-sheet.png",
          profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0, 10, 18], sheet: sheetSpec20 } },
        }), "20c-trail-sheet");
        const geom20 = computeContactSheetGeometry({ columns: 3, rows: 1, cellWidth: w20, cellHeight: h20, labels: false });
        const cell0X20 = geom20.outerPad + geom20.border;
        const cell2X20 = geom20.outerPad + 2 * (geom20.tileWidth + geom20.gap) + geom20.border;
        const cellY20 = geom20.outerPad + geom20.border;
        const sheetCell0 = await decodeFrameRgb24(trailSheetRes.resource.address, 0, `crop=${w20}:${h20}:${cell0X20}:${cellY20}`);
        const sheetCell18 = await decodeFrameRgb24(trailSheetRes.resource.address, 0, `crop=${w20}:${h20}:${cell2X20}:${cellY20}`);
        const sheetVsStillMad20 = meanAbsRgbDiff(trailStillF18, sheetCell18);
        assert(sheetVsStillMad20 < 0.5,
          `20c-sheet-determinism: sparse contact-sheet [0,10,18] cell 18 diverged from cold single-frame PNG (MAD=${sheetVsStillMad20.toFixed(3)}, expected < 0.5)`);
        // Cell 0 (frame 0) must have bright head at x=32 and zero stale trail from previous render at x=136!
        assert(pxAt20(sheetCell0, 32, 90)[0] > 210 && pxAt20(sheetCell0, 136, 90)[0] < 10,
          `20c-clean-f0: frame 0 leaked stale feedback state (head=${pxAt20(sheetCell0, 32, 90)[0]}, stale136=${pxAt20(sheetCell0, 136, 90)[0]})`);

        // 4. Parameter change / history invalidation: lowering decay to 0.35 MUST shorten trail cleanly
        const trailLowProj = makeTrailProj("case-20c-trail-low", 0.35);
        await writeNle20("timeline-20c-trail-low.svml", trailLowProj);
        const trailLowRes = await awaitDelivery(await delivery.start({
          document: "timeline-20c-trail-low.svml",
          destination: "exports/20c-trail-low-f18.png",
          profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [18] } },
        }), "20c-trail-low-f18");
        const trailLowF18 = await decodeFrameRgb24(trailLowRes.resource.address, 0);
        const nearLowR = pxAt20(trailLowF18, 136, 90)[0];
        assert(nearLowR < nearTrailR * 0.35,
          `20c-invalidation: decay=0.35 trail should decay sharply vs decay=0.88 (low=${nearLowR}, high=${nearTrailR})`);

        // 5. Rotary <motion-blur> shutter wrapping feedback shader MUST lock to shutterHost (zero 5x double-stepping!)
        const trailShutterBase = makeTrailProj("case-20c-trail-shutter", 0.88);
        const trailShutterProj = {
          ...trailShutterBase,
          compositions: [{
            ...trailShutterBase.compositions[0],
            picture: {
              ...trailShutterBase.compositions[0].picture,
              tracks: [{
                id: "s-20c-shutter-wrap", kind: "stack", enabled: true, isolate: true,
                motionBlur: { shutterAngle: 180 },
                tracks: trailShutterBase.compositions[0].picture.tracks,
              }],
            },
          }],
        };
        await writeNle20("timeline-20c-trail-shutter.svml", trailShutterProj);
        const trailShutterRes = await awaitDelivery(await delivery.start({
          document: "timeline-20c-trail-shutter.svml",
          destination: "exports/20c-trail-shutter-f18.png",
          profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [18] } },
        }), "20c-trail-shutter-f18");
        const trailShutterF18 = await decodeFrameRgb24(trailShutterRes.resource.address, 0);
        const shutterVsStillMad20 = meanAbsRgbDiff(trailStillF18, trailShutterF18);
        assert(shutterVsStillMad20 < 0.5,
          `20c-shutter-lock: feedback shader inside <motion-blur> double-stepped or drifted (MAD=${shutterVsStillMad20.toFixed(3)}, expected < 0.5)`);

        // 6. Feedback over a real H.264 video asset: sequential MP4 vs cold random-seek PNG preroll
        const trailVidBase = createNleProject({ id: "case-20c-trail-vid", name: "20c-trail-vid", canvas: { width: w20, height: h20 } });
        await writeNle20("timeline-20c-trail-vid.svml", {
          ...trailVidBase,
          compositions: [{
            ...trailVidBase.compositions[0],
            picture: {
              ...trailVidBase.compositions[0].picture,
              tracks: [{
                id: "v1-20c-vid", kind: "picture", enabled: true,
                items: [mediaItem("r31b-vid-trail", assets.r2MovingBox, sec(0), sec(1, 2), {
                  width: w20, height: h20,
                  processes: [{
                    id: "p-20c-vid-trail", enabled: true,
                    operator: { package: "@hypit/motion-fine", symbol: "trail-feedback" },
                    parameters: { decay: 0.85, mixMode: "lighten", prerollSeconds: 1 },
                  }],
                })],
              }],
            },
          }],
        });
        const trailVidMp4Res = await awaitDelivery(await delivery.start({
          document: "timeline-20c-trail-vid.svml",
          destination: "exports/20c-trail-vid.mp4",
          profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "20c-trail-vid-mp4");
        assert(trailVidMp4Res.execution.capture === "webcodecs" && (trailVidMp4Res.execution.timings?.decoderResets ?? 0) === 0,
          `20c-vid-seq: expected zero-reset WebCodecs sequential decode, got ${JSON.stringify(trailVidMp4Res.execution)}`);
        const trailVidStillRes = await awaitDelivery(await delivery.start({
          document: "timeline-20c-trail-vid.svml",
          destination: "exports/20c-trail-vid-f10.png",
          profile: { picture: { width: w20, height: h20, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [10] } },
        }), "20c-trail-vid-f10");
        const trailVidSeqF10 = await decodeFrameRgb24(trailVidMp4Res.resource.address, 10);
        const trailVidSeekF10 = await decodeFrameRgb24(trailVidStillRes.resource.address, 0);
        const vidSeekMad20 = meanAbsRgbDiff(trailVidSeqF10, trailVidSeekF10);
        assert(vidSeekMad20 < 4.5,
          `20c-vid-random-seek: video trail-feedback random-seek PNG diverged from sequential MP4 (MAD=${vidSeekMad20.toFixed(2)}, expected < 4.5)`);

        const c20WallMs = Math.round(performance.now() - c20T0);
        console.log(`  PASS 20-r31b-compute-and-feedback | compute(wg8x8+hdr=${rMean20.toFixed(0)}+mip+failLoud+val8) | feedback(seq=${nearTrailR}>${farTrailR}, seekMAD=${seqVsStillMad20.toFixed(2)}, sheetMAD=${sheetVsStillMad20.toFixed(3)}, shutterMAD=${shutterVsStillMad20.toFixed(3)}, vidMAD=${vidSeekMad20.toFixed(2)}, lowDecay=${nearLowR}) | ${(c20WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("20-r31b-compute-and-feedback", c20WallMs);
      } finally {
        await Promise.all([
          rm(computeOpDir, { recursive: true, force: true }),
          rm(badComputeOpDir, { recursive: true, force: true }),
        ]);
        await host.components.refresh();
      }
    }

    // -----------------------------------------------------------------------
    // Case 21: R3.1 块 C — Declarative On-Demand AOVs (`depth`, `motion-pair`, `motion`)
    //          + Analytical 3D Depth AOV & `@hypit/motion-fine#bokeh-blur` Rack Focus
    //          + `@hypit/motion-fine#optical-morph` Transition + Cut Fallback
    //          + Single-Input `motion` AOV over H.264 Video & Validator Gates
    // -----------------------------------------------------------------------
    if (shouldRun("21-r31c-aov-morph-and-bokeh")) {
      const c21T0 = performance.now();
      const w21 = 320;
      const h21 = 180;
      const writeNle21 = async (docName, proj) => {
        await writeFile(join(projRoot, docName), serializeNleProject(proj), "utf8");
      };
      const pxAt21 = (rgb, x, y) => {
        const o = (y * w21 + x) * 3;
        return [rgb[o], rgb[o + 1], rgb[o + 2]];
      };
      const lumaAt21 = (rgb, x, y) => {
        const [r, g, b] = pxAt21(rgb, x, y);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const meanHorizGrad21 = (rgb, x0, y0, x1, y1) => {
        let sum = 0;
        let cnt = 0;
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x < x1 - 1; x += 1) {
            sum += Math.abs(lumaAt21(rgb, x + 1, y) - lumaAt21(rgb, x, y));
            cnt += 1;
          }
        }
        return cnt > 0 ? sum / cnt : 0;
      };

      const checkerCompDir = join(projRoot, "components", "r31c-checker");
      const morphBoxCompDir = join(projRoot, "components", "r31c-morph-box");
      const motionOpDir = join(projRoot, "components", "r31c-motion-probe");
      await Promise.all([
        mkdir(checkerCompDir, { recursive: true }),
        mkdir(morphBoxCompDir, { recursive: true }),
        mkdir(motionOpDir, { recursive: true }),
      ]);
      try {
        // High-contrast 4x4 checkerboard component for 3D depth-of-field sharpness measurement
        await writeFile(join(checkerCompDir, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r31c-checker",',
          '  title: "R3.1-C Checkerboard Card",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    tint: p.number({ label: "Tint", default: 0, min: 0, max: 1 }),',
          "  },",
          "  render: ({ props }) => ({",
          "    region: { x: 0, y: 0, width: 160, height: 160 },",
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        uniforms: { u_tint: props.tint },",
          "        passes: [{",
          '          id: "chk",',
          "          inputs: {},",
          "          fragment: `",
          "struct Params { u_tint: f32 };",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let cell = vec2<i32>(floor(in.uv * 24.0));",
          "  let odd = ((cell.x + cell.y) & 1) == 1;",
          "  let cA = select(vec3<f32>(0.96, 0.96, 0.96), vec3<f32>(0.95, 0.78, 0.25), u.u_tint > 0.5);",
          "  let cB = vec3<f32>(0.05, 0.07, 0.12);",
          "  return vec4<f32>(select(cB, cA, odd), 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // Textured moving square / solid scene-cut component for optical-morph transition tests
        await writeFile(join(morphBoxCompDir, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r31c-morph-box",',
          '  title: "R3.1-C Morph Target Box",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    cx: p.number({ label: "Center X", default: 104, min: 0, max: 320 }),',
          '    mode: p.number({ label: "Mode", default: 0, min: 0, max: 2 }),',
          "  },",
          "  render: ({ props }) => ({",
          `    region: { x: 0, y: 0, width: ${w21}, height: ${h21} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        uniforms: { u_cx: props.cx, u_mode: props.mode },",
          "        passes: [{",
          '          id: "box",',
          "          inputs: {},",
          "          fragment: `",
          "struct Params { u_cx: f32, u_mode: f32 };",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let px = in.uv * vec2<f32>(320.0, 180.0);",
          "  if (u.u_mode > 1.5) {",
          "    let stripe = step(0.5, fract(px.y / 14.0));",
          "    return vec4<f32>(mix(vec3<f32>(0.08, 0.25, 0.88), vec3<f32>(0.18, 0.45, 0.96), stripe), 1.0);",
          "  }",
          "  if (u.u_mode > 0.5) {",
          "    let stripe = step(0.5, fract(px.x / 14.0));",
          "    return vec4<f32>(mix(vec3<f32>(0.88, 0.12, 0.14), vec3<f32>(0.96, 0.34, 0.18), stripe), 1.0);",
          "  }",
          "  let d = abs(px - vec2<f32>(u.u_cx, 90.0));",
          "  if (d.x < 12.0 && d.y < 12.0) { return vec4<f32>(0.98, 0.84, 0.25, 1.0); }",
          "  if (d.x < 24.0 && d.y < 24.0) { return vec4<f32>(0.94, 0.96, 0.98, 1.0); }",
          "  return vec4<f32>(0.09, 0.13, 0.20, 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // Custom operator reading both centered + forward single-input `motion` AOVs
        await writeFile(join(motionOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r31c-motion-probe",',
          '  title: "R3.1-C Motion AOV Probe",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      aovInputs: {",
          '        vel: { kind: "motion", input: "signal", direction: "centered", cut: "cut" },',
          '        fwd: { kind: "motion", input: "signal", direction: "forward" },',
          "      },",
          "      passes: [{",
          '        id: "probe",',
          '        inputs: { u_signal: "signal", u_vel: "vel", u_fwd: "fwd", u_cut: "cut" },',
          "        fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let vel = textureSampleLevel(u_vel, samp, in.uv, 0.0);",
          "  let fwd = textureSampleLevel(u_fwd, samp, in.uv, 0.0);",
          "  let cut = textureSampleLevel(u_cut, samp, vec2<f32>(0.5), 0.0);",
          "  let r = clamp(0.5 + vel.x * 8.0, 0.0, 1.0);",
          "  let g = clamp(0.5 + fwd.x * 8.0, 0.0, 1.0);",
          "  let b = clamp(vel.w * (1.0 - cut.x * 0.5), 0.0, 1.0);",
          "  return vec4<f32>(r, g, b, 1.0);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `21-r31c: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // 21a: Analytical 3D `depth` AOV + `@hypit/motion-fine#bokeh-blur` animated rack focus
        // Near card at z=+400 (viewZ=800, projected x=[10..130]), Far card at z=-800 (viewZ=2000, projected x=[190..298])
        const make3dSpaceLayer = () => ({
          id: "sp-21a", kind: "space", enabled: true,
          tracks: [
            {
              id: "v-21a-far", kind: "picture", enabled: true,
              items: [{
                id: "card-far", kind: "present", source: "component",
                component: { package: "local/r31c-checker", symbol: "r31c-checker" },
                start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                parameters: { tint: 1 },
                picture: {
                  frame: { width: 180, height: 180, fit: "fill" },
                  transform: { x: 210, y: 0, z: -800 },
                },
              }],
            },
            {
              id: "v-21a-near", kind: "picture", enabled: true,
              items: [{
                id: "card-near", kind: "present", source: "component",
                component: { package: "local/r31c-checker", symbol: "r31c-checker" },
                start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                parameters: { tint: 0 },
                picture: {
                  frame: { width: 80, height: 80, fit: "fill" },
                  transform: { x: 60, y: 50, z: 400 },
                },
              }],
            },
          ],
        });

        const bokehBase = createNleProject({ id: "case-21a-bokeh", name: "21a-bokeh", canvas: { width: w21, height: h21 } });
        await writeNle21("timeline-21a-bokeh.svml", {
          ...bokehBase,
          compositions: [{
            ...bokehBase.compositions[0],
            picture: {
              ...bokehBase.compositions[0].picture,
              tracks: [{
                id: "s-21a-bokeh", kind: "stack", enabled: true, isolate: true,
                processes: [{
                  id: "p-21a-bokeh", enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "bokeh-blur" },
                  parameters: { focusDistance: 800, focusRange: 140, maxRadius: 16, highlightBoost: 0.3, samples: 40 },
                  animations: {
                    focusDistance: { keyframes: [{ at: sec(0), value: 800 }, { at: sec(1), value: 2000 }] },
                  },
                }],
                tracks: [make3dSpaceLayer()],
              }],
            },
          }],
        });
        const bokehNearRes = await awaitDelivery(await delivery.start({
          document: "timeline-21a-bokeh.svml",
          destination: "exports/21a-bokeh-near.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "21a-bokeh-near");
        const bokehFarRes = await awaitDelivery(await delivery.start({
          document: "timeline-21a-bokeh.svml",
          destination: "exports/21a-bokeh-far.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [29] } },
        }), "21a-bokeh-far");
        const bokehNearRgb = await decodeFrameRgb24(bokehNearRes.resource.address, 0);
        const bokehFarRgb = await decodeFrameRgb24(bokehFarRes.resource.address, 0);

        const gradNearAtNearFocus = meanHorizGrad21(bokehNearRgb, 28, 48, 112, 132);
        const gradFarAtNearFocus = meanHorizGrad21(bokehNearRgb, 208, 52, 280, 128);
        const gradNearAtFarFocus = meanHorizGrad21(bokehFarRgb, 28, 48, 112, 132);
        const gradFarAtFarFocus = meanHorizGrad21(bokehFarRgb, 208, 52, 280, 128);
        assert(
          gradNearAtNearFocus > 25 && gradFarAtNearFocus < 16 && gradNearAtNearFocus > gradFarAtNearFocus * 4.0,
          `21a-bokeh-near: expected sharp near card & blurred far card at focus=800, got near=${gradNearAtNearFocus.toFixed(1)} far=${gradFarAtNearFocus.toFixed(1)}`,
        );
        assert(
          gradFarAtFarFocus > 25 && gradNearAtFarFocus < 16 && gradFarAtFarFocus > gradNearAtFarFocus * 4.0,
          `21a-bokeh-far: expected sharp far card & blurred near card at focus=2000, got near=${gradNearAtFarFocus.toFixed(1)} far=${gradFarAtFarFocus.toFixed(1)}`,
        );

        // Plain `space-3d` without bokeh-blur: both cards sharp, zero depth AOV pass overhead!
        const plain3dBase = createNleProject({ id: "case-21a-plain3d", name: "21a-plain3d", canvas: { width: w21, height: h21 } });
        await writeNle21("timeline-21a-plain3d.svml", {
          ...plain3dBase,
          compositions: [{
            ...plain3dBase.compositions[0],
            picture: { ...plain3dBase.compositions[0].picture, tracks: [make3dSpaceLayer()] },
          }],
        });
        const plain3dRes = await awaitDelivery(await delivery.start({
          document: "timeline-21a-plain3d.svml",
          destination: "exports/21a-plain3d.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "21a-plain3d");
        const plain3dRgb = await decodeFrameRgb24(plain3dRes.resource.address, 0);
        const gradPlainNear = meanHorizGrad21(plain3dRgb, 28, 48, 112, 132);
        const gradPlainFar = meanHorizGrad21(plain3dRgb, 208, 52, 280, 128);
        assert(gradPlainNear > 25 && gradPlainFar > 25,
          `21a-plain3d: expected both cards sharp without bokeh-blur, got near=${gradPlainNear.toFixed(1)} far=${gradPlainFar.toFixed(1)}`);
        assert((plain3dRes.execution.timings?.float16Surfaces ?? 0) === 0,
          `21a-zero-unused-aov: plain space-3d unexpectedly allocated float16 depth surface (${plain3dRes.execution.timings?.float16Surfaces})`);
        assert((bokehNearRes.execution.timings?.float16Surfaces ?? 0) > 0,
          `21a-on-demand-aov: bokeh-blur on space-3d expected float16 depth+output surfaces, got ${bokehNearRes.execution.timings?.float16Surfaces}`);

        // 2D fallback: bokeh-blur on plain 2D card without <space> smoothly applies uniform bokeh
        const bokeh2dBase = createNleProject({ id: "case-21a-bokeh2d", name: "21a-bokeh2d", canvas: { width: w21, height: h21 } });
        await writeNle21("timeline-21a-bokeh2d.svml", {
          ...bokeh2dBase,
          compositions: [{
            ...bokeh2dBase.compositions[0],
            picture: {
              ...bokeh2dBase.compositions[0].picture,
              tracks: [{
                id: "v-21a-2d", kind: "picture", enabled: true,
                items: [{
                  id: "card-2d", kind: "present", source: "component",
                  component: { package: "local/r31c-checker", symbol: "r31c-checker" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                  parameters: { tint: 0 },
                  picture: {
                    frame: { width: w21, height: h21, fit: "fill" },
                    processes: [{
                      id: "p-21a-bokeh2d", enabled: true,
                      operator: { package: "@hypit/motion-fine", symbol: "bokeh-blur" },
                      parameters: { focusDistance: 800, focusRange: 100, maxRadius: 16, highlightBoost: 0, samples: 36 },
                    }],
                  },
                }],
              }],
            },
          }],
        });
        const bokeh2dRes = await awaitDelivery(await delivery.start({
          document: "timeline-21a-bokeh2d.svml",
          destination: "exports/21a-bokeh2d.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [1] } },
        }), "21a-bokeh2d");
        const gradBokeh2d = meanHorizGrad21(await decodeFrameRgb24(bokeh2dRes.resource.address, 0), 40, 30, 280, 150);
        assert(gradBokeh2d < 18,
          `21a-bokeh-2d-fallback: expected uniform bokeh blur when no 3D depth AOV exists, got grad=${gradBokeh2d.toFixed(1)}`);

        // 21b: `@hypit/motion-fine#optical-morph` (`motion-pair` AOV) coherent midpoint warp + hard-cut `u_cut` fallback
        const makeMorphProj = (id, symbol, aParams, bParams, transParams = { easing: "linear" }) => {
          const base = createNleProject({ id, name: id, canvas: { width: w21, height: h21 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: "v-21b", kind: "picture", enabled: true,
                  items: [
                    {
                      id: "clip-a", kind: "present", source: "component",
                      component: { package: "local/r31c-morph-box", symbol: "r31c-morph-box" },
                      start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                      parameters: aParams,
                      picture: { frame: { width: w21, height: h21, fit: "fill" } },
                    },
                    {
                      id: "clip-b", kind: "present", source: "component",
                      component: { package: "local/r31c-morph-box", symbol: "r31c-morph-box" },
                      start: sec(1, 2), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                      parameters: bParams,
                      picture: { frame: { width: w21, height: h21, fit: "fill" } },
                    },
                  ],
                }],
                transitions: [{
                  id: "tr-21b",
                  outgoing: "clip-a",
                  incoming: "clip-b",
                  duration: sec(2, 5),
                  operator: { package: "@hypit/motion-fine", symbol },
                  parameters: transParams,
                }],
              },
            }],
          };
        };

        await writeNle21("timeline-21b-morph.svml", makeMorphProj("case-21b-morph", "optical-morph", { cx: 104, mode: 0 }, { cx: 160, mode: 0 }));
        await writeNle21("timeline-21b-dissolve.svml", makeMorphProj("case-21b-dissolve", "dissolve", { cx: 104, mode: 0 }, { cx: 160, mode: 0 }));
        const morphMidRes = await awaitDelivery(await delivery.start({
          document: "timeline-21b-morph.svml",
          destination: "exports/21b-morph-mid.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [15] } },
        }), "21b-morph-mid");
        const disMidRes = await awaitDelivery(await delivery.start({
          document: "timeline-21b-dissolve.svml",
          destination: "exports/21b-dissolve-mid.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [15] } },
        }), "21b-dissolve-mid");
        const morphMidRgb = await decodeFrameRgb24(morphMidRes.resource.address, 0);
        const disMidRgb = await decodeFrameRgb24(disMidRes.resource.address, 0);
        const morphCenterLuma = lumaAt21(morphMidRgb, 132, 90);
        const disCenterLuma = lumaAt21(disMidRgb, 132, 90);
        const morphLeftOldLuma = lumaAt21(morphMidRgb, 90, 90);
        const morphRightNewLuma = lumaAt21(morphMidRgb, 174, 90);
        assert(
          morphCenterLuma > 180 && disCenterLuma < 45 && morphLeftOldLuma < 55 && morphRightNewLuma < 55,
          `21b-optical-morph: expected coherent midpoint warp at x=132 without double ghost, got morphCenter=${morphCenterLuma.toFixed(0)} disCenter=${disCenterLuma.toFixed(0)} oldLeft=${morphLeftOldLuma.toFixed(0)} newRight=${morphRightNewLuma.toFixed(0)}`,
        );

        // Hard-cut fallback: unrelated red-vertical vs blue-horizontal shots MUST gracefully dissolve via `u_cut`
        await writeNle21("timeline-21b-cut-morph.svml", makeMorphProj("case-21b-cut-morph", "optical-morph", { cx: 104, mode: 1 }, { cx: 160, mode: 2 }));
        await writeNle21("timeline-21b-cut-dissolve.svml", makeMorphProj("case-21b-cut-dissolve", "dissolve", { cx: 104, mode: 1 }, { cx: 160, mode: 2 }));
        const cutMorphRes = await awaitDelivery(await delivery.start({
          document: "timeline-21b-cut-morph.svml",
          destination: "exports/21b-cut-morph.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [15] } },
        }), "21b-cut-morph");
        const cutDisRes = await awaitDelivery(await delivery.start({
          document: "timeline-21b-cut-dissolve.svml",
          destination: "exports/21b-cut-dissolve.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [15] } },
        }), "21b-cut-dissolve");
        const cutFallbackMad = meanAbsRgbDiff(
          await decodeFrameRgb24(cutMorphRes.resource.address, 0),
          await decodeFrameRgb24(cutDisRes.resource.address, 0),
        );
        assert(cutFallbackMad < 2.0,
          `21b-cut-fallback: expected optical-morph on unrelated shots to match dissolve via u_cut (MAD=${cutFallbackMad.toFixed(2)}, expected < 2.0)`);

        // 21c: Single-input `motion` AOV (`centered` + `forward`) on real H.264 video (`assets.r2MovingBox`)
        const motionBase = createNleProject({ id: "case-21c-motion", name: "21c-motion", canvas: { width: w21, height: h21 } });
        await writeNle21("timeline-21c-motion.svml", {
          ...motionBase,
          compositions: [{
            ...motionBase.compositions[0],
            picture: {
              ...motionBase.compositions[0].picture,
              tracks: [{
                id: "v-21c", kind: "picture", enabled: true,
                items: [mediaItem("r31c-vid-motion", assets.r2MovingBox, sec(0), sec(2, 3), {
                  width: w21, height: h21,
                  processes: [{
                    id: "p-21c-motion", enabled: true,
                    operator: { package: "local/r31c-motion-probe", symbol: "r31c-motion-probe" },
                    parameters: {},
                  }],
                })],
              }],
            },
          }],
        });
        const motMp4Res = await awaitDelivery(await delivery.start({
          document: "timeline-21c-motion.svml",
          destination: "exports/21c-motion-seq.mp4",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "21c-motion-seq");
        assert(motMp4Res.execution.capture === "webcodecs" && (motMp4Res.execution.timings?.decoderResets ?? 0) === 0,
          `21c-motion-seq: expected zero-reset WebCodecs sequential decode, got ${JSON.stringify(motMp4Res.execution)}`);
        const motStillRes = await awaitDelivery(await delivery.start({
          document: "timeline-21c-motion.svml",
          destination: "exports/21c-motion-f6.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [6] } },
        }), "21c-motion-f6");
        const sheetSpec21 = { columns: 3, rows: 1, labels: false, cellWidth: w21, cellHeight: h21 };
        const motSheetRes = await awaitDelivery(await delivery.start({
          document: "timeline-21c-motion.svml",
          destination: "exports/21c-motion-sheet.png",
          profile: { picture: { width: w21, height: h21, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [2, 6, 12], sheet: sheetSpec21 } },
        }), "21c-motion-sheet");
        const motSeqF6 = await decodeFrameRgb24(motMp4Res.resource.address, 6);
        const motStillF6 = await decodeFrameRgb24(motStillRes.resource.address, 0);
        const geom21 = computeContactSheetGeometry({ columns: 3, rows: 1, cellWidth: w21, cellHeight: h21, labels: false });
        const motCell1X = geom21.outerPad + 1 * (geom21.tileWidth + geom21.gap) + geom21.border;
        const motCellY = geom21.outerPad + geom21.border;
        const motSheetF6 = await decodeFrameRgb24(motSheetRes.resource.address, 0, `crop=${w21}:${h21}:${motCell1X}:${motCellY}`);
        // At f=6, moving box center is (116, 90) moving +12px/f rightward -> theoretical R/G = 0.5 + (12/320)*8 = 0.80 (~204), B (valid) = 255; far corner (300, 168) near neutral 128
        const motBoxPx = pxAt21(motStillF6, 116, 90);
        const motBgPx = pxAt21(motStillF6, 300, 168);
        assert(
          Math.abs(motBoxPx[0] - 204) <= 14 && Math.abs(motBoxPx[1] - 204) <= 14 && motBoxPx[2] > 235
            && Math.abs(motBgPx[0] - 128) < 20 && Math.abs(motBgPx[1] - 128) < 20 && motBgPx[2] > 235
            && motBoxPx[0] >= motBgPx[0] + 45 && motBoxPx[1] >= motBgPx[1] + 45,
          `21c-motion-aov: expected ground-truth rightward flow (~204) at moving box (116,90) and near-neutral static bg (300,168), got box=${JSON.stringify(motBoxPx)} bg=${JSON.stringify(motBgPx)}`,
        );
        const motSeqVsStillMad = meanAbsRgbDiff(motSeqF6, motStillF6);
        const motStillVsSheetMad = meanAbsRgbDiff(motStillF6, motSheetF6);
        assert(motSeqVsStillMad < 3.5 && motStillVsSheetMad < 0.5,
          `21c-motion-parity: expected seq/still/sheet parity, got seqVsStill=${motSeqVsStillMad.toFixed(2)} stillVsSheet=${motStillVsSheetMad.toFixed(3)}`);

        // 21c-2: 7 negative `assertPictureShaderProgram` validation gates for `aovInputs`
        const expectShaderThrows21 = (prog, inputs, label) => {
          let threw = false;
          try { assertPictureShaderProgram(prog, inputs); } catch { threw = true; }
          assert(threw, `21c-validator: expected rejection for ${label}`);
        };
        const minFrag21 = "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }";
        expectShaderThrows21({ aovInputs: { a: { kind: "albedo", input: "signal" } }, passes: [{ id: "p", fragment: minFrag21, inputs: { u_signal: "signal" } }] }, ["signal"], "unknown AOV kind");
        expectShaderThrows21({ aovInputs: { m: { kind: "motion", input: "missing" } }, passes: [{ id: "p", fragment: minFrag21, inputs: { u_signal: "signal" } }] }, ["signal"], "motion unknown input");
        expectShaderThrows21({ aovInputs: { m: { kind: "motion", input: "signal", direction: "sideways" } }, passes: [{ id: "p", fragment: minFrag21, inputs: { u_signal: "signal" } }] }, ["signal"], "motion invalid direction");
        expectShaderThrows21({ aovInputs: { mp: { kind: "motion-pair", from: "outgoing", to: "missing" } }, passes: [{ id: "p", fragment: minFrag21, inputs: { u_signal: "outgoing" } }] }, ["outgoing", "incoming"], "motion-pair unknown to");
        expectShaderThrows21({ aovInputs: { d: { kind: "depth", input: "missing" } }, passes: [{ id: "p", fragment: minFrag21, inputs: { u_signal: "signal" } }] }, ["signal"], "depth unknown input");
        expectShaderThrows21({ aovInputs: { signal: { kind: "depth", input: "signal" } }, passes: [{ id: "p", fragment: minFrag21, inputs: { u_signal: "signal" } }] }, ["signal"], "AOV key colliding with base input");
        expectShaderThrows21({ aovInputs: { m: { kind: "motion", input: "signal", cut: "signal" } }, passes: [{ id: "p", fragment: minFrag21, inputs: { u_signal: "signal" } }] }, ["signal"], "AOV cut key colliding with base input");

        const c21WallMs = Math.round(performance.now() - c21T0);
        console.log(`  PASS 21-r31c-aov-morph-and-bokeh | bokeh3d(near=${gradNearAtNearFocus.toFixed(0)}/${gradFarAtNearFocus.toFixed(0)}, far=${gradNearAtFarFocus.toFixed(0)}/${gradFarAtFarFocus.toFixed(0)}, 2d=${gradBokeh2d.toFixed(0)}) | morph(mid=${morphCenterLuma.toFixed(0)} vs dis=${disCenterLuma.toFixed(0)}, cutMAD=${cutFallbackMad.toFixed(2)}) | motion(box=${motBoxPx.join("/")}, seqMAD=${motSeqVsStillMad.toFixed(2)}, sheetMAD=${motStillVsSheetMad.toFixed(3)}, rst=0, val=7) | ${(c21WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("21-r31c-aov-morph-and-bokeh", c21WallMs);
      } finally {
        await Promise.all([
          rm(checkerCompDir, { recursive: true, force: true }),
          rm(morphBoxCompDir, { recursive: true, force: true }),
          rm(motionOpDir, { recursive: true, force: true }),
        ]);
        await host.components.refresh();
      }
    }

    // -----------------------------------------------------------------------
    // Case 22: R3.5 — Architecture Closure Regressions (Single-Track IR, Strategy 3A
    //          NF-4 PMB, Global ProgrammeFrame, Echo/Feedback/Temporal-Tap, 3D Depth
    //          Exclusion, Zero-Alpha Linear Add, Smart Render Reinterpret & Multi-stsd)
    // -----------------------------------------------------------------------
    if (shouldRun("22-r35-architecture-closure-regressions")) {
      const c22T0 = performance.now();
      const w22 = 320;
      const h22 = 180;
      const writeNle22 = async (name, proj) => {
        await writeFile(join(projRoot, name), serializeNleProject(proj), "utf8");
      };
      const pxAt22 = (rgb, w, x, y) => {
        const off = (y * w + x) * 3;
        return [rgb[off], rgb[off + 1], rgb[off + 2]];
      };
      const lumaAt22 = (rgb, w, x, y) => {
        const [r, g, b] = pxAt22(rgb, w, x, y);
        return (r + g + b) / 3;
      };
      const meanHorizGrad22 = (rgb, w, x0, y0, x1, y1) => {
        let sum = 0;
        let count = 0;
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x + 1 < x1; x += 1) {
            sum += Math.abs(lumaAt22(rgb, w, x + 1, y) - lumaAt22(rgb, w, x, y));
            count += 1;
          }
        }
        return count > 0 ? sum / count : 0;
      };

      const defaultMotionOpDir = join(projRoot, "components", "r35-default-motion");
      const portraitCrossDir = join(projRoot, "components", "r35-portrait-cross");
      const uTimeGenDir = join(projRoot, "components", "r35-utime-gen");
      const canvasMover22Dir = join(projRoot, "components", "r35-canvas-mover");
      const tapOp22Dir = join(projRoot, "components", "r35-temporal-tap-op");
      const checker22Dir = join(projRoot, "components", "r35-checker");
      const emissive22Dir = join(projRoot, "components", "r35-emissive-zero-alpha");
      const bt601Path = join(mediaDir, "r35-bt601.mp4");
      const stsdAPath = join(mediaDir, "r35-stsd-a.mp4");
      const stsdBPath = join(mediaDir, "r35-stsd-b.mp4");
      const splicedStsdPath = join(mediaDir, "r35-spliced-stsd.mp4");

      await Promise.all([
        mkdir(defaultMotionOpDir, { recursive: true }),
        mkdir(portraitCrossDir, { recursive: true }),
        mkdir(uTimeGenDir, { recursive: true }),
        mkdir(canvasMover22Dir, { recursive: true }),
        mkdir(tapOp22Dir, { recursive: true }),
        mkdir(checker22Dir, { recursive: true }),
        mkdir(emissive22Dir, { recursive: true }),
      ]);

      try {
        // 1. Custom operator omitting `aovInputs.m.direction` (must default to DEFAULT_MOTION_AOV_DIRECTION === "forward")
        assert(DEFAULT_MOTION_AOV_DIRECTION === "forward",
          `22a: expected DEFAULT_MOTION_AOV_DIRECTION === "forward", got ${DEFAULT_MOTION_AOV_DIRECTION}`);
        await writeFile(join(defaultMotionOpDir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r35-default-motion",',
          '  title: "R3.5 Default Direction Motion AOV",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      aovInputs: {",
          '        m: { kind: "motion", input: "signal" },',
          "      },",
          "      passes: [{",
          '        id: "read-m",',
          '        inputs: { u_signal: "signal", u_m: "m" },',
          "        fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let mv = textureSampleLevel(u_m, samp, in.uv, 0.0);",
          "  return vec4<f32>(clamp(0.5 + mv.x * 8.0, 0.0, 1.0), clamp(0.5 + mv.y * 8.0, 0.0, 1.0), 1.0, 1.0);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // 2. Portrait 9:16 (180x320) crossing opposing red (+10px/f) and blue (-10px/f) bars
        await writeFile(join(portraitCrossDir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r35-portrait-cross",',
          '  title: "R3.5 Portrait Crossing Bars",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: () => ({",
          "    region: { x: 0, y: 0, width: 180, height: 320 },",
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        passes: [{",
          '          id: "bars",',
          "          inputs: {},",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let px = in.uv * vec2<f32>(180.0, 320.0);",
          "  let frame = b.u_time * 30.0;",
          "  let rx = 30.0 + frame * 10.0;",
          "  let bx = 150.0 - frame * 10.0;",
          "  let inRed = abs(px.x - rx) <= 10.0 && px.y >= 40.0 && px.y <= 170.0;",
          "  let inBlue = abs(px.x - bx) <= 10.0 && px.y >= 150.0 && px.y <= 280.0;",
          "  if (inRed) { return vec4<f32>(0.96, 0.08, 0.08, 1.0); }",
          "  if (inBlue) { return vec4<f32>(0.08, 0.16, 0.96, 1.0); }",
          "  return vec4<f32>(0.05, 0.07, 0.11, 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // 3. 0-input WGSL generator using only `b.u_time` (must classify as `pure`, never `static`)
        await writeFile(join(uTimeGenDir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r35-utime-gen",',
          '  title: "R3.5 Dynamic u_time Generator",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: () => ({",
          `    region: { x: 0, y: 0, width: ${w22}, height: ${h22} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        passes: [{",
          '          id: "gen",',
          "          inputs: {},",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let v = clamp(b.u_time * 0.8, 0.0, 1.0);",
          "  return vec4<f32>(v, 0.18, 1.0 - v, 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // 4. `canvas-leaf` moving 16x16 white square (+26px/f) for `canvas-leaf x temporalInputs`
        await writeFile(join(canvasMover22Dir, "scene.ts"), [
          "export default function setup(canvas: HTMLCanvasElement) {",
          "  const ctx = canvas.getContext('2d')!;",
          "  return (time: { ticks: string; timeBase: { numerator: number; denominator: number } }) => {",
          "    const secVal = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;",
          "    const f = Math.round(secVal * 30);",
          "    ctx.fillStyle = '#080c12';",
          "    ctx.fillRect(0, 0, canvas.width, canvas.height);",
          "    ctx.fillStyle = '#ffffff';",
          "    ctx.fillRect(10 + f * 26, 82, 16, 16);",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(canvasMover22Dir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r35-canvas-mover",',
          '  title: "R3.5 Canvas Mover",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: ({ clientModule }) => {",
          "    const client = clientModule();",
          "    return {",
          `      region: { x: 0, y: 0, width: ${w22}, height: ${h22} },`,
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "pure" },',
          "        dependencies: [client.dependency],",
          "        data: {},",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");

        // 5. Temporal-tap operator reading `prev` at frame offset -1 and compositing max(curr, prev)
        await writeFile(join(tapOp22Dir, "index.ts"), [
          'import { defineProcess } from "@hypit/sdk";',
          "export default defineProcess({",
          '  id: "r35-temporal-tap-op",',
          '  title: "R3.5 Temporal Tap Max",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {},",
          "  render: () => ({",
          "    shader: {",
          "      temporalInputs: {",
          '        prev: { input: "signal", offset: { kind: "frame", offset: ["-1", "1"] } },',
          "      },",
          "      passes: [{",
          '        id: "tap-max",',
          '        inputs: { u_curr: "signal", u_prev: "prev" },',
          "        fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let c = textureSampleLevel(u_curr, samp, in.uv, 0.0);",
          "  let p = textureSampleLevel(u_prev, samp, in.uv, 0.0);",
          "  return max(c, p);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // 6. Sharp 180x180 checkerboard for translucent 3D depth exclusion test
        await writeFile(join(checker22Dir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r35-checker",',
          '  title: "R3.5 Sharp Checkerboard",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: () => ({",
          "    region: { x: 0, y: 0, width: 180, height: 180 },",
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        passes: [{",
          '          id: "chk",',
          "          inputs: {},",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let cell = vec2<i32>(floor(in.uv * 24.0));",
          "  let odd = ((cell.x + cell.y) & 1) == 1;",
          "  return vec4<f32>(select(vec3<f32>(0.04, 0.06, 0.10), vec3<f32>(0.96, 0.96, 0.96), odd), 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // 7. Zero-alpha emissive shader returning (0.6, 0.3, 0.0, 0.0) for linear additive blend test
        await writeFile(join(emissive22Dir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r35-emissive-zero-alpha",',
          '  title: "R3.5 Zero-Alpha Emissive",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: () => ({",
          `    region: { x: 0, y: 0, width: ${w22}, height: ${h22} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        passes: [{",
          '          id: "emissive",',
          "          inputs: {},",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  return vec4<f32>(0.6, 0.3, 0.0, 0.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `22-r35: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // ---- 22a: Omitted motion AOV direction + Strategy 3A NF-4 PMB + zero-strength skip + portrait 9:16 ----
        const defMotBase = createNleProject({ id: "case-22a-defmot", name: "22a-defmot", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22a-defmot.svml", {
          ...defMotBase,
          compositions: [{
            ...defMotBase.compositions[0],
            picture: {
              ...defMotBase.compositions[0].picture,
              tracks: [{
                id: "v-22a-defmot", kind: "picture", enabled: true,
                items: [mediaItem("r35-defmot-vid", assets.r2MovingBox, sec(0), sec(2, 3), {
                  width: w22, height: h22,
                  processes: [{
                    id: "p-22a-defmot", enabled: true,
                    operator: { package: "local/r35-default-motion", symbol: "r35-default-motion" },
                    parameters: {},
                  }],
                })],
              }],
            },
          }],
        });
        const defMotRes = await awaitDelivery(await delivery.start({
          document: "timeline-22a-defmot.svml",
          destination: "exports/22a-defmot.mp4",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "22a-defmot");
        assert(defMotRes.execution.capture === "webcodecs" && (defMotRes.execution.timings?.decoderResets ?? 0) === 0,
          `22a-defmot: expected zero-reset webcodecs, got ${JSON.stringify(defMotRes.execution)}`);
        const defMotF6 = await decodeFrameRgb24(defMotRes.resource.address, 6);
        const defMotBox = pxAt22(defMotF6, w22, 116, 90);
        const defMotBg = pxAt22(defMotF6, w22, 300, 168);
        assert(defMotBox[0] >= 175 && Math.abs(defMotBg[0] - 128) <= 22 && defMotBox[0] >= defMotBg[0] + 45,
          `22a-defmot: omitted motion AOV direction failed to produce forward rightward flow, got box=${JSON.stringify(defMotBox)} bg=${JSON.stringify(defMotBg)}`);

        // Verify Strategy 3A: `@hypit/motion-fine#pixel-motion-blur` compiles strictly to NF-4 `shader` (zero bespoke node.kind)
        const pmbInspectBase = createNleProject({ id: "case-22a-pmb-dag", name: "22a-pmb-dag", canvas: { width: w22, height: h22 } });
        const makePmbProj22 = (shutterAngle) => ({
          ...pmbInspectBase,
          compositions: [{
            ...pmbInspectBase.compositions[0],
            picture: {
              ...pmbInspectBase.compositions[0].picture,
              tracks: [{
                id: "v-22a-pmb", kind: "picture", enabled: true,
                items: [mediaItem("r35-pmb-vid", assets.r2MovingBox, sec(0), sec(2, 3), {
                  width: w22, height: h22,
                  processes: [{
                    id: "p-22a-pmb", enabled: true,
                    operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
                    parameters: { shutterAngle, sensitivity: 1, maxRadius: 32 },
                  }],
                })],
              }],
            },
          }],
        });
        const pmbActiveProj = makePmbProj22(360);
        const prepPmb22 = await prepareNleCompilation({
          host,
          document: "timeline-22a-pmb-dag.svml",
          snapshot: pmbActiveProj,
          composition: pmbActiveProj.compositions[0].id,
          pictureOnly: true,
        });
        const progPmb22 = prepPmb22.compilePicture({
          canvas: { width: w22, height: h22, background: "#000000", alpha: "opaque" },
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
        });
        const pmbNodes22 = Object.values(progPmb22.document.compositor.nodes);
        assert(!pmbNodes22.some(n => n.kind === "pixel-motion-blur"),
          "22a-strategy3a: compiled DAG still contains obsolete `pixel-motion-blur` node.kind");
        const pmbShaderNode22 = pmbNodes22.find(n =>
          n.kind === "shader"
          && n.aovInputs?.velocity?.kind === "motion"
          && n.aovInputs.velocity.direction === "centered"
          && n.aovInputs.velocity.neighborMax === "neighborMax",
        );
        assert(pmbShaderNode22 !== undefined,
          "22a-strategy3a: compiled pixel-motion-blur missing NF-4 shader with centered motion AOV + neighborMax");

        // Zero-strength PMB skip (`shutterAngle: 0`) must match raw source frame 6
        await writeNle22("timeline-22a-pmb-zero.svml", makePmbProj22(0));
        const pmbZeroRes = await awaitDelivery(await delivery.start({
          document: "timeline-22a-pmb-zero.svml",
          destination: "exports/22a-pmb-zero-f6.png",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [6] } },
        }), "22a-pmb-zero-f6");
        const rawSrcF6 = await decodeFrameRgb24(r2MovingBoxPath, 6);
        const pmbZeroF6 = await decodeFrameRgb24(pmbZeroRes.resource.address, 0);
        const pmbZeroMad = meanAbsRgbDiff(rawSrcF6, pmbZeroF6);
        assert(pmbZeroMad < 2.5,
          `22a-pmb-zero-skip: shutterAngle=0 diverged from source (MAD=${pmbZeroMad.toFixed(2)}, expected < 2.5)`);

        // Portrait 9:16 (180x320) crossing bars under NF-4 PMB
        const pw22 = 180;
        const ph22 = 320;
        const makePortraitProj = (shutterAngle) => {
          const base = createNleProject({ id: `case-22a-port-${shutterAngle}`, name: "22a-port", canvas: { width: pw22, height: ph22 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: "v-22a-port", kind: "picture", enabled: true,
                  items: [{
                    id: "port-bars", kind: "present", source: "component",
                    component: { package: "local/r35-portrait-cross", symbol: "r35-portrait-cross" },
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                    parameters: {},
                    picture: {
                      frame: { width: pw22, height: ph22, fit: "fill" },
                      processes: shutterAngle > 0 ? [{
                        id: "p-22a-port-pmb", enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
                        parameters: { shutterAngle, sensitivity: 1, maxRadius: 32 },
                      }] : [],
                    },
                  }],
                }],
              },
            }],
          };
        };
        await writeNle22("timeline-22a-port-raw.svml", makePortraitProj(0));
        await writeNle22("timeline-22a-port-pmb.svml", makePortraitProj(360));
        const portRawRes = await awaitDelivery(await delivery.start({
          document: "timeline-22a-port-raw.svml",
          destination: "exports/22a-port-raw-f6.png",
          profile: { picture: { width: pw22, height: ph22, frameRate: { numerator: 30, denominator: 1 }, background: "#0d121c", quality: "standard", format: "png", frames: [6] } },
        }), "22a-port-raw-f6");
        const portPmbRes = await awaitDelivery(await delivery.start({
          document: "timeline-22a-port-pmb.svml",
          destination: "exports/22a-port-pmb-f6.png",
          profile: { picture: { width: pw22, height: ph22, frameRate: { numerator: 30, denominator: 1 }, background: "#0d121c", quality: "standard", format: "png", frames: [6] } },
        }), "22a-port-pmb-f6");
        const portRawRgb = await decodeFrameRgb24(portRawRes.resource.address, 0);
        const portPmbRgb = await decodeFrameRgb24(portPmbRes.resource.address, 0);
        const measureColorRow = (rgb, y, ch) => {
          let cols = 0;
          let maxOpp = 0;
          const opp = ch === 0 ? 2 : 0;
          for (let x = 0; x < pw22; x += 1) {
            const px = pxAt22(rgb, pw22, x, y);
            if (px[ch] > 55) cols += 1;
            if (px[opp] > maxOpp) maxOpp = px[opp];
          }
          return { cols, maxOpp };
        };
        const rawRedRow = measureColorRow(portRawRgb, 90, 0);
        const pmbRedRow = measureColorRow(portPmbRgb, 90, 0);
        const rawBlueRow = measureColorRow(portRawRgb, 230, 2);
        const pmbBlueRow = measureColorRow(portPmbRgb, 230, 2);
        assert(
          pmbRedRow.cols >= rawRedRow.cols + 6 && pmbBlueRow.cols >= rawBlueRow.cols + 6
          && pmbRedRow.maxOpp < 45 && pmbBlueRow.maxOpp < 45,
          `22a-portrait-9x16: expected symmetric portrait PMB widening without cross-bleed, got red=${rawRedRow.cols}->${pmbRedRow.cols}(oppB=${pmbRedRow.maxOpp}) blue=${rawBlueRow.cols}->${pmbBlueRow.cols}(oppR=${pmbBlueRow.maxOpp})`,
        );

        // ---- 22b: `range.start > 0` Global `ProgrammeFrame` Parity (Zero `origin` 0-Rebasing) ----
        const rangeBase = createNleProject({ id: "case-22b-range", name: "22b-range", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22b-range.svml", {
          ...rangeBase,
          compositions: [{
            ...rangeBase.compositions[0],
            picture: {
              ...rangeBase.compositions[0].picture,
              tracks: [
                {
                  id: "v-22b-bg", kind: "picture", enabled: true,
                  items: [{
                    id: "bg-utime", kind: "present", source: "component",
                    component: { package: "local/r35-utime-gen", symbol: "r35-utime-gen" },
                    start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                    parameters: {},
                    picture: { frame: fullFrame(w22, h22) },
                  }],
                },
                {
                  id: "v-22b-bar", kind: "picture", enabled: true,
                  items: [{
                    id: "moving-bar", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                    parameters: { kind: "rectangle", fill: { color: "#facc15", opacity: 1 }, stroke: { width: 0 } },
                    picture: {
                      frame: { width: 24, height: 40, fit: "fill" },
                      transform: { x: 20, y: 70 },
                      animations: {
                        x: { keyframes: [{ at: sec(0), value: 20 }, { at: sec(2), value: 260 }] },
                      },
                    },
                  }],
                },
              ],
            },
          }],
        });
        const fullRangeRes = await awaitDelivery(await delivery.start({
          document: "timeline-22b-range.svml",
          destination: "exports/22b-full.mp4",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "22b-full");
        const subRangeRes = await awaitDelivery(await delivery.start({
          document: "timeline-22b-range.svml",
          destination: "exports/22b-subrange.mp4",
          range: { start: sec(1), end: sec(2) },
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "22b-subrange");
        const still36Res = await awaitDelivery(await delivery.start({
          document: "timeline-22b-range.svml",
          destination: "exports/22b-f36.png",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [36] } },
        }), "22b-f36");
        const fullF36 = await decodeFrameRgb24(fullRangeRes.resource.address, 36);
        const subF6 = await decodeFrameRgb24(subRangeRes.resource.address, 6);
        const stillF36 = await decodeFrameRgb24(still36Res.resource.address, 0);
        const subVsFullMad = meanAbsRgbDiff(subF6, fullF36);
        const subVsStillMad = meanAbsRgbDiff(subF6, stillF36);
        // Yellow bar at global frame 36 (t=1.2s) sits at x = 20 + 240*(36/60) = 164..188 (center ~176, y=90)
        const barCenterAt36 = pxAt22(subF6, w22, 176, 90);
        const rebasedPosAt6 = pxAt22(subF6, w22, 56, 90);
        assert(
          subVsFullMad < 2.5 && subVsStillMad < 3.5 && barCenterAt36[0] > 210 && barCenterAt36[1] > 180 && rebasedPosAt6[1] < 90,
          `22b-range-global-frame: range.start=1s local f6 diverged from global f36 (subVsFull=${subVsFullMad.toFixed(2)}, subVsStill=${subVsStillMad.toFixed(2)}, bar176=${JSON.stringify(barCenterAt36)}, pos56=${JSON.stringify(rebasedPosAt6)})`,
        );

        // ---- 22c: `echo` `mode: "max"` Decay + `"frame"` vs `"time"` Parity ----
        const makeEchoMaxProj = (id, echoParams) => {
          const base = createNleProject({ id, name: id, canvas: { width: w22, height: h22 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: "s-22c-echo", kind: "stack", enabled: true, isolate: true,
                  processes: [{
                    id: "p-22c-echo", enabled: true,
                    operator: { package: "@hypit/motion-fine", symbol: "echo" },
                    parameters: echoParams,
                  }],
                  tracks: [{
                    id: "v-22c-bar", kind: "picture", enabled: true,
                    items: [{
                      id: "echo-bar", kind: "present", source: "component",
                      component: { package: "@hypit/picture-elements", symbol: "shape" },
                      start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                      parameters: { kind: "rectangle", fill: { color: "#ffffff", opacity: 1 }, stroke: { width: 0 } },
                      picture: {
                        frame: { width: 16, height: 40, fit: "fill" },
                        transform: { x: 40, y: 70 },
                        animations: {
                          x: { keyframes: [{ at: sec(0), value: 40 }, { at: sec(1, 2), value: 280 }] },
                        },
                      },
                    }],
                  }],
                }],
              },
            }],
          };
        };
        await writeNle22("timeline-22c-echo-frames.svml", makeEchoMaxProj("case-22c-ef", {
          samples: 4, spanUnit: "frames", spanFrames: 6, anchor: "trailing", decay: 0.6, mode: "max",
        }));
        await writeNle22("timeline-22c-echo-secs.svml", makeEchoMaxProj("case-22c-es", {
          samples: 4, spanUnit: "seconds", spanSeconds: 0.2, anchor: "trailing", decay: 0.6, mode: "max",
        }));
        const echoFramesRes = await awaitDelivery(await delivery.start({
          document: "timeline-22c-echo-frames.svml",
          destination: "exports/22c-echo-frames.png",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [10] } },
        }), "22c-echo-frames");
        const echoSecsRes = await awaitDelivery(await delivery.start({
          document: "timeline-22c-echo-secs.svml",
          destination: "exports/22c-echo-secs.png",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [10] } },
        }), "22c-echo-secs");
        const echoFramesRgb = await decodeFrameRgb24(echoFramesRes.resource.address, 0);
        const echoSecsRgb = await decodeFrameRgb24(echoSecsRes.resource.address, 0);
        const echoSpanParityMad = meanAbsRgbDiff(echoFramesRgb, echoSecsRgb);
        // Frame 10 head at x = 40 + 10*16 = 200 (center 208); oldest echo copy (f=4) at x = 40 + 4*16 = 104 (center 112), weight = 0.6^3 = 0.216 (~55)
        const echoHeadLuma = lumaAt22(echoFramesRgb, w22, 208, 90);
        const echoOldestLuma = lumaAt22(echoFramesRgb, w22, 112, 90);
        assert(
          echoSpanParityMad < 0.5 && echoHeadLuma > 220 && echoOldestLuma > 25 && echoOldestLuma < echoHeadLuma * 0.50,
          `22c-echo-max-decay: expected frame/time parity & decayed oldest trail, got parityMAD=${echoSpanParityMad.toFixed(3)} head=${echoHeadLuma.toFixed(1)} oldest=${echoOldestLuma.toFixed(1)}`,
        );

        // ---- 22d: `trail-feedback` `"blend"` on Opaque Video + Tier 0 Live Overrides ----
        const trailBlendBase = createNleProject({ id: "case-22d-blend", name: "22d-blend", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22d-blend.svml", {
          ...trailBlendBase,
          compositions: [{
            ...trailBlendBase.compositions[0],
            picture: {
              ...trailBlendBase.compositions[0].picture,
              tracks: [{
                id: "v-22d-blend", kind: "picture", enabled: true,
                items: [mediaItem("r35-vid-blend", assets.r2MovingBox, sec(0), sec(1, 2), {
                  width: w22, height: h22,
                  processes: [{
                    id: "p-22d-blend", enabled: true,
                    operator: { package: "@hypit/motion-fine", symbol: "trail-feedback" },
                    parameters: { decay: 0.85, mixMode: "blend", prerollSeconds: 1 },
                  }],
                })],
              }],
            },
          }],
        });
        const trailBlendRes = await awaitDelivery(await delivery.start({
          document: "timeline-22d-blend.svml",
          destination: "exports/22d-blend.mp4",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "22d-blend");
        const trailBlendF10 = await decodeFrameRgb24(trailBlendRes.resource.address, 10);
        const rawSrcF10 = await decodeFrameRgb24(r2MovingBoxPath, 10);
        // Box at f10 is centered at x=164 ([144..184]); at x=128 (3 frames behind) raw video is dark background while EMA blend retains bright trail
        const blendTrailLuma = lumaAt22(trailBlendF10, w22, 128, 90);
        const rawBgLuma = lumaAt22(rawSrcF10, w22, 128, 90);
        assert(blendTrailLuma > rawBgLuma + 22,
          `22d-trail-blend-opaque: expected visible EMA blend trail on opaque H.264 video, got trail=${blendTrailLuma.toFixed(1)} rawBg=${rawBgLuma.toFixed(1)}`);

        // Tier 0 live overrides: dragging track2 PMB `maxRadius` returns shader override with live `outset`/`inputMargin` and leaves track1 `trail-feedback` untouched
        const tier0Base = createNleProject({ id: "case-22d-tier0", name: "22d-tier0", canvas: { width: w22, height: h22 } });
        const makeTier0Proj = (pmbRadius) => ({
          ...tier0Base,
          compositions: [{
            ...tier0Base.compositions[0],
            picture: {
              ...tier0Base.compositions[0].picture,
              tracks: [
                {
                  id: "v-22d-t1", kind: "picture", enabled: true,
                  items: [mediaItem("item-trail", assets.r2MovingBox, sec(0), sec(1, 2), {
                    width: w22, height: h22,
                    processes: [{
                      id: "p-t1-trail", enabled: true,
                      operator: { package: "@hypit/motion-fine", symbol: "trail-feedback" },
                      parameters: { decay: 0.8, mixMode: "lighten", prerollSeconds: 1 },
                    }],
                  })],
                },
                {
                  id: "v-22d-t2", kind: "picture", enabled: true,
                  items: [mediaItem("item-pmb", assets.r2MovingBox, sec(0), sec(1, 2), {
                    width: w22, height: h22,
                    processes: [{
                      id: "p-t2-pmb", enabled: true,
                      operator: { package: "@hypit/motion-fine", symbol: "pixel-motion-blur" },
                      parameters: { shutterAngle: 360, sensitivity: 1, maxRadius: pmbRadius },
                    }],
                  })],
                },
              ],
            },
          }],
        });
        const tier0InitialProj = makeTier0Proj(16);
        const tier0UpdatedProj = makeTier0Proj(40);
        await writeNle22("timeline-22d-tier0.svml", tier0InitialProj);
        const session22d = await openNleStudioProductSession({
          project: host,
          document: "timeline-22d-tier0.svml",
          frameExecutor: renderRuntime.video,
          delivery,
        });
        try {
          const obs22d = await session22d.observe({ kind: "preview" });
          const gen22d = obs22d.value.programme?.generation;
          assert(typeof gen22d === "string", "22d-tier0: missing programme generation");
          const st22d = await session22d.programme.state(gen22d, 6);
          session22d.programme.installed(gen22d, st22d.presentation.window);
          const canonicalUpdatedProj = readNleProject(serializeNleProject(tier0UpdatedProj));
          const liveRes = session22d.programme.tryLiveOverrides(
            canonicalUpdatedProj,
            canonicalUpdatedProj.compositions[0].id,
            [{ kind: "inspector.edit", item: "item-pmb", section: "effects", field: "maxRadius", value: 40 }],
          );
          assert(liveRes !== undefined && liveRes.overrides.length === 1,
            `22d-tier0: expected 1 live shader override for PMB drag, got ${JSON.stringify(liveRes)}`);
          const ov = liveRes.overrides[0];
          const trailNodeIds = Object.entries(st22d.state.document.compositor.nodes)
            .filter(([, n]) => n.kind === "shader" && n.feedback !== undefined)
            .map(([id]) => id);
          assert(
            ov.kind === "shader"
            && ov.uniforms?.u_maxRadius === 40
            && (ov.outset?.left ?? 0) >= 40
            && (ov.inputMargin?.left ?? 0) >= 40
            && !trailNodeIds.includes(ov.node),
            `22d-tier0: unexpected live PMB override payload ${JSON.stringify(ov)} (trailNodes=${JSON.stringify(trailNodeIds)})`,
          );
        } finally {
          await session22d.close();
        }

        // ---- 22e: Dynamic `u_time` 0-Input Generator + `canvas-leaf x temporalInputs` ----
        const uTimeBase = createNleProject({ id: "case-22e-utime", name: "22e-utime", canvas: { width: w22, height: h22 } });
        const uTimeProj = {
          ...uTimeBase,
          compositions: [{
            ...uTimeBase.compositions[0],
            picture: {
              ...uTimeBase.compositions[0].picture,
              tracks: [{
                id: "v-22e-utime", kind: "picture", enabled: true,
                items: [{
                  id: "utime-card", kind: "present", source: "component",
                  component: { package: "local/r35-utime-gen", symbol: "r35-utime-gen" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { frame: fullFrame(w22, h22) },
                }],
              }],
            },
          }],
        };
        await writeNle22("timeline-22e-utime.svml", uTimeProj);
        const prepUTime = await prepareNleCompilation({
          host,
          document: "timeline-22e-utime.svml",
          snapshot: uTimeProj,
          composition: uTimeProj.compositions[0].id,
          pictureOnly: true,
        });
        const progUTime = prepUTime.compilePicture({
          canvas: { width: w22, height: h22, background: "#000000", alpha: "opaque" },
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
        });
        const uTimeShaderNode = Object.values(progUTime.document.compositor.nodes).find(n => n.kind === "shader");
        const uTimeSegPlan = prepUTime.planSegments({
          canvas: { width: w22, height: h22, background: "#000000", alpha: "opaque" },
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
        });
        assert(
          uTimeShaderNode?.contract?.temporal === "pure"
          && uTimeSegPlan.segments.every(s => s.kind !== "static"),
          `22e-utime-contract: expected pure/non-static classification for b.u_time 0-input shader, got temporal=${uTimeShaderNode?.contract?.temporal} segs=${JSON.stringify(uTimeSegPlan.segments.map(s => s.kind))}`,
        );
        const uTimeRes = await awaitDelivery(await delivery.start({
          document: "timeline-22e-utime.svml",
          destination: "exports/22e-utime.mp4",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "22e-utime");
        const uTimeF0 = await decodeFrameRgb24(uTimeRes.resource.address, 0);
        const uTimeF15 = await decodeFrameRgb24(uTimeRes.resource.address, 15);
        const uTimeDiff = meanAbsRgbDiff(uTimeF0, uTimeF15);
        assert((uTimeRes.execution.timings?.staticReuseFrames ?? 0) === 0 && uTimeDiff > 50,
          `22e-utime-render: expected dynamic frames across b.u_time, got staticReuse=${uTimeRes.execution.timings?.staticReuseFrames} diff=${uTimeDiff.toFixed(1)}`);

        // `canvas-leaf x temporalInputs`
        const canvasTapBase = createNleProject({ id: "case-22e-ctap", name: "22e-ctap", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22e-ctap.svml", {
          ...canvasTapBase,
          compositions: [{
            ...canvasTapBase.compositions[0],
            picture: {
              ...canvasTapBase.compositions[0].picture,
              tracks: [{
                id: "v-22e-ctap", kind: "picture", enabled: true,
                items: [{
                  id: "ctap-item", kind: "present", source: "component",
                  component: { package: "local/r35-canvas-mover", symbol: "r35-canvas-mover" },
                  start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                  parameters: {},
                  picture: {
                    frame: fullFrame(w22, h22),
                    processes: [{
                      id: "p-22e-ctap", enabled: true,
                      operator: { package: "local/r35-temporal-tap-op", symbol: "r35-temporal-tap-op" },
                      parameters: {},
                    }],
                  },
                }],
              }],
            },
          }],
        });
        const canvasTapRes = await awaitDelivery(await delivery.start({
          document: "timeline-22e-ctap.svml",
          destination: "exports/22e-ctap-f10.png",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [10] } },
        }), "22e-ctap-f10");
        const canvasTapRgb = await decodeFrameRgb24(canvasTapRes.resource.address, 0);
        // f=10 square: x=[270..286] (center 278), f=9 square: x=[244..260] (center 252), gap x=265
        const ctapCurrLuma = lumaAt22(canvasTapRgb, w22, 278, 90);
        const ctapPrevLuma = lumaAt22(canvasTapRgb, w22, 252, 90);
        const ctapGapLuma = lumaAt22(canvasTapRgb, w22, 265, 90);
        assert(ctapCurrLuma > 210 && ctapPrevLuma > 210 && ctapGapLuma < 40,
          `22e-canvas-temporal-tap: expected both f10 & f9 canvas-leaf squares with dark gap, got curr=${ctapCurrLuma.toFixed(0)} prev=${ctapPrevLuma.toFixed(0)} gap=${ctapGapLuma.toFixed(0)}`);

        // ---- 22f: Translucent 3D Card Depth AOV Exclusion + Zero-Alpha Emissive Linear Add ----
        const trans3dBase = createNleProject({ id: "case-22f-trans3d", name: "22f-trans3d", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22f-trans3d.svml", {
          ...trans3dBase,
          compositions: [{
            ...trans3dBase.compositions[0],
            picture: {
              ...trans3dBase.compositions[0].picture,
              tracks: [{
                id: "s-22f-bokeh", kind: "stack", enabled: true, isolate: true,
                processes: [{
                  id: "p-22f-bokeh", enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "bokeh-blur" },
                  parameters: { focusDistance: 1200, focusRange: 100, maxRadius: 16, highlightBoost: 0, samples: 36 },
                }],
                tracks: [{
                  id: "sp-22f", kind: "space", enabled: true,
                  tracks: [
                    {
                      id: "v-22f-far", kind: "picture", enabled: true,
                      items: [{
                        id: "far-chk", kind: "present", source: "component",
                        component: { package: "local/r35-checker", symbol: "r35-checker" },
                        start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                        parameters: {},
                        picture: {
                          frame: { width: 180, height: 180, fit: "fill" },
                          transform: { x: 70, y: 0, z: 0 },
                        },
                      }],
                    },
                    {
                      id: "v-22f-near-trans", kind: "picture", enabled: true,
                      items: [{
                        id: "near-glass", kind: "present", source: "component",
                        component: { package: "@hypit/picture-elements", symbol: "shape" },
                        start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                        parameters: { kind: "rectangle", fill: { color: "#22d3ee", opacity: 1 }, stroke: { width: 0 } },
                        picture: {
                          frame: { width: 140, height: 140, fit: "fill" },
                          transform: { x: 90, y: 20, z: 500 },
                          opacity: 0.25,
                        },
                      }],
                    },
                  ],
                }],
              }],
            },
          }],
        });
        const trans3dRes = await awaitDelivery(await delivery.start({
          document: "timeline-22f-trans3d.svml",
          destination: "exports/22f-trans3d.png",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "22f-trans3d");
        const trans3dRgb = await decodeFrameRgb24(trans3dRes.resource.address, 0);
        const trans3dGrad = meanHorizGrad22(trans3dRgb, w22, 100, 30, 220, 150);
        // Verify translucent cyan card IS composited (mean B > mean R + 12) while background checkerboard stays sharp (grad > 18)
        let sumR22f = 0;
        let sumB22f = 0;
        let cnt22f = 0;
        for (let y = 40; y < 140; y += 2) {
          for (let x = 110; x < 210; x += 2) {
            const p = pxAt22(trans3dRgb, w22, x, y);
            sumR22f += p[0];
            sumB22f += p[2];
            cnt22f += 1;
          }
        }
        const meanR22f = sumR22f / cnt22f;
        const meanB22f = sumB22f / cnt22f;
        assert(trans3dGrad > 18 && meanB22f > meanR22f + 12,
          `22f-translucent-3d-depth: translucent near card polluted depth AOV or failed to blend, got grad=${trans3dGrad.toFixed(1)} meanR=${meanR22f.toFixed(1)} meanB=${meanB22f.toFixed(1)}`);

        // Zero-alpha emissive additive (`blendMode: "add"`) in `linear-srgb`
        const emissiveBase = createNleProject({ id: "case-22f-add", name: "22f-add", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22f-add.svml", {
          ...emissiveBase,
          compositions: [{
            ...emissiveBase.compositions[0],
            picture: {
              ...emissiveBase.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [
                {
                  id: "v-22f-bg", kind: "picture", enabled: true,
                  items: [{
                    id: "bg-dark", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                    parameters: { kind: "rectangle", fill: { color: "#203040", opacity: 1 }, stroke: { width: 0 } },
                    picture: { frame: fullFrame(w22, h22) },
                  }],
                },
                {
                  id: "v-22f-emissive", kind: "picture", enabled: true,
                  items: [{
                    id: "emissive-add", kind: "present", source: "component",
                    component: { package: "local/r35-emissive-zero-alpha", symbol: "r35-emissive-zero-alpha" },
                    start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                    parameters: {},
                    picture: { frame: fullFrame(w22, h22), blendMode: "add" },
                  }],
                },
              ],
            },
          }],
        });
        const emissiveRes = await awaitDelivery(await delivery.start({
          document: "timeline-22f-add.svml",
          destination: "exports/22f-add.png",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "22f-add");
        const emissiveRgb = await decodeFrameRgb24(emissiveRes.resource.address, 0);
        const emissivePx = pxAt22(emissiveRgb, w22, 160, 90);
        assert(emissivePx[0] > 180 && emissivePx[1] > 130 && emissivePx[0] > emissivePx[2] + 100,
          `22f-zero-alpha-linear-add: zero-alpha emissive additive layer was dropped, got px=${JSON.stringify(emissivePx)}`);

        // ---- 22g: Smart Render `asset.reinterpret` Rejection + Multi-`stsd` Spliced MP4 Decode ----
        await ffmpeg([
          "-f", "lavfi", "-i", `color=c=#309050:s=${w22}x${h22}:r=30:d=1`,
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
          "-color_primaries", "smpte170m", "-color_trc", "smpte170m", "-colorspace", "smpte170m", "-color_range", "tv",
          "-movflags", "+faststart", bt601Path,
        ]);
        const bt601Asset = await adopt(bt601Path, "video/mp4");
        const cat22g = await host.assets.observe();
        await host.assets.editAsset({
          kind: "asset.reinterpret",
          asset: { path: bt601Asset },
          expectedGeneration: cat22g.generation,
          patch: { colorPrimaries: "bt709", colorTransfer: "bt709", colorMatrix: "bt709", colorRange: "limited" },
        }, { assertUnused: async () => {} });
        const srBase = createNleProject({ id: "case-22g-sr", name: "22g-sr", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22g-sr.svml", {
          ...srBase,
          compositions: [{
            ...srBase.compositions[0],
            picture: {
              ...srBase.compositions[0].picture,
              tracks: [{
                id: "v-22g-sr", kind: "picture", enabled: true,
                items: [mediaItem("bt601-reinterp", bt601Asset, sec(0), sec(1), { width: w22, height: h22 })],
              }],
            },
          }],
        });
        const srRes = await awaitDelivery(await delivery.start({
          document: "timeline-22g-sr.svml",
          destination: "exports/22g-sr.mp4",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: true } },
        }), "22g-sr");
        assert(srRes.execution.capture !== "stream-copy",
          `22g-smart-render-reinterpret: BT.601 bitstream reinterpreted as BT.709 was wrongly stream-copied! (${JSON.stringify(srRes.execution)})`);

        // Multi-`stsd` spliced MP4 decode (distinct H.264 profiles/SPS: baseline red + high blue)
        await ffmpeg([
          "-f", "lavfi", "-i", `color=c=#e02020:s=${w22}x${h22}:r=30:d=0.5`,
          "-c:v", "libx264", "-profile:v", "baseline", "-level", "3.0", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0",
          "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
          "-movflags", "+faststart", stsdAPath,
        ]);
        await ffmpeg([
          "-f", "lavfi", "-i", `color=c=#2040e0:s=${w22}x${h22}:r=30:d=0.5`,
          "-c:v", "libx264", "-profile:v", "high", "-level", "3.1", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0",
          "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
          "-movflags", "+faststart", stsdBPath,
        ]);
        const stsdMux = new Mp4Muxer({ video: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 } } });
        await stsdMux.spliceMp4VideoTrack(await readFile(stsdAPath));
        await stsdMux.spliceMp4VideoTrack(await readFile(stsdBPath));
        const splicedBytes = await stsdMux.finalize();
        assert(splicedBytes !== undefined, "22g-multi-stsd: Mp4Muxer.finalize returned undefined");
        const splicedTrack = extractMp4H264Track(splicedBytes);
        assert(splicedTrack.avcCList.length === 2,
          `22g-multi-stsd: expected 2 distinct stsd avcC entries, got ${splicedTrack.avcCList.length}`);
        await writeFile(splicedStsdPath, splicedBytes);
        const splicedAsset = await adopt(splicedStsdPath, "video/mp4");
        const stsdBase = createNleProject({ id: "case-22g-stsd", name: "22g-stsd", canvas: { width: w22, height: h22 } });
        await writeNle22("timeline-22g-stsd.svml", {
          ...stsdBase,
          compositions: [{
            ...stsdBase.compositions[0],
            picture: {
              ...stsdBase.compositions[0].picture,
              tracks: [{
                id: "v-22g-stsd", kind: "picture", enabled: true,
                items: [mediaItem("multi-stsd-vid", splicedAsset, sec(0), sec(1), { width: w22, height: h22 })],
              }],
            },
          }],
        });
        const stsdRes = await awaitDelivery(await delivery.start({
          document: "timeline-22g-stsd.svml",
          destination: "exports/22g-stsd.mp4",
          profile: { picture: { width: w22, height: h22, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "22g-stsd");
        assert(stsdRes.execution.capture === "webcodecs",
          `22g-multi-stsd: expected webcodecs decode, got ${JSON.stringify(stsdRes.execution)}`);
        const stsdSegAF5 = await decodeFrameRgb24(stsdRes.resource.address, 5);
        const stsdSegBF22 = await decodeFrameRgb24(stsdRes.resource.address, 22);
        const pxSegA = pxAt22(stsdSegAF5, w22, 160, 90);
        const pxSegB = pxAt22(stsdSegBF22, w22, 160, 90);
        assert(
          pxSegA[0] > 180 && pxSegA[2] < 65 && pxSegB[2] > 180 && pxSegB[0] < 65,
          `22g-multi-stsd: failed clean decode across stsd boundary, got segA(f5)=${JSON.stringify(pxSegA)} segB(f22)=${JSON.stringify(pxSegB)}`,
        );

        const c22WallMs = Math.round(performance.now() - c22T0);
        console.log(`  PASS 22-r35-architecture-closure-regressions | 22a(defFwd=${defMotBox[0]}, pmb3A=shader, zeroMAD=${pmbZeroMad.toFixed(2)}, port9x16=${rawRedRow.cols}->${pmbRedRow.cols}/${rawBlueRow.cols}->${pmbBlueRow.cols}) | 22b(rangeMAD=${subVsFullMad.toFixed(2)}) | 22c(echoMax=${echoHeadLuma.toFixed(0)}->${echoOldestLuma.toFixed(0)}, MAD=${echoSpanParityMad.toFixed(3)}) | 22d(blend=${blendTrailLuma.toFixed(0)}>${rawBgLuma.toFixed(0)}, tier0=ok) | 22e(uTimeDiff=${uTimeDiff.toFixed(0)}, ctap=${ctapCurrLuma.toFixed(0)}/${ctapPrevLuma.toFixed(0)}) | 22f(transGrad=${trans3dGrad.toFixed(1)}, add=${emissivePx.join("/")}) | 22g(sr=${srRes.execution.capture}, stsd2=${pxSegA[0]}/${pxSegB[2]}) | ${(c22WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("22-r35-architecture-closure-regressions", c22WallMs);
      } finally {
        await Promise.all([
          rm(defaultMotionOpDir, { recursive: true, force: true }),
          rm(portraitCrossDir, { recursive: true, force: true }),
          rm(uTimeGenDir, { recursive: true, force: true }),
          rm(canvasMover22Dir, { recursive: true, force: true }),
          rm(tapOp22Dir, { recursive: true, force: true }),
          rm(checker22Dir, { recursive: true, force: true }),
          rm(emissive22Dir, { recursive: true, force: true }),
          rm(bt601Path, { force: true }),
          rm(stsdAPath, { force: true }),
          rm(stsdBPath, { force: true }),
          rm(splicedStsdPath, { force: true }),
        ]);
        await host.components.refresh();
      }
    }

    // -----------------------------------------------------------------------
    // Case 23: R4.0 — Unified OutputFinish (`standard` / `filmic` / `agx`),
    //          Deterministic Spatial TPDF Dither, Nested Linear Single-Apply,
    //          HDR Linear Blend Modes (`screen`), Luminance Grain & Full Grade Animations
    // -----------------------------------------------------------------------
    if (shouldRun("23-r40-display-transform-dither-and-grade-anim")) {
      const c23T0 = performance.now();
      const w23 = 320;
      const h23 = 180;
      const writeNle23 = async (name, proj) => {
        await writeFile(join(projRoot, name), serializeNleProject(proj), "utf8");
      };
      const pxAt23 = (rgb, x, y) => {
        const off = (y * w23 + x) * 3;
        return [rgb[off], rgb[off + 1], rgb[off + 2]];
      };

      const hdrPatchDir = join(projRoot, "components", "r40-hdr-patches");
      const hdrConstDir = join(projRoot, "components", "r40-hdr-const");
      await Promise.all([
        mkdir(hdrPatchDir, { recursive: true }),
        mkdir(hdrConstDir, { recursive: true }),
      ]);
      try {
        // 4-band linear HDR test chart: +3 EV Red, 18% gray, +3 EV White, ultra-dark 0..0.008 linear ramp
        await writeFile(join(hdrPatchDir, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r40-hdr-patches",',
          '  title: "R4.0 HDR Test Patches",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: () => ({",
          `    region: { x: 0, y: 0, width: ${w23}, height: ${h23} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          '        precision: "rgba16f",',
          "        passes: [{",
          '          id: "patches",',
          "          inputs: {},",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  if (in.uv.x < 0.25) { return vec4<f32>(8.0, 0.0, 0.0, 1.0); }",
          "  if (in.uv.x < 0.50) { return vec4<f32>(0.18, 0.18, 0.18, 1.0); }",
          "  if (in.uv.x < 0.75) { return vec4<f32>(8.0, 8.0, 8.0, 1.0); }",
          "  if (in.uv.y < 0.04) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }",
          "  let g = clamp((in.uv.y - 0.04) / 0.96, 0.0, 1.0) * 0.008;",
          "  return vec4<f32>(g, g, g, 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        // Constant linear HDR RGB emitter for blend-mode monotonicity tests
        await writeFile(join(hdrConstDir, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r40-hdr-const",',
          '  title: "R4.0 Linear HDR Constant",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    v: p.number({ label: "Linear Value", default: 1.5, min: 0, max: 16 }),',
          "  },",
          "  render: ({ props }) => ({",
          `    region: { x: 0, y: 0, width: ${w23}, height: ${h23} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          '        precision: "rgba16f",',
          "        uniforms: { u_v: props.v },",
          "        passes: [{",
          '          id: "const",',
          "          inputs: {},",
          "          fragment: `",
          "struct Params { u_v: f32 };",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  return vec4<f32>(u.u_v, u.u_v, u.u_v, 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `23-r40: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // ---- 23a: Display Transform (`standard` / `filmic` / `agx`) + MP4/PNG parity + segment signatures + diagnostics ----
        const makeHdrChartProj = (id, displayTransform, extraProcesses = []) => {
          const base = createNleProject({ id, name: id, canvas: { width: w23, height: h23 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                colorSpace: "linear-srgb",
                ...(displayTransform === "standard" ? {} : { displayTransform }),
                tracks: [{
                  id: "v-23a", kind: "picture", enabled: true,
                  items: [{
                    id: "hdr-chart", kind: "present", source: "component",
                    component: { package: "local/r40-hdr-patches", symbol: "r40-hdr-patches" },
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                    parameters: {},
                    picture: {
                      frame: fullFrame(w23, h23),
                      ...(extraProcesses.length > 0 ? { processes: extraProcesses } : {}),
                    },
                  }],
                }],
              },
            }],
          };
        };

        const projStd = makeHdrChartProj("case-23a-std", "standard");
        const projFilmic = makeHdrChartProj("case-23a-filmic", "filmic");
        const projAgx = makeHdrChartProj("case-23a-agx", "agx");
        await writeNle23("timeline-23a-std.svml", projStd);
        await writeNle23("timeline-23a-filmic.svml", projFilmic);
        await writeNle23("timeline-23a-agx.svml", projAgx);

        // Segment signatures MUST differ across standard / filmic / agx
        const segSigOf = async (doc, snap) => {
          const prep = await prepareNleCompilation({ host, document: doc, snapshot: snap, composition: snap.compositions[0].id, pictureOnly: true });
          const plan = prep.planSegments({
            canvas: { width: w23, height: h23, background: "#000000", alpha: "opaque" },
            frameRate: { numerator: 30, denominator: 1 },
            quality: "standard",
          });
          return plan.segments[0]?.signature;
        };
        const [sigStd, sigFilmic, sigAgx] = await Promise.all([
          segSigOf("timeline-23a-std.svml", projStd),
          segSigOf("timeline-23a-filmic.svml", projFilmic),
          segSigOf("timeline-23a-agx.svml", projAgx),
        ]);
        assert(sigStd !== sigFilmic && sigFilmic !== sigAgx && sigStd !== sigAgx,
          `23a-seg-sigs: displayTransform did not affect segment signature (std=${sigStd}, filmic=${sigFilmic}, agx=${sigAgx})`);

        // Fidelity diagnostics: unprotected +2 EV linear-srgb warns under standard, silent under agx
        const warnExpProc = [{
          id: "p-exp2", enabled: true,
          operator: { package: "@hypit/color-fine", symbol: "grade" },
          parameters: { grade: { exposure: 2 } },
        }];
        await writeNle23("timeline-23a-warn-std.svml", makeHdrChartProj("case-23a-wstd", "standard", warnExpProc));
        await writeNle23("timeline-23a-warn-agx.svml", makeHdrChartProj("case-23a-wagx", "agx", warnExpProc));
        const sessStd = await openNleStudioProductSession({ project: host, document: "timeline-23a-warn-std.svml", frameExecutor: renderRuntime.video, delivery });
        const sessAgx = await openNleStudioProductSession({ project: host, document: "timeline-23a-warn-agx.svml", frameExecutor: renderRuntime.video, delivery });
        try {
          const valStd = await sessStd.validate();
          const valAgx = await sessAgx.validate();
          assert(valStd.warnings.some(w => w.code === "linear-highlight-clipping"),
            `23a-diag-std: expected linear-highlight-clipping under standard, got ${JSON.stringify(valStd.warnings)}`);
          assert(!valAgx.warnings.some(w => w.code === "linear-highlight-clipping"),
            `23a-diag-agx: displayTransform=agx should suppress linear-highlight-clipping, got ${JSON.stringify(valAgx.warnings)}`);
        } finally {
          await sessStd.close();
          await sessAgx.close();
        }

        const stdPngRes = await awaitDelivery(await delivery.start({
          document: "timeline-23a-std.svml",
          destination: "exports/23a-std.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23a-std-png");
        const filmicPngRes = await awaitDelivery(await delivery.start({
          document: "timeline-23a-filmic.svml",
          destination: "exports/23a-filmic.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23a-filmic-png");
        const agxPngRes = await awaitDelivery(await delivery.start({
          document: "timeline-23a-agx.svml",
          destination: "exports/23a-agx.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23a-agx-png");
        const agxPngRes2 = await awaitDelivery(await delivery.start({
          document: "timeline-23a-agx.svml",
          destination: "exports/23a-agx-repeat.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23a-agx-png2");
        const agxMp4Res = await awaitDelivery(await delivery.start({
          document: "timeline-23a-agx.svml",
          destination: "exports/23a-agx.mp4",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
        }), "23a-agx-mp4");

        const stdRgb = await decodeFrameRgb24(stdPngRes.resource.address, 0);
        const filmicRgb = await decodeFrameRgb24(filmicPngRes.resource.address, 0);
        const agxRgb = await decodeFrameRgb24(agxPngRes.resource.address, 0);
        const agxRgb2 = await decodeFrameRgb24(agxPngRes2.resource.address, 0);
        const agxMp4F0 = await decodeFrameRgb24(agxMp4Res.resource.address, 0);

        const stdRed = pxAt23(stdRgb, 40, 90);
        const agxRed = pxAt23(agxRgb, 40, 90);
        const agxMidGray = pxAt23(agxRgb, 120, 90);
        const filmicMidGray = pxAt23(filmicRgb, 120, 90);
        const filmicWhite = pxAt23(filmicRgb, 200, 90);
        const agxWhite = pxAt23(agxRgb, 200, 90);
        const agxMp4VsPngMad = meanAbsRgbDiff(agxMp4F0, agxRgb);
        const agxRepeatMad = meanAbsRgbDiff(agxRgb, agxRgb2);
        assert(
          stdRed[0] >= 250 && stdRed[1] <= 3 && stdRed[2] <= 3
          && agxRed[0] >= 240 && agxRed[1] >= 115 && agxRed[2] >= 115
          && agxMidGray[0] >= 110 && agxMidGray[0] <= 145
          && filmicMidGray[0] >= 105 && filmicMidGray[0] <= 135
          && filmicWhite[0] >= 240 && agxWhite[0] >= 240
          && agxMp4VsPngMad < 3.0 && agxRepeatMad === 0,
          `23a-display-transform: stdRed=${JSON.stringify(stdRed)} agxRed=${JSON.stringify(agxRed)} agxMid=${JSON.stringify(agxMidGray)} filmicMid=${JSON.stringify(filmicMidGray)} mp4MAD=${agxMp4VsPngMad.toFixed(2)} repMAD=${agxRepeatMad}`,
        );

        // ---- 23b: Deterministic Spatial TPDF Dither (anti-banding + exact pure black preservation + static reuse) ----
        const pureBlackPx = pxAt23(stdRgb, 280, 2);
        let ditherDiffPairs = 0;
        for (let y = 24; y < 160; y += 2) {
          for (let x = 250; x < 310; x += 2) {
            const p0 = pxAt23(stdRgb, x, y)[0];
            const p1 = pxAt23(stdRgb, x + 1, y)[0];
            if (p0 !== p1) ditherDiffPairs += 1;
          }
        }
        assert(
          pureBlackPx[0] === 0 && pureBlackPx[1] === 0 && pureBlackPx[2] === 0
          && ditherDiffPairs >= 200
          && (agxMp4Res.execution.timings?.staticReuseFrames ?? 0) >= 10,
          `23b-tpdf-dither: pureBlack=${JSON.stringify(pureBlackPx)} ditherDiffPairs=${ditherDiffPairs} staticReuse=${agxMp4Res.execution.timings?.staticReuseFrames}`,
        );

        // ---- 23c: Nested linear-srgb sub-composition must NOT double-apply displayTransform ----
        const nestedBase = createNleProject({ id: "case-23c-nested", name: "23c-nested", canvas: { width: w23, height: h23 } });
        const rootCompId23 = nestedBase.compositions[0].id;
        await writeNle23("timeline-23c-nested.svml", {
          ...nestedBase,
          compositions: [
            {
              ...nestedBase.compositions[0],
              picture: {
                ...nestedBase.compositions[0].picture,
                colorSpace: "linear-srgb",
                displayTransform: "agx",
                tracks: [{
                  id: "v-23c-root", kind: "picture", enabled: true,
                  items: [{
                    id: "sub-ref", kind: "present", source: "composition", composition: "child-agx",
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                    picture: { frame: fullFrame(w23, h23) },
                  }],
                }],
              },
            },
            {
              id: "child-agx", name: "Child AgX",
              picture: {
                canvas: { width: w23, height: h23 },
                colorSpace: "linear-srgb",
                displayTransform: "agx",
                tracks: [{
                  id: "v-23c-child", kind: "picture", enabled: true,
                  items: [{
                    id: "child-hdr", kind: "present", source: "component",
                    component: { package: "local/r40-hdr-patches", symbol: "r40-hdr-patches" },
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                    parameters: {},
                    picture: { frame: fullFrame(w23, h23) },
                  }],
                }],
                transitions: [],
              },
              audio: { tracks: [], buses: [], crossfades: [] },
              groups: [],
            },
          ],
          rootComposition: rootCompId23,
        });
        const nestedAgxRes = await awaitDelivery(await delivery.start({
          document: "timeline-23c-nested.svml",
          destination: "exports/23c-nested-agx.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23c-nested-agx");
        const nestedAgxRgb = await decodeFrameRgb24(nestedAgxRes.resource.address, 0);
        const nestedAgxMad = meanAbsRgbDiff(agxRgb, nestedAgxRgb);
        assert(nestedAgxMad < 1.0,
          `23c-nested-single-apply: nested linear-srgb sub-comp double-applied displayTransform (MAD=${nestedAgxMad.toFixed(2)}, expected < 1.0)`);

        // ---- 23d: Linear HDR `blendMode: "screen"` monotonicity on `> 1.0` double layers ----
        const makeScreenProj = (id, twoLayers) => {
          const base = createNleProject({ id, name: id, canvas: { width: w23, height: h23 } });
          const tracks = [{
            id: "v-23d-1", kind: "picture", enabled: true,
            items: [{
              id: "hdr-1", kind: "present", source: "component",
              component: { package: "local/r40-hdr-const", symbol: "r40-hdr-const" },
              start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
              parameters: { v: 1.5 },
              picture: { frame: fullFrame(w23, h23) },
            }],
          }];
          if (twoLayers) {
            tracks.push({
              id: "v-23d-2", kind: "picture", enabled: true,
              items: [{
                id: "hdr-2", kind: "present", source: "component",
                component: { package: "local/r40-hdr-const", symbol: "r40-hdr-const" },
                start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                parameters: { v: 1.5 },
                picture: { frame: fullFrame(w23, h23), blendMode: "screen" },
              }],
            });
          }
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                colorSpace: "linear-srgb",
                tracks: [{
                  id: "s-23d", kind: "stack", enabled: true, isolate: true,
                  processes: [{
                    id: "p-23d-exp", enabled: true,
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    parameters: { grade: { exposure: -2 } },
                  }],
                  tracks,
                }],
              },
            }],
          };
        };
        await writeNle23("timeline-23d-one.svml", makeScreenProj("case-23d-one", false));
        await writeNle23("timeline-23d-two.svml", makeScreenProj("case-23d-two", true));
        const scrOneRes = await awaitDelivery(await delivery.start({
          document: "timeline-23d-one.svml",
          destination: "exports/23d-one.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23d-one");
        const scrTwoRes = await awaitDelivery(await delivery.start({
          document: "timeline-23d-two.svml",
          destination: "exports/23d-two.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23d-two");
        const scrOnePx = pxAt23(await decodeFrameRgb24(scrOneRes.resource.address, 0), 160, 90);
        const scrTwoPx = pxAt23(await decodeFrameRgb24(scrTwoRes.resource.address, 0), 160, 90);
        // Single 1.5 * 0.25 = 0.375 -> sRGB ~165; HDR-safe Screen (1.5, 1.5) = 2.0 * 0.25 = 0.50 -> sRGB ~188 (old broken Screen gave ~119!)
        assert(scrTwoPx[0] >= scrOnePx[0] + 15 && scrTwoPx[0] >= 180,
          `23d-hdr-screen: linear HDR screen darkened or clipped (single=${JSON.stringify(scrOnePx)} screen2=${JSON.stringify(scrTwoPx)})`);

        // ---- 23e: `@hypit/color-fine#grade` newly animatable `highlights`/`fade`/`vibrance`/`wheels.global.a` + luminance-responsive grain ----
        const gradeAnimBase = createNleProject({ id: "case-23e-grade", name: "23e-grade", canvas: { width: w23, height: h23 } });
        await writeNle23("timeline-23e-grade.svml", {
          ...gradeAnimBase,
          compositions: [{
            ...gradeAnimBase.compositions[0],
            picture: {
              ...gradeAnimBase.compositions[0].picture,
              tracks: [
                {
                  id: "v-23e-dark", kind: "picture", enabled: true,
                  items: [{
                    id: "card-dark", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                    parameters: { kind: "rectangle", fill: { color: "#000000", opacity: 1 }, stroke: { width: 0 } },
                    picture: {
                      frame: { width: 160, height: h23, fit: "fill" },
                      transform: { x: 0, y: 0 },
                      processes: [{
                        id: "p-23e-fade", enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: { grade: { fade: 0, grain: 0.8 } },
                        animations: {
                          "grade.fade": { keyframes: [{ at: sec(0), value: 0 }, { at: sec(1, 2), value: 0.85 }] },
                        },
                      }],
                    },
                  }],
                },
                {
                  id: "v-23e-mid", kind: "picture", enabled: true,
                  items: [{
                    id: "card-mid", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1, 2), enabled: true, sourceTime: linearMap(1, 2),
                    parameters: { kind: "rectangle", fill: { color: "#688878", opacity: 1 }, stroke: { width: 0 } },
                    picture: {
                      frame: { width: 160, height: h23, fit: "fill" },
                      transform: { x: 160, y: 0 },
                      processes: [{
                        id: "p-23e-wheels", enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: {
                          grade: {
                            highlights: 0,
                            vibrance: 0,
                            grain: 0.8,
                            wheels: { amount: 1, global: { a: -0.08, b: 0, lightness: 0 } },
                          },
                        },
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
            },
          }],
        });
        const gradeF0Res = await awaitDelivery(await delivery.start({
          document: "timeline-23e-grade.svml",
          destination: "exports/23e-f0.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [0] } },
        }), "23e-f0");
        const gradeF14Res = await awaitDelivery(await delivery.start({
          document: "timeline-23e-grade.svml",
          destination: "exports/23e-f14.png",
          profile: { picture: { width: w23, height: h23, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [14] } },
        }), "23e-f14");
        const gF0 = await decodeFrameRgb24(gradeF0Res.resource.address, 0);
        const gF14 = await decodeFrameRgb24(gradeF14Res.resource.address, 0);
        const regionAvg23 = (rgb, x0, x1) => {
          let sr = 0, sg = 0, sb = 0, n = 0;
          for (let y = 40; y < 140; y += 2) {
            for (let x = x0; x < x1; x += 2) {
              const p = pxAt23(rgb, x, y);
              sr += p[0]; sg += p[1]; sb += p[2]; n += 1;
            }
          }
          return [sr / n, sg / n, sb / n];
        };
        const regionSpread23 = (rgb, x0, x1) => {
          let sumDiff = 0, n = 0;
          for (let y = 40; y < 140; y += 2) {
            for (let x = x0; x < x1 - 2; x += 2) {
              sumDiff += Math.abs(pxAt23(rgb, x + 1, y)[0] - pxAt23(rgb, x, y)[0]);
              n += 1;
            }
          }
          return sumDiff / n;
        };
        const darkF0 = regionAvg23(gF0, 20, 140);
        const darkF14 = regionAvg23(gF14, 20, 140);
        const midF0 = regionAvg23(gF0, 180, 300);
        const midF14 = regionAvg23(gF14, 180, 300);
        const darkGrainSpread = regionSpread23(gF0, 20, 140);
        const midGrainSpread = regionSpread23(gF0, 180, 300);
        // At f=0: fade=0 on #000000 -> luminance-responsive grain leaves pure black clean (< 2); at f=14: fade=0.85 lifts OkLab L=0.238 (~27 sRGB)!
        // On midtone card: animated highlights + vibrance + wheels.global.a (-0.08 -> +0.08) shifts R strongly upward (+40) and midtone shows visible grain!
        assert(
          darkF0[0] < 2 && darkGrainSpread < 1 && darkF14[0] > 20
          && midGrainSpread > 2.5
          && midF14[0] > midF0[0] + 40,
          `23e-grade-anim-grain: darkF0=${darkF0[0].toFixed(1)}(spr=${darkGrainSpread.toFixed(2)}) darkF14=${darkF14[0].toFixed(1)} midR=${midF0[0].toFixed(1)}->${midF14[0].toFixed(1)}(spr=${midGrainSpread.toFixed(2)})`,
        );

        const c23WallMs = Math.round(performance.now() - c23T0);
        console.log(`  PASS 23-r40-display-transform-dither-and-grade-anim | agxRed=${agxRed.join("/")} vs std=${stdRed.join("/")} | mp4MAD=${agxMp4VsPngMad.toFixed(2)} nestedMAD=${nestedAgxMad.toFixed(2)} | dither(blk=0, pairs=${ditherDiffPairs}) | hdrScreen(${scrOnePx[0]}->${scrTwoPx[0]}) | gradeAnim(fade=${darkF0[0].toFixed(0)}->${darkF14[0].toFixed(0)}, wheelR=${midF0[0].toFixed(0)}->${midF14[0].toFixed(0)}, grain=${darkGrainSpread.toFixed(1)}/${midGrainSpread.toFixed(1)}) | ${(c23WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("23-r40-display-transform-dither-and-grade-anim", c23WallMs);
      } finally {
        await Promise.all([
          rm(hdrPatchDir, { recursive: true, force: true }),
          rm(hdrConstDir, { recursive: true, force: true }),
        ]);
        await host.components.refresh();
      }
    }

    // -----------------------------------------------------------------------
    // Case 24: R4.1 — Unified Compute `rgba64le` Readback & True 10/12-bit Masters
    //          (ProRes 422 HQ 10-bit, ProRes 4444 12-bit Color+Alpha, HEVC Main10)
    // -----------------------------------------------------------------------
    if (shouldRun("24-r41-true-10bit-readback-and-masters")) {
      const c24T0 = performance.now();
      const w24 = 512;
      const h24 = 64;
      const writeNle24 = async (name, proj) => {
        await writeFile(join(projRoot, name), serializeNleProject(proj), "utf8");
      };
      const decodeFrameRgba64 = async (mediaPath, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", mediaPath,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-vsync", "0", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgba64le", "pipe:1",
        ], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
        return new Uint16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
      };
      const countUnique10BitRow = (rgba16, y, ch, x0 = 16, x1 = w24 - 16) => {
        const vals = new Set();
        let prev = -1;
        let inversions = 0;
        for (let x = x0; x < x1; x += 1) {
          const v10 = rgba16[(y * w24 + x) * 4 + ch] >>> 6;
          vals.add(v10);
          if (prev >= 0 && v10 + 2 < prev) inversions += 1;
          prev = v10;
        }
        return { unique: vals.size, inversions };
      };

      const rampCompDir = join(projRoot, "components", "r41-10bit-ramp");
      await mkdir(rampCompDir, { recursive: true });
      try {
        // Produces exact sRGB ramp [0.125..0.375] (only 64 8-bit codes vs 256 10-bit codes) + alpha ramp [0.25..0.50]
        await writeFile(join(rampCompDir, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r41-10bit-ramp",',
          '  title: "R4.1 True 10-bit Precision Ramp",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    rampAlpha: p.number({ label: "Ramp Alpha", default: 0, min: 0, max: 1 }),',
          "  },",
          "  render: ({ props }) => ({",
          `    region: { x: 0, y: 0, width: ${w24}, height: ${h24} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          '        precision: "rgba16f",',
          "        uniforms: { u_rampAlpha: props.rampAlpha },",
          "        passes: [{",
          '          id: "ramp10",',
          "          inputs: {},",
          "          fragment: `",
          "struct Params { u_rampAlpha: f32 };",
          "fn s2l(c: f32) -> f32 {",
          "  return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);",
          "}",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let srgb = mix(0.125, 0.375, in.uv.x);",
          "  let lin = s2l(srgb);",
          "  let a = select(1.0, mix(0.25, 0.50, in.uv.x), u.u_rampAlpha > 0.5);",
          "  return vec4<f32>(lin * a, lin * a, lin * a, a);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");
        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `24-r41: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        const makeRampProj = (id, rampAlpha) => {
          const base = createNleProject({ id, name: id, canvas: { width: w24, height: h24 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                colorSpace: "linear-srgb",
                tracks: [{
                  id: "v-24", kind: "picture", enabled: true,
                  items: [{
                    id: "ramp-item", kind: "present", source: "component",
                    component: { package: "local/r41-10bit-ramp", symbol: "r41-10bit-ramp" },
                    start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                    parameters: { rampAlpha },
                    picture: { frame: fullFrame(w24, h24) },
                  }],
                }],
              },
            }],
          };
        };
        await writeNle24("timeline-24-opaque.svml", makeRampProj("case-24-opaque", 0));
        await writeNle24("timeline-24-alpha.svml", makeRampProj("case-24-alpha", 1));

        // 24a: ProRes 422 HQ (yuv422p10le) — must strictly exceed 8-bit 64-level ceiling!
        const prores422Res = await awaitDelivery(await delivery.start({
          document: "timeline-24-opaque.svml",
          destination: "exports/24a-prores422hq.mov",
          profile: { picture: { width: w24, height: h24, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "mov-prores422hq" } },
        }), "24a-prores422hq");
        const pr422Probe = await probeMedia(prores422Res.resource.address);
        assert(pr422Probe.video?.pix_fmt === "yuv422p10le" && pr422Probe.video?.color_space === "bt709",
          `24a-prores422hq: expected yuv422p10le bt709, got ${JSON.stringify(pr422Probe.video)}`);
        const pr422U16 = await decodeFrameRgba64(prores422Res.resource.address, 0);
        const pr422Stats = countUnique10BitRow(pr422U16, 32, 0);
        assert(pr422Stats.unique >= 140 && pr422Stats.inversions === 0,
          `24a-prores422hq: expected true >8-bit ramp (>=140 unique 10-bit codes, 8-bit max=64), got ${JSON.stringify(pr422Stats)}`);

        // 24b: ProRes 4444 (straight alpha, 12-bit color + alpha) — both color AND alpha must exceed 8-bit!
        const prores4444Res = await awaitDelivery(await delivery.start({
          document: "timeline-24-alpha.svml",
          destination: "exports/24b-prores4444.mov",
          profile: { picture: { width: w24, height: h24, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", alpha: "straight", quality: "high", format: "mov-prores4444" } },
        }), "24b-prores4444");
        const pr4444Probe = await probeMedia(prores4444Res.resource.address);
        assert(
          (pr4444Probe.video?.pix_fmt === "yuva444p12le" || pr4444Probe.video?.pix_fmt === "yuva444p10le")
          && pr4444Probe.video?.color_space === "bt709",
          `24b-prores4444: expected yuva444p10/12le bt709, got ${JSON.stringify(pr4444Probe.video)}`,
        );
        const pr4444U16 = await decodeFrameRgba64(prores4444Res.resource.address, 0);
        const pr4444Color = countUnique10BitRow(pr4444U16, 32, 0);
        const pr4444Alpha = countUnique10BitRow(pr4444U16, 32, 3);
        assert(pr4444Color.unique >= 140 && pr4444Alpha.unique >= 140 && pr4444Alpha.inversions === 0,
          `24b-prores4444: expected true >8-bit color & alpha (>=140 unique 10-bit codes), got color=${JSON.stringify(pr4444Color)} alpha=${JSON.stringify(pr4444Alpha)}`);

        // 24c: HEVC Main10 (`mp4-hevc`) — true 10-bit Main10 stream strictly exceeding 8-bit 64-level ceiling!
        const hevc10Res = await awaitDelivery(await delivery.start({
          document: "timeline-24-opaque.svml",
          destination: "exports/24c-hevc10.mp4",
          profile: { picture: { width: w24, height: h24, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "mp4-hevc" } },
        }), "24c-hevc10");
        const hevcProbe = await probeMedia(hevc10Res.resource.address);
        assert(
          typeof hevcProbe.video?.pix_fmt === "string" && hevcProbe.video.pix_fmt.includes("10")
          && hevcProbe.video?.color_space === "bt709",
          `24c-hevc10: expected 10-bit HEVC bt709, got ${JSON.stringify(hevcProbe.video)}`,
        );
        const hevcU16 = await decodeFrameRgba64(hevc10Res.resource.address, 0);
        const hevcStats = countUnique10BitRow(hevcU16, 32, 0);
        assert(hevcStats.unique >= 110,
          `24c-hevc10: expected true >8-bit HEVC Main10 ramp (>=110 unique 10-bit codes vs 64 max for 8-bit), got ${JSON.stringify(hevcStats)}`);

        const c24WallMs = Math.round(performance.now() - c24T0);
        console.log(`  PASS 24-r41-true-10bit-readback-and-masters | prores422hq(${pr422Probe.video.pix_fmt}, u10=${pr422Stats.unique}) | prores4444(${pr4444Probe.video.pix_fmt}, c10=${pr4444Color.unique}, a10=${pr4444Alpha.unique}) | hevc10(${hevcProbe.video.pix_fmt}, enc=${hevc10Res.execution.encoder}, u10=${hevcStats.unique}) | ${(c24WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("24-r41-true-10bit-readback-and-masters", c24WallMs);
      } finally {
        await rm(rampCompDir, { recursive: true, force: true });
        await host.components.refresh();
      }
    }

    // -----------------------------------------------------------------------
    // Case 25: R4.2 — Non-Destructive 10-bit / HDR (PQ) / Log (ProRes) & 16-bit PNG Ingest
    // -----------------------------------------------------------------------
    if (shouldRun("25-r42-non-destructive-10bit-hdr-log-ingest")) {
      const c25T0 = performance.now();
      const w25 = 320;
      const h25 = 128;
      const tmp25 = join(workDir, "r42-ingest");
      await mkdir(tmp25, { recursive: true });
      const writeNle25 = async (name, proj) => {
        await writeFile(join(projRoot, name), serializeNleProject(proj), "utf8");
      };
      const avgBoxRgb25 = (rgb, w, x0, x1, y0, y1) => {
        let r = 0, g = 0, b = 0, n = 0;
        for (let y = y0; y < y1; y += 2) {
          for (let x = x0; x < x1; x += 2) {
            const o = (y * w + x) * 3;
            r += rgb[o]; g += rgb[o + 1]; b += rgb[o + 2];
            n += 1;
          }
        }
        return [r / n, g / n, b / n];
      };
      const decodeFrameRgba64_25 = async (mediaPath, frameIndex) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", mediaPath,
          "-vf", `select=eq(n\\,${frameIndex})`,
          "-vsync", "0", "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgba64le", "pipe:1",
        ], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
        return new Uint16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
      };

      // 25a: Synthesize 10-bit HEVC Main10 PQ HDR (`smpte2084`, `bt2020`, `bt2020nc`) with two super-white bands:
      //      Left Y=740 (~1350 nit, linear ~6.65) vs Right Y=830 (~3200 nit, linear ~15.8) — both strictly > SDR 1.0!
      const pqHevcPath = join(tmp25, "pq-hevc10.mp4");
      await ffmpeg([
        "-f", "lavfi", "-i", `color=c=white:s=${w25}x${h25}:r=24:d=0.5`,
        "-vf", `format=yuv420p10le,geq=lum='if(lt(X,${w25 / 2}),740,830)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv`,
        "-c:v", "libx265", "-profile:v", "main10", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1",
        "-g", "12", "-bf", "0", "-crf", "6",
        "-x265-params", "log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited",
        "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-color_range", "tv",
        "-movflags", "+faststart", pqHevcPath,
      ]);
      const pqHevcAsset = await adopt(pqHevcPath, "video/mp4");

      // 25b: Synthesize native 10-bit VP9 Profile 2 PQ HDR (direct zero-transcode Tier A MP4!)
      const pqVp9Path = join(tmp25, "pq-vp9-10.mp4");
      await ffmpeg([
        "-f", "lavfi", "-i", `color=c=white:s=${w25}x${h25}:r=24:d=0.5`,
        "-vf", `format=yuv420p10le,geq=lum='if(lt(X,${w25 / 2}),740,830)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv`,
        "-c:v", "libvpx-vp9", "-profile:v", "2", "-pix_fmt", "yuv420p10le",
        "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1", "-lag-in-frames", "0", "-auto-alt-ref", "0",
        "-crf", "6", "-b:v", "0", "-g", "12",
        "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-color_range", "tv",
        "-movflags", "+faststart", pqVp9Path,
      ]);
      const pqVp9Asset = await adopt(pqVp9Path, "video/mp4");

      // 25c: Synthesize 10-bit ProRes 422 HQ (`yuv422p10le`) carrying Apple Log code values:
      //      Left Y=660 (code 0.680 -> linear ~0.89) vs Right Y=820 (code 0.863 -> linear ~3.92, +2 EV super-white!)
      const proresLogPath = join(tmp25, "prores-applelog.mov");
      await ffmpeg([
        "-f", "lavfi", "-i", `color=c=white:s=${w25}x${h25}:r=24:d=0.5`,
        "-vf", `format=yuv422p10le,geq=lum='if(lt(X,${w25 / 2}),660,820)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=bt709:colorspace=bt709:range=tv`,
        "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-vendor", "apl0",
        "-colorspace", "bt709", "-color_primaries", "bt2020", "-color_trc", "bt709", "-color_range", "tv",
        proresLogPath,
      ]);
      const proresLogAsset = await adopt(proresLogPath, "video/quicktime");
      const cat25c = await host.assets.observe();
      await host.assets.editAsset({
        kind: "asset.reinterpret",
        asset: { path: proresLogAsset },
        expectedGeneration: cat25c.generation,
        patch: { colorPrimaries: "bt2020", colorTransfer: "apple-log", colorMatrix: "bt709", colorRange: "limited" },
      }, { assertUnused: async () => {} });

      // 25d: Synthesize true 16-bit RGB PNG (`rgb48be`) subtle ramp [0.125..0.375] (only 64 8-bit steps!)
      const w25Img = 512;
      const h25Img = 64;
      const png16Path = join(tmp25, "ramp16.png");
      await ffmpeg([
        "-f", "lavfi", "-i", `color=c=black:s=${w25Img}x${h25Img}:d=0.04:r=25`,
        "-vf", `format=rgb48le,geq=r='8192+floor((X/${w25Img - 1})*16384)':g='8192+floor((X/${w25Img - 1})*16384)':b='8192+floor((X/${w25Img - 1})*16384)',format=rgb48be`,
        "-frames:v", "1", png16Path,
      ]);
      const png16Asset = await adopt(png16Path, "image/png");

      const makeExposurePullProj = (id, assetRef, exposureEv, displayTransform = "standard") => {
        const base = createNleProject({ id, name: id, canvas: { width: w25, height: h25 } });
        const item = mediaItem(`${id}-clip`, assetRef, sec(0), sec(1, 2), { width: w25, height: h25 });
        return {
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              colorSpace: "linear-srgb",
              displayTransform,
              tracks: [{
                id: `v-${id}`, kind: "picture", enabled: true,
                items: [{
                  ...item,
                  ...(exposureEv === 0 ? {} : {
                    picture: {
                      ...item.picture,
                      processes: [{
                        id: `${id}-grade`,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        enabled: true,
                        parameters: { grade: { exposure: exposureEv } },
                      }],
                    },
                  }),
                }],
              }],
            },
          }],
        };
      };

      await writeNle25("timeline-25a-pq-hevc.svml", makeExposurePullProj("case-25a-pq-hevc", pqHevcAsset, -4));
      await writeNle25("timeline-25a-pq-agx.svml", makeExposurePullProj("case-25a-pq-agx", pqHevcAsset, 0, "agx"));
      await writeNle25("timeline-25b-pq-vp9.svml", makeExposurePullProj("case-25b-pq-vp9", pqVp9Asset, -4));
      await writeNle25("timeline-25c-prores-log.svml", makeExposurePullProj("case-25c-prores-log", proresLogAsset, -2));

      const png16Base = createNleProject({ id: "case-25d-png16", name: "25d-png16", canvas: { width: w25Img, height: h25Img } });
      await writeNle25("timeline-25d-png16.svml", {
        ...png16Base,
        compositions: [{
          ...png16Base.compositions[0],
          picture: {
            ...png16Base.compositions[0].picture,
            colorSpace: "linear-srgb",
            tracks: [{
              id: "v-25d", kind: "picture", enabled: true,
              items: [mediaItem("png16-item", png16Asset, sec(0), sec(1, 10), { width: w25Img, height: h25Img })],
            }],
          },
        }],
      });

      const [res25a, res25aAgx, res25b, res25c, res25d] = await Promise.all([
        awaitDelivery(await delivery.start({
          document: "timeline-25a-pq-hevc.svml",
          destination: "exports/25a-pq-hevc.mp4",
          profile: { picture: { width: w25, height: h25, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high" } },
        }), "25a-pq-hevc"),
        awaitDelivery(await delivery.start({
          document: "timeline-25a-pq-agx.svml",
          destination: "exports/25a-pq-agx.png",
          profile: { picture: { width: w25, height: h25, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
        }), "25a-pq-agx"),
        awaitDelivery(await delivery.start({
          document: "timeline-25b-pq-vp9.svml",
          destination: "exports/25b-pq-vp9.mp4",
          profile: { picture: { width: w25, height: h25, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high" } },
        }), "25b-pq-vp9"),
        awaitDelivery(await delivery.start({
          document: "timeline-25c-prores-log.svml",
          destination: "exports/25c-prores-log.mp4",
          profile: { picture: { width: w25, height: h25, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high" } },
        }), "25c-prores-log"),
        awaitDelivery(await delivery.start({
          document: "timeline-25d-png16.svml",
          destination: "exports/25d-png16-prores.mov",
          profile: { picture: { width: w25Img, height: h25Img, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "mov-prores422hq" } },
        }), "25d-png16-prores"),
      ]);

      // Verify 25a (10-bit HEVC PQ pulled down -4 EV: left ~173 vs right ~253, delta > 55!)
      assert(res25a.execution.capture === "webcodecs" && res25a.execution.timings.decoderResets === 0,
        `25a-pq-hevc: expected webcodecs resets=0, got ${JSON.stringify(res25a.execution)}`);
      const rgb25a = await decodeFrameRgb24(res25a.resource.address, 2);
      const l25a = avgBoxRgb25(rgb25a, w25, 20, 140, 20, 108);
      const r25a = avgBoxRgb25(rgb25a, w25, 180, 300, 20, 108);
      assert(l25a[0] > 140 && l25a[0] < 205 && r25a[0] > 225 && (r25a[0] - l25a[0]) > 55,
        `25a-pq-hevc: super-white PQ highlight contrast was crushed! left=${l25a[0].toFixed(1)} right=${r25a[0].toFixed(1)}`);

      // Verify 25a-agx (un-attenuated PQ + AgX smoothly separates 1350 nit vs 3200 nit without hard clipping both to 255!)
      const rgb25aAgx = await decodeFrameRgb24(res25aAgx.resource.address, 0);
      const l25aAgx = avgBoxRgb25(rgb25aAgx, w25, 20, 140, 20, 108);
      const r25aAgx = avgBoxRgb25(rgb25aAgx, w25, 180, 300, 20, 108);
      assert(l25aAgx[0] > 200 && r25aAgx[0] > l25aAgx[0] + 6,
        `25a-pq-agx: expected AgX smooth rolloff separating 1350 vs 3200 nit, got left=${l25aAgx[0].toFixed(1)} right=${r25aAgx[0].toFixed(1)}`);

      // Verify 25b (direct zero-transcode 10-bit VP9 PQ pulled down -4 EV: matches 25a!)
      assert(res25b.execution.capture === "webcodecs" && res25b.execution.timings.decoderResets === 0,
        `25b-pq-vp9: expected webcodecs resets=0, got ${JSON.stringify(res25b.execution)}`);
      const rgb25b = await decodeFrameRgb24(res25b.resource.address, 2);
      const l25b = avgBoxRgb25(rgb25b, w25, 20, 140, 20, 108);
      const r25b = avgBoxRgb25(rgb25b, w25, 180, 300, 20, 108);
      assert(l25b[0] > 140 && l25b[0] < 205 && r25b[0] > 225 && (r25b[0] - l25b[0]) > 55,
        `25b-pq-vp9: direct 10-bit VP9 PQ highlight contrast failed! left=${l25b[0].toFixed(1)} right=${r25b[0].toFixed(1)}`);

      // Verify 25c (10-bit ProRes 422 HQ Apple Log pulled down -2 EV: left ~129 vs right ~252, delta > 85!)
      assert(res25c.execution.capture === "webcodecs" && res25c.execution.timings.decoderResets === 0,
        `25c-prores-log: expected webcodecs resets=0, got ${JSON.stringify(res25c.execution)}`);
      const rgb25c = await decodeFrameRgb24(res25c.resource.address, 2);
      const l25c = avgBoxRgb25(rgb25c, w25, 20, 140, 20, 108);
      const r25c = avgBoxRgb25(rgb25c, w25, 180, 300, 20, 108);
      assert(l25c[0] > 105 && l25c[0] < 160 && r25c[0] > 225 && (r25c[0] - l25c[0]) > 85,
        `25c-prores-log: 10-bit ProRes Apple Log highlight recovery failed! left=${l25c[0].toFixed(1)} right=${r25c[0].toFixed(1)}`);

      // Verify 25d (16-bit PNG -> rgba16float -> Compute rgba64le -> ProRes 422 HQ 10-bit strictly exceeds 8-bit 64-level ceiling!)
      const u16_25d = await decodeFrameRgba64_25(res25d.resource.address, 0);
      const vals25d = new Set();
      for (let x = 16; x < w25Img - 16; x += 1) {
        vals25d.add(u16_25d[(32 * w25Img + x) * 4] >>> 6);
      }
      assert(vals25d.size >= 135,
        `25d-png16: 16-bit PNG ramp was truncated to 8-bit! unique10=${vals25d.size} (8-bit max=64)`);

      const c25WallMs = Math.round(performance.now() - c25T0);
      console.log(`  PASS 25-r42-non-destructive-10bit-hdr-log-ingest | pqHevc(${l25a[0].toFixed(0)}/${r25a[0].toFixed(0)}, agx=${l25aAgx[0].toFixed(0)}/${r25aAgx[0].toFixed(0)}) | pqVp9(${l25b[0].toFixed(0)}/${r25b[0].toFixed(0)}) | proresLog(${l25c[0].toFixed(0)}/${r25c[0].toFixed(0)}) | png16(u10=${vals25d.size}) | ${(c25WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("25-r42-non-destructive-10bit-hdr-log-ingest", c25WallMs);
    }

    // -----------------------------------------------------------------------
    // Case 26: R4.3 — NF-4 Linear Physical Optics (Bloom, Halation, Linear Spectral Dispersion & Tier 0 Override)
    // -----------------------------------------------------------------------
    if (shouldRun("26-r43-linear-bloom-halation-dispersion")) {
      const c26T0 = performance.now();
      const w26 = 320;
      const h26 = 180;
      const writeNle26 = async (name, proj) => {
        await writeFile(join(projRoot, name), serializeNleProject(proj), "utf8");
      };
      const pxAt26 = (rgb, x, y) => {
        const o = (y * w26 + x) * 3;
        return [rgb[o], rgb[o + 1], rgb[o + 2]];
      };
      const mad26 = (a, b) => {
        let sum = 0;
        for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
        return sum / a.length;
      };

      const hdrOpticsDir = join(projRoot, "components", "r43-hdr-source");
      await mkdir(hdrOpticsDir, { recursive: true });
      try {
        // Configurable linear-srgb HDR emitter:
        // mode=0: 80x80 card with a bright +3 EV (8.0 linear) pinpoint near its right edge (testing outset spill!)
        // mode=1: 60x60 card filled with sub-threshold 0.3 linear gray (must produce ZERO bloom spill!)
        // mode=2: full-frame vertical +2 EV (4.0 linear) white bar in center + flat 0.4 gray strip on right (testing chromatic dispersion!)
        await writeFile(join(hdrOpticsDir, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r43-hdr-source",',
          '  title: "R4.3 Linear HDR Optics Source",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {",
          '    mode: p.number({ label: "Mode", default: 0, min: 0, max: 2 }),',
          "  },",
          "  render: ({ props }) => ({",
          `    region: props.mode > 1.5 ? { x: 0, y: 0, width: ${w26}, height: ${h26} } : (props.mode > 0.5 ? { x: 0, y: 0, width: 60, height: 60 } : { x: 0, y: 0, width: 80, height: 80 }),`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          '        precision: "rgba16f",',
          "        uniforms: { u_mode: props.mode },",
          "        passes: [{",
          '          id: "emit",',
          "          inputs: {},",
          "          fragment: `",
          "struct Params { u_mode: f32 };",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  if (u.u_mode > 1.5) {",
          "    let px = in.uv * b.u_region.zw;",
          "    if (px.x >= 154.0 && px.x <= 166.0) { return vec4<f32>(4.0, 4.0, 4.0, 1.0); }",
          "    if (px.x >= 240.0) { return vec4<f32>(0.4, 0.4, 0.4, 1.0); }",
          "    return vec4<f32>(0.0, 0.0, 0.0, 1.0);",
          "  }",
          "  if (u.u_mode > 0.5) {",
          "    return vec4<f32>(0.3, 0.3, 0.3, 1.0);",
          "  }",
          "  let px = in.uv * b.u_region.zw;",
          "  // Bright +3 EV (8.0 linear) 16x16 pinpoint near the right edge of the 80x80 card (x in [58..74], y in [32..48])",
          "  if (px.x >= 58.0 && px.x <= 74.0 && px.y >= 32.0 && px.y <= 48.0) {",
          "    return vec4<f32>(8.0, 8.0, 8.0, 1.0);",
          "  }",
          "  return vec4<f32>(0.0, 0.0, 0.0, 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
        ].join("\n"), "utf8");
        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `26-r43: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // 26a: Linear Bloom on a non-fullscreen +3 EV emitter card at (120, 50, 80x80)
        //      + separate sub-threshold 0.3 control card at (20, 60, 60x60)
        const makeBloomProj = (id, intensity, radius) => {
          const base = createNleProject({ id, name: id, canvas: { width: w26, height: h26 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                colorSpace: "linear-srgb",
                displayTransform: "agx",
                tracks: [
                  {
                    id: "v-26a-sub", kind: "picture", enabled: true,
                    items: [{
                      id: "sub-card", kind: "present", source: "component",
                      component: { package: "local/r43-hdr-source", symbol: "r43-hdr-source" },
                      start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5),
                      parameters: { mode: 1 },
                      picture: {
                        frame: { width: 60, height: 60, fit: "fill" },
                        transform: { x: 20, y: 60 },
                        processes: [{
                          id: "p-bloom-sub", enabled: true,
                          operator: { package: "@hypit/color-fine", symbol: "bloom" },
                          parameters: { intensity, threshold: 1.0, knee: 0.2, radius, tint: "#ffffff" },
                        }],
                      },
                    }],
                  },
                  {
                    id: "v-26a-hdr", kind: "picture", enabled: true,
                    items: [{
                      id: "hdr-card", kind: "present", source: "component",
                      component: { package: "local/r43-hdr-source", symbol: "r43-hdr-source" },
                      start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5),
                      parameters: { mode: 0 },
                      picture: {
                        frame: { width: 80, height: 80, fit: "fill" },
                        transform: { x: 120, y: 50 },
                        processes: [{
                          id: "p-bloom-hdr", enabled: true,
                          operator: { package: "@hypit/color-fine", symbol: "bloom" },
                          parameters: { intensity, threshold: 1.0, knee: 0.2, radius, tint: "#ffffff" },
                        }],
                      },
                    }],
                  },
                ],
              },
            }],
          };
        };

        const bloomInitialProj = makeBloomProj("case-26a-bloom", 1.8, 48);
        const bloomUpdatedProj = makeBloomProj("case-26a-bloom", 0.3, 20);
        await writeNle26("timeline-26a-bloom.svml", bloomInitialProj);

        // 26b: Physical Film Halation on the same non-fullscreen +3 EV emitter card at (120, 50, 80x80)
        const halBase = createNleProject({ id: "case-26b-halation", name: "26b-halation", canvas: { width: w26, height: h26 } });
        await writeNle26("timeline-26b-halation.svml", {
          ...halBase,
          compositions: [{
            ...halBase.compositions[0],
            picture: {
              ...halBase.compositions[0].picture,
              colorSpace: "linear-srgb",
              displayTransform: "agx",
              tracks: [{
                id: "v-26b-hal", kind: "picture", enabled: true,
                items: [{
                  id: "hdr-hal-card", kind: "present", source: "component",
                  component: { package: "local/r43-hdr-source", symbol: "r43-hdr-source" },
                  start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5),
                  parameters: { mode: 0 },
                  picture: {
                    frame: { width: 80, height: 80, fit: "fill" },
                    transform: { x: 120, y: 50 },
                    processes: [{
                      id: "p-hal-hdr", enabled: true,
                      operator: { package: "@hypit/color-fine", symbol: "halation" },
                      parameters: { intensity: 1.8, threshold: 1.0, radius: 40, redShift: 0.85 },
                    }],
                  },
                }],
              }],
            },
          }],
        });

        // 26c: Upgraded in-place linear spectral prism dispersion (`@hypit/motion-fine#chromatic`)
        const dispBase = createNleProject({ id: "case-26c-dispersion", name: "26c-dispersion", canvas: { width: w26, height: h26 } });
        await writeNle26("timeline-26c-dispersion.svml", {
          ...dispBase,
          compositions: [{
            ...dispBase.compositions[0],
            picture: {
              ...dispBase.compositions[0].picture,
              colorSpace: "linear-srgb",
              displayTransform: "standard",
              tracks: [{
                id: "v-26c-disp", kind: "picture", enabled: true,
                items: [{
                  id: "disp-card", kind: "present", source: "component",
                  component: { package: "local/r43-hdr-source", symbol: "r43-hdr-source" },
                  start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5),
                  parameters: { mode: 2 },
                  picture: {
                    frame: fullFrame(w26, h26),
                    processes: [{
                      id: "p-disp", enabled: true,
                      operator: { package: "@hypit/motion-fine", symbol: "chromatic" },
                      parameters: { offset: 16, angle: 0, intensity: 100 },
                    }],
                  },
                }],
              }],
            },
          }],
        });

        const [bloomPngRes, bloomMp4Res, halPngRes, dispPngRes] = await Promise.all([
          awaitDelivery(await delivery.start({
            document: "timeline-26a-bloom.svml",
            destination: "exports/26a-bloom.png",
            profile: { picture: { width: w26, height: h26, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "26a-bloom-png"),
          awaitDelivery(await delivery.start({
            document: "timeline-26a-bloom.svml",
            destination: "exports/26a-bloom.mp4",
            profile: { picture: { width: w26, height: h26, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" } },
          }), "26a-bloom-mp4"),
          awaitDelivery(await delivery.start({
            document: "timeline-26b-halation.svml",
            destination: "exports/26b-halation.png",
            profile: { picture: { width: w26, height: h26, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "26b-halation-png"),
          awaitDelivery(await delivery.start({
            document: "timeline-26c-dispersion.svml",
            destination: "exports/26c-dispersion.png",
            profile: { picture: { width: w26, height: h26, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "26c-dispersion-png"),
        ]);

        // Verify 26a: Bloom spills smoothly 25px outside the 80x80 card (x=225, card ends at x=200),
        // while sub-threshold 0.3 card (x=[20..80]) has ZERO bleed at x=12! And PNG vs MP4 parity holds!
        const [bloomPngRgb, bloomMp4Rgb] = await Promise.all([
          decodeFrameRgb24(bloomPngRes.resource.address, 0),
          decodeFrameRgb24(bloomMp4Res.resource.address, 0),
        ]);
        const bloomOutsetNear = pxAt26(bloomPngRgb, 215, 90);
        const bloomOutsetFar = pxAt26(bloomPngRgb, 235, 90);
        const subCardOutside = pxAt26(bloomPngRgb, 12, 90);
        const bloomMp4Mad = mad26(bloomPngRgb, bloomMp4Rgb);
        assert(
          bloomOutsetNear[0] > 45 && bloomOutsetFar[0] > 12 && bloomOutsetNear[0] > bloomOutsetFar[0]
          && subCardOutside[0] === 0 && subCardOutside[1] === 0 && subCardOutside[2] === 0
          && bloomMp4Mad < 2.0,
          `26a-bloom: outsetNear=${JSON.stringify(bloomOutsetNear)} outsetFar=${JSON.stringify(bloomOutsetFar)} subOut=${JSON.stringify(subCardOutside)} mp4MAD=${bloomMp4Mad.toFixed(2)}`,
        );

        // Verify 26b: Halation produces strong crimson red-dominant scatter outside the item's right edge (x=216, y=90)
        const halRgb = await decodeFrameRgb24(halPngRes.resource.address, 0);
        const halSpill = pxAt26(halRgb, 216, 90);
        assert(
          halSpill[0] > 55 && halSpill[0] > halSpill[2] + 45 && halSpill[0] > halSpill[1] + 25,
          `26b-halation: expected crimson red-dominant outset scatter (R>55, R>B+45, R>G+25), got ${JSON.stringify(halSpill)}`,
        );

        // Verify 26c: Linear chromatic spectral dispersion creates red left fringe (x=148), blue right fringe (x=172),
        // and keeps flat uniform 0.4 gray strip (x=280) 100% color-neutral!
        const dispRgb = await decodeFrameRgb24(dispPngRes.resource.address, 0);
        const dispLeft = pxAt26(dispRgb, 148, 90);
        const dispRight = pxAt26(dispRgb, 172, 90);
        const dispNeutral = pxAt26(dispRgb, 280, 90);
        assert(
          dispLeft[0] > dispLeft[2] + 45
          && dispRight[2] > dispRight[0] + 45
          && Math.abs(dispNeutral[0] - dispNeutral[1]) <= 2 && Math.abs(dispNeutral[1] - dispNeutral[2]) <= 2,
          `26c-dispersion: left=${JSON.stringify(dispLeft)} right=${JSON.stringify(dispRight)} neutral=${JSON.stringify(dispNeutral)}`,
        );

        // Verify 26d: Tier 0 live uniform + outset override for `@hypit/color-fine#bloom`
        const session26d = await openNleStudioProductSession({
          project: host,
          document: "timeline-26a-bloom.svml",
          frameExecutor: renderRuntime.video,
          delivery,
        });
        try {
          const obs26d = await session26d.observe({ kind: "preview" });
          const gen26d = obs26d.value.programme?.generation;
          assert(typeof gen26d === "string", "26d-tier0: missing programme generation");
          const st26d = await session26d.programme.state(gen26d, 0);
          session26d.programme.installed(gen26d, st26d.presentation.window);
          const canonicalUpdated = readNleProject(serializeNleProject(bloomUpdatedProj));
          const liveRes = session26d.programme.tryLiveOverrides(
            canonicalUpdated,
            canonicalUpdated.compositions[0].id,
            [{ kind: "inspector.edit", item: "hdr-card", section: "effects", field: "intensity", value: 0.3 }],
          );
          assert(liveRes !== undefined && liveRes.overrides.length === 1,
            `26d-tier0: expected 1 live shader override for bloom scrub, got ${JSON.stringify(liveRes)}`);
          const ov = liveRes.overrides[0];
          assert(
            ov.kind === "shader"
            && Math.abs((ov.uniforms?.u_intensity ?? -1) - 0.3) < 1e-4
            && ov.outset?.right === 30,
            `26d-tier0: unexpected bloom override payload ${JSON.stringify(ov)}`,
          );
        } finally {
          await session26d.close();
        }

        const c26WallMs = Math.round(performance.now() - c26T0);
        console.log(`  PASS 26-r43-linear-bloom-halation-dispersion | bloom(outset=${bloomOutsetNear[0]}->${bloomOutsetFar[0]}, sub=0, mp4MAD=${bloomMp4Mad.toFixed(2)}) | halation(rgb=${halSpill.join("/")}) | disp(L=${dispLeft.join("/")}, R=${dispRight.join("/")}, flat=${dispNeutral.join("/")}) | tier0=ok | ${(c26WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("26-r43-linear-bloom-halation-dispersion", c26WallMs);
      } finally {
        await rm(hdrOpticsDir, { recursive: true, force: true });
        await host.components.refresh();
      }
    }

    // -----------------------------------------------------------------------
    // Case 27: R4.5 Batch 1 — P0 Correctness Regressions
    //          (D1 10-bit HDR/Log Proxy Fidelity, D6 Single workingSpace + linear-srgb Cache Hit,
    //           D4 WebAudio 1x vs Retimed Pitch-Preserving Routing, Isolated Stack activeRange,
    //           compileFrame Temporal Support, Shared-Subgraph Shutter dagUseCounts,
    //           PictureCompilation.#update canvas-leaf.controls, Posterize Preimage & hold-side)
    // -----------------------------------------------------------------------
    if (shouldRun("27-r45-batch1-p0-regressions")) {
      const c27T0 = performance.now();
      const tmp27 = join(workDir, "case27");
      await mkdir(tmp27, { recursive: true });
      const writeNle27 = async (name, proj) => {
        await writeFile(join(projRoot, name), serializeNleProject(proj), "utf8");
      };

      // 27a (D1): 10-bit PQ HDR video (640x360) -> proxy at 320x180 must preserve 10-bit PQ/BT.2020 & >1.0 headroom!
      const hdrSrcPath = join(tmp27, "hdr-pq-640x360.mp4");
      await ffmpeg([
        "-f", "lavfi", "-i", "color=c=white:s=640x360:r=24:d=0.5",
        "-vf", "format=yuv420p10le,geq=lum='if(lt(X,320),740,830)':cb='512':cr='512',setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
        "-c:v", "libvpx-vp9", "-profile:v", "2", "-pix_fmt", "yuv420p10le",
        "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1", "-lag-in-frames", "0", "-auto-alt-ref", "0",
        "-crf", "6", "-b:v", "0", "-g", "12",
        "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-color_range", "tv",
        "-movflags", "+faststart", hdrSrcPath,
      ]);
      const hdrAsset27 = await adopt(hdrSrcPath, "video/mp4");
      const proxyProfile27 = { id: "p320", maxWidth: 320, maxHeight: 180 };
      let proxyRes27 = await host.assets.proxies.resolve({ path: hdrAsset27 }, proxyProfile27);
      const proxyDeadline = Date.now() + 60_000;
      while (proxyRes27.state === "source" && proxyRes27.reason === "generating" && Date.now() < proxyDeadline) {
        await new Promise(r => setTimeout(r, 150));
        proxyRes27 = await host.assets.proxies.resolve({ path: hdrAsset27 }, proxyProfile27);
      }
      assert(proxyRes27.state === "proxy", `27a-hdr-proxy: expected proxy ready, got ${JSON.stringify(proxyRes27)}`);
      const proxyPic27 = proxyRes27.media.interpretation.picture;
      assert(
        proxyPic27?.kind === "signal"
        && proxyPic27.interpretation.codedWidth === 320
        && proxyPic27.interpretation.codedHeight === 180
        && proxyPic27.interpretation.picture.bitDepth === 10
        && proxyPic27.interpretation.picture.colorTransfer === "smpte2084"
        && proxyPic27.interpretation.picture.colorPrimaries === "bt2020",
        `27a-hdr-proxy: expected 320x180 10-bit PQ/BT.2020 proxy, got ${JSON.stringify(proxyPic27?.interpretation)}`,
      );
      // Verify the 10-bit proxy actually preserves >1.0 super-white differentiation under -4 EV pull (vs 8-bit SDR clipping).
      const proxyAdopted27 = await adopt(proxyRes27.media.resource.address, "video/mp4");
      const make27HdrPull = (id, assetRef) => {
        const base = createNleProject({ id, name: id, canvas: { width: 320, height: 180 } });
        const item = mediaItem(`${id}-clip`, assetRef, sec(0), sec(1, 2), { width: 320, height: 180 });
        return {
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              colorSpace: "linear-srgb",
              displayTransform: "standard",
              tracks: [{
                id: `v-${id}`, kind: "picture", enabled: true,
                items: [{
                  ...item,
                  picture: {
                    ...item.picture,
                    processes: [{
                      id: `${id}-grade`,
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      enabled: true,
                      parameters: { grade: { exposure: -4 } },
                    }],
                  },
                }],
              }],
            },
          }],
        };
      };
      await writeNle27("timeline-27a-src.svml", make27HdrPull("case-27a-src", hdrAsset27));
      await writeNle27("timeline-27a-proxy.svml", make27HdrPull("case-27a-proxy", proxyAdopted27));
      const [src27Png, proxy27Png] = await Promise.all([
        awaitDelivery(await delivery.start({
          document: "timeline-27a-src.svml",
          destination: "exports/27a-src.png",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
        }), "27a-src"),
        awaitDelivery(await delivery.start({
          document: "timeline-27a-proxy.svml",
          destination: "exports/27a-proxy.png",
          profile: { picture: { width: 320, height: 180, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
        }), "27a-proxy"),
      ]);
      const [src27Rgb, proxy27Rgb] = await Promise.all([
        decodeFrameRgb24(src27Png.resource.address, 0),
        decodeFrameRgb24(proxy27Png.resource.address, 0),
      ]);
      const px27 = (rgb, x, y) => {
        const off = (y * 320 + x) * 3;
        return [rgb[off], rgb[off + 1], rgb[off + 2]];
      };
      const srcL = px27(src27Rgb, 80, 90);
      const srcR = px27(src27Rgb, 240, 90);
      const prxL = px27(proxy27Rgb, 80, 90);
      const prxR = px27(proxy27Rgb, 240, 90);
      assert(
        prxR[0] > prxL[0] + 55
        && Math.abs(prxL[0] - srcL[0]) <= 8
        && Math.abs(prxR[0] - srcR[0]) <= 8,
        `27a-hdr-proxy-parity: src(L=${srcL[0]}, R=${srcR[0]}) vs proxy(L=${prxL[0]}, R=${prxR[0]})`,
      );

      // 27b (D6): Single workingSpace truth + linear-srgb prerender segment cache 100% hit (previously silent miss!)
      const linRate27 = { numerator: 24, denominator: 1 };
      const linCompiled27 = await prepareNleCompilation({ host, document: "timeline-27a-src.svml", frameRate: linRate27 });
      const linPicProg27 = linCompiled27.compilePicture({
        frameRate: linRate27,
        canvas: { width: 320, height: 180, background: "#000000" },
      });
      assert(
        !("workingSpace" in linPicProg27.document)
        && linPicProg27.document.compositor.workingSpace?.colorSpace === "linear-srgb",
        `27b-workingSpace: expected single compositor.workingSpace='linear-srgb' and no PictureDocument.workingSpace`,
      );
      const linScope27 = projectRenderCacheScope(host);
      const linPlan27 = linCompiled27.planSegments({
        frameRate: linRate27,
        canvas: { width: 320, height: 180, background: "#000000" },
        quality: "high",
      });
      assert(linPlan27.segments.length >= 1, "27b-cache: expected >=1 render segment");
      for (const seg of linPlan27.segments) {
        await renderRuntime.segmentStore.renderImmediate({
          scope: linScope27,
          signature: seg.signature,
          kind: seg.kind === "still" ? "still" : "video",
          width: 320,
          height: 180,
          frameCount: seg.frameCount,
          frameRate: linRate27,
          quality: "high",
          compileProgram: async () => linCompiled27.compilePicture({
            frameRate: linRate27,
            frames: Array.from({ length: seg.frameCount }, (_, i) => seg.startFrame + i),
            canvas: { width: 320, height: 180, background: "#000000" },
          }),
        });
      }
      const linCacheDelivery27 = await awaitDelivery(await delivery.start({
        document: "timeline-27a-src.svml",
        destination: "exports/27b-linear-cache.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: linRate27, background: "#000000", quality: "high" } },
      }), "27b-linear-cache");
      assert(
        linCacheDelivery27.execution.timings?.cachedSegmentFrames === 12,
        `27b-linear-cache: expected 12/12 cachedSegmentFrames in linear-srgb, got ${JSON.stringify(linCacheDelivery27.execution.timings)}`,
      );

      // 27c (D4): WebAudio 1x pure audio vs retimed pitch-preserving server-wav routing
      const wav27Path = join(tmp27, "tone-440.wav");
      await ffmpeg([
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
        "-c:a", "pcm_s16le", wav27Path,
      ]);
      const wavAsset27 = await adopt(wav27Path, "audio/wav");
      const makeAudio27Proj = (id, rateNum, rateDen) => {
        const base = createNleProject({ id, name: id, canvas: { width: 320, height: 180 } });
        return {
          ...base,
          compositions: [{
            ...base.compositions[0],
            audio: {
              ...base.compositions[0].audio,
              tracks: [{
                id: `a-${id}`, kind: "audio", enabled: true,
                items: [{
                  id: `aclip-${id}`, kind: "present", source: "media",
                  asset: { path: wavAsset27 },
                  start: sec(0), duration: sec(1, 2), enabled: true,
                  sourceTime: linearMap(1, 2, 0, 1, rateNum, rateDen),
                  gain: 1,
                }],
              }],
            },
          }],
        };
      };
      await writeNle27("timeline-27c-1x.svml", makeAudio27Proj("case-27c-1x", 1, 1));
      await writeNle27("timeline-27c-half.svml", makeAudio27Proj("case-27c-half", 1, 2));
      const checkAudioPlan27 = async (docName) => {
        const session = await openNleStudioProductSession({
          project: host,
          document: docName,
          frameExecutor: renderRuntime.video,
          delivery,
        });
        try {
          const obs = await session.observe({ kind: "preview" });
          const gen = obs.value.programme?.generation;
          assert(typeof gen === "string", `27c(${docName}): missing programme generation`);
          return await session.programme.audioPlan(gen, new AbortController().signal);
        } finally {
          await session.close();
        }
      };
      const [plan1x27, planHalf27] = await Promise.all([
        checkAudioPlan27("timeline-27c-1x.svml"),
        checkAudioPlan27("timeline-27c-half.svml"),
      ]);
      assert(
        plan1x27.kind === "webaudio" && plan1x27.cues.length === 1 && plan1x27.cues[0].playbackRate === 1,
        `27c-webaudio-1x: expected 1x webaudio cue, got ${JSON.stringify(plan1x27)}`,
      );
      assert(
        planHalf27.kind === "server-wav",
        `27c-webaudio-retime: expected retimed audio to fall back to pitch-preserving server-wav, got ${JSON.stringify(planHalf27)}`,
      );

      // 27d: Isolated <stack> process activeRange + compileFrame temporal support expansion
      const solidMp4_27 = join(tmp27, "gray-320x180.mp4");
      await ffmpeg([
        "-f", "lavfi", "-i", "color=c=#404040:s=320x180:r=30:d=0.5",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15", "-bf", "0", "-movflags", "+faststart", solidMp4_27,
      ]);
      const solidAsset27 = await adopt(solidMp4_27, "video/mp4");
      const stackBase27 = createNleProject({ id: "case-27d-stack", name: "27d-stack", canvas: { width: 320, height: 180 } });
      const stackClip27 = mediaItem("clip-27d", solidAsset27, sec(0), sec(1, 2), { width: 320, height: 180 });
      await writeNle27("timeline-27d-stack.svml", {
        ...stackBase27,
        compositions: [{
          ...stackBase27.compositions[0],
          picture: {
            ...stackBase27.compositions[0].picture,
            tracks: [{
              id: "stack-27d",
              kind: "stack",
              enabled: true,
              isolate: true,
              tracks: [{ id: "v-27d", kind: "picture", enabled: true, items: [stackClip27] }],
              processes: [{
                id: "p-stack-range",
                enabled: true,
                operator: { package: "@hypit/color-fine", symbol: "grade" },
                activeRange: { start: sec(2, 10), end: sec(4, 10) },
                parameters: { grade: { exposure: 2.0 } },
              }],
            }],
          },
        }],
      });
      const stackRes27 = await awaitDelivery(await delivery.start({
        document: "timeline-27d-stack.svml",
        destination: "exports/27d-stack.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" } },
      }), "27d-stack");
      const [stackF0, stackF9, stackF14] = await Promise.all([
        decodeFrameRgb24(stackRes27.resource.address, 0),
        decodeFrameRgb24(stackRes27.resource.address, 9),
        decodeFrameRgb24(stackRes27.resource.address, 14),
      ]);
      const s0 = px27(stackF0, 160, 90)[0];
      const s9 = px27(stackF9, 160, 90)[0];
      const s14 = px27(stackF14, 160, 90)[0];
      assert(
        s0 >= 50 && s0 <= 78 && s9 >= 130 && s14 >= 50 && s14 <= 78,
        `27d-stack-activeRange: expected dark(f0=${s0}) -> boosted(f9=${s9}) -> dark(f14=${s14})`,
      );

      // Verify compileFrame expands temporal support frames for motion-blur items
      const mbBase27 = createNleProject({ id: "case-27d-mb", name: "27d-mb", canvas: { width: 320, height: 180 } });
      await writeNle27("timeline-27d-mb.svml", {
        ...mbBase27,
        compositions: [{
          ...mbBase27.compositions[0],
          picture: {
            ...mbBase27.compositions[0].picture,
            tracks: [{
              id: "v-27d-mb", kind: "picture", enabled: true,
              items: [{
                ...stackClip27,
                picture: {
                  ...stackClip27.picture,
                  motionBlur: { shutterAngle: 180 },
                },
              }],
            }],
          },
        }],
      });
      const mbComp27 = await prepareNleCompilation({ host, document: "timeline-27d-mb.svml" });
      const mbFrame27 = mbComp27.compileFrame({
        frameRate: { numerator: 30, denominator: 1 },
        range: { start: sec(3, 30), end: sec(4, 30) },
        canvas: { width: 320, height: 180, background: "#000000" },
      });
      const mbRootSpans = Object.values(mbFrame27.program.document.spans).flat();
      assert(
        mbFrame27.frames.length === 1 && mbFrame27.frames[0] === 3
        && mbRootSpans.some(sp => sp.startFrame <= 2 && sp.endFrameExclusive >= 5),
        `27d-compileFrame-temporal: expected support frames expanded around frame 3, got spans=${JSON.stringify(mbRootSpans)}`,
      );

      // 27e: Pure structural invariants (shutter shared-subgraph dagUseCounts, canvas-leaf.#update controls,
      //      posterize preimage exactness, SVML <linear hold-side> round-trip)
      const sharedFootprint27 = collectFrameTemporalFootprint({
        compositor: {
          root: "root",
          shaders: [],
          evaluators: [],
          temporal: "pure",
          nodes: {
            root: { kind: "box", children: ["shutter", "direct"], reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
            shutter: { kind: "temporal", input: "shared", semantics: "shutter", samples: 3, span: { kind: "frame", frames: ["1", "2"] }, reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
            direct: { kind: "remap", input: "shared", matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
            shared: { kind: "box", children: ["leaf"], reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
            leaf: { kind: "image", url: "hypit-artifact://a", reference: { x: 0, y: 0, width: 64, height: 64 }, contract: { temporal: "static" } },
          },
        },
        spans: {
          root: [{ startFrame: 0, endFrameExclusive: 10 }],
          shutter: [{ startFrame: 0, endFrameExclusive: 10 }],
          direct: [{ startFrame: 0, endFrameExclusive: 10 }],
          shared: [{ startFrame: 0, endFrameExclusive: 10 }],
          leaf: [{ startFrame: 0, endFrameExclusive: 10 }],
        },
        frame: 5,
        frameCount: 10,
        clock: { frameRate: { numerator: 30, denominator: 1 } },
      });
      assert(
        sharedFootprint27.dagUseCounts.get("shared|5/1|") === 1
        && sharedFootprint27.dagUseCounts.get("leaf|5/1|") === 1,
        `27e-dagUseCounts: shutter countUse=false suppressed direct consumer/descendant count, got shared=${sharedFootprint27.dagUseCounts.get("shared|5/1|")} leaf=${sharedFootprint27.dagUseCounts.get("leaf|5/1|")}`,
      );

      const ctrlMapA27 = {
        stages: [{
          target: { duration: sec(1) },
          source: { duration: sec(1) },
          pieces: [{ target: { start: sec(0), end: sec(1) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } }],
        }],
      };
      const ctrlMapB27 = {
        stages: [{
          target: { duration: sec(2) },
          source: { duration: sec(2) },
          pieces: [{ target: { start: sec(0), end: sec(2) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } }],
        }],
      };
      const baseCanvasInput27 = {
        id: "c27-inc",
        frameRate: { numerator: 30, denominator: 1 },
        frameCount: 10,
        canvas: { width: 64, height: 64, background: "#000000" },
        root: "root",
        nodes: {
          root: {
            kind: "box",
            spans: [{ startFrame: 0, endFrameExclusive: 10 }],
            reference: { x: 0, y: 0, width: 64, height: 64 },
            children: ["leafA", "leafB"],
          },
          leafA: {
            kind: "canvas",
            spans: [{ startFrame: 0, endFrameExclusive: 10 }],
            reference: { x: 0, y: 0, width: 64, height: 64 },
            controls: { progress: ctrlMapA27 },
            program: { kind: "canvas", setup: "return () => {};", data: { v: 1 } },
          },
          leafB: {
            kind: "canvas",
            spans: [{ startFrame: 0, endFrameExclusive: 10 }],
            reference: { x: 0, y: 0, width: 64, height: 64 },
            controls: { progress: ctrlMapB27 },
            program: { kind: "canvas", setup: "return () => {};", data: { v: 1 } },
          },
        },
      };
      const incComp27 = new PictureCompilation(baseCanvasInput27);
      const nextLeafB27 = {
        ...baseCanvasInput27.nodes.leafB,
        program: { kind: "canvas", setup: "return () => {};", data: { v: 2 } },
      };
      const updatedProg27 = incComp27.update(
        {
          ...baseCanvasInput27,
          nodes: { ...baseCanvasInput27.nodes, leafB: nextLeafB27 },
        },
        new Map([["leafB", nextLeafB27]]),
      );
      const leafDomId27 = pictureElementId("leafB");
      const leafNode27 = updatedProg27.document.compositor.nodes[leafDomId27];
      assert(
        leafNode27?.kind === "canvas-leaf"
        && leafNode27.controls?.progress === 1
        && updatedProg27.document.entries.every(e => !("controls" in e)),
        `27e-canvas-update: expected compositor controls index 1 preserved and entries de-duplicated, got node=${JSON.stringify(leafNode27)} entries=${JSON.stringify(updatedProg27.document.entries)}`,
      );

      // Posterize preimage exactness
      const postDomain = sealLocalTemporalDomain({ id: "d27", duration: sec(10) });
      const postMap = sealTemporalMap({
        stages: [{
          target: postDomain,
          source: postDomain,
          posterize: { numerator: 2, denominator: 1 },
          pieces: [{ target: { start: sec(0), end: sec(10) }, sourceAtStart: sec(0), rate: { numerator: 1, denominator: 1 } }],
        }],
      });
      const preHit = preimageTemporalMap(postMap, {
        start: { position: sec(1, 2), side: "after" },
        end: { position: sec(1, 2), side: "after" },
      });
      const preMiss = preimageTemporalMap(postMap, {
        start: { position: sec(7, 10), side: "after" },
        end: { position: sec(8, 10), side: "before" },
      });
      assert(
        preHit.regions.length === 1
        && preHit.regions[0].start.position.ticks === "1" && preHit.regions[0].start.position.timeBase.denominator === 2
        && preHit.regions[0].end.position.ticks === "1" && preHit.regions[0].end.position.timeBase.denominator === 1
        && preMiss.regions.length === 0,
        `27e-posterize-preimage: hit=${JSON.stringify(preHit.regions)} miss=${JSON.stringify(preMiss.regions)}`,
      );

      // SVML <linear hold-side="before"> round-trip
      const holdBase27 = createNleProject({ id: "case-27e-hold", name: "27e-hold", canvas: { width: 320, height: 180 } });
      const holdProj27 = {
        ...holdBase27,
        compositions: [{
          ...holdBase27.compositions[0],
          picture: {
            ...holdBase27.compositions[0].picture,
            tracks: [{
              id: "v-27e-hold", kind: "picture", enabled: true,
              items: [{
                ...mediaItem("hold-clip", solidAsset27, sec(0), sec(1, 2), { width: 320, height: 180 }),
                sourceTime: {
                  pieces: [{
                    target: { start: sec(0), end: sec(1, 2) },
                    sourceAtStart: sec(1, 4),
                    rate: { numerator: 0, denominator: 1 },
                    holdSide: "before",
                  }],
                },
              }],
            }],
          },
        }],
      };
      const holdRoundTrip = readNleProject(serializeNleProject(holdProj27));
      const rtPiece = holdRoundTrip.compositions[0].picture.tracks[0].items[0].sourceTime.pieces[0];
      assert(
        rtPiece.holdSide === "before",
        `27e-svml-holdSide: expected holdSide='before' after SVML round-trip, got ${JSON.stringify(rtPiece)}`,
      );

      const c27WallMs = Math.round(performance.now() - c27T0);
      console.log(`  PASS 27-r45-batch1-p0-regressions | hdrProxy10bit(L=${prxL[0]}/${srcL[0]}, R=${prxR[0]}/${srcR[0]}) | linearCache=12/12 | audio(1x=webaudio, 0.5x=server-wav) | stackRange(${s0}->${s9}->${s14}) | shutterDag=1 | ${(c27WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("27-r45-batch1-p0-regressions", c27WallMs);
    }

    // -------------------------------------------------------------------------
    // Case 28: R4.5 Batch 2 — D3 z=0 perspective continuity + stage1-layout
    //          pixel alignment, D5 exact rational NTSC slicing, unified WGSL
    //          sRGB in bloom+halation, and unified closed-GOP segment splice.
    // -------------------------------------------------------------------------
    if (shouldRun("28-r45-batch2-single-truth-and-3d-continuity")) {
      const c28T0 = performance.now();
      const tmp28 = join(workDir, "case28");
      await mkdir(tmp28, { recursive: true });
      const writeNle28 = async (rel, project) => {
        await writeFile(join(projRoot, rel), serializeNleProject(project), "utf8");
      };
      const bboxOfRed = (rgb, w, h) => {
        let minX = w, maxX = -1, minY = h, maxY = -1;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const idx = (y * w + x) * 3;
            const r = rgb[idx], g = rgb[idx + 1], b = rgb[idx + 2];
            if (r > 120 && r > g + 60 && r > b + 60) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, minX, maxX, minY, maxY };
      };

      const imageItem28 = (id, assetPath, duration, picture) => ({
        id,
        kind: "present",
        source: "media",
        asset: { path: assetPath },
        start: sec(0),
        duration,
        enabled: true,
        sourceTime: linearMap(Number(duration.ticks), duration.timeBase.denominator),
        picture,
      });

      // 28a: D3 unified canvas-centered perspective across z = -1 -> 0 -> +1 + stage1-layout parity
      const redPng28 = join(tmp28, "red-100x100.png");
      await ffmpeg(["-f", "lavfi", "-i", "color=c=#ff3030:s=100x100:d=0.1", "-frames:v", "1", redPng28]);
      const redAsset28 = await adopt(redPng28, "image/png");
      const base28a = createNleProject({ id: "case-28a-z0", name: "28a-z0", canvas: { width: 320, height: 180 } });
      const item28a = imageItem28("card-28a", redAsset28, sec(3, 30), {
        frame: { width: 100, height: 100, fit: "fill" },
        transform: {
          x: 20,
          y: 40,
          rotationY: 42,
          perspective: 500,
          z: 0,
        },
        animations: {
          z: {
            keyframes: [
              { at: sec(0, 30), value: -1 },
              { at: sec(1, 30), value: 0 },
              { at: sec(2, 30), value: 1 },
            ],
          },
        },
      });
      await writeNle28("timeline-28a.svml", {
        ...base28a,
        compositions: [{
          ...base28a.compositions[0],
          picture: {
            ...base28a.compositions[0].picture,
            tracks: [{ id: "v-28a", kind: "picture", enabled: true, items: [item28a] }],
          },
        }],
      });
      const res28a = await awaitDelivery(await delivery.start({
        document: "timeline-28a.svml",
        destination: "exports/28a-z0.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" } },
      }), "28a-z0");
      const [f28m1, f28z0, f28p1] = await Promise.all([
        decodeFrameRgb24(res28a.resource.address, 0),
        decodeFrameRgb24(res28a.resource.address, 1),
        decodeFrameRgb24(res28a.resource.address, 2),
      ]);
      const boxM1 = bboxOfRed(f28m1, 320, 180);
      const boxZ0 = bboxOfRed(f28z0, 320, 180);
      const boxP1 = bboxOfRed(f28p1, 320, 180);
      assert(
        boxM1.maxX > boxM1.minX && boxZ0.maxX > boxZ0.minX && boxP1.maxX > boxP1.minX,
        `28a-z0: expected visible red card across z=-1,0,+1, got ${JSON.stringify({ boxM1, boxZ0, boxP1 })}`,
      );
      const jumpM1to0 = Math.max(
        Math.abs(boxM1.minX - boxZ0.minX), Math.abs(boxM1.maxX - boxZ0.maxX),
        Math.abs(boxM1.minY - boxZ0.minY), Math.abs(boxM1.maxY - boxZ0.maxY),
      );
      const jump0toP1 = Math.max(
        Math.abs(boxZ0.minX - boxP1.minX), Math.abs(boxZ0.maxX - boxP1.maxX),
        Math.abs(boxZ0.minY - boxP1.minY), Math.abs(boxZ0.maxY - boxP1.maxY),
      );
      assert(
        jumpM1to0 <= 3 && jump0toP1 <= 3,
        `28a-z0-continuity: perspective jumped crossing z=0! m1=${JSON.stringify(boxM1)} z0=${JSON.stringify(boxZ0)} p1=${JSON.stringify(boxP1)}`,
      );

      // Compare Stage-1 layout screenBounds at z=0 (frame 1) against actual rendered pixel bounds
      const session28a = await openNleStudioProductSession({
        project: host,
        document: "timeline-28a.svml",
        frameExecutor: renderRuntime.video,
        delivery,
      });
      let stage1Box28a;
      try {
        const inspected28a = await session28a.inspectDetailed({ mode: "at", at: sec(1, 30) });
        stage1Box28a = inspected28a.picture[0]?.screenBounds;
      } finally {
        await session28a.close();
      }
      assert(stage1Box28a !== undefined, "28a-stage1: expected screenBounds on inspected picture item");
      const layoutErr28a = Math.max(
        Math.abs(stage1Box28a.x - boxZ0.x),
        Math.abs(stage1Box28a.y - boxZ0.y),
        Math.abs((stage1Box28a.x + stage1Box28a.width) - (boxZ0.x + boxZ0.width)),
        Math.abs((stage1Box28a.y + stage1Box28a.height) - (boxZ0.y + boxZ0.height)),
      );
      assert(
        layoutErr28a <= 4,
        `28a-stage1-parity: stage1 screenBounds ${JSON.stringify(stage1Box28a)} diverged from rendered pixels ${JSON.stringify(boxZ0)} (err=${layoutErr28a}px)`,
      );

      // 28b: D5 exact rational NTSC (30000/1001) long-timeline track slicing with zero float drift
      const ntscFrameTime = (f) => ({ ticks: String(f * 1001), timeBase: { numerator: 1, denominator: 30000 } });
      const ntscTrack28 = {
        keyframes: [
          { at: ntscFrameTime(0), value: 0, easing: "hold" },
          { at: ntscFrameTime(108000), value: 100, easing: "hold" },
          { at: ntscFrameTime(108020), value: 200, easing: "linear" },
        ],
      };
      const sliced28 = sliceNleAnimatedTrack(
        ntscTrack28,
        ntscFrameTime(108020),
        { start: ntscFrameTime(107995), end: ntscFrameTime(108005) },
      );
      assert(sliced28 !== undefined, "28b-ntsc-slice: expected non-empty sliced track");
      const valBeforeHold = evaluateNleAnimatedTrack(sliced28, rational(4n * 1001n, 30000n), ntscFrameTime(10));
      const valAtHold = evaluateNleAnimatedTrack(sliced28, rational(5n * 1001n, 30000n), ntscFrameTime(10));
      assert(
        valBeforeHold === 0 && valAtHold === 100,
        `28b-ntsc-rational: expected exact hold transition 0 -> 100 at 1h NTSC boundary, got ${valBeforeHold} -> ${valAtHold}`,
      );

      // 28c: Unified WGSL wgsl-common (hypitSrgbToLinear/hypitLinearToSrgb) in color-fine bloom + halation
      const whitePng28 = join(tmp28, "white-60x60.png");
      await ffmpeg(["-f", "lavfi", "-i", "color=c=#ffffff:s=60x60:d=0.1", "-frames:v", "1", whitePng28]);
      const whiteAsset28 = await adopt(whitePng28, "image/png");
      const base28c = createNleProject({ id: "case-28c-wgsl", name: "28c-wgsl", canvas: { width: 320, height: 180 } });
      await writeNle28("timeline-28c.svml", {
        ...base28c,
        compositions: [{
          ...base28c.compositions[0],
          picture: {
            ...base28c.compositions[0].picture,
            tracks: [{
              id: "v-28c", kind: "picture", enabled: true,
              items: [imageItem28("bright-28c", whiteAsset28, sec(2, 30), {
                frame: { width: 60, height: 60, fit: "fill" },
                transform: { x: 130, y: 60 },
                processes: [
                  { id: "p-bloom-28c", enabled: true, operator: { package: "@hypit/color-fine", symbol: "bloom" }, parameters: { intensity: 0.9, radius: 18, threshold: 0.5 } },
                  { id: "p-halation-28c", enabled: true, operator: { package: "@hypit/color-fine", symbol: "halation" }, parameters: { intensity: 0.85, radius: 22, threshold: 0.5 } },
                ],
              })],
            }],
          },
        }],
      });
      const res28c = await awaitDelivery(await delivery.start({
        document: "timeline-28c.svml",
        destination: "exports/28c-wgsl.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" } },
      }), "28c-wgsl");
      const f28c = await decodeFrameRgb24(res28c.resource.address, 0);
      const px28 = (rgb, x, y) => {
        const i = (y * 320 + x) * 3;
        return [rgb[i], rgb[i + 1], rgb[i + 2]];
      };
      const haloPx28 = px28(f28c, 120, 90); // 10px outside the white square (x=130..190)
      assert(
        haloPx28[0] > 18 && haloPx28[0] > haloPx28[2],
        `28c-wgsl-optics: expected warm halation+bloom glow outside white box at (120,90), got rgb(${haloPx28.join(",")})`,
      );

      // 28d: Unified closed-GOP segment encode + lossless cached-segment splice (cached seg 0 + GPU gap seg 1)
      const base28d = createNleProject({ id: "case-28d-gop", name: "28d-gop", canvas: { width: 320, height: 180 } });
      await writeNle28("timeline-28d.svml", {
        ...base28d,
        compositions: [{
          ...base28d.compositions[0],
          picture: {
            ...base28d.compositions[0].picture,
            tracks: [{
              id: "v-28d", kind: "picture", enabled: true,
              items: [
                {
                  ...imageItem28("move-28d-a", redAsset28, sec(2), {
                    frame: { width: 60, height: 60, fit: "fill" },
                    transform: { x: 20, y: 60 },
                    animations: {
                      x: { keyframes: [{ at: sec(0), value: 20 }, { at: sec(2), value: 120 }] },
                    },
                  }),
                  start: sec(0),
                },
                {
                  ...imageItem28("move-28d-b", redAsset28, sec(2), {
                    frame: { width: 60, height: 60, fit: "fill" },
                    transform: { x: 120, y: 60 },
                    animations: {
                      x: { keyframes: [{ at: sec(0), value: 120 }, { at: sec(2), value: 220 }] },
                    },
                  }),
                  start: sec(2),
                },
              ],
            }],
          },
        }],
      });
      const rate28d = { numerator: 24, denominator: 1 };
      const comp28d = await prepareNleCompilation({ host, document: "timeline-28d.svml", frameRate: rate28d });
      const plan28d = comp28d.planSegments({
        frameRate: rate28d,
        canvas: { width: 320, height: 180, background: "#000000" },
        quality: "high",
      });
      assert(plan28d.segments.length >= 2, `28d-gop: expected >=2 planned segments, got ${plan28d.segments.length}`);
      const firstSeg28d = plan28d.segments[0];
      await renderRuntime.segmentStore.renderImmediate({
        scope: projectRenderCacheScope(host),
        signature: firstSeg28d.signature,
        kind: firstSeg28d.kind === "still" ? "still" : "video",
        width: 320,
        height: 180,
        frameCount: firstSeg28d.frameCount,
        frameRate: rate28d,
        quality: "high",
        compileProgram: async () => comp28d.compilePicture({
          frameRate: rate28d,
          frames: Array.from({ length: firstSeg28d.frameCount }, (_, i) => firstSeg28d.startFrame + i),
          canvas: { width: 320, height: 180, background: "#000000" },
        }),
      });
      const res28d = await awaitDelivery(await delivery.start({
        document: "timeline-28d.svml",
        destination: "exports/28d-splice.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: rate28d, background: "#000000", quality: "high" } },
      }), "28d-splice");
      const probe28d = await probeMedia(res28d.resource.address);
      const boundaryF = firstSeg28d.endFrameExclusive;
      const [f28dBefore, f28dAfter] = await Promise.all([
        decodeFrameRgb24(res28d.resource.address, boundaryF - 1),
        decodeFrameRgb24(res28d.resource.address, boundaryF),
      ]);
      const box14 = bboxOfRed(f28dBefore, 320, 180);
      const box15 = bboxOfRed(f28dAfter, 320, 180);
      const stepX = box15.minX - box14.minX;
      assert(
        Number(probe28d.video.nb_read_frames) === 96
        && res28d.execution.timings?.cachedSegmentFrames === firstSeg28d.frameCount
        && (res28d.execution.timings?.decoderResets ?? 0) === 0
        && stepX >= 1 && stepX <= 6,
        `28d-gop-splice: frames=${probe28d.video.nb_read_frames} cached=${res28d.execution.timings?.cachedSegmentFrames}/${firstSeg28d.frameCount} resets=${res28d.execution.timings?.decoderResets} stepX=${stepX}`,
      );

      const c28WallMs = Math.round(performance.now() - c28T0);
      console.log(`  PASS 28-r45-batch2-single-truth-and-3d-continuity | z0Jump=${Math.max(jumpM1to0, jump0toP1)}px | stage1Err=${layoutErr28a}px | ntsc1h=${valBeforeHold}->${valAtHold} | halo=(${haloPx28.join(",")}) | gopSplice=${firstSeg28d.frameCount}f+${96 - firstSeg28d.frameCount}f(dx=${stepX}px) | ${(c28WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("28-r45-batch2-single-truth-and-3d-continuity", c28WallMs);
    }

    // -------------------------------------------------------------------------
    // Case 29: R4.5 Batch 3 — Unified SequentialHistoryEngine (scaled feedback
    //          determinism + live-input sequential canvas-leaf same-frame reuse
    //          & hot upstream invalidation), Stage-2 hoisted csc<->rgb-transfer
    //          fusion, orthogonal 2.5D+opacity placePicture, and <stack>
    //          incremental lowering.
    // -------------------------------------------------------------------------
    if (shouldRun("29-r45-batch3-sequential-ledger-and-dag")) {
      const c29T0 = performance.now();
      const tmp29 = join(workDir, "case29");
      await mkdir(tmp29, { recursive: true });
      const writeNle29 = async (rel, project) => {
        await writeFile(join(projRoot, rel), serializeNleProject(project), "utf8");
      };
      const px29 = (rgb, w, x, y) => {
        const i = (y * w + x) * 3;
        return [rgb[i], rgb[i + 1], rgb[i + 2]];
      };
      const w29 = 320;
      const h29 = 180;

      // 29a: shader.feedback inside a scaled <stack> container (cold random-seek parity vs sequential MP4)
      const base29a = createNleProject({ id: "case-29a-scaled-fb", name: "29a-scaled-fb", canvas: { width: w29, height: h29 } });
      const scaledFbProj = {
        ...base29a,
        compositions: [{
          ...base29a.compositions[0],
          picture: {
            ...base29a.compositions[0].picture,
            tracks: [{
              id: "stk-29a-outer",
              kind: "stack",
              enabled: true,
              isolate: false,
              transform: { scaleX: 1.4, scaleY: 1.4 },
              tracks: [{
                id: "stk-29a-fb",
                kind: "stack",
                enabled: true,
                isolate: true,
                processes: [{
                  id: "p-29a-trail",
                  enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "trail-feedback" },
                  parameters: { decay: 0.86, mixMode: "lighten", prerollSeconds: 2 },
                }],
                tracks: [{
                  id: "v-29a-dot",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "dot-29a",
                    kind: "present",
                    source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0),
                    duration: sec(4, 5),
                    enabled: true,
                    sourceTime: linearMap(4, 5),
                    parameters: { kind: "rectangle", fill: { color: "#ff9922", opacity: 1 }, stroke: { width: 0 } },
                    picture: {
                      frame: { width: 20, height: 20, fit: "fill" },
                      transform: { x: 60, y: 80 },
                      animations: {
                        x: { keyframes: [{ at: sec(0), value: 60 }, { at: sec(4, 5), value: 220 }] },
                      },
                    },
                  }],
                }],
              }],
            }],
          },
        }],
      };
      await writeNle29("timeline-29a-scaled-fb.svml", scaledFbProj);
      const fbSeqRes29 = await awaitDelivery(await delivery.start({
        document: "timeline-29a-scaled-fb.svml",
        destination: "exports/29a-scaled-fb-seq.mp4",
        profile: { picture: { width: w29, height: h29, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      }), "29a-scaled-fb-seq");
      assert(
        (fbSeqRes29.execution.timings?.peakSurfaces ?? 0) <= 24,
        `29a-surfaces: peakSurfaces exceeded 24 (${fbSeqRes29.execution.timings?.peakSurfaces})`,
      );
      const fbStillRes29 = await awaitDelivery(await delivery.start({
        document: "timeline-29a-scaled-fb.svml",
        destination: "exports/29a-scaled-fb-f16.png",
        profile: { picture: { width: w29, height: h29, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", format: "png", frames: [16] } },
      }), "29a-scaled-fb-f16");
      const [fbSeqF16, fbStillF16] = await Promise.all([
        decodeFrameRgb24(fbSeqRes29.resource.address, 16),
        decodeFrameRgb24(fbStillRes29.resource.address, 0),
      ]);
      const fbScaledMad29 = meanAbsRgbDiff(fbSeqF16, fbStillF16);
      // Verify trail is actually non-empty and bright behind the scaled moving square
      let fbLitPixels = 0;
      for (let i = 0; i < fbSeqF16.length; i += 3) {
        if (fbSeqF16[i] > 50) fbLitPixels += 1;
      }
      assert(
        fbLitPixels > 900 && fbScaledMad29 < 3.5,
        `29a-scaled-feedback: litPixels=${fbLitPixels} (expected >900), seqVsStillMad=${fbScaledMad29.toFixed(2)} (expected <3.5)`,
      );

      // 29b: Sequential canvas-leaf with live pictureInputs — same-frame multi-consumer parity & hot upstream input edit
      const seqLiveDir = join(projRoot, "components", "r45-seq-live-accum");
      await mkdir(seqLiveDir, { recursive: true });
      let fanoutDiff29 = 0;
      let darkAccR29 = 0;
      let brightAccR29 = 0;
      try {
        await writeFile(join(seqLiveDir, "scene.ts"), [
          "export default function setup(canvas: HTMLCanvasElement) {",
          "  const ctx = canvas.getContext('2d')!;",
          "  const probe = new OffscreenCanvas(4, 4);",
          "  const pctx = probe.getContext('2d', { willReadFrequently: true })!;",
          "  let acc = 0;",
          "  return {",
          "    seek() { acc = 0; },",
          "    captureState() { return { acc }; },",
          "    restoreState(snap: { acc: number }) { acc = snap.acc; },",
          "    render(_time: unknown, _density: number, renderCtx?: { readonly input?: (name: string) => CanvasImageSource | null }) {",
          "      let sampleR = 0;",
          "      const feed = renderCtx?.input?.('feed');",
          "      if (feed) {",
          "        pctx.clearRect(0, 0, 4, 4);",
          "        pctx.drawImage(feed, 0, 0, 4, 4);",
          "        sampleR = pctx.getImageData(2, 2, 1, 1).data[0] ?? 0;",
          "      }",
          "      acc = Math.min(255, acc + sampleR / 8);",
          "      ctx.fillStyle = `rgb(${Math.round(acc)}, 24, 24)`;",
          "      ctx.fillRect(0, 0, canvas.width, canvas.height);",
          "    },",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(seqLiveDir, "index.ts"), [
          'import { defineComponent, p } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "r45-seq-live-accum",',
          '  title: "R4.5 Sequential Live Input Accumulator",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          '  props: { feed: p.picture({ label: "Feed" }) },',
          "  render: ({ clientModule }) => {",
          "    const client = clientModule();",
          "    return {",
          "      region: { x: 0, y: 0, width: 160, height: 180 },",
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "sequential", preroll: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } },',
          "        dependencies: [client.dependency],",
          "        data: {},",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");
        await host.components.refresh();
        assert(
          host.components.diagnostics().length === 0,
          `29b-component-diag: ${JSON.stringify(host.components.diagnostics())}`,
        );

        const makeSeqLiveDirectProj = (feedColor) => {
          const base = createNleProject({ id: "case-29b-seq-live", name: "29b-seq-live", canvas: { width: w29, height: h29 } });
          return {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                signals: [
                  {
                    id: "sig-29b-feed",
                    enabled: true,
                    items: [{
                      id: "feed-29b",
                      kind: "present",
                      source: "component",
                      component: { package: "@hypit/picture-elements", symbol: "shape" },
                      start: sec(0),
                      duration: sec(1, 2),
                      enabled: true,
                      sourceTime: linearMap(1, 2),
                      parameters: { kind: "rectangle", fill: { color: feedColor, opacity: 1 }, stroke: { width: 0 } },
                      picture: { frame: { width: w29, height: h29, fit: "fill" } },
                    }],
                  },
                ],
                tracks: [{
                  id: "v-29b-main",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "seq-29b-left",
                    kind: "present",
                    source: "component",
                    component: { package: "local/r45-seq-live-accum", symbol: "r45-seq-live-accum" },
                    start: sec(0),
                    duration: sec(1, 2),
                    enabled: true,
                    sourceTime: linearMap(1, 2),
                    pictureInputs: { feed: { source: "signal", signal: "sig-29b-feed" } },
                    parameters: {},
                    picture: {
                      frame: { width: 160, height: h29, fit: "fill" },
                      transform: { x: 0, y: 0 },
                      motionBlur: { shutterAngle: 180, anchor: "centered" },
                    },
                  }],
                }, {
                  id: "v-29b-right",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "seq-29b-right",
                    kind: "present",
                    source: "component",
                    component: { package: "local/r45-seq-live-accum", symbol: "r45-seq-live-accum" },
                    start: sec(0),
                    duration: sec(1, 2),
                    enabled: true,
                    sourceTime: linearMap(1, 2),
                    pictureInputs: { feed: { source: "signal", signal: "sig-29b-feed" } },
                    parameters: {},
                    picture: {
                      frame: { width: 160, height: h29, fit: "fill" },
                      transform: { x: 160, y: 0 },
                    },
                  }],
                }],
              },
            }],
          };
        };

        const seqCache29 = new NleCompilationCache();
        const doc29b = "timeline-29b-seq-live.svml";
        const compOpts29b = {
          canvas: { width: w29, height: h29, background: "#000000", alpha: "opaque" },
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
        };
        const proj29Dark = makeSeqLiveDirectProj("#202020");
        const proj29Bright = makeSeqLiveDirectProj("#f02020");
        const prog29Dark = (await prepareNleCompilation({
          host, document: doc29b, snapshot: proj29Dark, composition: proj29Dark.compositions[0].id, pictureOnly: true, cache: seqCache29,
        })).compilePicture(compOpts29b);
        const prog29Bright = (await prepareNleCompilation({
          host, document: doc29b, snapshot: proj29Bright, composition: proj29Bright.compositions[0].id, pictureOnly: true, cache: seqCache29,
        })).compilePicture(compOpts29b);

        const capDark = await renderRuntime.captureBackgroundFrame({
          program: prog29Dark,
          frames: [8],
          picture: { alpha: "opaque", matte: "#000000" },
        }, { format: "png" });
        const capBright = await renderRuntime.captureBackgroundFrame({
          program: prog29Bright,
          frames: [8],
          picture: { alpha: "opaque", matte: "#000000" },
        }, { format: "png" });
        const darkPngPath29 = join(tmp29, "29b-dark-f8.png");
        const brightPngPath29 = join(tmp29, "29b-bright-f8.png");
        await writeFile(darkPngPath29, capDark);
        await writeFile(brightPngPath29, capBright);
        const [darkRgb29, brightRgb29] = await Promise.all([
          decodeFrameRgb24(darkPngPath29, 0),
          decodeFrameRgb24(brightPngPath29, 0),
        ]);
        // Left item has 4-sample rotary shutter (evaluating the same sequential leaf 4x in one frame);
        // Right item has 1 sample. Both must accumulate identically (9 steps * 32/8 = 36), zero shutter double-step!
        const darkLeftR = px29(darkRgb29, w29, 80, 90)[0];
        const darkRightR = px29(darkRgb29, w29, 240, 90)[0];
        fanoutDiff29 = Math.abs(darkLeftR - darkRightR);
        darkAccR29 = darkLeftR;
        // After hot upstream input edit (#202020 -> #f02020) on the SAME warm worker, frame 8 must re-step to ~255!
        const brightLeftR = px29(brightRgb29, w29, 80, 90)[0];
        const brightRightR = px29(brightRgb29, w29, 240, 90)[0];
        brightAccR29 = brightLeftR;
        assert(
          fanoutDiff29 <= 2 && darkLeftR >= 24 && darkLeftR <= 52,
          `29b-same-frame-shutter: expected identical ~36 R on shuttered left vs single-sample right, got L=${darkLeftR} R=${darkRightR}`,
        );
        assert(
          brightLeftR >= 220 && Math.abs(brightLeftR - brightRightR) <= 2,
          `29b-hot-input-invalidation: sequential canvas-leaf failed to invalidate on hot upstream color edit (darkR=${darkLeftR}, brightL=${brightLeftR}, brightR=${brightRightR})`,
        );
      } finally {
        await rm(seqLiveDir, { recursive: true, force: true });
        await host.components.refresh();
      }

      // 29c: Stage-2 hoisted csc<->rgb-transfer fusion + orthogonal 2.5D+opacity placePicture + <stack> incremental lowering
      const redPng29 = join(tmp29, "red-120x120.png");
      const bluePng29 = join(tmp29, "blue-320x180.png");
      await ffmpeg(["-f", "lavfi", "-i", "color=c=#a02020:s=120x120:d=0.1", "-frames:v", "1", redPng29]);
      await ffmpeg(["-f", "lavfi", "-i", "color=c=#103090:s=320x180:d=0.1", "-frames:v", "1", bluePng29]);
      const redAsset29 = await adopt(redPng29, "image/png");
      const blueAsset29 = await adopt(bluePng29, "image/png");
      const base29c = createNleProject({ id: "case-29c-fusion-25d", name: "29c-fusion-25d", canvas: { width: w29, height: h29 } });
      const subComp29c = {
        ...base29c.compositions[0],
        id: "sub-srgb-29c",
        name: "sub-srgb-29c",
        picture: {
          ...base29c.compositions[0].picture,
          canvas: { width: 120, height: 120 },
          colorSpace: "srgb",
          tracks: [{
            id: "v-29c-sub",
            kind: "picture",
            enabled: true,
            items: [{
              id: "sub-red-29c",
              kind: "present",
              source: "media",
              asset: { path: redAsset29 },
              start: sec(0),
              duration: sec(1, 5),
              enabled: true,
              sourceTime: linearMap(1, 5),
              picture: { frame: { width: 120, height: 120, fit: "fill" } },
            }],
          }],
          transitions: [],
        },
      };
      const proj29c = snapshotNleProject({
        ...base29c,
        compositions: [{
          ...base29c.compositions[0],
          picture: {
            ...base29c.compositions[0].picture,
            colorSpace: "linear-srgb",
            tracks: [
              {
                id: "v-29c-bg",
                kind: "picture",
                enabled: true,
                items: [{
                  id: "bg-29c",
                  kind: "present",
                  source: "media",
                  asset: { path: blueAsset29 },
                  start: sec(0),
                  duration: sec(1, 5),
                  enabled: true,
                  sourceTime: linearMap(1, 5),
                  picture: { frame: { width: w29, height: h29, fit: "fill" } },
                }],
              },
              {
                id: "stk-29c",
                kind: "stack",
                enabled: true,
                isolate: false,
                tracks: [{
                  id: "v-29c-card",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "card-29c",
                    kind: "present",
                    source: "composition",
                    composition: "sub-srgb-29c",
                    start: sec(0),
                    duration: sec(1, 5),
                    enabled: true,
                    sourceTime: linearMap(1, 5),
                    picture: {
                      frame: { width: 120, height: 120, fit: "fill" },
                      transform: { x: 100, y: 30, rotationY: 36, perspective: 500 },
                      opacity: 0.5,
                      blendMode: "screen",
                      processes: [{
                        id: "p-29c-grade",
                        enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: { grade: { exposure: 1.0 } },
                      }],
                    },
                  }],
                }, {
                  id: "v-29c-inc",
                  kind: "picture",
                  enabled: true,
                  items: [{
                    id: "inc-card-29c",
                    kind: "present",
                    source: "media",
                    asset: { path: redAsset29 },
                    start: sec(0),
                    duration: sec(1, 5),
                    enabled: true,
                    sourceTime: linearMap(1, 5),
                    picture: {
                      frame: { width: 20, height: 20, fit: "fill" },
                      transform: { x: 290, y: 10 },
                      processes: [{
                        id: "p-29c-inc-grade",
                        enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: { grade: { exposure: 0.4 } },
                      }],
                    },
                  }],
                }],
              },
            ],
          },
        }, subComp29c],
      });
      await writeNle29("timeline-29c.svml", proj29c);

      // Verify Stage-2 optimizer fused rgb-transfer<->color-space-convert in IR AND NleIncrementalLowering handles <stack> edits!
      const stackCache29 = new NleCompilationCache();
      const comp29cA = await prepareNleCompilation({
        host, document: "timeline-29c.svml", snapshot: proj29c, composition: proj29c.compositions[0].id, pictureOnly: true, cache: stackCache29,
      });
      const prog29cA = comp29cA.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w29, height: h29, background: "#000000" },
        quality: "high",
      });
      const rgbNodes29c = Object.values(prog29cA.document.compositor.nodes).filter(n => n.kind === "rgb-transfer");
      const fusedRgb29c = rgbNodes29c.filter(n => n.inputSpace !== undefined || n.outputSpace !== undefined);
      assert(
        fusedRgb29c.length >= 1,
        `29c-stage2-fusion: expected Stage-2 fused rgb-transfer with inputSpace/outputSpace, got ${JSON.stringify(rgbNodes29c)}`,
      );

      // Edit grade exposure on a media item inside <stack> via real NLE transaction and assert pure transfer-only incremental update!
      const edited29c = applyNleTransaction(proj29c, {
        commands: [{
          kind: "picture-process.replace",
          composition: proj29c.compositions[0].id,
          item: "inc-card-29c",
          process: {
            id: "p-29c-inc-grade",
            enabled: true,
            operator: { package: "@hypit/color-fine", symbol: "grade" },
            parameters: { grade: { exposure: 1.4 } },
          },
        }],
      });
      const comp29cB = await prepareNleCompilation({
        host, document: "timeline-29c.svml", snapshot: edited29c, composition: edited29c.compositions[0].id, pictureOnly: true, cache: stackCache29,
      });
      const prog29cB = comp29cB.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w29, height: h29, background: "#000000" },
        quality: "high",
      });
      const toState29 = (prog) => ({
        frameCount: prog.frameCount,
        frameRate: prog.frameRate,
        canvas: prog.canvas,
        document: prog.document,
        sources: [],
      });
      const stackDiff29 = diffPictureProgramState(toState29(prog29cA), toState29(prog29cB), 1, 2);
      assert(
        stackDiff29.transfers.changes.length > 0 && stackDiff29.document.compositor === undefined,
        `29c-stack-incremental: expected incremental transfer-only update inside <stack>, got changes=${stackDiff29.transfers.changes.length} compChanged=${stackDiff29.document.compositor !== undefined}`,
      );

      // Deliver 29c MP4 and verify fusedColorTransferPasses > 0 + orthogonal 2.5D screen-blended opacity pixels!
      const res29c = await awaitDelivery(await delivery.start({
        document: "timeline-29c.svml",
        destination: "exports/29c-fusion-25d.mp4",
        profile: { picture: { width: w29, height: h29, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" } },
      }), "29c-fusion-25d");
      const fusedPasses29c = res29c.execution.timings?.fusedColorTransferPasses ?? 0;
      assert(fusedPasses29c >= 1, `29c-fused-passes: expected fusedColorTransferPasses >= 1, got ${fusedPasses29c}`);
      const f29c = await decodeFrameRgb24(res29c.resource.address, 0);
      const centerPx29c = px29(f29c, w29, 160, 90);
      const cornerPx29c = px29(f29c, w29, 20, 20);
      // Corner is blue backdrop (#103090); center is 50%-opacity screen-blended +1EV red 2.5D card over blue backdrop -> high R AND preserved B!
      assert(
        cornerPx29c[2] > 110 && cornerPx29c[0] < 40,
        `29c-backdrop: expected blue backdrop at corner (20,20), got rgb(${cornerPx29c.join(",")})`,
      );
      assert(
        centerPx29c[0] > 110 && centerPx29c[2] > 110,
        `29c-25d-opacity-screen: expected bright blended R+B at card center (160,90), got rgb(${centerPx29c.join(",")})`,
      );

      const c29WallMs = Math.round(performance.now() - c29T0);
      console.log(`  PASS 29-r45-batch3-sequential-ledger-and-dag | scaledFbMad=${fbScaledMad29.toFixed(2)} | seqLive(shutterDiff=${fanoutDiff29}, ${darkAccR29}->${brightAccR29}) | stage2Fused=${fusedPasses29c} | 25dScreen=(${centerPx29c.join(",")}) | stackInc=ok | ${(c29WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("29-r45-batch3-sequential-ledger-and-dag", c29WallMs, {
        frames: 3,
        fps: res29c.execution.throughputFps ?? 0,
        surf: res29c.execution.timings?.peakSurfaces ?? 0,
      });
    }

    // -------------------------------------------------------------------------
    // Case 30: R4.5 Batch 4 — Container-level NF-3 linear-srgb shaders + CSC
    //          cancellation + zero-`new Function` declarative uniformBindings &
    //          clipRadiusParam + declarative capabilities & Inspector discovery
    // -------------------------------------------------------------------------
    if (shouldRun("30-r45-batch4-linear-container-and-declarative-ops")) {
      const c30T0 = performance.now();
      const w30 = 320;
      const h30 = 180;
      const tmp30 = join(workDir, "case30-tmp");
      await mkdir(tmp30, { recursive: true });
      const writeNle30 = async (name, proj) => {
        const canonical = readNleProject(serializeNleProject(proj));
        await writeFile(join(projRoot, name), serializeNleProject(canonical), "utf8");
        return canonical;
      };
      const px30 = (rgb, w, x, y) => {
        const idx = (y * w + x) * 3;
        return [rgb[idx], rgb[idx + 1], rgb[idx + 2]];
      };
      const mad30 = (a, b) => {
        let sum = 0;
        for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
        return sum / a.length;
      };

      // 30a: Container-level workingColorSpace="linear-srgb" on bloom -> halation in sRGB composition
      const whitePng30 = join(tmp30, "white-80x80.png");
      const redPng30 = join(tmp30, "red-160x160.png");
      const bluePng30 = join(tmp30, "blue-320x180.png");
      const vidMp430 = join(tmp30, "vid-30c.mp4");
      await Promise.all([
        ffmpeg(["-f", "lavfi", "-i", "color=c=#ffffff:s=80x80:d=0.1", "-frames:v", "1", whitePng30]),
        ffmpeg(["-f", "lavfi", "-i", "color=c=#f03020:s=160x160:d=0.1", "-frames:v", "1", redPng30]),
        ffmpeg(["-f", "lavfi", "-i", "color=c=#2040e0:s=320x180:d=0.1", "-frames:v", "1", bluePng30]),
        ffmpeg([
          "-f", "lavfi", "-i", "color=c=#606060:s=160x90:r=30:d=0.2",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", vidMp430,
        ]),
      ]);
      const [whiteAsset30, redAsset30, blueAsset30, vidAsset30] = await Promise.all([
        adopt(whitePng30, "image/png"),
        adopt(redPng30, "image/png"),
        adopt(bluePng30, "image/png"),
        adopt(vidMp430, "video/mp4"),
      ]);

      const make30aProj = (colorSpace, bloomIntensity = 1.5) => {
        const base = createNleProject({ id: `case-30a-${colorSpace}`, name: `30a-${colorSpace}`, canvas: { width: w30, height: h30 } });
        return snapshotNleProject({
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              colorSpace,
              tracks: [{
                id: "v-30a",
                kind: "picture",
                enabled: true,
                items: [{
                  id: "card-30a",
                  kind: "present",
                  source: "media",
                  asset: { path: whiteAsset30 },
                  start: sec(0),
                  duration: sec(1, 5),
                  enabled: true,
                  sourceTime: linearMap(1, 5),
                  picture: {
                    frame: { width: 80, height: 80, fit: "fill" },
                    transform: { x: 120, y: 50 },
                    processes: [
                      {
                        id: "p-30a-bloom",
                        enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "bloom" },
                        parameters: { intensity: bloomIntensity, threshold: 0.5, radius: 24 },
                      },
                      {
                        id: "p-30a-hal",
                        enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "halation" },
                        parameters: { intensity: 2.5, threshold: 0.25, radius: 24, redShift: 0.9 },
                      },
                    ],
                  },
                }],
              }],
            },
          }],
        });
      };

      const proj30aSrgb = await writeNle30("timeline-30a-srgb.svml", make30aProj("srgb", 1.5));
      const proj30aLinear = await writeNle30("timeline-30a-linear.svml", make30aProj("linear-srgb", 1.5));

      const [comp30aSrgb, comp30aLinear] = await Promise.all([
        prepareNleCompilation({ host, document: "timeline-30a-srgb.svml", snapshot: proj30aSrgb, composition: proj30aSrgb.compositions[0].id, pictureOnly: true }),
        prepareNleCompilation({ host, document: "timeline-30a-linear.svml", snapshot: proj30aLinear, composition: proj30aLinear.compositions[0].id, pictureOnly: true }),
      ]);
      const prog30aSrgb = comp30aSrgb.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w30, height: h30, background: "#000000" },
        quality: "high",
      });
      const prog30aLinear = comp30aLinear.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w30, height: h30, background: "#000000" },
        quality: "high",
      });

      const srgbCscNodes = Object.values(prog30aSrgb.document.compositor.nodes).filter(n => n.kind === "color-space-convert");
      const srgbShaders = Object.entries(prog30aSrgb.document.compositor.nodes).filter(([, n]) => n.kind === "shader");
      const linearCscNodes = Object.values(prog30aLinear.document.compositor.nodes).filter(n => n.kind === "color-space-convert");
      assert(
        srgbCscNodes.length === 2
        && srgbCscNodes.filter(n => n.direction === "srgb-to-linear").length === 1
        && srgbCscNodes.filter(n => n.direction === "linear-to-srgb").length === 1,
        `30a-csc-cancel: expected exactly 2 CSC nodes (1 in + 1 out) for bloom->halation in srgb, got ${JSON.stringify(srgbCscNodes)}`,
      );
      assert(
        srgbShaders.length === 2
        && srgbShaders.every(([id, n]) =>
          prog30aSrgb.document.compositor.nodeColorSpaces?.[id] === "linear-srgb"
          && prog30aSrgb.document.compositor.nodeSurfaceFormats?.[id] === "rgba16f"
          && n.inputMargin !== undefined),
        `30a-linear-container: expected both shaders in linear-srgb rgba16f with NF-5 inputMargin`,
      );
      assert(
        linearCscNodes.length === 0,
        `30a-linear-zero-csc: expected 0 CSC nodes in linear-srgb comp, got ${linearCscNodes.length}`,
      );

      const png30a = await awaitDelivery(await delivery.start({
        document: "timeline-30a-srgb.svml",
        destination: "exports/30a-srgb-optics.png",
        profile: { picture: { width: w30, height: h30, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
      }), "30a-srgb-optics");
      const rgb30a = await decodeFrameRgb24(png30a.resource.address, 0);
      const haloPx30a = px30(rgb30a, w30, 212, 90);
      assert(
        haloPx30a[0] > 35 && haloPx30a[0] > haloPx30a[2] + 12,
        `30a-emissive-halo: expected warm red-dominant emissive halo outside white square at (212,90), got rgb(${haloPx30a.join(",")})`,
      );

      // Verify Tier-0 live override still works on CSC-wrapped bloom shader in an sRGB composition!
      const session30a = await openNleStudioProductSession({
        project: host,
        document: "timeline-30a-srgb.svml",
        frameExecutor: renderRuntime.video,
        delivery,
      });
      try {
        const obs30a = await session30a.observe({ kind: "preview" });
        const gen30a = obs30a.value.programme?.generation;
        assert(typeof gen30a === "string", "30a-tier0: missing programme generation");
        const st30a = await session30a.programme.state(gen30a, 0);
        session30a.programme.installed(gen30a, st30a.presentation.window);
        const updated30a = readNleProject(serializeNleProject(make30aProj("srgb", 0.5)));
        const live30a = session30a.programme.tryLiveOverrides(
          updated30a,
          updated30a.compositions[0].id,
          [{ kind: "inspector.edit", item: "card-30a", section: "effects", field: "intensity", value: 0.5 }],
        );
        assert(
          live30a !== undefined && live30a.overrides.length === 1
          && live30a.overrides[0].kind === "shader"
          && Math.abs((live30a.overrides[0].uniforms?.u_intensity ?? -1) - 0.5) < 1e-4,
          `30a-tier0-csc: expected live shader override on CSC-wrapped bloom, got ${JSON.stringify(live30a)}`,
        );
      } finally {
        await session30a.close();
      }

      // 30b: Zero-`new Function` declarative uniformBindings (vec/polar/control-progress) + clipRadiusParam
      const base30b = createNleProject({ id: "case-30b-declarative", name: "30b-declarative", canvas: { width: w30, height: h30 } });
      const proj30b = await writeNle30("timeline-30b-declarative.svml", snapshotNleProject({
        ...base30b,
        compositions: [{
          ...base30b.compositions[0],
          picture: {
            ...base30b.compositions[0].picture,
            colorSpace: "srgb",
            tracks: [{
              id: "v-30b",
              kind: "picture",
              enabled: true,
              items: [
                {
                  id: "anim-30b",
                  kind: "present",
                  source: "media",
                  asset: { path: redAsset30 },
                  start: sec(0),
                  duration: sec(6, 30),
                  enabled: true,
                  sourceTime: linearMap(6, 30),
                  picture: {
                    frame: { width: 160, height: 160, fit: "fill" },
                    transform: { x: 80, y: 10 },
                    processes: [
                      {
                        id: "p-30b-tile",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "motion-tile" },
                        parameters: { tileWidth: 80, tileHeight: 80, offsetX: 0, offsetY: 0, edgeMode: "mirror-repeat" },
                        animations: {
                          offsetX: { type: "number", keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 60 }] },
                        },
                      },
                      {
                        id: "p-30b-rblur",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "radial-blur" },
                        parameters: { mode: "zoom", amount: 18, centerX: 20, centerY: 50, samples: 9 },
                        animations: {
                          centerX: { type: "number", keyframes: [{ at: sec(0), value: 20 }, { at: sec(6, 30), value: 80 }] },
                        },
                      },
                      {
                        id: "p-30b-chrom",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "chromatic" },
                        parameters: { offset: 0, angle: 0, intensity: 100 },
                        animations: {
                          offset: { type: "number", keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 20 }] },
                          angle: { type: "number", keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 90 }] },
                        },
                      },
                      {
                        id: "p-30b-hal",
                        enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "halation" },
                        parameters: { intensity: 0.8, threshold: 0.4, radius: 14, redShift: 0 },
                        animations: {
                          redShift: { type: "number", keyframes: [{ at: sec(0), value: 0 }, { at: sec(6, 30), value: 1 }] },
                        },
                      },
                      {
                        id: "p-30b-round",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "rounding" },
                        parameters: { radius: 0 },
                        animations: {
                          radius: { type: "number", keyframes: [{ at: sec(0), value: 0 }, { at: sec(4, 30), value: 56 }] },
                        },
                      },
                    ],
                  },
                },
                {
                  id: "next-30b",
                  kind: "present",
                  source: "media",
                  asset: { path: blueAsset30 },
                  start: sec(6, 30),
                  duration: sec(6, 30),
                  enabled: true,
                  sourceTime: linearMap(6, 30),
                  picture: { frame: fullFrame(w30, h30) },
                },
              ],
            }],
            transitions: [{
              id: "tr-30b-wipe",
              outgoing: "anim-30b",
              incoming: "next-30b",
              duration: sec(4, 30),
              operator: { package: "@hypit/motion-fine", symbol: "wipe" },
              parameters: { direction: "right", softness: 5, easing: "linear" },
            }],
          },
        }],
      }));

      const comp30b = await prepareNleCompilation({
        host, document: "timeline-30b-declarative.svml", snapshot: proj30b, composition: proj30b.compositions[0].id, pictureOnly: true,
      });
      const prog30b = comp30b.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w30, height: h30, background: "#000000" },
        quality: "high",
      });
      assert(
        prog30b.document.compositor.evaluators.length === 0,
        `30b-zero-eval: expected 0 new Function evaluators for halation/chromatic/motion-tile/radial-blur/rounding/wipe, got ${prog30b.document.compositor.evaluators.length}`,
      );

      const mp430b = await awaitDelivery(await delivery.start({
        document: "timeline-30b-declarative.svml",
        destination: "exports/30b-declarative.mp4",
        profile: { picture: { width: w30, height: h30, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" } },
      }), "30b-declarative");
      const [f30b0, f30b3, f30b9] = await Promise.all([
        decodeFrameRgb24(mp430b.resource.address, 0),
        decodeFrameRgb24(mp430b.resource.address, 3),
        decodeFrameRgb24(mp430b.resource.address, 9),
      ]);
      const centerF0 = px30(f30b0, w30, 160, 90);
      const centerF3 = px30(f30b3, w30, 160, 90);
      const cornerF0 = px30(f30b0, w30, 84, 14);
      const cornerF3 = px30(f30b3, w30, 84, 14);
      const endPx30b = px30(f30b9, w30, 160, 90);
      const motionMad30b = mad30(f30b0, f30b3);
      assert(
        cornerF0[0] > 120 && cornerF3[0] < 30,
        `30b-rounding-clipRadiusParam: expected red corner at f0 (r=0) and clipped black corner at f3 (r=42), got cornerF0=${JSON.stringify(cornerF0)} cornerF3=${JSON.stringify(cornerF3)} centerF0=${JSON.stringify(centerF0)} centerF3=${JSON.stringify(centerF3)} end=${JSON.stringify(endPx30b)} mad=${motionMad30b.toFixed(2)}`,
      );
      assert(
        endPx30b[2] > 140 && motionMad30b > 3,
        `30b-wipe-and-motion: expected blue incoming clip at f8 and animated change f0->f3, got end=${JSON.stringify(endPx30b)} mad=${motionMad30b.toFixed(2)}`,
      );

      // 30c: Declarative capabilities + dynamic Inspector reconstruction discovery + <val> ref fidelity tracking
      const base30c = createNleProject({ id: "case-30c-capabilities", name: "30c-capabilities", canvas: { width: w30, height: h30 } });
      const proj30c = await writeNle30("timeline-30c-capabilities.svml", snapshotNleProject({
        ...base30c,
        compositions: [{
          ...base30c.compositions[0],
          values: [{
            id: "v-exp-30c",
            track: {
              type: "number",
              keyframes: [{ at: sec(0), value: 0 }, { at: sec(1, 5), value: 2.0 }],
            },
          }],
          picture: {
            ...base30c.compositions[0].picture,
            colorSpace: "linear-srgb",
            tracks: [{
              id: "v-30c",
              kind: "picture",
              enabled: true,
              items: [{
                id: "vid-30c",
                kind: "present",
                source: "media",
                asset: { path: vidAsset30 },
                start: sec(0),
                duration: sec(1, 5),
                enabled: true,
                sourceTime: linearMap(1, 5),
                picture: {
                  frame: fullFrame(w30, h30),
                  processes: [{
                    id: "p-30c-grade",
                    enabled: true,
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    parameters: { grade: { exposure: 0 } },
                    animations: {
                      "grade.exposure": { ref: "v-exp-30c" },
                    },
                  }],
                },
              }],
            }],
          },
        }],
      }));

      const session30c = await openNleStudioProductSession({
        project: host,
        document: "timeline-30c-capabilities.svml",
        frameExecutor: renderRuntime.video,
        delivery,
      });
      let reconOptCount30c = 0;
      try {
        const insp30c = await session30c.observe({ kind: "inspector", item: "vid-30c" });
        const timingSec = insp30c.value.sections.find(s => s.id === "nle-picture-timing");
        const reconField = timingSec?.fields.find(f => f.id === "reconstruction");
        const optValues = (reconField?.options ?? []).map(o => o.value);
        reconOptCount30c = optValues.length;
        assert(
          optValues.includes("@hypit/motion-fine#frame-blend") && optValues.includes("@hypit/motion-fine#optical-flow"),
          `30c-inspector-recon: expected dynamic reconstruction options from installed packages, got ${JSON.stringify(optValues)}`,
        );

        const val30c = await session30c.validate();
        const linWarn30c = (val30c.warnings ?? []).find(w => w.code === "linear-highlight-clipping");
        assert(
          linWarn30c !== undefined && linWarn30c.message.includes("@hypit/color-fine#grade"),
          `30c-val-ref-fidelity: expected linear-highlight-clipping recommending @hypit/color-fine#grade via <val> ref, got ${JSON.stringify(val30c.warnings)}`,
        );
      } finally {
        await session30c.close();
      }

      const c30WallMs = Math.round(performance.now() - c30T0);
      console.log(`  PASS 30-r45-batch4-linear-container-and-declarative-ops | srgbCsc=${srgbCscNodes.length} linCsc=${linearCscNodes.length} halo=(${haloPx30a.join(",")}) | zeroEval=0 mad=${motionMad30b.toFixed(1)} | reconOpts=${reconOptCount30c} | ${(c30WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("30-r45-batch4-linear-container-and-declarative-ops", c30WallMs, {
        frames: 12,
        fps: mp430b.execution.throughputFps ?? 0,
        surf: mp430b.execution.timings?.peakSurfaces ?? 0,
      });
    }

    // -------------------------------------------------------------------------
    // Case 31: R4.5 Closure Invariants — upload-only stage CWD isolation,
    //          declarative staticGain + animatedStages (zero regex / snooping),
    //          passthrough matte (zero no-op rgb-transfer), zero-JS-eval
    //          perspective-flight / bokeh-blur / optical-morph end-to-end GPU
    //          render, and audio-only incremental cache reuse.
    // -------------------------------------------------------------------------
    if (shouldRun("31-r45-closure-invariants")) {
      const c31T0 = performance.now();
      const w31 = 320;
      const h31 = 180;
      const tmp31 = join(workDir, "case31-tmp");
      await mkdir(tmp31, { recursive: true });
      const writeNle31 = async (name, proj) => {
        const canonical = readNleProject(serializeNleProject(proj));
        await writeFile(join(projRoot, name), serializeNleProject(canonical), "utf8");
        return canonical;
      };

      // 31a: Upload-only RenderStage rejects arbitrary GETs (never serves process.cwd()) while accepting POST uploads
      const stageReg31 = createRenderStageRegistry();
      const stageSrv31 = createServer(async (req, res) => {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        const handled = await stageReg31.handle(req, res, parsed);
        if (!handled) res.writeHead(404).end();
      });
      await new Promise((resolveReady, reject) => {
        stageSrv31.once("error", reject);
        stageSrv31.listen(0, "127.0.0.1", () => { stageSrv31.off("error", reject); resolveReady(); });
      });
      try {
        const addr31 = stageSrv31.address();
        const origin31 = `http://127.0.0.1:${addr31.port}`;
        stageReg31.bindOrigin(origin31);
        const uploadTarget31 = join(tmp31, "upload-31a.bin");
        const sink31 = stageReg31.mountUploadSink({ kind: "file", path: uploadTarget31 });
        try {
          const stageBase31 = sink31.uploadUrl.replace(/__hypit_runtime\/.*$/u, "");
          const leakRes = await fetch(`${stageBase31}package.json`);
          assert(
            leakRes.status === 404,
            `31a-upload-sink-isolation: expected 404 for GET package.json on upload-only stage, got ${leakRes.status}`,
          );
          const putRes = await fetch(sink31.uploadUrl, { method: "POST", body: "ok31-upload" });
          assert(putRes.ok, `31a-upload-sink-post: expected 200 on upload chunk POST, got ${putRes.status}`);
        } finally {
          await sink31.close();
        }
        const uploadedText31 = await readFile(uploadTarget31, "utf8");
        assert(uploadedText31 === "ok31-upload", `31a-upload-sink-content: unexpected "${uploadedText31}"`);
      } finally {
        await stageReg31.close();
        await new Promise((resolveClose) => { stageSrv31.close(() => resolveClose()); stageSrv31.closeAllConnections(); });
      }

      // 31b: Declarative staticGain (zero regex), animatedStages (zero data.animated snooping), and audio-only incremental cache reuse
      const wav31 = join(tmp31, "tone-31b.wav");
      const redPng31 = join(tmp31, "red-31.png");
      const bluePng31 = join(tmp31, "blue-31.png");
      await Promise.all([
        ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.4", "-c:a", "pcm_s16le", wav31]),
        ffmpeg(["-f", "lavfi", "-i", "color=c=#e84020:s=160x160:d=0.1", "-frames:v", "1", redPng31]),
        ffmpeg(["-f", "lavfi", "-i", "color=c=#2050e8:s=320x180:d=0.1", "-frames:v", "1", bluePng31]),
      ]);
      const [wavAsset31, redAsset31, blueAsset31] = await Promise.all([
        adopt(wav31, "audio/wav"),
        adopt(redPng31, "image/png"),
        adopt(bluePng31, "image/png"),
      ]);

      const make31bProj = (gainDb, exposureValue, sharpenValue = 0) => {
        const base = createNleProject({ id: "case-31b-declarative", name: "31b-declarative", canvas: { width: w31, height: h31 } });
        return snapshotNleProject({
          ...base,
          compositions: [{
            ...base.compositions[0],
            picture: {
              ...base.compositions[0].picture,
              colorSpace: "srgb",
              tracks: [{
                id: "v-31b",
                kind: "picture",
                enabled: true,
                items: [{
                  id: "card-31b",
                  kind: "present",
                  source: "media",
                  asset: { path: redAsset31 },
                  start: sec(0),
                  duration: sec(12, 30),
                  enabled: true,
                  sourceTime: linearMap(12, 30),
                  picture: {
                    frame: fullFrame(w31, h31),
                    processes: [{
                      id: "p-31b-grade",
                      enabled: true,
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      parameters: { grade: { exposure: exposureValue, ...(sharpenValue === 0 ? {} : { sharpen: sharpenValue }) } },
                      animations: {
                        "grade.exposure": {
                          type: "number",
                          keyframes: [{ at: sec(0), value: exposureValue }, { at: sec(12, 30), value: exposureValue + 0.5 }],
                        },
                      },
                    }],
                  },
                }],
              }],
            },
            audio: {
              ...base.compositions[0].audio,
              tracks: [{
                id: "a-31b",
                kind: "audio",
                enabled: true,
                items: [{
                  id: "aclip-31b",
                  kind: "present",
                  source: "media",
                  asset: { path: wavAsset31 },
                  start: sec(0),
                  duration: sec(12, 30),
                  enabled: true,
                  sourceTime: linearMap(12, 30),
                  gain: 1,
                  processes: [{
                    id: "ap-31b-gain",
                    enabled: true,
                    operator: { package: "@hypit/audio-fine", symbol: "gain" },
                    parameters: { gainDb },
                  }],
                }],
              }],
            },
          }],
        });
      };

      const proj31bA = await writeNle31("timeline-31b.svml", make31bProj(-6, 0));
      const incCache31 = new NleCompilationCache();
      const comp31bA = await prepareNleCompilation({
        host, document: "timeline-31b.svml", snapshot: proj31bA, composition: proj31bA.compositions[0].id, cache: incCache31,
      });
      const prog31bA = comp31bA.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w31, height: h31, background: "#000000" },
        quality: "high",
      });
      const rgbNode31b = Object.values(prog31bA.document.compositor.nodes).find(n => n.kind === "rgb-transfer");
      assert(
        rgbNode31b !== undefined && rgbNode31b.animatedStages?.linear === true && rgbNode31b.animatedStages.correction === false,
        `31b-animatedStages: expected declarative animatedStages.linear=true on rgb-transfer node, got ${JSON.stringify(rgbNode31b)}`,
      );
      const audioProg31bA = comp31bA.compileAudio();
      assert(
        audioProg31bA !== undefined && Object.values(audioProg31bA.nodes).some(
          n => n.kind === "process" && typeof n.program.staticGain === "number" && Math.abs(n.program.staticGain - (10 ** (-6 / 20))) < 1e-4,
        ),
        `31b-staticGain-ir: expected declarative staticGain on compiled AudioFilterProgram, got ${JSON.stringify(audioProg31bA?.nodes)}`,
      );

      // Edit ONLY audio gainDb (-6 -> -12) and confirm picture compilation diff is completely empty while audio staticGain updates
      const proj31bB = readNleProject(serializeNleProject(make31bProj(-12, 0)));
      const comp31bB = await prepareNleCompilation({
        host, document: "timeline-31b.svml", snapshot: proj31bB, composition: proj31bB.compositions[0].id, cache: incCache31,
      });
      const prog31bB = comp31bB.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w31, height: h31, background: "#000000" },
        quality: "high",
      });
      const toState31 = (prog) => ({
        frameCount: prog.frameCount, frameRate: prog.frameRate, canvas: prog.canvas, document: prog.document, sources: [],
      });
      const picDiff31 = diffPictureProgramState(toState31(prog31bA), toState31(prog31bB), 1, 2);
      assert(
        picDiff31.document.compositor === undefined && picDiff31.transfers.changes.length === 0,
        `31b-audio-only-pic-cache: expected zero picture diff after audio-only edit, got ${JSON.stringify(picDiff31)}`,
      );

      // Verify Studio WebAudio plan uses staticGain AND Tier-0 live override reads animatedStages directly
      const session31b = await openNleStudioProductSession({
        project: host,
        document: "timeline-31b.svml",
        frameExecutor: renderRuntime.video,
        delivery,
      });
      let staticGainCue31 = 0;
      try {
        const obs31b = await session31b.observe({ kind: "preview" });
        const gen31b = obs31b.value.programme?.generation;
        assert(typeof gen31b === "string", "31b-session: missing programme generation");
        const plan31b = await session31b.programme.audioPlan(gen31b, new AbortController().signal);
        staticGainCue31 = plan31b.kind === "webaudio" ? (plan31b.cues[0]?.gain ?? 0) : 0;
        assert(
          plan31b.kind === "webaudio" && Math.abs(staticGainCue31 - (10 ** (-6 / 20))) < 1e-3,
          `31b-webaudio-staticGain: expected webaudio cue with gain~0.501, got ${JSON.stringify(plan31b)}`,
        );
        const st31b = await session31b.programme.state(gen31b, 0);
        session31b.programme.installed(gen31b, st31b.presentation.window);
        const edited31bAnimatedLinear = readNleProject(serializeNleProject(make31bProj(-6, 1.25, 0)));
        const live31bBlocked = session31b.programme.tryLiveOverrides(
          edited31bAnimatedLinear,
          edited31bAnimatedLinear.compositions[0].id,
          [{ kind: "inspector.edit", item: "card-31b", section: "effects", field: "grade.exposure", value: 1.25 }],
        );
        assert(
          live31bBlocked === undefined,
          `31b-tier0-animatedStages-guard: expected animated linear stage edit to block Tier-0 override, got ${JSON.stringify(live31bBlocked)}`,
        );
        const edited31bDetail = readNleProject(serializeNleProject(make31bProj(-6, 0, 0.45)));
        const live31bDetail = session31b.programme.tryLiveOverrides(
          edited31bDetail,
          edited31bDetail.compositions[0].id,
          [{ kind: "inspector.edit", item: "card-31b", section: "effects", field: "grade.sharpen", value: 0.45 }],
        );
        assert(
          live31bDetail !== undefined && live31bDetail.overrides.length === 1 && live31bDetail.overrides[0].kind === "rgb-transfer",
          `31b-tier0-animatedStages-detail: expected non-animated detail stage edit to produce live rgb-transfer override, got ${JSON.stringify(live31bDetail)}`,
        );
      } finally {
        await session31b.close();
      }

      // 31c: Zero-`new Function` perspective-flight + wipe + linear bokeh-blur + linear optical-morph + passthrough media-matte
      const base31c = createNleProject({ id: "case-31c-motion", name: "31c-motion", canvas: { width: w31, height: h31 } });
      const proj31c = await writeNle31("timeline-31c-motion.svml", snapshotNleProject({
        ...base31c,
        compositions: [{
          ...base31c.compositions[0],
          picture: {
            ...base31c.compositions[0].picture,
            colorSpace: "srgb",
            tracks: [{
              id: "v-31c",
              kind: "picture",
              enabled: true,
              items: [
                {
                  id: "fly-31c",
                  kind: "present",
                  source: "media",
                  asset: { path: redAsset31 },
                  start: sec(0),
                  duration: sec(8, 30),
                  enabled: true,
                  sourceTime: linearMap(8, 30),
                  picture: {
                    frame: { width: 140, height: 140, fit: "fill" },
                    transform: { x: 90, y: 20 },
                    processes: [
                      {
                        id: "p-31c-matte-noop",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "media-matte" },
                        parameters: { channel: "luma", invert: false, feather: 0, opacity: 100 },
                      },
                      {
                        id: "p-31c-flight",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "perspective-flight" },
                        parameters: {
                          perspective: 900,
                          origin: [50, 50],
                          easing: "linear",
                          from: { offset: [-60, 0], z: -300, rotateX: 0, rotateY: 40, rotateZ: 0, scale: 80 },
                          to: { offset: [0, 0], z: 0, rotateX: 0, rotateY: 0, rotateZ: 0, scale: 100 },
                        },
                      },
                      {
                        id: "p-31c-bokeh",
                        enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "bokeh-blur" },
                        parameters: { radius: 8, highlightBoost: 0.4, focusDepth: 0.5, dofRange: 0.25 },
                      },
                    ],
                  },
                },
                {
                  id: "in-31c",
                  kind: "present",
                  source: "media",
                  asset: { path: blueAsset31 },
                  start: sec(8, 30),
                  duration: sec(6, 30),
                  enabled: true,
                  sourceTime: linearMap(6, 30),
                  picture: { frame: fullFrame(w31, h31) },
                },
              ],
            }],
            transitions: [{
              id: "tr-31c-morph",
              outgoing: "fly-31c",
              incoming: "in-31c",
              duration: sec(4, 30),
              operator: { package: "@hypit/motion-fine", symbol: "optical-morph" },
              parameters: { warpStrength: 100, easing: "linear" },
            }],
          },
        }],
      }));

      const comp31c = await prepareNleCompilation({
        host, document: "timeline-31c-motion.svml", snapshot: proj31c, composition: proj31c.compositions[0].id, pictureOnly: true,
      });
      const prog31c = comp31c.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: w31, height: h31, background: "#000000" },
        quality: "high",
      });
      assert(
        prog31c.document.compositor.evaluators.length === 0,
        `31c-zero-eval: expected 0 JS evaluators across perspective-flight/bokeh-blur/optical-morph/media-matte, got ${prog31c.document.compositor.evaluators.length}`,
      );
      const noopRgbNodes31c = Object.values(prog31c.document.compositor.nodes).filter(n => n.kind === "rgb-transfer");
      assert(
        noopRgbNodes31c.length === 0,
        `31c-passthrough-matte: expected 0 no-op rgb-transfer nodes for unbound media-matte, got ${noopRgbNodes31c.length}`,
      );

      const mp431c = await awaitDelivery(await delivery.start({
        document: "timeline-31c-motion.svml",
        destination: "exports/31c-closure.mp4",
        profile: { picture: { width: w31, height: h31, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high" } },
      }), "31c-closure");
      const [f31c0, f31c5, f31c11] = await Promise.all([
        decodeFrameRgb24(mp431c.resource.address, 0),
        decodeFrameRgb24(mp431c.resource.address, 5),
        decodeFrameRgb24(mp431c.resource.address, 11),
      ]);
      const motionMad31c = meanAbsRgbDiff(f31c0, f31c5);
      const endCenter31c = [f31c11[(90 * w31 + 160) * 3], f31c11[(90 * w31 + 160) * 3 + 1], f31c11[(90 * w31 + 160) * 3 + 2]];
      assert(
        motionMad31c > 2 && endCenter31c[2] > 140,
        `31c-render-motion: expected animated perspective-flight+bokeh+optical-morph motion and blue end frame, got mad=${motionMad31c.toFixed(2)} end=${JSON.stringify(endCenter31c)}`,
      );

      const c31WallMs = Math.round(performance.now() - c31T0);
      console.log(`  PASS 31-r45-closure-invariants | uploadSink404=ok | staticGain=${staticGainCue31.toFixed(3)} animatedStages=ok picDiff=0 | zeroEval=0 passthroughMatte=0 mad=${motionMad31c.toFixed(1)} | ${(c31WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("31-r45-closure-invariants", c31WallMs, {
        frames: 14,
        fps: mp431c.execution.throughputFps ?? 0,
        surf: mp431c.execution.timings?.peakSurfaces ?? 0,
      });
    }

    // -------------------------------------------------------------------------
    // Case 32: M1c Unified Pack / Shelf / Two-Layer Parameter Tree / Asset Protocol
    //          32a: Atomic `<parameter-record group="grade">` hosting parameters + `<asset-input name="lut">`,
    //               SVML roundtrip, mutual-exclusivity rejection, and real GPU 3D LUT pixel verification
    //          32b: Pure-local `packs.adopt` (`PackNotInstalledError` + `defaultAsset` companion closure),
    //               `component.materialize` auto-binding `defaultAsset`, `ctx.assets` rendering,
    //               and Inspector atomic `font-stack` (`{ assets, families }`) edit
    //          32c: NLE-owned `GET /sessions/:handle/api/shelf` (`hypit.shelf.v1`, 71 core cards, audio DSP in `audio` tab),
    //               HTTP 409 `pack-not-installed` with `missingPackIds`, and pure-local AST `newProjectFromPack`
    // -------------------------------------------------------------------------
    if (shouldRun("32-m1c-unified-pack-shelf-asset-protocol")) {
      const c32T0 = performance.now();
      const w32 = 160;
      const h32 = 90;
      const tmp32 = join(workDir, "case32-tmp");
      await mkdir(tmp32, { recursive: true });
      const px32 = (rgb, x, y) => {
        const idx = (y * w32 + x) * 3;
        return [rgb[idx], rgb[idx + 1], rgb[idx + 2]];
      };

      // 32a: Atomic `<parameter-record group="grade">` hosting BOTH parameters + `<asset-input name="lut">`
      const redPng32 = join(tmp32, "red-32.png");
      await ffmpeg(["-f", "lavfi", "-i", `color=c=#ee2020:s=${w32}x${h32}:d=0.1`, "-frames:v", "1", redPng32]);
      const redAsset32 = await adopt(redPng32, "image/png");
      const cubePath32 = join(tmp32, "swap-rb-32.cube");
      await writeFile(cubePath32, [
        'TITLE "Swap RB 32"',
        "LUT_3D_SIZE 2",
        "0.0 0.0 0.0",
        "0.0 0.0 1.0",
        "0.0 1.0 0.0",
        "0.0 1.0 1.0",
        "1.0 0.0 0.0",
        "1.0 0.0 1.0",
        "1.0 1.0 0.0",
        "1.0 1.0 1.0",
        "",
      ].join("\n"), "utf8");
      const adoptedLut32 = await host.assets.adoptFile({
        sourcePath: cubePath32,
        targetPath: "assets/luts/swap-rb-32.cube",
        mediaType: "text/plain",
        overwrite: true,
      });

      const base32a = createNleProject({ id: "case-32a-param-record-lut", name: "32a-param-record-lut", canvas: { width: w32, height: h32 } });
      const proj32a = {
        ...base32a,
        parameterRecords: [{
          id: "rec-grade-32",
          name: "RB Swap Look",
          target: "operator",
          component: { package: "@hypit/color-fine", symbol: "grade" },
          group: "grade",
          parameters: { lut: { amount: 1 } },
          assets: { lut: adoptedLut32.reference },
        }],
        compositions: [{
          ...base32a.compositions[0],
          picture: {
            ...base32a.compositions[0].picture,
            tracks: [{
              id: "v-32a", kind: "picture", enabled: true,
              items: [{
                ...mediaItem("clip-32a", redAsset32, sec(0), sec(1, 10), { width: w32, height: h32 }),
                picture: {
                  frame: fullFrame(w32, h32),
                  processes: [{
                    id: "p-32a-grade",
                    enabled: true,
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    parameters: {},
                    parameterRefs: ["rec-grade-32"],
                  }],
                },
              }],
            }],
          },
        }],
      };
      const svml32a = serializeNleProject(proj32a);
      assert(
        svml32a.includes('<parameter-record ') && svml32a.includes('<asset-input name="lut" path="assets/luts/swap-rb-32.cube" />'),
        `32a-svml: expected <parameter-record> with <asset-input name="lut"> in SVML, got:\n${svml32a}`,
      );
      const parsed32a = readNleProject(svml32a);
      assert(
        parsed32a.parameterRecords?.[0]?.group === "grade"
        && parsed32a.parameterRecords?.[0]?.assets?.lut?.path === "assets/luts/swap-rb-32.cube",
        `32a-roundtrip: parameter-record assets lost in SVML roundtrip: ${JSON.stringify(parsed32a.parameterRecords)}`,
      );

      // Mutual-exclusivity checks: process referencing `rec-grade-32` must reject local `grade.*` params, assets, or animations!
      const assertConflict32 = (mutate, label) => {
        const bad = structuredClone(parsed32a);
        mutate(bad.compositions[0].picture.tracks[0].items[0].picture.processes[0]);
        let threw = false;
        try {
          readNleProject(serializeNleProject(bad));
        } catch {
          threw = true;
        }
        assert(threw, `32a-mutex(${label}): expected mutual-exclusivity conflict to throw!`);
      };
      assertConflict32(proc => { proc.parameters = { grade: { exposure: 0.5 } }; }, "parameters.grade");
      assertConflict32(proc => { proc.assets = { "grade.lut": adoptedLut32.reference }; }, "assets.grade.lut");
      assertConflict32(proc => {
        proc.animations = { "grade.exposure": { type: "number", keyframes: [{ at: sec(0), value: 0 }, { at: sec(1, 10), value: 1 }] } };
      }, "animations.grade.exposure");

      await writeFile(join(projRoot, "timeline-32a-lut.svml"), svml32a, "utf8");
      const png32a = await awaitDelivery(await delivery.start({
        document: "timeline-32a-lut.svml",
        destination: "exports/32a-lut.png",
        profile: { picture: { width: w32, height: h32, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
      }), "32a-lut");
      const rgb32a = await decodeFrameRgb24(png32a.resource.address, 0);
      const center32a = px32(rgb32a, 80, 45);
      assert(
        center32a[2] > 180 && center32a[0] < 60,
        `32a-lut-gpu: expected RB-swapped blue pixel from <parameter-record> LUT, got rgb(${center32a.join(",")})`,
      );

      // 32b: Pure-local `packs.adopt` (`PackNotInstalledError` + `defaultAsset` companion closure)
      //      + `materialize` auto-binding `defaultAsset` + `ctx.assets` rendering + Inspector atomic `font-stack`
      let missingPackErr32;
      try {
        await app.packs.adopt({
          project: host,
          items: [{ kind: "component", packId: "my.missing-32", slug: "ghost" }],
        });
      } catch (err) {
        missingPackErr32 = err;
      }
      assert(
        missingPackErr32 instanceof PackNotInstalledError
        && JSON.stringify(missingPackErr32.missingPackIds) === JSON.stringify(["my.missing-32"]),
        `32b-not-installed: expected PackNotInstalledError(["my.missing-32"]), got ${String(missingPackErr32)}`,
      );

      const demoPackDir32 = join(tmp32, "my.m1c-demo");
      await mkdir(join(demoPackDir32, "assets", "swatches"), { recursive: true });
      await mkdir(join(demoPackDir32, "components", "swatch-kit"), { recursive: true });
      await writeFile(join(demoPackDir32, "pack.json"), JSON.stringify({
        format: "hypit.pack.v1",
        id: "my.m1c-demo",
        version: "1.0.0",
        title: "M1c Demo Pack",
      }, null, 2), "utf8");
      await writeFile(join(demoPackDir32, "assets", "swatches", "lime.json"), JSON.stringify({ color: "#20ee40" }), "utf8");
      await writeFile(join(demoPackDir32, "components", "swatch-kit", "scene.ts"), [
        "export default function setup(canvas: HTMLCanvasElement, data: { color: string }) {",
        '  const ctx = canvas.getContext("2d")!;',
        "  return () => {",
        "    ctx.fillStyle = data.color;",
        "    ctx.fillRect(0, 0, canvas.width, canvas.height);",
        "  };",
        "}",
      ].join("\n"), "utf8");
      await writeFile(join(demoPackDir32, "components", "swatch-kit", "index.ts"), [
        'import { defineComponent, p } from "@hypit/sdk";',
        "export default defineComponent({",
        '  id: "swatch-card",',
        '  title: "Swatch Card",',
        '  timeline: "card",',
        '  sourceTime: () => ({ kind: "timed" }),',
        "  props: {",
        '    swatch: p.asset({ label: "Swatch", kinds: ["data"], required: true, defaultAsset: "swatches/lime.json" }),',
        "  },",
        "  render: ({ assets, clientModule }) => {",
        "    const client = clientModule();",
        "    const parsed = JSON.parse(assets.swatch.readText());",
        "    const color = typeof parsed.color === 'string' ? parsed.color : '#ff00ff';",
        "    return {",
        `      region: { x: 0, y: 0, width: ${w32}, height: ${h32} },`,
        "      visual: {",
        '        kind: "canvas",',
        '        temporal: { mode: "static" },',
        "        dependencies: [client.dependency],",
        "        data: { color },",
        "        prepare: client.prepare,",
        "        setup: client.setup,",
        "      },",
        "    };",
        "  },",
        "});",
      ].join("\n"), "utf8");
      // Also author a Pack `timeline.svml` referencing an uninstalled external Pack to verify AST `newProjectFromPack` guard.
      const starterMissingBase = createNleProject({ id: "starter-32", name: "Starter 32", canvas: { width: w32, height: h32 } });
      await writeFile(join(demoPackDir32, "timeline.svml"), serializeNleProject({
        ...starterMissingBase,
        compositions: [{
          ...starterMissingBase.compositions[0],
          picture: {
            ...starterMissingBase.compositions[0].picture,
            tracks: [{
              id: "v-ext", kind: "picture", enabled: true,
              items: [{
                id: "ext-comp", kind: "present", source: "component",
                component: { package: "@my.missing-dep/widget", symbol: "widget" },
                start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                parameters: {},
                picture: { frame: fullFrame(w32, h32) },
              }],
            }],
          },
        }],
      }), "utf8");

      await app.packs.link(demoPackDir32);
      try {
        const adopted32 = await app.packs.adopt({
          project: host,
          items: [{ kind: "component", packId: "my.m1c-demo", slug: "swatch-kit" }],
        });
        assert(
          adopted32.components.some(c => c.package === "@my.m1c-demo/swatch-kit")
          && adopted32.assets.some(a =>
            a.adoptedPath === "assets/packs/my.m1c-demo/swatches/lime.json"
            && a.companionOf === "@my.m1c-demo/swatch-kit"),
          `32b-companion-closure: expected automatic defaultAsset companion adoption, got ${JSON.stringify(adopted32)}`,
        );

        const base32b = createNleProject({ id: "case-32b-default-asset", name: "32b-default-asset", canvas: { width: w32, height: h32 } });
        const doc32b = "timeline-32b-default-asset.svml";
        await writeFile(join(projRoot, doc32b), serializeNleProject(base32b), "utf8");
        const session32b = await openNleStudioProductSession({
          project: host,
          document: doc32b,
          frameExecutor: renderRuntime.video,
          delivery,
        });
        try {
          const open32b = await session32b.observe({ kind: "open" });
          const compId32b = open32b.value.timeline.scene.composition;
          const matReceipt = await session32b.operate({
            kind: "component.materialize",
            composition: compId32b,
            expectedRevision: open32b.value.status.revision,
            package: "@my.m1c-demo/swatch-kit",
            offering: "swatch-card",
            at: sec(0),
            duration: sec(1, 10),
          });
          const matItemId = matReceipt.result?.item;
          assert(typeof matItemId === "string", `32b-materialize: missing created item id: ${JSON.stringify(matReceipt)}`);
          const docAfterMat = readNleProject(await readFile(join(projRoot, doc32b), "utf8"));
          const matItem = docAfterMat.compositions[0].picture.tracks.flatMap(t => t.items).find(i => i.id === matItemId);
          assert(
            matItem?.assets?.swatch?.path === "assets/packs/my.m1c-demo/swatches/lime.json",
            `32b-defaultAsset-bind: expected auto-bound defaultAsset, got ${JSON.stringify(matItem?.assets)}`,
          );

          // Render the materialized swatch-card and assert vivid lime green pixels from `ctx.assets.swatch.readText()`!
          const png32b = await awaitDelivery(await delivery.start({
            document: doc32b,
            destination: "exports/32b-swatch.png",
            profile: { picture: { width: w32, height: h32, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "32b-swatch");
          const rgb32b = await decodeFrameRgb24(png32b.resource.address, 0);
          const center32b = px32(rgb32b, 80, 45);
          assert(
            center32b[1] > 180 && center32b[0] < 80,
            `32b-ctx-assets-render: expected lime green from ctx.assets.swatch, got rgb(${center32b.join(",")})`,
          );

          // Test Inspector atomic `font-stack` edit (`{ assets, families }`) on `@hypit/text-fine#fine`!
          const dummyFont32 = join(tmp32, "test-32.woff2");
          await writeFile(dummyFont32, Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]));
          const adoptedFont32 = await host.assets.adoptFile({
            sourcePath: dummyFont32,
            targetPath: "assets/fonts/test-32.woff2",
            mediaType: "font/woff2",
            overwrite: true,
          });
          assert(adoptedFont32.kind === "font", `32b-font-kind: expected font kind, got ${adoptedFont32.kind}`);

          const textReceipt = await session32b.operate({
            kind: "component.materialize",
            composition: compId32b,
            expectedRevision: matReceipt.status.revision,
            package: "@hypit/text-fine",
            offering: "text",
            at: sec(0),
            duration: sec(1, 10),
          });
          const textItemId = textReceipt.result?.item;
          const textInsp = await session32b.observe({ kind: "inspector", item: textItemId });
          const fontSection = textInsp.value.sections.find(s => s.fields.some(f => f.control === "font-stack"));
          const fontField = fontSection?.fields.find(f => f.control === "font-stack");
          assert(
            fontSection !== undefined && fontField !== undefined && fontField.fontAssetSlot === "style.font",
            `32b-font-inspector: expected font-stack field with fontAssetSlot="style.font", got ${JSON.stringify(fontField)}`,
          );
          await session32b.command({
            kind: "inspector.edit",
            composition: compId32b,
            expectedRevision: textReceipt.status.revision,
            item: textItemId,
            section: fontSection.id,
            field: fontField.id,
            value: { assets: ["assets/fonts/test-32.woff2"], families: ["sans-serif"] },
          });
          const docAfterFont = readNleProject(await readFile(join(projRoot, doc32b), "utf8"));
          const textItemAfter = docAfterFont.compositions[0].picture.tracks.flatMap(t => t.items).find(i => i.id === textItemId);
          assert(
            textItemAfter?.assets?.["style.font"]?.path === "assets/fonts/test-32.woff2"
            && JSON.stringify(textItemAfter?.parameters?.style?.typography?.fonts) === JSON.stringify(["sans-serif"]),
            `32b-atomic-font-edit: expected atomic style.font asset + pure system families, got assets=${JSON.stringify(textItemAfter?.assets)} fonts=${JSON.stringify(textItemAfter?.parameters?.style?.typography?.fonts)}`,
          );
        } finally {
          await session32b.close();
        }

        // 32c: NLE-owned `GET /sessions/:handle/api/shelf` (`hypit.shelf.v1`, 71 core cards) + HTTP 409 `pack-not-installed` + AST `newProjectFromPack`
        const srv32 = openNodeHypitApplicationServer({
          application: app,
          port: 0,
          requireAuth: false,
        });
        try {
          const addr32 = await srv32.listen();
          const authHeaders32 = { authorization: `Bearer ${addr32.token}` };
          const globalShelfRes = await fetch(`${addr32.origin}/api/shelf`, { headers: authHeaders32 });
          assert(globalShelfRes.status === 404, `32c-no-global-shelf: expected 404 on erased /api/shelf, got ${globalShelfRes.status}`);

          const nleSession32 = await app.attachSemanticProductSession({
            surfaceId: "verify-32c",
            projectId: reg.id,
            product: "hypit.nle-studio",
            document: "timeline.svml",
          });
          let shelfJson;
          try {
            const shelfRes = await fetch(`${addr32.origin}/sessions/${encodeURIComponent(nleSession32.handle)}/api/shelf`, { headers: authHeaders32 });
            assert(shelfRes.status === 200, `32c-shelf-http: expected 200, got ${shelfRes.status}`);
            shelfJson = await shelfRes.json();
          } finally {
            await app.closeProduct(nleSession32.handle);
          }
          const audioDspCards = shelfJson.cards.filter(c => c.category === "audio" && c.kind === "process");
          const effectAudioCards = shelfJson.cards.filter(c => c.category === "effect" && c.runtime?.medium === "audio");
          assert(
            shelfJson.format === "hypit.shelf.v1"
            && shelfJson.cards.length === 71
            && audioDspCards.length === 33
            && effectAudioCards.length === 0
            && shelfJson.cards.every(c => c.ready === true && (c.kind === "asset" || c.runtime !== undefined)),
            `32c-shelf-contract: unexpected shelf payload (format=${shelfJson.format}, total=${shelfJson.cards.length}, audioDsp=${audioDspCards.length}, effectAudio=${effectAudioCards.length})`,
          );

          const adoptMissingRes = await fetch(`${addr32.origin}/api/packs/adopt`, {
            method: "POST",
            headers: { ...authHeaders32, "content-type": "application/json" },
            body: JSON.stringify({
              projectId: reg.id,
              items: [{ kind: "component", packId: "my.missing-32", slug: "ghost" }],
            }),
          });
          const adoptMissingJson = await adoptMissingRes.json();
          assert(
            adoptMissingRes.status === 409
            && adoptMissingJson.code === "pack-not-installed"
            && JSON.stringify(adoptMissingJson.missingPackIds) === JSON.stringify(["my.missing-32"]),
            `32c-http-409: expected 409 pack-not-installed, got status=${adoptMissingRes.status} body=${JSON.stringify(adoptMissingJson)}`,
          );

          // 32c-archetypes: Verify 3-archetype Shelf preview validation (visual first-frame, audio waveform, component cover).
          const { parseShelfSnapshot } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/node-adapter.js")).href);
          const parsed32Archetypes = parseShelfSnapshot({
            format: "hypit.shelf.v1",
            cards: [
              {
                id: "vis-1", packId: "my.demo", kind: "asset", category: "asset",
                asset: "clips/intro.mp4", assetKind: "video", title: "Intro",
                preview: { poster: "https://cdn.hypit.ai/objects/blobs/a.webp" },
              },
              {
                id: "aud-1", packId: "my.demo", kind: "asset", category: "audio",
                asset: "sfx/whoosh.wav", assetKind: "audio", title: "Whoosh", durationSeconds: 1.2,
                preview: { waveform: [0.1, 0.4, 0.95, 0.6, 0.2] },
              },
            ],
          }, undefined, { strict: true });
          assert(
            parsed32Archetypes.cards.length === 2
            && parsed32Archetypes.cards[1].preview?.waveform?.length === 5,
            `32c-archetypes: expected parsed visual+audio waveform cards, got ${JSON.stringify(parsed32Archetypes.cards)}`,
          );
          let rejectedAudioPoster = false;
          try {
            parseShelfSnapshot({
              format: "hypit.shelf.v1",
              cards: [{
                id: "bad-aud", packId: "my.demo", kind: "asset", category: "audio",
                asset: "sfx/whoosh.wav", assetKind: "audio", title: "Bad",
                preview: { poster: "https://cdn.hypit.ai/bad.png" },
              }],
            }, undefined, { strict: true });
          } catch {
            rejectedAudioPoster = true;
          }
          let rejectedVisualWaveform = false;
          try {
            parseShelfSnapshot({
              format: "hypit.shelf.v1",
              cards: [{
                id: "bad-vis", packId: "my.demo", kind: "asset", category: "asset",
                asset: "clips/intro.mp4", assetKind: "video", title: "Bad",
                preview: { waveform: [0.5] },
              }],
            }, undefined, { strict: true });
          } catch {
            rejectedVisualWaveform = true;
          }
          assert(rejectedAudioPoster && rejectedVisualWaveform,
            `32c-archetypes: expected strict preview archetype rejection (audioPoster=${rejectedAudioPoster}, visualWaveform=${rejectedVisualWaveform})`);
        } finally {
          await srv32.close();
        }

        // Pure-local AST `newProjectFromPack` must throw `PackNotInstalledError(["my.missing-dep"])` BEFORE creating destination!
        const missingDest32 = join(tmp32, "should-not-exist-proj");
        let newProjErr32;
        try {
          await app.packs.newProjectFromPack({ packId: "my.m1c-demo", destinationDir: missingDest32 });
        } catch (err) {
          newProjErr32 = err;
        }
        const destCreated32 = await stat(missingDest32).then(() => true, () => false);
        assert(
          newProjErr32 instanceof PackNotInstalledError
          && JSON.stringify(newProjErr32.missingPackIds) === JSON.stringify(["my.missing-dep"])
          && !destCreated32,
          `32c-new-project-ast: expected PackNotInstalledError(["my.missing-dep"]) without creating destination, got err=${String(newProjErr32)} destCreated=${destCreated32}`,
        );
      } finally {
        await app.packs.unlink("my.m1c-demo").catch(() => undefined);
        await rm(join(projRoot, "components", "packs", "my.m1c-demo"), { recursive: true, force: true }).catch(() => undefined);
        await rm(join(projRoot, "assets", "packs", "my.m1c-demo"), { recursive: true, force: true }).catch(() => undefined);
        await rm(join(projRoot, "assets", "luts", "swap-rb-32.cube"), { force: true }).catch(() => undefined);
        await rm(join(projRoot, "assets", "fonts", "test-32.woff2"), { force: true }).catch(() => undefined);
        await rm(join(projRoot, "timeline-32a-lut.svml"), { force: true }).catch(() => undefined);
        await rm(join(projRoot, "timeline-32b-default-asset.svml"), { force: true }).catch(() => undefined);
        await host.components.refresh();
        await host.assets.refresh();
      }

      const c32WallMs = Math.round(performance.now() - c32T0);
      console.log(`  PASS 32-m1c-unified-pack-shelf-asset-protocol | paramRecordLut=(${center32a.join(",")}) | companion+defaultAsset+fontStack=ok | shelf(71, audioDsp=33)+409+ast=ok | ${(c32WallMs / 1000).toFixed(2)}s`);
      recordCaseResult("32-m1c-unified-pack-shelf-asset-protocol", c32WallMs, { frames: 2 });
    }

    // -------------------------------------------------------------------------
    // Case 33: R4.6-A — Color, Non-Color Data Channels, Alpha & Optics Hardening
    //          33a: floatToHalf 3D LUT odd-exponent carry (0.4999 -> ~128, NOT 64)
    //          33b: Port encoding:"data" in linear-srgb shader (srgb & linear-srgb comps) + linear-srgb luma matte
    //          33c: Emissive bloom survival through grade & transparent PNG + bloom density invariance (0.5x vs 1x)
    //          33d: Chromatic dispersion over bright white background (zero opaque dark fringe)
    //          33e: 8-bit Display P3 (smpte432) MP4 single gamut conversion (zero double conversion)
    //          33f: Fused linear-to-srgb(rgb-transfer) HDR exposure recovery (zero pre-gain clipping)
    //          33g: PictureColorTransfer "linear" non-gamma interpretation
    // -------------------------------------------------------------------------
    if (shouldRun("33-r46a-color-data-and-optics-hardening")) {
      const c33T0 = performance.now();
      const w33 = 320;
      const h33 = 180;
      const tmp33 = join(workDir, "case33-tmp");
      await mkdir(tmp33, { recursive: true });
      const pxRgb33 = (rgb, w, x, y) => {
        const o = (y * w + x) * 3;
        return [rgb[o], rgb[o + 1], rgb[o + 2]];
      };
      const pxRgba33 = (rgba, w, x, y) => {
        const o = (y * w + x) * 4;
        return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
      };
      const decodeFrameRgba33 = async (mediaPath) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-hide_banner", "-loglevel", "error",
          "-i", mediaPath,
          "-frames:v", "1",
          "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
        ], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
        return new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength);
      };
      const writeNle33 = async (name, proj) => {
        const canonical = readNleProject(serializeNleProject(proj));
        await writeFile(join(projRoot, name), serializeNleProject(canonical), "utf8");
        return canonical;
      };

      const grayPng33 = join(tmp33, "gray-128.png");
      const white80Png33 = join(tmp33, "white-80.png");
      const whiteFullPng33 = join(tmp33, "white-full.png");
      const p3Mp433 = join(tmp33, "p3-8bit.mp4");
      const carryCube33 = join(tmp33, "carry-04999.cube");
      await Promise.all([
        ffmpeg(["-f", "lavfi", "-i", `color=c=#808080:s=${w33}x${h33}:d=0.1`, "-frames:v", "1", grayPng33]),
        ffmpeg(["-f", "lavfi", "-i", "color=c=#ffffff:s=80x80:d=0.1", "-frames:v", "1", white80Png33]),
        ffmpeg(["-f", "lavfi", "-i", `color=c=#ffffff:s=${w33}x${h33}:d=0.1`, "-frames:v", "1", whiteFullPng33]),
        ffmpeg([
          "-f", "lavfi", "-i", `color=c=#80cc80:s=${w33}x${h33}:r=24:d=0.3`,
          "-vf", "format=rgb24,scale=in_range=pc:out_color_matrix=bt709:out_range=tv,setparams=color_primaries=smpte432:color_trc=iec61966-2-1:colorspace=bt709:range=tv",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "6", "-g", "12", "-bf", "0",
          "-colorspace", "bt709", "-color_primaries", "smpte432", "-color_trc", "iec61966-2-1", "-color_range", "tv",
          "-movflags", "+faststart", p3Mp433,
        ]),
        writeFile(carryCube33, [
          'TITLE "FloatToHalf Carry 0.4999"',
          "LUT_3D_SIZE 2",
          ...Array.from({ length: 8 }, () => "0.499900 0.499900 0.499900"),
          "",
        ].join("\n"), "utf8"),
      ]);

      const [grayAsset33, white80Asset33, whiteFullAsset33, p3Asset33, adoptedCarryLut33] = await Promise.all([
        adopt(grayPng33, "image/png"),
        adopt(white80Png33, "image/png"),
        adopt(whiteFullPng33, "image/png"),
        adopt(p3Mp433, "video/mp4"),
        host.assets.adoptFile({
          sourcePath: carryCube33,
          targetPath: "assets/luts/carry-04999-33.cube",
          mediaType: "text/plain",
          overwrite: true,
        }),
      ]);
      // Adopt a second copy of gray-128 reinterpreted with `"linear"` transfer for 33g.
      const grayLinearAsset33 = await adopt(grayPng33, "image/png");
      const cat33g = await host.assets.observe();
      await host.assets.editAsset({
        kind: "asset.reinterpret",
        asset: { path: grayLinearAsset33 },
        expectedGeneration: cat33g.generation,
        patch: { colorPrimaries: "bt709", colorTransfer: "linear", colorMatrix: "rgb", colorRange: "full" },
      }, { assertUnused: async () => {} });

      const r46aCompDir = join(projRoot, "components", "r46a-probes");
      await mkdir(r46aCompDir, { recursive: true });
      try {
        await writeFile(join(r46aCompDir, "index.ts"), [
          'import { defineComponent, definePackage, defineProcess, p } from "@hypit/sdk";',
          "const dataProbeProcess = defineProcess({",
          '  id: "data-port-probe",',
          '  title: "R4.6-A Data Port Probe",',
          '  scopes: ["item"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: {",
          '    depth: p.picture({ label: "Depth Data", required: true, encoding: "data" }),',
          "  },",
          "  render: () => ({",
          "    shader: {",
          '      workingColorSpace: "linear-srgb",',
          '      precision: "rgba16f",',
          "      passes: [{",
          '        id: "probe",',
          '        inputs: { u_signal: "signal", u_depth: "depth" },',
          "        fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let s = textureSampleLevel(u_signal, samp, in.uv, 0.0);",
          "  let d = textureSampleLevel(u_depth, samp, in.uv, 0.0);",
          "  // Red = 1.0 iff non-color data channel stayed near 0.502 (not gamma-warped to 0.216).",
          "  let dataOk = step(0.45, d.r) * step(d.r, 0.55);",
          "  // Green = 1.0 iff color signal channel was linearized (~0.216 from sRGB 0.502).",
          "  let colorOk = step(0.18, s.r) * step(s.r, 0.26);",
          "  return vec4<f32>(dataOk, colorOk, 0.0, 1.0);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
          "const hdrBandsComp = defineComponent({",
          '  id: "hdr-bands",',
          '  title: "R4.6-A HDR Bands",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  render: () => ({",
          `    region: { x: 0, y: 0, width: ${w33}, height: ${h33} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          '        workingColorSpace: "linear-srgb",',
          '        precision: "rgba16f",',
          "        passes: [{",
          '          id: "bands",',
          "          inputs: {},",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let v = select(4.0, 2.0, in.uv.x < 0.5);",
          "  return vec4<f32>(v, v, v, 1.0);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
          "export default definePackage({",
          '  package: "local/r46a-probes",',
          "  entries: [dataProbeProcess, hdrBandsComp],",
          "});",
        ].join("\n"), "utf8");
        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `33-r46a: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);

        // 33a: 3D LUT floatToHalf carry check (0.4999 must land ~128, NOT 64)
        const base33a = createNleProject({ id: "case-33a-lut-carry", name: "33a-lut-carry", canvas: { width: w33, height: h33 } });
        await writeNle33("timeline-33a-lut-carry.svml", {
          ...base33a,
          compositions: [{
            ...base33a.compositions[0],
            picture: {
              ...base33a.compositions[0].picture,
              tracks: [{
                id: "v-33a", kind: "picture", enabled: true,
                items: [{
                  ...mediaItem("clip-33a", whiteFullAsset33, sec(0), sec(1, 10), { width: w33, height: h33 }),
                  picture: {
                    frame: fullFrame(w33, h33),
                    processes: [{
                      id: "p-33a-lut", enabled: true,
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      parameters: { grade: { lut: { amount: 1 } } },
                      assets: { "grade.lut": adoptedCarryLut33.reference },
                    }],
                  },
                }],
              }],
            },
          }],
        });

        // 33b: Port encoding:"data" in sRGB & linear-srgb comps + linear-srgb luma matte
        const make33bDataProj = (colorSpace) => {
          const b = createNleProject({ id: `case-33b-data-${colorSpace}`, name: `33b-${colorSpace}`, canvas: { width: w33, height: h33 } });
          return {
            ...b,
            compositions: [{
              ...b.compositions[0],
              picture: {
                ...b.compositions[0].picture,
                colorSpace,
                tracks: [{
                  id: `v-33b-${colorSpace}`, kind: "picture", enabled: true,
                  items: [{
                    ...mediaItem("clip-33b", grayAsset33, sec(0), sec(1, 10), { width: w33, height: h33 }),
                    picture: {
                      frame: fullFrame(w33, h33),
                      processes: [{
                        id: "p-33b-probe", enabled: true,
                        operator: { package: "local/r46a-probes", symbol: "data-port-probe" },
                        parameters: {},
                        pictureInputs: { depth: { source: "media", asset: { path: grayAsset33 }, sourceTime: linearMap(1, 10) } },
                      }],
                    },
                  }],
                }],
              },
            }],
          };
        };
        const proj33bSrgb = await writeNle33("timeline-33b-data-srgb.svml", make33bDataProj("srgb"));
        const proj33bLin = await writeNle33("timeline-33b-data-linear.svml", make33bDataProj("linear-srgb"));
        const comp33bSrgb = await prepareNleCompilation({
          host, document: "timeline-33b-data-srgb.svml", snapshot: proj33bSrgb, composition: proj33bSrgb.compositions[0].id, pictureOnly: true,
        });
        const prog33bSrgb = comp33bSrgb.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          canvas: { width: w33, height: h33, background: "#000000" },
          quality: "high",
        });
        const probeShader33b = Object.values(prog33bSrgb.document.compositor.nodes).find(n => n.kind === "shader");
        assert(
          probeShader33b !== undefined
          && probeShader33b.inputEncodings?.depth === "data"
          && prog33bSrgb.document.compositor.nodes[probeShader33b.inputs.depth]?.kind !== "color-space-convert"
          && prog33bSrgb.document.compositor.nodes[probeShader33b.inputs.signal]?.kind === "color-space-convert",
          `33b-data-graph: expected encoding:"data" depth port to bypass srgb-to-linear while signal converts, got shader=${JSON.stringify(probeShader33b)}`,
        );

        const base33bMatte = createNleProject({ id: "case-33b-luma-matte", name: "33b-luma-matte", canvas: { width: w33, height: h33 } });
        await writeNle33("timeline-33b-luma-matte.svml", {
          ...base33bMatte,
          compositions: [{
            ...base33bMatte.compositions[0],
            picture: {
              ...base33bMatte.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [{
                id: "v-33b-matte", kind: "picture", enabled: true,
                items: [{
                  ...mediaItem("clip-33b-white", whiteFullAsset33, sec(0), sec(1, 10), { width: w33, height: h33 }),
                  picture: {
                    frame: fullFrame(w33, h33),
                    processes: [{
                      id: "p-33b-matte", enabled: true,
                      operator: { package: "@hypit/motion-fine", symbol: "media-matte" },
                      parameters: { channel: "luma", invert: false, feather: 0, opacity: 100 },
                      pictureInputs: { matte: { source: "media", asset: { path: grayAsset33 }, sourceTime: linearMap(1, 10) } },
                    }],
                  },
                }],
              }],
            },
          }],
        });

        // 33c: Emissive bloom through grade + transparent PNG export + density invariance (0.5x vs 1x)
        const base33c = createNleProject({ id: "case-33c-bloom-emissive", name: "33c-bloom-emissive", canvas: { width: w33, height: h33 } });
        await writeNle33("timeline-33c-bloom-emissive.svml", {
          ...base33c,
          compositions: [{
            ...base33c.compositions[0],
            picture: {
              ...base33c.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [{
                id: "v-33c", kind: "picture", enabled: true,
                items: [{
                  ...mediaItem("card-33c", white80Asset33, sec(0), sec(1, 10), { width: 80, height: 80 }),
                  picture: {
                    frame: { width: 80, height: 80, fit: "fill" },
                    transform: { x: 120, y: 50 },
                    processes: [
                      {
                        id: "p-33c-bloom", enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "bloom" },
                        parameters: { intensity: 1.6, threshold: 0.4, knee: 0.2, radius: 36, tint: "#ffffff" },
                      },
                      {
                        id: "p-33c-grade", enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: { grade: { exposure: 0.8 } },
                      },
                    ],
                  },
                }],
              }],
            },
          }],
        });

        // 33d: Chromatic dispersion on transparent card over bright white background
        const base33d = createNleProject({ id: "case-33d-chromatic-alpha", name: "33d-chromatic-alpha", canvas: { width: w33, height: h33 } });
        await writeNle33("timeline-33d-chromatic-alpha.svml", {
          ...base33d,
          compositions: [{
            ...base33d.compositions[0],
            picture: {
              ...base33d.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [
                {
                  id: "v-33d-bg", kind: "picture", enabled: true,
                  items: [mediaItem("bg-33d", whiteFullAsset33, sec(0), sec(1, 10), { width: w33, height: h33 })],
                },
                {
                  id: "v-33d-fg", kind: "picture", enabled: true,
                  items: [{
                    ...mediaItem("fg-33d", white80Asset33, sec(0), sec(1, 10), { width: 80, height: 80 }),
                    picture: {
                      frame: { width: 80, height: 80, fit: "fill" },
                      transform: { x: 120, y: 50 },
                      processes: [{
                        id: "p-33d-chr", enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "chromatic" },
                        parameters: { offset: 16, angle: 0, intensity: 100 },
                      }],
                    },
                  }],
                },
              ],
            },
          }],
        });

        // 33e: 8-bit Display P3 (smpte432) H.264 MP4 single gamut conversion
        const base33e = createNleProject({ id: "case-33e-p3-8bit", name: "33e-p3-8bit", canvas: { width: w33, height: h33 } });
        await writeNle33("timeline-33e-p3-8bit.svml", {
          ...base33e,
          compositions: [{
            ...base33e.compositions[0],
            picture: {
              ...base33e.compositions[0].picture,
              colorSpace: "srgb",
              tracks: [{
                id: "v-33e", kind: "picture", enabled: true,
                items: [mediaItem("p3-33e", p3Asset33, sec(0), sec(1, 5), { width: w33, height: h33 })],
              }],
            },
          }],
        });

        // 33f: Fused linear-to-srgb(rgb-transfer) HDR exposure recovery (zero pre-gain clipping)
        const base33f = createNleProject({ id: "case-33f-fused-hdr-pull", name: "33f-fused-hdr-pull", canvas: { width: w33, height: h33 } });
        await writeNle33("timeline-33f-fused-hdr-pull.svml", {
          ...base33f,
          compositions: [{
            ...base33f.compositions[0],
            picture: {
              ...base33f.compositions[0].picture,
              colorSpace: "srgb",
              tracks: [{
                id: "v-33f", kind: "picture", enabled: true,
                items: [{
                  id: "hdr-33f", kind: "present", source: "component",
                  component: { package: "local/r46a-probes", symbol: "hdr-bands" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                  parameters: {},
                  picture: {
                    frame: fullFrame(w33, h33),
                    processes: [{
                      id: "p-33f-grade", enabled: true,
                      operator: { package: "@hypit/color-fine", symbol: "grade" },
                      parameters: { grade: { exposure: -2, shadows: 0.05 } },
                    }],
                  },
                }],
              }],
            },
          }],
        });

        // 33g: PictureColorTransfer "linear" non-gamma interpretation
        const base33g = createNleProject({ id: "case-33g-linear-transfer", name: "33g-linear-transfer", canvas: { width: w33, height: h33 } });
        await writeNle33("timeline-33g-linear-transfer.svml", {
          ...base33g,
          compositions: [{
            ...base33g.compositions[0],
            picture: {
              ...base33g.compositions[0].picture,
              colorSpace: "linear-srgb",
              tracks: [{
                id: "v-33g", kind: "picture", enabled: true,
                items: [mediaItem("lin-33g", grayLinearAsset33, sec(0), sec(1, 10), { width: w33, height: h33 })],
              }],
            },
          }],
        });

        const [
          res33a, res33bSrgb, res33bLin, res33bMatte,
          res33cFull, res33cHalf, res33d, res33e, res33f, res33g,
        ] = await Promise.all([
          awaitDelivery(await delivery.start({
            document: "timeline-33a-lut-carry.svml",
            destination: "exports/33a-lut-carry.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "33a-lut-carry"),
          awaitDelivery(await delivery.start({
            document: "timeline-33b-data-srgb.svml",
            destination: "exports/33b-data-srgb.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "33b-data-srgb"),
          awaitDelivery(await delivery.start({
            document: "timeline-33b-data-linear.svml",
            destination: "exports/33b-data-linear.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "33b-data-linear"),
          awaitDelivery(await delivery.start({
            document: "timeline-33b-luma-matte.svml",
            destination: "exports/33b-luma-matte.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "33b-luma-matte"),
          awaitDelivery(await delivery.start({
            document: "timeline-33c-bloom-emissive.svml",
            destination: "exports/33c-bloom-1x.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "transparent", quality: "high", format: "png", frame: 0 } },
          }), "33c-bloom-1x"),
          awaitDelivery(await delivery.start({
            document: "timeline-33c-bloom-emissive.svml",
            destination: "exports/33c-bloom-half.png",
            profile: { picture: { width: w33 / 2, height: h33 / 2, frameRate: { numerator: 30, denominator: 1 }, background: "transparent", quality: "high", format: "png", frame: 0 } },
          }), "33c-bloom-half"),
          awaitDelivery(await delivery.start({
            document: "timeline-33d-chromatic-alpha.svml",
            destination: "exports/33d-chromatic-alpha.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "#ffffff", quality: "high", format: "png", frame: 0 } },
          }), "33d-chromatic-alpha"),
          awaitDelivery(await delivery.start({
            document: "timeline-33e-p3-8bit.svml",
            destination: "exports/33e-p3-8bit.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "33e-p3-8bit"),
          awaitDelivery(await delivery.start({
            document: "timeline-33f-fused-hdr-pull.svml",
            destination: "exports/33f-fused-hdr-pull.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "33f-fused-hdr-pull"),
          awaitDelivery(await delivery.start({
            document: "timeline-33g-linear-transfer.svml",
            destination: "exports/33g-linear-transfer.png",
            profile: { picture: { width: w33, height: h33, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "33g-linear-transfer"),
        ]);

        const [
          rgb33a, rgb33bSrgb, rgb33bLin, rgb33bMatte,
          rgba33cFull, rgba33cHalf, rgb33d, rgb33e, rgb33f, rgb33g,
        ] = await Promise.all([
          decodeFrameRgb24(res33a.resource.address, 0),
          decodeFrameRgb24(res33bSrgb.resource.address, 0),
          decodeFrameRgb24(res33bLin.resource.address, 0),
          decodeFrameRgb24(res33bMatte.resource.address, 0),
          decodeFrameRgba33(res33cFull.resource.address),
          decodeFrameRgba33(res33cHalf.resource.address),
          decodeFrameRgb24(res33d.resource.address, 0),
          decodeFrameRgb24(res33e.resource.address, 0),
          decodeFrameRgb24(res33f.resource.address, 0),
          decodeFrameRgb24(res33g.resource.address, 0),
        ]);

        // 33a: floatToHalf carry (0.4999 -> ~127..128, NOT 64)
        const lutPx33a = pxRgb33(rgb33a, w33, 160, 90);
        assert(
          lutPx33a[0] >= 124 && lutPx33a[0] <= 131,
          `33a-lut-carry: floatToHalf carry dropped! expected ~128, got rgb(${lutPx33a.join(",")})`,
        );

        // 33b: encoding:"data" preserved in both sRGB and linear-srgb comps + linear luma matte uncrushed
        const probeSrgbPx = pxRgb33(rgb33bSrgb, w33, 160, 90);
        const probeLinPx = pxRgb33(rgb33bLin, w33, 160, 90);
        const mattePx33b = pxRgb33(rgb33bMatte, w33, 160, 90);
        assert(
          probeSrgbPx[0] > 240 && probeSrgbPx[1] > 240
          && probeLinPx[0] > 240 && probeLinPx[1] > 240,
          `33b-data-port: expected dataOk=255 & colorOk=255 in both comps, got srgb=${JSON.stringify(probeSrgbPx)} lin=${JSON.stringify(probeLinPx)}`,
        );
        assert(
          mattePx33b[0] >= 175 && mattePx33b[0] <= 200,
          `33b-luma-matte: luma matte in linear-srgb comp was gamma-crushed! expected ~188, got rgb(${mattePx33b.join(",")})`,
        );

        // 33c: Emissive bloom survived grade + transparent PNG export, and 0.5x density matches 1x logical radius
        const glowNear1x = pxRgba33(rgba33cFull, w33, 212, 90);
        const glowFar1x = pxRgba33(rgba33cFull, w33, 224, 90);
        const glowFarHalf = pxRgba33(rgba33cHalf, w33 / 2, 112, 45);
        const premulNear1x = (glowNear1x[0] * glowNear1x[3]) / 255;
        const premulFar1x = (glowFar1x[0] * glowFar1x[3]) / 255;
        const premulFarHalf = (glowFarHalf[0] * glowFarHalf[3]) / 255;
        assert(
          glowNear1x[3] > 35 && premulNear1x > 35,
          `33c-emissive-alpha: bloom glow was erased by grade or transparent PNG pack! rgba(${glowNear1x.join(",")})`,
        );
        assert(
          Math.abs(premulFar1x - premulFarHalf) < 25,
          `33c-bloom-density: bloom radius drifted between 1x and 0.5x density! 1x=${premulFar1x.toFixed(1)} vs 0.5x=${premulFarHalf.toFixed(1)}`,
        );

        // 33d: Chromatic over white background has zero opaque dark fringe
        const chrFringeL = pxRgb33(rgb33d, w33, 114, 90);
        const chrFringeR = pxRgb33(rgb33d, w33, 206, 90);
        assert(
          Math.min(...chrFringeL) > 165 && Math.min(...chrFringeR) > 165,
          `33d-chromatic-fringe: opaque dark fringe detected over white! L=${JSON.stringify(chrFringeL)} R=${JSON.stringify(chrFringeR)}`,
        );

        // 33e: 8-bit Display P3 H.264 single gamut conversion (R ~99, NOT double-converted ~32 or unconverted ~128)
        const p3Px33e = pxRgb33(rgb33e, w33, 160, 90);
        assert(
          p3Px33e[0] >= 84 && p3Px33e[0] <= 114 && p3Px33e[1] >= 195 && p3Px33e[1] <= 218,
          `33e-p3-single-cst: expected single P3->Rec.709 (~99,207,118), got rgb(${p3Px33e.join(",")})`,
        );

        // 33f: Fused linear-to-srgb(rgb-transfer) recovers HDR >1.0 under -2 EV pull-down
        const left33f = pxRgb33(rgb33f, w33, 80, 90);
        const right33f = pxRgb33(rgb33f, w33, 240, 90);
        const fused33f = res33f.execution.timings?.fusedColorTransferPasses ?? 0;
        assert(
          fused33f >= 1 && left33f[0] >= 170 && left33f[0] <= 210 && right33f[0] >= 240 && (right33f[0] - left33f[0]) > 40,
          `33f-fused-hdr-pull: fused CSC+grade clipped HDR before exposure pull! fused=${fused33f} L=${JSON.stringify(left33f)} R=${JSON.stringify(right33f)}`,
        );

        // 33g: "linear" transfer interprets raw 128 (~0.502) as linear 0.502 -> display sRGB ~188 (not sRGB 128)
        const linPx33g = pxRgb33(rgb33g, w33, 160, 90);
        assert(
          linPx33g[0] >= 175 && linPx33g[0] <= 200,
          `33g-linear-transfer: expected linear 0.502 -> display ~188, got rgb(${linPx33g.join(",")})`,
        );

        const c33WallMs = Math.round(performance.now() - c33T0);
        console.log(`  PASS 33-r46a-color-data-and-optics-hardening | lut=${lutPx33a[0]} | data=${probeSrgbPx[0]}/${probeLinPx[0]} matte=${mattePx33b[0]} | bloom1x/0.5x=${premulFar1x.toFixed(0)}/${premulFarHalf.toFixed(0)} | chrMin=${Math.min(...chrFringeL, ...chrFringeR)} | p3=(${p3Px33e.join(",")}) | fusedHdr=${left33f[0]}/${right33f[0]} | lin=${linPx33g[0]} | ${(c33WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("33-r46a-color-data-and-optics-hardening", c33WallMs, { frames: 10 });
      } finally {
        await rm(r46aCompDir, { recursive: true, force: true }).catch(() => undefined);
        await rm(join(projRoot, "assets", "luts", "carry-04999-33.cube"), { force: true }).catch(() => undefined);
        for (const f of [
          "timeline-33a-lut-carry.svml",
          "timeline-33b-data-srgb.svml",
          "timeline-33b-data-linear.svml",
          "timeline-33b-luma-matte.svml",
          "timeline-33c-bloom-emissive.svml",
          "timeline-33d-chromatic-alpha.svml",
          "timeline-33e-p3-8bit.svml",
          "timeline-33f-fused-hdr-pull.svml",
          "timeline-33g-linear-transfer.svml",
        ]) {
          await rm(join(projRoot, f), { force: true }).catch(() => undefined);
        }
        await host.components.refresh();
        await host.assets.refresh();
      }
    }

    // -------------------------------------------------------------------------
    // 34: R4.6 Compositor, Audio & B-Frame Smart Render Black-Box Regressions:
    //   34a. Shader carrying non-identity `spatial.transform` followed by
    //        `rgb-transfer` (grade) and `blur` preserves exact 2D translation.
    //   34b. Nested `depth` AOV shaders stacked over `space-3d` both read depth
    //        without aliasing, premature release, or shader traversal blockage.
    //   34c. `audio-fine#pitch` on a delayed clip exports exact 3.000s duration.
    //   34d. Smart Render on B-frame H.264 MP4s: closed-GOP non-origin slice
    //        stream-copies with exact `start_time=0.000s` (zero B-frame drift)
    //        and exact frame 15 pixels; open-GOP slice falls back cleanly to
    //        hardware WebCodecs GPU rendering with exact frame 15 pixels.
    // -------------------------------------------------------------------------
    if (shouldRun("34-r46-compositor-audio-and-bframe-smart-render")) {
      const c34T0 = performance.now();
      const w34 = 320;
      const h34 = 180;
      const writeNle34 = (doc, proj) => writeFile(join(projRoot, doc), serializeNleProject(proj), "utf8");
      const pxRgb34 = (buf, x, y) => {
        const i = (y * w34 + x) * 3;
        return [buf[i], buf[i + 1], buf[i + 2]];
      };
      const r46CompDir = join(projRoot, "components", "r46-probes");
      const r46AudioPath = join(mediaDir, "r46-tone.wav");
      const bframeRaw34 = join(mediaDir, "r46-bframe.rgb");
      const bframeMp434 = join(mediaDir, "r46-bframe.mp4");
      const openGopMp434 = join(mediaDir, "r46-opengop.mp4");

      try {
        await mkdir(r46CompDir, { recursive: true });
        await writeFile(join(r46CompDir, "index.ts"), [
          'import { defineComponent, definePackage, defineProcess, p } from "@hypit/sdk";',
          "const shiftedBox = defineComponent({",
          '  id: "shifted-shader-box",',
          '  title: "Shifted Shader Box",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  render: () => ({",
          `    region: { x: 0, y: 0, width: ${w34}, height: ${h34} },`,
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        spatial: {",
          "          transform: [1, 0, 0, 0,  0, 1, 0, 0,  0, 0, 1, 0,  160, 0, 0, 1],",
          "        },",
          "        passes: [{",
          '          id: "main",',
          "          inputs: {},",
          "          fragment: `",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let inside = in.uv.x >= 0.05 && in.uv.x <= 0.45 && in.uv.y >= 0.2 && in.uv.y <= 0.8;",
          "  return select(vec4<f32>(0.0, 0.0, 0.0, 0.0), vec4<f32>(0.95, 0.25, 0.15, 1.0), inside);",
          "}`,",
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
          "const depthProbe = defineProcess({",
          '  id: "depth-probe",',
          '  title: "Depth AOV Probe",',
          '  scopes: ["item", "adjust"],',
          "  processTiming: false,",
          "  duration: 2,",
          "  props: { channel: p.number({ default: 0, min: 0, max: 1 }) },",
          "  render: ({ props }) => ({",
          "    shader: {",
          "      spatial: { includeReference: true },",
          '      aovInputs: { depth: { kind: "depth", input: "signal" } },',
          "      uniforms: { u_ch: props.channel },",
          "      passes: [{",
          '        id: "main",',
          '        inputs: { u_sig: "signal", u_depth: "depth" },',
          "        fragment: `",
          "struct Params { u_ch: f32, };",
          "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
          "  let c = textureSampleLevel(u_sig, samp, in.uv, 0.0);",
          "  let d = textureSampleLevel(u_depth, samp, in.uv, 0.0);",
          "  let hasDepth = select(0.0, 1.0, d.z >= 0.5 && d.x > 0.01);",
          "  let r = select(c.r, max(c.r, hasDepth), u.u_ch < 0.5);",
          "  let g = select(c.g, max(c.g, hasDepth), u.u_ch >= 0.5);",
          "  return vec4<f32>(r, g, c.b, 1.0);",
          "}`,",
          "      }],",
          "    },",
          "  }),",
          "});",
          "const solid3dCard = defineComponent({",
          '  id: "solid-3d-card",',
          '  title: "Solid 3D Card",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  render: () => ({",
          "    region: { x: 0, y: 0, width: 160, height: 100 },",
          "    visual: {",
          '      kind: "shader",',
          "      shader: {",
          "        passes: [{",
          '          id: "main",',
          "          inputs: {},",
          '          fragment: "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.85, 1.0); }",',
          "        }],",
          "      },",
          "    },",
          "  }),",
          "});",
          'export default definePackage({ package: "local/r46-probes", entries: [shiftedBox, depthProbe, solid3dCard] });',
          "",
        ].join("\n"), "utf8");

        const buf34 = Buffer.alloc(30 * w34 * h34 * 3);
        for (let f = 0; f < 30; f += 1) {
          const base = f * w34 * h34 * 3;
          const x0 = 16 + f * 9;
          for (let y = 0; y < h34; y += 1) {
            for (let x = 0; x < w34; x += 1) {
              const off = base + (y * w34 + x) * 3;
              const hit = x >= x0 && x < x0 + 10 && y >= 40 && y < 140;
              buf34[off] = hit ? 245 : 20;
              buf34[off + 1] = hit ? 245 : 24;
              buf34[off + 2] = hit ? 245 : 32;
            }
          }
        }
        await writeFile(bframeRaw34, buf34);
        await Promise.all([
          ffmpeg(["-f", "lavfi", "-i", "sine=f=440:r=48000:d=1.0", "-c:a", "pcm_s16le", "-ac", "2", r46AudioPath]),
          ffmpeg([
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w34}x${h34}`, "-r", "30", "-i", bframeRaw34,
            "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
            "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", "-g", "15", "-keyint_min", "15", "-sc_threshold", "0", "-bf", "2",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off:open-gop=0:b-adapt=0",
            "-movflags", "+faststart", bframeMp434,
          ]),
          ffmpeg([
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w34}x${h34}`, "-r", "30", "-i", bframeRaw34,
            "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
            "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", "-g", "15", "-keyint_min", "15", "-sc_threshold", "0", "-bf", "2",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
            "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off:open-gop=1:b-adapt=0",
            "-movflags", "+faststart", openGopMp434,
          ]),
        ]);
        await host.components.refresh();
        assert(host.components.diagnostics().length === 0,
          `34-r46: unexpected component diagnostics: ${JSON.stringify(host.components.diagnostics())}`);
        const [audioAsset34, bframeAsset34, openGopAsset34] = await Promise.all([
          adopt(r46AudioPath, "audio/wav"),
          adopt(bframeMp434, "video/mp4"),
          adopt(openGopMp434, "video/mp4"),
        ]);

        // 34a: Shifted shader followed by rgb-transfer (grade) + blur lands on RIGHT half (x=240), not left (x=80)
        const base34a = createNleProject({ id: "case-34a-shader-transform", name: "34a-shader-transform", canvas: { width: w34, height: h34 } });
        const write34a = writeNle34("timeline-34a-shader-transform.svml", {
          ...base34a,
          compositions: [{
            ...base34a.compositions[0],
            picture: {
              ...base34a.compositions[0].picture,
              colorSpace: "srgb",
              tracks: [{
                id: "v-34a", kind: "picture", enabled: true,
                items: [{
                  id: "shifted-34a", kind: "present", source: "component",
                  component: { package: "local/r46-probes", symbol: "shifted-shader-box" },
                  start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                  parameters: {},
                  picture: {
                    frame: fullFrame(w34, h34),
                    processes: [
                      {
                        id: "p-34a-grade", enabled: true,
                        operator: { package: "@hypit/color-fine", symbol: "grade" },
                        parameters: { grade: { exposure: 0.05 } },
                      },
                      {
                        id: "p-34a-blur", enabled: true,
                        operator: { package: "@hypit/motion-fine", symbol: "blur" },
                        parameters: { radius: 2 },
                      },
                    ],
                  },
                }],
              }],
            },
          }],
        });

        // 34b: Two nested depth-AOV shaders reading the same 3D space (inner sets R=1, outer sets G=1)
        const base34b = createNleProject({ id: "case-34b-nested-depth-aov", name: "34b-nested-depth-aov", canvas: { width: w34, height: h34 } });
        const write34b = writeNle34("timeline-34b-nested-depth-aov.svml", {
          ...base34b,
          compositions: [{
            ...base34b.compositions[0],
            picture: {
              ...base34b.compositions[0].picture,
              tracks: [{
                id: "s-34b-outer", kind: "stack", enabled: true, isolate: true,
                processes: [{
                  id: "p-34b-outer-depth", enabled: true,
                  operator: { package: "local/r46-probes", symbol: "depth-probe" },
                  parameters: { channel: 1 },
                }],
                tracks: [{
                  id: "s-34b-inner", kind: "stack", enabled: true, isolate: true,
                  processes: [{
                    id: "p-34b-inner-depth", enabled: true,
                    operator: { package: "local/r46-probes", symbol: "depth-probe" },
                    parameters: { channel: 0 },
                  }],
                  tracks: [{
                    id: "s-34b-3d", kind: "space", enabled: true,
                    tracks: [{
                      id: "v-34b-card", kind: "picture", enabled: true,
                      items: [{
                        id: "card-34b", kind: "present", source: "component",
                        component: { package: "local/r46-probes", symbol: "solid-3d-card" },
                        start: sec(0), duration: sec(1, 10), enabled: true, sourceTime: linearMap(1, 10),
                        parameters: {},
                        picture: { frame: { width: 160, height: 100, fit: "fill" }, transform: { x: 80, y: 40, z: 100 } },
                      }],
                    }],
                  }],
                }],
              }],
            },
          }],
        });

        // 34c: audio-fine#pitch on a delayed clip (t=2s..3s)
        const base34c = createNleProject({ id: "case-34c-pitch", name: "34c-pitch", canvas: { width: w34, height: h34 } });
        const write34c = writeNle34("timeline-34c-pitch.svml", {
          ...base34c,
          compositions: [{
            ...base34c.compositions[0],
            audio: {
              ...base34c.compositions[0].audio,
              tracks: [{
                id: "a-34c", kind: "audio", enabled: true,
                items: [{
                  id: "pitch-34c", kind: "present", source: "media",
                  asset: { path: audioAsset34 },
                  start: sec(2), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1, 1),
                  processes: [{
                    id: "p-34c-pitch", enabled: true,
                    operator: { package: "@hypit/audio-fine", symbol: "pitch" },
                    parameters: { semitones: 3, cents: 15 },
                  }],
                }],
              }],
            },
          }],
        });

        // 34d: Closed-GOP vs Open-GOP B-frame Smart Render non-origin cut `[15..30)`
        const writeCutDoc34 = async (docName, id, assetPath) => {
          const base = createNleProject({ id, name: id, canvas: { width: w34, height: h34 } });
          await writeNle34(docName, {
            ...base,
            compositions: [{
              ...base.compositions[0],
              picture: {
                ...base.compositions[0].picture,
                tracks: [{
                  id: `v-${id}`, kind: "picture", enabled: true,
                  items: [mediaItem(`item-${id}`, assetPath, sec(0), sec(15, 30), {
                    width: w34,
                    height: h34,
                    sourceTime: linearMap(15, 30, 15, 30),
                  })],
                }],
              },
            }],
          });
        };

        await Promise.all([
          write34a,
          write34b,
          write34c,
          writeCutDoc34("timeline-34d-bframe-cut.svml", "case-34d-bframe-cut", bframeAsset34),
          writeCutDoc34("timeline-34d-opengop-cut.svml", "case-34d-opengop-cut", openGopAsset34),
        ]);

        const [res34a, res34b, res34c, res34dClosed, res34dOpen] = await Promise.all([
          awaitDelivery(await delivery.start({
            document: "timeline-34a-shader-transform.svml",
            destination: "exports/34a-shader-transform.png",
            profile: { picture: { width: w34, height: h34, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "34a-shader-transform"),
          awaitDelivery(await delivery.start({
            document: "timeline-34b-nested-depth-aov.svml",
            destination: "exports/34b-nested-depth-aov.png",
            profile: { picture: { width: w34, height: h34, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", format: "png", frame: 0 } },
          }), "34b-nested-depth-aov"),
          awaitDelivery(await delivery.start({
            document: "timeline-34c-pitch.svml",
            destination: "exports/34c-pitch.wav",
            profile: { audio: { format: "wav-24", sampleRate: 48_000, channels: 2 } },
          }), "34c-pitch"),
          awaitDelivery(await delivery.start({
            document: "timeline-34d-bframe-cut.svml",
            destination: "exports/34d-bframe-cut.mp4",
            profile: { picture: { width: w34, height: h34, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: true } },
          }), "34d-bframe-cut"),
          awaitDelivery(await delivery.start({
            document: "timeline-34d-opengop-cut.svml",
            destination: "exports/34d-opengop-cut.mp4",
            profile: { picture: { width: w34, height: h34, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: true } },
          }), "34d-opengop-cut"),
        ]);

        assert(
          res34dClosed.execution.capture === "stream-copy",
          `34d-closed-bframe: closed-GOP B-frame IDR cut should stream-copy (got ${res34dClosed.execution.capture})`,
        );
        assert(
          res34dOpen.execution.capture !== "stream-copy",
          `34d-open-gop: open-GOP B-frame cut must NOT stream-copy (got ${res34dOpen.execution.capture})`,
        );

        const [rgb34a, rgb34b, probe34c, probe34dClosed, f0Closed34, f0Open34] = await Promise.all([
          decodeFrameRgb24(res34a.resource.address, 0),
          decodeFrameRgb24(res34b.resource.address, 0),
          probeMedia(res34c.resource.address),
          probeMedia(res34dClosed.resource.address),
          decodeFrameRgb24(res34dClosed.resource.address, 0),
          decodeFrameRgb24(res34dOpen.resource.address, 0),
        ]);

        const left34a = pxRgb34(rgb34a, 80, 90);
        const right34a = pxRgb34(rgb34a, 240, 90);
        assert(
          left34a[0] < 10 && right34a[0] > 210,
          `34a-shader-transform: shader spatial.transform dropped before rgb-transfer/blur! left=${JSON.stringify(left34a)} right=${JSON.stringify(right34a)}`,
        );

        const center34b = pxRgb34(rgb34b, 160, 90);
        assert(
          center34b[0] > 230 && center34b[1] > 230 && center34b[2] > 180,
          `34b-nested-depth-aov: nested depth AOV failed or aliased! center=${JSON.stringify(center34b)}`,
        );

        const pitchDurSec = Number(probe34c.audio?.duration ?? 0);
        assert(
          Math.abs(pitchDurSec - 3.0) < 0.02,
          `34c-pitch-duration: expected 3.00s audio (2s lead + 1s pitched clip), got ${pitchDurSec}s`,
        );

        const closedStartTime = Number(probe34dClosed.video?.start_time ?? NaN);
        assert(
          Number.isFinite(closedStartTime) && Math.abs(closedStartTime) < 0.001,
          `34d-closed-bframe-sync: expected start_time=0.000s (setts), got ${closedStartTime}s (B-frame A-V drift!)`,
        );
        const measureBarCx34 = (rgb) => {
          let sumW = 0; let sumX = 0;
          for (let y = 50; y < 130; y += 1) {
            for (let x = 0; x < w34; x += 1) {
              const off = (y * w34 + x) * 3;
              const lum = 0.2126 * rgb[off] + 0.7152 * rgb[off + 1] + 0.0722 * rgb[off + 2];
              if (lum > 170) { sumW += lum; sumX += lum * x; }
            }
          }
          return sumW > 0 ? sumX / sumW : NaN;
        };
        const cxClosed34 = measureBarCx34(f0Closed34);
        const cxOpen34 = measureBarCx34(f0Open34);
        const expectedCx34 = 16 + 15 * 9 + 4.5;
        assert(
          Math.abs(cxClosed34 - expectedCx34) <= 2.5 && Math.abs(cxOpen34 - expectedCx34) <= 2.5,
          `34d-bframe-frame0: expected frame 15 bar at cx=${expectedCx34.toFixed(1)}, got closed=${cxClosed34.toFixed(1)} open=${cxOpen34.toFixed(1)}`,
        );

        const c34WallMs = Math.round(performance.now() - c34T0);
        console.log(`  PASS 34-r46-compositor-audio-and-bframe-smart-render | shift=${left34a[0]}/${right34a[0]} | depthAov=(${center34b.join(",")}) | pitchDur=${pitchDurSec.toFixed(3)}s | closedBf=copy(t0=${closedStartTime.toFixed(3)}s,cx=${cxClosed34.toFixed(1)}) openGop=${res34dOpen.execution.capture}(cx=${cxOpen34.toFixed(1)}) | ${(c34WallMs / 1000).toFixed(2)}s`);
        recordCaseResult("34-r46-compositor-audio-and-bframe-smart-render", c34WallMs, { frames: 32 });
      } finally {
        await rm(r46CompDir, { recursive: true, force: true }).catch(() => undefined);
        for (const f of [
          "timeline-34a-shader-transform.svml",
          "timeline-34b-nested-depth-aov.svml",
          "timeline-34c-pitch.svml",
          "timeline-34d-bframe-cut.svml",
          "timeline-34d-opengop-cut.svml",
        ]) {
          await rm(join(projRoot, f), { force: true }).catch(() => undefined);
        }
        await host.components.refresh();
        await host.assets.refresh();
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
  await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
