/**
 * Dimension 7 — `delivery`:
 * Smart Render (`-c:v copy` rough-cut, NTSC cadence gate, `asset.reinterpret` rejection),
 * partial segment cache splice & closed-GOP continuity, linear-srgb segment cache hit,
 * straight-alpha delivery (ProRes 4444 MOV + WebM VP9 Alpha + PNG oracle parity),
 * true 10/12-bit readback & masters (ProRes 422 HQ, ProRes 4444, HEVC Main10),
 * upload-only RenderStage 404 guard, Remote/Loopback Studio Worker OPFS bridge,
 * and R4.7 live physical GPU hibernation lease arbitration (loopback Studio + W6 remote isolation).
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  analyze10BitRamp,
  assert,
  assertWarmWorkerReused,
  audioMediaItem,
  decodeFrameRgb24,
  decodeFrameRgba,
  decodeFrameRgba16,
  ffmpeg,
  fullFrame,
  isValidBt709ColorRange,
  linearMap,
  meanAbsRgbDiff,
  mediaItem,
  pixelAt,
  probeAlphaStats,
  probeMedia,
  probeSignalStats,
  sec,
} from "./harness.mjs";

export const DIMENSION = {
  id: "delivery",
  title: "Smart Render, Segment Splice, 10-Bit/Alpha Masters, Studio Workers & GPU Lease",
  checks: [
    "smart-render-and-segment-splice",
    "alpha-and-10bit-masters",
    "upload-stage-and-remote-studio-worker",
    "gpu-hibernation-lease-arbitration",
  ],
};

function spawnHeadlessStudio(chromeExe, profileDir, url, gpuArgs) {
  return spawn(chromeExe, [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-extensions",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    ...gpuArgs,
    url,
  ], { stdio: "ignore", windowsHide: true });
}

function waitForBridgeConnected(bridge, expected, timeoutMs = 45_000, label = "delivery") {
  return new Promise((resolveWait, rejectWait) => {
    if (bridge.hasConnectedClient() === expected) {
      resolveWait();
      return;
    }
    const timer = setTimeout(() => {
      unsub();
      rejectWait(new Error(`${label}: timed out waiting for hasConnectedClient() === ${expected}`));
    }, timeoutMs);
    const unsub = bridge.onTopologyChanged(() => {
      if (bridge.hasConnectedClient() === expected) {
        clearTimeout(timer);
        unsub();
        resolveWait();
      }
    });
  });
}

async function openCdpPageEvaluator(profileDir, timeoutMs = 20_000) {
  const portFile = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  let port;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(portFile, "utf8");
      const firstLine = text.split(/\r?\n/u)[0]?.trim();
      if (firstLine && /^\d+$/u.test(firstLine)) {
        port = Number(firstLine);
        break;
      }
    } catch {
      // DevToolsActivePort not written yet
    }
    await new Promise(r => setTimeout(r, 100));
  }
  assert(port !== undefined, `delivery.cdp: timed out waiting for DevToolsActivePort in ${profileDir}`);

  let targetWsUrl;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find(t => t.type === "page" && typeof t.webSocketDebuggerUrl === "string");
        if (page) {
          targetWsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // retry until DevTools HTTP endpoint listens
    }
    await new Promise(r => setTimeout(r, 100));
  }
  assert(targetWsUrl !== undefined, `delivery.cdp: no inspectable page target found on port ${port}`);

  const ws = new WebSocket(targetWsUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener("open", () => resolveOpen(), { once: true });
    ws.addEventListener("error", (e) => rejectOpen(new Error(`CDP WS error: ${String(e)}`)), { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    }
  });

  const evaluate = async (expression) => {
    const id = nextId++;
    const result = await new Promise((resolveEval, rejectEval) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectEval(new Error(`CDP Runtime.evaluate timed out`));
      }, 10_000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolveEval(v); },
        reject: (e) => { clearTimeout(timer); rejectEval(e); },
      });
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    });
    return result?.result?.value;
  };

  return {
    evaluate,
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

export async function runDeliveryDimension(ctx) {
  const { pkgs, host, delivery, renderRuntime, encoders, mediaDir, workDir, cacheRoot, assets } = ctx;
  const {
    chromiumGpuLaunchArgs,
    probeHostGpuDriverInfo,
    computeContactSheetGeometry,
    createRenderStageRegistry,
    DEFAULT_PICTURE_OUTPUT_BACKGROUND,
    NO_RENDER_CLIENT_CONNECTED_CODE,
    openLocalRenderRuntime,
    openNleDeliveryService,
    openNodeHypitApplication,
    openNodeHypitApplicationServer,
    prepareNleCompilation,
    projectRenderCacheScope,
    REMOTE_RAW_RGBA_DISALLOWED_CODE,
    RemoteBrowserBridge,
    RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
    resolveDefaultChromiumPath,
  } = pkgs;

  // ---------------------------------------------------------------------------
  // 1. smart-render-and-segment-splice: IDR-aligned rough-cut -c:v copy, NTSC cadence gate,
  //    asset.reinterpret Smart Render rejection, partial segment cache splice, closed-GOP 24fps
  //    continuity, and linear-srgb single workingSpace cached segment hit
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("delivery", "smart-render-and-segment-splice")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv");

    // 1a. Reordered 2-clip IDR-aligned H.264 rough-cut ([2s..3s) then [0s..2s)) + NTSC cadence rejection
    await ctx.writeTimeline("timeline-del-smart.svml", {
      id: "del-smart", name: "del-smart", width: 1280, height: 720,
      pictureTracks: [{
        id: "v1", kind: "picture", enabled: true,
        items: [
          mediaItem("sr-1", assets.classicAv, 0, 1, { sourceStart: 2 }),
          mediaItem("sr-2", assets.classicAv, 1, 2, { sourceStart: 0 }),
        ],
      }],
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        items: [
          audioMediaItem("sr-a1", assets.classicAv, 0, 1, { sourceStart: 2 }),
          audioMediaItem("sr-a2", assets.classicAv, 1, 2, { sourceStart: 0 }),
        ],
      }],
    });
    const smartRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-del-smart.svml", destination: "exports/del-smart-copy.mp4",
      profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard" }, audio: { sampleRate: 48000, channels: 2 } },
    }), "delivery.smart-copy");
    const smartProbe = await probeMedia(smartRes.resource.address);
    assert(
      smartRes.execution.capture === "stream-copy" && smartRes.execution.encoder === "stream-copy"
      && smartRes.execution.timings?.passthroughFrames === 90
      && Number(smartProbe.video?.nb_read_frames) === 90 && smartProbe.audio !== undefined,
      `delivery.smart-copy: expected 90f stream-copy, got ${JSON.stringify(smartRes.execution)}`,
    );

    const refRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-del-smart.svml", destination: "exports/del-smart-ref.mp4",
      profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "high", smartRender: false }, audio: { sampleRate: 48000, channels: 2 } },
    }), "delivery.smart-ref");
    assert(refRes.execution.capture === "webcodecs", `delivery.smart-ref: expected webcodecs`);
    for (const fIdx of [0, 29, 30, 89]) {
      const [a, b] = await Promise.all([decodeFrameRgb24(smartRes.resource.address, fIdx), decodeFrameRgb24(refRes.resource.address, fIdx)]);
      assert(meanAbsRgbDiff(a, b) < 6, `delivery.smart-copy f${fIdx}: MAD vs GPU ref >= 6`);
    }

    // NTSC 30000/1001 cadence gate rejects 30/1 passthrough
    const ntscRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-del-smart.svml", destination: "exports/del-smart-ntsc.mp4",
      profile: { picture: { width: 1280, height: 720, frameRate: { numerator: 30000, denominator: 1001 }, background: "#000000", quality: "standard" }, audio: { sampleRate: 48000, channels: 2 } },
    }), "delivery.smart-ntsc");
    const ntscProbe = await probeMedia(ntscRes.resource.address);
    assert(
      ntscRes.execution.capture !== "stream-copy" && (ntscRes.execution.timings?.passthroughFrames ?? 0) === 0
      && Number(ntscProbe.video?.nb_read_frames) === 90 && ntscProbe.audio !== undefined,
      `delivery.smart-ntsc: 30/1 clip must NOT stream-copy on 30000/1001 timeline`,
    );

    // Smart Render asset.reinterpret rejection
    const tmpSr = join(mediaDir, "delivery-sr-reinterp");
    await mkdir(tmpSr, { recursive: true });
    const bt601Path = join(tmpSr, "sr-bt601.mp4");
    await ffmpeg([
      "-f", "lavfi", "-i", "color=c=#309050:s=320x180:r=30:d=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
      "-colorspace", "smpte170m", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "+faststart", bt601Path,
    ]);
    const bt601Asset = await ctx.adopt(bt601Path, "video/mp4");
    const catSr = await host.assets.observe();
    await host.assets.editAsset({
      kind: "asset.reinterpret", asset: { path: bt601Asset }, expectedGeneration: catSr.generation,
      patch: { colorPrimaries: "bt709", colorTransfer: "bt709", colorMatrix: "bt709", colorRange: "limited" },
    }, { assertUnused: async () => {} });
    await ctx.writeTimeline("timeline-del-sr-reinterp.svml", {
      id: "del-sr-re", name: "del-sr-re", width: 320, height: 180,
      pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("c", bt601Asset, 0, 1, { width: 320, height: 180 })] }],
    });
    const reinterpRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-del-sr-reinterp.svml", destination: "exports/del-sr-reinterp.mp4",
      profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: true } },
    }), "delivery.sr-reinterp");
    assert(reinterpRes.execution.capture !== "stream-copy", `delivery.sr-reinterp: reinterpreted asset must NOT stream-copy`);

    // 1b. Partial segment cache hit (60f cached + 180f uncached gap -> 240f AV splice)
    const partialProj = await ctx.writeTimeline("timeline-del-partial.svml", {
      id: "del-partial", name: "del-partial", width: 320, height: 180,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("p1", assets.classicAv, 0, 2, { frame: { width: 320, height: 180, fit: "fill" } }),
            mediaItem("p2", assets.classicAv, 2, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
            mediaItem("p3", assets.classicAv, 5, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
          ],
        },
        {
          id: "adj1", kind: "picture", enabled: true,
          items: [{ id: "g1", kind: "adjust", start: sec(0), duration: sec(8), enabled: true, processes: [{ id: "pg", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 0.15, contrast: 0.08 } } }] }],
        },
      ],
      audioTracks: [{
        kind: "audio", id: "a1", enabled: true,
        items: [
          audioMediaItem("pa1", assets.classicAv, 0, 3),
          audioMediaItem("pa2", assets.classicAv, 3, 3),
          audioMediaItem("pa3", assets.classicAv, 6, 2),
        ],
      }],
    });
    const partComp = await prepareNleCompilation({ host, document: "timeline-del-partial.svml", snapshot: partialProj, composition: partialProj.compositions[0].id });
    const partPlan = partComp.planSegments({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard" });
    const firstSeg = partPlan.segments[0];
    assert(firstSeg.startFrame === 0 && firstSeg.frameCount > 0 && firstSeg.frameCount <= 60, `delivery.partial: unexpected firstSeg ${JSON.stringify(firstSeg)}`);
    await renderRuntime.segmentStore.renderImmediate({
      scope: projectRenderCacheScope(host), signature: firstSeg.signature,
      kind: firstSeg.kind === "still" ? "still" : "video",
      width: 320, height: 180, startFrame: firstSeg.startFrame, frameCount: firstSeg.frameCount, frameRate: { numerator: 30, denominator: 1 }, quality: "standard",
      compileProgram: () => partComp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 },
        frames: Array.from({ length: firstSeg.frameCount }, (_, i) => firstSeg.startFrame + i),
        canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard",
      }),
    });
    const partRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-del-partial.svml", destination: "exports/del-partial-240f.mp4",
      profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" }, audio: { sampleRate: 48000, channels: 2 } },
    }), "delivery.partial-240f");
    const partProbe = await probeMedia(partRes.resource.address);
    const partStats = await probeSignalStats(partRes.resource.address);
    assert(
      partRes.execution.capture === "webcodecs"
      && (partRes.execution.timings?.cachedSegmentFrames ?? 0) === firstSeg.frameCount
      && Number(partProbe.video?.nb_read_frames) === 240 && partProbe.audio !== undefined
      && partStats.frameCount === 240 && partStats.minYavg >= 18 && partStats.maxYdif > 0.2,
      `delivery.partial-240f: splice mismatch cached=${partRes.execution.timings?.cachedSegmentFrames}/${firstSeg.frameCount}`,
    );

    // 1c. Linear-srgb single workingSpace + 12/12 cached segment hit
    const linProj = await ctx.writeTimeline("timeline-del-lin-cache.svml", {
      id: "del-lin-cache", name: "del-lin-cache", width: 320, height: 180, colorSpace: "linear-srgb",
      pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("lc", assets.classicAv, sec(0), sec(12, 30), { width: 320, height: 180 })] }],
    });
    const linComp = await prepareNleCompilation({ host, document: "timeline-del-lin-cache.svml", snapshot: linProj, composition: linProj.compositions[0].id, pictureOnly: true });
    const linProg = linComp.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND } });
    assert(!("workingSpace" in linProg.document) && linProg.document.compositor.workingSpace?.colorSpace === "linear-srgb",
      `delivery.linear-ws: expected single compositor.workingSpace="linear-srgb"`);
    const linPlan = linComp.planSegments({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard" });
    for (const seg of linPlan.segments) {
      await renderRuntime.segmentStore.renderImmediate({
        scope: projectRenderCacheScope(host), signature: seg.signature,
        kind: seg.kind === "still" ? "still" : "video",
        width: 320, height: 180, startFrame: seg.startFrame, frameCount: seg.frameCount, frameRate: { numerator: 30, denominator: 1 }, quality: "standard",
        compileProgram: () => linComp.compilePicture({
          frameRate: { numerator: 30, denominator: 1 },
          frames: Array.from({ length: seg.frameCount }, (_, i) => seg.startFrame + i),
          canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard",
        }),
      });
    }
    const linCacheRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-del-lin-cache.svml", destination: "exports/del-lin-cache.mp4",
      profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" } },
    }), "delivery.lin-cache");
    assert((linCacheRes.execution.timings?.cachedSegmentFrames ?? 0) === 12,
      `delivery.lin-cache: expected 12/12 cachedSegmentFrames, got ${linCacheRes.execution.timings?.cachedSegmentFrames}`);

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS delivery.smart-render-and-segment-splice | smartCopy=90f + ntscReject + reinterpReject + partialSplice=240f + linearCache=12/12 | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("delivery.smart-render-and-segment-splice", wallMs, { frames: 522, capture: "stream-copy+webcodecs" });
  }

  // ---------------------------------------------------------------------------
  // 2. alpha-and-10bit-masters: ProRes 4444 MOV & WebM VP9 straight alpha + PNG oracle parity,
  //    plus true 10/12-bit readback fidelity (ProRes 422 HQ, ProRes 4444, HEVC Main10)
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("delivery", "alpha-and-10bit-masters")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv");
    const warmBefore = renderRuntime.warmWorkerStats();

    // 2a. Straight-alpha ProRes 4444 MOV + WebM VP9 Alpha + PNG oracle parity
    const alphaProj = await ctx.writeTimeline("timeline-del-alpha.svml", {
      id: "del-alpha", name: "del-alpha", width: 640, height: 360,
      pictureTracks: [{
        id: "stk1", kind: "picture", enabled: true,
        items: [{
          id: "alpha-logo", kind: "present", source: "component",
          component: { package: "@hypit.elements/picture-elements", symbol: "hypit-logo" },
          start: sec(0), duration: sec(1), enabled: true, sourceTime: linearMap(1, 1),
          parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" },
          picture: { frame: { width: 400, height: 140, fit: "contain" }, transform: { x: 120, y: 100 } },
        }],
      }],
      audioTracks: [{ kind: "audio", id: "a1", enabled: true, items: [audioMediaItem("aa1", assets.classicAv, 0, 1)] }],
    });
    const movRes = await ctx.awaitDelivery(await delivery.start({
      document: "timeline-del-alpha.svml", destination: "exports/del-alpha-4444.mov",
      profile: {
        picture: { width: 640, height: 360, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", alpha: "straight", format: "mov-prores4444" },
        audio: { sampleRate: 48000, channels: 2 },
      },
    }), "delivery.alpha-prores4444");
    const warmAfterMov = renderRuntime.warmWorkerStats();
    assertWarmWorkerReused(warmBefore, warmAfterMov, 1, "delivery.alpha-prores4444");
    const movProbe = await probeMedia(movRes.resource.address);
    const movAlpha = await probeAlphaStats(movRes.resource.address);
    assert(
      movRes.resource.mediaType === "video/quicktime" && movProbe.video?.codec_name === "prores"
      && movProbe.video?.profile === "4444" && String(movProbe.video?.pix_fmt).startsWith("yuva")
      && Number(movProbe.video?.nb_read_frames) === 30 && movProbe.audio?.codec_name === "pcm_s24le"
      && movAlpha.totalPixels === 640 * 360 && movAlpha.minAlpha === 0 && movAlpha.maxAlpha === 255
      && movAlpha.transparentPixels > 100_000 && movAlpha.opaquePixels > 1_000
      && (movRes.execution.timings?.staticReuseFrames ?? 0) >= 25,
      `delivery.alpha-prores4444: probe=${JSON.stringify(movProbe.video)} alpha=${JSON.stringify(movAlpha)}`,
    );

    // PNG oracle straight-alpha parity
    const alphaComp = await prepareNleCompilation({ host, document: "timeline-del-alpha.svml", snapshot: alphaProj, composition: alphaProj.compositions[0].id, pictureOnly: true });
    const alphaProg = alphaComp.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: [0], canvas: { width: 640, height: 360, background: "#000000", alpha: "straight" } });
    const oraclePng = await renderRuntime.video.capture({ program: alphaProg, frames: [0], picture: { alpha: "straight" } });
    const oraclePngPath = join(workDir, "del-alpha-oracle.png");
    await writeFile(oraclePngPath, oraclePng);
    const [oraRgba, movRgba] = await Promise.all([decodeFrameRgba(oraclePngPath, 0), decodeFrameRgba(movRes.resource.address, 0)]);
    let aSum = 0; let rgbSum = 0; let visCount = 0;
    for (let i = 0; i < oraRgba.length; i += 4) {
      aSum += Math.abs(oraRgba[i + 3] - movRgba[i + 3]);
      if (oraRgba[i + 3] > 16 || movRgba[i + 3] > 16) {
        rgbSum += Math.abs(oraRgba[i] - movRgba[i]) + Math.abs(oraRgba[i + 1] - movRgba[i + 1]) + Math.abs(oraRgba[i + 2] - movRgba[i + 2]);
        visCount += 3;
      }
    }
    assert(aSum / (oraRgba.length / 4) < 2.0 && rgbSum / Math.max(1, visCount) < 6.0,
      `delivery.alpha-oracle: alphaMad=${(aSum / (oraRgba.length / 4)).toFixed(2)} rgbMad=${(rgbSum / Math.max(1, visCount)).toFixed(2)}`);

    if (encoders.hasLibvpxVp9) {
      const webmRes = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-del-alpha.svml", destination: "exports/del-alpha-vp9.webm",
        profile: {
          picture: { width: 640, height: 360, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "draft", alpha: "straight", format: "webm-vp9" },
          audio: { sampleRate: 48000, channels: 2 },
        },
      }), "delivery.alpha-vp9");
      assertWarmWorkerReused(warmAfterMov, renderRuntime.warmWorkerStats(), 1, "delivery.alpha-vp9");
      const wp = await probeMedia(webmRes.resource.address);
      const wa = await probeAlphaStats(webmRes.resource.address, "libvpx-vp9");
      assert(
        webmRes.resource.mediaType === "video/webm" && wp.video?.codec_name === "vp9"
        && (wp.video?.tags?.alpha_mode ?? wp.video?.tags?.ALPHA_MODE) === "1"
        && Number(wp.video?.nb_read_frames) === 30 && wp.audio?.codec_name === "opus"
        && wa.transparentPixels > 100_000 && wa.opaquePixels > 1_000,
        `delivery.alpha-vp9: probe=${JSON.stringify(wp.video)} alpha=${JSON.stringify(wa)}`,
      );
    }

    // 2b. True 10/12-bit readback masters: ProRes 422 HQ, ProRes 4444 (color+alpha), HEVC Main10
    await ctx.writeLocalComponent("del-10bit-ramp", {
      "index.ts": [
        'import { defineComponent, p } from "@hypit/sdk";',
        "export default defineComponent({",
        '  id: "del-10bit-ramp", title: "10-Bit Ramp", timeline: "card", sourceTime: () => ({ kind: "timed" }),',
        "  props: { rampAlpha: p.number({ default: 0, min: 0, max: 1 }) },",
        "  render: ({ props }) => ({",
        "    region: { x: 0, y: 0, width: 512, height: 64 },",
        '    visual: { kind: "shader", shader: { precision: "rgba16f", uniforms: { u_ra: props.rampAlpha }, passes: [{ id: "r", inputs: {}, fragment: `',
        "struct Params { u_ra: f32 };",
        "fn s2l(c: f32) -> f32 { return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045); }",
        "@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {",
        "  let lin = s2l(mix(0.125, 0.375, in.uv.x));",
        "  let a = select(1.0, mix(0.25, 0.50, in.uv.x), u.u_ra > 0.5);",
        "  return vec4<f32>(lin * a, lin * a, lin * a, a);",
        "}` }] } },",
        "  }),",
        "});",
      ].join("\n"),
    });
    const docs10 = ["timeline-del-10bit-opaque.svml", "timeline-del-10bit-alpha.svml"];
    let statsSummary = "";
    try {
      for (const [doc, ra] of [["timeline-del-10bit-opaque.svml", 0], ["timeline-del-10bit-alpha.svml", 1]]) {
        await ctx.writeTimeline(doc, {
          id: doc, name: doc, width: 512, height: 64, colorSpace: "linear-srgb",
          pictureTracks: [{
            id: "v1", kind: "picture", enabled: true,
            items: [{ id: "r", kind: "present", source: "component", component: { package: "local/del-10bit-ramp", symbol: "del-10bit-ramp" }, start: sec(0), duration: sec(2, 24), enabled: true, sourceTime: linearMap(2, 24), parameters: { rampAlpha: ra }, picture: { frame: { width: 512, height: 64, fit: "fill" } } }],
          }],
        });
      }
      const pr422 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-del-10bit-opaque.svml", destination: "exports/del-pr422hq.mov",
        profile: { picture: { width: 512, height: 64, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", format: "mov-prores422hq" } },
      }), "delivery.pr422hq");
      const pr422P = await probeMedia(pr422.resource.address);
      const pr422S = analyze10BitRamp(await decodeFrameRgba16(pr422.resource.address, 0), 512, 32, 16, 496, 0);
      assert(pr422P.video?.pix_fmt === "yuv422p10le" && pr422P.video?.color_space === "bt709" && pr422S.unique >= 140 && pr422S.inversions === 0,
        `delivery.pr422hq: pix_fmt=${pr422P.video?.pix_fmt} stats=${JSON.stringify(pr422S)}`);

      const pr4444 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-del-10bit-alpha.svml", destination: "exports/del-pr4444-10.mov",
        profile: { picture: { width: 512, height: 64, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", alpha: "straight", format: "mov-prores4444" } },
      }), "delivery.pr4444-10");
      const pr4444P = await probeMedia(pr4444.resource.address);
      const pr4444Buf = await decodeFrameRgba16(pr4444.resource.address, 0);
      const pr4444C = analyze10BitRamp(pr4444Buf, 512, 32, 16, 496, 0);
      const pr4444A = analyze10BitRamp(pr4444Buf, 512, 32, 16, 496, 3);
      assert(["yuva444p12le", "yuva444p10le"].includes(pr4444P.video?.pix_fmt) && pr4444C.unique >= 140 && pr4444A.unique >= 140 && pr4444A.inversions === 0,
        `delivery.pr4444-10: pix_fmt=${pr4444P.video?.pix_fmt} c=${pr4444C.unique} a=${pr4444A.unique}`);

      const hevc10 = await ctx.awaitDelivery(await delivery.start({
        document: "timeline-del-10bit-opaque.svml", destination: "exports/del-hevc10.mp4",
        profile: { picture: { width: 512, height: 64, frameRate: { numerator: 24, denominator: 1 }, background: "#000000", quality: "high", format: "mp4-hevc" } },
      }), "delivery.hevc10");
      const hevcP = await probeMedia(hevc10.resource.address);
      const hevcS = analyze10BitRamp(await decodeFrameRgba16(hevc10.resource.address, 0), 512, 32, 16, 496, 0);
      assert(String(hevcP.video?.pix_fmt).includes("10") && hevcP.video?.color_space === "bt709" && hevcS.unique >= 110,
        `delivery.hevc10: pix_fmt=${hevcP.video?.pix_fmt} u10=${hevcS.unique}`);
      statsSummary = `422hq(u10=${pr422S.unique}) 4444(c=${pr4444C.unique},a=${pr4444A.unique}) hevc10(u10=${hevcS.unique})`;
    } finally {
      await ctx.removeLocalComponent("del-10bit-ramp", docs10);
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS delivery.alpha-and-10bit-masters | prores4444+vp9Alpha + ${statsSummary} | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("delivery.alpha-and-10bit-masters", wallMs, { frames: 66, staticReuse: movRes.execution.timings?.staticReuseFrames ?? 0 });
  }

  // ---------------------------------------------------------------------------
  // 3. upload-stage-and-remote-studio-worker: Upload-only RenderStage 404 guard +
  //    RemoteBrowserBackend (/api/render-worker) Studio Worker OPFS + PNG + 2x2 sheet +
  //    REMOTE_RAW_RGBA_DISALLOWED + disconnect + loopback OPFS parity
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("delivery", "upload-stage-and-remote-studio-worker")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv");

    // 3a. Upload-only RenderStage rejects arbitrary GETs (never serves process.cwd()) while accepting POST uploads
    const stageReg = createRenderStageRegistry();
    let stageOrigin = "http://127.0.0.1";
    const stageServer = createServer(async (req, res) => {
      const handled = await stageReg.handle(req, res, new URL(req.url ?? "/", stageOrigin));
      if (!handled) res.writeHead(404).end();
    });
    try {
      await new Promise(r => stageServer.listen(0, "127.0.0.1", r));
      stageOrigin = `http://127.0.0.1:${stageServer.address().port}`;
      stageReg.bindOrigin(stageOrigin);
      const sinkFile = join(workDir, "del-upload-sink.bin");
      const sink = stageReg.mountUploadSink({ kind: "file", path: sinkFile });
      const badGet = await fetch(`${stageOrigin}/package.json`);
      assert(badGet.status === 404, `delivery.upload-stage: expected 404 for GET package.json, got ${badGet.status}`);
      const postRes = await fetch(sink.uploadUrl, { method: "POST", body: "ok-upload-stage" });
      await sink.close();
      assert(postRes.ok && (await readFile(sinkFile, "utf8")) === "ok-upload-stage",
        `delivery.upload-stage: POST upload failed (status=${postRes.status})`);
    } finally {
      await stageReg.close();
      await new Promise(r => stageServer.close(r));
    }

    // 3b. Remote Studio Worker (`/api/render-worker`) + OPFS + PNG + 2x2 sheet + raw-rgba guard + disconnect
    const remoteCacheDir = join(workDir, "cache-del-remote");
    const remoteDataDir = join(workDir, "data-del-remote");
    const extProfileDir = join(workDir, "chrome-del-remote");
    const remoteRuntime = openLocalRenderRuntime({ cacheRoot: remoteCacheDir, disableLocalBrowser: true });
    const remoteApp = openNodeHypitApplication({ dataRoot: remoteDataDir, cacheRoot: remoteCacheDir, renderRuntime: remoteRuntime });
    const remoteServer = openNodeHypitApplicationServer({ application: remoteApp, renderRuntime: remoteRuntime, port: 0, requireAuth: false });
    const remoteDelivery = openNleDeliveryService({ host, executor: remoteRuntime.video });
    const awaitObs = (svc, hdl) => new Promise(resolveDone => {
      const unsub = svc.subscribe(hdl, obs => {
        if (obs.state === "complete" || obs.state === "failed" || obs.state === "cancelled") { unsub(); resolveDone(obs); }
      });
    });

    const docRemote = "timeline-del-remote.svml";
    const remoteProj = await ctx.writeTimeline(docRemote, {
      id: "del-remote", name: "del-remote", width: 320, height: 180,
      pictureTracks: [
        {
          id: "v1", kind: "picture", enabled: true,
          items: [
            mediaItem("r-v1", assets.classicAv, 0, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
            mediaItem("r-v2", assets.classicAv, 3, 3, { frame: { width: 320, height: 180, fit: "fill" } }),
          ],
        },
        {
          id: "v2", kind: "picture", enabled: true,
          items: [{ id: "r-logo", kind: "present", source: "component", component: { package: "@hypit.elements/picture-elements", symbol: "hypit-logo" }, start: sec(0), duration: sec(6), enabled: true, sourceTime: linearMap(6, 1), parameters: { variant: "lockup", color: "#ffffff", accent: "#e4434d" }, picture: { frame: { width: 110, height: 35, fit: "contain" }, transform: { x: 12, y: 10 } } }],
        },
        {
          id: "adj1", kind: "picture", enabled: true,
          items: [{ id: "r-gr", kind: "adjust", start: sec(0), duration: sec(6), enabled: true, processes: [{ id: "p1", operator: { package: "@hypit.color/color-fine", symbol: "grade" }, enabled: true, parameters: { grade: { exposure: 0.12, contrast: 0.06 } } }] }],
        },
      ],
      audioTracks: [{ kind: "audio", id: "a1", enabled: true, items: [audioMediaItem("r-a1", assets.classicAv, 0, 3), audioMediaItem("r-a2", assets.classicAv, 3, 3)] }],
    });

    const chromeExe = await resolveDefaultChromiumPath();
    let extBrowser;
    let mp4Fps = 0;
    try {
      const addr = await remoteServer.listen();
      assert(!remoteRuntime.remoteBridge.hasConnectedClient(), `delivery.remote: expected 0 clients before Chrome opens`);
      const offlineCaps = await remoteRuntime.video.observeCapabilities();
      assert(offlineCaps.defaultRenderer === undefined && String(offlineCaps.renderers[0]?.diagnostic).includes(NO_RENDER_CLIENT_CONNECTED_CODE),
        `delivery.remote: expected offline NO_RENDER_CLIENT_CONNECTED`);

      await mkdir(extProfileDir, { recursive: true });
      const studioGpuArgs = chromiumGpuLaunchArgs(await probeHostGpuDriverInfo());
      extBrowser = spawnHeadlessStudio(chromeExe, extProfileDir, `${addr.origin}/projects`, studioGpuArgs);
      await waitForBridgeConnected(remoteRuntime.remoteBridge, true, 45_000, "delivery.remote");
      const prof = remoteRuntime.renderClientProfile();
      assert(prof?.locality === "remote" && prof.clientId.startsWith("studio_") && prof.opfsAvailable === true,
        `delivery.remote: unexpected profile ${JSON.stringify(prof)}`);

      // OPFS prerender + splice export
      const compR = await prepareNleCompilation({ host, document: docRemote, snapshot: remoteProj, composition: remoteProj.compositions[0].id });
      const planR = compR.planSegments({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard" });
      const seg0 = planR.segments[0];
      const opfsRec = await remoteRuntime.segmentStore.enqueue({
        scope: projectRenderCacheScope(host), signature: seg0.signature, kind: seg0.kind === "still" ? "still" : "video",
        priority: "playhead", order: 0, width: 320, height: 180, startFrame: seg0.startFrame, frameCount: seg0.frameCount, frameRate: { numerator: 30, denominator: 1 }, quality: "standard",
        compileProgram: () => compR.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: Array.from({ length: seg0.frameCount }, (_, i) => seg0.startFrame + i), canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard" }),
      });
      assert(opfsRec?.location?.kind === "client-opfs" && opfsRec.location.clientId === prof.clientId,
        `delivery.remote-opfs: expected client-opfs commit, got ${JSON.stringify(opfsRec)}`);

      const mp4Obs = await awaitObs(remoteDelivery, await remoteDelivery.start({
        document: docRemote, destination: "exports/del-remote-180f.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" }, audio: { sampleRate: 48000, channels: 2 } },
      }));
      assert(mp4Obs.state === "complete", `delivery.remote-mp4 failed: ${mp4Obs.diagnostic}`);
      const mp4Res = mp4Obs.result;
      mp4Fps = mp4Res.execution.throughputFps ?? 0;
      const mp4Probe = await probeMedia(mp4Res.resource.address);
      const mp4Stats = await probeSignalStats(mp4Res.resource.address);
      assert(
        mp4Res.execution.capture === "webcodecs" && mp4Res.execution.encoder === "webcodecs"
        && (mp4Res.execution.timings?.cachedSegmentFrames ?? 0) === seg0.frameCount
        && Number(mp4Probe.video?.nb_read_frames) === 180 && mp4Probe.audio !== undefined
        && mp4Probe.video?.color_space === "bt709" && isValidBt709ColorRange(mp4Probe.video?.color_range, mp4Res.execution.hardwareEncoder)
        && mp4Stats.frameCount === 180 && mp4Stats.minYavg >= 18 && mp4Stats.maxYdif > 0.2,
        `delivery.remote-mp4: invariant mismatch`,
      );
      if (ctx.backend === "webgpu" || ctx.backend === "webgl2") {
        assert(
          mp4Res.execution.gpuBackend === ctx.backend,
          `delivery.remote-mp4: explicit --backend=${ctx.backend} required, got ${mp4Res.execution.gpuBackend ?? "unknown"} (${mp4Res.execution.gpuBackendReason ?? ""})`,
        );
      }

      // Single PNG + 2x2 contact sheet over remote Studio Worker
      const pngProg = compR.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: [15], canvas: { width: 320, height: 180, background: "#000000", alpha: "opaque" } });
      const pngBytes = await remoteRuntime.picture.capture({ program: pngProg, picture: { alpha: "opaque", matte: "#000000" }, frames: [15] });
      assert(pngBytes.byteLength > 256 && pngBytes[0] === 0x89 && pngBytes[1] === 0x50, `delivery.remote-png: invalid PNG`);

      const sheetCfg = { columns: 2, rows: 2, labels: true, cellWidth: 160, cellHeight: 90 };
      const sheetObs = await awaitObs(remoteDelivery, await remoteDelivery.start({
        document: docRemote, destination: "exports/del-remote-sheet.png",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", format: "png", frames: [0, 45, 90, 150], sheet: sheetCfg } },
      }));
      assert(sheetObs.state === "complete" && sheetObs.result.outputs?.length === 1, `delivery.remote-sheet failed`);
      const sp = await probeMedia(sheetObs.result.outputs[0].resource?.address ?? sheetObs.result.resource.address);
      const sg = computeContactSheetGeometry(sheetCfg);
      assert(sp.video?.width === sg.sheetWidth && sp.video?.height === sg.sheetHeight, `delivery.remote-sheet dimensions mismatch`);

      // Remote raw-rgba guardrail
      const rawObs = await awaitObs(remoteDelivery, await remoteDelivery.start({
        document: docRemote, destination: "exports/del-remote-raw-blocked.mov",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", alpha: "straight", format: "mov-prores4444" } },
      }));
      assert(rawObs.state === "failed" && String(rawObs.diagnostic).includes(REMOTE_RAW_RGBA_DISALLOWED_CODE),
        `delivery.remote-raw-guard: expected REMOTE_RAW_RGBA_DISALLOWED, got ${rawObs.state}/${rawObs.diagnostic}`);

      // Disconnect cleanup
      extBrowser.kill("SIGTERM");
      await waitForBridgeConnected(remoteRuntime.remoteBridge, false, 10_000, "delivery.remote-disconnect");
      assert(remoteRuntime.renderClientProfile() === undefined, `delivery.remote-disconnect: profile not cleared`);
    } finally {
      try { extBrowser?.kill("SIGKILL"); } catch { /* ignore */ }
      remoteDelivery.close();
      await remoteServer.close();
      await remoteApp.close();
      await remoteRuntime.close();
    }

    // 3c. Loopback Studio OPFS parity
    const lbCacheDir = join(workDir, "cache-del-lb");
    const lbDataDir = join(workDir, "data-del-lb");
    const lbProfileDir = join(workDir, "chrome-del-lb");
    const lbRuntime = openLocalRenderRuntime({ cacheRoot: lbCacheDir });
    const lbApp = openNodeHypitApplication({ dataRoot: lbDataDir, cacheRoot: lbCacheDir, renderRuntime: lbRuntime });
    const lbServer = openNodeHypitApplicationServer({ application: lbApp, renderRuntime: lbRuntime, port: 0, requireAuth: false });
    const lbDelivery = openNleDeliveryService({ host, executor: lbRuntime.video });
    let lbBrowser;
    try {
      const lbAddr = await lbServer.listen();
      await mkdir(lbProfileDir, { recursive: true });
      const lbGpuArgs = chromiumGpuLaunchArgs(await probeHostGpuDriverInfo());
      lbBrowser = spawnHeadlessStudio(chromeExe, lbProfileDir, `${lbAddr.origin}/projects`, lbGpuArgs);
      await waitForBridgeConnected(lbRuntime.remoteBridge, true, 45_000, "delivery.loopback");
      const lbProf = lbRuntime.renderClientProfile();
      assert(lbProf?.locality === "loopback" && lbProf.opfsAvailable === true, `delivery.loopback: expected loopback+OPFS, got ${JSON.stringify(lbProf)}`);

      const compLb = await prepareNleCompilation({ host, document: docRemote, snapshot: remoteProj, composition: remoteProj.compositions[0].id });
      const segLb = compLb.planSegments({ frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard" }).segments[0];
      const lbRec = await lbRuntime.segmentStore.enqueue({
        scope: projectRenderCacheScope(host), signature: segLb.signature, kind: segLb.kind === "still" ? "still" : "video",
        priority: "playhead", order: 0, width: 320, height: 180, startFrame: segLb.startFrame, frameCount: segLb.frameCount, frameRate: { numerator: 30, denominator: 1 }, quality: "standard",
        compileProgram: () => compLb.compilePicture({ frameRate: { numerator: 30, denominator: 1 }, frames: Array.from({ length: segLb.frameCount }, (_, i) => segLb.startFrame + i), canvas: { width: 320, height: 180, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND }, quality: "standard" }),
      });
      assert(lbRec?.location?.kind === "client-opfs" && lbRec.location.clientId === lbProf.clientId,
        `delivery.loopback-opfs: expected client-opfs, got ${JSON.stringify(lbRec)}`);
      const lbObs = await awaitObs(lbDelivery, await lbDelivery.start({
        document: docRemote, destination: "exports/del-lb-180f.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" }, audio: { sampleRate: 48000, channels: 2 } },
      }));
      assert(lbObs.state === "complete" && (lbObs.result.execution.timings?.cachedSegmentFrames ?? 0) === segLb.frameCount,
        `delivery.loopback-mp4: expected complete + cached splice`);
      if (ctx.backend === "webgpu" || ctx.backend === "webgl2") {
        assert(
          lbObs.result.execution.gpuBackend === ctx.backend,
          `delivery.loopback-mp4: explicit --backend=${ctx.backend} required, got ${lbObs.result.execution.gpuBackend ?? "unknown"} (${lbObs.result.execution.gpuBackendReason ?? ""})`,
        );
      }
    } finally {
      try { lbBrowser?.kill("SIGKILL"); } catch { /* ignore */ }
      lbDelivery.close();
      await lbServer.close();
      await lbApp.close();
      await lbRuntime.close();
    }

    // 3d. trustedProxy HTTPS CSP, loopback/remote runtime-config isolation, auth-gated capability routes & client-download parity
    const proxyCacheDir = join(workDir, "cache-del-proxy");
    const proxyDataDir = join(workDir, "data-del-proxy");
    const proxyRuntime = openLocalRenderRuntime({ cacheRoot: proxyCacheDir, preferredBackend: "webgl2" });
    const proxyApp = openNodeHypitApplication({ dataRoot: proxyDataDir, cacheRoot: proxyCacheDir, renderRuntime: proxyRuntime });
    const proxyServer = openNodeHypitApplicationServer({
      application: proxyApp,
      renderRuntime: proxyRuntime,
      port: 0,
      trustedProxy: true,
    });
    const proxyDelivery = openNleDeliveryService({ host, executor: proxyRuntime.video });
    let dlSession;
    try {
      const proxyAddr = await proxyServer.listen();
      const proxyProjReg = await proxyApp.registerProject(host.boundary.root);
      const proxySession = await proxyApp.attachSemanticProductSession({
        projectId: proxyProjReg.id,
        product: "hypit.nle-studio",
        document: docRemote,
      });
      const sessionBase = `${proxyAddr.origin}/sessions/${encodeURIComponent(proxySession.handle)}`;
      const proxyHeaders = { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" };
      const authHeaders = { ...proxyHeaders, authorization: `Bearer ${proxyAddr.token}` };

      // Authenticated `/api/application/render-config` under trustedProxy must honor preferredBackend & omit hostGpuDriverInfo
      const rcUnauth = await fetch(`${proxyAddr.origin}/api/application/render-config`, { headers: proxyHeaders });
      assert(rcUnauth.status === 401, `delivery.proxy-render-config-unauth: expected 401, got ${rcUnauth.status}`);
      const rcRes = await fetch(`${proxyAddr.origin}/api/application/render-config`, { headers: authHeaders });
      assert(rcRes.status === 200, `delivery.proxy-render-config: expected 200, got ${rcRes.status}`);
      const rcJson = await rcRes.json();
      assert(
        rcJson.preferredBackend === "webgl2" && rcJson.hostGpuDriverInfo === undefined,
        `delivery.proxy-render-config: expected webgl2 without hostGpuDriverInfo, got ${JSON.stringify(rcJson)}`,
      );

      // Capability-scoped `/sessions/:handle/api/programme-runtime/*` routes must work without Bearer token even when requireAuth/trustedProxy is active
      const [progCfgRes, workerRes, gl2Res, wasmUnverRes] = await Promise.all([
        fetch(`${sessionBase}/api/programme-runtime/runtime-config.json`, { headers: proxyHeaders }),
        fetch(`${sessionBase}/api/programme-runtime/picture-worker.js`, { headers: proxyHeaders }),
        fetch(`${sessionBase}/api/programme-runtime/picture-webgl2-backend.js`, { headers: proxyHeaders }),
        fetch(`${sessionBase}/api/programme-runtime/naga_bg.wasm`, { headers: proxyHeaders }),
      ]);
      assert(progCfgRes.status === 200, `delivery.proxy-prog-config: expected 200, got ${progCfgRes.status}`);
      const progCfgJson = await progCfgRes.json();
      assert(
        progCfgJson.preferredBackend === "webgl2" && progCfgJson.hostGpuDriverInfo === undefined,
        `delivery.proxy-prog-config: unexpected payload ${JSON.stringify(progCfgJson)}`,
      );

      assert(workerRes.status === 200, `delivery.proxy-worker: expected 200, got ${workerRes.status}`);
      const proxyCsp = workerRes.headers.get("content-security-policy") ?? "";
      const proxyHttpsSession = `https://${new URL(proxyAddr.origin).host}/sessions/${encodeURIComponent(proxySession.handle)}`;
      assert(
        proxyCsp.includes("'wasm-unsafe-eval'")
        && proxyCsp.includes(`${proxyHttpsSession}/api/programme-assets/`)
        && proxyCsp.includes(`${proxyHttpsSession}/api/programme-runtime/`),
        `delivery.proxy-worker-csp: expected https:// CSP under trustedProxy, got "${proxyCsp}"`,
      );

      assert(gl2Res.status === 200, `delivery.proxy-webgl2-chunk: expected 200, got ${gl2Res.status}`);
      const gl2Body = await gl2Res.text();
      const wasmHashMatch = /naga_bg\.wasm\?v=([0-9a-f]{12})/u.exec(gl2Body);
      assert(wasmHashMatch !== null, `delivery.proxy-webgl2-chunk: missing versioned naga_bg.wasm?v=<hash>`);
      assert(
        wasmUnverRes.status === 200 && (wasmUnverRes.headers.get("cache-control") ?? "").includes("no-store"),
        `delivery.proxy-wasm-unversioned: expected 200 no-store, got ${wasmUnverRes.status} (${wasmUnverRes.headers.get("cache-control")})`,
      );
      const wasmVerRes = await fetch(`${sessionBase}/api/programme-runtime/naga_bg.wasm?v=${wasmHashMatch[1]}`, { headers: proxyHeaders });
      assert(
        wasmVerRes.status === 200 && (wasmVerRes.headers.get("cache-control") ?? "").includes("immutable"),
        `delivery.proxy-wasm-versioned: expected 200 immutable, got ${wasmVerRes.status} (${wasmVerRes.headers.get("cache-control")})`,
      );

      // Client-download session must stage runtime-config.json with matching preferredBackend and trustedProxy isolation
      dlSession = await proxyDelivery.prepareClientDownload({
        document: docRemote,
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality: "standard" } },
      });
      const hasGpuSeg = dlSession.plan.segments.some(s => s.kind === "gpu-render");
      assert(hasGpuSeg && typeof dlSession.plan.stagePath === "string", `delivery.proxy-client-download: expected staged gpu-render plan`);
      const dlCfgRes = await fetch(new URL("__hypit_runtime/runtime-config.json", new URL(dlSession.plan.stagePath, proxyAddr.origin)), { headers: proxyHeaders });
      assert(dlCfgRes.status === 200, `delivery.proxy-client-download-config: expected 200, got ${dlCfgRes.status}`);
      const dlCfgJson = await dlCfgRes.json();
      assert(
        dlCfgJson.preferredBackend === "webgl2" && dlCfgJson.hostGpuDriverInfo === undefined,
        `delivery.proxy-client-download-config: unexpected ${JSON.stringify(dlCfgJson)}`,
      );
    } finally {
      await dlSession?.close?.().catch(() => undefined);
      proxyDelivery.close();
      await proxyServer.close();
      await proxyApp.close();
      await proxyRuntime.close();
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS delivery.upload-stage-and-remote-studio-worker | upload404 + remote180f(${mp4Fps}fps,opfs)+png+sheet+rawGuard + loopbackOpfs + trustedProxyCsp+clientDl | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("delivery.upload-stage-and-remote-studio-worker", wallMs, { frames: 360, fps: mp4Fps, capture: "remote+loopback" });
  }

  // ---------------------------------------------------------------------------
  // 4. gpu-hibernation-lease-arbitration (R4.7):
  //    Part A: Live loopback Studio NLE timeline page -> acquireGpuHibernationLease({ scope: "loopback" })
  //            receives real gpu.lease.ack (<1400ms), mounts .studio-hibernated-banner, clears cleanly on
  //            release, and survives a concurrent export with WebCodecs completion.
  //    Part B: W6 remote multi-client isolation on RemoteBrowserBridge (loopback vs remote-a vs remote-b,
  //            executingClientId runningOnClient flag, and ref-counted overlapping leases).
  // ---------------------------------------------------------------------------
  if (ctx.shouldRunCheck("delivery", "gpu-hibernation-lease-arbitration")) {
    const t0 = performance.now();
    await ctx.ensureMedia("classicAv");

    // Part A: Live loopback Studio timeline page + real GPU hibernation lease round-trip
    const hibCacheDir = join(workDir, "cache-del-hib");
    const hibDataDir = join(workDir, "data-del-hib");
    const hibProjRoot = join(workDir, "proj-del-hib");
    const hibProfileDir = join(workDir, "chrome-del-hib");
    const hibRuntime = openLocalRenderRuntime({ cacheRoot: hibCacheDir });
    const hibApp = openNodeHypitApplication({ dataRoot: hibDataDir, cacheRoot: hibCacheDir, renderRuntime: hibRuntime });
    const hibServer = openNodeHypitApplicationServer({ application: hibApp, renderRuntime: hibRuntime, port: 0, requireAuth: false });

    const hibReg = await hibApp.createProject({ root: hibProjRoot, name: "HibernationLeaseTest" });
    const hibLease = await hibApp.openProject({ id: hibReg.id });
    const hibHost = hibLease.host;
    const hibDelivery = openNleDeliveryService({ host: hibHost, executor: hibRuntime.video });
    const hibAsset = (await hibHost.assets.adopt({ sourcePath: ctx.paths.classicAv, mediaType: "video/mp4" })).reference.path;
    const hibProj = ctx.buildNleProject({
      id: "del-hib-proj", name: "del-hib-proj", width: 320, height: 180,
      pictureTracks: [{ id: "v1", kind: "picture", enabled: true, items: [mediaItem("hv", hibAsset, 0, 2, { width: 320, height: 180 })] }],
    });
    await writeFile(join(hibProjRoot, "timeline.svml"), pkgs.serializeNleProject(hibProj), "utf8");

    const chromeExe = await resolveDefaultChromiumPath();
    let hibBrowser;
    let cdp;
    let ackMs = 0;
    try {
      const hibAddr = await hibServer.listen();
      await mkdir(hibProfileDir, { recursive: true });
      const hibGpuArgs = chromiumGpuLaunchArgs(await probeHostGpuDriverInfo());
      hibBrowser = spawnHeadlessStudio(
        chromeExe,
        hibProfileDir,
        `${hibAddr.origin}/projects/${encodeURIComponent(hibReg.id)}/timeline`,
        hibGpuArgs,
      );
      await waitForBridgeConnected(hibRuntime.remoteBridge, true, 45_000, "delivery.hibernation");
      assert(hibRuntime.renderClientProfile()?.locality === "loopback", `delivery.hibernation: expected loopback client`);

      cdp = await openCdpPageEvaluator(hibProfileDir, 20_000);
      // Wait for Studio NLE editor preview canvas to mount
      const mountDeadline = Date.now() + 25_000;
      let mounted = false;
      while (Date.now() < mountDeadline) {
        mounted = await cdp.evaluate(`Boolean(document.querySelector(".studio-canvas canvas"))`);
        if (mounted) break;
        await new Promise(r => setTimeout(r, 150));
      }
      assert(mounted, `delivery.hibernation: Studio NLE preview canvas did not mount in time`);

      // Acquire real loopback hibernation lease -> Studio hibernates foreground preview & replies gpu.lease.ack
      const leaseStart = performance.now();
      const releaseLease = await hibRuntime.remoteBridge.acquireGpuHibernationLease({
        scope: "loopback",
        reason: "Verification export GPU lease",
      });
      ackMs = Math.round(performance.now() - leaseStart);
      assert(ackMs < 1400, `delivery.hibernation: expected fast real gpu.lease.ack (<1400ms), got ${ackMs}ms (timeout fallback?)`);

      let bannerVisible = false;
      const showDeadline = Date.now() + 4_000;
      while (Date.now() < showDeadline) {
        bannerVisible = await cdp.evaluate(`Boolean(document.querySelector(".studio-hibernated-banner"))`);
        if (bannerVisible) break;
        await new Promise(r => setTimeout(r, 80));
      }
      assert(bannerVisible, `delivery.hibernation: .studio-hibernated-banner did not appear while lease was held`);

      releaseLease();
      let bannerCleared = false;
      const clearDeadline = Date.now() + 4_000;
      while (Date.now() < clearDeadline) {
        bannerCleared = await cdp.evaluate(`!document.querySelector(".studio-hibernated-banner")`);
        if (bannerCleared) break;
        await new Promise(r => setTimeout(r, 80));
      }
      assert(bannerCleared, `delivery.hibernation: .studio-hibernated-banner did not clear after lease release`);

      // P0-5 regression guard (1): background openCapture (Studio component/nested thumbnails)
      // must NOT acquire `gpu.lease` or hibernate Studio's foreground preview.
      const hibComp = await prepareNleCompilation({
        host: hibHost, document: "timeline.svml", snapshot: hibProj, composition: hibProj.compositions[0].id, pictureOnly: true,
      });
      const hibProg = hibComp.compilePicture({
        frameRate: { numerator: 30, denominator: 1 }, canvas: { width: 320, height: 180, background: "#000000" },
      });
      const bgCap = await hibRuntime.video.openCapture({
        program: hibProg, picture: { alpha: "straight" }, priority: "background",
      });
      try {
        const [bgThumb] = await bgCap.captureFrames([0]);
        assert(bgThumb && bgThumb.byteLength > 100, `delivery.bg-open-capture: expected valid thumbnail PNG`);
        const bannerDuringBg = await cdp.evaluate(`Boolean(document.querySelector(".studio-hibernated-banner"))`);
        assert(!bannerDuringBg, `delivery.bg-open-capture: background openCapture must NOT hibernate Studio preview`);
      } finally {
        await bgCap.close();
      }

      // P0-5 regression guard (2): aborting caller signal after exclusive openCapture returns
      // must release `gpu.lease` / gates cleanly without leaking locks.
      const abortCapCtrl = new AbortController();
      const exclCap = await hibRuntime.video.openCapture(
        { program: hibProg, picture: { alpha: "opaque", matte: "#000000" } },
        abortCapCtrl.signal,
      );
      let bannerForExcl = false;
      const exclShowDeadline = Date.now() + 4_000;
      while (Date.now() < exclShowDeadline) {
        bannerForExcl = await cdp.evaluate(`Boolean(document.querySelector(".studio-hibernated-banner"))`);
        if (bannerForExcl) break;
        await new Promise(r => setTimeout(r, 80));
      }
      assert(bannerForExcl, `delivery.excl-open-capture-abort: expected hibernation banner while exclusive openCapture held`);
      abortCapCtrl.abort(new DOMException("Verify abort release", "AbortError"));
      let bannerAfterAbort = false;
      const exclClearDeadline = Date.now() + 4_000;
      while (Date.now() < exclClearDeadline) {
        bannerAfterAbort = await cdp.evaluate(`!document.querySelector(".studio-hibernated-banner")`);
        if (bannerAfterAbort) break;
        await new Promise(r => setTimeout(r, 80));
      }
      await exclCap.close().catch(() => undefined);
      assert(bannerAfterAbort, `delivery.excl-open-capture-abort: aborting openCapture signal leaked gpu.lease`);

      // Trigger real export while Studio timeline tab is open -> completes cleanly & clears hibernation
      const expHdl = await hibDelivery.start({
        document: "timeline.svml", destination: "exports/del-hib-export.mp4",
        profile: { picture: { width: 320, height: 180, frameRate: { numerator: 30, denominator: 1 }, background: "#000000", quality: "standard", smartRender: false } },
      });
      const expRes = await ctx.awaitDelivery(expHdl, "delivery.hibernation-export", hibDelivery);
      assert(expRes.execution.capture === "webcodecs", `delivery.hibernation-export: expected webcodecs, got ${expRes.execution.capture}`);
      const stillClearAfterExport = await cdp.evaluate(`!document.querySelector(".studio-hibernated-banner")`);
      assert(stillClearAfterExport, `delivery.hibernation-export: hibernation banner remained stuck after export`);
    } finally {
      cdp?.close();
      try { hibBrowser?.kill("SIGKILL"); } catch { /* ignore */ }
      hibDelivery.close();
      await hibLease.close();
      await hibServer.close();
      await hibApp.close();
      await hibRuntime.close();
    }

    // Part B: W6 remote multi-client lease isolation + overlapping ref-count on RemoteBrowserBridge
    const bridge = new RemoteBrowserBridge({ allowLoopbackClients: true });
    const makeClient = (clientId, isLoopback) => {
      const received = [];
      let onMsg;
      let onClose;
      const sock = {
        isOpen: true,
        send(msg) {
          received.push(msg);
          if (msg.type === "gpu.lease" && msg.requestId !== undefined) {
            queueMicrotask(() => onMsg?.({ type: "gpu.lease.ack", requestId: msg.requestId }));
          }
        },
        onMessage(fn) { onMsg = fn; },
        onClose(fn) { onClose = fn; },
        close() { this.isOpen = false; onClose?.(); },
      };
      bridge.handleConnection(sock, new URL("ws://127.0.0.1/api/render-worker"), { isLoopback });
      onMsg({
        type: "hello",
        protocolVersion: RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
        profile: { clientId, hardwareGpu: true, hardwareConcurrency: 8, opfsAvailable: true },
      });
      received.length = 0; // discard welcome
      return { received, close: () => sock.close() };
    };

    try {
      const cLb = makeClient("studio_lb", true);
      const cRemA = makeClient("studio_rem_a", false);
      const cRemB = makeClient("studio_rem_b", false);

      // 1. W6 remote export on remote-a -> ONLY remote-a receives active:true + runningOnClient:true
      const relA1 = await bridge.acquireGpuHibernationLease({
        scope: "client", targetClientId: "studio_rem_a", executingClientId: "studio_rem_a", reason: "w6-export",
      });
      assert(
        cRemA.received.length === 1 && cRemA.received[0].type === "gpu.lease"
        && cRemA.received[0].active === true && cRemA.received[0].runningOnClient === true
        && cLb.received.length === 0 && cRemB.received.length === 0,
        `delivery.w6-lease-remote-a: lb=${cLb.received.length} a=${JSON.stringify(cRemA.received)} b=${cRemB.received.length}`,
      );

      // 2. Overlapping lease on remote-a -> releasing first keeps lease active; releasing second sends active:false
      const relA2 = await bridge.acquireGpuHibernationLease({
        scope: "client", targetClientId: "studio_rem_a", executingClientId: "studio_rem_a", reason: "w6-capture",
      });
      relA1();
      assert(cRemA.received.at(-1)?.active === true, `delivery.w6-overlap: releasing 1 of 2 leases should stay active`);
      relA2();
      assert(cRemA.received.at(-1)?.active === false && cRemB.received.length === 0 && cLb.received.length === 0,
        `delivery.w6-overlap-release: expected active=false only on remote-a`);

      // 3. Loopback export -> ONLY loopback receives active:true + runningOnClient:false; remote clients untouched
      const relLb = await bridge.acquireGpuHibernationLease({ scope: "loopback", reason: "local-export" });
      assert(
        cLb.received.length === 1 && cLb.received[0].active === true && cLb.received[0].runningOnClient === false
        && cRemB.received.length === 0,
        `delivery.w6-lease-loopback: expected only loopback hibernated`,
      );
      relLb();
      assert(cLb.received.at(-1)?.active === false, `delivery.w6-lease-loopback: expected active=false on release`);

      // 4. P0-6 regression guard: clientProfileFor locality lookup + WS disconnect reclaims client lease
      assert(
        bridge.clientProfileFor("studio_lb")?.locality === "loopback"
        && bridge.clientProfileFor("studio_rem_a")?.locality === "remote",
        `delivery.w6-locality: unexpected clientProfileFor results`,
      );
      await bridge.acquireGpuHibernationLease({
        scope: "client", targetClientId: "studio_rem_a", executingClientId: "studio_rem_a", reason: "w6-disconnect-test",
      });
      cRemA.close();
      const cRemAReconnected = makeClient("studio_rem_a", false);
      assert(
        cRemAReconnected.received.length === 0,
        `delivery.w6-disconnect-reclaim: stale client lease survived disconnect (${JSON.stringify(cRemAReconnected.received)})`,
      );

      cLb.close(); cRemAReconnected.close(); cRemB.close();
    } finally {
      bridge.close();
    }

    const wallMs = Math.round(performance.now() - t0);
    console.log(`  PASS delivery.gpu-hibernation-lease-arbitration | liveStudio(ack=${ackMs}ms,banner=ok,bgCap=ok,abortRel=ok,export=ok) + w6RemoteIsolation(ok) | ${(wallMs / 1000).toFixed(2)}s`);
    ctx.recordResult("delivery.gpu-hibernation-lease-arbitration", wallMs, { frames: 60, capture: "lease+webcodecs" });
  }
}
