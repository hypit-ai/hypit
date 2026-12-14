import type {
  NleStudioProgrammePresentation,
  NleStudioProgrammeSample,
  NleStudioProgrammeSourceRendition,
  NleStudioRenderSegmentEntry,
  NleStudioRenderSegmentsProjection,
  ParentToProgrammeMessage,
  ProgrammeToParentMessage,
} from "./protocol.js";

export type ProgrammeDriverInit = {
  readonly generation: string;
  readonly background: string;
  readonly presentation: NleStudioProgrammePresentation;
};

type FrameRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-seek" | "programme-play" }>;
type UpdateRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-update" }>;

type FrameProgramOptions = {
  density: number;
  draft: boolean;
  sourceRenditions: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
  lookAhead: number;
  frameBase: string;
  policyMode?: "realtime" | "paused" | "render-locked";
};

type DeviceStateDetail = {
  readonly state: "idle" | "ready" | "recovering" | "failed";
  readonly recovered?: boolean;
  readonly silent?: boolean;
  readonly gpuBusy?: boolean;
  readonly message?: string;
};

type HypitFrameProgramApi = {
  readonly frameCount: number;
  readonly revision: number;
  readonly supportsSegmentDecode?: boolean;
  update(update: unknown): unknown;
  getDeviceState?(): "idle" | "ready" | "recovering" | "failed";
  onDeviceState?(listener: (detail: DeviceStateDetail) => void): () => void;
  recoverDevice?(): boolean;
  warmFrame?(frame: number, options: FrameProgramOptions): void;
  seekFrame(frame: number, options: FrameProgramOptions, signal: AbortSignal): Promise<unknown>;
  playFrame(frame: number, options: FrameProgramOptions, signal: AbortSignal): Promise<unknown>;
  setLiveTransforms?(entries: readonly (readonly [string, readonly number[]])[] | null): void;
  renderLiveFrame?(frame: number, options: FrameProgramOptions, signal: AbortSignal): Promise<unknown>;
  prefetchSegment?(signature: string, url: string): void;
  presentSegmentFrame?(
    signature: string,
    url: string,
    localFrame: number,
    density: number,
    signal: AbortSignal,
  ): Promise<boolean>;
};

/**
 * Self-contained, strictly-typed browser driver injected into sandboxed programme documents.
 * Must remain free of outer module-level runtime captures so it can be serialized into `<script>`.
 */
export function runProgrammeDriver(init: ProgrammeDriverInit): void {
  let generation = init.generation;
  let base = "./";
  let coverage = {
    key: init.presentation.window,
    start: init.presentation.start,
    end: init.presentation.end,
    frameCount: init.presentation.frameCount,
  };
  let options: FrameProgramOptions = {
    density: init.presentation.density,
    draft: init.presentation.draft,
    sourceRenditions: init.presentation.sourceRenditions,
    lookAhead: init.presentation.lookAhead,
    frameBase: `./windows/${coverage.key}/source`,
  };
  let width = init.presentation.width;
  let height = init.presentation.height;
  let fps = init.presentation.fps;
  let samples: readonly NleStudioProgrammeSample[] = init.presentation.samples;
  let itemNodes: Readonly<Record<string, string>> = init.presentation.itemNodes ?? {};
  let livePreparedFrame: number | undefined;
  let liveTransformRaf: number | undefined;
  let liveTransformDirty = false;
  let liveTransformRunning = false;

  const root = document.getElementById("hypit-program") as HTMLElement | null;
  const player = (window as unknown as { __hypitFrameProgram: HypitFrameProgramApi }).__hypitFrameProgram;
  if (!root || !player) return;

  let segmentMap: NleStudioRenderSegmentsProjection | null = null;
  const reportedSlowSegments = new Set<string>();

  const resolveSegmentUrl = (rel: string | undefined): string => {
    if (!rel) return "";
    // Segment URLs are session-relative (api/programme-segments/<sig>.mp4); base is api/programme/<gen>/.
    const relFromProgramme = rel.startsWith("api/") ? `../../${rel.slice(4)}` : rel;
    return new URL(relFromProgramme, new URL(base, location.href)).href;
  };

  function segmentAt(frame: number): NleStudioRenderSegmentEntry | null {
    const list = segmentMap?.segments;
    if (!list || list.length === 0) return null;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = list[mid]!;
      if (frame < seg.startFrame) hi = mid - 1;
      else if (frame >= seg.endFrameExclusive) lo = mid + 1;
      else return seg;
    }
    return null;
  }

  function prefetchUpcomingSegment(frame: number, currentSeg: NleStudioRenderSegmentEntry): void {
    if (!segmentMap?.segments || !player.supportsSegmentDecode) return;
    if (currentSeg.endFrameExclusive - frame > Math.ceil(fps * 1.5)) return;
    const next = segmentMap.segments[currentSeg.index + 1];
    if (next && next.status === "clean" && next.url) {
      player.prefetchSegment?.(next.signature, resolveSegmentUrl(next.url));
    } else if (next) {
      const nextLocal = next.startFrame - coverage.start;
      if (nextLocal >= 0 && nextLocal < player.frameCount) {
        player.warmFrame?.(nextLocal, options);
      }
    }
  }

  for (const element of [document.documentElement, document.body]) {
    element.style.width = "100%";
    element.style.height = "100%";
    element.style.background = init.background;
    element.style.touchAction = "none";
  }
  addEventListener("wheel", (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) event.preventDefault();
  }, { passive: false });
  const preventGesture = (event: Event) => { event.preventDefault(); };
  addEventListener("gesturestart", preventGesture, { passive: false });
  addEventListener("gesturechange", preventGesture, { passive: false });
  addEventListener("gestureend", preventGesture, { passive: false });
  root.style.cssText += `;width:${width}px;height:${height}px;transform-origin:0 0`;
  const fit = (): void => {
    const scaleX = innerWidth / width;
    const scaleY = innerHeight / height;
    const maxScale = Math.max(scaleX, scaleY);
    if (maxScale > 0 && Math.abs(scaleX - scaleY) / maxScale <= 0.02) {
      root.style.transform = `translate(0px,0px) scale(${scaleX},${scaleY})`;
      return;
    }
    const scale = Math.min(scaleX, scaleY);
    const x = (innerWidth - width * scale) / 2;
    const y = (innerHeight - height * scale) / 2;
    root.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
  };
  fit();
  addEventListener("resize", fit);

  let pending: FrameRequest | undefined;
  let active: { readonly controller: AbortController; readonly request?: FrameRequest } | undefined;
  let pendingUpdate: UpdateRequest | undefined;
  let deferredRequest: FrameRequest | undefined;
  let sequence = 0;
  let reportedSamples = false;
  let prefetched: number | undefined;
  let prefetchController: AbortController | undefined;
  let lastPresentedFrame: number | undefined;
  let lastWasPlaying = false;

  const report = (value: ProgrammeToParentMessage): void => {
    parent.postMessage(value, location.origin);
  };

  player.onDeviceState?.((detail) => {
    if (detail.state === "recovering") {
      if (active?.request && active.request.kind === "programme-seek" && !active.request.internal) {
        deferredRequest = active.request;
      }
      if (pending && pending.kind === "programme-seek" && !pending.internal) {
        deferredRequest = pending;
        pending = undefined;
      }
      if (active) active.controller.abort();
      report({
        kind: "programme-device-state",
        generation,
        state: "recovering",
        silent: detail.silent ?? true,
        gpuBusy: detail.gpuBusy ?? true,
        ...(detail.message === undefined ? {} : { message: detail.message }),
      });
      return;
    }
    if (detail.state === "ready") {
      report({
        kind: "programme-device-state",
        generation,
        state: "ready",
        recovered: Boolean(detail.recovered),
        gpuBusy: false,
      });
      if (detail.recovered) {
        if (deferredRequest) {
          const resume = deferredRequest;
          deferredRequest = undefined;
          if (!pending) {
            pending = resume;
            void presentLatest();
          }
        } else if (!pending && lastPresentedFrame !== undefined) {
          pending = {
            kind: "programme-seek",
            generation,
            frame: lastPresentedFrame,
            sequence,
            internal: true,
          };
          void presentLatest();
        }
      }
      return;
    }
    if (detail.state === "failed") {
      if (active) active.controller.abort();
      const message = detail.message ?? "Preview interrupted; click Reload preview.";
      if (deferredRequest) {
        const failed = deferredRequest;
        deferredRequest = undefined;
        report({
          kind: "programme-error",
          generation,
          sequence: failed.sequence,
          ...(failed.transport === undefined ? {} : { transport: failed.transport }),
          message,
        });
      }
      report({
        kind: "programme-device-state",
        generation,
        state: "failed",
        silent: false,
        gpuBusy: true,
        message,
      });
    }
  });

  let installationConfirmed = false;
  async function confirmInstallation(signal: AbortSignal): Promise<void> {
    if (installationConfirmed) return;
    const response = await fetch(`${base}installed?window=${encodeURIComponent(coverage.key)}`, { method: "POST", signal });
    if (!response.ok) {
      const issue = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw new Error(issue?.error ?? "Unable to confirm preview window.");
    }
    installationConfirmed = true;
  }

  async function install(target: string, targetBase: string, frame: number, signal: AbortSignal): Promise<void> {
    const query = new URLSearchParams({
      base: generation,
      revision: String(player.revision),
      window: coverage.key,
      frame: String(frame),
    });
    const response = await fetch(`${targetBase}update.json?${query}`, { signal });
    if (!response.ok) {
      const issue = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw new Error(issue?.error ?? "Unable to prepare preview window.");
    }
    const next = await response.json() as {
      readonly generation: string;
      readonly update: unknown;
      readonly presentation: NleStudioProgrammePresentation;
    };
    signal.throwIfAborted();
    const generationChanged = next.generation !== generation;
    player.update(next.update);
    generation = next.generation;
    base = targetBase;
    const presentation = next.presentation;
    width = presentation.width;
    height = presentation.height;
    fps = presentation.fps ?? fps;
    if (typeof presentation.background === "string" && presentation.background.length > 0) {
      document.documentElement.style.background = presentation.background;
      document.body.style.background = presentation.background;
    }
    if (generationChanged) {
      segmentMap = null;
      reportedSlowSegments.clear();
    }
    samples = presentation.samples;
    itemNodes = presentation.itemNodes ?? {};
    livePreparedFrame = undefined;
    liveTransformDirty = false;
    coverage = {
      key: presentation.window,
      start: presentation.start,
      end: presentation.end,
      frameCount: presentation.frameCount,
    };
    options = {
      density: presentation.density ?? options.density,
      draft: Boolean(presentation.draft),
      sourceRenditions: presentation.sourceRenditions ?? {},
      lookAhead: presentation.lookAhead,
      frameBase: `${base}windows/${coverage.key}/source`,
    };
    reportedSamples = false;
    prefetchController?.abort();
    prefetched = undefined;
    root!.style.width = `${width}px`;
    root!.style.height = `${height}px`;
    fit();
    installationConfirmed = false;
    await confirmInstallation(signal);
  }

  async function refreshRenditions(): Promise<void> {
    try {
      const response = await fetch(`${base}renditions.json?window=${encodeURIComponent(coverage.key)}`);
      if (!response.ok) return;
      const next = await response.json() as {
        readonly sourceRenditions?: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
      };
      options = {
        ...options,
        sourceRenditions: next.sourceRenditions ?? options.sourceRenditions,
      };
    } catch { /* ignore transient rendition refresh failures */ }
  }

  function scheduleLiveTransform(): void {
    if (liveTransformRaf !== undefined || liveTransformRunning) return;
    liveTransformRaf = requestAnimationFrame(() => {
      liveTransformRaf = undefined;
      void flushLiveTransform();
    });
  }

  async function flushLiveTransform(): Promise<void> {
    if (liveTransformRunning || !liveTransformDirty) return;
    if (active || pending || pendingUpdate || lastPresentedFrame === undefined) return;
    liveTransformRunning = true;
    const controller = new AbortController();
    try {
      while (liveTransformDirty && !active && !pending && !pendingUpdate && lastPresentedFrame !== undefined) {
        liveTransformDirty = false;
        const frame = Math.max(0, Math.min(lastPresentedFrame, coverage.frameCount - 1));
        if (frame < coverage.start || frame >= coverage.end) {
          await install(generation, base, frame, controller.signal);
        }
        const localFrame = frame - coverage.start;
        if (livePreparedFrame === localFrame && player.renderLiveFrame) {
          await player.renderLiveFrame(localFrame, options, controller.signal);
        } else {
          await player.seekFrame(localFrame, { ...options, draft: true }, controller.signal);
          livePreparedFrame = localFrame;
        }
      }
    } catch {
      // Transient recovery/abort will be reconciled by the next seek or update.
    } finally {
      liveTransformRunning = false;
      if (liveTransformDirty) scheduleLiveTransform();
    }
  }

  async function presentLatest(): Promise<void> {
    if (active) return;
    if (pendingUpdate) {
      const next = pendingUpdate;
      pendingUpdate = undefined;
      const controller = new AbortController();
      active = { controller };
      try {
        await confirmInstallation(controller.signal);
        await install(next.generation, next.base, next.frame, controller.signal);
        report({ kind: "programme-installed", generation, revision: player.revision });
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          report({ kind: "programme-install-error", generation, target: next.generation, message });
        }
      } finally {
        active = undefined;
      }
    }
    const request = pending;
    pending = undefined;
    if (!request) {
      if (pendingUpdate) void presentLatest();
      return;
    }

    const clampedFrame = Math.max(0, Math.min(request.frame, coverage.frameCount - 1));
    const seg = options.draft || request.policyMode === "render-locked" ? null : segmentAt(clampedFrame);
    const canSegmentFallbackDuringRecovery = seg !== null && seg.status === "clean" && Boolean(seg.url) && Boolean(player.supportsSegmentDecode);

    if (player.getDeviceState?.() === "recovering" && !canSegmentFallbackDuringRecovery) {
      if (request.kind === "programme-seek" && !request.internal) deferredRequest = request;
      return;
    }

    const controller = new AbortController();
    active = { controller, request };
    try {
      await confirmInstallation(controller.signal);
      const frame = Math.max(0, Math.min(request.frame, coverage.frameCount - 1));
      lastWasPlaying = request.kind === "programme-play";
      let presentedBySegment = false;
      if (seg && seg.status === "clean" && seg.url && player.supportsSegmentDecode && player.presentSegmentFrame) {
        try {
          const url = resolveSegmentUrl(seg.url);
          // Cached prerender segments are already decoded at full composition resolution, so present
          // them at density 1 instead of downscaling to the live-render preview tier.
          presentedBySegment = await player.presentSegmentFrame(
            seg.signature,
            url,
            frame - seg.startFrame,
            1,
            controller.signal,
          );
          if (presentedBySegment && lastWasPlaying) prefetchUpcomingSegment(frame, seg);
        } catch (error) {
          const err = error as { code?: string } | null;
          if (err?.code === "GPU_DEVICE_LOST") throw error;
          presentedBySegment = false;
        }
      }
      let didPresent = presentedBySegment;
      if (presentedBySegment) {
        livePreparedFrame = undefined;
      } else {
        if (lastWasPlaying && seg) prefetchUpcomingSegment(frame, seg);
        if (frame < coverage.start || frame >= coverage.end) {
          await install(generation, base, frame, controller.signal);
        }
        const localFrame = frame - coverage.start;
        const present = request.kind === "programme-play" ? player.playFrame : player.seekFrame;
        const callOptions: FrameProgramOptions = request.policyMode
          ? { ...options, policyMode: request.policyMode }
          : options;
        const renderStart = performance.now();
        const presentResult = await present(localFrame, callOptions, controller.signal) as { readonly presented?: boolean } | undefined;
        didPresent = presentResult?.presented !== false;
        if (didPresent) livePreparedFrame = localFrame;
        const renderMs = performance.now() - renderStart;
        if (
          lastWasPlaying
          && seg
          && seg.status === "light"
          && !reportedSlowSegments.has(seg.signature)
          && (!didPresent || renderMs > (1000 / Math.max(1, fps)) * 0.7)
        ) {
          reportedSlowSegments.add(seg.signature);
          report({ kind: "programme-slow-frame", generation, frame, durationMs: Math.round(renderMs) });
        }
      }
      if (didPresent) lastPresentedFrame = frame;
      if (request.kind === "programme-seek" && !controller.signal.aborted && !request.internal) {
        report({
          kind: "programme-presented",
          generation,
          sequence: request.sequence,
          frame,
          frameCount: coverage.frameCount,
          ...(request.transport === undefined ? {} : { transport: request.transport }),
          ...(reportedSamples ? {} : { samples }),
        });
        reportedSamples = true;
        if (!pending) {
          if (presentedBySegment && seg) {
            prefetchUpcomingSegment(frame, seg);
          } else {
            const nextLocal = frame + 1 - coverage.start;
            if (nextLocal >= 0 && nextLocal < player.frameCount) {
              player.warmFrame?.(nextLocal, options);
            }
          }
        }
      }
      if (request.kind === "programme-play" && didPresent && !controller.signal.aborted) {
        report({
          kind: "programme-presented",
          generation,
          sequence: request.sequence,
          frame,
          frameCount: coverage.frameCount,
          ...(request.transport === undefined ? {} : { transport: request.transport }),
        });
      }
      if (
        request.kind === "programme-play"
        && !presentedBySegment
        && coverage.end < coverage.frameCount
        && frame >= coverage.end - Math.ceil(options.lookAhead)
        && prefetched !== coverage.end
      ) {
        prefetched = coverage.end;
        prefetchController = new AbortController();
        const target = prefetched;
        void fetch(`${base}prepare-window?frame=${target}`, { signal: prefetchController.signal })
          .then((response) => {
            if (!response.ok && prefetched === target) prefetched = undefined;
          })
          .catch(() => {
            if (prefetched === target) prefetched = undefined;
          });
      }
    } catch (error) {
      const err = error as { code?: string; message?: string } | null;
      if (err?.code === "GPU_DEVICE_LOST" && player.getDeviceState?.() === "recovering") {
        if (request.kind === "programme-seek" && !request.internal) deferredRequest = request;
      } else if (!controller.signal.aborted && !request.internal) {
        report({
          kind: "programme-error",
          generation,
          sequence: request.sequence,
          ...(request.transport === undefined ? {} : { transport: request.transport }),
          message: String(err?.message ?? error),
        });
      }
    } finally {
      active = undefined;
      if (pending || pendingUpdate) void presentLatest();
      else if (liveTransformDirty) scheduleLiveTransform();
    }
  }

  addEventListener("message", (event: MessageEvent<ParentToProgrammeMessage>) => {
    const request = event.data;
    if (event.source !== parent || event.origin !== location.origin || !request || typeof request !== "object") return;
    if (request.kind === "programme-update") {
      pendingUpdate = request;
      pending = undefined;
      if (active) active.controller.abort();
      void presentLatest();
      return;
    }
    if (request.kind === "programme-density" && request.generation === generation && typeof request.density === "number" && request.density > 0) {
      if (options.density === request.density) return;
      options = { ...options, density: request.density };
      if (!lastWasPlaying && lastPresentedFrame !== undefined && !pending && !active) {
        pending = { kind: "programme-seek", generation, frame: lastPresentedFrame, sequence, internal: true };
        void presentLatest();
      }
      return;
    }
    if (request.kind === "programme-renditions" && request.generation === generation) {
      void refreshRenditions();
      return;
    }
    if (request.kind === "programme-segments" && request.generation === generation) {
      segmentMap = request.segments ?? null;
      return;
    }
    if (request.kind === "programme-recover" && request.generation === generation) {
      player.recoverDevice?.();
      return;
    }
    if (request.kind === "programme-live-transform" && request.generation === generation) {
      const resolved: [string, readonly number[]][] = [];
      for (const [itemId, matrix] of request.transforms) {
        const nodeId = itemNodes[itemId];
        if (nodeId !== undefined) resolved.push([nodeId, matrix]);
      }
      player.setLiveTransforms?.(resolved.length > 0 ? resolved : null);
      liveTransformDirty = true;
      scheduleLiveTransform();
      return;
    }
    if (request.generation !== generation) return;
    if (
      (request.kind !== "programme-seek" && request.kind !== "programme-play")
      || !Number.isSafeInteger(request.sequence)
      || request.sequence <= sequence
      || !Number.isSafeInteger(request.frame)
    ) {
      return;
    }
    sequence = request.sequence;
    pending = request;
    if (
      active
      && (request.kind !== "programme-play"
        || active.request?.kind !== "programme-play"
        || active.request.transport !== request.transport)
    ) {
      active.controller.abort();
    }
    void presentLatest();
  });
}

export function renderProgrammeDriverScript(init: ProgrammeDriverInit): string {
  const payload = JSON.stringify(init).replaceAll("<", "\\u003c");
  return `<script>(${runProgrammeDriver.toString()})(${payload});</script>`;
}
