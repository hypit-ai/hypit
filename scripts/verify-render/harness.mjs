/**
 * Shared black-box verification harness for the 7-dimension Hypit render matrix.
 *
 * Centralizes FFmpeg media synthesis, ffprobe/pixel/audio inspection, project/component
 * lifecycle, delivery execution, hardware-acceleration enforcement, and result recording
 * so each orthogonal dimension module stays concise and free of duplicated boilerplate.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "../..");

export function assert(condition, message) {
  if (!condition) throw new Error(`INVARIANT FAILED: ${message}`);
}

export function sec(n, d = 1) {
  return { ticks: String(n), timeBase: { numerator: 1, denominator: d } };
}

export function ntscTick(frames, rateNum = 30000) {
  return { ticks: String(frames), timeBase: { numerator: 1001, denominator: rateNum } };
}

export function linearMap(
  targetDurationTicks,
  targetDen,
  sourceStartTicks = 0,
  sourceStartDen = 1,
  rateNum = 1,
  rateDen = 1,
) {
  return {
    pieces: [{
      target: { start: sec(0, targetDen), end: sec(targetDurationTicks, targetDen) },
      sourceAtStart: sec(sourceStartTicks, sourceStartDen),
      rate: { numerator: rateNum, denominator: rateDen },
    }],
  };
}

export function fullFrame(w = 1280, h = 720) {
  return { width: w, height: h, fit: "contain" };
}

export function mediaItem(id, assetPath, startSec, durSec, opts = {}) {
  return {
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
      opts.sourceStartDen ?? 1,
      opts.rateNum ?? 1,
      opts.rateDen ?? 1,
    ),
    picture: {
      frame: opts.frame ?? fullFrame(opts.width, opts.height),
      ...(opts.transform === undefined ? {} : { transform: opts.transform }),
      ...(opts.opacity === undefined ? {} : { opacity: opts.opacity }),
      ...(opts.blendMode === undefined ? {} : { blendMode: opts.blendMode }),
      ...(opts.processes === undefined ? {} : { processes: opts.processes }),
      ...(opts.motionBlur === undefined ? {} : { motionBlur: opts.motionBlur }),
      ...(opts.animations === undefined ? {} : { animations: opts.animations }),
    },
    ...(opts.reconstruction === undefined ? {} : { reconstruction: opts.reconstruction }),
  };
}

export function audioMediaItem(id, assetPath, startSec, durSec, opts = {}) {
  return {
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
      opts.sourceStartDen ?? 1,
      opts.rateNum ?? 1,
      opts.rateDen ?? 1,
    ),
    ...(opts.gain === undefined ? {} : { gain: opts.gain }),
    ...(opts.pan === undefined ? {} : { pan: opts.pan }),
    ...(opts.animations === undefined ? {} : { animations: opts.animations }),
    ...(opts.processes === undefined ? {} : { processes: opts.processes }),
  };
}

export function assertWarmWorkerReused(before, after, minReuses, label) {
  const coldStart = before.launches === 0 ? 1 : 0;
  assert(
    after.launches === before.launches + coldStart,
    `${label}: warm Chromium relaunched unexpectedly (before=${JSON.stringify(before)} after=${JSON.stringify(after)})`,
  );
  const requiredReuses = Math.max(0, minReuses - coldStart);
  if (requiredReuses > 0) {
    assert(
      after.reuses >= before.reuses + requiredReuses,
      `${label}: expected >=${requiredReuses} warm worker reuse(s) (before=${JSON.stringify(before)} after=${JSON.stringify(after)})`,
    );
  }
}

export async function ffmpeg(args) {
  await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    timeout: 90_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

export async function ffprobeJson(args) {
  const { stdout } = await execFileAsync("ffprobe", ["-v", "error", ...args, "-of", "json"], {
    timeout: 45_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function detectFfmpegEncoders() {
  const { stdout } = await execFileAsync("ffmpeg", ["-hide_banner", "-encoders"], {
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    hasLibvpxVp9: /\blibvpx-vp9\b/u.test(stdout),
    hasLibx265: /\blibx265\b/u.test(stdout),
  };
}

export async function probeMedia(file) {
  const parsed = await ffprobeJson([
    "-count_frames",
    "-show_entries",
    "stream=codec_type,codec_name,profile,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,time_base,color_primaries,color_transfer,color_space,color_range,sample_rate,channels,duration,start_time,start_pts:stream_tags=alpha_mode",
    file,
  ]);
  const video = parsed.streams?.find(s => s.codec_type === "video");
  const audio = parsed.streams?.find(s => s.codec_type === "audio");
  return { video, audio };
}

export async function probePacketDurations(file) {
  const parsed = await ffprobeJson([
    "-select_streams", "v:0",
    "-show_entries", "stream=time_base,r_frame_rate,avg_frame_rate,start_pts:packet=pts,dts,duration",
    file,
  ]);
  const stream = parsed.streams?.[0];
  const durations = (parsed.packets ?? []).map(p => Number(p.duration));
  return { stream, durations, packets: parsed.packets ?? [] };
}

export function isValidBt709ColorRange(colorRange, hardwareEncoder = false) {
  return colorRange === "tv" || (hardwareEncoder === true && colorRange === "pc");
}

export async function probeAlphaStats(file, inputDecoder) {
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

export async function probeAudioVolume(file) {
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

export async function probeSignalStats(file) {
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

export async function decodeAudioF32Mono(file, sampleRate = 48000) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-ac", "1", "-ar", String(sampleRate),
    "-f", "f32le", "pipe:1",
  ], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
}

export async function decodeFrameRgb24(file, frameIndex = 0, extraVf) {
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

export async function decodeFrameRgba(file, frameIndex = 0, inputDecoder) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    ...(inputDecoder === undefined ? [] : ["-c:v", inputDecoder]),
    "-i", file,
    "-vf", `select=eq(n\\,${frameIndex})`,
    "-fps_mode", "passthrough", "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
  ], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  return stdout;
}

export async function decodeFrameRgba16(file, frameIndex = 0) {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-vf", `select=eq(n\\,${frameIndex})`,
    "-fps_mode", "passthrough", "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgba64le", "pipe:1",
  ], { timeout: 30_000, maxBuffer: 96 * 1024 * 1024, encoding: "buffer" });
  return new Uint16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 2));
}

export function analyze10BitRamp(rgba16, width, y, x0, x1, channel = 0) {
  const uniq = new Set();
  let prev = -1;
  let inversions = 0;
  for (let x = x0; x < x1; x += 1) {
    const v10 = rgba16[(y * width + x) * 4 + channel] >>> 6;
    uniq.add(v10);
    if (prev >= 0 && v10 + 1 < prev) inversions += 1;
    prev = v10;
  }
  return { unique: uniq.size, inversions };
}

export function computeRgbPsnr(a, b) {
  assert(a.length === b.length && a.length > 0, `RGB buffer length mismatch (${a.length} vs ${b.length})`);
  let mse = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = a[i] - b[i];
    mse += d * d;
  }
  mse /= a.length;
  return mse === 0 ? 99.99 : Number((10 * Math.log10((255 * 255) / mse)).toFixed(2));
}

export function meanAbsRgbDiff(a, b) {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / Math.max(1, n);
}

export function rectMad(a, b, width, x0, y0, x1, y1, stride = 3) {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const off = (y * width + x) * stride;
      sum += Math.abs(a[off] - b[off]) + Math.abs(a[off + 1] - b[off + 1]) + Math.abs(a[off + 2] - b[off + 2]);
      count += 3;
    }
  }
  return sum / Math.max(1, count);
}

export function pixelAt(buf, width, x, y, stride = 3) {
  const off = (y * width + x) * stride;
  return stride === 4
    ? [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]
    : [buf[off], buf[off + 1], buf[off + 2]];
}

export function luma709(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function regionMeanLuma(buf, width, x0, y0, x1, y1, stride = 3) {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const off = (y * width + x) * stride;
      sum += luma709(buf[off], buf[off + 1], buf[off + 2]);
      count += 1;
    }
  }
  return sum / Math.max(1, count);
}

export function regionMeanRgb(buf, width, x0, y0, x1, y1, stride = 3) {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const off = (y * width + x) * stride;
      r += buf[off];
      g += buf[off + 1];
      b += buf[off + 2];
      count += 1;
    }
  }
  const denom = Math.max(1, count);
  return [r / denom, g / denom, b / denom];
}

export function brightCentroidX(buf, width, y0, y1, thresh = 110, weightFn) {
  let sumW = 0;
  let sumX = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const off = (y * width + x) * 3;
      const w = weightFn
        ? weightFn(buf[off], buf[off + 1], buf[off + 2])
        : (() => {
            const lum = luma709(buf[off], buf[off + 1], buf[off + 2]);
            return lum > thresh ? lum : 0;
          })();
      if (w > 0) {
        sumW += w;
        sumX += w * x;
      }
    }
  }
  return sumW > 0 ? sumX / sumW : NaN;
}

export function litColsOnRow(buf, width, y, predicate) {
  let cols = 0;
  for (let x = 0; x < width; x += 1) {
    const off = (y * width + x) * 3;
    if (predicate(buf[off], buf[off + 1], buf[off + 2], x)) cols += 1;
  }
  return cols;
}

export function meanHorizGrad(buf, width, x0, y0, x1, y1) {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x + 1 < x1; x += 1) {
      const o1 = (y * width + x) * 3;
      const o2 = o1 + 3;
      const l1 = luma709(buf[o1], buf[o1 + 1], buf[o1 + 2]);
      const l2 = luma709(buf[o2], buf[o2 + 1], buf[o2 + 2]);
      sum += Math.abs(l2 - l1);
      count += 1;
    }
  }
  return sum / Math.max(1, count);
}

export async function writeRgbSequence(file, width, height, frameCount, pixelAtFrame) {
  const buf = Buffer.alloc(frameCount * width * height * 3);
  for (let f = 0; f < frameCount; f += 1) {
    const base = f * width * height * 3;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const [r, g, b] = pixelAtFrame(f, x, y);
        const off = base + (y * width + x) * 3;
        buf[off] = r;
        buf[off + 1] = g;
        buf[off + 2] = b;
      }
    }
  }
  await writeFile(file, buf);
}

export async function encodeRgbMp4({
  rawPath,
  outPath,
  width,
  height,
  fps = "30",
  gop = 30,
  bframes = 0,
  crf = 10,
  extraArgs = [],
}) {
  await ffmpeg([
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${width}x${height}`, "-r", String(fps), "-i", rawPath,
    "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
    "-c:v", "libx264", "-crf", String(crf), "-pix_fmt", "yuv420p",
    "-g", String(gop), "-bf", String(bframes),
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
    ...extraArgs,
    "-movflags", "+faststart",
    outPath,
  ]);
}

export async function loadPackages() {
  const [
    appNode,
    pictureProgram,
    temporalAlgebra,
    nleDelivery,
    nleSessionHost,
    nleSessionAdapter,
    nleSessionProgramme,
    nleCore,
    renderLocal,
    renderLocalProbe,
    mediaCore,
    captionStyle,
  ] = await Promise.all([
    import(pathToFileURL(join(repoRoot, "dist/application-node.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/picture-program/dist/index.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/temporal/dist/algebra.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/host.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/node-adapter.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/programme.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/render-local/dist/media/probe.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/media/dist/index.js")).href),
    import(pathToFileURL(join(repoRoot, "packages/nle/dist/sdk/typography/caption/style-inspector.js")).href),
  ]);

  return {
    ...appNode,
    ...pictureProgram,
    ...temporalAlgebra,
    ...nleDelivery,
    ...nleSessionHost,
    ...nleSessionAdapter,
    ...nleSessionProgramme,
    ...nleCore,
    ...renderLocal,
    ...renderLocalProbe,
    ...mediaCore,
    editCaptionStyle: captionStyle.editStyle,
  };
}

export async function openVerifyHarness({ requireHw = false, backend = "auto", checkFilters = [] } = {}) {
  const pkgs = await loadPackages();
  const encoders = await detectFfmpegEncoders();
  const workDir = await mkdtemp(join(tmpdir(), "hypit-verify-render-"));
  const mediaDir = join(workDir, "media");
  const cacheRoot = join(workDir, "cache");
  const dataRoot = join(workDir, "data");
  await mkdir(mediaDir, { recursive: true });

  const renderRuntime = pkgs.openLocalRenderRuntime({ cacheRoot });
  const app = pkgs.openNodeHypitApplication({ dataRoot, cacheRoot, renderRuntime });
  const projRoot = join(workDir, "project");
  const reg = await app.createProject({ root: projRoot, name: "VerifyRenderMatrix" });

  // Link built workspace @hypit/ranking-board package into the temp project (junction on Windows)
  // and expose it as a project-local component entry (`components/ranking-board.ts`).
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
    dependencies: { "@hypit/ranking-board": "1.1.0" },
  }, null, 2));
  await writeFile(
    join(projRoot, "components", "ranking-board.ts"),
    'export { default } from "@hypit/ranking-board/hypit";\n',
    "utf8",
  );

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;

  const delivery = pkgs.openNleDeliveryService({ host, executor: renderRuntime.video });
  const results = [];
  const paths = {
    classicAv: join(mediaDir, "classic-av.mp4"),
    fmp4: join(mediaDir, "fmp4-bf3.mp4"),
    fmp460: join(mediaDir, "fmp4-60fps.mp4"),
    mkv: join(mediaDir, "source-bf2.mkv"),
    ts: join(mediaDir, "source-mpegts.ts"),
    mpeg4Mov: join(mediaDir, "mpeg4-60fps.mov"),
    overlayPng: join(mediaDir, "badge-alpha.png"),
    oracleRot90: join(mediaDir, "oracle-rot90.mp4"),
    oracleSar43: join(mediaDir, "oracle-sar43.mp4"),
    oracleColrBt601: join(mediaDir, "oracle-colr-bt601.mp4"),
    oracleFullRangePc: join(mediaDir, "oracle-fullrange-pc.mp4"),
    r2MovingBox: join(mediaDir, "r2-moving-box.mp4"),
    r2FastBars: join(mediaDir, "r2-fast-bars.mp4"),
    r2HighFps120: join(mediaDir, "r2-highfps-120.mp4"),
    r2Bars24: join(mediaDir, "r2-bars-24.mp4"),
    r2Opposing: join(mediaDir, "r2-opposing-fast.mp4"),
    r2FlashDarkCut: join(mediaDir, "r2-flash-dark-cut.mp4"),
  };
  const assets = {};
  const mediaPromises = new Map();

  const adopt = async (sourcePath, mediaType) =>
    (await host.assets.adopt({ sourcePath, mediaType })).reference.path;

  const synthesizeMediaKey = async (key) => {
    switch (key) {
      case "classicAv":
        await ffmpeg([
          "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=3",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "60",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
          paths.classicAv,
        ]);
        assets.classicAv = await adopt(paths.classicAv, "video/mp4");
        break;
      case "fmp4":
        await ffmpeg([
          "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-g", "60",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          paths.fmp4,
        ]);
        assets.fmp4 = await adopt(paths.fmp4, "video/mp4");
        break;
      case "fmp460":
        await ffmpeg([
          "-f", "lavfi", "-i", "testsrc2=s=640x360:r=60:d=2",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "120",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          paths.fmp460,
        ]);
        assets.fmp460 = await adopt(paths.fmp460, "video/mp4");
        break;
      case "mkv":
        await ffmpeg([
          "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          paths.mkv,
        ]);
        assets.mkv = await adopt(paths.mkv, "video/x-matroska");
        break;
      case "ts":
        await ffmpeg([
          "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "30",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-f", "mpegts",
          paths.ts,
        ]);
        assets.ts = await adopt(paths.ts, "video/mp2t");
        break;
      case "mpeg4Mov":
        await ffmpeg([
          "-f", "lavfi", "-i", "testsrc2=s=640x360:r=60:d=1",
          "-c:v", "mpeg4", "-q:v", "4", "-pix_fmt", "yuv420p",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          paths.mpeg4Mov,
        ]);
        assets.mpeg4Mov = await adopt(paths.mpeg4Mov, "video/quicktime");
        break;
      case "overlayPng":
        await ffmpeg([
          "-f", "lavfi", "-i", "color=c=0x22cc88@0.85:s=240x80:d=1",
          "-frames:v", "1", "-pix_fmt", "rgba",
          paths.overlayPng,
        ]);
        assets.overlayPng = await adopt(paths.overlayPng, "image/png");
        break;
      case "oracle": {
        const rotRaw = join(mediaDir, "oracle-rot90.rgb");
        const rotTmp = join(mediaDir, "oracle-rot90-unrotated.mp4");
        await writeRgbSequence(rotRaw, 320, 180, 1, (_, x, y) => {
          if (x < 160 && y < 90) return [220, 40, 40];
          if (x >= 160 && y < 90) return [40, 200, 40];
          if (x < 160 && y >= 90) return [40, 80, 220];
          return [230, 210, 40];
        });
        await ffmpeg([
          "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "320x180", "-r", "30", "-i", rotRaw,
          "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709",
          "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
          rotTmp,
        ]);
        await ffmpeg(["-display_rotation", "-90", "-i", rotTmp, "-c", "copy", "-movflags", "+faststart", paths.oracleRot90]);

        const sarRaw = join(mediaDir, "oracle-sar43.rgb");
        await writeRgbSequence(sarRaw, 180, 136, 1, (_, x) => (x < 90 ? [40, 200, 210] : [210, 50, 190]));
        await ffmpeg([
          "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "180x136", "-r", "30", "-i", sarRaw,
          "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt709,setsar=4/3",
          "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
          "-movflags", "+faststart", paths.oracleSar43,
        ]);

        const bt601Raw = join(mediaDir, "oracle-colr-bt601.rgb");
        const bt601H264 = join(mediaDir, "oracle-colr-bt601.h264");
        await writeRgbSequence(bt601Raw, 210, 160, 1, (_, x) =>
          (x < 70 ? [220, 40, 40] : x < 140 ? [40, 200, 40] : [40, 80, 220]));
        await ffmpeg([
          "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "210x160", "-r", "30", "-i", bt601Raw,
          "-t", "1", "-vf", "scale=in_range=pc:out_range=tv:out_color_matrix=bt601",
          "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
          "-f", "h264", bt601H264,
        ]);
        await ffmpeg([
          "-r", "30", "-i", bt601H264, "-c:v", "copy",
          "-colorspace", "smpte170m", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-movflags", "+faststart", paths.oracleColrBt601,
        ]);

        const pcRaw = join(mediaDir, "oracle-fullrange-pc.rgb");
        await writeRgbSequence(pcRaw, 210, 160, 1, (_, x, y) => {
          if (y >= 80) return [220, 40, 40];
          return x < 70 ? [0, 0, 0] : x < 140 ? [128, 128, 128] : [255, 255, 255];
        });
        await ffmpeg([
          "-stream_loop", "29", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "210x160", "-r", "30", "-i", pcRaw,
          "-t", "1", "-vf", "scale=in_range=pc:out_range=pc:out_color_matrix=bt709",
          "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuvj420p", "-g", "30", "-bf", "0",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "pc",
          "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=on",
          "-movflags", "+faststart", paths.oracleFullRangePc,
        ]);

        assets.oracleRot90 = await adopt(paths.oracleRot90, "video/mp4");
        assets.oracleSar43 = await adopt(paths.oracleSar43, "video/mp4");
        assets.oracleColrBt601 = await adopt(paths.oracleColrBt601, "video/mp4");
        assets.oracleFullRangePc = await adopt(paths.oracleFullRangePc, "video/mp4");
        break;
      }
      case "flow": {
        const w = 320;
        const h = 180;
        const boxRaw = join(mediaDir, "r2-moving-box.rgb");
        await writeRgbSequence(boxRaw, w, h, 30, (f, x, y) => {
          if (f < 20) {
            const dx = x - (44 + 12 * f);
            const dy = y - 90;
            if (Math.abs(dx) < 24 && Math.abs(dy) < 24) {
              return Math.abs(dx) < 11 && Math.abs(dy) < 11 ? [250, 212, 64] : [240, 246, 250];
            }
            return [24, 34, 52];
          }
          return (x >= 200 && x < 280 && y >= 100 && y < 156) ? [24, 64, 88] : [224, 122, 42];
        });
        await encodeRgbMp4({ rawPath: boxRaw, outPath: paths.r2MovingBox, width: w, height: h, fps: 30, gop: 30, bframes: 0 });

        const barsRaw = join(mediaDir, "r2-fast-bars.rgb");
        await writeRgbSequence(barsRaw, w, h, 60, (f, x, y) => {
          const x0 = 20 + 4 * f;
          return (x >= x0 && x < x0 + 10 && y >= 24 && y < 156) ? [242, 246, 250] : [24, 34, 52];
        });
        await encodeRgbMp4({ rawPath: barsRaw, outPath: paths.r2FastBars, width: w, height: h, fps: 30, gop: 30, bframes: 2 });

        const bars24Raw = join(mediaDir, "r2-bars-24.rgb");
        await writeRgbSequence(bars24Raw, w, h, 24, (f, x, y) => {
          const x0 = 16 + 12 * f;
          return (x >= x0 && x < x0 + 10 && y >= 24 && y < 156) ? [244, 246, 250] : [24, 34, 52];
        });
        await encodeRgbMp4({ rawPath: bars24Raw, outPath: paths.r2Bars24, width: w, height: h, fps: 24, gop: 24, bframes: 0 });

        const oppRaw = join(mediaDir, "r2-opposing-fast.rgb");
        await writeRgbSequence(oppRaw, w, h, 12, (f, x, y) => {
          const step = Math.min(f, 5);
          const redCx = 42 + 48 * step;
          const blueCx = 278 - 48 * step;
          if (Math.abs(x - redCx) < 18 && y >= 52 && y < 88) {
            return ((x - redCx + 18) % 6) < 3 ? [242, 44, 38] : [205, 26, 24];
          }
          if (Math.abs(x - blueCx) < 18 && y >= 90 && y < 126) {
            return ((x - blueCx + 18) % 6) < 3 ? [32, 105, 244] : [20, 78, 205];
          }
          return [22, 28, 40];
        });
        await encodeRgbMp4({ rawPath: oppRaw, outPath: paths.r2Opposing, width: w, height: h, fps: 30, gop: 12, bframes: 0 });

        const fdRaw = join(mediaDir, "r2-flash-dark-cut.rgb");
        await writeRgbSequence(fdRaw, w, h, 16, (f, x, y) => {
          if (f < 8) {
            const dx = x - (60 + 20 * Math.min(f, 5));
            const dy = y - 90;
            const flash = f === 3 ? 70 : 0;
            let r = 24;
            let g = 34;
            let b = 52;
            if (Math.abs(dx) < 24 && Math.abs(dy) < 24) {
              if (Math.abs(dx) < 11 && Math.abs(dy) < 11) { r = 185; g = 160; b = 54; }
              else { r = 175; g = 180; b = 184; }
            }
            return [Math.min(255, r + flash), Math.min(255, g + flash), Math.min(255, b + flash)];
          }
          if (f < 12) {
            if (x >= 20 && x < 124 && y >= 20 && y < 160) {
              return ((x + y) & 8) === 0 ? [52, 62, 76] : [40, 48, 62];
            }
            return [14, 18, 26];
          }
          if (x >= 176 && x < 300 && y >= 96 && y < 162) {
            return ((x * 2 + y) & 8) === 0 ? [72, 52, 42] : [56, 40, 32];
          }
          return [18, 16, 14];
        });
        await encodeRgbMp4({ rawPath: fdRaw, outPath: paths.r2FlashDarkCut, width: w, height: h, fps: 30, gop: 16, bframes: 0 });

        assets.r2MovingBox = await adopt(paths.r2MovingBox, "video/mp4");
        assets.r2FastBars = await adopt(paths.r2FastBars, "video/mp4");
        assets.r2Bars24 = await adopt(paths.r2Bars24, "video/mp4");
        assets.r2Opposing = await adopt(paths.r2Opposing, "video/mp4");
        assets.r2FlashDarkCut = await adopt(paths.r2FlashDarkCut, "video/mp4");
        break;
      }
      case "highFps120": {
        const w = 320;
        const h = 180;
        const raw = join(mediaDir, "r2-highfps-120.rgb");
        await writeRgbSequence(raw, w, h, 60, (f, x, y) => {
          const x0 = 20 + 3 * f;
          return (x >= x0 && x < x0 + 8 && y >= 24 && y < 156) ? [244, 246, 250] : [24, 34, 52];
        });
        await encodeRgbMp4({ rawPath: raw, outPath: paths.r2HighFps120, width: w, height: h, fps: 120, gop: 60, bframes: 2 });
        assets.r2HighFps120 = await adopt(paths.r2HighFps120, "video/mp4");
        break;
      }
      default:
        throw new Error(`Unknown shared media key "${key}"`);
    }
  };

  async function ensureMedia(...keys) {
    const tasks = [];
    for (const key of keys) {
      let promise = mediaPromises.get(key);
      if (promise === undefined) {
        promise = synthesizeMediaKey(key);
        mediaPromises.set(key, promise);
      }
      tasks.push(promise);
    }
    await Promise.all(tasks);
  }

  async function awaitDeliveryObservation(handle, label, service = delivery) {
    while (true) {
      const obs = service.observe(handle);
      if (obs.state !== "queued" && obs.state !== "running") {
        if (obs.state !== "complete") {
          throw new Error(`Case "${label}" failed (${obs.state}): ${obs.diagnostic ?? "unknown"}`);
        }
        const exec = obs.result?.execution;
        const allCachedSplice = exec !== undefined
          && exec.gpuBackend === undefined
          && (exec.timings?.cachedSegmentFrames ?? 0) > 0
          && exec.timings?.renderMs === 0
          && exec.timings?.encodeMs === 0;
        if (
          (backend === "webgpu" || backend === "webgl2")
          && exec !== undefined
          && exec.capture !== "stream-copy"
          && exec.capture !== "audio-only"
          && !allCachedSplice
        ) {
          assert(
            exec.gpuBackend === backend,
            `${label}: explicit --backend=${backend} required, but worker ran on ${exec.gpuBackend ?? "unknown"} (${exec.gpuBackendReason ?? ""})`,
          );
        }
        return obs;
      }
      await new Promise(r => setTimeout(r, 60));
    }
  }

  async function awaitDelivery(handle, label, service = delivery) {
    return (await awaitDeliveryObservation(handle, label, service)).result;
  }

  function recordResult(name, wallMs, detail = {}) {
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

  function enforceWebCodecsDecode(name, exec, opts = {}) {
    assert(exec.capture === "webcodecs", `${name}: expected webcodecs capture, got ${exec.capture} (${exec.fallbackReason ?? ""})`);
    const t = exec.timings;
    assert(t !== undefined, `${name}: missing timings`);
    assert((t.decoderResets ?? 0) === 0, `${name}: unexpected decoderResets=${t.decoderResets}`);
    const maxSurfaces = opts.maxSurfaces ?? 20;
    assert((t.peakSurfaces ?? 0) <= maxSurfaces, `${name}: peakSurfaces=${t.peakSurfaces} exceeded ${maxSurfaces}`);
    if ((exec.hardwareEncoder || requireHw) && !opts.allowSwDecode) {
      const okMode = opts.allowWarmL2 ? (t.decoderMode === "hw" || t.decoderMode === "none") : t.decoderMode === "hw";
      assert(okMode, `${name}: expected hw decode with hardware video codec engine, got ${t.decoderMode}`);
    }
  }

  function buildNleProject({
    id,
    name,
    width = 1280,
    height = 720,
    colorSpace,
    displayTransform,
    pictureTracks = [],
    transitions = [],
    audioTracks = [],
    audioBuses = [],
    crossfades = [],
    groups = [],
    values,
    signals,
    extraCompositions = [],
  }) {
    const project = pkgs.createNleProject({ id, name, canvas: { width, height } });
    return {
      ...project,
      compositions: [{
        id: project.compositions[0].id,
        name: project.compositions[0].name,
        picture: {
          canvas: { width, height },
          ...(colorSpace === undefined ? {} : { colorSpace }),
          ...(displayTransform === undefined ? {} : { displayTransform }),
          ...(signals === undefined ? {} : { signals }),
          tracks: pictureTracks,
          transitions,
        },
        audio: { tracks: audioTracks, buses: audioBuses, crossfades },
        groups,
        ...(values === undefined ? {} : { values }),
      }, ...extraCompositions],
    };
  }

  function prepareProject(proj, opts = {}) {
    return pkgs.prepareNleCompilation({
      host,
      document: opts.document ?? "timeline.svml",
      snapshot: proj,
      composition: opts.composition ?? proj.compositions[0].id,
      ...(opts.pictureOnly === undefined ? {} : { pictureOnly: opts.pictureOnly }),
      ...(opts.cache === undefined ? {} : { cache: opts.cache }),
    });
  }

  async function writeTimeline(fileName, spec) {
    const project = buildNleProject(spec);
    await writeFile(join(projRoot, fileName), pkgs.serializeNleProject(project), "utf8");
    return project;
  }

  async function runExportCase({
    name,
    pictureTracks = [],
    transitions = [],
    audioTracks = [],
    audioBuses = [],
    crossfades = [],
    groups = [],
    values,
    extraCompositions = [],
    width = 1280,
    height = 720,
    fps = 30,
    frameRate,
    colorSpace,
    displayTransform,
    background = "#101418",
    quality = "standard",
    withAudio = false,
    smartRender,
    range,
    expectedFrames,
    expectAudio = false,
    expectMoving = true,
    minYavg = 18,
    record = false,
    check,
  }) {
    await writeTimeline("timeline.svml", {
      id: `case-${name}`,
      name,
      width,
      height,
      colorSpace,
      displayTransform,
      pictureTracks,
      transitions,
      audioTracks,
      audioBuses,
      crossfades,
      groups,
      values,
      extraCompositions,
    });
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
          background,
          quality,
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
    assert(
      probed.video.width === width && probed.video.height === height,
      `${name}: expected ${width}x${height}, got ${probed.video.width}x${probed.video.height}`,
    );
    assert(
      Number(probed.video.nb_read_frames) === expectedFrames,
      `${name}: expected ${expectedFrames} frames, got ${probed.video.nb_read_frames}`,
    );
    assert(
      probed.video.color_space === "bt709" && isValidBt709ColorRange(probed.video.color_range, exec.hardwareEncoder),
      `${name}: expected bt709 color metadata, got ${probed.video.color_space}/${probed.video.color_range}`,
    );
    if (expectAudio) {
      assert(
        probed.audio !== undefined && Number(probed.audio.sample_rate) === 48000,
        `${name}: expected 48kHz audio stream, got ${JSON.stringify(probed.audio)}`,
      );
    }
    assert(
      pixels.frameCount === expectedFrames,
      `${name}: signalstats frame count mismatch (${pixels.frameCount} vs ${expectedFrames})`,
    );
    assert(
      pixels.minYavg >= minYavg,
      `${name}: detected black frame (minYavg=${pixels.minYavg} < ${minYavg})`,
    );
    if (expectMoving) {
      assert(pixels.maxYdif > 0.2, `${name}: video appears frozen (maxYdif=${pixels.maxYdif})`);
    }
    if (requireHw && exec.capture !== "stream-copy") {
      assert(exec.hardwareGpu === true, `${name}: --require-hw set but hardwareGpu=${exec.hardwareGpu}`);
      assert(exec.hardwareEncoder === true, `${name}: --require-hw set but hardwareEncoder=${exec.hardwareEncoder}`);
    }
    if ((backend === "webgpu" || backend === "webgl2") && exec.capture !== "stream-copy") {
      assert(
        exec.gpuBackend === backend,
        `${name}: explicit --backend=${backend} required, but worker ran on ${exec.gpuBackend ?? "unknown"} (${exec.gpuBackendReason ?? ""})`,
      );
    }
    await check?.({ exec, probed, pixels, wallMs, outPath, warnings: obs.warnings });

    if (record) {
      const t = exec.timings;
      recordResult(name, wallMs, {
        frames: expectedFrames,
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
    }
    return { exec, probed, pixels, wallMs, outPath, warnings: obs.warnings };
  }

  async function renderStill({
    document,
    destination,
    width = 320,
    height = 180,
    fps = 30,
    frameRate,
    frames = [0],
    background = "#000000",
    alpha,
    sheet,
    decodeRgba = false,
  }) {
    const handle = await delivery.start({
      document,
      destination,
      profile: {
        picture: {
          width,
          height,
          frameRate: frameRate ?? { numerator: fps, denominator: 1 },
          background,
          format: "png",
          frames,
          ...(alpha === undefined ? {} : { alpha }),
          ...(sheet === undefined ? {} : { sheet }),
        },
      },
    });
    const obs = await awaitDeliveryObservation(handle, destination);
    if (backend === "webgpu" || backend === "webgl2") {
      const activeBackend = obs.result.execution?.gpuBackend;
      assert(
        activeBackend === backend,
        `${destination}: explicit --backend=${backend} required, but worker ran on ${activeBackend ?? "unknown"} (${obs.result.execution?.gpuBackendReason ?? ""})`,
      );
    }
    const outPath = obs.result.outputs?.[0]?.address ?? obs.result.resource.address;
    const pixels = decodeRgba ? await decodeFrameRgba(outPath, 0) : await decodeFrameRgb24(outPath, 0);
    return { res: obs.result, obs, outPath, pixels };
  }

  async function writeLocalComponents(entries) {
    const dirs = {};
    for (const [dirName, files] of Object.entries(entries)) {
      const dir = join(projRoot, "components", dirName);
      await mkdir(dir, { recursive: true });
      for (const [relPath, content] of Object.entries(files)) {
        const full = join(dir, relPath);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, content, "utf8");
      }
      dirs[dirName] = dir;
    }
    await host.components.refresh();
    const diags = host.components.diagnostics();
    assert(diags.length === 0, `Components [${Object.keys(entries).join(", ")}] refresh failed: ${JSON.stringify(diags)}`);
    return dirs;
  }

  async function writeLocalComponent(dirName, files) {
    const dirs = await writeLocalComponents({ [dirName]: files });
    return dirs[dirName];
  }

  async function removeLocalComponent(dirNames, extraDocs = []) {
    const list = Array.isArray(dirNames) ? dirNames : [dirNames];
    for (const dirName of list) {
      await rm(join(projRoot, "components", dirName), { recursive: true, force: true }).catch(() => undefined);
    }
    for (const doc of extraDocs) {
      await rm(join(projRoot, doc), { force: true }).catch(() => undefined);
    }
    await host.components.refresh();
    await host.assets.refresh();
  }

  function shouldRunCheck(dimId, checkId) {
    if (checkFilters.length === 0) return true;
    const full = `${dimId}.${checkId}`.toLowerCase();
    const dimLower = dimId.toLowerCase();
    const chkLower = checkId.toLowerCase();
    return checkFilters.some(token => {
      const t = token.toLowerCase();
      return t === dimLower || t === full || chkLower.includes(t) || full.includes(t);
    });
  }

  let closedDeliveryAndLease = false;
  async function closeDeliveryAndLease() {
    if (closedDeliveryAndLease) return;
    closedDeliveryAndLease = true;
    delivery.close();
    await lease.close();
  }

  async function verifyOrphanCacheCleanup() {
    await closeDeliveryAndLease();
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
    assert(
      !proxyExists && !segExists && !previewExists,
      `Orphan caches survived unregisterProject (proxy=${proxyExists}, seg=${segExists}, preview=${previewExists})`,
    );
  }

  async function close() {
    try {
      await closeDeliveryAndLease();
    } catch {
      // ignore double-close errors during unwind
    }
    try {
      await app.close();
    } finally {
      try {
        await renderRuntime.close();
      } finally {
        await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }

  return {
    pkgs,
    encoders,
    workDir,
    mediaDir,
    cacheRoot,
    dataRoot,
    projRoot,
    reg,
    app,
    lease,
    host,
    delivery,
    renderRuntime,
    requireHw,
    backend,
    paths,
    assets,
    results,
    adopt,
    ensureMedia,
    awaitDeliveryObservation,
    awaitDelivery,
    recordResult,
    enforceWebCodecsDecode,
    buildNleProject,
    prepareProject,
    writeTimeline,
    runExportCase,
    renderStill,
    writeLocalComponent,
    writeLocalComponents,
    removeLocalComponent,
    shouldRunCheck,
    verifyOrphanCacheCleanup,
    close,
  };
}
