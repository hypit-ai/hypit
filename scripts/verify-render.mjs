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
const { DEFAULT_PICTURE_OUTPUT_BACKGROUND } = await import(pathToFileURL(join(repoRoot, "packages/picture-program/dist/index.js")).href);
const { openNleDeliveryService, prepareNleCompilation, projectRenderCacheScope } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { openNleStudioProductSession } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/host.js")).href);
const { applyNleTransaction, createNleProject, readNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const {
  LocalWarmRenderWorker,
  openLocalRenderRuntime,
  parallelExportBudget,
  planWorkStealingGopLanes,
  renderHtmlVisualLocally,
  splitWorkStealingGopChunks,
} = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);
const { chromiumHtmlBackend } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/chromium/index.js")).href);
const { NleStudioProgramme, previewCanvas } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/programme.js")).href);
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
  console.log("[1/5] Probing host FFmpeg encoders & synthesizing orthogonal media set...");
  const encoders = await detectFfmpegEncoders();

  const classicAvPath = join(mediaDir, "classic-av.mp4");
  const fmp4Path = join(mediaDir, "fmp4-bf3.mp4");
  const fmp460Path = join(mediaDir, "fmp4-60fps.mp4");
  const mkvPath = join(mediaDir, "source-bf2.mkv");
  const tsPath = join(mediaDir, "source-mpegts.ts");
  const rotatedVfrRawPath = join(mediaDir, "rotated-vfr-pc-raw.mp4");
  const rotatedVfrPath = join(mediaDir, "rotated-vfr-pc.mp4");
  const tierCMovPath = join(mediaDir, "tierc-mpeg4-60fps.mov");
  const overlayPngPath = join(mediaDir, "badge-alpha.png");
  const hevcPath = join(mediaDir, "hevc-bf2.mp4");
  const vp9WebmPath = join(mediaDir, "vp9-source.webm");
  const oracleRot90Path = join(mediaDir, "oracle-rot90.mp4");
  const oracleSar43Path = join(mediaDir, "oracle-sar43.mp4");
  const oracleColrBt601Path = join(mediaDir, "oracle-colr-bt601.mp4");
  const oracleFullRangePcPath = join(mediaDir, "oracle-fullrange-pc.mp4");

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
    // 6. Rotated (90 deg clockwise tkhd Display Matrix) + VFR + full-range pc input (3s source so VFR safely covers 2s clip)
    (async () => {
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
    })(),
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
    // 9. Reference Oracle synthetic streams (exact sRGB color patches + asymmetric orientation + SAR + colr BT.601 + Full-Range)
    (async () => {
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
    })(),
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
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "utime-ramp" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "sequential-counter" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "sequential-checkpoint" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-dashboard-card" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-sparse-noop-card" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-vector-badge" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-nested-canvas-leaf" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-static-slide" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "scene-group-dag" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "hdr-ramp" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "hdr-shader-chain" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "canvas-bridge-scene" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "webgl2-governed-leaf" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "webgl2-checkpoint-leaf" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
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
            const ch = Number(params?.channelIndex ?? 0);
            return {
              region: { x: 0, y: 0, width: 580, height: 300 },
              visual: {
                html: '<div class="mg-card"><div class="mg-hdr"><span class="mg-tag">CH ' + (ch + 1) + '</span><span class="mg-val">0.00</span></div><div class="mg-track"><div class="mg-bar"></div></div><svg viewBox="0 0 520 140" width="520" height="140"><polyline class="mg-wave" fill="none" stroke="#38bdf8" stroke-width="4" points="0,70 520,70"/></svg></div>',
                css: ':scope .mg-card{width:100%;height:100%;padding:20px;border-radius:16px;background:linear-gradient(135deg,#0f172a,#1e293b);border:2px solid #334155;color:#f8fafc;font-family:sans-serif;display:flex;flex-direction:column;gap:14px;box-sizing:border-box}:scope .mg-hdr{display:flex;justify-content:space-between;align-items:center;font-size:24px;font-weight:700}:scope .mg-tag{background:#0284c7;padding:4px 12px;border-radius:8px}:scope .mg-track{width:100%;height:18px;background:#334155;border-radius:9px;overflow:hidden}:scope .mg-bar{height:100%;background:linear-gradient(90deg,#38bdf8,#818cf8);border-radius:9px}',
                data: { ch },
                setup: \`const valEl = root.querySelector('.mg-val');
                  const barEl = root.querySelector('.mg-bar');
                  const waveEl = root.querySelector('.mg-wave');
                  return (time) => {
                    const t = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    valEl.textContent = (t * 120 + data.ch * 17.5).toFixed(2) + ' Hz';
                    barEl.style.width = ((Math.sin(t * 3 + data.ch) * 0.4 + 0.5) * 100).toFixed(1) + '%';
                    let pts = '';
                    for (let i = 0; i <= 26; i++) {
                      const px = i * 20;
                      const py = 70 + Math.sin(i * 0.45 + t * 6 + data.ch) * 52;
                      pts += px + ',' + py.toFixed(1) + ' ';
                    }
                    waveEl.setAttribute('points', pts.trim());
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
                html: '<div class="sp-wrap"><div class="sp-pill">PHASE 0</div><div class="sp-title">STATIC CONTENT</div></div>',
                css: ':scope .sp-wrap{width:100%;height:100%;padding:24px;border-radius:18px;background:#1e293b;border:3px solid #38bdf8;color:#f8fafc;font-family:sans-serif;display:flex;flex-direction:column;justify-content:center;gap:12px;box-sizing:border-box}:scope.p1 .sp-wrap{background:#14532d;border-color:#4ade80}:scope.p2 .sp-wrap{background:#7c2d12;border-color:#fb923c}:scope.p3 .sp-wrap{background:#3b0764;border-color:#c084fc}:scope .sp-pill{font-size:20px;font-weight:700;color:#e2e8f0}:scope .sp-title{font-size:38px;font-weight:800}',
                setup: \`const pillEl = root.querySelector('.sp-pill');
                  const titleEl = root.querySelector('.sp-title');
                  return (time) => {
                    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    const phase = Math.min(3, Math.floor(sec * 2 + 1e-6));
                    root.className = 'p' + phase;
                    pillEl.textContent = 'PHASE ' + phase;
                    titleEl.textContent = 'SPARSE STEP #' + (phase + 1);
                    titleEl.style.letterSpacing = '1px';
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
                html: '<div class="vb"><div class="vb-bars"><span></span><span></span><span></span></div><div class="vb-txt">HYPIT 3.5X</div><svg viewBox="0 0 60 60" width="52" height="52"><circle cx="30" cy="30" r="22" fill="none" stroke="#38bdf8" stroke-width="2"/><circle cx="30" cy="30" r="10" fill="#ffffff"/></svg></div>',
                css: ':scope .vb{width:100%;height:100%;padding:12px 16px;border-radius:10px;background:#0f172a;border:2px solid #ffffff;color:#ffffff;font-family:sans-serif;display:flex;align-items:center;justify-content:space-between;box-sizing:border-box}:scope .vb-bars{display:flex;gap:4px;height:44px}:scope .vb-bars span{width:4px;height:100%;background:#ffffff;display:block}:scope .vb-txt{font-size:18px;font-weight:800;letter-spacing:0.5px}',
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
                html: '<div class="nc-wrap"><canvas class="nc-canvas" width="320" height="100"></canvas></div>',
                css: ':scope .nc-wrap{width:100%;height:100%;background:#090d16;overflow:hidden}:scope .nc-canvas{display:block;width:320px;height:100px}',
                setup: \`const c = root.querySelector('.nc-canvas');
                  const ctx = c.getContext('2d');
                  return (time) => {
                    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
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
                html: '<div class="st-slide">WORK-STEALING TAIL SLIDE</div>',
                css: ':scope .st-slide{width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#1e293b;border:3px solid #64748b;border-radius:20px;color:#f8fafc;font-family:sans-serif;font-size:46px;font-weight:800;box-sizing:border-box}',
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
                      content: { kind: "html", visual: { html: '<div style="width:100%;height:100%;background:#ffffff"></div>' } },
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
                          content: { kind: "html", visual: { html: '<div style="width:100%;height:100%;background:#1040f0"></div>' } },
                        },
                        {
                          id: "card-red",
                          rect: { x: 100, y: 0, width: 100, height: 120 },
                          content: { kind: "html", visual: { html: '<div style="width:100%;height:100%;background:#f02020"></div>' } },
                        },
                        {
                          id: "card-yellow-clip",
                          rect: { x: 180, y: 0, width: 60, height: 120 },
                          content: { kind: "html", visual: { html: '<div style="width:100%;height:100%;background:#f0e010"></div>' } },
                        },
                      ],
                    },
                  },
                  {
                    id: "shared-badge",
                    rect: { x: 20, y: 150, width: 100, height: 100 },
                    content: { kind: "html", visual: { html: '<div style="width:100%;height:100%;background:#10e030"></div>' } },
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
      oracleRot90: await adopt(oracleRot90Path, "video/mp4"),
      oracleSar43: await adopt(oracleSar43Path, "video/mp4"),
      oracleColrBt601: await adopt(oracleColrBt601Path, "video/mp4"),
      oracleFullRangePc: await adopt(oracleFullRangePcPath, "video/mp4"),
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
      ...(opts.gain === undefined ? {} : { gain: opts.gain }),
      ...(opts.pan === undefined ? {} : { pan: opts.pan }),
      ...(opts.animations === undefined ? {} : { animations: opts.animations }),
      ...(opts.processes === undefined ? {} : { processes: opts.processes }),
    });

    const enforceWebCodecsDecode = (name, exec, opts = {}) => {
      assert(exec.capture === "webcodecs", `${name}: expected webcodecs capture, got ${exec.capture} (${exec.fallbackReason ?? ""})`);
      const t = exec.timings;
      assert(t !== undefined, `${name}: missing timings`);
      assert(t.tierCFrames === 0, `${name}: unexpected Tier C fallback (${t.tierCFrames} frames)`);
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
    await runExportCase({
      name: "01-classic-mp4-av",
      expectedFrames: 90,
      withAudio: true,
      expectAudio: true,
      smartRender: false,
      pictureTracks: [
        {
          id: "v1",
          role: "picture",
          enabled: true,
          items: [mediaItem("c1-v", assets.classicAv, 0, 3)],
        },
      ],
      audioTracks: [
        {
          id: "a1",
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
      smartRender: false,
      pictureTracks: [{
        id: "v1", role: "picture", enabled: true,
        items: [mediaItem("c2", assets.fmp4, 0, 3)],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("02-fmp4-bf3", exec),
    });

    // Case 3: 60fps fMP4 -> 30fps + 2x speed rate curve
    await runExportCase({
      name: "03-fmp4-60fps-2x",
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", role: "picture", enabled: true,
        items: [mediaItem("c3", assets.fmp460, 0, 2, { rateNum: 2, rateDen: 1 })],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("03-fmp4-60fps-2x", exec),
    });

    // Case 4a & 4b: MKV + MPEG-TS lossless remux + second export verifying remux cache reuse
    const remuxDir = join(cacheRoot, "render-remux");
    await runExportCase({
      name: "04a-mkv-ts-remux",
      expectedFrames: 60,
      pictureTracks: [{
        id: "v1", role: "picture", enabled: true,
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
      pictureTracks: [{
        id: "v1", role: "picture", enabled: true,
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
      pictureTracks: [{
        id: "v1", role: "picture", enabled: true,
        items: [mediaItem("c5", assets.rotatedVfr, 0, 2)],
      }],
      check: ({ exec }) => enforceWebCodecsDecode("05-rotated-vfr-pc", exec),
    });

    // Case 6: Dual-track video + @hypit/motion-fine dissolve transition + multi-pass shader + @hypit/color-fine grade
    await runExportCase({
      name: "06-dual-gpu-ops",
      expectedFrames: 90,
      pictureTracks: [
        {
          id: "v1", role: "picture", enabled: true,
          items: [
            mediaItem("c6a", assets.classicAv, 0, 2),
            mediaItem("c6b", assets.fmp4, 2, 1),
          ],
        },
        {
          id: "v2", role: "picture", enabled: true,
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
          id: "adj1", role: "filter", enabled: true,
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
      pictureTracks: [{
        id: "v1", role: "picture", enabled: true,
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
      pictureTracks: [
        {
          id: "v1", role: "picture", enabled: true,
          items: [mediaItem("c8v", assets.fmp4, 0, 3)],
        },
        {
          id: "img1", role: "picture", enabled: true,
          items: [mediaItem("c8png", assets.overlayPng, 0, 3, {
            layout: { x: 40, y: 40, width: 240, height: 80, fit: "contain" },
          })],
        },
        {
          id: "stk1", role: "sticker", enabled: true,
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
          id: "shp1", role: "shape", enabled: true,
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
          id: "txt1", role: "text", enabled: true,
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
          id: "cmp1", role: "component", enabled: true,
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
      pictureTracks: [
        {
          id: "v1", role: "picture", enabled: true,
          items: [mediaItem("c9v", assets.fmp4, 0, 2)],
        },
        {
          id: "c1", role: "component", enabled: true,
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
          id: "c2", role: "component", enabled: true,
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
      pictureTracks: [{
        id: "stk1", role: "sticker", enabled: true,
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
        pictureTracks: [{
          id: "v1", role: "picture", enabled: true,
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
        pictureTracks: [{
          id: "v1", role: "picture", enabled: true,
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
        picture: {
          canvas: { width: 1280, height: 720 },
          tracks: [
            {
              id: "sub-v1", role: "picture", enabled: true,
              items: [mediaItem("sub-cv", assets.classicAv, 0, 2)],
            },
          ],
          transitions: [],
        },
        audio: {
          tracks: [
            {
              id: "sub-a1", enabled: true,
              audioBus: "dialogue",
              gain: 0.85,
              sends: [{ to: "aux-tone", gain: 0.3 }],
              processes: [
                { id: "sub-a1-hp", operator: { package: "@hypit/audio-fine", symbol: "filter" }, enabled: true, parameters: { mode: "highpass", frequency: 120, width: 1200 } },
              ],
              items: [audioMediaItem("sub-ca1", assets.classicAv, 0, 2)],
            },
            {
              id: "sub-a2", enabled: true,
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
          id: "v1", role: "picture", enabled: true,
          items: [{
            id: "root-comp-v", kind: "present", source: "composition", composition: "sub-av",
            start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
            picture: { layout: fullLayout() },
          }],
        },
      ],
      audioTracks: [
        {
          id: "a1", enabled: true,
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
        pictureTracks: [
          { id: "v1", role: "picture", enabled: true, items: [mediaItem("c17-bg", assets.classicAv, 0, 3)] },
          { id: "sub-main", role: "subtitle", enabled: true, items: [...zhEnTrack.items, ...koTrack.items] },
          { id: "sub-phrase", role: "subtitle", enabled: true, items: [...phraseTrack.items] },
          { id: "text-title", role: "text", enabled: true, items: [fineKineticTitle] },
        ],
        check: async ({ exec, outPath }) => {
          enforceWebCodecsDecode("17-multilingual-captions-and-text", exec);
          const htmlRast = exec.timings?.htmlLeafRasterizations ?? 999;
          assert(htmlRast >= 4 && htmlRast <= 12,
            `17-multilingual-captions-and-text: expected GPU sprite-atlas htmlRast in [4..12], got ${htmlRast}`);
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
    const dspMixProject = {
      pictureTracks: [
        {
          id: "v1", role: "picture", enabled: true,
          items: [mediaItem("c14-v", assets.classicAv, 0, 2)],
        },
      ],
      audioTracks: [
        {
          id: "a-voice", enabled: true,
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
          id: "a-music", enabled: true,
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
      pictureTracks: dspMixProject.pictureTracks,
      audioTracks: dspMixProject.audioTracks,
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
          id: alphaProject.compositions[0].id,
          name: alphaProject.compositions[0].name,
          picture: {
            canvas: { width: 640, height: 360 },
            tracks: [
              {
                id: "stk1", role: "sticker", enabled: true,
                items: [{
                  id: "alpha-logo", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                  picture: { layout: { x: 120, y: 100, width: 400, height: 140, fit: "contain" } },
                }],
              },
            ],
            transitions: [],
          },
          audio: {
            tracks: [
              {
                id: "a1", enabled: true,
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
      assert(warmAfter16a.launches === warmBefore16.launches && warmAfter16a.reuses > warmBefore16.reuses,
        `16a-alpha-prores4444: expected warm worker reuse without cold Chromium launch, before=${JSON.stringify(warmBefore16)} after=${JSON.stringify(warmAfter16a)}`);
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
        measurePictures: renderRuntime.video.measurePictures,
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
        tierC: String(movRes.execution.timings?.tierCFrames ?? 0),
        resets: movRes.execution.timings?.decoderResets ?? 0,
        surf: movRes.execution.timings?.peakSurfaces ?? 0,
        htmlRast: movRes.execution.timings?.htmlLeafRasterizations ?? 0,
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
        assert(warmAfter16b.launches === warmBefore16.launches && warmAfter16b.reuses > warmAfter16a.reuses,
          `16b-alpha-vp9-webm: expected warm worker reuse without cold launch, after16a=${JSON.stringify(warmAfter16a)} after16b=${JSON.stringify(warmAfter16b)}`);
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
          tierC: String(webmRes.execution.timings?.tierCFrames ?? 0),
          resets: webmRes.execution.timings?.decoderResets ?? 0,
          surf: webmRes.execution.timings?.peakSurfaces ?? 0,
          htmlRast: webmRes.execution.timings?.htmlLeafRasterizations ?? 0,
          staticReuse: webmRes.execution.timings?.staticReuseFrames ?? 0,
          minYavg: 0, maxYdif: 0,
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
          id: animProject.compositions[0].id,
          name: animProject.compositions[0].name,
          picture: {
            canvas: { width: 640, height: 360 },
            tracks: [
              {
                id: "v1", role: "picture", enabled: true,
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
                id: "fx1", role: "effect", enabled: true,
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
                id: "flt1", role: "filter", enabled: true,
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
                id: "cmp1", role: "component", enabled: true,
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
            ],
            transitions: [],
          },
          audio: {
            tracks: [
              {
                id: "a1", enabled: true,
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
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0,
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
              id: "a1", enabled: true, audioBus: "bus-a",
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
          picture: {
            ...motionBase.compositions[0].picture,
            tracks: [{
              id: "v-path", role: "picture", enabled: true,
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
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 19: Shared remux cache reuse across export & preview + preview host-frame-stream decode
    {
      const rT0 = performance.now();
      const remuxCountBefore = (await readdir(remuxDir).catch(() => [])).length;
      const previewBase = createNleProject({
        id: "p19",
        name: "Preview Rendition Check",
        canvas: { width: 640, height: 360 },
      });
      const previewItems = [
        mediaItem("c19-mkv", assets.mkv, 0, 1, { width: 640, height: 360 }),
        mediaItem("c19-tierc", assets.tierCMov, 1, 1, { width: 640, height: 360 }),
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
              role: "picture",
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
        await programme.document(projection.generation, 0);
        const remuxCountAfter = (await readdir(remuxDir).catch(() => [])).length;
        assert(remuxCountAfter === remuxCountBefore,
          `19-preview-remux-reuse: preview unexpectedly duplicated remux cache (${remuxCountBefore} -> ${remuxCountAfter})`);
        const renditions = await programme.renditions(projection.generation, expectedWindowKey);
        const entries = Object.entries(renditions.sourceRenditions);
        const tierCPng = await programme.sourceFrame(projection.generation, expectedWindowKey, entries[1][0], 30, new AbortController().signal);
        assert(tierCPng.byteLength > 100 && tierCPng[0] === 137 && tierCPng[1] === 80 && tierCPng[2] === 78 && tierCPng[3] === 71,
          `19-preview-remux-reuse: expected valid PNG from preview Tier-C stream, got ${tierCPng.byteLength} bytes`);
        if (assets.vp9Webm !== undefined) {
          const webmPng = await programme.sourceFrame(projection.generation, expectedWindowKey, entries[2][0], 60, new AbortController().signal);
          assert(webmPng.byteLength > 100 && webmPng[0] === 137 && webmPng[1] === 80 && webmPng[2] === 78 && webmPng[3] === 71,
            `19-preview-remux-reuse: expected valid PNG from preview WebM stream, got ${webmPng.byteLength} bytes`);
        }
      } finally {
        await programme.close();
      }
      const rWallMs = Math.round(performance.now() - rT0);
      console.log(`  PASS 19-preview-remux-reuse | shared-remux-hit + preview host-frame-stream PNGs | ${(rWallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "19-preview-remux-reuse",
        frames: 1, wallMs: rWallMs, fps: 0,
        capture: "preview", encoder: "host-frame-stream",
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 20: Three-way Reference Oracle pixel parity (FFmpeg ground truth vs Preview WebGPU vs WebCodecs MP4 Export)
    // Covers: 90deg clockwise tkhd rotation, SAR=4:3 contain geometry, container colr BT.601 normalization,
    // BT.709 Full-Range (pc) dynamic range, unified default #000000 backdrop, and WebCodecs VUI colorimetry.
    {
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
              { id: "v1", role: "picture", enabled: true, items: [mediaItem("o-rot90", assets.oracleRot90, 0, 1, { layout: { x: 0, y: 20, width: 180, height: 320, fit: "fill" } })] },
              { id: "v2", role: "picture", enabled: true, items: [mediaItem("o-sar43", assets.oracleSar43, 0, 1, { layout: { x: 200, y: 0, width: 240, height: 180, fit: "contain" } })] },
              { id: "v3", role: "picture", enabled: true, items: [mediaItem("o-bt601", assets.oracleColrBt601, 0, 1, { layout: { x: 200, y: 190, width: 210, height: 160, fit: "fill" } })] },
              { id: "v4", role: "picture", enabled: true, items: [mediaItem("o-pc", assets.oracleFullRangePc, 0, 1, { layout: { x: 430, y: 190, width: 210, height: 160, fit: "fill" } })] },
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
        tierC: String(exportObs.result.execution.timings?.tierCFrames ?? 0),
        resets: exportObs.result.execution.timings?.decoderResets ?? 0,
        surf: exportObs.result.execution.timings?.peakSurfaces ?? 0,
        htmlRast: exportObs.result.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: exportObs.result.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 21: Unified PictureNodeContract (u_time-only WGSL shader non-static, refcounted alpha-mix DAG,
    // and sequential stateful canvas-leaf contiguous single-worker alpha export)
    {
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
                id: "v1", role: "component", enabled: true,
                items: [{
                  id: "c21-shader", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "utime-ramp" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } },
                }],
              },
              {
                id: "adj1", role: "filter", enabled: true,
                items: [{
                  id: "c21-adj", kind: "adjust",
                  start: sec(0), duration: sec(1), enabled: true,
                  operator: { package: "@hypit/color-fine", symbol: "grade" },
                  parameters: { exposure: 2.0, saturation: -1 },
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
        encodeMs: dagExportRes.execution.timings?.encodeMs ?? 0, tierC: "0", resets: 0, surf: 0, htmlRast: 0,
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
              id: "v1", role: "component", enabled: true,
              items: [{
                id: "c21-seq", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "sequential-counter" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: {},
                picture: { layout: { x: 20, y: 120, width: 600, height: 120, fit: "fill" } },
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
        tierC: String(seqRes.execution.timings?.tierCFrames ?? 0),
        resets: seqRes.execution.timings?.decoderResets ?? 0,
        surf: seqRes.execution.timings?.peakSurfaces ?? 0,
        htmlRast: seqRes.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: seqRes.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 22: Hardware trilinear 3D LUT + inline vignette/grain single-pass + downsampled clarity parity
    {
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
                id: "v1", role: "picture", enabled: true,
                items: [mediaItem("c22-src", assets.oracleColrBt601, 0, 1, {
                  layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" },
                })],
              },
              {
                id: "adj1", role: "filter", enabled: true,
                items: [{
                  id: "c22-grade", kind: "adjust",
                  start: sec(0), duration: sec(1), enabled: true,
                  operator: { package: "@hypit/color-fine", symbol: "grade" },
                  assets: { lut: lutAdopted.reference },
                  parameters: {
                    lut: { amount: 1 },
                    vignette: 0.7,
                    grain: 0.2,
                  },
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
                id: "adj1", role: "filter", enabled: true,
                items: [{
                  id: "c22-clarity", kind: "adjust",
                  start: sec(0), duration: sec(1), enabled: true,
                  operator: { package: "@hypit/color-fine", symbol: "grade" },
                  parameters: { clarity: 0.75, sharpen: 0.4, vignette: 0.4 },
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
        tierC: String(c22ExpRes.execution.timings?.tierCFrames ?? 0),
        resets: c22ExpRes.execution.timings?.decoderResets ?? 0,
        surf: c22ExpRes.execution.timings?.peakSurfaces ?? 0,
        htmlRast: 0,
        staticReuse: c22ExpRes.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 23: Stage 3 ExecutionPlan & Unified RenderCache
    // (a) Checkpointable sequential backward-scrub parity across preroll limit
    // (b) Multi-slice continuous sequential segment rollout + lossless cached-segment export reuse
    // (c) Straight-alpha heavy subtree cache surviving upper-track edits
    {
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
              id: "v1", role: "component", enabled: true,
              items: [{
                id: "c23-cp", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "sequential-checkpoint" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: {},
                picture: { layout: { x: 20, y: 120, width: 600, height: 120, fit: "fill" } },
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
              id: "v1", role: "component", enabled: true,
              items: [{
                id: "c23-roll", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "sequential-checkpoint" },
                start: sec(0), duration: sec(5), enabled: true, sourceTime: linearMap(5, 1),
                parameters: {},
                picture: { layout: { x: 20, y: 120, width: 600, height: 120, fit: "fill" } },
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
      assert(warmAfterSubtree.launches === warmBeforeSubtree.launches && warmAfterSubtree.reuses > warmBeforeSubtree.reuses,
        `23c-subtree-cache: expected warm worker reuse without cold Chromium launch, before=${JSON.stringify(warmBeforeSubtree)} after=${JSON.stringify(warmAfterSubtree)}`);
      assert(subtreeHit.frameCount === 60 && subtreeHit.interpretation.picture.alphaMode === "straight",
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
                id: "v2", role: "picture", enabled: true,
                items: [mediaItem("c23-upper", assets.overlayPng, 0, 2, {
                  layout: { x: 420, y: 20, width: 180, height: 80, fit: "fill" },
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
        tierC: String(subExpRes.execution.timings?.tierCFrames ?? 0),
        resets: subExpRes.execution.timings?.decoderResets ?? 0,
        surf: subExpRes.execution.timings?.peakSurfaces ?? 0,
        htmlRast: 0,
        staticReuse: 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 24: Stage 3 Smart Render (-c:v copy rough-cut pass-through) & Multi-Worker Parallel WebCodecs Concat
    {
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
                id: "v1", role: "picture", enabled: true,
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
                id: "a1", enabled: true,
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
                id: "v1", role: "picture", enabled: true,
                items: [
                  mediaItem("c24-p1", assets.classicAv, 0, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c24-p2", assets.classicAv, 3, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                ],
              },
              {
                id: "adj1", role: "filter", enabled: true,
                items: [{
                  id: "c24-grade", kind: "adjust",
                  start: sec(0), duration: sec(6), enabled: true,
                  operator: { package: "@hypit/color-fine", symbol: "grade" },
                  parameters: { exposure: 0.2, contrast: 0.1 },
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
          gpuRenderer: parRes.execution.gpuRenderer,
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
                id: "v1", role: "picture", enabled: true,
                items: [
                  mediaItem("c24c-1", assets.classicAv, 0, 2, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c24c-2", assets.classicAv, 2, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c24c-3", assets.classicAv, 5, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                ],
              },
              {
                id: "adj1", role: "filter", enabled: true,
                items: [{
                  id: "c24c-grade", kind: "adjust",
                  start: sec(0), duration: sec(8), enabled: true,
                  operator: { package: "@hypit/color-fine", symbol: "grade" },
                  parameters: { exposure: 0.15, contrast: 0.08 },
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              id: "a1", enabled: true,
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
        measurePictures: renderRuntime.video.measurePictures,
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
          gpuRenderer: partialRes.execution.gpuRenderer,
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
              id: "v1", role: "picture", enabled: true,
              items: [
                mediaItem("c24d-1", assets.classicAv, 0, 3, { layout: { x: 80, y: 45, width: 480, height: 270, fit: "fill" } }),
                mediaItem("c24d-2", assets.classicAv, 3, 3, { layout: { x: 80, y: 45, width: 480, height: 270, fit: "fill" } }),
              ],
            }],
          },
          audio: {
            tracks: [{
              id: "a1", enabled: true,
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
          gpuRenderer: parAlphaRes.execution.gpuRenderer,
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
        tierC: String(partialRes.execution.timings?.tierCFrames ?? 0),
        resets: partialRes.execution.timings?.decoderResets ?? 0,
        surf: partialRes.execution.timings?.peakSurfaces ?? 0,
        htmlRast: 0,
        staticReuse: 0,
        minYavg: partialStats.minYavg, maxYdif: partialStats.maxYdif,
      });
    }

    // Case 25: Track/item `enabled` selects active programme membership (no disabled tail padding,
    // disabled transition participants bypass cleanly, nested compositions with disabled tracks stay valid)
    {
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
                  id: "v1", role: "picture", enabled: true,
                  items: [
                    mediaItem("c25-active", assets.classicAv, 0, 1, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                    { ...mediaItem("c25-disabled-tail", assets.classicAv, 1, 2, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }), enabled: false },
                  ],
                },
                {
                  id: "v-nested", role: "picture", enabled: true,
                  items: [{
                    id: "c25-nested-off", kind: "present", source: "composition", composition: "c25-sub-off",
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    picture: { layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "v-disabled-track", role: "picture", enabled: false,
                  items: [
                    mediaItem("c25-track-off", assets.classicAv, 0, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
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
                  id: "a-disabled-track", enabled: false,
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
                id: "sub-v1", role: "picture", enabled: false,
                items: [
                  mediaItem("c25-sub-clip", assets.classicAv, 0, 2, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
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
        tierC: String(res25.execution.timings?.tierCFrames ?? 0),
        resets: res25.execution.timings?.decoderResets ?? 0,
        surf: res25.execution.timings?.peakSurfaces ?? 0,
        htmlRast: 0,
        staticReuse: res25.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats25.minYavg, maxYdif: stats25.maxYdif,
      });
    }

    // Case 26: Complete blend-mode channels (HSL color/luminosity + source-atop clipping +
    // stencil-alpha multi-layer cutout + silhouette-alpha punch-out + nested composition isolation + Preview/Export parity)
    {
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
          layout: { x, y, width, height, fit: "fill" },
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
          layout: { x, y, width, height, fit: "fill" },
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
                  id: "v-bg", role: "shape", enabled: true,
                  items: [shapeItem("c26-bg", "#103080", 0, 0, 640, 360)],
                },
                // Top-left: nested source-atop clipping mask
                {
                  id: "v-tl", role: "picture", enabled: true,
                  items: [nestedItem("c26-tl", "c26-atop", 0, 0, 320, 180)],
                },
                // Top-right: nested stencil-alpha cutting two layers at once
                {
                  id: "v-tr", role: "picture", enabled: true,
                  items: [nestedItem("c26-tr", "c26-stencil", 320, 0, 320, 180)],
                },
                // Bottom-left: nested silhouette-alpha punching a transparent hole
                {
                  id: "v-bl", role: "picture", enabled: true,
                  items: [nestedItem("c26-bl", "c26-silhouette", 0, 180, 320, 180)],
                },
                // Bottom-right left half: HSL color blend (red hue/sat on mid-gray luma)
                {
                  id: "v-br-l-base", role: "shape", enabled: true,
                  items: [shapeItem("c26-hsl-c-base", "#808080", 320, 180, 160, 180)],
                },
                {
                  id: "v-br-l-top", role: "shape", enabled: true,
                  items: [shapeItem("c26-hsl-c-top", "#ff0000", 320, 180, 160, 180, { blendMode: "color" })],
                },
                // Bottom-right right half: HSL luminosity blend (bright neutral luma on dark red)
                {
                  id: "v-br-r-base", role: "shape", enabled: true,
                  items: [shapeItem("c26-hsl-l-base", "#661010", 480, 180, 160, 180)],
                },
                {
                  id: "v-br-r-top", role: "shape", enabled: true,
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
                { id: "atop-base", role: "shape", enabled: true, items: [shapeItem("c26-atop-mask", "#ffffff", 60, 40, 200, 100)] },
                { id: "atop-fill", role: "shape", enabled: true, items: [shapeItem("c26-atop-red", "#ff2020", 0, 0, 320, 180, { blendMode: "source-atop" })] },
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
                { id: "st-l1", role: "shape", enabled: true, items: [shapeItem("c26-st-green", "#10e030", 0, 0, 160, 180)] },
                { id: "st-l2", role: "shape", enabled: true, items: [shapeItem("c26-st-yellow", "#f0e010", 160, 0, 160, 180)] },
                { id: "st-cut", role: "shape", enabled: true, items: [shapeItem("c26-st-box", "#ffffff", 60, 40, 200, 100, { blendMode: "stencil-alpha" })] },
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
                { id: "sil-base", role: "shape", enabled: true, items: [shapeItem("c26-sil-mag", "#e020d0", 0, 0, 320, 180)] },
                { id: "sil-hole", role: "shape", enabled: true, items: [shapeItem("c26-sil-cut", "#ffffff", 80, 40, 160, 100, { blendMode: "silhouette-alpha" })] },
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
        tierC: "0", resets: 0, surf: res26.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res26.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res26.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // 27. Phase 1 Slice 1B: First-class animated path, GPU path-mask (morph + boolean + feather + expansion + split),
    //     ordered @hypit/motion-fine#media-matte (<asset-input>), and @hypit/picture-elements#shape (Trim Paths + Repeater + Path).
    {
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
                id: "c27-bg", role: "shape", enabled: true,
                items: [{
                  id: "c27-bg-item", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "rectangle", fill: { color: "#102040", opacity: 1 } },
                  picture: { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } },
                }],
              },
              // Q1 (top-left 0..320, 0..180): @hypit/motion-fine#mask (triangle -> rect path morph + subtracted center hole + feather + expansion) ordered BEFORE shadow
              {
                id: "c27-q1", role: "shape", enabled: true,
                items: [{
                  id: "c27-mask-rect", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "rectangle", fill: { color: "#f02020", opacity: 1 } },
                  picture: {
                    layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" },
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
              // Q2 (top-right 320..640, 0..180): @hypit/motion-fine#media-matte with luma <asset-input>
              {
                id: "c27-q2", role: "shape", enabled: true,
                items: [{
                  id: "c27-media-matte-rect", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "shape" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { kind: "rectangle", fill: { color: "#10e040", opacity: 1 } },
                  picture: {
                    layout: { x: 320, y: 0, width: 320, height: 180, fit: "fill" },
                    processes: [{
                      id: "p-luma-matte",
                      operator: { package: "@hypit/motion-fine", symbol: "media-matte" },
                      enabled: true,
                      assets: { matte: { path: lumaMatteAsset } },
                      parameters: { channel: "luma", invert: false, feather: 4, opacity: 100, fit: "fill" },
                    }],
                  },
                }],
              },
              // Q3 (bottom-left 0..320, 180..360): @hypit/picture-elements#shape animated Trim Paths on circle stroke
              {
                id: "c27-q3", role: "shape", enabled: true,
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
                  picture: { layout: { x: 90, y: 200, width: 140, height: 140, fit: "fill" } },
                }],
              },
              // Q4 (bottom-right 320..640, 180..360): @hypit/picture-elements#shape kind="path" + animated Repeater
              {
                id: "c27-q4", role: "shape", enabled: true,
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
                  picture: { layout: { x: 320, y: 180, width: 320, height: 180, fit: "fill" } },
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
        tierC: "0", resets: 0, surf: res27.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res27.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res27.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // 28. Phase 1 Slice 1C: Self-contained <mask kind="path|media"> on <adjust> and Picture <process>
    //     (animated Power Window + add/subtract + feather + item.split, invert with partial active window,
    //      Item <process> local mask + activeRange, media luma feathered mask, Preview vs Export parity).
    {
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
                  id: "c28-q1-bg", role: "shape", enabled: true,
                  items: [{
                    id: "c28-q1-bg-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#b82020", opacity: 1 } },
                    picture: { layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" } },
                  }],
                },
                // Q1 <adjust>: animated Power Window (add expanding box + subtract center hole + feather: 2), split at t=0.5s
                {
                  id: "c28-q1-filter", role: "filter", enabled: true,
                  items: [{
                    id: "c28-q1-adj", kind: "adjust",
                    start: sec(0), duration: sec(1), enabled: true,
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    parameters: { exposure: 2.2, saturation: -1 },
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
                  id: "c28-q2-host", role: "picture", enabled: true,
                  items: [{
                    id: "c28-q2-comp-item", kind: "present", source: "composition", composition: "c28-q2-comp",
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    picture: { layout: { x: 320, y: 0, width: 320, height: 180, fit: "fill" } },
                  }],
                },
                // Q3 (bottom-left 0..320, 180..360): blue Item with local masked <process> + activeRange [0.5s, 1.0s]
                {
                  id: "c28-q3-track", role: "shape", enabled: true,
                  items: [{
                    id: "c28-q3-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#2040d0", opacity: 1 } },
                    picture: {
                      layout: { x: 0, y: 180, width: 320, height: 180, fit: "fill" },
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
                  id: "c28-q4-host", role: "picture", enabled: true,
                  items: [{
                    id: "c28-q4-comp-item", kind: "present", source: "composition", composition: "c28-q4-comp",
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    picture: { layout: { x: 320, y: 180, width: 320, height: 180, fit: "fill" } },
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
                  id: "q2-bg", role: "shape", enabled: true,
                  items: [{
                    id: "q2-bg-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#b82020", opacity: 1 } },
                    picture: { layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "q2-adj-track", role: "filter", enabled: true,
                  items: [{
                    id: "c28-q2-adj", kind: "adjust",
                    start: sec(1, 5), duration: sec(4, 5), enabled: true,
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    parameters: { exposure: 2.2, saturation: -1 },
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
                  id: "q4-bg", role: "shape", enabled: true,
                  items: [{
                    id: "q4-bg-item", kind: "present", source: "component",
                    component: { package: "@hypit/picture-elements", symbol: "shape" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                    parameters: { kind: "rectangle", fill: { color: "#189830", opacity: 1 } },
                    picture: { layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" } },
                  }],
                },
                {
                  id: "q4-adj-track", role: "filter", enabled: true,
                  items: [{
                    id: "c28-q4-adj", kind: "adjust",
                    start: sec(0), duration: sec(1), enabled: true,
                    operator: { package: "@hypit/color-fine", symbol: "grade" },
                    parameters: { exposure: 2.4, saturation: -1 },
                    mask: {
                      kind: "media",
                      asset: { path: lumaMaskAsset },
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
        tierC: "0", resets: 0, surf: res28.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res28.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res28.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 29: Separated <picture> / <audio> domains + first-class acoustic <crossfade> (equal-power vs linear)
    //          + paired Picture <transition> + canonical SVML round-trip + native WebAudio preview plan
    {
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
              id: "v1", role: "picture", enabled: true,
              items: [
                mediaItem("c29-v1", assets.classicAv, 0, 1, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                mediaItem("c29-v2", assets.fmp4, 1, 1, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                mediaItem("c29-v3", assets.classicAv, 2, 1, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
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
              id: "a1", enabled: true,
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
              id: "a1", enabled: true,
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
        tierC: String(res29.execution.timings?.tierCFrames ?? 0),
        resets: res29.execution.timings?.decoderResets ?? 0,
        surf: res29.execution.timings?.peakSurfaces ?? 0,
        htmlRast: 0,
        staticReuse: res29.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Shared RGB24 extraction / PSNR helpers for HTML-in-Canvas and work-stealing verification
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

    // Case 30: Modular HTML leaf rasterizer — sparse MutationObserver filtering, 3.5x zoomed vector sharpness,
    //          and nested <canvas> pixel updates inside an html-leaf (with Preview vs Export parity)
    {
      const c30T0 = performance.now();

      // 30a: Sparse no-op DOM writes (4 phases over 60f) -> MutationObserver skips no-op frames
      const base30a = createNleProject({ id: "case-30a-sparse", name: "30a-sparse-noop", canvas: { width: 1280, height: 720 } });
      const proj30a = {
        ...base30a,
        compositions: [{
          ...base30a.compositions[0],
          picture: {
            ...base30a.compositions[0].picture,
            tracks: [{
              id: "mg-sparse", role: "component", enabled: true,
              items: [{
                id: "sparse-card", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-sparse-noop-card" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: {},
                picture: { layout: { x: 320, y: 250, width: 640, height: 220, fit: "contain" } },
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
      const rasts30a = res30a.execution.timings?.htmlLeafRasterizations ?? 0;
      assert(rasts30a >= 4 && rasts30a <= 6, `30a-sparse-noop: expected 4..6 htmlRast (no-op writes must hit cache), got ${rasts30a}`);
      const [s5, s25, s50] = await Promise.all([
        extractFrameRgb24(res30a.resource.address, 5),
        extractFrameRgb24(res30a.resource.address, 25),
        extractFrameRgb24(res30a.resource.address, 50),
      ]);
      assert(computeRgbPsnr(s5, s25) < 32 && computeRgbPsnr(s25, s50) < 32,
        `30a-sparse-noop: expected visible phase transitions across sparse updates`);

      // 30b: 1.0x -> 3.5x zoom supersampling + nested <canvas> inside html-leaf + Preview vs Export parity
      const base30b = createNleProject({ id: "case-30b-zoom-nested", name: "30b-zoom-and-nested-canvas", canvas: { width: 1280, height: 720 } });
      const proj30b = {
        ...base30b,
        compositions: [{
          ...base30b.compositions[0],
          picture: {
            ...base30b.compositions[0].picture,
            tracks: [
              {
                id: "mg-zoom", role: "component", enabled: true,
                items: [{
                  id: "zoom-badge", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-vector-badge" },
                  start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                  parameters: {},
                  picture: {
                    layout: { x: 520, y: 270, width: 240, height: 90, anchorX: 0.5, anchorY: 0.5, fit: "contain" },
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
                id: "mg-nested", role: "component", enabled: true,
                items: [{
                  id: "nested-canvas", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-nested-canvas-leaf" },
                  start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                  parameters: {},
                  picture: { layout: { x: 480, y: 580, width: 320, height: 100, fit: "contain" } },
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
      console.log(`  PASS 30-html-leaf-hic-zoom-and-nested-canvas | sparseRast=${rasts30a}/60f | zoomGrad=${maxHorizGrad} | nestedCanvas=moved | P-E=${parityPsnr30b}dB | ${(c30WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "30-html-leaf-hic-zoom-and-nested-canvas",
        frames: 105, wallMs: c30WallMs, fps: res30b.execution.throughputFps ?? 0,
        capture: res30b.execution.capture, encoder: res30b.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: res30b.execution.timings?.decodeMs ?? 0,
        renderMs: res30b.execution.timings?.renderMs ?? 0,
        encodeMs: res30b.execution.timings?.encodeMs ?? 0,
        tierC: "0", resets: 0, surf: res30b.execution.timings?.peakSurfaces ?? 0,
        htmlRast: rasts30a + (res30b.execution.timings?.htmlLeafRasterizations ?? 0),
        staticReuse: res30b.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 31: Uneven heavy-MG + light-tail AV work-stealing parallel export + single-pass Raw Annex-B mux
    {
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
                id: `ws-ch-${idx}`, role: "component", enabled: true,
                items: [{
                  id: `ws-card-${idx}`, kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
                  parameters: { channelIndex: idx },
                  picture: { layout: { x: pos.x, y: pos.y, width: 580, height: 300, fit: "contain" } },
                }],
              })),
              {
                id: "ws-tail", role: "component", enabled: true,
                items: [{
                  id: "ws-slide", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-static-slide" },
                  start: sec(4), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
                  parameters: {},
                  picture: { layout: { x: 160, y: 240, width: 960, height: 240, fit: "contain" } },
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              id: "ws-a1", enabled: true,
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
      const rasts31 = res31.execution.timings?.htmlLeafRasterizations ?? 0;
      const workers31 = res31.execution.timings?.parallelWorkers ?? 1;
      const maxRasts31 = 480 + Math.max(4, workers31 + 2);
      assert(rasts31 >= 481 && rasts31 <= maxRasts31,
        `31-uneven-workstealing-av: expected 481..${maxRasts31} htmlRast for ${workers31} workers (verifies sibling syncDocument + static slide reuse), got ${rasts31}`);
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
      console.log(`  PASS 31-uneven-workstealing-av | 240f AV | workers=${workers31} | htmlRast=${rasts31} | ${res31.execution.throughputFps} fps | ${(c31WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "31-uneven-workstealing-av",
        frames: 240, wallMs: c31WallMs, fps: res31.execution.throughputFps ?? 0,
        capture: res31.execution.capture, encoder: `webcodecs(${workers31}w)`,
        decMode: "-", decodeMs: res31.execution.timings?.decodeMs ?? 0,
        renderMs: res31.execution.timings?.renderMs ?? 0,
        encodeMs: res31.execution.timings?.encodeMs ?? 0,
        tierC: "0", resets: 0, surf: res31.execution.timings?.peakSurfaces ?? 0,
        htmlRast: rasts31, staticReuse: res31.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 32: Double-buffered async staging readback + ?repeat=N state-machine boundaries (1-frame + static/dynamic alternation in raw-rgba ProRes 4444)
    {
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
                id: "v1-media", role: "picture", enabled: true,
                items: [
                  {
                    ...mediaItem("c32-d1", assets.classicAv, 0, 1, { layout: { x: 100, y: 60, width: 440, height: 240, fit: "fill" } }),
                    start: sec(15, 30), duration: sec(10, 30), sourceTime: linearMap(10, 30, 0, 30),
                  },
                  {
                    ...mediaItem("c32-d2", assets.classicAv, 0, 1, { layout: { x: 100, y: 60, width: 440, height: 240, fit: "fill" } }),
                    start: sec(40, 30), duration: sec(10, 30), sourceTime: linearMap(10, 30, 30, 30),
                  },
                ],
              },
              {
                id: "v1-static", role: "component", enabled: true,
                items: [
                  {
                    id: "c32-s1", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(0, 30), duration: sec(15, 30), enabled: true, sourceTime: linearMap(15, 30),
                    parameters: {},
                    picture: { layout: { x: 80, y: 80, width: 480, height: 200, fit: "contain" } },
                  },
                  {
                    id: "c32-s2", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "mg-static-slide" },
                    start: sec(25, 30), duration: sec(15, 30), enabled: true, sourceTime: linearMap(15, 30),
                    parameters: {},
                    picture: { layout: { x: 80, y: 80, width: 480, height: 200, fit: "contain" } },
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
      assert(warmAfter32.launches === warmBefore32.launches && warmAfter32.reuses >= warmBefore32.reuses + 2,
        `32-raw-readback: expected warm worker reuse without cold launch, before=${JSON.stringify(warmBefore32)} after=${JSON.stringify(warmAfter32)}`);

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
        tierC: String(res32b.execution.timings?.tierCFrames ?? 0),
        resets: res32b.execution.timings?.decoderResets ?? 0,
        surf: res32b.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res32b.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: static32b,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 33: Cross-sink equivalence — encoded-h264 (WebCodecs) vs raw-rgba (FFmpeg libx264 fallback)
    {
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
                id: "v1", role: "picture", enabled: true,
                items: [mediaItem("c33-v", assets.classicAv, 0, 1, { layout: { x: 40, y: 30, width: 420, height: 240, fit: "fill" } })],
              },
              {
                id: "stk1", role: "sticker", enabled: true,
                items: [{
                  id: "c33-logo", kind: "present", source: "component",
                  component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
                  picture: { layout: { x: 260, y: 180, width: 320, height: 120, fit: "contain" }, opacity: 0.75 },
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
        measurePictures: renderRuntime.video.measurePictures,
      });
      const prog33 = comp33.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        canvas: { width: 640, height: 360, background: "#183050", alpha: "opaque" },
      });
      const rawLibx264Path = join(workDir, "33-raw-libx264.mp4");
      let raw33Detail;
      const warm33 = new LocalWarmRenderWorker();
      try {
        await renderHtmlVisualLocally({
          backend: chromiumHtmlBackend(),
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
        tierC: String(raw33Detail?.timings?.tierCFrames ?? 0),
        resets: raw33Detail?.timings?.decoderResets ?? 0,
        surf: raw33Detail?.timings?.peakSurfaces ?? 0,
        htmlRast: raw33Detail?.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: raw33Detail?.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 34: Mixed 3-kind plan (sequential + cached + parallel), warm cross-resolution/alpha switch, and mid-export cancel recovery
    {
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
                id: "v1-media", role: "picture", enabled: true,
                items: [
                  mediaItem("c34-mid-cached", assets.classicAv, 1, 2, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c34-tail-1", assets.classicAv, 3, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                  mediaItem("c34-tail-2", assets.classicAv, 6, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                ],
              },
              {
                id: "v1-seq", role: "component", enabled: true,
                items: [{
                  id: "c34-seq", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "sequential-counter" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: {},
                  picture: { layout: { x: 20, y: 120, width: 600, height: 120, fit: "fill" } },
                }],
              },
              {
                id: "adj1", role: "filter", enabled: true,
                items: [{
                  id: "c34-grade", kind: "adjust",
                  start: sec(1), duration: sec(8), enabled: true,
                  operator: { package: "@hypit/color-fine", symbol: "grade" },
                  parameters: { exposure: 0.12, contrast: 0.06 },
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
        measurePictures: renderRuntime.video.measurePictures,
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
          gpuRenderer: res34a.execution.gpuRenderer,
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
      assert(warmAfterResize.launches === warmBefore34.launches,
        `34b-warm-resize: warm Chromium relaunched unexpectedly (${warmBefore34.launches} -> ${warmAfterResize.launches})`);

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
      assert(warmAfter34d.launches === warmBefore34.launches,
        `34d-post-cancel-recovery: warm worker relaunched after cancel (${warmBefore34.launches} -> ${warmAfter34d.launches})`);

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
        tierC: String(res34a.execution.timings?.tierCFrames ?? 0),
        resets: res34a.execution.timings?.decoderResets ?? 0,
        surf: res34a.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res34a.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res34a.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats34d.minYavg, maxYdif: stats34d.maxYdif,
      });
    }

    // Case 35: Phase 2A — 10-bit HLG HDR + 8-bit Camera Log GPU CST & `asset.reinterpret` invalidation
    //          + Premultiplied Alpha (auto-detect + ProRes 4444) + Multi-Audio-Stream SVML `stream="..."`
    {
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

      // --- 35a: 10-bit HLG BT.2020 HDR adoption, host-frame-stream routing, SDR proxy parity ---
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
      assert(hlgDeliveryRendition.transport === "host-frame-stream",
        `35a-hlg10: expected host-frame-stream for 10-bit HLG delivery, got ${hlgDeliveryRendition.transport}`);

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
              id: "v1", role: "picture", enabled: true,
              items: [mediaItem("clip-hlg", hlgAsset, 0, 1, { layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" } })],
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
      assert((res35a.execution.timings?.tierCFrames ?? 0) === 30,
        `35a-hlg10: expected 10-bit HLG delivery to use 16-bit host-frame-stream (tierCFrames=30), got ${res35a.execution.timings?.tierCFrames}`);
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
              id: "v1", role: "picture", enabled: true,
              items: [mediaItem("clip-log", logAsset, 0, 1, { layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" } })],
            }],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj35b), "utf8");
      const comp35bBefore = await prepareNleCompilation({
        host, document: "timeline.svml", snapshot: proj35b, composition: proj35b.compositions[0].id,
        measurePictures: renderRuntime.video.measurePictures,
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
        measurePictures: renderRuntime.video.measurePictures,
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
              id: "v1", role: "picture", enabled: true,
              items: [mediaItem("clip-log", logAsset, 0, 1, { layout: { x: 0, y: 0, width: 180, height: 320, fit: "fill" } })],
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
      assert(maxGpuProxyDiff <= 6,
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
              id: "v1", role: "picture", enabled: true,
              items: [
                {
                  id: "clip-premul-auto", kind: "present", source: "media",
                  asset: { path: premulAutoAsset },
                  start: sec(0), duration: sec(1, 2), enabled: true,
                  sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                  picture: { layout: { x: 0, y: 0, width: 160, height: 90, fit: "fill" } },
                },
                {
                  id: "clip-premul-prores", kind: "present", source: "media",
                  asset: { path: premulProresAsset },
                  start: sec(1, 2), duration: sec(1, 2), enabled: true,
                  sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                  picture: { layout: { x: 0, y: 0, width: 160, height: 90, fit: "fill" } },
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
              id: "a1", enabled: true,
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
        tierC: String(res35a.execution.timings?.tierCFrames ?? 0),
        resets: res35a.execution.timings?.decoderResets ?? 0,
        surf: res35a.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res35a.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res35a.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats35a.minYavg, maxYdif: stats35a.maxYdif,
      });
    }

    // Case 36: Phase 2D — New @hypit/audio-fine operators (channel-map, deesser, delay, pitch) & animated filter/reverb
    //          + Linear multi-format delivery over dual sinks (mov-prores422hq, mp4-hevc, gif opaque/alpha, png opaque/alpha, jpg, optional webp)
    {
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
                id: "a1", enabled: true,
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
              id: "v1", role: "shape", enabled: true,
              items: [{
                id: "c36-box", kind: "present", source: "component",
                component: { package: "@hypit/picture-elements", symbol: "shape" },
                start: sec(0), duration: sec(1, 2), enabled: true,
                sourceTime: linearMap(1, 2, 0, 1, 1, 1),
                parameters: { kind: "rectangle", fill: { color: "#22ee44", opacity: 1 }, stroke: { color: "#000000", width: 0 } },
                picture: {
                  layout: { x: 10, y: 25, width: 40, height: 40, fit: "fill" },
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
              id: "a1", enabled: true,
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
      assert(warmAfter36.launches === warmBefore36.launches,
        `36b-warm-reuse: warm Chromium relaunched unexpectedly (${warmBefore36.launches} -> ${warmAfter36.launches})`);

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
        tierC: String(res36Pr422.execution.timings?.tierCFrames ?? 0),
        resets: res36Pr422.execution.timings?.decoderResets ?? 0,
        surf: res36Pr422.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res36Pr422.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res36Pr422.execution.timings?.staticReuseFrames ?? 0,
        minYavg: statsPr422.minYavg, maxYdif: statsPr422.maxYdif,
      });
    }

    // Case 37: Source video `averageFrameRate` persistence (.media.json + catalog + reinterpret)
    //          & exact rational 120fps -> 24fps 1:1 slow-motion retime
    {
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
              id: "v1", role: "picture", enabled: true,
              items: [{
                id: "clip-120", kind: "present", source: "media",
                asset: { path: asset120 },
                start: sec(0), duration: sec(5, 4), enabled: true,
                sourceTime: linearMap(5, 4, 0, 1, 1, 5),
                picture: { layout: { x: 0, y: 0, width: w37, height: h37, fit: "fill" } },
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
        tierC: String(res37.execution.timings?.tierCFrames ?? 0),
        resets: res37.execution.timings?.decoderResets ?? 0,
        surf: res37.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res37.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res37.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats37.minYavg, maxYdif: stats37.maxYdif,
      });
    }

    // Case 38: WebGPU kernel primitives (clipRadius, border, shadow, blur, dissolve) + remaining 3 custom WGSL shaders
    // (chromatic, pixelate, wipe) + non-uniform spatial scale under outer clipRadius + segment-plan invalidation.
    {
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
      const shapeRect = (id, color, startSec, durSec, layout, extra = {}) => ({
        id,
        kind: "present",
        source: "component",
        component: { package: "@hypit/picture-elements", symbol: "shape" },
        start: sec(Math.round(startSec * 10), 10),
        duration: sec(Math.round(durSec * 10), 10),
        enabled: true,
        sourceTime: linearMap(Math.round(durSec * 10), 10),
        parameters: { kind: "rectangle", fill: { color, opacity: 1 } },
        picture: { layout: { ...layout, fit: "fill" }, ...extra },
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
            id: "nu-v1", role: "shape", enabled: true,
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
              id: "fx-base", role: "shape", enabled: true,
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
              id: "fx-base-r", role: "shape", enabled: true,
              items: [
                shapeRect("fx-blur-r", "#0000ff", 0, 0.5, { x: 140, y: 0, width: 140, height: 140 }),
                // 0.5..1.0s: narrow white bar at x=132..148 over black canvas for chromatic aberration verification
                shapeRect("fx-chroma-bar", "#ffffff", 0.5, 0.5, { x: 132, y: 0, width: 16, height: 140 }),
                shapeRect("fx-pix-r", "#00ff00", 1.0, 0.5, { x: 136, y: 0, width: 144, height: 140 }),
              ],
            },
            {
              id: "fx-adj", role: "filter", enabled: true,
              items: [
                {
                  id: "adj-blur", kind: "adjust",
                  start: sec(0), duration: sec(1, 2), enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "blur" },
                  parameters: { radius: 22 },
                },
                {
                  id: "adj-chromatic", kind: "adjust",
                  start: sec(1, 2), duration: sec(1, 2), enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "chromatic" },
                  parameters: { offset: 20, angle: 0, intensity: 100 },
                },
                {
                  id: "adj-pixelate", kind: "adjust",
                  start: sec(1, 1), duration: sec(1, 2), enabled: true,
                  operator: { package: "@hypit/motion-fine", symbol: "pixelate" },
                  parameters: { cellSize: 40 },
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
                  id: "c38-tl", role: "shape", enabled: true,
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
                  id: "c38-tm", role: "picture", enabled: true,
                  items: [{
                    id: "c38-nu-host", kind: "present", source: "composition", composition: "c38-nonuniform",
                    start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                    picture: {
                      layout: { x: 200, y: 20, width: 100, height: 120, fit: "fill" },
                      processes: [
                        { id: "p-nu-round", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 36 } },
                      ],
                    },
                  }],
                },
                {
                  id: "c38-tr", role: "picture", enabled: true,
                  items: [{
                    id: "c38-fx-host", kind: "present", source: "composition", composition: "c38-fx",
                    start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
                    picture: { layout: { x: 340, y: 20, width: 280, height: 140, fit: "fill" } },
                  }],
                },
                {
                  id: "c38-bot", role: "shape", enabled: true,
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
          measurePictures: renderRuntime.video.measurePictures,
        });
        return comp.planSegments(plan38Opts).segments.map(s => s.signature).join(",");
      };
      const sig38Base = await planSigsFor(proj38);
      const proj38MutBlur = structuredClone(proj38);
      proj38MutBlur.compositions[2].picture.tracks[2].items[0].parameters.radius = 48;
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
        tierC: String(res38.execution.timings?.tierCFrames ?? 0),
        resets: res38.execution.timings?.decoderResets ?? 0,
        surf: res38.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res38.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res38.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 39: First-class <present> 2.5D perspective pose (rotation-x/y/z, perspective, backface-visible),
    //          SVML canonical round-trip + obsolete rotation-degrees rejection, perspective foreshortening,
    //          analytical backface culling (including mirrored front-face preservation), and Preview vs Export parity
    {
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
                id: "v1", role: "picture", enabled: true,
                items: [{
                  id: "card-tilt-static", kind: "present", source: "media",
                  asset: { path: card25dAsset },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1),
                  picture: {
                    layout: {
                      x: 40, y: 90, width: 240, height: 180, fit: "fill",
                      rotationY: 50, perspective: 450, backfaceVisible: false,
                    },
                  },
                }],
              },
              {
                id: "v2", role: "picture", enabled: true,
                items: [{
                  id: "card-flip-anim", kind: "present", source: "media",
                  asset: { path: card25dAsset },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1),
                  picture: {
                    layout: {
                      x: 340, y: 90, width: 240, height: 180, fit: "fill",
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
                id: "v3", role: "picture", enabled: true,
                items: [{
                  id: "card-mirrored-front", kind: "present", source: "media",
                  asset: { path: card25dAsset },
                  start: sec(0), duration: sec(1), enabled: true,
                  sourceTime: linearMap(1),
                  picture: {
                    layout: {
                      x: 540, y: 15, width: 80, height: 50, fit: "fill",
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
      assert(svml39.includes('rotation-y="50"') && svml39.includes('perspective="450"')
        && svml39.includes('backface-visible="false"') && svml39.includes('rotation-z="15"')
        && svml39.includes('property="rotationY"') && !svml39.includes("rotation-degrees"),
      `39-25d: unexpected canonical SVML output:\n${svml39}`);
      const reparsed39 = readNleProject(svml39);
      const rItems39 = reparsed39.compositions[0].picture.tracks.map(t => t.items[0]);
      assert(rItems39[0].picture.layout.rotationY === 50 && rItems39[0].picture.layout.perspective === 450
        && rItems39[0].picture.layout.backfaceVisible === false
        && rItems39[1].picture.animations?.rotationY?.keyframes.length === 2
        && rItems39[2].picture.layout.rotationZ === 15 && rItems39[2].picture.layout.mirrored === true,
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
        tierC: String(res39.execution.timings?.tierCFrames ?? 0),
        resets: res39.execution.timings?.decoderResets ?? 0,
        surf: res39.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res39.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res39.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats39.minYavg, maxYdif: stats39.maxYdif,
      });
    }

    // Case 40: NleComponentScene recursive group + offscreen + multi-consumer Canvas2D layerInputs DAG sharing
    {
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
              id: "c1", role: "component", enabled: true,
              items: [{
                id: "bad-scene", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "scene-group-dag" },
                start: sec(0), duration: sec(1, 3), enabled: true,
                sourceTime: linearMap(1, 3),
                parameters: { badForwardRef: true },
                picture: { layout: { x: 0, y: 0, width: w40, height: h40, fit: "fill" } },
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
              id: "c1", role: "component", enabled: true,
              items: [{
                id: "dag-scene", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "scene-group-dag" },
                start: sec(0), duration: sec(1, 3), enabled: true,
                sourceTime: linearMap(1, 3),
                parameters: {},
                picture: { layout: { x: 0, y: 0, width: w40, height: h40, fit: "fill" } },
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
        tierC: String(res40.execution.timings?.tierCFrames ?? 0),
        resets: res40.execution.timings?.decoderResets ?? 0,
        surf: res40.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res40.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res40.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats40.minYavg, maxYdif: stats40.maxYdif,
      });
    }

    // Case 41: On-demand WebGPU rgba16float intermediate precision
    //          (1) Chained rgb-transfer +2.5 EV -> -2.5 EV highlight recovery (no >1.0 clipping)
    //          (2) Chained rgb-transfer -4.0 EV -> +4.0 EV dark-end precision recovery (no 8-bit banding)
    //          (3) Explicit precision: "rgba16f" WGSL shader >1.0 HDR values surviving into downstream shader
    //          (4) Preview vs Export parity + float16Surfaces telemetry > 0
    {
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
                id: "v1-highlight", role: "picture", enabled: true,
                items: [{
                  id: "c41-highlight", kind: "present", source: "media",
                  asset: { path: midGreyAsset },
                  start: sec(0), duration: sec(1, 3), enabled: true,
                  sourceTime: linearMap(1, 3),
                  picture: {
                    layout: { x: 0, y: 0, width: 210, height: 360, fit: "fill" },
                    processes: [
                      { id: "p-ev-up", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: 2.5 } },
                      { id: "p-ev-down", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: -2.5 } },
                    ],
                  },
                }],
              },
              // Middle panel: smooth ramp [32..224] -> -4.0 EV -> +4.0 EV (must recover smooth ramp without 8-bit dark banding)
              {
                id: "v2-shadow-ramp", role: "component", enabled: true,
                items: [{
                  id: "c41-ramp", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "hdr-ramp" },
                  start: sec(0), duration: sec(1, 3), enabled: true,
                  sourceTime: linearMap(1, 3),
                  parameters: {},
                  picture: {
                    layout: { x: 215, y: 0, width: 210, height: 360, fit: "fill" },
                    processes: [
                      { id: "p-dark-down", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: -4.0 } },
                      { id: "p-dark-up", enabled: true, operator: { package: "@hypit/color-fine", symbol: "grade" }, parameters: { exposure: 4.0 } },
                    ],
                  },
                }],
              },
              // Right panel: explicit precision="rgba16f" shader (2.0, 1.5, 0.5) -> downstream *0.5 shader -> ~(255, 191, 64)
              {
                id: "v3-hdr-shader", role: "component", enabled: true,
                items: [{
                  id: "c41-shader", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "hdr-shader-chain" },
                  start: sec(0), duration: sec(1, 3), enabled: true,
                  sourceTime: linearMap(1, 3),
                  parameters: {},
                  picture: { layout: { x: 430, y: 0, width: 210, height: 360, fit: "fill" } },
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
              id: "v1-f16-blur-alpha", role: "picture", enabled: true,
              items: [{
                id: "c41b-sq", kind: "present", source: "media",
                asset: { path: midGreyAlphaAsset },
                start: sec(0), duration: sec(1, 30), enabled: true,
                sourceTime: linearMap(1, 30),
                picture: {
                  layout: { x: 0, y: 0, width: w41b, height: h41b, fit: "fill" },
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
        tierC: String(res41.execution.timings?.tierCFrames ?? 0),
        resets: res41.execution.timings?.decoderResets ?? 0,
        surf: res41.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res41.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res41.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 42: canvas-leaf zero-CPU-readback WebGPU bridge (f16 -> Canvas2D + WebGL2 texImage2D)
    //          AND multi-instance 3D WebGL2 Context governance (<= 4 cap, checkpoint eviction, fresh-canvas remount)
    {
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
              id: "c1", role: "component", enabled: true,
              items: [{
                id: "bridge-scene", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "canvas-bridge-scene" },
                start: sec(0), duration: sec(1, 3), enabled: true,
                sourceTime: linearMap(1, 3),
                parameters: {},
                picture: { layout: { x: 0, y: 0, width: w42a, height: h42a, fit: "fill" } },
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
          picture: { layout: { x: 80, y: 45, width: 320, height: 180, fit: "fill" } },
        },
        ...[1, 2, 3, 4, 5].map(idx => ({
          id: `gl-clip-${idx}`, kind: "present", source: "component",
          component: { package: customPkgName, symbol: "webgl2-governed-leaf" },
          start: sec(idx, 3), duration: sec(1, 3), enabled: true,
          sourceTime: linearMap(1, 3),
          parameters: { colorIndex: idx },
          picture: { layout: { x: 80, y: 45, width: 320, height: 180, fit: "fill" } },
        })),
      ];
      const proj42b = {
        ...base42b,
        compositions: [{
          ...base42b.compositions[0],
          picture: {
            ...base42b.compositions[0].picture,
            tracks: [
              { id: "v1-webgl", role: "component", enabled: true, items: webglItems42b },
              {
                id: "v2-2d-coexist", role: "component", enabled: true,
                items: [
                  {
                    id: "c2d-co-0", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "pure-canvas" },
                    start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1),
                    parameters: {},
                    picture: { layout: { x: 8, y: 8, width: 60, height: 24, fit: "fill" } },
                  },
                  {
                    id: "c2d-co-1", kind: "present", source: "component",
                    component: { package: customPkgName, symbol: "pure-canvas" },
                    start: sec(1), duration: sec(1), enabled: true, sourceTime: linearMap(1),
                    parameters: {},
                    picture: { layout: { x: 8, y: 8, width: 60, height: 24, fit: "fill" } },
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
        tierC: String(res42b.execution.timings?.tierCFrames ?? 0),
        resets: res42b.execution.timings?.decoderResets ?? 0,
        surf: res42b.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res42b.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res42b.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 43: Dual-constraint multi-renderer concurrency budget, Factoring Self-Scheduling (FSS)
    // GOP lane partitioning, and double-buffered WebCodecs render/encode pipeline parity.
    {
      const c43T0 = performance.now();
      const GiB = 1024 * 1024 * 1024;

      // 1. Verify published dual-constraint CPU + RAM + HW-encoder concurrency budget formula.
      assert(parallelExportBudget({ platform: "darwin", arch: "arm64", availableCores: 10, totalMemoryBytes: 32 * GiB, canvasPixels: 1920 * 1080 }) === 5,
        "FSS budget: 10-core/32GiB Apple Silicon 1080p must yield min(5, 60, 6) = 5");
      assert(parallelExportBudget({ platform: "darwin", arch: "arm64", availableCores: 16, totalMemoryBytes: 64 * GiB, canvasPixels: 1920 * 1080 }) === 6,
        "FSS budget: 16-core/64GiB Apple Silicon 1080p must cap at VideoToolbox ceiling 6");
      assert(parallelExportBudget({ platform: "darwin", arch: "arm64", availableCores: 16, totalMemoryBytes: 4 * GiB, canvasPixels: 3840 * 2160 }) === 2,
        "FSS budget: 4GiB 4K host must cap by RAM floor((4096-2048)/768) = 2");
      assert(parallelExportBudget({ platform: "win32", arch: "x64", gpuRenderer: "NVIDIA GeForce RTX 4080", availableCores: 16, totalMemoryBytes: 32 * GiB }) === 3,
        "FSS budget: consumer NVIDIA RTX must cap at 3 concurrent NVENC sessions");
      assert(parallelExportBudget({ platform: "win32", arch: "x64", gpuRenderer: "NVIDIA GeForce RTX 4080", availableCores: 4, totalMemoryBytes: 16 * GiB }) === 2,
        "FSS budget: 4-core host must cap by CPU floor(4/2) = 2");
      assert(parallelExportBudget({ platform: "linux", arch: "x64", gpuRenderer: "Google SwiftShader", availableCores: 16, totalMemoryBytes: 32 * GiB }) === 1,
        "FSS budget: SwiftShader software GPU must stay at 1 worker");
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
                role: "picture",
                enabled: true,
                items: [
                  mediaItem("fss-clip-a", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("fss-clip-b", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("fss-clip-c", assets.classicAv, 6, 2, { sourceTime: linearMap(2, 1) }),
                ],
              },
              {
                id: "fss-mg",
                role: "component",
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
                  picture: { layout: { x: 160, y: 120, width: 960, height: 480, fit: "contain" } },
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              id: "fss-a1", enabled: true,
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
        tierC: String(res43.execution.timings?.tierCFrames ?? 0),
        resets: res43.execution.timings?.decoderResets ?? 0,
        surf: res43.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res43.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res43.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 44: Warm-vs-Cold State-Transition Gauntlet (Frame-0 pixel equivalence across non-integer scale,
    //          portrait 9:16 orientation flip, WebGL2+rgba16f -> HTML-in-Canvas, and encoded-h264 <-> raw-rgba sinks)
    {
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
                id: "v1-gl", role: "component", enabled: true,
                items: [{
                  id: "c44a-gl", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "webgl2-governed-leaf" },
                  start: sec(0), duration: sec(1, 3), enabled: true, sourceTime: linearMap(1, 3),
                  parameters: { colorIndex: 2 },
                  picture: { layout: { x: 0, y: 0, width: 240, height: 270, fit: "fill" } },
                }],
              },
              {
                id: "v2-f16", role: "component", enabled: true,
                items: [{
                  id: "c44a-hdr", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "hdr-ramp" },
                  start: sec(0), duration: sec(1, 3), enabled: true, sourceTime: linearMap(1, 3),
                  parameters: {},
                  picture: {
                    layout: { x: 240, y: 0, width: 240, height: 270, fit: "fill" },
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

      // Hop B: Non-integer ratio (480/1280 = 3/8) jump to 1280x720 HTML-in-Canvas + Video (encoded-h264)
      const base44b = createNleProject({ id: "case-44b-landscape-hic", name: "44B Landscape HIC", canvas: { width: 1280, height: 720 } });
      const proj44b = {
        ...base44b,
        compositions: [{
          ...base44b.compositions[0],
          picture: {
            ...base44b.compositions[0].picture,
            tracks: [
              { id: "v1", role: "picture", enabled: true, items: [mediaItem("c44b-vid", assets.classicAv, 0, 1, { sourceTime: linearMap(1, 1) })] },
              {
                id: "v2", role: "component", enabled: true,
                items: [{
                  id: "c44b-mg", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  parameters: { channelIndex: 0 },
                  picture: { layout: { x: 160, y: 120, width: 960, height: 480, fit: "contain" } },
                }],
              },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj44b), "utf8");
      const res44b = await awaitDelivery(await delivery.start({
        document: "timeline.svml",
        destination: "exports/44b-landscape-hic.mp4",
        range: { start: sec(0), end: sec(1, 2) },
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#0b1120", quality: "standard" } },
      }), "44b-landscape-hic");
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

      // Hop C: Portrait 9:16 orientation flip (1280x720 -> 540x960) + raw-rgba straight-alpha ProRes 4444 with HTML-in-Canvas
      const base44c = createNleProject({ id: "case-44c-portrait-alpha", name: "44C Portrait Alpha HIC", canvas: { width: 540, height: 960 } });
      const proj44c = {
        ...base44c,
        compositions: [{
          ...base44c.compositions[0],
          picture: {
            ...base44c.compositions[0].picture,
            tracks: [{
              id: "v1-portrait", role: "component", enabled: true,
              items: [{
                id: "c44c-mg", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-dashboard-card" },
                start: sec(0), duration: sec(1, 5), enabled: true, sourceTime: linearMap(1, 5),
                parameters: { channelIndex: 2 },
                picture: { layout: { x: 20, y: 300, width: 500, height: 360, fit: "contain" } },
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
      assert(warmAfter44.launches === warmBefore44.launches,
        `44-warm-state-transition-gauntlet: warm worker relaunched unexpectedly (${warmBefore44.launches} -> ${warmAfter44.launches})`);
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
        tierC: "0", resets: 0, surf: res44d.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res44d.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: 0, minYavg: 0, maxYdif: 0,
      });
    }

    // Case 45: Fractional Broadcast FPS (30000/1001 = 29.97fps) FSS multi-worker AV parity
    //          + Multi-Worker FSS encoded-h264 mid-export cancellation & zero-leak recovery
    {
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
                id: "v1-2997", role: "picture", enabled: true,
                items: [
                  mediaItem("c45-a", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45-b", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                  {
                    id: "c45-c", kind: "present", source: "media", asset: { path: assets.classicAv },
                    start: sec(6), duration: sec(251, 125), enabled: true,
                    sourceTime: linearMap(251, 125),
                    picture: { layout: fullLayout(1280, 720) },
                  },
                ],
              },
              {
                id: "v2-2997-mg", role: "component", enabled: true,
                items: [{
                  id: "c45-mg", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(1001, 125), enabled: true,
                  sourceTime: linearMap(1001, 125),
                  parameters: { channelIndex: 1 },
                  picture: { layout: { x: 160, y: 120, width: 960, height: 480, fit: "contain" } },
                }],
              },
            ],
          },
          audio: {
            tracks: [{
              id: "a1-2997", enabled: true,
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
        gpuRenderer: res45a.execution.gpuRenderer,
        hardwareGpu: res45a.execution.hardwareGpu,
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
                id: "v1-cancel", role: "picture", enabled: true,
                items: [
                  mediaItem("c45b-1", assets.classicAv, 0, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45b-2", assets.classicAv, 3, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45b-3", assets.classicAv, 6, 3, { sourceTime: linearMap(3, 1) }),
                  mediaItem("c45b-4", assets.classicAv, 9, 3, { sourceTime: linearMap(3, 1) }),
                ],
              },
              {
                id: "v2-cancel-mg", role: "component", enabled: true,
                items: [{
                  id: "c45b-mg", kind: "present", source: "component",
                  component: { package: customPkgName, symbol: "mg-dashboard-card" },
                  start: sec(0), duration: sec(12), enabled: true, sourceTime: linearMap(12, 1),
                  parameters: { channelIndex: 3 },
                  picture: { layout: { x: 160, y: 120, width: 960, height: 480, fit: "contain" } },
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
      assert(warmAfter45b.launches === warmBefore45b.launches,
        `45b-fss-cancel: warm Chromium relaunched after FSS cancel (${warmBefore45b.launches} -> ${warmAfter45b.launches})`);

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
        tierC: "0", resets: res45a.execution.timings?.decoderResets ?? 0,
        surf: res45a.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res45a.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: 0, minYavg: 0, maxYdif: 0,
      });
    }

    // Case 46: Persistent rendered picture preview disk cache (#610) & content-addressed invalidation (#615)
    //          through real NleStudioProductSession across session close/reopen, unrelated edits, and target edits
    {
      const c46T0 = performance.now();
      const previewCacheDir46 = renderRuntime.picturePreviewDirectory(reg.id);
      await rm(previewCacheDir46, { recursive: true, force: true });

      const badgeItem46 = {
        id: "c46-badge", kind: "present", source: "component",
        component: { package: customPkgName, symbol: "anim-badge" },
        start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
        parameters: { color: "#00ff44", scale: 1 },
        picture: { layout: { x: 100, y: 80, width: 220, height: 110, fit: "contain" } },
      };
      const otherItem46 = {
        id: "c46-other", kind: "present", source: "component",
        component: { package: customPkgName, symbol: "mg-static-slide" },
        start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
        parameters: {},
        picture: { layout: { x: 0, y: 0, width: 640, height: 360, fit: "contain" } },
      };
      const base46 = createNleProject({ id: "case-46-preview-cache", name: "46 Preview Disk Cache", canvas: { width: 640, height: 360 } });
      const proj46 = {
        ...base46,
        compositions: [{
          ...base46.compositions[0],
          picture: {
            ...base46.compositions[0].picture,
            tracks: [
              { id: "t1-badge", role: "component", enabled: true, items: [badgeItem46] },
              { id: "t2-other", role: "component", enabled: true, items: [otherItem46] },
            ],
          },
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj46), "utf8");

      const awaitSessionPreview = async (session, picSource) => {
        const started = await session.startAction({
          kind: "picture.source-preview",
          target: picSource.target,
          version: picSource.version,
          positions: [{ ticks: "0", timeBase: { numerator: 1, denominator: 1 } }],
          samplesPerSecond: 2,
        });
        while (true) {
          const obs = session.observeAction(started.handle);
          if (obs.state !== "queued" && obs.state !== "running") {
            assert(obs.state === "complete", `46-preview-cache: preview action failed (${obs.state}): ${obs.diagnostic ?? "unknown"}`);
            const resourceUrl = obs.result?.blocks?.[0]?.resource;
            assert(typeof resourceUrl === "string" && resourceUrl.startsWith("api/resources/"),
              `46-preview-cache: unexpected preview resource URL ${JSON.stringify(obs.result)}`);
            const token = decodeURIComponent(resourceUrl.slice("api/resources/".length));
            return session.resource(token);
          }
          await new Promise(r => setTimeout(r, 20));
        }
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
      let badgeSource1, diskPath1, mtime1, bytes1;
      try {
        const tl1 = await session1.observe({ kind: "timeline" });
        badgeSource1 = tl1.value.previewSources["c46-badge"]?.picture;
        assert(badgeSource1?.target?.kind === "component" && typeof badgeSource1?.version === "string",
          `46-preview-cache: expected rendered picture preview source, got ${JSON.stringify(badgeSource1)}`);
        const res1 = await awaitSessionPreview(session1, badgeSource1);
        diskPath1 = res1.address;
        assert(diskPath1.startsWith(previewCacheDir46),
          `46-preview-cache: preview PNG was not stored in persistent cache dir (${diskPath1} vs ${previewCacheDir46})`);
        const st1 = await stat(diskPath1);
        mtime1 = st1.mtimeMs;
        bytes1 = await readFile(diskPath1);
        assert(bytes1.length > 100 && openCaptureCalls1 === 1,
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
        const st2 = await stat(res2.address);
        const bytes2 = await readFile(res2.address);
        assert(openCaptureCalls2 === 0,
          `46-preview-cache: reopened session missed persistent disk cache (openCaptureCalls=${openCaptureCalls2})`);
        assert(res2.address === diskPath1 && st2.mtimeMs === mtime1 && bytes2.equals(bytes1),
          `46-preview-cache: reopened session did not reuse exact disk file (${res2.address} vs ${diskPath1})`);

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
        assert(openCaptureCalls2 === 1 && res4.address !== diskPath1 && res4.address.startsWith(previewCacheDir46),
          `46-preview-cache: target edit did not re-render into a new disk cache entry (calls=${openCaptureCalls2}, path=${res4.address})`);
        const [rgb1, rgb4] = await Promise.all([extractFrameRgb24(diskPath1, 0), extractFrameRgb24(res4.address, 0)]);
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
          tierC: "0", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
        });
      } finally {
        await session2.close();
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
