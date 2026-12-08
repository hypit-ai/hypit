import { programmeAudioFrames } from "@hypit/nle/session/shared";
import { resolveStudioUrl } from "./api.js";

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

function readCachedAudioChunk(key: string): AudioBuffer | undefined {
  const hit = audioChunkCache.get(key);
  if (hit === undefined) return undefined;
  audioChunkCache.delete(key);
  audioChunkCache.set(key, hit);
  return hit;
}

function writeCachedAudioChunk(key: string, buffer: AudioBuffer): void {
  audioChunkCache.delete(key);
  audioChunkCache.set(key, buffer);
  while (audioChunkCache.size > audioChunkCacheLimit) {
    const oldest = audioChunkCache.keys().next().value;
    if (oldest === undefined) break;
    audioChunkCache.delete(oldest);
  }
}

/** Queue bounded mix buffers on the audio clock and advance Picture on the same edit grid. */
function playRealtime(input: ProgrammePlaybackInput): () => void {
  const { audio, start, end, fps } = input;
  const interval = programmeAudioFrames(fps);
  const document = new URL(resolveStudioUrl(input.document), location.href);
  const controller = new AbortController();
  const sources = new Set<AudioBufferSourceNode>();
  let animation = 0;
  let loading = false;
  let silent = false;
  let available = start;
  let queuedThrough = 0;
  let anchor: { frame: number; time: number } | undefined;
  let lastFrame = start;

  const stop = () => {
    controller.abort();
    cancelAnimationFrame(animation);
    for (const source of sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    sources.clear();
  };

  const enqueue = async (frame: number) => {
    loading = true;
    try {
      const chunkUrl = new URL(`audio/${frame}.wav`, document);
      let buffer = readCachedAudioChunk(chunkUrl.href);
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
          throw new Error(typeof issue?.error === "string" ? issue.error : "无法准备节目音频。");
        }
        if (audio === undefined) throw new Error("当前浏览器无法播放节目音频。");
        buffer = await audio.context.decodeAudioData(await response.arrayBuffer());
        controller.signal.throwIfAborted();
        writeCachedAudioChunk(chunkUrl.href, buffer);
      }
      if (audio === undefined) throw new Error("当前浏览器无法播放节目音频。");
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
      // On audio underrun, hold the clock cleanly in buffering state without rewinding or sending programme-seek.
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
  return stop;
}
