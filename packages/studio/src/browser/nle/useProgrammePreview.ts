import type { NleCanvas, NlePictureExtent, NlePicturePlacement, NlePictureRect } from "@hypit/nle";
import type { PictureNodeOverride } from "@hypit/picture-program";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  nleStudioPreviewTierScale,
  programmeAudioSampleRate,
  programmePictureOpacity,
  programmePictureTransform,
} from "@hypit/nle/session/shared";
import type {
  NleStudioProgrammeProjection,
  NleStudioPictureTransform,
  NleStudioRenderSegmentsProjection,
  ParentToProgrammeMessage,
  ProgrammeToParentMessage,
} from "@hypit/nle/session/protocol";
import { useGpuLeaseCoordinator } from "../gpu-lease-coordinator.js";
import { notifyGpuContextRestored } from "../shared/gpu-context-recovery.js";
import { useNleClient } from "./api.js";
import { nleT } from "./i18n.js";
import type { PlayheadClock } from "./playhead-clock.js";
import { playProgramme, prewarmProgrammeAudio, type ProgrammePlaybackMode } from "./programme-playback.js";
import type { ProgrammeWorkerHost } from "./programme-worker-host.js";

/** How long a stopped picture stays up before it is drawn again in full quality. */
const PAUSE_SETTLE_MS = 150;

function clampPreviewTarget(raw: number, playbackEnd: number): number {
  return Math.max(0, Math.min(Math.floor(raw), Math.max(0, playbackEnd - 1)));
}

export type ProgrammeDeviceStatus = {
  readonly state: "recovering" | "failed";
  readonly message: string;
  readonly guidance?: string;
  readonly failureKind?: "secure-context" | "adapter-unavailable" | "device-lost" | "unknown";
};

function localizedDeviceFailureCopy(data: {
  readonly state: "recovering" | "failed";
  readonly failureKind?: "secure-context" | "adapter-unavailable" | "device-lost" | "unknown";
  readonly message?: string;
}): { readonly message: string; readonly guidance?: string } {
  if (data.state === "recovering") {
    return {
      message: typeof data.message === "string" && data.message.length > 0
        ? data.message
        : nleT("error.previewRecovering"),
    };
  }
  switch (data.failureKind) {
    case "secure-context":
      return {
        message: nleT("error.previewSecureContext"),
        guidance: nleT("error.previewSecureContextGuide"),
      };
    case "adapter-unavailable":
      return {
        message: nleT("error.previewAdapterUnavailable"),
        guidance: nleT("error.previewAdapterUnavailableGuide"),
      };
    case "device-lost":
      return {
        message: nleT("error.previewDeviceLost"),
        guidance: nleT("error.previewDeviceLostGuide"),
      };
    default:
      return {
        message: typeof data.message === "string" && data.message.length > 0
          ? data.message
          : nleT("error.previewInterrupted"),
        guidance: nleT("error.previewDeviceLostGuide"),
      };
  }
}

type Mounted = {
  readonly host: ProgrammeWorkerHost;
  generation: string;
  editable?: ReadonlyMap<string, NlePictureRect>;
  overridden?: boolean;
  sent?: { readonly frame: number; readonly sequence: number; readonly transport?: number };
};

export function useProgrammePreview(
  programme: NleStudioProgrammeProjection | undefined,
  canvas: NleCanvas | undefined,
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
    readonly onHardwareGpu?: (hardwareGpu: boolean) => void;
    readonly onProgress?: (progress: { readonly sent: number; readonly shown: number }) => void;
    readonly onEnd: () => void;
    readonly onError: (message: string) => void;
  },
) {
  const client = useNleClient();
  const [surface, setSurface] = useState<NleStudioProgrammeProjection>();
  const [installation, setInstallation] = useState(0);
  const [mountRevision, setMountRevision] = useState(0);
  const mountRevisionRef = useRef(mountRevision);
  mountRevisionRef.current = mountRevision;
  const installErrorRemounted = useRef<string | undefined>(undefined);
  const [active, setActive] = useState<NleStudioProgrammeProjection>();
  const [presented, setPresented] = useState<{ generation: string; target: number; frame: number; frameCount: number }>();
  const presentedRef = useRef<{ generation: string; target: number; frame: number; frameCount: number }>(undefined);
  const [error, setError] = useState<{ generation: string; frame: number; message: string }>();
  const errorRef = useRef<{ generation: string; frame: number; message: string }>(undefined);
  errorRef.current = error;
  const [deviceStatus, setDeviceStatus] = useState<{
    generation: string;
    mountRevision: number;
    state: "recovering" | "failed";
    message: string;
    guidance?: string;
    failureKind?: "secure-context" | "adapter-unavailable" | "device-lost" | "unknown";
  }>();
  const [gpuBusy, setGpuBusy] = useState<{ generation: string; mountRevision: number }>();
  const gpuLease = useGpuLeaseCoordinator();
  const [hibernated, setHibernated] = useState<boolean>(() => gpuLease.getHibernationState().hibernated);
  const mounted = useRef<Mounted>(undefined);
  const compositionSamples = useRef<{ readonly composition: string; readonly samples: ReadonlyMap<string, NlePictureExtent> }>(undefined);
  const sequence = useRef(0);
  const interaction = useRef<{
    composition: string;
    frame: number;
    transforms: readonly NleStudioPictureTransform[];
  }>(undefined);
  const nodeOverrideState = useRef<{
    generation: string;
    frame?: number;
    overrides: readonly PictureNodeOverride[];
  }>(undefined);
  const waiters = useRef(new Map<number, { resolve: () => void; reject: (error: Error) => void }>());
  const progress = useRef({ sent: 0, shown: 0 });
  const lastProgressAt = useRef(0);
  const lastPlayheadLeaseAt = useRef(0);
  const playheadLeaseTimer = useRef<number | undefined>(undefined);
  const pendingSendRaf = useRef<number | undefined>(undefined);
  const settleTimer = useRef<number | undefined>(undefined);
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
  const visible = active?.composition === programme?.composition ? active : undefined;
  const { from, fps, muted, mode } = playback;
  const isPlaying = from !== undefined;
  const deviceUnavailable = programme !== undefined
    && (
      (deviceStatus?.generation === programme.generation && deviceStatus.mountRevision === mountRevision)
      || (gpuBusy?.generation === programme.generation && gpuBusy.mountRevision === mountRevision)
    );
  const target = from !== undefined ? Math.max(0, Math.floor(from)) : clampPreviewTarget(playheadClock.read(), playbackEnd);
  const current = useRef({ programme, canvas, visible, target, seeking, scrubbing, playbackEnd, isPlaying, deviceUnavailable });
  current.current = { programme, canvas, visible, target, seeking, scrubbing, playbackEnd, isPlaying, deviceUnavailable };

  const postToPage = useCallback((page: Mounted | undefined, message: ParentToProgrammeMessage) => {
    page?.host.send(message);
  }, []);

  const pushSegmentsToPage = useCallback((page: Mounted | undefined, generation: string) => {
    const segs = latestSegmentsRef.current;
    const prog = current.current.programme;
    if (page === undefined || page.generation !== generation) return;
    const matched = segs !== undefined
      && prog !== undefined
      && prog.draft === undefined
      && segs.composition === prog.composition
      && segs.projectRevision === prog.revision
      ? segs : undefined;
    postToPage(page, {
      kind: "programme-segments",
      generation,
      ...(matched === undefined ? {} : { segments: matched }),
    });
  }, [postToPage]);

  const flushLiveOverrides = useCallback((page: Mounted | undefined, target: number, draft: boolean) => {
    if (!page?.sent || page.sent.frame !== target || page.sent.transport !== undefined
      || page.generation !== current.current.programme?.generation) return;
    const transforms = !draft ? interaction.current?.transforms : undefined;
    const nodeOverrides = nodeOverrideState.current?.generation === page.generation
      && (nodeOverrideState.current.frame === undefined || nodeOverrideState.current.frame === target)
      ? nodeOverrideState.current.overrides : undefined;
    const hasAny = (transforms?.length ?? 0) > 0 || (nodeOverrides?.length ?? 0) > 0;
    if (!hasAny && !page.overridden) return;
    page.overridden = hasAny;
    postToPage(page, {
      kind: "programme-override",
      generation: page.generation,
      sequence: page.sent.sequence,
      frame: target,
      ...(draft ? {} : { transforms: transforms ?? [] }),
      nodeOverrides: nodeOverrides ?? [],
    });
  }, [postToPage]);

  // Keep absolute values through a same-frame installation. The new window resolves
  // its own node addresses and the first seek already includes outstanding gestures.
  const previewPlacements = useCallback((placements: ReadonlyMap<string, NlePicturePlacement>) => {
    const { visible, canvas: previewCanvasSize, target, programme, deviceUnavailable, isPlaying, scrubbing } = current.current;
    const page = mounted.current;
    const transforms: NleStudioPictureTransform[] = [];
    if (placements.size > 0) {
      if (!page || !visible || !programme || !previewCanvasSize || !page.editable || visible.composition !== programme.composition
        || visible.draft || programme.draft || isPlaying || scrubbing || deviceUnavailable
        || (presentedRef.current?.target !== target && interaction.current?.frame !== target)) return false;
      for (const [item, placement] of placements) {
        const sample = page.editable.get(item);
        if (!sample) return false;
        transforms.push(programmePictureTransform(item, placement.frame, placement.transform, sample, previewCanvasSize));
      }
      interaction.current = { composition: visible.composition, frame: target, transforms };
    } else {
      interaction.current = undefined;
    }
    flushLiveOverrides(page, target, Boolean(programme?.draft));
    return true;
  }, [flushLiveOverrides]);

  const previewOpacity = useCallback((item: string | undefined, opacity: number | undefined) => {
    const { visible, target, programme, deviceUnavailable, isPlaying, scrubbing } = current.current;
    const page = mounted.current;
    if (item !== undefined && opacity !== undefined) {
      if (!page || !visible || !programme || !page.editable || visible.composition !== programme.composition
        || visible.draft || programme.draft || isPlaying || scrubbing || deviceUnavailable
        || (presentedRef.current?.target !== target && interaction.current?.frame !== target)) return false;
      if (!page.editable.has(item)) return false;
      interaction.current = {
        composition: visible.composition,
        frame: target,
        transforms: [programmePictureOpacity(item, opacity)],
      };
    } else {
      interaction.current = undefined;
    }
    flushLiveOverrides(page, target, Boolean(programme?.draft));
    return true;
  }, [flushLiveOverrides]);

  const previewNodeOverrides = useCallback((gen: string, overrides: readonly PictureNodeOverride[]) => {
    const { target, programme, deviceUnavailable, isPlaying, scrubbing } = current.current;
    const page = mounted.current;
    if (overrides.length > 0) {
      if (!page || !programme || page.generation !== gen || programme.generation !== gen
        || scrubbing || deviceUnavailable
        || (!isPlaying && presentedRef.current?.target !== target && nodeOverrideState.current?.frame !== target)) return false;
      nodeOverrideState.current = { generation: gen, ...(isPlaying ? {} : { frame: target }), overrides };
    } else {
      if (nodeOverrideState.current?.generation === gen) nodeOverrideState.current = undefined;
    }
    flushLiveOverrides(page, target, Boolean(programme?.draft));
    return true;
  }, [flushLiveOverrides]);

  const send = useCallback(() => {
    const { programme, target, seeking } = current.current;
    if (!programme || running.current?.generation === programme.generation) return;
    const { generation } = programme;
    const page = mounted.current;
    if (!page || page.generation !== generation || (!seeking && page.sent?.transport === undefined)
      || (page.sent?.frame === target && page.sent.transport === undefined)) return;
    const request = { frame: target, sequence: ++sequence.current };
    page.sent = request;
    const live = interaction.current;
    const transforms = live?.composition === programme.composition && live.frame === target && !programme.draft
      ? live.transforms : undefined;
    const liveNodes = nodeOverrideState.current;
    const nodeOverrides = liveNodes?.generation === generation
      && (liveNodes.frame === undefined || liveNodes.frame === target)
      ? liveNodes.overrides : undefined;
    page.overridden = (transforms?.length ?? 0) > 0 || (nodeOverrides?.length ?? 0) > 0;
    postToPage(page, {
      kind: "programme-seek",
      generation,
      ...request,
      ...(transforms ? { transforms } : {}),
      ...(nodeOverrides ? { nodeOverrides } : {}),
    });
  }, [postToPage]);

  const scheduleSend = useCallback(() => {
    clearTimeout(settleTimer.current);
    const { programme, target } = current.current;
    const sent = mounted.current?.sent;
    if (sent?.transport !== undefined && sent.frame === target && running.current === undefined && !programme?.draft) {
      // Playback just stopped here. Its last frame stays up; the full-quality one follows if nothing else happens.
      settleTimer.current = window.setTimeout(send, PAUSE_SETTLE_MS);
      return;
    }
    if (pendingSendRaf.current !== undefined) return;
    pendingSendRaf.current = requestAnimationFrame(() => {
      pendingSendRaf.current = undefined;
      send();
    });
  }, [send]);

  const schedulePlayheadLease = useCallback((playheadFrame: number) => {
    const { programme: latest, isPlaying: playingNow, deviceUnavailable: unavailable } = current.current;
    if (latest === undefined || playingNow || unavailable) return;
    const now = performance.now();
    const elapsed = now - lastPlayheadLeaseAt.current;
    if (elapsed >= 500) {
      if (playheadLeaseTimer.current !== undefined) {
        clearTimeout(playheadLeaseTimer.current);
        playheadLeaseTimer.current = undefined;
      }
      lastPlayheadLeaseAt.current = now;
      client.reportPreviewPlayhead({ playheadFrame, active: current.current.scrubbing });
      return;
    }
    if (playheadLeaseTimer.current !== undefined) return;
    playheadLeaseTimer.current = window.setTimeout(() => {
      playheadLeaseTimer.current = undefined;
      const latestState = current.current;
      if (latestState.programme === undefined || latestState.isPlaying || latestState.deviceUnavailable) return;
      lastPlayheadLeaseAt.current = performance.now();
      client.reportPreviewPlayhead({ playheadFrame: latestState.target, active: latestState.scrubbing });
    }, 500 - elapsed);
  }, [client]);

  const receiveMessage = useCallback((sourceHost: ProgrammeWorkerHost, data: ProgrammeToParentMessage) => {
      const { programme, target, seeking } = current.current;
      if (!data || typeof data !== "object" || typeof data.kind !== "string") return;
      const shared = mounted.current;
      if (shared === undefined || shared.host !== sourceHost) return;
      if (data.kind === "programme-override-error") {
        if (shared.generation === data.generation && shared.sent?.sequence === data.sequence) {
          delete shared.editable;
          shared.overridden = false;
          interaction.current = undefined;
          nodeOverrideState.current = undefined;
          callbacks.current.onError(data.message);
        }
        return;
      }
      if (data.kind === "programme-slow-frame"
        && typeof data.frame === "number" && typeof data.durationMs === "number") {
        client.reportPreviewPlayhead({ slowFrame: data.frame, durationMs: data.durationMs });
        return;
      }
      if (data.kind === "programme-segment-broken") {
        client.reportBrokenSegment(data.signature);
        return;
      }
      if (data.kind === "programme-installed") {
        shared.generation = data.generation;
        if (nodeOverrideState.current?.generation !== data.generation) nodeOverrideState.current = undefined;
        shared.overridden = false;
        delete shared.sent;
        setInstallation(value => value + 1);
        if (programme?.generation !== data.generation) return;
        installErrorRemounted.current = undefined;
        pushSegmentsToPage(shared, data.generation);
        send();
        return;
      }
      if (data.kind === "programme-install-error") {
        const failed = typeof data.target === "string" ? data.target : data.generation;
        const latest = current.current.programme;
        if (latest !== undefined && failed !== undefined && latest.generation !== failed) {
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
        mounted.current = undefined;
        setActive(undefined);
        presentedRef.current = undefined;
        setPresented(undefined);
        setDeviceStatus(undefined);
        setGpuBusy(undefined);
        setSurface(latest === undefined ? undefined : { ...latest, document: `${client.resolveUrl(latest.document)}?frame=${safeFrame}` });
        setMountRevision(value => value + 1);
        setInstallation(value => value + 1);
        return;
      }
      if (data.kind === "programme-device-state" && typeof data.generation === "string") {
        if (data.state === "ready") {
          if (typeof data.hardwareGpu === "boolean") callbacks.current.onHardwareGpu?.(data.hardwareGpu);
          setGpuBusy(undefined);
          setDeviceStatus(undefined);
          setError(current => (current?.generation === data.generation ? undefined : current));
          return;
        }
        if (data.state === "recovering" || data.state === "failed") {
          interaction.current = undefined;
          nodeOverrideState.current = undefined;
          shared.overridden = false;
          if (data.gpuBusy !== false) setGpuBusy({ generation: data.generation, mountRevision: mountRevisionRef.current });
          const silentRecovery = data.state === "recovering" && data.silent === true;
          if (!silentRecovery) {
            const run = running.current;
            if (run !== undefined && run.generation === data.generation) {
              for (const waiter of waiters.current.values()) waiter.reject(new DOMException("Preview display reset.", "AbortError"));
              waiters.current.clear();
              run.stop();
            }
            const copy = localizedDeviceFailureCopy({
              state: data.state,
              ...(data.failureKind === undefined ? {} : { failureKind: data.failureKind }),
              ...(data.message === undefined ? {} : { message: data.message }),
            });
            setDeviceStatus({
              generation: data.generation,
              mountRevision: mountRevisionRef.current,
              state: data.state,
              message: copy.message,
              ...(copy.guidance === undefined ? {} : { guidance: copy.guidance }),
              ...(data.failureKind === undefined ? {} : { failureKind: data.failureKind }),
            });
          }
          return;
        }
      }
      if (data.kind !== "programme-presented" && data.kind !== "programme-error") return;
      const page = shared;
      if (page.generation !== data.generation || !page.sent || programme?.generation !== data.generation) return;
      if (data.kind === "programme-presented" && Array.isArray(data.samples) && programme !== undefined) {
        const samples = new Map<string, NlePictureExtent>();
        for (const entry of data.samples) {
          if (!Array.isArray(entry)) continue;
          const [item, extent] = entry;
          if (typeof item === "string" && extent && Number.isFinite(extent.width) && extent.width > 0
            && Number.isFinite(extent.height) && extent.height > 0) samples.set(item, extent);
        }
        compositionSamples.current = { composition: programme.composition, samples };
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
        installErrorRemounted.current = undefined;
        if (errorRef.current !== undefined) setError(undefined);
        page.editable = new Map(data.editable);
        const nextPresented = { generation: programme.generation, target, frame: data.frame, frameCount: data.frameCount };
        presentedRef.current = nextPresented;
        if (!current.current.scrubbing || current.current.visible?.generation !== programme.generation) {
          setPresented(nextPresented);
        }
      }
  }, [client, emitProgress, pushSegmentsToPage, send]);

  useLayoutEffect(() => {
    if (isPlaying || scrubbing || programme?.draft || interaction.current?.composition !== programme?.composition
      || interaction.current?.frame !== target) interaction.current = undefined;
    if (scrubbing || nodeOverrideState.current?.generation !== programme?.generation
      || (!isPlaying && nodeOverrideState.current?.frame !== undefined && nodeOverrideState.current.frame !== target)) {
      nodeOverrideState.current = undefined;
    }
  }, [isPlaying, scrubbing, programme?.draft, programme?.composition, programme?.generation, target]);
  const generation = programme?.generation;
  const visibleGeneration = visible?.generation;
  const ready = generation !== undefined && mounted.current?.generation === generation
    && presented?.generation === generation && presented.target === target;
  useLayoutEffect(() => {
    if (programme === undefined || compositionSamples.current?.composition !== programme.composition) {
      compositionSamples.current = undefined;
    }
    if (presentedRef.current?.generation !== generation) {
      presentedRef.current = undefined;
      setPresented(undefined);
      if (mounted.current !== undefined) delete mounted.current.sent;
    }
    if (programme === undefined || surface === undefined) {
      mounted.current = undefined;
      setDeviceStatus(undefined);
      setGpuBusy(undefined);
      setSurface(programme === undefined ? undefined : {
        ...programme, document: `${client.resolveUrl(programme.document)}?frame=${current.current.target}`,
      });
    }
  }, [client, generation, programme, surface]);
  useEffect(() => {
    // Declaratively sync the desired generation to ProgrammeWorkerHost (Single Owner of
    // reconciliation, Phase-2 atomicity, and idempotency).
    if (programme === undefined || surface === undefined) return;
    const page = mounted.current;
    if (!page?.host.isConnected) return;
    postToPage(page, {
      kind: "programme-update",
      generation: programme.generation,
      frame: current.current.target,
      base: new URL("./", new URL(client.resolveUrl(programme.document), location.href)).href,
    });
  }, [client, programme, surface, installation, postToPage]);
  useEffect(() => {
    if (programme === undefined) return;
    const page = mounted.current;
    if (page === undefined || page.generation !== programme.generation) return;
    postToPage(page, {
      kind: "programme-density",
      generation: programme.generation,
      density: nleStudioPreviewTierScale[programme.tier],
    });
  }, [programme?.generation, programme?.tier, postToPage]);
  useEffect(() => {
    if (programme === undefined || programme.proxyGeneration === undefined) return;
    const page = mounted.current;
    if (page === undefined || page.generation !== programme.generation) return;
    postToPage(page, {
      kind: "programme-renditions",
      generation: programme.generation,
    });
  }, [programme?.generation, programme?.proxyGeneration, postToPage]);
  useEffect(() => {
    if (programme === undefined) return;
    pushSegmentsToPage(mounted.current, programme.generation);
  }, [programme?.generation, programme?.revision, programme?.draft, renderSegments, pushSegmentsToPage]);
  useLayoutEffect(() => {
    if (!scrubbing && presentedRef.current !== undefined) {
      setPresented(prev => prev === presentedRef.current ? prev : presentedRef.current);
    }
  }, [scrubbing]);
  useLayoutEffect(() => {
    if (ready) setActive(programme);
  }, [ready, programme]);
  useEffect(() => {
    if (generation === undefined) setActive(undefined);
    scheduleSend();
  }, [generation, installation, target, seeking, from, scheduleSend]);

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
    clearTimeout(settleTimer.current);
    if (playheadLeaseTimer.current !== undefined) clearTimeout(playheadLeaseTimer.current);
  }, []);

  // Background rendering stays paused for as long as playback runs. The playhead is reported separately.
  useEffect(() => {
    if (programme === undefined) return;
    if (playheadLeaseTimer.current !== undefined) {
      clearTimeout(playheadLeaseTimer.current);
      playheadLeaseTimer.current = undefined;
    }
    lastPlayheadLeaseAt.current = performance.now();
    client.reportPreviewPlayhead({ playheadFrame: current.current.target, active: isPlaying });
    if (!isPlaying) return;
    const releasePause = gpuLease.acquireBackgroundPrerenderPause();
    return () => {
      releasePause();
      lastPlayheadLeaseAt.current = performance.now();
      client.reportPreviewPlayhead({ playheadFrame: current.current.target, active: false });
    };
  }, [client, gpuLease, programme?.generation, isPlaying]);

  useEffect(() => {
    if (programme === undefined || isPlaying) return;
    schedulePlayheadLease(target);
  }, [programme?.generation, isPlaying, target, schedulePlayheadLease]);

  const sourceExtent = useCallback((item: string) => {
    const composition = current.current.programme?.composition;
    return composition !== undefined && compositionSamples.current?.composition === composition
      ? compositionSamples.current.samples.get(item)
      : undefined;
  }, []);

  useEffect(() => {
    if (visibleGeneration === undefined || visible === undefined) return;
    client.activateProgrammeDocument(visible.document);
  }, [client, visibleGeneration, visible]);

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

  const resumeAudioContext = useCallback((): Promise<AudioContextState | undefined> => {
    const context = ensureAudioContext();
    if (context === undefined || audio.current === undefined || context.state === "closed") {
      return Promise.resolve(undefined);
    }
    audio.current.output.gain.value = callbacks.current.muted ? 0 : 1;
    if (context.state === "running") return Promise.resolve("running");
    return context.resume().then(() => context.state).catch(() => undefined);
  }, [ensureAudioContext]);

  const unlockAudio = useCallback(() => {
    void resumeAudioContext();
  }, [resumeAudioContext]);

  // Silently wake the hardware audio device on the first trusted user gesture so cold OS
  // audio-service startup (e.g. Windows WASAPI) finishes before the user presses Play.
  useEffect(() => {
    if (mode !== "realtime" || typeof window === "undefined" || typeof AudioContext === "undefined") return;
    if (audio.current?.context.state === "running") return;
    const controller = new AbortController();
    let inFlight = false;
    const onGesture = (event: Event) => {
      if (!event.isTrusted || controller.signal.aborted || inFlight) return;
      if (typeof navigator !== "undefined" && navigator.userActivation !== undefined && !navigator.userActivation.isActive) {
        return;
      }
      if (audio.current?.context.state === "running") {
        controller.abort();
        return;
      }
      inFlight = true;
      void resumeAudioContext().then(state => {
        inFlight = false;
        if (state === "running") controller.abort();
      });
    };
    const options: AddEventListenerOptions = { capture: true, passive: true, signal: controller.signal };
    window.addEventListener("pointerdown", onGesture, options);
    window.addEventListener("keydown", onGesture, options);
    return () => controller.abort();
  }, [mode, resumeAudioContext]);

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
        document: client.resolveUrl(document),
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
  }, [client, document, isPlaying, scrubbing, prewarmFrame, prewarmEnd, fps, mode, ensureAudioContext]);
  useEffect(() => {
    if (from === undefined || start === undefined || end === undefined || generation === undefined || document === undefined) return;
    const page = mounted.current;
    if (page?.generation !== generation) return;
    clearTimeout(settleTimer.current);
    const transport = ++sequence.current;
    progress.current = { sent: 0, shown: 0 };
    emitProgress(true);
    const stop = playProgramme({ document: client.resolveUrl(document), start, end, fps, mode,
      audio: mode === "realtime" ? audio.current : undefined,
      present(frame, advancing) {
        const request = { frame, sequence: ++sequence.current, transport };
        page.sent = request;
        const kind = mode === "render-locked" ? "programme-seek" : (advancing ? "programme-play" : "programme-seek");
        const policyMode = mode === "render-locked" ? "render-locked" : (advancing ? "realtime" : "paused");
        const liveNodes = nodeOverrideState.current;
        const nodeOverrides = liveNodes?.generation === generation && liveNodes.overrides.length > 0
          ? liveNodes.overrides : undefined;
        postToPage(page, { kind, generation, policyMode, ...request, ...(nodeOverrides ? { nodeOverrides } : {}) });
        progress.current.sent += 1;
        emitProgress();
        const now = performance.now();
        if (now - lastPlayheadLeaseAt.current >= 1_000) {
          lastPlayheadLeaseAt.current = now;
          client.reportPreviewPlayhead({ playheadFrame: frame, active: true });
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
  }, [client, document, generation, from, start, end, fps, mode, emitProgress]);

  const loaded = useCallback((entry: NleStudioProgrammeProjection, host: ProgrammeWorkerHost) => {
    const page: Mounted = { host, generation: entry.generation };
    mounted.current = page;
    pushSegmentsToPage(page, entry.generation);
    setInstallation(value => value + 1);
    send();
  }, [pushSegmentsToPage, send]);

  const workerUrl = client.resolveUrl("api/programme-runtime/picture-worker.js");

  const activeDeviceStatus: ProgrammeDeviceStatus | undefined =
    deviceStatus !== undefined
    && deviceStatus.generation === generation
    && deviceStatus.mountRevision === mountRevision
    ? {
        state: deviceStatus.state,
        message: deviceStatus.message,
        ...(deviceStatus.guidance === undefined ? {} : { guidance: deviceStatus.guidance }),
        ...(deviceStatus.failureKind === undefined ? {} : { failureKind: deviceStatus.failureKind }),
      }
    : undefined;
  const activeError = error?.generation === generation && error?.frame === target ? error : undefined;
  const failure = activeError?.message;
  const failureFrame = activeError?.frame;
  const waiting = seeking
    && !scrubbing
    && !hibernated
    && generation !== undefined
    && !ready
    && activeDeviceStatus === undefined
    && failure === undefined;
  useEffect(() => {
    const sync = (state: { readonly hibernated: boolean }) => {
      setHibernated(state.hibernated);
      if (state.hibernated && running.current !== undefined) {
        const run = running.current;
        running.current = undefined;
        run.stop();
        callbacks.current.onEnd();
      }
    };
    sync(gpuLease.getHibernationState());
    return gpuLease.subscribeHibernationState(sync);
  }, [gpuLease]);
  useEffect(() => {
    if (!waiting || generation === undefined) return;
    const timer = window.setTimeout(() => setError({ generation, frame: target, message: nleT("error.previewPrepTimeout") }), 15_000);
    return () => window.clearTimeout(timer);
  }, [waiting, generation, target]);

  const recoverPreview = useCallback(() => {
    notifyGpuContextRestored();
    const latest = current.current.programme;
    installErrorRemounted.current = undefined;
    setDeviceStatus(undefined);
    setGpuBusy(undefined);
    setError(undefined);
    if (latest === undefined) return;
    const safeFrame = clampPreviewTarget(current.current.target, current.current.playbackEnd);
    mounted.current = undefined;
    setActive(undefined);
    presentedRef.current = undefined;
    setPresented(undefined);
    setSurface({ ...latest, document: `${client.resolveUrl(latest.document)}?frame=${safeFrame}` });
    setMountRevision(value => value + 1);
    setInstallation(value => value + 1);
  }, [client]);

  const clearSegmentCache = useCallback(() => client.clearPreviewCache(), [client]);

  return {
    visible, loaded, receiveMessage, workerUrl, unlockAudio, failure, failureFrame, deviceStatus: activeDeviceStatus, hibernated, recoverPreview, sourceExtent,
    previewPlacements, previewOpacity, previewNodeOverrides,
    clearSegmentCache,
    mountRevision,
    documents: surface === undefined ? [] : [surface],
  };
}
