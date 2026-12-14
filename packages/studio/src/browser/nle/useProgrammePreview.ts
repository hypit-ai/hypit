import type { NlePictureExtent } from "@hypit/nle";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { nleStudioPreviewTierScale, programmeAudioSampleRate } from "@hypit/nle/session/shared";
import type {
  NleStudioProgrammeProjection,
  NleStudioRenderSegmentsProjection,
  ParentToProgrammeMessage,
  ProgrammeToParentMessage,
} from "@hypit/nle/session/protocol";
import { getTabSurfaceId, updateApplicationForegroundLease } from "../api.js";
import { clearPreviewCache, reportPreviewPlayhead, resolveStudioUrl } from "./api.js";
import { nleT } from "./i18n.js";
import type { PlayheadClock } from "./playhead-clock.js";
import { playProgramme, prewarmProgrammeAudio, type ProgrammePlaybackMode } from "./programme-playback.js";

function clampPreviewTarget(raw: number, playbackEnd: number): number {
  return Math.max(0, Math.min(Math.floor(raw), Math.max(0, playbackEnd - 1)));
}

export function shouldWaitForPreviewPrep(input: {
  readonly seeking: boolean;
  readonly scrubbing: boolean;
  readonly generation: string | undefined;
  readonly ready: boolean;
  readonly deviceStatus: ProgrammeDeviceStatus | undefined;
  readonly failure: string | undefined;
}): boolean {
  return input.seeking
    && !input.scrubbing
    && input.generation !== undefined
    && !input.ready
    && input.deviceStatus === undefined
    && input.failure === undefined;
}

export type ProgrammeDeviceStatus = {
  readonly state: "recovering" | "failed";
  readonly message: string;
};

type Mounted = {
  readonly element: HTMLIFrameElement;
  generation: string;
  revision: number;
  samples?: ReadonlyMap<string, NlePictureExtent>;
  sent?: { readonly frame: number; readonly sequence: number; readonly transport?: number };
};

export function useProgrammePreview(
  programme: NleStudioProgrammeProjection | undefined,
  playheadClock: PlayheadClock,
  playbackEnd: number,
  seeking: boolean,
  scrubbing: boolean,
  renderSegments: NleStudioRenderSegmentsProjection | undefined,
  playback: {
    readonly from: number | undefined;
    readonly fps: number;
    readonly muted: boolean;
    readonly mode: ProgrammePlaybackMode;
    readonly onFrame: (frame: number) => void;
    readonly onPresented?: (frame: number, at: number) => void;
    readonly onProgress?: (progress: { readonly sent: number; readonly shown: number }) => void;
    readonly onEnd: () => void;
    readonly onError: (message: string) => void;
  },
) {
  const [surface, setSurface] = useState<NleStudioProgrammeProjection>();
  const [installation, setInstallation] = useState(0);
  const [mountRevision, setMountRevision] = useState(0);
  const updating = useRef<string | undefined>(undefined);
  const installErrorRemounted = useRef<string | undefined>(undefined);
  const [active, setActive] = useState<NleStudioProgrammeProjection>();
  const [presented, setPresented] = useState<{ generation: string; target: number; frame: number; frameCount: number }>();
  const presentedRef = useRef<{ generation: string; target: number; frame: number; frameCount: number }>(undefined);
  const [error, setError] = useState<{ generation: string; frame: number; message: string }>();
  const errorRef = useRef<{ generation: string; frame: number; message: string }>(undefined);
  errorRef.current = error;
  const [deviceStatus, setDeviceStatus] = useState<{ generation: string; state: "recovering" | "failed"; message: string }>();
  const [gpuBusyGeneration, setGpuBusyGeneration] = useState<string>();
  const mounted = useRef(new Map<string, Mounted>());
  const sequence = useRef(0);
  const waiters = useRef(new Map<number, { resolve: () => void; reject: (error: Error) => void }>());
  const progress = useRef({ sent: 0, shown: 0 });
  const lastProgressAt = useRef(0);
  const lastPlayheadLeaseAt = useRef(0);
  const playheadLeaseTimer = useRef<number | undefined>(undefined);
  const pendingSendRaf = useRef<number | undefined>(undefined);
  const latestSegmentsRef = useRef(renderSegments);
  latestSegmentsRef.current = renderSegments;
  const emitProgress = useCallback((force = false) => {
    const now = performance.now();
    if (!force && now - lastProgressAt.current < 250) return;
    lastProgressAt.current = now;
    callbacks.current.onProgress?.({ ...progress.current });
  }, []);
  const audio = useRef<{ context: AudioContext; output: GainNode }>(undefined);
  const running = useRef<{ generation: string; transport: number; mode: ProgrammePlaybackMode; stop: () => void }>(undefined);
  const callbacks = useRef(playback);
  callbacks.current = playback;
  const visible = active !== undefined && programme !== undefined ? active : undefined;
  const { from, fps, muted, mode } = playback;
  const isPlaying = from !== undefined;
  const deviceUnavailable = deviceStatus !== undefined || gpuBusyGeneration === programme?.generation;
  const target = from !== undefined ? Math.max(0, Math.floor(from)) : clampPreviewTarget(playheadClock.read(), playbackEnd);
  const current = useRef({ programme, visible, target, seeking, scrubbing, playbackEnd, isPlaying, deviceUnavailable });
  current.current = { programme, visible, target, seeking, scrubbing, playbackEnd, isPlaying, deviceUnavailable };

  const postToPage = useCallback((page: Mounted | undefined, message: ParentToProgrammeMessage) => {
    page?.element.contentWindow?.postMessage(message, "*");
  }, []);

  const pushSegmentsToPage = useCallback((page: Mounted | undefined, generation: string) => {
    const segs = latestSegmentsRef.current;
    if (page === undefined || page.generation !== generation) return;
    const matched = segs?.composition === current.current.programme?.composition ? segs : undefined;
    postToPage(page, {
      kind: "programme-segments",
      generation,
      ...(matched === undefined ? {} : { segments: matched }),
    });
  }, [postToPage]);

  const send = useCallback(() => {
    const { programme, target, seeking } = current.current;
    if (!programme || running.current?.generation === programme.generation) return;
    const { generation } = programme;
    const page = mounted.current.get(generation);
    if (!page || (!seeking && page.sent?.transport === undefined)
      || (page.sent?.frame === target && page.sent.transport === undefined)) return;
    const request = { frame: target, sequence: ++sequence.current };
    page.sent = request;
    postToPage(page, { kind: "programme-seek", generation, ...request });
  }, [postToPage]);

  const scheduleSend = useCallback(() => {
    if (pendingSendRaf.current !== undefined) return;
    pendingSendRaf.current = requestAnimationFrame(() => {
      pendingSendRaf.current = undefined;
      send();
    });
  }, [send]);

  const schedulePlayheadLease = useCallback((playheadFrame: number) => {
    const { programme: latest, isPlaying: playingNow, deviceUnavailable: unavailable, scrubbing: scrubbingNow } = current.current;
    if (latest === undefined || playingNow || unavailable) return;
    const now = performance.now();
    const elapsed = now - lastPlayheadLeaseAt.current;
    if (elapsed >= 500) {
      if (playheadLeaseTimer.current !== undefined) {
        clearTimeout(playheadLeaseTimer.current);
        playheadLeaseTimer.current = undefined;
      }
      lastPlayheadLeaseAt.current = now;
      reportPreviewPlayhead({ playheadFrame });
      return;
    }
    if (playheadLeaseTimer.current !== undefined) return;
    playheadLeaseTimer.current = window.setTimeout(() => {
      playheadLeaseTimer.current = undefined;
      const latestState = current.current;
      if (latestState.programme === undefined || latestState.isPlaying || latestState.deviceUnavailable) return;
      lastPlayheadLeaseAt.current = performance.now();
      reportPreviewPlayhead({ playheadFrame: latestState.target });
    }, 500 - elapsed);
  }, []);

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== "null") return;
      const { programme, target, seeking } = current.current;
      const data = event.data as ProgrammeToParentMessage | undefined;
      if (!data || typeof data !== "object" || typeof data.kind !== "string") return;
      const shared = [...mounted.current.values()].find(page => page.element.contentWindow === event.source);
      if (data.kind === "programme-slow-frame" && shared !== undefined
        && typeof data.frame === "number" && typeof data.durationMs === "number") {
        reportPreviewPlayhead({ slowFrame: data.frame, durationMs: data.durationMs });
        return;
      }
      if (data.kind === "programme-installed" && shared !== undefined && data.generation === updating.current) {
        installErrorRemounted.current = undefined;
        shared.generation = data.generation; shared.revision = data.revision; delete shared.sent;
        mounted.current.set(data.generation, shared);
        const latest = current.current.programme;
        if (latest !== undefined && latest.generation !== data.generation) {
          updating.current = undefined;
          setInstallation(value => value + 1);
          return;
        }
        pushSegmentsToPage(shared, data.generation);
        const request = { frame: current.current.target, sequence: ++sequence.current };
        shared.sent = request;
        postToPage(shared, { kind: "programme-seek", generation: data.generation, ...request });
        return;
      }
      if (data.kind === "programme-install-error" && shared !== undefined) {
        const failed = typeof data.target === "string" ? data.target : data.generation;
        if (updating.current !== undefined && failed !== undefined && failed !== updating.current) return;
        updating.current = undefined;
        const latest = current.current.programme;
        if (latest !== undefined && failed !== undefined && latest.generation !== failed) {
          setInstallation(value => value + 1);
          return;
        }
        if (
          latest !== undefined
          && installErrorRemounted.current === latest.generation
          && typeof data.message === "string"
          && data.message.length > 0
        ) {
          setError({ generation: latest.generation, frame: current.current.target, message: data.message });
          return;
        }
        installErrorRemounted.current = latest?.generation;
        const safeFrame = clampPreviewTarget(current.current.target, current.current.playbackEnd);
        mounted.current.clear();
        setActive(undefined);
        presentedRef.current = undefined;
        setPresented(undefined);
        setSurface(latest === undefined ? undefined : { ...latest, document: `${resolveStudioUrl(latest.document)}?frame=${safeFrame}` });
        setMountRevision(value => value + 1);
        setInstallation(value => value + 1);
        return;
      }
      if (data.kind === "programme-device-state" && shared !== undefined && typeof data.generation === "string") {
        if (data.state === "ready") {
          setGpuBusyGeneration(current => (current === data.generation ? undefined : current));
          setDeviceStatus(current => (current?.generation === data.generation ? undefined : current));
          setError(current => (current?.generation === data.generation ? undefined : current));
          return;
        }
        if (data.state === "recovering" || data.state === "failed") {
          if (data.gpuBusy !== false) setGpuBusyGeneration(data.generation);
          const silentRecovery = data.state === "recovering" && data.silent === true;
          if (!silentRecovery) {
            const run = running.current;
            if (run !== undefined && run.generation === data.generation) {
              for (const waiter of waiters.current.values()) waiter.reject(new DOMException("Preview display reset.", "AbortError"));
              waiters.current.clear();
              run.stop();
            }
            const message = typeof data.message === "string" && data.message.length > 0
              ? data.message
              : (data.state === "recovering" ? nleT("error.previewRecovering") : nleT("error.previewInterrupted"));
            setDeviceStatus({ generation: data.generation, state: data.state, message });
          }
          return;
        }
      }
      if (data.kind !== "programme-presented" && data.kind !== "programme-error") return;
      if (data.generation === updating.current && shared !== undefined) {
        updating.current = undefined; setInstallation(value => value + 1);
      }
      const page = mounted.current.get(data.generation);
      if (!page?.sent || page.element.contentWindow !== event.source) return;
      if (data.kind === "programme-presented" && Array.isArray(data.samples)) {
        const samples = new Map<string, NlePictureExtent>();
        for (const entry of data.samples) {
          if (!Array.isArray(entry)) continue;
          const [item, extent] = entry;
          if (typeof item === "string" && extent && Number.isFinite(extent.width) && extent.width > 0
            && Number.isFinite(extent.height) && extent.height > 0) samples.set(item, extent);
        }
        page.samples = samples;
      }
      if (data.transport !== undefined) {
        const run = running.current;
        if (run === undefined || run.generation !== data.generation || run.transport !== data.transport) return;
        if (data.kind === "programme-presented" && Number.isSafeInteger(data.frame)) {
          callbacks.current.onPresented?.(data.frame, performance.now());
          waiters.current.get(data.sequence)?.resolve();
          progress.current.shown += 1;
          emitProgress();
          if (run.mode === "render-locked") callbacks.current.onFrame(data.frame);
        }
        if (data.kind === "programme-error" && typeof data.message === "string") {
          waiters.current.get(data.sequence)?.reject(new Error(data.message));
          run.stop();
          callbacks.current.onError(data.message);
        }
        return;
      }
      if (page.sent.transport !== undefined || page.sent.sequence !== data.sequence) return;
      if (!seeking || programme === undefined || data.generation !== programme.generation || page.sent.frame !== target) {
        delete page.sent;
        return;
      }
      if (data.kind === "programme-error" && typeof data.message === "string") {
        setError({ generation: programme.generation, frame: target, message: data.message });
      } else if (data.kind === "programme-presented" && Number.isSafeInteger(data.frame) && Number.isSafeInteger(data.frameCount)) {
        if (errorRef.current !== undefined) setError(undefined);
        const nextPresented = { generation: programme.generation, target, frame: data.frame, frameCount: data.frameCount };
        presentedRef.current = nextPresented;
        if (!current.current.scrubbing || current.current.visible?.generation !== programme.generation) {
          setPresented(nextPresented);
        }
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [emitProgress, postToPage, pushSegmentsToPage, send]);

  const generation = programme?.generation;
  const visibleGeneration = visible?.generation;
  const ready = generation !== undefined && presented?.generation === generation && presented.target === target;
  useLayoutEffect(() => {
    if (programme === undefined) { setSurface(undefined); setDeviceStatus(undefined); setGpuBusyGeneration(undefined); mounted.current.clear(); updating.current = undefined; }
    else if (surface === undefined) {
      mounted.current.clear(); updating.current = undefined; setDeviceStatus(undefined); setGpuBusyGeneration(undefined); setSurface({ ...programme, document: `${resolveStudioUrl(programme.document)}?frame=${current.current.target}` });
    }
  }, [programme, surface]);
  useEffect(() => {
    if (programme === undefined || surface === undefined || updating.current === programme.generation) return;
    const page = [...mounted.current.values()].find(value => value.element.isConnected);
    if (page === undefined || page.generation === programme.generation) return;
    updating.current = programme.generation;
    postToPage(page, {
      kind: "programme-update",
      generation: programme.generation,
      frame: current.current.target,
      base: new URL("./", new URL(resolveStudioUrl(programme.document), location.href)).href,
    });
  }, [programme, surface, installation, postToPage]);
  useEffect(() => {
    if (programme === undefined) return;
    const page = mounted.current.get(programme.generation);
    if (page === undefined || page.generation !== programme.generation) return;
    postToPage(page, {
      kind: "programme-density",
      generation: programme.generation,
      density: nleStudioPreviewTierScale[programme.tier],
    });
  }, [programme?.generation, programme?.tier, postToPage]);
  useEffect(() => {
    if (programme === undefined || programme.proxyGeneration === undefined) return;
    const page = mounted.current.get(programme.generation);
    if (page === undefined || page.generation !== programme.generation) return;
    postToPage(page, {
      kind: "programme-renditions",
      generation: programme.generation,
    });
  }, [programme?.generation, programme?.proxyGeneration, postToPage]);
  useEffect(() => {
    if (programme === undefined) return;
    pushSegmentsToPage(mounted.current.get(programme.generation), programme.generation);
  }, [programme?.generation, renderSegments, pushSegmentsToPage]);
  useLayoutEffect(() => {
    if (!scrubbing && presentedRef.current !== undefined) {
      setPresented(prev => prev === presentedRef.current ? prev : presentedRef.current);
    }
  }, [scrubbing]);
  useLayoutEffect(() => {
    if (ready) setActive(programme);
  }, [ready, programme]);
  useEffect(() => {
    for (const key of mounted.current.keys()) {
      const page = mounted.current.get(key)!;
      if (key !== visibleGeneration && key !== generation && key !== page.generation) mounted.current.delete(key);
    }
    if (generation === undefined) setActive(undefined);
    scheduleSend();
  }, [generation, visibleGeneration, target, seeking, from, scheduleSend]);

  useEffect(() => {
    return playheadClock.subscribe(() => {
      const state = current.current;
      if (state.isPlaying) return;
      const nextTarget = clampPreviewTarget(playheadClock.read(), state.playbackEnd);
      if (nextTarget === state.target) return;
      state.target = nextTarget;
      if (state.programme !== undefined && state.seeking) scheduleSend();
      schedulePlayheadLease(nextTarget);
    });
  }, [playheadClock, scheduleSend, schedulePlayheadLease]);

  useEffect(() => () => {
    if (pendingSendRaf.current !== undefined) cancelAnimationFrame(pendingSendRaf.current);
    if (playheadLeaseTimer.current !== undefined) clearTimeout(playheadLeaseTimer.current);
  }, []);

  // Same-origin Foreground Busy Lease: preempts background segment caching & proxy transcoding while playing, scrubbing, or recovering GPU.
  // Playback, scrubbing, and WebGPU recovery report hardware preemption through the single host-level
  // `/api/application/foreground-lease` owner; playhead prioritization reports separately via `/api/preview/playhead`.
  const previewLeaseId = `nle-preview:${getTabSurfaceId()}`;
  useEffect(() => {
    if (programme === undefined) return;
    if (playheadLeaseTimer.current !== undefined) {
      clearTimeout(playheadLeaseTimer.current);
      playheadLeaseTimer.current = undefined;
    }
    if (isPlaying || scrubbing || deviceUnavailable) {
      lastPlayheadLeaseAt.current = performance.now();
      updateApplicationForegroundLease({
        leaseId: previewLeaseId,
        busy: true,
        ...(isPlaying ? { releaseAuxiliary: true } : {}),
      });
      reportPreviewPlayhead({ playheadFrame: current.current.target });
      return () => {
        lastPlayheadLeaseAt.current = performance.now();
        updateApplicationForegroundLease({ leaseId: previewLeaseId, busy: false });
        reportPreviewPlayhead({ playheadFrame: current.current.target });
      };
    }
    lastPlayheadLeaseAt.current = performance.now();
    reportPreviewPlayhead({ playheadFrame: current.current.target });
  }, [programme?.generation, isPlaying, scrubbing, deviceUnavailable, previewLeaseId]);

  useEffect(() => {
    if (programme === undefined || isPlaying || scrubbing || deviceUnavailable) return;
    schedulePlayheadLease(target);
  }, [programme?.generation, isPlaying, scrubbing, deviceUnavailable, target, schedulePlayheadLease]);

  useEffect(() => () => {
    updateApplicationForegroundLease({ leaseId: previewLeaseId, release: true });
  }, [previewLeaseId]);

  const sourceExtent = useCallback((item: string) => {
    const generation = current.current.visible?.generation;
    return generation === undefined ? undefined : mounted.current.get(generation)?.samples?.get(item);
  }, []);

  const setLiveTransform = useCallback((transforms: readonly (readonly [string, readonly number[]])[]) => {
    const page = [...mounted.current.values()].find(value => value.element.isConnected);
    if (page === undefined) return;
    postToPage(page, {
      kind: "programme-live-transform",
      generation: page.generation,
      transforms,
    });
  }, [postToPage]);

  useEffect(() => {
    if (visibleGeneration === undefined || visible === undefined) return;
    void fetch(new URL("activate", new URL(resolveStudioUrl(visible.document), location.href)), { method: "POST" }).catch(() => undefined);
  }, [visibleGeneration, visible]);

  const ensureAudioContext = useCallback(() => {
    if (typeof AudioContext === "undefined") return undefined;
    if (audio.current === undefined) {
      const context = new AudioContext({ sampleRate: programmeAudioSampleRate });
      const output = context.createGain();
      output.connect(context.destination);
      output.gain.value = callbacks.current.muted ? 0 : 1;
      audio.current = { context, output };
    }
    return audio.current.context;
  }, []);

  const unlockAudio = useCallback(() => {
    const context = ensureAudioContext();
    if (context === undefined || audio.current === undefined) return;
    audio.current.output.gain.value = callbacks.current.muted ? 0 : 1;
    void context.resume().catch(() => undefined);
  }, [ensureAudioContext]);

  useEffect(() => {
    const value = audio.current;
    if (value !== undefined) value.output.gain.setTargetAtTime(muted ? 0 : 1, value.context.currentTime, 0.005);
  }, [muted]);

  useEffect(() => () => { void audio.current?.context.close().catch(() => undefined); }, []);

  const document = programme?.document;
  const start = ready ? presented.frame : undefined;
  const end = ready ? presented.frameCount : undefined;
  const prewarmFrame = start ?? target;
  const prewarmEnd = end ?? Number.MAX_SAFE_INTEGER;
  useEffect(() => {
    if (isPlaying || scrubbing || document === undefined || mode !== "realtime" || !(fps > 0)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void prewarmProgrammeAudio({
        document,
        frame: prewarmFrame,
        end: prewarmEnd,
        fps,
        getAudioContext: ensureAudioContext,
        signal: controller.signal,
      }).catch(() => undefined);
    }, 80);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [document, isPlaying, scrubbing, prewarmFrame, prewarmEnd, fps, mode, ensureAudioContext]);
  useEffect(() => {
    if (from === undefined || start === undefined || end === undefined || generation === undefined || document === undefined) return;
    const page = mounted.current.get(generation);
    if (page === undefined) return;
    const transport = ++sequence.current;
    progress.current = { sent: 0, shown: 0 };
    emitProgress(true);
    const stop = playProgramme({ document, start, end, fps, mode,
      audio: mode === "realtime" ? audio.current : undefined,
      present(frame, advancing) {
        const request = { frame, sequence: ++sequence.current, transport };
        page.sent = request;
        const kind = mode === "render-locked" ? "programme-seek" : (advancing ? "programme-play" : "programme-seek");
        const policyMode = mode === "render-locked" ? "render-locked" : (advancing ? "realtime" : "paused");
        postToPage(page, { kind, generation, policyMode, ...request });
        progress.current.sent += 1;
        emitProgress();
        const now = performance.now();
        if (now - lastPlayheadLeaseAt.current >= 1_000) {
          lastPlayheadLeaseAt.current = now;
          updateApplicationForegroundLease({ leaseId: previewLeaseId, busy: true, releaseAuxiliary: true });
          reportPreviewPlayhead({ playheadFrame: frame });
        }
        if (mode === "realtime") {
          callbacks.current.onFrame(frame);
          return;
        }
        return new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            waiters.current.delete(request.sequence);
            reject(new Error(nleT("error.previewFrameTimeout")));
          }, 8_000);
          waiters.current.set(request.sequence, {
            resolve: () => { clearTimeout(timeout); waiters.current.delete(request.sequence); resolve(); },
            reject: error => { clearTimeout(timeout); waiters.current.delete(request.sequence); reject(error); },
          });
        });
      },
      finish: () => callbacks.current.onEnd(),
      fail: error => callbacks.current.onError(error instanceof Error ? error.message : String(error)),
    });
    running.current = { generation, transport, mode, stop };
    return () => {
      running.current = undefined;
      stop();
      for (const waiter of waiters.current.values()) waiter.reject(new DOMException("Playback stopped.", "AbortError"));
      waiters.current.clear();
    };
  }, [document, generation, from, start, end, fps, mode, emitProgress]);

  const loaded = useCallback((entry: NleStudioProgrammeProjection, element: HTMLIFrameElement) => {
    const page: Mounted = { element, generation: entry.generation, revision: 0 };
    mounted.current.set(entry.generation, page);
    pushSegmentsToPage(page, entry.generation);
    setInstallation(value => value + 1);
    send();
  }, [pushSegmentsToPage, send]);

  const activeDeviceStatus: ProgrammeDeviceStatus | undefined = deviceStatus !== undefined && deviceStatus.generation === generation
    ? { state: deviceStatus.state, message: deviceStatus.message }
    : undefined;
  const activeError = error?.generation === generation && error?.frame === target ? error : undefined;
  const failure = activeError?.message;
  const failureFrame = activeError?.frame;
  const waiting = shouldWaitForPreviewPrep({
    seeking,
    scrubbing,
    generation,
    ready,
    deviceStatus: activeDeviceStatus,
    failure,
  });
  useEffect(() => {
    if (!waiting || generation === undefined) return;
    const timer = window.setTimeout(() => setError({ generation, frame: target, message: nleT("error.previewPrepTimeout") }), 15_000);
    return () => window.clearTimeout(timer);
  }, [waiting, generation, target]);

  const recoverPreview = useCallback(() => {
    const latest = current.current.programme;
    installErrorRemounted.current = undefined;
    setDeviceStatus(undefined);
    setGpuBusyGeneration(undefined);
    setError(undefined);
    if (latest === undefined) return;
    const safeFrame = clampPreviewTarget(current.current.target, current.current.playbackEnd);
    mounted.current.clear();
    updating.current = undefined;
    setActive(undefined);
    presentedRef.current = undefined;
    setPresented(undefined);
    setSurface({ ...latest, document: `${resolveStudioUrl(latest.document)}?frame=${safeFrame}` });
    setMountRevision(value => value + 1);
    setInstallation(value => value + 1);
  }, []);

  const clearSegmentCache = useCallback(() => clearPreviewCache(), []);

  return {
    visible, loaded, unlockAudio, failure, failureFrame, deviceStatus: activeDeviceStatus, recoverPreview, sourceExtent,
    setLiveTransform,
    clearSegmentCache,
    mountRevision,
    documents: surface === undefined ? [] : [surface],
  };
}
