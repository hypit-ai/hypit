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
 *   --require-hw                   Fail if hardware GPU/encoder/decoder acceleration is not active (for real GPU machines/runners).
 *   --backend <auto|webgpu|webgl2> Force compositor GPU backend and strictly assert no silent fallback occurred.
 *   --case <filter>                Run only matching case(s) (repeatable or comma-separated; matches case number prefix, id, or substring).
 *   --list                         Print all selectable case IDs and exit without running FFmpeg or Chromium.
 */
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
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
  { id: "14-full-component-and-edge-matrix", media: ["classicAv", "fmp4", "fmp460", "overlayPng", "lutCube"] },
];

if (listCasesOnly) {
  for (const entry of CASE_CATALOG) {
    console.log(entry.id);
  }
  process.exit(0);
}

const caseFilters = [];
let requestedBackend = process.env.HYPIT_GPU_BACKEND?.trim().toLowerCase() || "auto";
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--") {
    continue;
  } else if (arg === "--case" || arg === "--only" || arg === "--filter") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value after ${arg}. Example: --case 09 or --case 01,09,12`);
    }
    caseFilters.push(...next.split(",").map(s => s.trim()).filter(Boolean));
    i += 1;
  } else if (arg.startsWith("--case=") || arg.startsWith("--only=") || arg.startsWith("--filter=")) {
    const val = arg.slice(arg.indexOf("=") + 1);
    caseFilters.push(...val.split(",").map(s => s.trim()).filter(Boolean));
  } else if (arg === "--backend") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error("Missing value after --backend. Expected: auto | webgpu | webgl2");
    }
    requestedBackend = next.trim().toLowerCase();
    i += 1;
  } else if (arg.startsWith("--backend=")) {
    requestedBackend = arg.slice(arg.indexOf("=") + 1).trim().toLowerCase();
  } else if (arg !== "--require-hw") {
    throw new Error(`Unknown flag "${arg}". Supported flags: --require-hw, --backend <auto|webgpu|webgl2>, --case <filter>, --list`);
  }
}

if (requestedBackend !== "auto" && requestedBackend !== "webgpu" && requestedBackend !== "webgl2") {
  throw new Error(`Invalid --backend "${requestedBackend}". Expected: auto | webgpu | webgl2`);
}
if (requestedBackend !== "auto") {
  process.env.HYPIT_GPU_BACKEND = requestedBackend;
  console.log(`[backend] Forcing compositor backend: ${requestedBackend} (strict, zero silent fallback)`);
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
const {
  computeContactSheetGeometry,
  DEFAULT_PICTURE_OUTPUT_BACKGROUND,
} = await import(pathToFileURL(join(repoRoot, "packages/picture-program/dist/index.js")).href);
const { openNleDeliveryService, prepareNleCompilation, projectRenderCacheScope } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { openNleStudioProductSession } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/host.js")).href);
const { nleStudioNodeProductAdapter } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/node-adapter.js")).href);
const { createNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const {
  chromiumGpuLaunchArgs,
  NO_RENDER_CLIENT_CONNECTED_CODE,
  openLocalRenderRuntime,
  REMOTE_RAW_RGBA_DISALLOWED_CODE,
  resolveDefaultChromiumPath,
} = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);
const { previewCanvas } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/programme.js")).href);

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
    "-show_entries", "stream=codec_type,codec_name,profile,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,color_primaries,color_transfer,color_space,color_range,sample_rate,channels,duration:stream_tags=alpha_mode",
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
  const lutCubePath = join(mediaDir, "warm-teal.cube");
  const oracleRot90Path = join(mediaDir, "oracle-rot90.mp4");
  const oracleSar43Path = join(mediaDir, "oracle-sar43.mp4");
  const oracleColrBt601Path = join(mediaDir, "oracle-colr-bt601.mp4");
  const oracleFullRangePcPath = join(mediaDir, "oracle-fullrange-pc.mp4");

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
  if (needsMedia("lutCube")) {
    // Deterministic 17x17x17 3D .cube LUT (warm highlights, cool teal shadows)
    synthJobs.push((async () => {
      const size = 17;
      const lines = ['TITLE "Hypit Verify Warm-Teal 17"', `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"];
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
    })());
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
      mpeg4Mov: needsMedia("mpeg4Mov") ? await adopt(mpeg4MovPath, "video/quicktime") : undefined,
      overlayPng: needsMedia("overlayPng") ? await adopt(overlayPngPath, "image/png") : undefined,
      lutCube: needsMedia("lutCube") ? (await host.assets.adoptAsset({ sourcePath: lutCubePath })).reference.path : undefined,
      oracleRot90: needsMedia("oracle") ? await adopt(oracleRot90Path, "video/mp4") : undefined,
      oracleSar43: needsMedia("oracle") ? await adopt(oracleSar43Path, "video/mp4") : undefined,
      oracleColrBt601: needsMedia("oracle") ? await adopt(oracleColrBt601Path, "video/mp4") : undefined,
      oracleFullRangePc: needsMedia("oracle") ? await adopt(oracleFullRangePcPath, "video/mp4") : undefined,
    };

    const delivery = openNleDeliveryService({ host, executor: renderRuntime.video });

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
        compositions: [{
          id: project.compositions[0].id,
          name: project.compositions[0].name,
          picture: { canvas: { width, height }, tracks: pictureTracks, transitions },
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
            frameRate: { numerator: fps, denominator: 1 },
            background: "#101418",
            quality: "standard",
            ...(smartRender === undefined ? {} : { smartRender }),
          },
          ...(withAudio ? { audio: { sampleRate: 48000, channels: 2 } } : {}),
        },
      });
      const res = await awaitDelivery(handle, name);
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
      assert(pixels.minYavg >= 18, `${name}: detected black frame (minYavg=${pixels.minYavg})`);
      if (expectMoving) {
        assert(pixels.maxYdif > 0.2, `${name}: video appears frozen (maxYdif=${pixels.maxYdif})`);
      }

      if (requireHw && exec.capture !== "stream-copy") {
        assert(exec.hardwareGpu === true, `${name}: --require-hw set but hardwareGpu=${exec.hardwareGpu}`);
        assert(exec.hardwareEncoder === true, `${name}: --require-hw set but hardwareEncoder=${exec.hardwareEncoder}`);
      }
      if (requestedBackend !== "auto" && exec.capture !== "stream-copy") {
        const observedBackend = renderRuntime.renderClientProfile()?.gpuBackend;
        assert(observedBackend === requestedBackend,
          `${name}: requested --backend=${requestedBackend} but active compositor backend was "${observedBackend ?? "unknown"}" (silent fallback forbidden)`);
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
                  { id: "p-eq", operator: { package: "@hypit/audio-fine", symbol: "eq" }, enabled: true, parameters: { lowCutHz: 85, lowGainDb: -1.5, midFreqHz: 3200, midGainDb: 3, midQ: 1.4, highGainDb: 2 } },
                  { id: "p-comp", operator: { package: "@hypit/audio-fine", symbol: "compressor" }, enabled: true, parameters: { thresholdDb: -18, ratio: 4, attackMs: 12, releaseMs: 180, makeupDb: 3, mix: 100 } },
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
        const [png] = await previewCapture.captureFrames([0]);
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
      await mkdir(compDir11, { recursive: true });
      try {
        await writeFile(join(compDir11, "palette.json"), JSON.stringify({ accent: "#00ee66" }), "utf8");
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
          "  },",
          "  render: ({ props, clientModule, packageAsset }) => {",
          "    const client = clientModule();",
          '    const palette = packageAsset("palette.json", { id: "palette" });',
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
          [prevPng11F0, prevPng11F12] = await prevCap11.captureFrames([0, 1]);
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
        await rm(compDir11, { recursive: true, force: true });
        await host.components.refresh();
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
          `${remoteAddr.origin}/projects${requestedBackend !== "auto" ? `?gpuBackend=${requestedBackend}` : ""}`,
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
        if (requestedBackend !== "auto") {
          const remoteObservedBackend = remoteRuntime.renderClientProfile()?.gpuBackend;
          assert(remoteObservedBackend === requestedBackend,
            `12a: requested --backend=${requestedBackend} on remote Studio worker, got "${remoteObservedBackend ?? "unknown"}"`);
        }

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
          frames: [0],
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
            `${loopbackAddr.origin}/projects${requestedBackend !== "auto" ? `?gpuBackend=${requestedBackend}` : ""}`,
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
          if (requestedBackend !== "auto") {
            const loopbackObservedBackend = loopbackRuntime.renderClientProfile()?.gpuBackend;
            assert(loopbackObservedBackend === requestedBackend,
              `12e: requested --backend=${requestedBackend} on loopback Studio worker, got "${loopbackObservedBackend ?? "unknown"}"`);
          }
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
    }

    // -------------------------------------------------------------------------
    // 14: Full Component & GPU Edge Matrix:
    //     - @hypit/motion-fine WGSL effects (chromatic, pixelate, multi-mip blur) + wipe WGSL transition
    //     - path-mask (feathered + inverted alpha-mix) + border + shadow + rounding + non-normal blend (overlay, screen)
    //     - @hypit/color-fine full pipeline (3D .cube LUT + OKLab curves + selective HSL + wheels + sharpen/clarity/vignette/grain)
    //     - 3D space-3d intersecting BSP planes + nested WebGL 2 client-bundle leaf + all official components
    //     - MP4 export + lossless Preview capture parity + straight-alpha PNG still export
    // -------------------------------------------------------------------------
    if (shouldRun("14-full-component-and-edge-matrix")) {
      const c14T0 = performance.now();
      const compDir14 = join(projRoot, "components", "webgl2-leaf");
      await mkdir(compDir14, { recursive: true });
      try {
        await writeFile(join(compDir14, "scene.ts"), [
          "export default function createWebGl2Leaf(canvas: HTMLCanvasElement) {",
          '  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true });',
          "  if (!gl) throw new Error('Nested WebGL 2 leaf context unavailable');",
          "  const compile = (type: number, src: string) => {",
          "    const s = gl.createShader(type)!;",
          "    gl.shaderSource(s, src);",
          "    gl.compileShader(s);",
          "    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader compile failed');",
          "    return s;",
          "  };",
          "  const vs = compile(gl.VERTEX_SHADER, `#version 300 es\nconst vec2 P[3] = vec2[3](vec2(-1,-1), vec2(3,-1), vec2(-1,3));\nout vec2 vUv;\nvoid main(){ gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); vUv = P[gl_VertexID] * 0.5 + 0.5; }`);",
          "  const fs = compile(gl.FRAGMENT_SHADER, `#version 300 es\nprecision mediump float;\nin vec2 vUv;\nuniform float uPhase;\nout vec4 outColor;\nvoid main(){\n  float r = 0.25 + 0.65 * vUv.x;\n  float g = 0.30 + 0.55 * abs(sin(uPhase + vUv.y * 3.14159));\n  float b = 0.85 - 0.50 * vUv.x;\n  outColor = vec4(r * 0.9, g * 0.9, b * 0.9, 0.9);\n}`);",
          "  const prog = gl.createProgram()!;",
          "  gl.attachShader(prog, vs);",
          "  gl.attachShader(prog, fs);",
          "  gl.linkProgram(prog);",
          "  const uPhase = gl.getUniformLocation(prog, 'uPhase');",
          "  const vao = gl.createVertexArray();",
          "  return (time: { ticks: string; timeBase: { numerator: number; denominator: number } }) => {",
          "    const secVal = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;",
          "    gl.viewport(0, 0, canvas.width, canvas.height);",
          "    gl.clearColor(0, 0, 0, 0);",
          "    gl.clear(gl.COLOR_BUFFER_BIT);",
          "    gl.useProgram(prog);",
          "    gl.uniform1f(uPhase, secVal * 3.14159);",
          "    gl.bindVertexArray(vao);",
          "    gl.drawArrays(gl.TRIANGLES, 0, 3);",
          "  };",
          "}",
        ].join("\n"), "utf8");
        await writeFile(join(compDir14, "index.ts"), [
          'import { defineComponent } from "@hypit/sdk";',
          "export default defineComponent({",
          '  id: "webgl2-leaf",',
          '  title: "WebGL2 Leaf",',
          '  timeline: "card",',
          '  sourceTime: () => ({ kind: "timed" }),',
          "  props: {},",
          "  render: ({ clientModule }) => {",
          "    const client = clientModule();",
          "    return {",
          "      region: { x: 0, y: 0, width: 220, height: 140 },",
          "      visual: {",
          '        kind: "canvas",',
          '        temporal: { mode: "pure" },',
          "        dependencies: [client.dependency],",
          "        prepare: client.prepare,",
          "        setup: client.setup,",
          "      },",
          "    };",
          "  },",
          "});",
        ].join("\n"), "utf8");

        await host.components.refresh();
        const diags14 = host.components.diagnostics();
        assert(diags14.length === 0, `14-full-matrix: unexpected component diagnostics: ${JSON.stringify(diags14)}`);

        const matrixTracks14 = [
          {
            id: "v1-wipe-base", kind: "picture", enabled: true,
            items: [
              mediaItem("c14-a", assets.fmp4, sec(0), sec(1, 2), { width: 640, height: 360 }),
              mediaItem("c14-b", assets.classicAv, sec(1, 2), sec(1, 2), { width: 640, height: 360 }),
            ],
          },
          {
            id: "v2-wgsl-fx-mask", kind: "picture", enabled: true,
            items: [
              mediaItem("c14-fx", assets.fmp460, 0, 1, {
                frame: { width: 220, height: 124, fit: "cover" },
                transform: { x: 24, y: 24 },
                blendMode: "overlay",
                processes: [
                  { id: "fx-chrom", operator: { package: "@hypit/motion-fine", symbol: "chromatic" }, enabled: true, parameters: { offset: 8, angle: 15, intensity: 90 } },
                  { id: "fx-pix", operator: { package: "@hypit/motion-fine", symbol: "pixelate" }, enabled: true, parameters: { cellSize: 6 } },
                  { id: "fx-blur", operator: { package: "@hypit/motion-fine", symbol: "blur" }, enabled: true, parameters: { radius: 22 } },
                  {
                    id: "fx-mask",
                    operator: { package: "@hypit/motion-fine", symbol: "mask" },
                    enabled: true,
                    parameters: {
                      masks: [{
                        id: "m1",
                        mode: "add",
                        opacity: 100,
                        invert: false,
                        path: {
                          closed: true,
                          points: [
                            { p: [0.1, 0.1] },
                            { p: [0.9, 0.1] },
                            { p: [0.9, 0.9] },
                            { p: [0.1, 0.9] },
                          ],
                        },
                      }],
                      feather: 10,
                      expansion: 0,
                      opacity: 95,
                      invert: true,
                    },
                  },
                  { id: "fx-border", operator: { package: "@hypit/motion-fine", symbol: "border" }, enabled: true, parameters: { color: "#ffd84a", width: 4 } },
                  { id: "fx-shadow", operator: { package: "@hypit/motion-fine", symbol: "shadow" }, enabled: true, parameters: { color: "#000000", opacity: 65, offset: [6, 8], blur: 16 } },
                ],
              }),
            ],
          },
          {
            id: "sp14-3d-bsp",
            kind: "space",
            enabled: true,
            tracks: [
              {
                id: "sp14-plane-a", kind: "picture", enabled: true,
                items: [mediaItem("c14-3da", assets.overlayPng, 0, 1, {
                  frame: { width: 220, height: 140, fit: "fill" },
                  transform: { x: 210, y: 110, rotationY: 42 },
                })],
              },
              {
                id: "sp14-plane-b", kind: "picture", enabled: true,
                items: [{
                  id: "c14-3db",
                  kind: "present",
                  source: "component",
                  component: { package: "local/webgl2-leaf", symbol: "webgl2-leaf" },
                  start: sec(0),
                  duration: sec(1),
                  enabled: true,
                  sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: {
                    frame: { width: 220, height: 140, fit: "fill" },
                    transform: { x: 210, y: 110, rotationY: -42 },
                    blendMode: "screen",
                  },
                }],
              },
            ],
          },
          {
            id: "cmp14-logo", kind: "picture", enabled: true,
            items: [{
              id: "c14-logo", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
              picture: { frame: { width: 160, height: 50, fit: "contain" }, transform: { x: 24, y: 290 } },
            }],
          },
          {
            id: "cmp14-shape", kind: "picture", enabled: true,
            items: [{
              id: "c14-shape", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { kind: "capsule", fill: "#2855cc", stroke: "#ffffff", strokeWidth: 2 },
              picture: { frame: { width: 150, height: 48, fit: "contain" }, transform: { x: 468, y: 290 }, blendMode: "multiply" },
            }],
          },
          {
            id: "cmp14-text", kind: "picture", enabled: true,
            items: [{
              id: "c14-text", kind: "present", source: "component",
              component: { package: "@hypit/text-fine", symbol: "fine" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {
                typography: {
                  fonts: ["system-ui", "sans-serif"],
                  fontSizePx: 26,
                  fontWeight: 700,
                  lineHeight: 1.15,
                  letterSpacingPx: 0,
                  wordSpacingPx: 0,
                },
                paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
                children: [{ kind: "text", id: "t14", text: "FULL GPU MATRIX 3D+LUT+WGSL" }],
                placement: { kind: "paragraph", align: "center" },
              },
              picture: { frame: { width: 420, height: 44, fit: "contain" }, transform: { x: 200, y: 12 } },
            }],
          },
          {
            id: "cmp14-board", kind: "picture", enabled: true,
            items: [{
              id: "c14-board", kind: "present", source: "component",
              component: { package: "@hypit/ranking-board", symbol: "tier-board" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {},
              picture: { frame: { width: 160, height: 115, fit: "contain" }, transform: { x: 464, y: 66 }, opacity: 0.9 },
            }],
          },
          {
            id: "adj14-color-full", kind: "picture", enabled: true,
            items: [{
              id: "c14-grade",
              kind: "adjust",
              start: sec(0),
              duration: sec(1),
              enabled: true,
              processes: [{
                id: "c14-grade-p",
                operator: { package: "@hypit/color-fine", symbol: "grade" },
                enabled: true,
                assets: { lut: { path: assets.lutCube } },
                parameters: {
                  lut: { amount: 0.65 },
                  exposure: 0.1,
                  contrast: 0.12,
                  highlights: -0.1,
                  shadows: 0.15,
                  rolloff: 0.2,
                  temperature: 0.08,
                  tint: -0.05,
                  saturation: 0.12,
                  vibrance: 0.18,
                  fade: 0.05,
                  sharpen: 0.35,
                  clarity: 0.25,
                  vignette: -0.25,
                  grain: 0.08,
                  wheels: {
                    amount: 0.8,
                    shadows: { a: -0.02, b: -0.03, lightness: 0.02 },
                    highlights: { a: 0.02, b: 0.02 },
                  },
                  hsl: [{ id: "red-shift", color: "#F04343", range: "hue", radius: 45, hue: 12, saturation: 0.2, lightness: 0.05 }],
                  curves: {
                    luma: [{ id: "s", x: 0, y: 0 }, { id: "m", x: 0.5, y: 0.54 }, { id: "e", x: 1, y: 1 }],
                    red: [{ id: "s", x: 0, y: 0 }, { id: "m", x: 0.5, y: 0.53 }, { id: "e", x: 1, y: 1 }],
                    hueToSaturation: [{ id: "s", x: 0, y: 0 }, { id: "m", x: 0.5, y: 0.15 }, { id: "e", x: 1, y: 0 }],
                  },
                },
              }],
            }],
          },
        ];

        const matrixTransitions14 = [{
          id: "tr14-wipe",
          outgoing: "c14-a",
          incoming: "c14-b",
          duration: sec(1, 3),
          operator: { package: "@hypit/motion-fine", symbol: "wipe" },
          parameters: { direction: "right", softness: 12, easing: "ease-in-out" },
        }];

        let previewVsExportMad14 = 0;
        const res14 = await runExportCase({
          name: "14-full-component-and-edge-matrix",
          width: 640,
          height: 360,
          expectedFrames: 30,
          smartRender: false,
          pictureTracks: matrixTracks14,
          transitions: matrixTransitions14,
          check: async ({ exec, outPath }) => {
            enforceWebCodecsDecode("14-full-component-and-edge-matrix", exec);
            // Capture lossless preview frame at f15 (mid-wipe + 3D BSP + LUT + WGSL FX) and compare against export
            const comp14 = await prepareNleCompilation({
              host,
              document: "timeline.svml",
              pictureOnly: true,
            });
            const prevProg14 = comp14.compilePicture({
              frameRate: { numerator: 30, denominator: 1 },
              frames: [15],
              canvas: { width: 640, height: 360, background: "#101418", alpha: "opaque" },
            });
            const prevPng14 = await renderRuntime.picture.capture({
              program: prevProg14,
              picture: { alpha: "opaque", matte: "#101418" },
              frames: [0],
            });
            assert(prevPng14.byteLength > 1024 && prevPng14[0] === 0x89 && prevPng14[1] === 0x50,
              `14-full-matrix: invalid preview PNG (${prevPng14.byteLength} bytes)`);
            const prevPath14 = join(workDir, "c14-preview-f15.png");
            await writeFile(prevPath14, prevPng14);
            const [prevRgb, expRgb] = await Promise.all([
              decodeFrameRgb24(prevPath14, 0),
              decodeFrameRgb24(outPath, 15),
            ]);
            previewVsExportMad14 = meanAbsRgbDiff(prevRgb, expRgb);
            assert(previewVsExportMad14 < 10,
              `14-full-matrix: Preview vs Export MAD too high at f15 (${previewVsExportMad14.toFixed(2)})`);

            // Also verify straight-alpha PNG still export of the 3D BSP + WebGL2 leaf + components
            const alphaBase14 = createNleProject({ id: "p14-alpha", name: "14-alpha-3d", canvas: { width: 640, height: 360 } });
            const alphaProj14 = {
              ...alphaBase14,
              compositions: [{
                ...alphaBase14.compositions[0],
                picture: {
                  canvas: { width: 640, height: 360 },
                  tracks: [matrixTracks14[2], matrixTracks14[3], matrixTracks14[4], matrixTracks14[5], matrixTracks14[6]],
                  transitions: [],
                },
              }],
            };
            await writeFile(join(projRoot, "timeline-14-alpha.svml"), serializeNleProject(alphaProj14), "utf8");
            try {
              const stillRes14 = await awaitDelivery(await delivery.start({
                document: "timeline-14-alpha.svml",
                destination: "exports/14-3d-alpha.png",
                profile: {
                  picture: {
                    width: 640, height: 360,
                    frameRate: { numerator: 30, denominator: 1 },
                    background: "#000000",
                    alpha: "straight",
                    quality: "high",
                    format: "png",
                    frames: [15],
                  },
                },
              }), "14-3d-alpha-still");
              const stillPath14 = stillRes14.outputs?.[0]?.resource.address ?? stillRes14.resource.address;
              const alphaStats14 = await probeAlphaStats(stillPath14);
              assert(alphaStats14.transparentPixels > 10_000 && alphaStats14.opaquePixels > 5_000,
                `14-3d-alpha-still: expected both transparent and opaque pixels, got ${JSON.stringify(alphaStats14)}`);
            } finally {
              await rm(join(projRoot, "timeline-14-alpha.svml"), { force: true });
            }
          },
        });
        const c14WallMs = Math.round(performance.now() - c14T0);
        console.log(`  PASS 14-full-component-and-edge-matrix | wipe+chromatic+pixelate+blur+mask+border+shadow+3D-BSP+webgl2Leaf+3DLUT+curves+HSL+detail | previewVsExportMAD=${previewVsExportMad14.toFixed(2)} | ${res14.exec.throughputFps}fps | ${(c14WallMs / 1000).toFixed(2)}s`);
      } finally {
        await rm(compDir14, { recursive: true, force: true }).catch(() => undefined);
        await host.components.refresh().catch(() => undefined);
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
    const activeBackendLabel = renderRuntime.renderClientProfile()?.gpuBackend ?? requestedBackend;
    const markdown = [
      `### Hypit Render Matrix (${process.platform}/${process.arch}, backend=${activeBackendLabel}) — Warm Worker: ${finalWarmStats.launches} launch, ${finalWarmStats.reuses} reuses`,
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
