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
const { applyNleTransaction, createNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const { openLocalRenderRuntime } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);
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
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-canvas-field" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-static-slide" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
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
                    fragment: "void main() { float r = clamp(u_time, 0.0, 1.0); fragColor = vec4(r, 0.15, 0.25, 1.0); }",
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
                css: ':scope .sp-wrap{width:100%;height:100%;padding:24px;border-radius:18px;background:#1e293b;border:3px solid #38bdf8;color:#f8fafc;font-family:sans-serif;display:flex;flex-direction:column;justify-content:center;gap:12px;box-sizing:border-box}:scope.p1 .sp-wrap{background:#14532d;border-color:#4ade80}:scope.p2 .sp-wrap{background:#7c2d12;border-color:#fb923c}:scope.p3 .sp-wrap{background:#3b0764;border-color:#c084fc}:scope.p4 .sp-wrap{background:#172554;border-color:#60a5fa}:scope.p5 .sp-wrap{background:#701a75;border-color:#f472b6}:scope .sp-pill{font-size:20px;font-weight:700;color:#e2e8f0}:scope .sp-title{font-size:38px;font-weight:800}',
                setup: \`const pillEl = root.querySelector('.sp-pill');
                  const titleEl = root.querySelector('.sp-title');
                  return (time) => {
                    const sec = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    const phase = Math.min(5, Math.floor(sec * 2 + 1e-6));
                    // Intentionally re-assign identical values on every frame to exercise MutationObserver no-op filtering.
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
          symbol: "mg-canvas-field",
          prepare() {
            return {
              region: { x: 0, y: 0, width: 1280, height: 720 },
              visual: {
                kind: "canvas",
                temporal: { mode: "pure" },
                setup: \`const ctx = canvas.getContext('2d');
                  return (time) => {
                    const t = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    const w = canvas.width, h = canvas.height;
                    ctx.fillStyle = '#070b14';
                    ctx.fillRect(0, 0, w, h);
                    ctx.lineWidth = Math.max(2, w / 320);
                    for (let band = 0; band < 4; band++) {
                      ctx.beginPath();
                      ctx.strokeStyle = ['#38bdf8', '#a78bfa', '#34d399', '#f472b6'][band];
                      for (let i = 0; i <= 48; i++) {
                        const x = (i / 48) * w;
                        const y = h * (0.25 + band * 0.16) + Math.sin(i * 0.35 + t * 5 + band * 1.1) * (h * 0.08);
                        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
                      }
                      ctx.stroke();
                    }
                    ctx.fillStyle = '#f8fafc';
                    for (let p = 0; p < 24; p++) {
                      const px = ((p * 97 + t * 180) % w + w) % w;
                      const py = h * 0.5 + Math.cos(p * 0.8 + t * 3) * (h * 0.36);
                      ctx.fillRect(px, py, Math.max(4, w / 160), Math.max(4, w / 160));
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
              region: { x: 0, y: 0, width: 960, height: 240 },
              visual: {
                html: '<div class="st-slide">WORK-STEALING TAIL SLIDE</div>',
                css: ':scope .st-slide{width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#1e293b;border:3px solid #64748b;border-radius:20px;color:#f8fafc;font-family:sans-serif;font-size:46px;font-weight:800;box-sizing:border-box}',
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
      smartRender: false,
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
      smartRender: false,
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
          tracks: [{
            id: "v1",
            kind: "picture",
            role: "picture",
            enabled: true,
            items: previewItems,
          }],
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

    // Case 20: Three-way Reference Oracle pixel parity (FFmpeg ground truth vs Preview WebGL2 vs WebCodecs MP4 Export)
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
          tracks: [
            { id: "v1", kind: "picture", role: "picture", enabled: true, items: [mediaItem("o-rot90", assets.oracleRot90, 0, 1, { layout: { x: 0, y: 20, width: 180, height: 320, fit: "fill" } })] },
            { id: "v2", kind: "picture", role: "picture", enabled: true, items: [mediaItem("o-sar43", assets.oracleSar43, 0, 1, { layout: { x: 200, y: 0, width: 240, height: 180, fit: "contain" } })] },
            { id: "v3", kind: "picture", role: "picture", enabled: true, items: [mediaItem("o-bt601", assets.oracleColrBt601, 0, 1, { layout: { x: 200, y: 190, width: 210, height: 160, fit: "fill" } })] },
            { id: "v4", kind: "picture", role: "picture", enabled: true, items: [mediaItem("o-pc", assets.oracleFullRangePc, 0, 1, { layout: { x: 430, y: 190, width: 210, height: 160, fit: "fill" } })] },
          ],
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
        assert(dPO <= 6, `20-reference-oracle [${pt.label}] preview=${JSON.stringify(prev)} vs oracle=${JSON.stringify(pt.rgb)} (diff=${dPO})`);
        assert(dEO <= 8, `20-reference-oracle [${pt.label}] export=${JSON.stringify(exp)} vs oracle=${JSON.stringify(pt.rgb)} (diff=${dEO})`);
        assert(dEP <= 8, `20-reference-oracle [${pt.label}] export=${JSON.stringify(exp)} vs preview=${JSON.stringify(prev)} (diff=${dEP})`);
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

    // Case 21: Unified PictureNodeContract (u_time-only GLSL shader non-static, refcounted alpha-mix DAG,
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
        name: "21a-utime-shader-and-dag-matte",
        canvas: { width: 640, height: 360 },
      });
      const dagProject = {
        ...dagBase,
        compositions: [{
          ...dagBase.compositions[0],
          tracks: [
            {
              id: "v1", kind: "picture", role: "component", enabled: true,
              items: [{
                id: "c21-shader", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "utime-ramp" },
                start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                parameters: {},
                picture: { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } },
              }],
            },
            {
              id: "m1", kind: "picture", role: "picture", enabled: true,
              items: [mediaItem("c21-matte", assets.overlayPng, 0, 1, {
                layout: { x: 0, y: 0, width: 320, height: 360, fit: "fill" },
              })],
            },
            {
              id: "adj1", kind: "picture", role: "filter", enabled: true,
              items: [{
                id: "c21-adj", kind: "adjust",
                start: sec(0), duration: sec(1), enabled: true,
                operator: { package: "@hypit/color-fine", symbol: "grade" },
                parameters: { exposure: 2.0, saturation: -1 },
              }],
            },
          ],
          mattes: [{ id: "c21-matte-rel", content: "c21-adj", matte: "c21-matte", mode: "alpha", enabled: true }],
          transitions: [],
          groups: [],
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
      const dagExportRes = await awaitDelivery(dagExportHandle, "21a-utime-shader-and-dag-matte");
      assert(dagExportRes.execution.capture === "webcodecs",
        `21a-utime-shader-and-dag-matte: expected webcodecs capture, got ${dagExportRes.execution.capture}`);
      assert((dagExportRes.execution.timings?.staticReuseFrames ?? 0) === 0,
        `21a-utime-shader-and-dag-matte: u_time shader was wrongly static-reused (${dagExportRes.execution.timings?.staticReuseFrames})`);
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
        `21a-utime-shader-and-dag-matte: expected u_time red ramp across frames, got f0=${JSON.stringify(rightF0)} f15=${JSON.stringify(rightF15)} f29=${JSON.stringify(rightF29)}`);
      assert(leftF15[1] > rightF15[1] + 60 && leftF15[2] > rightF15[2] + 60,
        `21a-utime-shader-and-dag-matte: expected masked adjust DAG contrast on left half, got left=${JSON.stringify(leftF15)} right=${JSON.stringify(rightF15)}`);
      const diffLeft = maxRgbDiff(leftF15, prevLeftF15);
      const diffRight = maxRgbDiff(rightF15, prevRightF15);
      assert(diffLeft <= 8 && diffRight <= 8,
        `21a-utime-shader-and-dag-matte: preview/export mismatch leftDiff=${diffLeft} rightDiff=${diffRight}`);
      const dagWallMs = Math.round(performance.now() - dagT0);
      console.log(`  PASS 21a-utime-shader-and-dag-matte | 30f | staticReuse=0 | u_time R=${rightF0[0]}->${rightF15[0]}->${rightF29[0]} | matteL=${JSON.stringify(leftF15)} vs R=${JSON.stringify(rightF15)} | P-E diff=${Math.max(diffLeft, diffRight)} | ${(dagWallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "21a-utime-shader-and-dag-matte",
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
          tracks: [{
            id: "v1", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "c21-seq", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "sequential-counter" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: {},
              picture: { layout: { x: 20, y: 120, width: 600, height: 120, fit: "fill" } },
            }],
          }],
          transitions: [],
          groups: [],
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
        decMode: "-", decodeMs: 0, renderMs: 0, encodeMs: 0, tierC: "-", resets: 0, surf: 0, htmlRast: 0, staticReuse: 0, minYavg: 0, maxYdif: 0,
      });
    }

    // Case 22: Hardware trilinear 3D LUT + inline vignette/grain single-pass + downsampled clarity parity
    {
      const c22T0 = performance.now();
      const lutDir = join(projRoot, "luts");
      await mkdir(lutDir, { recursive: true });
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
      await writeFile(join(lutDir, "swap-rb.cube"), lutLines.join("\n") + "\n", "utf8");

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
          tracks: [
            {
              id: "v1", kind: "picture", role: "picture", enabled: true,
              items: [mediaItem("c22-src", assets.oracleColrBt601, 0, 1, {
                layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" },
              })],
            },
            {
              id: "adj1", kind: "picture", role: "filter", enabled: true,
              items: [{
                id: "c22-grade", kind: "adjust",
                start: sec(0), duration: sec(1), enabled: true,
                operator: { package: "@hypit/color-fine", symbol: "grade" },
                parameters: {
                  lut: { path: "luts/swap-rb.cube", amount: 1 },
                  vignette: 0.7,
                  grain: 0.2,
                },
              }],
            },
          ],
          transitions: [],
          groups: [],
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
          tracks: [
            lutProject.compositions[0].tracks[0],
            {
              id: "adj1", kind: "picture", role: "filter", enabled: true,
              items: [{
                id: "c22-clarity", kind: "adjust",
                start: sec(0), duration: sec(1), enabled: true,
                operator: { package: "@hypit/color-fine", symbol: "grade" },
                parameters: { clarity: 0.75, sharpen: 0.4, vignette: 0.4 },
              }],
            },
          ],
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
      const clarityEdgeDiff = maxRgbDiff(sampleRgb(clPrevRgb, 640, 210, 180), sampleRgb(clExpRgb, 640, 210, 180));
      const clarityCenterDiff = maxRgbDiff(sampleRgb(clPrevRgb, 640, 320, 180), sampleRgb(clExpRgb, 640, 320, 180));
      const clarityDiff = Math.max(clarityEdgeDiff, clarityCenterDiff);
      // x=210 sits 3px from the sharp Red->Green chroma boundary (x=213.3) with clarity+sharpen ringing;
      // OpenH264 software 4:2:0 encoding exhibits ~11-12 macroblock quantization diff there vs lossless PNG.
      const edgeTolerance = clExpRes.execution.hardwareEncoder ? 8 : 16;
      assert(clarityCenterDiff <= 8 && clarityEdgeDiff <= edgeTolerance,
        `22-clarity: preview vs export mismatch on downsampled clarity (edge=${clarityEdgeDiff}/${edgeTolerance}, center=${clarityCenterDiff}/8)`);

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
          tracks: [{
            id: "v1", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "c23-cp", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "sequential-checkpoint" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: {},
              picture: { layout: { x: 20, y: 120, width: 600, height: 120, fit: "fill" } },
            }],
          }],
          transitions: [],
          groups: [],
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
          tracks: [{
            id: "v1", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "c23-roll", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "sequential-checkpoint" },
              start: sec(0), duration: sec(5), enabled: true, sourceTime: linearMap(5, 1),
              parameters: {},
              picture: { layout: { x: 20, y: 120, width: 600, height: 120, fit: "fill" } },
            }],
          }],
          transitions: [],
          groups: [],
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
      const subtreeHit = await renderRuntime.segmentStore.cacheSubtree(cacheScope, cpProg, canvasNodeId);
      assert(subtreeHit.frameCount === 60 && subtreeHit.interpretation.picture.alphaMode === "straight",
        `23c-subtree-cache: unexpected cached subtree metadata ${JSON.stringify(subtreeHit)}`);

      const editedProject = {
        ...cpProject,
        compositions: [{
          ...cpProject.compositions[0],
          tracks: [
            cpProject.compositions[0].tracks[0],
            {
              id: "v2", kind: "picture", role: "picture", enabled: true,
              items: [mediaItem("c23-upper", assets.overlayPng, 0, 2, {
                layout: { x: 420, y: 20, width: 180, height: 80, fit: "fill" },
              })],
            },
          ],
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
          tracks: [
            {
              id: "v1", kind: "picture", role: "picture", enabled: true,
              items: [
                mediaItem("c24-cut1", assets.classicAv, 0, 1, { sourceStart: 2 }),
                mediaItem("c24-cut2", assets.classicAv, 1, 2, { sourceStart: 0 }),
              ],
            },
            {
              id: "a1", kind: "audio", role: "audio", enabled: true,
              items: [
                audioMediaItem("c24-acut1", assets.classicAv, 0, 1, { sourceStart: 2 }),
                audioMediaItem("c24-acut2", assets.classicAv, 1, 2, { sourceStart: 0 }),
              ],
            },
          ],
          transitions: [],
          groups: [],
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
          tracks: [
            {
              id: "v1", kind: "picture", role: "picture", enabled: true,
              items: [
                mediaItem("c24-p1", assets.classicAv, 0, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                mediaItem("c24-p2", assets.classicAv, 3, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
              ],
            },
            {
              id: "adj1", kind: "picture", role: "filter", enabled: true,
              items: [{
                id: "c24-grade", kind: "adjust",
                start: sec(0), duration: sec(6), enabled: true,
                operator: { package: "@hypit/color-fine", symbol: "grade" },
                parameters: { exposure: 0.2, contrast: 0.1 },
              }],
            },
          ],
          transitions: [],
          groups: [],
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
        assert(workersUsed === 2, `24b-parallel-180f: expected parallelWorkers=2 on Apple Silicon, got ${workersUsed}`);
      }
      const parProbe = await probeMedia(parRes.resource.address);
      assert(Number(parProbe.video?.nb_read_frames) === 180,
        `24b-parallel-180f: expected 180 frames, got ${parProbe.video?.nb_read_frames}`);
      assert(parProbe.video?.color_space === "bt709" && parProbe.video?.color_range === "tv",
        `24b-parallel-180f: expected bt709 tv metadata, got ${parProbe.video?.color_space}/${parProbe.video?.color_range}`);
      const parStats = await probeSignalStats(parRes.resource.address);
      assert(parStats.frameCount === 180 && parStats.minYavg >= 18 && parStats.maxYdif > 0.2,
        `24b-parallel-180f: invalid signalstats ${JSON.stringify(parStats)}`);

      const c24WallMs = Math.round(performance.now() - c24T0);
      console.log(`  PASS 24-parallel-webcodecs-and-smart-render | smartCopy=90f (${smartRes.execution.throughputFps} fps, maxMAD=${maxRoughMad.toFixed(2)}) | parallel=180f (${parRes.execution.throughputFps} fps, workers=${workersUsed}) | ${(c24WallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "24-parallel-webcodecs-and-smart-render",
        frames: 270, wallMs: c24WallMs, fps: parRes.execution.throughputFps ?? 0,
        capture: parRes.execution.capture, encoder: `copy+wc(${workersUsed}w)`,
        decMode: parRes.execution.timings?.decoderMode ?? "-",
        decodeMs: parRes.execution.timings?.decodeMs ?? 0,
        renderMs: parRes.execution.timings?.renderMs ?? 0,
        encodeMs: parRes.execution.timings?.encodeMs ?? 0,
        tierC: String(parRes.execution.timings?.tierCFrames ?? 0),
        resets: parRes.execution.timings?.decoderResets ?? 0,
        surf: parRes.execution.timings?.peakSurfaces ?? 0,
        htmlRast: 0,
        staticReuse: 0,
        minYavg: parStats.minYavg, maxYdif: parStats.maxYdif,
      });
    }

    // Case 25: Track/item `enabled` selects active programme membership (no disabled tail padding,
    // disabled transition/matte participants bypass cleanly, nested compositions with disabled tracks stay valid)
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
            ...base25.compositions[0],
            tracks: [
              {
                id: "v1", kind: "picture", role: "picture", enabled: true,
                items: [
                  mediaItem("c25-active", assets.classicAv, 0, 1, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                  { ...mediaItem("c25-disabled-tail", assets.classicAv, 1, 2, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }), enabled: false },
                ],
              },
              {
                id: "v-matte", kind: "picture", role: "picture", enabled: true,
                items: [
                  { ...mediaItem("c25-matte-src", assets.classicAv, 0, 1, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }), enabled: false },
                ],
              },
              {
                id: "v-nested", kind: "picture", role: "picture", enabled: true,
                items: [{
                  id: "c25-nested-off", kind: "present", source: "composition", composition: "c25-sub-off",
                  start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
                  picture: { layout: { x: 0, y: 0, width: 320, height: 180, fit: "fill" } },
                }],
              },
              {
                id: "v-disabled-track", kind: "picture", role: "picture", enabled: false,
                items: [
                  mediaItem("c25-track-off", assets.classicAv, 0, 3, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
                ],
              },
              {
                id: "a-disabled-track", kind: "audio", role: "audio", enabled: false,
                items: [
                  audioMediaItem("c25-audio-off", assets.classicAv, 0, 3),
                ],
              },
            ],
            transitions: [{
              id: "c25-xfade", outgoing: "c25-active", incoming: "c25-disabled-tail",
              duration: sec(1, 2),
              operator: { package: "@hypit/motion-fine", symbol: "crossfade" },
              parameters: {},
            }],
            mattes: [{
              id: "c25-matte", content: "c25-active", matte: "c25-matte-src", mode: "luma", invert: false,
            }],
            groups: [],
          },
          {
            id: "c25-sub-off", name: "Sub Disabled", canvas: { width: 640, height: 360 },
            tracks: [{
              id: "sub-v1", kind: "picture", role: "picture", enabled: false,
              items: [
                mediaItem("c25-sub-clip", assets.classicAv, 0, 2, { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } }),
              ],
            }],
            transitions: [],
            mattes: [],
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

    // Helper for extracting raw RGB24 of a specific video frame for MG pixel assertions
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

    // Case 26a: Multi-leaf dynamic SVG/DOM MG dashboard (4 concurrent dynamic html-leaf cards updating every frame)
    {
      const t0 = performance.now();
      const placements = [
        { x: 40, y: 40 },
        { x: 660, y: 40 },
        { x: 40, y: 380 },
        { x: 660, y: 380 },
      ];
      const base = createNleProject({ id: "case-26a-mg-dashboard", name: "26a-mg-multi-leaf-dashboard", canvas: { width: 1280, height: 720 } });
      const proj = {
        ...base,
        compositions: [{
          ...base.compositions[0],
          canvas: { width: 1280, height: 720 },
          tracks: placements.map((pos, idx) => ({
            id: `mg-ch-${idx}`, kind: "picture", role: "component", enabled: true,
            items: [{
              id: `card-${idx}`, kind: "present", source: "component",
              component: { package: customPkgName, symbol: "mg-dashboard-card" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: { channelIndex: idx },
              picture: { layout: { x: pos.x, y: pos.y, width: 580, height: 300, fit: "contain" } },
            }],
          })),
          transitions: [],
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj), "utf8");
      const h = await delivery.start({
        document: "timeline.svml",
        destination: "exports/26a-mg-multi-leaf-dashboard.mp4",
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#090d16", quality: "standard" } },
      });
      const res = await awaitDelivery(h, "26a-mg-multi-leaf-dashboard");
      const probe = await probeMedia(res.resource.address);
      assert(Number(probe.video?.nb_read_frames) === 60, `26a-mg-multi-leaf-dashboard: expected 60 frames, got ${probe.video?.nb_read_frames}`);
      const rasts = res.execution.timings?.htmlLeafRasterizations ?? 0;
      assert(rasts === 240, `26a-mg-multi-leaf-dashboard: expected 240 htmlRast (4 cards x 60f), got ${rasts}`);
      const stats = await probeSignalStats(res.resource.address);
      assert(stats.frameCount === 60 && stats.maxYdif > 0.3, `26a-mg-multi-leaf-dashboard: expected animated output, got ${JSON.stringify(stats)}`);
      const wallMs = Math.round(performance.now() - t0);
      console.log(`  PASS 26a-mg-multi-leaf-dashboard | 60f x 4 dynamic SVG/HTML leaves | htmlRast=${rasts} | rnd=${res.execution.timings?.renderMs ?? 0}ms | ${res.execution.throughputFps} fps | ${(wallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "26a-mg-multi-leaf-dashboard",
        frames: 60, wallMs, fps: res.execution.throughputFps ?? 0,
        capture: res.execution.capture, encoder: res.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: res.execution.timings?.decodeMs ?? 0,
        renderMs: res.execution.timings?.renderMs ?? 0,
        encodeMs: res.execution.timings?.encodeMs ?? 0,
        tierC: "0", resets: 0, surf: res.execution.timings?.peakSurfaces ?? 0,
        htmlRast: rasts, staticReuse: res.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats.minYavg, maxYdif: stats.maxYdif,
      });
    }

    // Case 26b: Sparse mutations + every-frame no-op DOM writes (verifies MutationObserver oldValue filtering)
    {
      const t0 = performance.now();
      const base = createNleProject({ id: "case-26b-mg-sparse", name: "26b-mg-sparse-noop-mutations", canvas: { width: 1280, height: 720 } });
      const proj = {
        ...base,
        compositions: [{
          ...base.compositions[0],
          canvas: { width: 1280, height: 720 },
          tracks: [{
            id: "mg-sparse", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "sparse-card", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "mg-sparse-noop-card" },
              start: sec(0), duration: sec(3), enabled: true, sourceTime: linearMap(3, 1),
              parameters: {},
              picture: { layout: { x: 320, y: 250, width: 640, height: 220, fit: "contain" } },
            }],
          }],
          transitions: [],
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj), "utf8");
      const h = await delivery.start({
        document: "timeline.svml",
        destination: "exports/26b-mg-sparse-noop-mutations.mp4",
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#090d16", quality: "standard" } },
      });
      const res = await awaitDelivery(h, "26b-mg-sparse-noop-mutations");
      const probe = await probeMedia(res.resource.address);
      assert(Number(probe.video?.nb_read_frames) === 90, `26b-mg-sparse-noop-mutations: expected 90 frames, got ${probe.video?.nb_read_frames}`);
      const rasts = res.execution.timings?.htmlLeafRasterizations ?? 0;
      assert(rasts >= 6 && rasts <= 8, `26b-mg-sparse-noop-mutations: expected 6..8 htmlRast (no-op writes must hit cache), got ${rasts}`);
      const f5 = await extractFrameRgb24(res.resource.address, 5);
      const f35 = await extractFrameRgb24(res.resource.address, 35);
      const f75 = await extractFrameRgb24(res.resource.address, 75);
      const psnrEarlyMid = computeRgbPsnr(f5, f35);
      const psnrMidLate = computeRgbPsnr(f35, f75);
      assert(psnrEarlyMid < 32 && psnrMidLate < 32,
        `26b-mg-sparse-noop-mutations: expected visible phase transitions (psnr=${psnrEarlyMid}/${psnrMidLate} dB)`);
      const wallMs = Math.round(performance.now() - t0);
      console.log(`  PASS 26b-mg-sparse-noop-mutations | 90f (6 phases + 84 no-op frames) | htmlRast=${rasts} | rnd=${res.execution.timings?.renderMs ?? 0}ms | ${(wallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "26b-mg-sparse-noop-mutations",
        frames: 90, wallMs, fps: res.execution.throughputFps ?? 0,
        capture: res.execution.capture, encoder: res.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: res.execution.timings?.decodeMs ?? 0,
        renderMs: res.execution.timings?.renderMs ?? 0,
        encodeMs: res.execution.timings?.encodeMs ?? 0,
        tierC: "0", resets: 0, surf: res.execution.timings?.peakSurfaces ?? 0,
        htmlRast: rasts, staticReuse: res.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 26c: High-zoom vector MG supersampling (1.0x -> 3.5x scale ramp verifies crisp edges, zero 1x blur)
    {
      const t0 = performance.now();
      const base = createNleProject({ id: "case-26c-mg-zoom", name: "26c-mg-zoom-supersample", canvas: { width: 1280, height: 720 } });
      const proj = {
        ...base,
        compositions: [{
          ...base.compositions[0],
          canvas: { width: 1280, height: 720 },
          tracks: [{
            id: "mg-zoom", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "zoom-badge", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "mg-vector-badge" },
              start: sec(0), duration: sec(3, 2), enabled: true, sourceTime: linearMap(3, 2),
              parameters: {},
              picture: {
                layout: { x: 520, y: 315, width: 240, height: 90, anchorX: 0.5, anchorY: 0.5, fit: "contain" },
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
          }],
          transitions: [],
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj), "utf8");
      const h = await delivery.start({
        document: "timeline.svml",
        destination: "exports/26c-mg-zoom-supersample.mp4",
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#090d16", quality: "high" } },
      });
      const res = await awaitDelivery(h, "26c-mg-zoom-supersample");
      const probe = await probeMedia(res.resource.address);
      assert(Number(probe.video?.nb_read_frames) === 45, `26c-mg-zoom-supersample: expected 45 frames, got ${probe.video?.nb_read_frames}`);
      // Measure peak horizontal edge sharpness on the zoomed vertical white bars at frame 42 (~3.3x scale).
      const f42 = await extractFrameRgb24(res.resource.address, 42);
      let maxHorizGrad = 0;
      for (let y = 260; y < 460; y += 2) {
        for (let x = 220; x < 480; x += 1) {
          const i0 = (y * 1280 + x) * 3;
          const i1 = (y * 1280 + x + 1) * 3;
          const g = Math.abs(f42[i1] - f42[i0]);
          if (g > maxHorizGrad) maxHorizGrad = g;
        }
      }
      // Crisp supersampled edge transitions from ~15 to ~250 in 1-2px (grad >= 170); blurry 1x upscale stays <= ~110.
      assert(maxHorizGrad >= 165,
        `26c-mg-zoom-supersample: zoomed 3.3x badge edge too soft (maxHorizGrad=${maxHorizGrad} < 165, likely upscaled 1x texture)`);
      const wallMs = Math.round(performance.now() - t0);
      console.log(`  PASS 26c-mg-zoom-supersample | 45f (1.0x->3.5x) | maxEdgeGrad=${maxHorizGrad} | htmlRast=${res.execution.timings?.htmlLeafRasterizations ?? 0} | ${(wallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "26c-mg-zoom-supersample",
        frames: 45, wallMs, fps: res.execution.throughputFps ?? 0,
        capture: res.execution.capture, encoder: res.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: res.execution.timings?.decodeMs ?? 0,
        renderMs: res.execution.timings?.renderMs ?? 0,
        encodeMs: res.execution.timings?.encodeMs ?? 0,
        tierC: "0", resets: 0, surf: res.execution.timings?.peakSurfaces ?? 0,
        htmlRast: res.execution.timings?.htmlLeafRasterizations ?? 0,
        staticReuse: res.execution.timings?.staticReuseFrames ?? 0,
        minYavg: 0, maxYdif: 0,
      });
    }

    // Case 26d: Full-screen native canvas-leaf field + 2 dynamic HTML HUD overlays
    {
      const t0 = performance.now();
      const base = createNleProject({ id: "case-26d-mg-canvas-hud", name: "26d-mg-canvas-plus-hud", canvas: { width: 1280, height: 720 } });
      const proj = {
        ...base,
        compositions: [{
          ...base.compositions[0],
          canvas: { width: 1280, height: 720 },
          tracks: [
            {
              id: "mg-bg-canvas", kind: "picture", role: "component", enabled: true,
              items: [{
                id: "bg-field", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-canvas-field" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: {},
                picture: { layout: { x: 0, y: 0, width: 1280, height: 720, fit: "fill" } },
              }],
            },
            {
              id: "mg-hud-0", kind: "picture", role: "component", enabled: true,
              items: [{
                id: "hud-0", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-dashboard-card" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: { channelIndex: 0 },
                picture: { layout: { x: 40, y: 40, width: 420, height: 220, fit: "contain" }, opacity: 0.92 },
              }],
            },
            {
              id: "mg-hud-1", kind: "picture", role: "component", enabled: true,
              items: [{
                id: "hud-1", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-dashboard-card" },
                start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
                parameters: { channelIndex: 1 },
                picture: { layout: { x: 820, y: 460, width: 420, height: 220, fit: "contain" }, opacity: 0.92 },
              }],
            },
          ],
          transitions: [],
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj), "utf8");
      const h = await delivery.start({
        document: "timeline.svml",
        destination: "exports/26d-mg-canvas-plus-hud.mp4",
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#070b14", quality: "standard" } },
      });
      const res = await awaitDelivery(h, "26d-mg-canvas-plus-hud");
      const probe = await probeMedia(res.resource.address);
      assert(Number(probe.video?.nb_read_frames) === 60, `26d-mg-canvas-plus-hud: expected 60 frames, got ${probe.video?.nb_read_frames}`);
      const rasts = res.execution.timings?.htmlLeafRasterizations ?? 0;
      assert(rasts === 120, `26d-mg-canvas-plus-hud: expected 120 htmlRast (2 HUD leaves x 60f, native canvas=0), got ${rasts}`);
      const stats = await probeSignalStats(res.resource.address);
      assert(stats.frameCount === 60 && stats.maxYdif > 0.3, `26d-mg-canvas-plus-hud: expected animated canvas+HUD, got ${JSON.stringify(stats)}`);
      const wallMs = Math.round(performance.now() - t0);
      console.log(`  PASS 26d-mg-canvas-plus-hud | 60f (1080p-style canvas-leaf + 2 HTML HUDs) | htmlRast=${rasts} | rnd=${res.execution.timings?.renderMs ?? 0}ms | ${res.execution.throughputFps} fps | ${(wallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "26d-mg-canvas-plus-hud",
        frames: 60, wallMs, fps: res.execution.throughputFps ?? 0,
        capture: res.execution.capture, encoder: res.execution.encoder ?? "webcodecs",
        decMode: "-", decodeMs: res.execution.timings?.decodeMs ?? 0,
        renderMs: res.execution.timings?.renderMs ?? 0,
        encodeMs: res.execution.timings?.encodeMs ?? 0,
        tierC: "0", resets: 0, surf: res.execution.timings?.peakSurfaces ?? 0,
        htmlRast: rasts, staticReuse: res.execution.timings?.staticReuseFrames ?? 0,
        minYavg: stats.minYavg, maxYdif: stats.maxYdif,
      });
    }

    // Case 26e: Uneven heavy-MG + light-tail work-stealing timeline (240f: 0..120f heavy 4-leaf MG, 120..240f light static slide)
    {
      const t0 = performance.now();
      const placements = [
        { x: 40, y: 40 },
        { x: 660, y: 40 },
        { x: 40, y: 380 },
        { x: 660, y: 380 },
      ];
      const base = createNleProject({ id: "case-26e-mg-worksteal", name: "26e-mg-uneven-workstealing", canvas: { width: 1280, height: 720 } });
      const proj = {
        ...base,
        compositions: [{
          ...base.compositions[0],
          canvas: { width: 1280, height: 720 },
          tracks: [
            ...placements.map((pos, idx) => ({
              id: `ws-ch-${idx}`, kind: "picture", role: "component", enabled: true,
              items: [{
                id: `ws-card-${idx}`, kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-dashboard-card" },
                start: sec(0), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
                parameters: { channelIndex: idx },
                picture: { layout: { x: pos.x, y: pos.y, width: 580, height: 300, fit: "contain" } },
              }],
            })),
            {
              id: "ws-tail", kind: "picture", role: "component", enabled: true,
              items: [{
                id: "ws-slide", kind: "present", source: "component",
                component: { package: customPkgName, symbol: "mg-static-slide" },
                start: sec(4), duration: sec(4), enabled: true, sourceTime: linearMap(4, 1),
                parameters: {},
                picture: { layout: { x: 160, y: 240, width: 960, height: 240, fit: "contain" } },
              }],
            },
          ],
          transitions: [],
          groups: [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(proj), "utf8");
      const h = await delivery.start({
        document: "timeline.svml",
        destination: "exports/26e-mg-uneven-workstealing.mp4",
        profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#090d16", quality: "standard" } },
      });
      const res = await awaitDelivery(h, "26e-mg-uneven-workstealing");
      const probe = await probeMedia(res.resource.address);
      assert(Number(probe.video?.nb_read_frames) === 240, `26e-mg-uneven-workstealing: expected 240 frames, got ${probe.video?.nb_read_frames}`);
      const rasts = res.execution.timings?.htmlLeafRasterizations ?? 0;
      const workersUsed = res.execution.timings?.parallelWorkers ?? 1;
      // 4 cards x 120f = 480 + 1..2 static slide rasterizations (up to 1 per worker lane that touches tail)
      assert(rasts >= 481 && rasts <= 484, `26e-mg-uneven-workstealing: expected 481..484 htmlRast (verifies sibling syncDocument), got ${rasts}`);
      // Verify frames in owned heavy chunk (f15), potentially stolen heavy chunk (f95), and light tail (f180) are all non-black and distinct.
      const f15 = await extractFrameRgb24(res.resource.address, 15);
      const f95 = await extractFrameRgb24(res.resource.address, 95);
      const f180 = await extractFrameRgb24(res.resource.address, 180);
      assert(computeRgbPsnr(f15, f95) < 35 && computeRgbPsnr(f95, f180) < 25,
        `26e-mg-uneven-workstealing: expected distinct animated heavy chunks and static tail slide`);
      const wallMs = Math.round(performance.now() - t0);
      console.log(`  PASS 26e-mg-uneven-workstealing | 240f (4s heavy MG + 4s static) | workers=${workersUsed} | htmlRast=${rasts} | ${res.execution.throughputFps} fps | ${(wallMs / 1000).toFixed(2)}s`);
      results.push({
        name: "26e-mg-uneven-workstealing",
        frames: 240, wallMs, fps: res.execution.throughputFps ?? 0,
        capture: res.execution.capture, encoder: `webcodecs(${workersUsed}w)`,
        decMode: "-", decodeMs: res.execution.timings?.decodeMs ?? 0,
        renderMs: res.execution.timings?.renderMs ?? 0,
        encodeMs: res.execution.timings?.encodeMs ?? 0,
        tierC: "0", resets: 0, surf: res.execution.timings?.peakSurfaces ?? 0,
        htmlRast: rasts, staticReuse: res.execution.timings?.staticReuseFrames ?? 0,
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
