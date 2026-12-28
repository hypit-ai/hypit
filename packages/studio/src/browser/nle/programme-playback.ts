import {
  audioTrackCriticalSamplesInRange,
  evaluateAudioAutomationTrack,
  type AudioAutomationTrack,
} from "@hypit/picture-program/audio";
import { rational, type Rational } from "@hypit/temporal/algebra";
import { programmeAudioFrames } from "@hypit/nle/session/shared";
import { nleT } from "./i18n.js";

/** Realtime keeps the media clock with audio; render-locked presents every frame in order (muted). */
export type ProgrammePlaybackMode = "realtime" | "render-locked";

type ProgrammePlaybackInput = {
  readonly document: string;
  readonly start: number;
  readonly end: number;
  readonly fps: number;
  readonly mode: ProgrammePlaybackMode;
  readonly audio: { readonly context: AudioContext; readonly output: GainNode } | undefined;
  readonly present: (frame: number, advancing: boolean) => void | Promise<void>;
  readonly finish: () => void;
  readonly fail: (error: unknown) => void;
};

type WebAudioCue = {
  readonly url: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly sourceOffsetSec: number;
  readonly playbackRate: number;
  readonly gain: number;
  readonly gainTracks?: readonly AudioAutomationTrack[];
  readonly pan?: number;
  readonly panTrack?: AudioAutomationTrack;
};

function scheduleAutomationParam(
  param: AudioParam,
  sampleRate: number,
  clipStartSec: number,
  durationSec: number,
  when: number,
  tracks: readonly AudioAutomationTrack[],
  evaluateAt: (tRat: Rational) => number,
): void {
  const rate = Math.max(1, Math.round(sampleRate));
  const rateBig = BigInt(rate);
  const startSample = Math.max(0, Math.round(clipStartSec * rate));
  const endSample = Math.max(startSample + 1, Math.round((clipStartSec + durationSec) * rate));
  const splitSamples: number[] = [];
  let dense = false;
  for (const track of tracks) {
    const crit = audioTrackCriticalSamplesInRange(track, startSample, endSample, rate);
    if (crit.dense) {
      dense = true;
      break;
    }
    for (const s of crit.samples) {
      if (s > startSample && s < endSample) splitSamples.push(s);
    }
  }
  const evalSample = (s: number): number => evaluateAt(rational(BigInt(s), rateBig));
  if (dense) {
    const count = Math.max(2, Math.min(8192, endSample - startSample + 1));
    const curve = new Float32Array(new ArrayBuffer(count * 4));
    for (let i = 0; i < count; i += 1) {
      const s = startSample + Math.round(((endSample - startSample) * i) / (count - 1));
      curve[i] = evalSample(s);
    }
    param.setValueCurveAtTime(curve, when, Math.max(1 / rate, durationSec));
    return;
  }
  splitSamples.sort((a, b) => a - b);
  const cuts: number[] = [startSample];
  for (const s of splitSamples) {
    if (s > cuts[cuts.length - 1]!) cuts.push(s);
  }
  if (cuts[cuts.length - 1]! < endSample) cuts.push(endSample);
  // Web Audio API forbids any AudioParam event at the exact start/end or inside a
  // `setValueCurveAtTime` interval. Track the end of the last scheduled event and separate
  // adjacent curve/step events strictly so `NotSupportedError` can never be thrown.
  const EPS_SEC = 1e-6;
  let lastEventEnd = -Infinity;
  let lastWasCurve = false;
  for (let idx = 0; idx < cuts.length - 1; idx += 1) {
    const s0 = cuts[idx]!;
    const s1 = cuts[idx + 1]!;
    const rawStart = when + (s0 - startSample) / rate;
    const minStart = lastWasCurve ? lastEventEnd + EPS_SEC : lastEventEnd;
    const segStartTime = Math.max(minStart, rawStart);
    // Stop 1 sample before the next discontinuity so a `hold` step snaps cleanly without curve smear.
    const nextIsCut = idx + 1 < cuts.length - 1;
    const sEnd = nextIsCut ? Math.max(s0, s1 - 1) : s1;
    const targetEndTime = when + (sEnd - startSample) / rate;
    const segDur = targetEndTime - segStartTime;
    if (segDur <= 1 / rate) {
      param.setValueAtTime(evalSample(s0), segStartTime);
      lastEventEnd = segStartTime;
      lastWasCurve = false;
    } else {
      const count = Math.max(2, Math.min(2048, Math.ceil(segDur * 60) + 1));
      const curve = new Float32Array(new ArrayBuffer(count * 4));
      for (let i = 0; i < count; i += 1) {
        const s = s0 + Math.round(((sEnd - s0) * i) / (count - 1));
        curve[i] = evalSample(s);
      }
      param.setValueCurveAtTime(curve, segStartTime, segDur);
      lastEventEnd = segStartTime + segDur;
      lastWasCurve = true;
    }
    if (nextIsCut && idx + 1 === cuts.length - 1) {
      const stepTime = Math.max(lastEventEnd + EPS_SEC, when + (s1 - startSample) / rate);
      param.setValueAtTime(evalSample(s1), stepTime);
      lastEventEnd = stepTime;
      lastWasCurve = false;
    }
  }
}

type AudioPlanResponse =
  | { readonly kind: "silent" }
  | { readonly kind: "webaudio"; readonly durationSec: number; readonly cues: readonly WebAudioCue[] }
  | { readonly kind: "server-wav" };

export function playProgramme(input: ProgrammePlaybackInput): () => void {
  return input.mode === "render-locked" ? playLocked(input) : playRealtime(input);
}

function clearAudioNodes(sources: Set<AudioBufferSourceNode>, nodes: Set<AudioNode>): void {
  for (const source of sources) {
    source.onended = null;
    try { source.stop(); } catch { /* ignore */ }
    source.disconnect();
  }
  for (const node of nodes) node.disconnect();
  sources.clear();
  nodes.clear();
}

function scheduleWebAudioMixNodes(input: {
  readonly context: AudioContext;
  readonly output: GainNode;
  readonly documentUrl: URL;
  readonly cues: readonly WebAudioCue[];
  readonly buffers: ReadonlyMap<string, AudioBuffer>;
  readonly startSec: number;
  readonly endSec: number;
  readonly anchorTime: number;
  readonly sources: Set<AudioBufferSourceNode>;
  readonly nodes: Set<AudioNode>;
}): void {
  const { context, output, documentUrl, cues, buffers, startSec, endSec, anchorTime, sources, nodes } = input;
  for (const cue of cues) {
    if (cue.endSec <= startSec || cue.startSec >= endSec) continue;
    const resolvedUrl = new URL(cue.url, documentUrl).href;
    const buffer = buffers.get(resolvedUrl);
    if (buffer === undefined) continue;
    const clipStart = Math.max(startSec, cue.startSec);
    const clipEnd = Math.min(endSec, cue.endSec);
    if (clipEnd <= clipStart) continue;
    const sourceOffset = cue.sourceOffsetSec + (clipStart - cue.startSec) * cue.playbackRate;
    if (sourceOffset >= buffer.duration) continue;
    const timelineDuration = clipEnd - clipStart;
    const maxPlayableSourceDur = Math.max(0, buffer.duration - sourceOffset);
    const requestedSourceDur = timelineDuration * cue.playbackRate;
    const actualSourceDur = Math.min(maxPlayableSourceDur, requestedSourceDur);
    if (actualSourceDur <= 0.001) continue;

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = cue.playbackRate;
    const gainNode = context.createGain();
    // Match Host FFmpeg stereo pan law: explicitly upmix mono sources to stereo before StereoPannerNode
    // so mono pan operates in stereo balance mode rather than WebAudio's mono constant-power -3dB/+3dB curve.
    gainNode.channelCount = 2;
    gainNode.channelCountMode = "explicit";
    const when = anchorTime + (clipStart - startSec);
    const actualTimelineDur = actualSourceDur / cue.playbackRate;
    if (cue.gainTracks !== undefined && cue.gainTracks.length > 0 && actualTimelineDur > 1e-4) {
      scheduleAutomationParam(gainNode.gain, context.sampleRate, clipStart, actualTimelineDur, when, cue.gainTracks, tRat => {
        let value = cue.gain;
        for (const track of cue.gainTracks!) {
          value *= Math.max(0, evaluateAudioAutomationTrack(track, tRat));
        }
        return value;
      });
    } else {
      gainNode.gain.value = cue.gain;
    }
    source.connect(gainNode);
    let panNode: StereoPannerNode | undefined;
    if (cue.panTrack !== undefined || (cue.pan !== undefined && cue.pan !== 0)) {
      panNode = context.createStereoPanner();
      if (cue.panTrack !== undefined && actualTimelineDur > 1e-4) {
        scheduleAutomationParam(panNode.pan, context.sampleRate, clipStart, actualTimelineDur, when, [cue.panTrack], tRat =>
          Math.max(-1, Math.min(1, evaluateAudioAutomationTrack(cue.panTrack!, tRat))),
        );
      } else {
        panNode.pan.value = Math.max(-1, Math.min(1, cue.pan ?? 0));
      }
      gainNode.connect(panNode);
      panNode.connect(output);
      nodes.add(panNode);
    } else {
      gainNode.connect(output);
    }
    source.onended = () => {
      sources.delete(source);
      nodes.delete(gainNode);
      source.disconnect();
      gainNode.disconnect();
      if (panNode !== undefined) {
        nodes.delete(panNode);
        panNode.disconnect();
      }
    };
    source.start(when, sourceOffset, actualSourceDur);
    sources.add(source);
    nodes.add(gainNode);
  }
}

function waitUntilClock(
  targetTimeSec: number,
  clockNow: () => number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener("abort", finish);
      resolve();
    };
    if (signal.aborted) { resolve(); return; }
    signal.addEventListener("abort", finish, { once: true });
    const step = () => {
      timer = undefined;
      if (signal.aborted) { finish(); return; }
      const remainingMs = (targetTimeSec - clockNow()) * 1000;
      if (remainingMs <= 0.5) { finish(); return; }
      timer = setTimeout(step, Math.max(1, Math.min(remainingMs - 1, 16)));
    };
    step();
  });
}

/**
 * Render-locked presentation (muted):
 * - Presents every frame in order without dropping frames.
 * - Caps presentation rate to never exceed the project FPS (`1 / fps` per frame).
 * - Does not play audio because audio cannot stay continuous when rendering slower than real time.
 */
function playLocked(input: ProgrammePlaybackInput): () => void {
  const { start, end, fps } = input;
  const frameDurationSec = fps > 0 ? 1 / fps : 0;
  const controller = new AbortController();
  const clockNow = () => performance.now() / 1000;

  void (async () => {
    for (let frame = start; frame < end; frame += 1) {
      if (controller.signal.aborted) return;
      const frameStart = clockNow();
      await input.present(frame, true);
      if (controller.signal.aborted) return;
      if (frameDurationSec > 0 && frame + 1 < end) {
        const deadline = frameStart + frameDurationSec;
        if (clockNow() < deadline) {
          await waitUntilClock(deadline, clockNow, controller.signal);
          if (controller.signal.aborted) return;
        }
      }
    }
    input.finish();
  })().catch(error => {
    if (!controller.signal.aborted) input.fail(error);
  });

  return () => controller.abort();
}

/** Bounded LRU of audio plans keyed by plan URL (generation-scoped) so Play starts without re-fetching plan.json. */
const audioPlanCache = new Map<string, AudioPlanResponse>();
const audioPlanCacheLimit = 16;
const inFlightAudioPlans = new Map<string, Promise<AudioPlanResponse>>();

/** Bounded LRU of decoded programme audio chunks keyed by aligned chunk URL so pause/resume hits RAM with zero FFmpeg latency. */
const audioChunkCache = new Map<string, AudioBuffer | "silent">();
const audioChunkCacheLimit = 24;
const inFlightAudioChunks = new Map<string, Promise<AudioBuffer | "silent">>();

/** Bounded LRU of decoded media source AudioBuffers for zero-FFmpeg real-time WebAudio mixing. */
const decodedMediaAudioCache = new Map<string, AudioBuffer>();
const decodedMediaAudioLimit = 24;
const inFlightMediaAudio = new Map<string, Promise<AudioBuffer>>();

function readLru<T>(cache: Map<string, T>, key: string): T | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function writeLru<T>(cache: Map<string, T>, limit: number, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

function fetchAudioPlan(documentUrl: URL, signal?: AbortSignal): Promise<AudioPlanResponse> {
  const planUrl = new URL("audio/plan.json", documentUrl);
  const cached = readLru(audioPlanCache, planUrl.href);
  if (cached !== undefined) return Promise.resolve(cached);
  let pending = inFlightAudioPlans.get(planUrl.href);
  if (pending === undefined) {
    pending = (async (): Promise<AudioPlanResponse> => {
      const response = await fetch(planUrl);
      if (!response.ok) return { kind: "server-wav" };
      const plan = await response.json() as AudioPlanResponse;
      writeLru(audioPlanCache, audioPlanCacheLimit, planUrl.href, plan);
      return plan;
    })().finally(() => { inFlightAudioPlans.delete(planUrl.href); });
    inFlightAudioPlans.set(planUrl.href, pending);
  }
  return awaitWithAbort(pending, signal);
}

function fetchAudioChunk(
  context: AudioContext,
  chunkUrl: URL,
  signal?: AbortSignal,
): Promise<AudioBuffer | "silent"> {
  const cached = readLru(audioChunkCache, chunkUrl.href);
  if (cached !== undefined) return Promise.resolve(cached);
  let pending = inFlightAudioChunks.get(chunkUrl.href);
  if (pending === undefined) {
    pending = (async (): Promise<AudioBuffer | "silent"> => {
      const response = await fetch(chunkUrl);
      if (response.status === 204) {
        writeLru(audioChunkCache, audioChunkCacheLimit, chunkUrl.href, "silent");
        return "silent";
      }
      if (!response.ok) {
        const issue = await response.json().catch(() => undefined);
        throw new Error(typeof issue?.error === "string" ? issue.error : nleT("error.audioPrepFailed"));
      }
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      writeLru(audioChunkCache, audioChunkCacheLimit, chunkUrl.href, buffer);
      return buffer;
    })().finally(() => { inFlightAudioChunks.delete(chunkUrl.href); });
    inFlightAudioChunks.set(chunkUrl.href, pending);
  }
  return awaitWithAbort(pending, signal);
}

/**
 * Speculative paused prewarm for a server-rendered audio chunk.
 * Tags the request with `?prewarm=1` so the backend single-owner policy can serve
 * existing disk/active cache immediately (`200`) or defer (`202`) when idle prerendering
 * is disabled, without polluting the canonical chunk cache or blocking active playback.
 */
async function prewarmAudioChunk(
  context: AudioContext,
  chunkUrl: URL,
  signal?: AbortSignal,
): Promise<AudioBuffer | "silent" | undefined> {
  const cached = readLru(audioChunkCache, chunkUrl.href);
  if (cached !== undefined) return cached;
  const active = inFlightAudioChunks.get(chunkUrl.href);
  if (active !== undefined) return await awaitWithAbort(active, signal);
  const prewarmUrl = new URL(chunkUrl.href);
  prewarmUrl.searchParams.set("prewarm", "1");
  const response = await fetch(prewarmUrl, signal === undefined ? undefined : { signal });
  if (response.status === 202) return undefined;
  if (response.status === 204) {
    writeLru(audioChunkCache, audioChunkCacheLimit, chunkUrl.href, "silent");
    return "silent";
  }
  if (!response.ok) return undefined;
  const buffer = await context.decodeAudioData(await response.arrayBuffer());
  writeLru(audioChunkCache, audioChunkCacheLimit, chunkUrl.href, buffer);
  return buffer;
}

function decodeMediaAudio(
  context: AudioContext,
  url: string,
  signal?: AbortSignal,
): Promise<AudioBuffer> {
  const cached = readLru(decodedMediaAudioCache, url);
  if (cached !== undefined) return Promise.resolve(cached);
  let pending = inFlightMediaAudio.get(url);
  if (pending === undefined) {
    pending = (async (): Promise<AudioBuffer> => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Audio asset fetch failed (${response.status}).`);
      const bytes = await response.arrayBuffer();
      const decoded = await context.decodeAudioData(bytes);
      writeLru(decodedMediaAudioCache, decodedMediaAudioLimit, url, decoded);
      return decoded;
    })().finally(() => { inFlightMediaAudio.delete(url); });
    inFlightMediaAudio.set(url, pending);
  }
  return awaitWithAbort(pending, signal);
}

/**
 * Idle pre-warm for the current playhead position so pressing Play starts immediately from RAM
 * across both WebAudio and server-rendered WAV paths.
 */
export async function prewarmProgrammeAudio(input: {
  readonly document: string;
  readonly frame: number;
  readonly end: number;
  readonly fps: number;
  readonly getAudioContext: () => AudioContext | undefined;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { frame, end, fps, getAudioContext, signal } = input;
  if (!(fps > 0) || frame < 0 || frame >= end) return;
  const documentUrl = new URL(input.document, location.href);
  const plan = await fetchAudioPlan(documentUrl, signal);
  if (signal?.aborted || plan.kind === "silent") return;
  const context = getAudioContext();
  if (context === undefined) return;
  if (plan.kind === "webaudio") {
    const startSec = frame / fps;
    const warmUntilSec = Math.min(end / fps, startSec + 8);
    const urls = [...new Set(plan.cues
      .filter(cue => cue.endSec > startSec && cue.startSec < warmUntilSec)
      .map(cue => new URL(cue.url, documentUrl).href))];
    await Promise.allSettled(urls.map(url => decodeMediaAudio(context, url, signal)));
    return;
  }
  const interval = programmeAudioFrames(fps);
  const chunkStart = Math.floor(frame / interval) * interval;
  const chunkUrl = new URL(`audio/${chunkStart}.wav`, documentUrl);
  const first = await prewarmAudioChunk(context, chunkUrl, signal).catch(() => undefined);
  if (signal?.aborted || first === "silent" || first === undefined) return;
  const nextChunkStart = chunkStart + interval;
  if (nextChunkStart < end && nextChunkStart - frame <= Math.ceil(fps)) {
    const nextUrl = new URL(`audio/${nextChunkStart}.wav`, documentUrl);
    await prewarmAudioChunk(context, nextUrl, signal).catch(() => undefined);
  }
}

/**
 * Realtime playback:
 * 1. Fetches lightweight `audio/plan.json` (<1ms).
 * 2. For standard multi-track audio timelines, mixes directly in the browser via WebAudio
 *    (ZERO FFmpeg spawns, instant start, sample-accurate A/V clock).
 * 3. For timelines with custom FFmpeg Audio DSP filters or unsupported browser audio codecs,
 *    transparently falls back to cached server WAV chunks (`audio/${frame}.wav`).
 */
function playRealtime(input: ProgrammePlaybackInput): () => void {
  const { audio, start, end, fps } = input;
  const interval = programmeAudioFrames(fps);
  const documentUrl = new URL(input.document, location.href);
  const controller = new AbortController();
  const sources = new Set<AudioBufferSourceNode>();
  const nodes = new Set<AudioNode>();
  let animation = 0;
  let lastFrame = start;

  const stop = () => {
    controller.abort();
    cancelAnimationFrame(animation);
    clearAudioNodes(sources, nodes);
  };

  // Track speaker-aligned AudioContext output timestamps (`getOutputTimestamp()`) interpolated
  // against `performance.now()` so rAF video pacing matches physical speaker audio without
  // render-quantum stair-stepping or output-latency A/V lead, and track display vsync cadence
  // so 30fps locks cleanly to 2:2 (60Hz) / 4:4 (120Hz) without 50ms/17ms judder.
  const createClockPacer = () => {
    let lastRafMs = 0;
    let vsyncSec = 1 / 60;
    let estimatedLatencySec: number | undefined;
    return {
      updateVsync(rafNowMs: number): number {
        if (lastRafMs > 0) {
          const dtSec = (rafNowMs - lastRafMs) / 1000;
          if (dtSec >= 0.004 && dtSec <= 0.025) {
            vsyncSec = vsyncSec * 0.8 + dtSec * 0.2;
          }
        }
        lastRafMs = rafNowMs;
        // Lead by half a display vsync (capped below half a video frame) so a video frame boundary
        // landing 1-2ms after a vsync never slips to the next vsync (eliminating 3:1 / 50ms-17ms judder).
        return Math.min(0.45 / Math.max(1, fps), vsyncSec * 0.5);
      },
      sampleAudio(context: AudioContext, perfNowMs: number): number {
        const rawCurrent = context.currentTime;
        if (typeof context.getOutputTimestamp === "function") {
          const ts = context.getOutputTimestamp();
          if (
            typeof ts.contextTime === "number"
            && typeof ts.performanceTime === "number"
            && Number.isFinite(ts.contextTime)
            && Number.isFinite(ts.performanceTime)
            && ts.performanceTime > 0
          ) {
            // `ts.contextTime` is the audio contextTime exiting the speaker at `ts.performanceTime`
            // (trailing `context.currentTime` by hardware output latency). Extrapolating with
            // `perfNowMs` gives continuous speaker-aligned time for lip-synced video presentation.
            const speakerNow = ts.contextTime + (perfNowMs - ts.performanceTime) / 1000;
            const measuredLatency = rawCurrent - speakerNow;
            if (Number.isFinite(measuredLatency) && measuredLatency >= -0.02 && measuredLatency <= 0.5) {
              estimatedLatencySec = estimatedLatencySec === undefined
                ? Math.max(0, measuredLatency)
                : estimatedLatencySec * 0.95 + Math.max(0, measuredLatency) * 0.05;
              return speakerNow;
            }
          }
        }
        if (estimatedLatencySec === undefined) {
          const base = typeof context.baseLatency === "number" && Number.isFinite(context.baseLatency) ? context.baseLatency : 0;
          const out = typeof context.outputLatency === "number" && Number.isFinite(context.outputLatency) ? context.outputLatency : 0;
          estimatedLatencySec = Math.max(0, Math.min(0.5, base + out));
        }
        return Math.max(0, rawCurrent - estimatedLatencySec);
      },
    };
  };

  const ensureAudioRunning = async (context: AudioContext): Promise<boolean> => {
    if (context.state === "running") return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        context.resume().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 250);
          controller.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return (context.state as AudioContextState) === "running";
  };

  const runSilentClock = () => {
    const pacer = createClockPacer();
    const anchorTime = performance.now() / 1000;
    const tick = (rafNowMs: number) => {
      if (controller.signal.aborted) return;
      const leadSec = pacer.updateVsync(rafNowMs);
      const frame = start + Math.floor((performance.now() / 1000 - anchorTime + leadSec) * fps);
      if (frame >= end) {
        stop();
        input.finish();
        return;
      }
      const target = Math.max(lastFrame, Math.min(end - 1, frame));
      if (target !== lastFrame) {
        lastFrame = target;
        input.present(target, true);
      }
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
  };

  const runServerWavLoop = () => {
    let loading = false;
    let available = start;
    let queuedThrough = 0;
    let anchor: { frame: number; time: number } | undefined;

    const scheduleBuffer = (frame: number, chunkStart: number, buffer: AudioBuffer) => {
      if (audio === undefined) return;
      const { context, output } = audio;
      const now = context.currentTime;
      const offsetSec = Math.max(0, (frame - chunkStart) / fps);
      const remainingSec = Math.max(0, buffer.duration - offsetSec);
      if (anchor === undefined || queuedThrough <= now) {
        queuedThrough = now + 0.005;
        anchor = { frame, time: queuedThrough };
      }
      if (remainingSec > 1e-4) {
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(output);
        source.onended = () => { sources.delete(source); source.disconnect(); };
        source.start(queuedThrough, offsetSec);
        sources.add(source);
        queuedThrough += remainingSec;
      }
      available = Math.min(end, chunkStart + interval);
    };

    const scheduleSilentChunk = (frame: number, chunkStart: number) => {
      if (audio === undefined) return;
      const now = audio.context.currentTime;
      const chunkEnd = Math.min(end, chunkStart + interval);
      const durationSec = Math.max(0, (chunkEnd - frame) / fps);
      if (anchor === undefined || queuedThrough <= now) {
        queuedThrough = now + 0.005;
        anchor = { frame, time: queuedThrough };
      }
      queuedThrough += durationSec;
      available = chunkEnd;
    };

    const enqueue = async (frame: number) => {
      loading = true;
      try {
        if (audio === undefined) throw new Error(nleT("error.audioBrowserUnsupported"));
        const chunkStart = Math.floor(frame / interval) * interval;
        const chunkUrl = new URL(`audio/${chunkStart}.wav`, documentUrl);
        const result = await fetchAudioChunk(audio.context, chunkUrl, controller.signal);
        controller.signal.throwIfAborted();
        const { context } = audio;
        const audioRunning = await ensureAudioRunning(context);
        controller.signal.throwIfAborted();
        if (!audioRunning) {
          cancelAnimationFrame(animation);
          clearAudioNodes(sources, nodes);
          runSilentClock();
          return;
        }
        if (result === "silent") {
          scheduleSilentChunk(frame, chunkStart);
          return;
        }
        scheduleBuffer(frame, chunkStart, result);
      } catch (error) {
        if (!controller.signal.aborted) {
          stop();
          input.fail(error);
        }
      } finally { loading = false; }
    };

    // Synchronous fast-path when the chunk is already decoded in RAM and AudioContext is running.
    if (audio !== undefined && audio.context.state === "running") {
      const chunkStart = Math.floor(available / interval) * interval;
      const chunkUrl = new URL(`audio/${chunkStart}.wav`, documentUrl);
      const cached = readLru(audioChunkCache, chunkUrl.href);
      if (cached === "silent") {
        scheduleSilentChunk(available, chunkStart);
      } else if (cached !== undefined) {
        scheduleBuffer(available, chunkStart, cached);
      }
    }

    const pacer = createClockPacer();
    const tick = (rafNowMs: number) => {
      if (controller.signal.aborted) return;
      const perfNowMs = performance.now();
      const leadSec = pacer.updateVsync(rafNowMs);
      const rawAudioNow = audio?.context.currentTime ?? 0;
      const now = audio === undefined ? 0 : pacer.sampleAudio(audio.context, perfNowMs);
      if (!loading && available < end && queuedThrough - rawAudioNow <= interval / fps) void enqueue(available);
      if (anchor !== undefined && now >= anchor.time) {
        const frame = anchor.frame + Math.floor((now - anchor.time + leadSec) * fps);
        if (available === end && (frame >= end || now >= queuedThrough)) {
          stop();
          input.finish();
          return;
        }
        if (now < queuedThrough) {
          const target = Math.max(lastFrame, Math.min(available - 1, frame));
          if (target !== lastFrame) {
            lastFrame = target;
            input.present(target, true);
          }
        }
      }
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
  };

  const runWebAudioMix = (cues: readonly WebAudioCue[]) => {
    if (audio === undefined) {
      runSilentClock();
      return;
    }
    const { context, output } = audio;
    const startSec = start / fps;
    const endSec = end / fps;
    const relevant = cues.filter(cue => cue.endSec > startSec && cue.startSec < endSec);
    if (relevant.length === 0) {
      runSilentClock();
      return;
    }
    const uniqueUrls = [...new Set(relevant.map(cue => new URL(cue.url, documentUrl).href))];
    const scheduleMix = (buffers: ReadonlyMap<string, AudioBuffer>) => {
      if (controller.signal.aborted) return;
      const anchorTime = context.currentTime + 0.005;
      try {
        scheduleWebAudioMixNodes({
          context,
          output,
          documentUrl,
          cues: relevant,
          buffers,
          startSec,
          endSec,
          anchorTime,
          sources,
          nodes,
        });
      } catch (err) {
        clearAudioNodes(sources, nodes);
        throw err;
      }

      const pacer = createClockPacer();
      const tick = (rafNowMs: number) => {
        if (controller.signal.aborted) return;
        const perfNowMs = performance.now();
        const leadSec = pacer.updateVsync(rafNowMs);
        const now = pacer.sampleAudio(context, perfNowMs);
        if (now >= anchorTime) {
          const frame = start + Math.floor((now - anchorTime + leadSec) * fps);
          if (frame >= end) {
            stop();
            input.finish();
            return;
          }
          const target = Math.max(lastFrame, Math.min(end - 1, frame));
          if (target !== lastFrame) {
            lastFrame = target;
            input.present(target, true);
          }
        }
        animation = requestAnimationFrame(tick);
      };
      animation = requestAnimationFrame(tick);
    };

    const buffers = new Map<string, AudioBuffer>();
    let allCached = context.state === "running";
    if (allCached) {
      for (const url of uniqueUrls) {
        const hit = readLru(decodedMediaAudioCache, url);
        if (hit === undefined) { allCached = false; break; }
        buffers.set(url, hit);
      }
    }
    if (allCached) {
      try {
        scheduleMix(buffers);
      } catch {
        clearAudioNodes(sources, nodes);
        if (!controller.signal.aborted) runServerWavLoop();
      }
      return;
    }

    void (async () => {
      try {
        await Promise.all(uniqueUrls.map(async (url) => {
          const buf = await decodeMediaAudio(context, url, controller.signal);
          buffers.set(url, buf);
        }));
      } catch {
        if (controller.signal.aborted) return;
        // Browser cannot natively decode one of the audio codecs (e.g. AC3/exotic PCM) -> fall back to server WAV.
        runServerWavLoop();
        return;
      }
      controller.signal.throwIfAborted();
      const audioRunning = await ensureAudioRunning(context);
      controller.signal.throwIfAborted();
      if (!audioRunning) {
        runSilentClock();
        return;
      }
      scheduleMix(buffers);
    })().catch(() => {
      clearAudioNodes(sources, nodes);
      if (!controller.signal.aborted) runServerWavLoop();
    });
  };

  const startWithPlan = (plan: AudioPlanResponse) => {
    if (controller.signal.aborted) return;
    if (plan.kind === "silent") {
      runSilentClock();
    } else if (plan.kind === "webaudio") {
      runWebAudioMix(plan.cues);
    } else {
      runServerWavLoop();
    }
  };

  const cachedPlan = readLru(audioPlanCache, new URL("audio/plan.json", documentUrl).href);
  if (cachedPlan !== undefined) {
    startWithPlan(cachedPlan);
  } else {
    void fetchAudioPlan(documentUrl, controller.signal)
      .then(startWithPlan)
      .catch(() => {
        if (!controller.signal.aborted) runServerWavLoop();
      });
  }

  return stop;
}
