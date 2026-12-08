const { ipcRenderer, sharedTexture, contextBridge } = require("electron");

let encoder, options, canvas, context, failure, draining, finishing = false;
let nextOrdinal = 0, accepted = 0, encoded = 0, pendingBytes = 0, queuedBytes = 0;
const frames = new Map(), output = new Set(), capacity = new Set();
let outputBatch = [], outputBatchBytes = 0;
const submitted = new Map();
const timing = { tokenReadMs: 0, capacityWaitMs: 0, blitMs: 0, outputCapacityWaitMs: 0,
  outputSubmitMs: 0, encoderOutputLatencySumMs: 0, outputIpcSumMs: 0, flushMs: 0 };
let outputBatchCount = 0, outputBytes = 0, maxEncodeQueueSize = 0, maxPendingBytes = 0, maxQueuedBytes = 0;
let firstOutputSubmittedAt, lastOutputProducedAt;
const OUTPUT_BATCH_FRAMES = 8, OUTPUT_BATCH_BYTES = 1024 * 1024;
const notify = () => { for (const wake of capacity) wake(); capacity.clear(); };
function check() { if (failure) throw failure; }
function closeFrame(frame) { if (frame instanceof VideoFrame) frame.close(); }
function timestampAt(ordinal) { return Math.round(ordinal * 1e6 / options.fps); }
function fail(error, acceleration = false) {
  if (failure) return;
  failure = error instanceof Error ? error : new Error(String(error));
  for (const frame of frames.values()) closeFrame(frame);
  queuedBytes -= frames.size * (options?.frameBytes ?? 0);
  frames.clear(); notify();
  if (encoder?.state === "configured") encoder.close();
  ipcRenderer.send("hypit-capture-error", acceleration === true ? failure.message : String(failure.stack ?? failure), acceleration);
}
function flushOutput() {
  if (outputBatch.length === 0 || failure) return;
  const batch = outputBatch;
  const bytes = outputBatchBytes;
  outputBatch = []; outputBatchBytes = 0;
  outputBatchCount++;
  const started = performance.now();
  const sent = ipcRenderer.invoke("hypit-output-batch", batch).catch(fail).finally(() => {
    timing.outputIpcSumMs += performance.now() - started;
    pendingBytes -= bytes; output.delete(sent); notify();
  });
  output.add(sent);
}
async function waitForCapacity(ready) {
  while (!ready()) { check(); await new Promise(resolve => capacity.add(resolve)); }
  check();
}
function canAccept(ordinal) {
  const bytes = options.frameBytes;
  const used = queuedBytes + pendingBytes;
  if (ordinal === nextOrdinal) return used === 0 || used + bytes <= options.maxPendingBytes;
  return used + bytes * 2 <= options.maxPendingBytes;
}
async function reserve(ordinal) {
  while (!canAccept(ordinal)) { check(); await new Promise(resolve => capacity.add(resolve)); }
  check(); queuedBytes += options.frameBytes;
}
function queueOutput(bytes, timestamp) {
  pendingBytes += bytes.byteLength; outputBytes += bytes.byteLength;
  maxPendingBytes = Math.max(maxPendingBytes, pendingBytes);
  outputBatch.push({ bytes, timestamp });
  outputBatchBytes += bytes.byteLength;
  if (outputBatch.length >= OUTPUT_BATCH_FRAMES || outputBatchBytes >= OUTPUT_BATCH_BYTES
    || pendingBytes >= options.maxPendingBytes) flushOutput();
}
function drain() {
  if (draining || failure) return;
  draining = (async () => {
    while (frames.has(nextOrdinal)) {
      const capacityStarted = performance.now();
      await waitForCapacity(() => encoder.encodeQueueSize < options.encodeCapacity
        && pendingBytes < options.maxPendingBytes);
      timing.outputCapacityWaitMs += performance.now() - capacityStarted;
      const frame = frames.get(nextOrdinal);
      frames.delete(nextOrdinal); queuedBytes -= options.frameBytes;
      const outputStarted = performance.now();
      firstOutputSubmittedAt ??= outputStarted;
      try {
        submitted.set(frame.timestamp, outputStarted);
        encoder.encode(frame, { keyFrame: nextOrdinal % Math.max(1, Math.round(options.fps * 2)) === 0 });
        maxEncodeQueueSize = Math.max(maxEncodeQueueSize, encoder.encodeQueueSize);
      } catch (error) {
        fail(error, true);
        return;
      } finally { frame.close(); }
      timing.outputSubmitMs += performance.now() - outputStarted;
      nextOrdinal++; notify();
    }
  })().catch(fail).finally(() => {
    draining = undefined;
    if (!failure && frames.has(nextOrdinal)) drain();
  });
}

ipcRenderer.on("hypit-configure", async (_event, input) => {
  try {
    if (options) throw Error("GPU encoder was configured twice");
    const sdr = input.picture?.colorPrimaries === "bt709" && input.picture?.colorTransfer === "bt709"
      && input.picture?.colorMatrix === "bt709" && input.picture?.colorRange === "limited"
      && input.picture?.bitDepth === 8 && input.picture?.alpha?.mode === "opaque";
    if (!sdr) throw Error("GPU encoder received an unsupported picture requirement");
    options = { ...input, frameBytes: input.width * input.height * 4 };
    options.encodeCapacity = Math.max(1, Math.min(8, Math.floor(input.maxPendingBytes / options.frameBytes)));
    const pixels = input.width * input.height;
    const isWindows = process.platform === "win32";
    const codecCandidates = pixels <= 1920 * 1080
      ? (input.fps <= 30.5
        ? ["avc1.640028", "avc1.64002a", "avc1.640032", "avc1.640034", "avc1.4d4028", "avc1.42e028"]
        : ["avc1.64002a", "avc1.640032", "avc1.640034", "avc1.4d402a"])
      : ["avc1.640033", "avc1.640034", "avc1.640032", "avc1.4d4033"];
    // Windows MediaFoundation/NVENC encoders frequently emit B-frames in "quality" mode,
    // which violates display-order Annex-B output; prefer "realtime" on Windows first.
    const latencyModes = isWindows ? ["realtime", "quality"] : ["quality", "realtime"];
    let config;
    for (const latencyMode of latencyModes) {
      for (const codec of codecCandidates) {
        const candidate = { codec, width: input.width, height: input.height, bitrate: input.bitrate,
          framerate: input.fps, latencyMode, hardwareAcceleration: "prefer-hardware", avc: { format: "annexb" } };
        if ((await VideoEncoder.isConfigSupported(candidate)).supported) {
          config = candidate;
          break;
        }
      }
      if (config) break;
    }
    if (!config)
      throw Error("The selected Electron/GPU does not support the requested H.264 encoding configuration");
    canvas = new OffscreenCanvas(input.width, input.height);
    context = canvas.getContext("2d", { alpha: false, colorSpace: "srgb" });
    if (!context) throw Error("GPU encoder canvas is unavailable");
    context.imageSmoothingEnabled = false;
    encoder = new VideoEncoder({ error: error => fail(error, true), output(chunk) {
      if (failure) return;
      if (chunk.timestamp !== timestampAt(encoded)) {
        fail(new Error("WebCodecs returned H.264 frames out of presentation order."), true);
        return;
      }
      encoded++;
      lastOutputProducedAt = performance.now();
      const submittedAt = submitted.get(chunk.timestamp);
      if (submittedAt !== undefined) {
        timing.encoderOutputLatencySumMs += performance.now() - submittedAt;
        submitted.delete(chunk.timestamp);
      }
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes); queueOutput(bytes, chunk.timestamp);
    } });
    encoder.addEventListener("dequeue", notify);
    encoder.configure(config);
    ipcRenderer.send("hypit-configured");
  } catch (error) { fail(error, true); }
});

sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: imported }, request) => {
  let source, frame, reserved = false;
  try {
    check();
    if (!options || finishing) throw Error("GPU frame arrived outside an active export");
    if (!Number.isSafeInteger(request.ordinal) || request.ordinal < nextOrdinal
      || request.ordinal >= options.frameCount || frames.has(request.ordinal))
      throw Error("GPU capture delivered an unexpected output ordinal");
    source = imported.getVideoFrame();
    if (!["BGRA", "BGRX", "RGBA", "RGBX"].includes(source.format))
      throw Error(`Unsupported shared texture pixel format: ${String(source.format)}`);
    if (source.displayWidth !== Math.max(options.width, options.markerWidth)
      || source.displayHeight !== options.height + options.markerHeight) {
      ipcRenderer.send("hypit-observed", request.token, false); return;
    }
    const tokenStarted = performance.now();
    const rect = { x: 0, y: options.height, width: options.markerWidth, height: options.markerHeight };
    const bytes = new Uint8Array(source.allocationSize({ rect }));
    const [plane] = await source.copyTo(bytes, { rect });
    let token = 0, valid = true;
    for (let bit = 0; bit < 32; bit++) {
      const x = bit * 4;
      const top = bytes[plane.offset + x], bottom = bytes[plane.offset + plane.stride + x];
      if (top > 224 && bottom < 32) token += 2 ** bit;
      else if (!(top < 32 && bottom > 224)) valid = false;
    }
    timing.tokenReadMs += performance.now() - tokenStarted;
    if (!valid || token !== request.token) { ipcRenderer.send("hypit-observed", request.token, false); return; }
    const capacityStarted = performance.now();
    await reserve(request.ordinal); reserved = true; check();
    timing.capacityWaitMs += performance.now() - capacityStarted;
    maxQueuedBytes = Math.max(maxQueuedBytes, queuedBytes);
    const blitStarted = performance.now();
    context.drawImage(source, 0, 0, options.width, options.height, 0, 0, options.width, options.height);
    const timestamp = timestampAt(request.ordinal);
    const end = timestampAt(request.ordinal + 1);
    frame = new VideoFrame(canvas, { timestamp, duration: end - timestamp, alpha: "discard" });
    timing.blitMs += performance.now() - blitStarted;
    frames.set(request.ordinal, frame); frame = undefined;
    reserved = false; accepted++;
    drain();
    ipcRenderer.send("hypit-observed", request.token, true);
  } catch (error) { fail(error); }
  finally {
    if (reserved) { queuedBytes -= options.frameBytes; notify(); }
    closeFrame(frame); source?.close(); imported.release();
  }
});

contextBridge.exposeInMainWorld("__hypitFinishOutput", async () => {
  check(); finishing = true;
  while (draining) await draining;
  check();
  if (frames.size || accepted !== options.frameCount || nextOrdinal !== options.frameCount)
    throw Error("GPU encoder did not receive every output frame");
  const flushStarted = performance.now();
  try { await encoder.flush(); }
  catch (error) { fail(error, true); }
  check();
  if (encoded !== options.frameCount) fail(new Error(`WebCodecs encoded ${encoded} of ${options.frameCount} frames.`), true);
  check();
  timing.flushMs += performance.now() - flushStarted;
  flushOutput(); await Promise.all(output); check();
  if (encoder?.state === "configured") encoder.close();
  return { accepted: nextOrdinal, stats: { ...timing, outputBatchCount, outputBytes,
    maxEncodeQueueSize, maxPendingBytes, maxQueuedBytes,
    outputSpanMs: firstOutputSubmittedAt === undefined || lastOutputProducedAt === undefined
      ? 0 : lastOutputProducedAt - firstOutputSubmittedAt } };
});
window.addEventListener("pagehide", () => {
  for (const frame of frames.values()) closeFrame(frame);
  frames.clear();
  if (encoder?.state === "configured") encoder.close();
});
window.addEventListener("DOMContentLoaded", () => ipcRenderer.send("hypit-encoder-ready"));
