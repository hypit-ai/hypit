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

/**
 * Render-locked presentation: media time advances only after the presented frame is acknowledged.
 * Audio is not queued because it cannot follow a picture that is slower than real time.
 */
function playLocked(input: ProgrammePlaybackInput): () => void {
  const controller = new AbortController();
  void (async () => {
    for (let frame = input.start; frame < input.end; frame += 1) {
      if (controller.signal.aborted) return;
      await input.present(frame, true);
      if (controller.signal.aborted) return;
    }
    input.finish();
  })().catch(error => {
    if (!controller.signal.aborted) input.fail(error);
  });
  return () => controller.abort();
}

/** Bounded LRU of decoded programme audio buffers keyed by chunk URL so rewinds replay with zero HTTP/decode latency. */
const audioChunkCache = new Map<string, AudioBuffer>();
const audioChunkCacheLimit = 16;

/** Bounded LRU of decoded media source AudioBuffers for zero-FFmpeg real-time WebAudio mixing. */
const decodedMediaAudioCache = new Map<string, AudioBuffer>();
const decodedMediaAudioLimit = 24;

function readLru(cache: Map<string, AudioBuffer>, key: string): AudioBuffer | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function writeLru(cache: Map<string, AudioBuffer>, limit: number, key: string, buffer: AudioBuffer): void {
  cache.delete(key);
  cache.set(key, buffer);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function decodeMediaAudio(
  context: AudioContext,
  url: string,
  signal: AbortSignal,
): Promise<AudioBuffer> {
  const cached = readLru(decodedMediaAudioCache, url);
  if (cached !== undefined) return cached;
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Audio asset fetch failed (${response.status}).`);
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  const decoded = await context.decodeAudioData(bytes);
  signal.throwIfAborted();
  writeLru(decodedMediaAudioCache, decodedMediaAudioLimit, url, decoded);
  return decoded;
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
    for (const source of sources) {
      source.onended = null;
      try { source.stop(); } catch { /* ignore */ }
      source.disconnect();
    }
    for (const node of nodes) node.disconnect();
    sources.clear();
    nodes.clear();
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

    const enqueue = async (frame: number) => {
      loading = true;
      try {
        const chunkUrl = new URL(`audio/${frame}.wav`, documentUrl);
        let buffer = readLru(audioChunkCache, chunkUrl.href);
        if (buffer === undefined) {
          const response = await fetch(chunkUrl, { signal: controller.signal });
          if (response.status === 204) {
            silent = true;
            available = end;
            anchor = { frame: start, time: performance.now() / 1000 };
            return;
          }
          if (!response.ok) {
            const issue = await response.json().catch(() => undefined);
            throw new Error(typeof issue?.error === "string" ? issue.error : nleT("error.audioPrepFailed"));
          }
          if (audio === undefined) throw new Error(nleT("error.audioBrowserUnsupported"));
          buffer = await audio.context.decodeAudioData(await response.arrayBuffer());
          controller.signal.throwIfAborted();
          writeLru(audioChunkCache, audioChunkCacheLimit, chunkUrl.href, buffer);
        }
        if (audio === undefined) throw new Error(nleT("error.audioBrowserUnsupported"));
        const { context, output } = audio;
        if (context.state !== "running") await context.resume();
        controller.signal.throwIfAborted();

        const now = context.currentTime;
        if (anchor === undefined || queuedThrough <= now) {
          queuedThrough = now + 0.035;
          anchor = { frame, time: queuedThrough };
        }
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(output);
        source.onended = () => { sources.delete(source); source.disconnect(); };
        source.start(queuedThrough);
        sources.add(source);
        queuedThrough += buffer.duration;
        available = Math.min(end, frame + interval);
      } catch (error) {
        if (!controller.signal.aborted) {
          stop();
          input.fail(error);
        }
      } finally { loading = false; }
    };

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

  const runWebAudioMix = async (cues: readonly WebAudioCue[]) => {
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
    const buffers = new Map<string, AudioBuffer>();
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

    const anchorTime = context.currentTime + 0.03;
    for (const cue of relevant) {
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

  void (async () => {
    try {
      const planUrl = new URL("audio/plan.json", documentUrl);
      const response = await fetch(planUrl, { signal: controller.signal });
      if (!response.ok) {
        runServerWavLoop();
        return;
      }
      const plan = await response.json() as AudioPlanResponse;
      controller.signal.throwIfAborted();
      if (plan.kind === "silent") {
        runSilentClock();
      } else if (plan.kind === "webaudio") {
        await runWebAudioMix(plan.cues);
      } else {
        runServerWavLoop();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        runServerWavLoop();
      }
    }
  })();

  return stop;
}
