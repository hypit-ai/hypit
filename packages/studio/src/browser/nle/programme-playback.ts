import { evaluateAudioAutomationTrack, type AudioAutomationTrack } from "@hypit/picture-program/audio";
import { programmeAudioFrames } from "@hypit/nle/session/shared";
import { resolveStudioUrl } from "./api.js";
import { nleT } from "./i18n.js";

/** Realtime keeps the media clock; render-locked advances it one presented frame at a time. */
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

function sampleAutomationCurve(
  startSec: number,
  durationSec: number,
  sample: (t: number) => number,
): Float32Array<ArrayBuffer> {
  const count = Math.max(2, Math.min(2048, Math.ceil(durationSec * 60) + 1));
  const curve = new Float32Array(new ArrayBuffer(count * 4));
  const step = durationSec / (count - 1);
  for (let i = 0; i < count; i += 1) {
    curve[i] = sample(startSec + i * step);
  }
  return curve;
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
    const when = anchorTime + (clipStart - startSec);
    const actualTimelineDur = actualSourceDur / cue.playbackRate;
    if (cue.gainTracks !== undefined && cue.gainTracks.length > 0 && actualTimelineDur > 1e-4) {
      const curve = sampleAutomationCurve(clipStart, actualTimelineDur, t => {
        let value = cue.gain;
        for (const track of cue.gainTracks!) {
          value *= Math.max(0, evaluateAudioAutomationTrack(track, t));
        }
        return value;
      });
      gainNode.gain.setValueAtTime(curve[0]!, when);
      gainNode.gain.setValueCurveAtTime(curve, when, actualTimelineDur);
    } else {
      gainNode.gain.value = cue.gain;
    }
    source.connect(gainNode);
    let panNode: StereoPannerNode | undefined;
    if (cue.panTrack !== undefined || (cue.pan !== undefined && cue.pan !== 0)) {
      panNode = context.createStereoPanner();
      if (cue.panTrack !== undefined && actualTimelineDur > 1e-4) {
        const panCurve = sampleAutomationCurve(clipStart, actualTimelineDur, t =>
          Math.max(-1, Math.min(1, evaluateAudioAutomationTrack(cue.panTrack!, t))),
        );
        panNode.pan.setValueAtTime(panCurve[0]!, when);
        panNode.pan.setValueCurveAtTime(panCurve, when, actualTimelineDur);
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
 * Render-locked presentation:
 * - Presents every frame in order without dropping frames.
 * - Caps presentation rate to never exceed the project FPS (`1 / fps` per frame).
 * - Plays synchronized programme audio (WebAudio mix or server WAV fallback) and smoothly
 *   re-anchors if a heavy frame temporarily stalls slower than real time.
 */
function playLocked(input: ProgrammePlaybackInput): () => void {
  const { audio, start, end, fps } = input;
  const documentUrl = new URL(resolveStudioUrl(input.document), location.href);
  const interval = programmeAudioFrames(fps);
  const frameDurationSec = 1 / Math.max(1e-6, fps);
  const stallToleranceSec = Math.max(0.06, frameDurationSec * 1.5);
  const controller = new AbortController();
  const sources = new Set<AudioBufferSourceNode>();
  const nodes = new Set<AudioNode>();

  const stop = () => {
    controller.abort();
    clearAudioNodes(sources, nodes);
  };

  void (async () => {
    let audioKind: "silent" | "webaudio" | "server-wav" = "silent";
    let webAudioCues: readonly WebAudioCue[] = [];
    const webAudioBuffers = new Map<string, AudioBuffer>();
    let wavLoading = false;
    let wavAvailable = start;
    let wavQueuedThrough = 0;
    let wavEpoch = 0;

    if (audio !== undefined && fps > 0 && start < end) {
      let plan: AudioPlanResponse;
      try {
        plan = await fetchAudioPlan(documentUrl, controller.signal);
      } catch {
        if (controller.signal.aborted) return;
        plan = { kind: "server-wav" };
      }
      if (controller.signal.aborted) return;

      if (plan.kind === "webaudio") {
        const startSec = start / fps;
        const endSec = end / fps;
        const relevant = plan.cues.filter(cue => cue.endSec > startSec && cue.startSec < endSec);
        if (relevant.length > 0) {
          const uniqueUrls = [...new Set(relevant.map(cue => new URL(cue.url, documentUrl).href))];
          try {
            await Promise.all(uniqueUrls.map(async (url) => {
              const buffer = await decodeMediaAudio(audio.context, url, controller.signal);
              webAudioBuffers.set(url, buffer);
            }));
            if (controller.signal.aborted) return;
            audioKind = "webaudio";
            webAudioCues = relevant;
          } catch {
            if (controller.signal.aborted) return;
            audioKind = "server-wav";
          }
        }
      } else if (plan.kind === "server-wav") {
        audioKind = "server-wav";
      }

      if (audioKind !== "silent" && audio.context.state !== "running") {
        await audio.context.resume().catch(() => undefined);
        if (controller.signal.aborted) return;
      }
    }

    const clockNow = (): number => (
      audioKind !== "silent" && audio !== undefined
        ? audio.context.currentTime
        : performance.now() / 1000
    );

    const scheduleWavChunk = (frame: number, chunkStart: number, buffer: AudioBuffer): number => {
      if (audio === undefined) return performance.now() / 1000;
      const { context, output } = audio;
      const now = context.currentTime;
      const offsetSec = Math.max(0, (frame - chunkStart) / fps);
      const remainingSec = Math.max(0, buffer.duration - offsetSec);
      const startAt = wavQueuedThrough <= now ? now + 0.005 : wavQueuedThrough;
      if (remainingSec > 1e-4) {
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(output);
        source.onended = () => { sources.delete(source); source.disconnect(); };
        source.start(startAt, offsetSec);
        sources.add(source);
        wavQueuedThrough = startAt + remainingSec;
      } else {
        wavQueuedThrough = startAt;
      }
      wavAvailable = Math.min(end, chunkStart + interval);
      return startAt;
    };

    const startAudioAt = async (fromFrame: number): Promise<number> => {
      wavEpoch += 1;
      wavLoading = false;
      wavQueuedThrough = 0;
      clearAudioNodes(sources, nodes);
      if (audio === undefined || audioKind === "silent") return performance.now() / 1000;
      if (audio.context.state !== "running") {
        await audio.context.resume().catch(() => undefined);
        if (controller.signal.aborted) return clockNow();
      }
      if (audioKind === "webaudio") {
        const anchorTime = audio.context.currentTime + 0.005;
        scheduleWebAudioMixNodes({
          context: audio.context,
          output: audio.output,
          documentUrl,
          cues: webAudioCues,
          buffers: webAudioBuffers,
          startSec: fromFrame / fps,
          endSec: end / fps,
          anchorTime,
          sources,
          nodes,
        });
        return anchorTime;
      }
      const chunkStart = Math.floor(fromFrame / interval) * interval;
      const chunkUrl = new URL(`audio/${chunkStart}.wav`, documentUrl);
      const result = await fetchAudioChunk(audio.context, chunkUrl, controller.signal);
      if (controller.signal.aborted) return clockNow();
      if (result === "silent") {
        audioKind = "silent";
        return performance.now() / 1000;
      }
      return scheduleWavChunk(fromFrame, chunkStart, result);
    };

    const ensureWavLookahead = () => {
      if (audioKind !== "server-wav" || audio === undefined || wavLoading || wavAvailable >= end) return;
      if (wavQueuedThrough - audio.context.currentTime > interval / fps) return;
      const epoch = wavEpoch;
      const nextFrame = wavAvailable;
      wavLoading = true;
      const chunkStart = Math.floor(nextFrame / interval) * interval;
      const chunkUrl = new URL(`audio/${chunkStart}.wav`, documentUrl);
      void fetchAudioChunk(audio.context, chunkUrl, controller.signal).then(result => {
        if (controller.signal.aborted || epoch !== wavEpoch) return;
        if (result === "silent") {
          wavAvailable = end;
          return;
        }
        scheduleWavChunk(nextFrame, chunkStart, result);
      }).catch(error => {
        if (!controller.signal.aborted && epoch === wavEpoch) {
          stop();
          input.fail(error);
        }
      }).finally(() => {
        if (epoch === wavEpoch) wavLoading = false;
      });
    };

    let anchorFrame = start;
    let anchorTime = await startAudioAt(start);
    if (controller.signal.aborted) return;

    for (let frame = start; frame < end; frame += 1) {
      if (controller.signal.aborted) return;
      await input.present(frame, true);
      if (controller.signal.aborted) return;
      ensureWavLookahead();
      const nextDeadline = anchorTime + (frame + 1 - anchorFrame) * frameDurationSec;
      const now = clockNow();
      if (now < nextDeadline) {
        await waitUntilClock(nextDeadline, clockNow, controller.signal);
        if (controller.signal.aborted) return;
      } else if (now - nextDeadline > stallToleranceSec && frame + 1 < end) {
        anchorFrame = frame + 1;
        anchorTime = await startAudioAt(frame + 1);
        if (controller.signal.aborted) return;
      }
    }
    stop();
    input.finish();
  })().catch(error => {
    if (!controller.signal.aborted) {
      stop();
      input.fail(error);
    }
  });
  return stop;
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
  const documentUrl = new URL(resolveStudioUrl(input.document), location.href);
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
  const first = await fetchAudioChunk(context, chunkUrl, signal).catch(() => undefined);
  if (signal?.aborted || first === "silent" || first === undefined) return;
  const nextChunkStart = chunkStart + interval;
  if (nextChunkStart < end && nextChunkStart - frame <= Math.ceil(fps)) {
    const nextUrl = new URL(`audio/${nextChunkStart}.wav`, documentUrl);
    await fetchAudioChunk(context, nextUrl, signal).catch(() => undefined);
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
  const documentUrl = new URL(resolveStudioUrl(input.document), location.href);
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

  const runSilentClock = () => {
    const anchorTime = performance.now() / 1000;
    const tick = () => {
      if (controller.signal.aborted) return;
      const frame = start + Math.floor((performance.now() / 1000 - anchorTime) * fps);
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
    tick();
  };

  const runServerWavLoop = () => {
    let loading = false;
    let silent = false;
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

    const enqueue = async (frame: number) => {
      loading = true;
      try {
        if (audio === undefined) throw new Error(nleT("error.audioBrowserUnsupported"));
        const chunkStart = Math.floor(frame / interval) * interval;
        const chunkUrl = new URL(`audio/${chunkStart}.wav`, documentUrl);
        const result = await fetchAudioChunk(audio.context, chunkUrl, controller.signal);
        controller.signal.throwIfAborted();
        if (result === "silent") {
          silent = true;
          available = end;
          anchor = { frame: start, time: performance.now() / 1000 };
          return;
        }
        const { context } = audio;
        if (context.state !== "running") await context.resume();
        controller.signal.throwIfAborted();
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
        silent = true;
        available = end;
        anchor = { frame: start, time: performance.now() / 1000 };
      } else if (cached !== undefined) {
        scheduleBuffer(available, chunkStart, cached);
      }
    }

    const tick = () => {
      if (controller.signal.aborted) return;
      const now = silent ? performance.now() / 1000 : audio?.context.currentTime ?? 0;
      if (!silent && !loading && available < end && queuedThrough - now <= interval / fps) void enqueue(available);
      if (anchor !== undefined && now >= anchor.time) {
        const buffered = silent || now < queuedThrough;
        const frame = anchor.frame + Math.floor((now - anchor.time) * fps);
        if (available === end && (silent ? frame >= end : !buffered)) {
          stop();
          input.finish();
          return;
        }
        if (buffered) {
          const target = Math.max(lastFrame, Math.min(available - 1, frame));
          if (target !== lastFrame) {
            lastFrame = target;
            input.present(target, true);
          }
        }
      }
      animation = requestAnimationFrame(tick);
    };
    tick();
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

      const tick = () => {
        if (controller.signal.aborted) return;
        const now = context.currentTime;
        if (now >= anchorTime) {
          const frame = start + Math.floor((now - anchorTime) * fps);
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
      tick();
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
      scheduleMix(buffers);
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
      if (context.state !== "running") await context.resume();
      controller.signal.throwIfAborted();
      scheduleMix(buffers);
    })().catch(() => {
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
