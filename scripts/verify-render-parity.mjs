#!/usr/bin/env node
/**
 * 3-Way Pixel Parity & Before/After Golden Regression Suite for Hypit NLE.
 *
 * Compares:
 *   1. Export path (`NleDeliveryService` -> WebCodecs/FFmpeg MP4 -> FFmpeg RGBA decode)
 *   2. Preview path (`NleStudioProgramme` -> local HTTP -> headless Chromium `seekFrame` -> `#hypit-presentation` RGBA)
 *   3. Reference Oracle (`NleCompilation` -> forced FFmpeg Tier C source decode -> lossless PNG capture)
 *   4. Optional Before/After Baseline (`--record-baseline <dir>` / `--compare-baseline <dir>`)
 *
 * Usage:
 *   node scripts/verify-render-parity.mjs
 *   node scripts/verify-render-parity.mjs --record-baseline /tmp/hypit-render-baseline
 *   node scripts/verify-render-parity.mjs --compare-baseline /tmp/hypit-render-baseline
 *   node scripts/verify-render-parity.mjs --cases=01,03,07
 */
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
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

const recordBaselineDir = parseArgValue("--record-baseline");
const compareBaselineDir = parseArgValue("--compare-baseline");
const casesFilterRaw = parseArgValue("--cases");
const casesFilter = casesFilterRaw ? casesFilterRaw.split(",").map(s => s.trim()).filter(Boolean) : null;
const allowKnownBaselineFailures = process.argv.includes("--allow-baseline-diff");
const skipPreview = process.argv.includes("--skip-preview");
const skipOracle = process.argv.includes("--skip-oracle");

const { openNodeHypitApplication } = await import(pathToFileURL(join(repoRoot, "dist/application-node.js")).href);
const { openNleDeliveryService, prepareNleCompilation } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/delivery/index.js")).href);
const { createNleProject, serializeNleProject } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/index.js")).href);
const { NleStudioProgramme } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/programme.js")).href);
const { openLocalRenderRuntime, resolveDefaultChromiumPath, captureHtmlFramesLocally } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/index.js")).href);
const { ChromiumHtmlPage } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/chromium/page.js")).href);
const { chromiumHtmlBackend } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/chromium/render.js")).href);

const workDir = await mkdtemp(join(tmpdir(), "hypit-verify-parity-"));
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
    maxBuffer: 16 * 1024 * 1024,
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

async function decodePngToRgba(pngBytes, width, height) {
  const tmpPng = join(workDir, `dec-${Math.random().toString(36).slice(2)}.png`);
  await writeFile(tmpPng, pngBytes);
  try {
    const { stdout } = await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-i", tmpPng,
      "-vf", `scale=${width}:${height}:flags=neighbor`,
      "-f", "rawvideo", "-pix_fmt", "rgba", "-",
    ], { encoding: "buffer", maxBuffer: width * height * 4 + 1024 * 1024, timeout: 30_000 });
    return new Uint8Array(stdout.buffer, stdout.byteOffset, width * height * 4);
  } finally {
    await rm(tmpPng, { force: true }).catch(() => undefined);
  }
}

async function decodeVideoFramesToRgba(mp4Path, frameIndices, width, height) {
  const out = new Map();
  const expr = frameIndices.map(f => `eq(n\\,${f})`).join("+");
  const { stdout } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-i", mp4Path,
    "-vf", `select='${expr}'`,
    "-fps_mode", "passthrough",
    "-f", "rawvideo", "-pix_fmt", "rgba", "-",
  ], { encoding: "buffer", maxBuffer: width * height * 4 * (frameIndices.length + 2), timeout: 60_000 });
  const frameBytes = width * height * 4;
  for (let i = 0; i < frameIndices.length; i++) {
    const start = i * frameBytes;
    if (start + frameBytes > stdout.byteLength) {
      throw new Error(`Decoded MP4 ${mp4Path} yielded fewer frames than requested (${i}/${frameIndices.length}).`);
    }
    out.set(frameIndices[i], new Uint8Array(stdout.buffer, stdout.byteOffset + start, frameBytes));
  }
  return out;
}

function compareRgba(a, b) {
  if (a.byteLength !== b.byteLength) {
    throw new Error(`RGBA buffer size mismatch: ${a.byteLength} vs ${b.byteLength}`);
  }
  const pixels = a.byteLength / 4;
  let sumAbs = 0;
  let sumSq = 0;
  let maxAbs = 0;
  for (let i = 0; i < a.byteLength; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a[i + c] - b[i + c]);
      sumAbs += d;
      sumSq += d * d;
      if (d > maxAbs) maxAbs = d;
    }
  }
  const samples = pixels * 3;
  const mae = sumAbs / samples;
  const mse = sumSq / samples;
  const psnr = mse === 0 ? 99.99 : Math.min(99.99, 10 * Math.log10((255 * 255) / mse));
  return {
    mae: Number(mae.toFixed(3)),
    psnr: Number(psnr.toFixed(2)),
    maxAbs,
  };
}

function sampleRegionRgb(rgba, width, height, rx, ry, rw, rh) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  const x0 = Math.max(0, Math.floor(rx));
  const y0 = Math.max(0, Math.floor(ry));
  const x1 = Math.min(width, Math.ceil(rx + rw));
  const y1 = Math.min(height, Math.ceil(ry + rh));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      r += rgba[idx];
      g += rgba[idx + 1];
      b += rgba[idx + 2];
      n += 1;
    }
  }
  if (n === 0) return [0, 0, 0];
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

/** Generate a deterministic 17x17x17 warm teal-orange 3D .cube LUT. */
function buildSyntheticCubeLut(size = 17) {
  const lines = [
    'TITLE "Hypit Synthetic Parity LUT"',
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
        // Subtle S-curve + warm highlights / cool shadows
        const rr = Math.min(1, Math.max(0, rf * 0.92 + 0.08 * Math.pow(rf, 0.85) + 0.06 * luma));
        const gg = Math.min(1, Math.max(0, gf * 0.96 + 0.03 * (1 - Math.abs(luma - 0.5) * 2)));
        const bb = Math.min(1, Math.max(0, bf * 0.90 + 0.09 * (1 - luma) * bf + 0.02));
        lines.push(`${rr.toFixed(6)} ${gg.toFixed(6)} ${bb.toFixed(6)}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

function assert(cond, msg) {
  if (!cond) throw new Error(`PARITY ASSERTION FAILED: ${msg}`);
}

/** Local HTTP server exposing NleStudioProgramme for headless Chromium preview verification. */
async function startProgrammeHttpServer(programme) {
  let latestWindow = null;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;

      const docMatch = /^\/api\/programme\/([^/]+)\/index\.html$/u.exec(path);
      if (docMatch) {
        const html = await programme.document(decodeURIComponent(docMatch[1]), 0);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
        return;
      }

      const installedMatch = /^\/api\/programme\/([^/]+)\/installed$/u.exec(path);
      if (installedMatch) {
        const gen = decodeURIComponent(installedMatch[1]);
        const win = url.searchParams.get("window") ?? "";
        latestWindow = { gen, win };
        programme.installed(gen, win);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      const rawSourceMatch = /^\/__hypit_source\/([^/]+)\/(\d+)\.rgba$/u.exec(path);
      if (rawSourceMatch && latestWindow) {
        const ac = new AbortController();
        req.on("close", () => ac.abort());
        const png = await programme.sourceFrame(
          latestWindow.gen,
          latestWindow.win,
          decodeURIComponent(rawSourceMatch[1]),
          Number(rawSourceMatch[2]),
          ac.signal,
        );
        const w = png.readUInt32BE(16);
        const h = png.readUInt32BE(20);
        const rgba = await new Promise((resolveBuf, rejectBuf) => {
          const child = execFile("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-f", "image2pipe", "-vcodec", "png", "-i", "pipe:0",
            "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
          ], { encoding: "buffer", maxBuffer: w * h * 4 + 1024 * 1024 }, (err, out) => err ? rejectBuf(err) : resolveBuf(out));
          child.stdin.end(png);
        });
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "x-hypit-width": String(w),
          "x-hypit-height": String(h),
          "cache-control": "no-store",
        });
        res.end(rgba);
        return;
      }

      const rendMatch = /^\/api\/programme\/([^/]+)\/renditions\.json$/u.exec(path);
      if (rendMatch) {
        const win = url.searchParams.get("window") ?? "";
        const data = await programme.renditions(decodeURIComponent(rendMatch[1]), win);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
        return;
      }

      const sourceMatch = /^\/api\/programme\/([^/]+)\/windows\/([^/]+)\/source\/([^/]+)\/(\d+)\.png$/u.exec(path);
      if (sourceMatch) {
        const ac = new AbortController();
        req.on("close", () => ac.abort());
        const png = await programme.sourceFrame(
          decodeURIComponent(sourceMatch[1]),
          decodeURIComponent(sourceMatch[2]),
          decodeURIComponent(sourceMatch[3]),
          Number(sourceMatch[4]),
          ac.signal,
        );
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        res.end(png);
        return;
      }

      const assetMatch = /^\/api\/programme-assets\/([^/]+)$/u.exec(path);
      if (assetMatch) {
        const resource = programme.resourceByKey(decodeURIComponent(assetMatch[1]));
        const info = await stat(resource.address);
        const total = info.size;
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/u.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
            res.writeHead(206, {
              "content-type": resource.mediaType || "application/octet-stream",
              "content-range": `bytes ${start}-${end}/${total}`,
              "accept-ranges": "bytes",
              "content-length": String(end - start + 1),
            });
            createReadStream(resource.address, { start, end }).pipe(res);
            return;
          }
        }
        res.writeHead(200, {
          "content-type": resource.mediaType || "application/octet-stream",
          "accept-ranges": "bytes",
          "content-length": String(total),
        });
        createReadStream(resource.address).pipe(res);
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(resolveClose => server.close(() => resolveClose())),
  };
}

/** Capture Preview RGBA frames via real NleStudioProgramme + ChromiumHtmlPage. */
async function capturePreviewFrames({
  programme,
  httpOrigin,
  chromiumPath,
  project,
  width,
  height,
  fps,
  sampleFrames,
  waitProxies = false,
}) {
  const compId = project.compositions[0].id;
  const proj = programme.select(project.id, compId, project, { numerator: fps, denominator: 1 }, 1, undefined, "full");
  if (waitProxies) {
    // Allow proxy service (if any) a moment; we use whatever rendition NleStudioProgramme exposes.
    await new Promise(r => setTimeout(r, 100));
  }
  const url = `${httpOrigin}/${proj.document}`;
  const page = await ChromiumHtmlPage.open({
    executable: chromiumPath,
    url,
    width,
    height,
    selection: [{ startFrame: 0, endFrameExclusive: Math.max(...sampleFrames) + 1 }],
  });
  const framesOut = new Map();
  try {
    // Extract the driver options by reading the presentation script or invoking seekFrame with exact options.
    // The programme driver already runs on window load, and listens to postMessage `{ kind: 'programme-seek', ... }`!
    for (const frame of sampleFrames) {
      const pngBase64 = await page.measure(`(async () => {
        const player = window.__hypitFrameProgram;
        if (!player) throw new Error("Missing __hypitFrameProgram");
        const done = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("Preview seek timeout at frame ${frame}")), 25000);
          const onMsg = (ev) => {
            const d = ev.data;
            if (!d || typeof d !== "object") return;
            if (d.kind === "programme-presented" && d.frame === ${frame}) {
              clearTimeout(timeout);
              window.removeEventListener("message", onMsg);
              resolve();
            } else if (d.kind === "programme-error") {
              clearTimeout(timeout);
              window.removeEventListener("message", onMsg);
              reject(new Error(d.message || "programme-error"));
            }
          };
          window.addEventListener("message", onMsg);
          window.postMessage({
            kind: "programme-seek",
            generation: ${JSON.stringify(proj.generation)},
            frame: ${frame},
            sequence: ${frame + 100},
            internal: false,
          }, window.location.origin);
        });
        await done;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const canvas = document.getElementById("hypit-presentation");
        if (!canvas) throw new Error("Missing #hypit-presentation canvas");
        return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
      })()`);
      const pngBuf = Buffer.from(pngBase64, "base64");
      framesOut.set(frame, await decodePngToRgba(pngBuf, width, height));
    }
  } finally {
    await page.close();
  }
  return framesOut;
}

/** Capture Reference Oracle RGBA frames via forced FFmpeg Tier C decode + lossless PNG capture. */
async function captureOracleFrames({
  host,
  renderRuntime,
  chromiumPath,
  project,
  width,
  height,
  fps,
  sampleFrames,
}) {
  const compId = project.compositions[0].id;
  const maxFrame = Math.max(...sampleFrames);
  const allFrames = Array.from({ length: maxFrame + 1 }, (_, i) => i);
  const compiled = await prepareNleCompilation({
    host,
    document: "timeline.svml",
    snapshot: project,
    composition: compId,
    pictureOnly: true,
    pictureDemand: { frameRate: { numerator: fps, denominator: 1 }, frames: allFrames },
    measurePictures: renderRuntime.video.measurePictures?.bind(renderRuntime.video),
  });
  const program = compiled.compilePicture({
    frameRate: { numerator: fps, denominator: 1 },
    frames: allFrames,
    canvas: { width, height, background: "#000000" },
  });
  const { openStaged } = await import(pathToFileURL(join(repoRoot, "packages/render-local/dist/render.js")).href);
  const selection = [{ startFrame: 0, endFrameExclusive: maxFrame + 1 }];
  const files = await openStaged(program, selection, { chromePath: chromiumPath });
  const framesOut = new Map();
  try {
    const page = await ChromiumHtmlPage.open({
      executable: chromiumPath,
      url: files.url,
      width,
      height,
      selection,
    });
    try {
      // Force Tier C FFmpeg decode for Reference Oracle by disabling direct WebCodecs decoder inside page
      await page.measure(`(() => {
        if (window.__hypitFrameProgram && typeof window.__hypitFrameProgram.disableWebCodecsDecode === "function") {
          window.__hypitFrameProgram.disableWebCodecsDecode();
        }
        for (const el of document.querySelectorAll("[data-hypit-video-source]")) {
          el.removeAttribute("data-hypit-artifact-src");
          el.removeAttribute("src");
        }
        return true;
      })()`);
      for (const frame of sampleFrames) {
        const png = await page.capture(frame, false);
        framesOut.set(frame, await decodePngToRgba(png, width, height));
      }
    } finally {
      await page.close();
    }
  } finally {
    await files.close();
  }
  return framesOut;
}

const reportRows = [];
const failures = [];

try {
  console.log("[1/4] Synthesizing deterministic orthogonal parity media...");
  const encoders = await detectFfmpegEncoders();
  const colorBarsPath = join(mediaDir, "colorbars-corners.mp4");
  const rotated90Path = join(mediaDir, "rotated-90-corners.mp4");
  const sarAnamorphicPath = join(mediaDir, "sar-4x3-corners.mp4");
  const vp9AlphaPath = join(mediaDir, "vp9-alpha.webm");
  const overlayPngPath = join(mediaDir, "semi-alpha.png");
  const audioOnlyPath = join(mediaDir, "tone.wav");

  // Asymmetric 4-corner color markers on a 640x360 video + moving horizontal bar:
  //   Top-Left:     RED    (235, 30, 30)
  //   Top-Right:    GREEN  (30, 235, 30)
  //   Bottom-Left:  BLUE   (30, 30, 235)
  //   Bottom-Right: YELLOW (235, 235, 30)
  const cornerFilter = (w, h) => [
    `drawbox=x=0:y=0:w=${Math.round(w * 0.18)}:h=${Math.round(h * 0.22)}:color=0xeb1e1e:t=fill`,
    `drawbox=x=${w - Math.round(w * 0.18)}:y=0:w=${Math.round(w * 0.18)}:h=${Math.round(h * 0.22)}:color=0x1eeb1e:t=fill`,
    `drawbox=x=0:y=${h - Math.round(h * 0.22)}:w=${Math.round(w * 0.18)}:h=${Math.round(h * 0.22)}:color=0x1e1eeb:t=fill`,
    `drawbox=x=${w - Math.round(w * 0.18)}:y=${h - Math.round(h * 0.22)}:w=${Math.round(w * 0.18)}:h=${Math.round(h * 0.22)}:color=0xebeb1e:t=fill`,
  ].join(",");

  const synthJobs = [
    // 1. Standard BT.709 640x360 moving testsrc2 + asymmetric corners + stereo audio
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=3",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
      "-vf", cornerFilter(640, 360),
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30", "-crf", "16",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k",
      colorBarsPath,
    ]),
    // 2. 90-degree rotated MP4 (coded 360x640, real tkhd display_rotation=90 -> displayed 640x360)
    (async () => {
      const rawRot = join(mediaDir, "rotated-90-raw.mp4");
      await ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30:d=2",
        "-vf", cornerFilter(360, 640),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", "-g", "30", "-crf", "16",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        rawRot,
      ]);
      await ffmpeg([
        "-display_rotation", "90",
        "-i", rawRot,
        "-c", "copy",
        rotated90Path,
      ]);
    })(),
    // 3. Non-square SAR MP4 (coded 480x360 with SAR 4:3 -> displayed 640x360)
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=480x360:r=30:d=2",
      "-vf", `${cornerFilter(480, 360)},setsar=4/3`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0", "-g", "30", "-crf", "16",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      sarAnamorphicPath,
    ]),
    // 4. Semi-transparent PNG overlay
    ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x22cc88@0.5:s=200x120:d=1",
      "-frames:v", "1", "-pix_fmt", "rgba",
      overlayPngPath,
    ]),
    // 5. Audio-only WAV
    ffmpeg([
      "-f", "lavfi", "-i", "sine=frequency=523:sample_rate=48000:duration=2",
      "-c:a", "pcm_s16le",
      audioOnlyPath,
    ]),
  ];
  if (encoders.hasLibvpxVp9) {
    // 6. VP9 + Alpha WebM (centered opaque orange square on transparent background)
    synthJobs.push(ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x000000@0.0:s=320x180:r=30:d=2,format=rgba",
      "-f", "lavfi", "-i", "color=c=0xff6600@1.0:s=120x100:r=30:d=2,format=rgba",
      "-filter_complex", "[0:v][1:v]overlay=100:40:format=auto,format=yuva420p",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-deadline", "realtime", "-cpu-used", "8",
      vp9AlphaPath,
    ]));
  }
  await Promise.all(synthJobs);

  console.log("[2/4] Setting up project, custom u_time shader package, and synthetic 3D LUT...");
  const renderRuntime = openLocalRenderRuntime({
    segmentCacheRoot: join(cacheRoot, "render-segments"),
    remuxCacheRoot: join(cacheRoot, "render-remux"),
  });
  const app = openNodeHypitApplication({ dataRoot, cacheRoot, renderRuntime });
  const projRoot = join(workDir, "project");
  const reg = await app.createProject({ root: projRoot, name: "VerifyParityProject" });

  // Write synthetic 3D LUT inside project
  await mkdir(join(projRoot, "luts"), { recursive: true });
  await writeFile(join(projRoot, "luts/parity-warm.cube"), buildSyntheticCubeLut(17), "utf8");

  // Install custom package with:
  //  - `utime-wave`: GLSL shader depending ONLY on `u_time` (tests staticReuseFrames bug!)
  //  - `pure-canvas` & `sequential-canvas`
  const customPkgName = "hypit-parity-custom";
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
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "attr-toggle-badge" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-dashboard-card" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-sparse-noop-card" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-vector-badge" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
          { component: { package: ${JSON.stringify(customPkgName)}, symbol: "mg-canvas-field" }, role: "component", sourceTime: () => ({ kind: "timed" }) },
        ],
      },
    },
    {
      kind: "hypit.nle-operator-definition",
      value: {
        kind: "hypit.nle-operator-definition",
        package: ${JSON.stringify(customPkgName)},
        operators: [
          { operator: { package: ${JSON.stringify(customPkgName)}, symbol: "utime-wave" }, role: "effect", mediums: ["picture"] },
          { operator: { package: ${JSON.stringify(customPkgName)}, symbol: "temporal-echo" }, role: "effect", mediums: ["picture"] },
          { operator: { package: ${JSON.stringify(customPkgName)}, symbol: "canvas-tint-process" }, role: "effect", mediums: ["picture"] },
        ],
      },
    },
    {
      kind: "hypit.nle-render",
      value: {
        pictureProcesses: [
          {
            symbol: "utime-wave",
            render() {
              return {
                shader: {
                  passes: [{
                    id: "wave",
                    inputs: { u_signal: "signal" },
                    fragment: \`
                      uniform sampler2D u_signal;
                      void main() {
                        vec4 base = texture(u_signal, v_uv);
                        float pulse = 0.5 + 0.5 * sin(u_time * 3.14159265 + v_uv.x * 6.2831853);
                        float bar = step(abs(v_uv.x - fract(u_time * 0.45)), 0.08);
                        vec3 col = mix(vec3(0.15, 0.25 + 0.55 * pulse, 0.75), vec3(0.95, 0.85, 0.15), bar);
                        fragColor = vec4(mix(base.rgb, col, 0.85), 1.0);
                      }
                    \`,
                  }],
                  uniforms: {},
                },
              };
            },
          },
          {
            symbol: "temporal-echo",
            render() {
              return {
                temporal: { samples: 4, shutter: 1.5, anchor: "trailing", decay: 0.7, mode: "average" },
              };
            },
          },
          {
            symbol: "canvas-tint-process",
            render() {
              return {
                canvas: {
                  kind: "canvas",
                  temporal: { mode: "pure" },
                  setup: \`const ctx = canvas.getContext('2d');
                    return (time, _density, renderCtx) => {
                      const src = renderCtx?.input?.('signal') ?? context.input?.('signal');
                      ctx.clearRect(0, 0, canvas.width, canvas.height);
                      if (src) ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = 'rgba(20, 180, 220, 0.35)';
                      ctx.fillRect(0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = '#ffee33';
                      const s = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                      ctx.fillRect(Math.round(20 + s * 120), 20, 60, 40);
                    };\`,
                },
              };
            },
          },
        ],
        components: [
          {
            symbol: "pure-canvas",
            prepare() {
              return {
                region: { x: 0, y: 0, width: 240, height: 100 },
                visual: {
                  kind: "canvas",
                  temporal: { mode: "pure" },
                  setup: \`const ctx = canvas.getContext('2d');
                    return (time) => {
                      const s = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                      ctx.clearRect(0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = 'rgba(20, 60, 120, 0.85)';
                      ctx.fillRect(0, 0, canvas.width, canvas.height);
                      ctx.fillStyle = '#ffcc22';
                      ctx.fillRect(Math.round((s * 100) % (canvas.width - 36)), 18, 36, 64);
                    };\`,
                },
              };
            },
          },
          {
            symbol: "sequential-canvas",
            prepare() {
              return {
                region: { x: 0, y: 0, width: 200, height: 80 },
                visual: {
                  kind: "canvas",
                  temporal: { mode: "sequential", preroll: { ticks: "5", timeBase: { numerator: 1, denominator: 30 } } },
                  setup: \`const ctx = canvas.getContext('2d');
                    let step = 0;
                    return {
                      seek(t) { step = Math.round(Number(t.ticks) * t.timeBase.numerator / t.timeBase.denominator * 30); },
                      render() {
                        step += 1;
                        ctx.clearRect(0, 0, canvas.width, canvas.height);
                        ctx.fillStyle = 'rgba(160, 30, 80, 0.85)';
                        ctx.fillRect(0, 0, canvas.width, canvas.height);
                        ctx.fillStyle = '#ffffff';
                        ctx.fillRect((step * 6) % (canvas.width - 20), 16, 20, 48);
                      },
                    };\`,
                },
              };
            },
          },
          {
            symbol: "attr-toggle-badge",
            prepare() {
              return {
                region: { x: 0, y: 0, width: 240, height: 120 },
                visual: {
                  html: '<div class="dot"></div>',
                  css: ':scope { width:240px; height:120px; position:relative; } :scope .dot { position:absolute; inset:10px; border-radius:12px; background:#e63946; } :scope.phase-b .dot { background:#2a9d8f; } :scope[data-step="high"] .dot { border:8px solid #f4d35e; }',
                  setup: \`return (time) => {
                    const s = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                    if (s >= 0.4) {
                      root.className = 'phase-b';
                      root.dataset.step = 'high';
                    } else {
                      root.className = 'phase-a';
                      root.dataset.step = 'low';
                    }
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
                region: { x: 0, y: 0, width: 290, height: 150 },
                visual: {
                  html: '<div class="mg-card"><div class="mg-hdr"><span class="mg-tag">CH ' + (ch + 1) + '</span><span class="mg-val">0.00</span></div><div class="mg-track"><div class="mg-bar"></div></div><svg viewBox="0 0 260 64" width="260" height="64"><polyline class="mg-wave" fill="none" stroke="#38bdf8" stroke-width="3" points="0,32 260,32"/></svg></div>',
                  css: ':scope .mg-card{width:100%;height:100%;padding:10px;border-radius:10px;background:linear-gradient(135deg,#0f172a,#1e293b);border:2px solid #334155;color:#f8fafc;font-family:sans-serif;display:flex;flex-direction:column;gap:8px;box-sizing:border-box}:scope .mg-hdr{display:flex;justify-content:space-between;align-items:center;font-size:15px;font-weight:700}:scope .mg-tag{background:#0284c7;padding:2px 8px;border-radius:6px}:scope .mg-track{width:100%;height:10px;background:#334155;border-radius:5px;overflow:hidden}:scope .mg-bar{height:100%;background:linear-gradient(90deg,#38bdf8,#818cf8);border-radius:5px}',
                  data: { ch },
                  setup: \`const valEl = root.querySelector('.mg-val');
                    const barEl = root.querySelector('.mg-bar');
                    const waveEl = root.querySelector('.mg-wave');
                    return (time) => {
                      const t = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                      valEl.textContent = (t * 100 + data.ch * 17.5).toFixed(1);
                      barEl.style.width = ((Math.sin(t * 4 + data.ch) * 0.4 + 0.5) * 100).toFixed(1) + '%';
                      let pts = '';
                      for (let i = 0; i <= 13; i++) {
                        const px = i * 20;
                        const py = 32 + Math.sin(i * 0.6 + t * 6 + data.ch) * 22;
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
                region: { x: 0, y: 0, width: 320, height: 120 },
                visual: {
                  html: '<div class="sp-wrap"><div class="sp-pill">PHASE 0</div><div class="sp-title">STEP 1</div></div>',
                  css: ':scope .sp-wrap{width:100%;height:100%;padding:14px;border-radius:12px;background:#1e293b;border:3px solid #38bdf8;color:#f8fafc;font-family:sans-serif;display:flex;flex-direction:column;justify-content:center;gap:6px;box-sizing:border-box}:scope.p1 .sp-wrap{background:#14532d;border-color:#4ade80}:scope.p2 .sp-wrap{background:#7c2d12;border-color:#fb923c}:scope.p3 .sp-wrap{background:#3b0764;border-color:#c084fc}:scope .sp-pill{font-size:14px;font-weight:700}:scope .sp-title{font-size:24px;font-weight:800}',
                  setup: \`const pillEl = root.querySelector('.sp-pill');
                    const titleEl = root.querySelector('.sp-title');
                    return (time) => {
                      const s = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                      const phase = Math.min(3, Math.floor(s * 2 + 1e-6));
                      root.className = 'p' + phase;
                      pillEl.textContent = 'PHASE ' + phase;
                      titleEl.textContent = 'STEP ' + (phase + 1);
                    };\`,
                },
              };
            },
          },
          {
            symbol: "mg-vector-badge",
            prepare() {
              return {
                region: { x: 0, y: 0, width: 160, height: 60 },
                visual: {
                  html: '<div class="vb"><div class="vb-bars"><span></span><span></span></div><div class="vb-txt">3.5X</div><svg viewBox="0 0 40 40" width="34" height="34"><circle cx="20" cy="20" r="15" fill="none" stroke="#38bdf8" stroke-width="2"/><circle cx="20" cy="20" r="6" fill="#ffffff"/></svg></div>',
                  css: ':scope .vb{width:100%;height:100%;padding:8px 10px;border-radius:8px;background:#0f172a;border:2px solid #ffffff;color:#ffffff;font-family:sans-serif;display:flex;align-items:center;justify-content:space-between;box-sizing:border-box}:scope .vb-bars{display:flex;gap:3px;height:28px}:scope .vb-bars span{width:3px;height:100%;background:#ffffff;display:block}:scope .vb-txt{font-size:14px;font-weight:800}',
                },
              };
            },
          },
          {
            symbol: "mg-canvas-field",
            prepare() {
              return {
                region: { x: 0, y: 0, width: 640, height: 360 },
                visual: {
                  kind: "canvas",
                  temporal: { mode: "pure" },
                  setup: \`const ctx = canvas.getContext('2d');
                    return (time) => {
                      const t = Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
                      const w = canvas.width, h = canvas.height;
                      ctx.fillStyle = '#070b14';
                      ctx.fillRect(0, 0, w, h);
                      ctx.lineWidth = 3;
                      for (let b = 0; b < 3; b++) {
                        ctx.beginPath();
                        ctx.strokeStyle = ['#38bdf8', '#a78bfa', '#34d399'][b];
                        for (let i = 0; i <= 32; i++) {
                          const x = (i / 32) * w;
                          const y = h * (0.3 + b * 0.2) + Math.sin(i * 0.4 + t * 5 + b) * 32;
                          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
                        }
                        ctx.stroke();
                      }
                    };\`,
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

  await mkdir(join(projRoot, "node_modules", "@hypit"), { recursive: true });
  await symlink(join(repoRoot, "packages", "ranking-board"), join(projRoot, "node_modules", "@hypit", "ranking-board"), "dir");
  await writeFile(join(projRoot, "package.json"), JSON.stringify({
    name: "verify-parity-project",
    private: true,
    type: "module",
    dependencies: { [customPkgName]: "0.1.0", "@hypit/ranking-board": "0.1.0" },
  }, null, 2));

  const lease = await app.openProject({ id: reg.id });
  const host = lease.host;
  for (const pkg of ["@hypit/text-fine", "@hypit/picture-elements", "@hypit/color-fine", "@hypit/motion-fine", "@hypit/audio-fine"]) {
    await app.library.components.adoptToProject(pkg, host);
  }
  const chromiumPath = await resolveDefaultChromiumPath();
  const delivery = openNleDeliveryService({ host, executor: renderRuntime.video });
  const programme = new NleStudioProgramme(host, "timeline.svml", renderRuntime.video, undefined, undefined);
  const httpServer = await startProgrammeHttpServer(programme);

  try {
    const adopt = async (sourcePath, mediaType) => (await host.assets.adopt({ sourcePath, mediaType })).reference.path;
    const assets = {
      colorBars: await adopt(colorBarsPath, "video/mp4"),
      rotated90: await adopt(rotated90Path, "video/mp4"),
      sarAnamorphic: await adopt(sarAnamorphicPath, "video/mp4"),
      overlayPng: await adopt(overlayPngPath, "image/png"),
      audioOnly: await adopt(audioOnlyPath, "audio/wav"),
      vp9Alpha: encoders.hasLibvpxVp9 ? await adopt(vp9AlphaPath, "video/webm") : undefined,
    };

    const fullLayout = (w = 640, h = 360) => ({ x: 0, y: 0, width: w, height: h, fit: "contain" });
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

    const testCases = [
      {
        id: "01-color-bars-bt709",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15, 45],
        minPsnrExportOracle: 25.5,
        minPsnrPreviewOracle: 28.0,
        minPsnrBaseline: 45,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("c1", assets.colorBars, 0, 2)],
          },
          {
            id: "a1", kind: "audio", role: "audio", enabled: true,
            items: [{ id: "a1c", kind: "present", source: "media", asset: { path: assets.colorBars }, start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1), audio: {} }],
          },
        ],
        withAudio: true,
      },
      {
        id: "02-audio-only-black-bg",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15],
        minPsnrExportOracle: 44,
        minPsnrPreviewOracle: 50,
        minPsnrBaseline: 50,
        tracks: [
          {
            id: "a1", kind: "audio", role: "audio", enabled: true,
            items: [{
              id: "aud1", kind: "present", source: "media", asset: { path: assets.audioOnly },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              audio: {},
            }],
          },
          {
            id: "img1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("png1", assets.overlayPng, 0, 1, {
              layout: { x: 220, y: 120, width: 200, height: 120, fit: "contain" },
            })],
          },
        ],
        withAudio: true,
        customCheck: ({ exportFrames, previewFrames }) => {
          // Corner (10,10) must be pure black #000000 in both preview and export!
          const expBg = sampleRegionRgb(exportFrames.get(0), 640, 360, 10, 10, 40, 40);
          assert(expBg[0] <= 4 && expBg[1] <= 4 && expBg[2] <= 4, `Export bg expected #000000, got rgb(${expBg.join(",")})`);
          if (previewFrames) {
            const prevBg = sampleRegionRgb(previewFrames.get(0), 640, 360, 10, 10, 40, 40);
            assert(prevBg[0] <= 2 && prevBg[1] <= 2 && prevBg[2] <= 2, `Preview bg expected #000000, got rgb(${prevBg.join(",")})`);
          }
        },
      },
      {
        id: "03-rotated-90-sar",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15, 35],
        minPsnrExportOracle: 24.5,
        minPsnrPreviewOracle: 27.0,
        minPsnrBaseline: 43,
        tracks: [{
          id: "v1", kind: "picture", role: "picture", enabled: true,
          items: [
            mediaItem("rot90", assets.rotated90, 0, 1),
            mediaItem("sar43", assets.sarAnamorphic, 1, 1),
          ],
        }],
        customCheck: ({ exportFrames, previewFrames, oracleFrames }) => {
          // Verify all 4 asymmetric corners of rotated90 (f0) and sar43 (f35) match Oracle within 10/255!
          if (!oracleFrames) return;
          const corners = [
            [20, 20, 40, 40],
            [580, 20, 40, 40],
            [20, 300, 40, 40],
            [580, 300, 40, 40],
          ];
          for (const f of [0, 35]) {
            const orc = oracleFrames.get(f);
            const exp = exportFrames.get(f);
            const prev = previewFrames?.get(f);
            for (const [x, y, w, h] of corners) {
              const oc = sampleRegionRgb(orc, 640, 360, x, y, w, h);
              const ec = sampleRegionRgb(exp, 640, 360, x, y, w, h);
              const diffE = Math.max(Math.abs(oc[0] - ec[0]), Math.abs(oc[1] - ec[1]), Math.abs(oc[2] - ec[2]));
              assert(diffE <= 12, `03-rotated-90-sar f${f} corner (${x},${y}) export rgb(${ec}) != oracle rgb(${oc})`);
              if (prev) {
                const pc = sampleRegionRgb(prev, 640, 360, x, y, w, h);
                const diffP = Math.max(Math.abs(oc[0] - pc[0]), Math.abs(oc[1] - pc[1]), Math.abs(oc[2] - pc[2]));
                assert(diffP <= 12, `03-rotated-90-sar f${f} corner (${x},${y}) preview rgb(${pc}) != oracle rgb(${oc})`);
              }
            }
          }
        },
      },
      ...(assets.vp9Alpha ? [{
        id: "04-vp9-alpha",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15],
        minPsnrExportOracle: 25.5,
        minPsnrPreviewOracle: 28.0,
        minPsnrBaseline: 48,
        tracks: [
          {
            id: "bg", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("bg-bars", assets.colorBars, 0, 1)],
          },
          {
            id: "fg", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("alpha-vp9", assets.vp9Alpha, 0, 1, {
              layout: { x: 160, y: 90, width: 320, height: 180, fit: "contain" },
            })],
          },
        ],
        customCheck: ({ exportFrames }) => {
          const center = sampleRegionRgb(exportFrames.get(0), 640, 360, 300, 160, 40, 40);
          assert(center[0] > 180 && center[1] > 60 && center[2] < 60, `VP9 alpha center expected orange, got rgb(${center.join(",")})`);
        },
      }] : []),
      {
        id: "05-grade-lut-detail",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 20],
        minPsnrExportOracle: 26.5,
        minPsnrPreviewOracle: 29.5,
        minPsnrBaseline: 43,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("c5", assets.colorBars, 0, 1)],
          },
          {
            id: "adj1", kind: "picture", role: "filter", enabled: true,
            items: [{
              id: "g1", kind: "adjust", start: sec(0), duration: sec(1), enabled: true,
              operator: { package: "@hypit/color-fine", symbol: "grade" },
              parameters: {
                lut: { path: "luts/parity-warm.cube", amount: 0.85 },
                exposure: 0.25,
                contrast: 0.18,
                saturation: 0.2,
                sharpen: 0.35,
                clarity: 0.45,
                vignette: 0.35,
                grain: 0.12,
              },
            }],
          },
        ],
      },
      {
        id: "06-blur-and-fx",
        width: 640, height: 360, fps: 30,
        sampleFrames: [5, 22, 45],
        minPsnrExportOracle: 34,
        minPsnrPreviewOracle: 36,
        minPsnrBaseline: 36,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [
              mediaItem("b1", assets.colorBars, 0, 1),
              mediaItem("b2", assets.colorBars, 1, 1, { sourceStart: 1 }),
            ],
          },
          {
            id: "fx1", kind: "picture", role: "effect", enabled: true,
            items: [
              {
                id: "blur-small", kind: "adjust", start: sec(0), duration: sec(1), enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "blur" },
                parameters: { radius: 12 },
              },
              {
                id: "blur-large", kind: "adjust", start: sec(1), duration: sec(1), enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "blur" },
                parameters: { radius: 48 },
              },
            ],
          },
        ],
        transitions: [{
          id: "tr-blur", outgoing: "b1", incoming: "b2",
          duration: sec(1, 2),
          operator: { package: "@hypit/motion-fine", symbol: "dissolve" },
          parameters: {},
        }],
      },
      {
        id: "07-utime-shader",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15, 30],
        minPsnrExportOracle: 31.5,
        minPsnrPreviewOracle: 45,
        minPsnrBaseline: 48,
        tracks: [
          {
            id: "shp1", kind: "picture", role: "shape", enabled: true,
            items: [{
              id: "bg-shape", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: { kind: "rectangle", fill: "#203050", stroke: "#ffffff", strokeWidth: 2 },
              picture: { layout: fullLayout(640, 360) },
            }],
          },
          {
            id: "fx-utime", kind: "picture", role: "effect", enabled: true,
            items: [{
              id: "wave1", kind: "adjust", start: sec(0), duration: sec(2), enabled: true,
              operator: { package: customPkgName, symbol: "utime-wave" },
              parameters: {},
            }],
          },
        ],
        customCheck: ({ exportFrames }) => {
          const diff = compareRgba(exportFrames.get(0), exportFrames.get(15));
          assert(diff.mae > 3.0, `u_time shader export froze on frame 0! (f0 vs f15 MAE=${diff.mae})`);
        },
      },
      {
        id: "08-dynamic-text-canvas",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 4, 15],
        minPsnrExportOracle: 24.5,
        minPsnrPreviewOracle: 28.0,
        minPsnrBaseline: 46,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("c8v", assets.colorBars, 0, 1)],
          },
          {
            id: "txt1", kind: "picture", role: "text", enabled: true,
            items: [{
              id: "t1", kind: "present", source: "component",
              component: { package: "@hypit/text-fine", symbol: "fine" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {
                typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 36, fontWeight: 700, lineHeight: 1.15, letterSpacingPx: 0, wordSpacingPx: 0 },
                paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
                children: [{ kind: "text", id: "line1", text: "HYPIT PARITY TEXT" }],
                placement: { kind: "paragraph", align: "center" },
              },
              picture: { layout: { x: 80, y: 20, width: 480, height: 64, fit: "contain" } },
            }],
          },
          {
            id: "c1", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "cp1", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "pure-canvas" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {},
              picture: { layout: { x: 20, y: 240, width: 240, height: 100, fit: "contain" } },
            }],
          },
          {
            id: "c2", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "cs1", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "sequential-canvas" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {},
              picture: { layout: { x: 400, y: 250, width: 200, height: 80, fit: "contain" } },
            }],
          },
        ],
      },
      {
        id: "09-multitrack-av-concat",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 35, 85],
        minPsnrExportOracle: 25.5,
        minPsnrPreviewOracle: 28.0,
        minPsnrBaseline: 45,
        withAudio: true,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [
              mediaItem("seg1", assets.colorBars, 0, 2),
              mediaItem("seg2", assets.colorBars, 2, 1, { sourceStart: 1 }),
            ],
          },
          {
            id: "a9", kind: "audio", role: "audio", enabled: true,
            items: [
              { id: "aseg1", kind: "present", source: "media", asset: { path: assets.colorBars }, start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1), audio: {} },
              { id: "aseg2", kind: "present", source: "media", asset: { path: assets.colorBars }, start: sec(2), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1, 1), audio: {} },
            ],
          },
          {
            id: "adj2", kind: "picture", role: "filter", enabled: true,
            items: [{
              id: "g2", kind: "adjust", start: sec(2), duration: sec(1), enabled: true,
              operator: { package: "@hypit/color-fine", symbol: "grade" },
              parameters: { exposure: 0.2, contrast: 0.15, vignette: 0.25 },
            }],
          },
        ],
      },
      {
        id: "10-color-fine-correction",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15],
        minPsnrExportOracle: 26.0,
        minPsnrPreviewOracle: 28.5,
        minPsnrBaseline: 43,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("c10", assets.colorBars, 0, 1)],
          },
          {
            id: "adj10", kind: "picture", role: "filter", enabled: true,
            items: [{
              id: "g10", kind: "adjust", start: sec(0), duration: sec(1), enabled: true,
              operator: { package: "@hypit/color-fine", symbol: "grade" },
              parameters: {
                vibrance: 0.45,
                highlights: -0.25,
                shadows: 0.3,
                wheels: {
                  amount: 0.8,
                  shadows: { a: -0.04, b: -0.05, lightness: -0.04 },
                  highlights: { a: 0.04, b: 0.05, lightness: 0.05 },
                },
                hsl: [
                  { id: "r1", color: "#F04343", range: "hue", radius: 45, hue: 35, saturation: 0.4, lightness: 0.08 },
                  { id: "r2", color: "#428CF1", range: "hue", radius: 45, hue: -25, saturation: -0.3, lightness: -0.05 },
                ],
                curves: {
                  luma: [
                    { id: "p0", x: 0, y: 0.04 },
                    { id: "p1", x: 0.5, y: 0.58 },
                    { id: "p2", x: 1, y: 0.96 },
                  ],
                },
              },
            }],
          },
        ],
      },
      {
        id: "11-picture-elements",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15],
        minPsnrExportOracle: 25.0,
        minPsnrPreviewOracle: 28.0,
        minPsnrBaseline: 43,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("c11", assets.colorBars, 0, 1)],
          },
          {
            id: "el1", kind: "picture", role: "sticker", enabled: true,
            items: [{
              id: "logo1", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "hypit-logo" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
              picture: { layout: { x: 20, y: 20, width: 260, height: 90, fit: "contain" } },
            }],
          },
          {
            id: "el2", kind: "picture", role: "shape", enabled: true,
            items: [{
              id: "star1", kind: "present", source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {
                kind: "star",
                fill: { color: "#ffdd33", opacity: 0.9 },
                stroke: { color: "#e4434d", width: 6 },
              },
              picture: { layout: { x: 400, y: 120, width: 180, height: 180, fit: "contain" }, blendMode: "screen" },
            }],
          },
        ],
      },
      {
        id: "12-ranking-board",
        width: 640, height: 360, fps: 30,
        sampleFrames: [5, 25, 50],
        minPsnrExportOracle: 28.0,
        minPsnrPreviewOracle: 36.0,
        minPsnrBaseline: 43,
        tracks: [
          {
            id: "rb1", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "board1", kind: "present", source: "component",
              component: { package: "@hypit/ranking-board", symbol: "tier-board" },
              start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
              parameters: {
                board: { heightRatio: 55, cornerRadius: 12 },
                stage: { position: [25, 30], size: 96, arcHeight: 24, holdRatio: 35 },
                entries: [
                  { media: { path: assets.overlayPng }, tier: "s", entrance: { kind: "stage", at: sec(0), duration: sec(1) }, exit: { kind: "none" } },
                  { media: { path: assets.overlayPng }, tier: "a", entrance: { kind: "pop", at: sec(1, 2), duration: sec(1, 3) }, exit: { kind: "none" } },
                ],
              },
              picture: { layout: fullLayout(640, 360) },
            }],
          },
        ],
      },
      {
        id: "13-motion-styles-temporal",
        width: 640, height: 360, fps: 30,
        sampleFrames: [6, 22, 42],
        minPsnrExportOracle: 25.0,
        minPsnrPreviewOracle: 28.0,
        minPsnrBaseline: 40,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [
              mediaItem("m1", assets.colorBars, 0, 1, {
                layout: { x: 40, y: 30, width: 560, height: 300, fit: "contain" },
                processes: [
                  { id: "p-round", operator: { package: "@hypit/motion-fine", symbol: "rounding" }, enabled: true, parameters: { radius: 28 } },
                  { id: "p-border", operator: { package: "@hypit/motion-fine", symbol: "border" }, enabled: true, parameters: { color: "#00e5ff", width: 6 } },
                  { id: "p-shadow", operator: { package: "@hypit/motion-fine", symbol: "shadow" }, enabled: true, parameters: { color: "#000000", opacity: 80, offset: [8, 12], blur: 20 } },
                ],
              }),
              mediaItem("m2", assets.colorBars, 1, 1, {
                sourceStart: 1,
                processes: [
                  { id: "p-flight", operator: { package: "@hypit/motion-fine", symbol: "perspective-flight" }, enabled: true, parameters: { easing: "linear" } },
                  { id: "p-echo", operator: { package: customPkgName, symbol: "temporal-echo" }, enabled: true, parameters: {} },
                ],
              }),
            ],
          },
          {
            id: "fx13", kind: "picture", role: "effect", enabled: true,
            items: [
              {
                id: "chr13", kind: "adjust", start: sec(0), duration: sec(1), enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "chromatic" },
                parameters: { amount: 6 },
              },
              {
                id: "pix13", kind: "adjust", start: sec(1), duration: sec(1), enabled: true,
                operator: { package: "@hypit/motion-fine", symbol: "pixelate" },
                parameters: { size: 12 },
              },
            ],
          },
        ],
        transitions: [{
          id: "tr-wipe", outgoing: "m1", incoming: "m2",
          duration: sec(1, 2),
          operator: { package: "@hypit/motion-fine", symbol: "wipe" },
          parameters: { direction: "right", softness: 12, easing: "ease-in-out" },
        }],
      },
      {
        id: "14-canvas-leaf-with-inputs",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15],
        minPsnrExportOracle: 26.0,
        minPsnrPreviewOracle: 28.5,
        minPsnrBaseline: 43,
        tracks: [
          {
            id: "v1", kind: "picture", role: "picture", enabled: true,
            items: [mediaItem("c14", assets.colorBars, 0, 1)],
          },
          {
            id: "fx14", kind: "picture", role: "effect", enabled: true,
            items: [{
              id: "ct14", kind: "adjust", start: sec(0), duration: sec(1), enabled: true,
              operator: { package: customPkgName, symbol: "canvas-tint-process" },
              parameters: {},
            }],
          },
        ],
        customCheck: ({ exportFrames }) => {
          const diff = compareRgba(exportFrames.get(0), exportFrames.get(15));
          assert(diff.mae > 1.5, `canvas-leaf with inputs did not animate across frames (MAE=${diff.mae})`);
        },
      },
      {
        id: "15-html-root-attr-mutation",
        width: 640, height: 360, fps: 30,
        sampleFrames: [2, 20],
        minPsnrExportOracle: 34.0,
        minPsnrPreviewOracle: 45.0,
        minPsnrBaseline: 45,
        tracks: [
          {
            id: "h15", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "badge15", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "attr-toggle-badge" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {},
              picture: { layout: { x: 200, y: 120, width: 240, height: 120, fit: "contain" } },
            }],
          },
        ],
        customCheck: ({ exportFrames, previewFrames }) => {
          const checkPair = (label, frames) => {
            const early = sampleRegionRgb(frames.get(2), 640, 360, 280, 160, 80, 40);
            const late = sampleRegionRgb(frames.get(20), 640, 360, 280, 160, 80, 40);
            // Frame 2 is phase-a (red #e63946); Frame 20 is phase-b (teal #2a9d8f).
            assert(early[0] > 180 && early[1] < 100, `${label} f2 expected red phase-a, got rgb(${early.join(",")})`);
            assert(late[1] > 120 && late[0] < 90, `${label} f20 expected teal phase-b, got rgb(${late.join(",")})`);
          };
          checkPair("Export", exportFrames);
          if (previewFrames) checkPair("Preview", previewFrames);
        },
      },
      {
        id: "16-mg-multi-leaf-dashboard",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 14, 28],
        minPsnrExportOracle: 28.0,
        minPsnrPreviewOracle: 45.0,
        minPsnrBaseline: 43,
        tracks: [
          { x: 20, y: 20 },
          { x: 330, y: 20 },
          { x: 20, y: 190 },
          { x: 330, y: 190 },
        ].map((pos, idx) => ({
          id: `mg16-${idx}`, kind: "picture", role: "component", enabled: true,
          items: [{
            id: `mg16-card-${idx}`, kind: "present", source: "component",
            component: { package: customPkgName, symbol: "mg-dashboard-card" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: { channelIndex: idx },
            picture: { layout: { x: pos.x, y: pos.y, width: 290, height: 150, fit: "contain" } },
          }],
        })),
        customCheck: ({ exportFrames }) => {
          const diff = compareRgba(exportFrames.get(0), exportFrames.get(28));
          assert(diff.mae > 0.4, `16-mg-multi-leaf-dashboard did not animate across frames (MAE=${diff.mae})`);
        },
      },
      {
        id: "17-mg-sparse-noop-mutations",
        width: 640, height: 360, fps: 30,
        sampleFrames: [5, 22, 50],
        minPsnrExportOracle: 30.0,
        minPsnrPreviewOracle: 45.0,
        minPsnrBaseline: 43,
        tracks: [{
          id: "mg17", kind: "picture", role: "component", enabled: true,
          items: [{
            id: "mg17-card", kind: "present", source: "component",
            component: { package: customPkgName, symbol: "mg-sparse-noop-card" },
            start: sec(0), duration: sec(2), enabled: true, sourceTime: linearMap(2, 1),
            parameters: {},
            picture: { layout: { x: 160, y: 120, width: 320, height: 120, fit: "contain" } },
          }],
        }],
        customCheck: ({ exportFrames }) => {
          assert(compareRgba(exportFrames.get(5), exportFrames.get(22)).mae > 2.0, "17-mg-sparse-noop-mutations phase 0->1 did not change");
          assert(compareRgba(exportFrames.get(22), exportFrames.get(50)).mae > 2.0, "17-mg-sparse-noop-mutations phase 1->3 did not change");
        },
      },
      {
        id: "18-mg-zoom-supersample",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15, 29],
        minPsnrExportOracle: 28.0,
        minPsnrPreviewOracle: 45.0,
        minPsnrBaseline: 43,
        tracks: [{
          id: "mg18", kind: "picture", role: "component", enabled: true,
          items: [{
            id: "mg18-badge", kind: "present", source: "component",
            component: { package: customPkgName, symbol: "mg-vector-badge" },
            start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
            parameters: {},
            picture: {
              layout: { x: 40, y: 75, width: 560, height: 210, fit: "contain" },
            },
          }],
        }],
      },
      {
        id: "19-mg-canvas-plus-hud",
        width: 640, height: 360, fps: 30,
        sampleFrames: [0, 15, 28],
        minPsnrExportOracle: 28.0,
        minPsnrPreviewOracle: 45.0,
        minPsnrBaseline: 43,
        tracks: [
          {
            id: "mg19-bg", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "mg19-field", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "mg-canvas-field" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: {},
              picture: { layout: { x: 0, y: 0, width: 640, height: 360, fit: "fill" } },
            }],
          },
          {
            id: "mg19-hud", kind: "picture", role: "component", enabled: true,
            items: [{
              id: "mg19-card", kind: "present", source: "component",
              component: { package: customPkgName, symbol: "mg-dashboard-card" },
              start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
              parameters: { channelIndex: 2 },
              picture: { layout: { x: 330, y: 190, width: 290, height: 150, fit: "contain" }, opacity: 0.92 },
            }],
          },
        ],
        customCheck: ({ exportFrames }) => {
          const diff = compareRgba(exportFrames.get(0), exportFrames.get(28));
          assert(diff.mae > 0.5, `19-mg-canvas-plus-hud did not animate across frames (MAE=${diff.mae})`);
        },
      },
    ];

    const selectedCases = casesFilter
      ? testCases.filter(c => casesFilter.some(f => c.id.startsWith(f)))
      : testCases;

    if (recordBaselineDir) {
      await mkdir(recordBaselineDir, { recursive: true });
    }

    console.log(`[3/4] Running ${selectedCases.length} parity cases...`);
    for (const tc of selectedCases) {
      const baseProject = createNleProject({
        id: `parity-${tc.id}`,
        name: tc.id,
        canvas: { width: tc.width, height: tc.height },
      });
      const project = {
        ...baseProject,
        compositions: [{
          ...baseProject.compositions[0],
          canvas: { width: tc.width, height: tc.height },
          tracks: tc.tracks,
          transitions: tc.transitions ?? [],
        }],
      };
      await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(project), "utf8");

      // 1. Export path
      const handle = await delivery.start({
        document: "timeline.svml",
        destination: `exports/${tc.id}.mp4`,
        profile: {
          picture: {
            width: tc.width,
            height: tc.height,
            frameRate: { numerator: tc.fps, denominator: 1 },
            background: "#000000",
            quality: "high",
          },
          ...(tc.withAudio ? { audio: { sampleRate: 48000, channels: 2 } } : {}),
        },
      });
      let obs;
      while (true) {
        obs = delivery.observe(handle);
        if (obs.state !== "queued" && obs.state !== "running") break;
        await new Promise(r => setTimeout(r, 60));
      }
      if (obs.state !== "complete") {
        throw new Error(`Export failed for ${tc.id}: ${obs.diagnostic ?? obs.state}`);
      }
      const exportFrames = await decodeVideoFramesToRgba(obs.result.resource.address, tc.sampleFrames, tc.width, tc.height);

      // 2. Preview path
      const previewFrames = skipPreview ? null : await capturePreviewFrames({
        programme,
        httpOrigin: httpServer.origin,
        chromiumPath,
        project,
        width: tc.width,
        height: tc.height,
        fps: tc.fps,
        sampleFrames: tc.sampleFrames,
      });

      // 3. Oracle path
      const oracleFrames = skipOracle ? null : await captureOracleFrames({
        host,
        renderRuntime,
        chromiumPath,
        project,
        width: tc.width,
        height: tc.height,
        fps: tc.fps,
        sampleFrames: tc.sampleFrames,
      });

      // Record baseline if requested
      if (recordBaselineDir) {
        const caseDir = join(recordBaselineDir, tc.id);
        await mkdir(caseDir, { recursive: true });
        for (const f of tc.sampleFrames) {
          await writeFile(join(caseDir, `export-f${f}.rgba`), exportFrames.get(f));
          if (previewFrames) await writeFile(join(caseDir, `preview-f${f}.rgba`), previewFrames.get(f));
          if (oracleFrames) await writeFile(join(caseDir, `oracle-f${f}.rgba`), oracleFrames.get(f));
        }
        await writeFile(join(caseDir, "meta.json"), JSON.stringify({
          id: tc.id, width: tc.width, height: tc.height, fps: tc.fps, sampleFrames: tc.sampleFrames,
        }, null, 2));
      }

      // Compute worst-case metrics across sampled frames
      let minExpOrcPsnr = Infinity;
      let maxExpOrcMae = 0;
      let minPrevOrcPsnr = Infinity;
      let maxPrevOrcMae = 0;
      let minPrevExpPsnr = Infinity;
      let minBasePsnr = Infinity;
      let maxBaseMae = 0;

      for (const f of tc.sampleFrames) {
        const ef = exportFrames.get(f);
        if (oracleFrames) {
          const of = oracleFrames.get(f);
          const eo = compareRgba(ef, of);
          if (eo.psnr < minExpOrcPsnr) minExpOrcPsnr = eo.psnr;
          if (eo.mae > maxExpOrcMae) maxExpOrcMae = eo.mae;
          if (previewFrames) {
            const pf = previewFrames.get(f);
            const po = compareRgba(pf, of);
            if (po.psnr < minPrevOrcPsnr) minPrevOrcPsnr = po.psnr;
            if (po.mae > maxPrevOrcMae) maxPrevOrcMae = po.mae;
          }
        }
        if (previewFrames) {
          const pe = compareRgba(previewFrames.get(f), ef);
          if (pe.psnr < minPrevExpPsnr) minPrevExpPsnr = pe.psnr;
        }
        if (compareBaselineDir) {
          const basePath = join(compareBaselineDir, tc.id, `export-f${f}.rgba`);
          const baseBuf = await readFile(basePath).catch(() => null);
          if (baseBuf) {
            const b = compareRgba(ef, new Uint8Array(baseBuf.buffer, baseBuf.byteOffset, baseBuf.byteLength));
            if (b.psnr < minBasePsnr) minBasePsnr = b.psnr;
            if (b.mae > maxBaseMae) maxBaseMae = b.mae;
          }
        }
      }

      const caseErrs = [];
      if (tc.customCheck) {
        try {
          tc.customCheck({ exportFrames, previewFrames, oracleFrames });
        } catch (err) {
          caseErrs.push(err.message);
        }
      }
      if (oracleFrames && minExpOrcPsnr < tc.minPsnrExportOracle) {
        caseErrs.push(`Export vs Oracle PSNR ${minExpOrcPsnr} dB < ${tc.minPsnrExportOracle} dB (MAE=${maxExpOrcMae})`);
      }
      if (oracleFrames && previewFrames && minPrevOrcPsnr < tc.minPsnrPreviewOracle) {
        caseErrs.push(`Preview vs Oracle PSNR ${minPrevOrcPsnr} dB < ${tc.minPsnrPreviewOracle} dB (MAE=${maxPrevOrcMae})`);
      }
      if (compareBaselineDir && Number.isFinite(minBasePsnr) && minBasePsnr < tc.minPsnrBaseline) {
        caseErrs.push(`Export vs Baseline PSNR ${minBasePsnr} dB < ${tc.minPsnrBaseline} dB (MAE=${maxBaseMae})`);
      }

      const status = caseErrs.length === 0 ? "PASS" : "FAIL";
      if (caseErrs.length > 0) failures.push({ id: tc.id, errors: caseErrs });
      reportRows.push({
        id: tc.id,
        status,
        expOrcPsnr: oracleFrames ? `${minExpOrcPsnr.toFixed(2)} dB` : "-",
        prevOrcPsnr: oracleFrames && previewFrames ? `${minPrevOrcPsnr.toFixed(2)} dB` : "-",
        prevExpPsnr: previewFrames ? `${minPrevExpPsnr.toFixed(2)} dB` : "-",
        basePsnr: compareBaselineDir && Number.isFinite(minBasePsnr) ? `${minBasePsnr.toFixed(2)} dB` : "-",
        note: caseErrs.join("; "),
      });
      console.log(`  [${status}] ${tc.id}  exp/orc=${reportRows.at(-1).expOrcPsnr}  prev/orc=${reportRows.at(-1).prevOrcPsnr}  prev/exp=${reportRows.at(-1).prevExpPsnr}  base=${reportRows.at(-1).basePsnr}${caseErrs.length ? `  -> ${caseErrs.join("; ")}` : ""}`);
    }

    console.log("\n[4/4] Parity Summary Table:");
    console.log("| Case | Status | Export vs Oracle | Preview vs Oracle | Preview vs Export | vs Baseline |");
    console.log("| --- | :---: | ---: | ---: | ---: | ---: |");
    for (const r of reportRows) {
      console.log(`| ${r.id} | ${r.status} | ${r.expOrcPsnr} | ${r.prevOrcPsnr} | ${r.prevExpPsnr} | ${r.basePsnr} |`);
    }

    if (failures.length > 0 && !allowKnownBaselineFailures) {
      console.error(`\n${failures.length} PARITY CASE(S) FAILED:`);
      for (const f of failures) {
        console.error(`  - ${f.id}: ${f.errors.join("; ")}`);
      }
      process.exitCode = 1;
    } else if (failures.length > 0) {
      console.log(`\nRecorded baseline with ${failures.length} expected pre-fix parity divergence(s).`);
    } else {
      console.log(`\nALL ${reportRows.length} PARITY CASES PASSED!`);
    }
  } finally {
    await httpServer.close();
    await programme.close();
    delivery.close();
    await lease.close();
    await app.close();
    await renderRuntime.close();
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}
