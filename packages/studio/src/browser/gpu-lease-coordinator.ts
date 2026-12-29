import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

/**
 * Instantiable browser-tab GPU lease, background prerender pause, and foreground preview
 * hibernation coordinator for Studio.
 *
 * Replaces module-level mutable lease/hibernation globals previously embedded in
 * `render-worker-host.ts` so every Studio app root owns an explicit, disposable coordinator
 * instance without shared module state across mounts or tests.
 */

export type GpuHibernationState = {
  readonly hibernated: boolean;
  readonly reason?: string;
};

export type ForegroundPreviewHibernator = {
  setHibernated(hibernated: boolean, reason?: string): Promise<void>;
};

export type BridgeGpuLeaseTarget = {
  readonly clientId: string;
  syncGpuLeaseState(): void;
  hibernateBridgeWorkers(idleOnly: boolean): Promise<void>;
};

export type HostGpuLeaseUpdate = {
  readonly active: boolean;
  readonly runningOnClient: boolean;
  readonly reason?: string;
};

export type GpuLeaseCoordinator = {
  getHibernationState(): GpuHibernationState;
  subscribeHibernationState(listener: (state: GpuHibernationState) => void): () => void;
  registerForegroundPreviewHibernator(target: ForegroundPreviewHibernator): () => void;
  acquireLocalExportGpuLease(reason?: string): Promise<() => void>;
  acquireBackgroundPrerenderPause(): () => void;
  attachBridge(target: BridgeGpuLeaseTarget): () => void;
  getActiveBridgeClientId(): string | undefined;
  isBridgePaused(): boolean;
  isGpuLeaseActive(): boolean;
  isLeasedAway(): boolean;
  applyHostGpuLease(update: HostGpuLeaseUpdate): Promise<void>;
  clearHostGpuLease(): void;
  dispose(): void;
};

export function createGpuLeaseCoordinator(): GpuLeaseCoordinator {
  let activeBridge: BridgeGpuLeaseTarget | undefined;
  let backgroundPauseHolders = 0;
  let backgroundPausedApplied = false;
  let backgroundResumeRaf: number | undefined;
  let backgroundResumeTimer: ReturnType<typeof setTimeout> | undefined;

  let hostGpuLeaseActive = false;
  let hostGpuLeaseRunningOnClient = false;
  let hostGpuLeaseReason: string | undefined;
  let localExportLeaseHolders = 0;
  let localExportLeaseReason: string | undefined;

  const foregroundHibernators = new Set<ForegroundPreviewHibernator>();
  const hibernationStateListeners = new Set<(state: GpuHibernationState) => void>();
  let lastBroadcastHibernated = false;
  let lastBroadcastReason: string | undefined;
  let hostLeaseSerial: Promise<void> = Promise.resolve();

  function getHibernationState(): GpuHibernationState {
    const hibernated = hostGpuLeaseActive || localExportLeaseHolders > 0;
    const reason = localExportLeaseHolders > 0 ? localExportLeaseReason : hostGpuLeaseReason;
    return {
      hibernated,
      ...(hibernated && reason !== undefined ? { reason } : {}),
    };
  }

  function broadcastHibernationState(): void {
    const next = getHibernationState();
    if (next.hibernated === lastBroadcastHibernated && next.reason === lastBroadcastReason) return;
    lastBroadcastHibernated = next.hibernated;
    lastBroadcastReason = next.reason;
    for (const listener of [...hibernationStateListeners]) {
      try { listener(next); } catch { /* ignore listener errors */ }
    }
  }

  async function applyForegroundHibernation(hibernated: boolean, reason?: string): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const target of [...foregroundHibernators]) {
      tasks.push(target.setHibernated(hibernated, reason).catch(() => undefined));
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  function cancelScheduledBackgroundResume(): void {
    if (backgroundResumeRaf !== undefined) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(backgroundResumeRaf);
      backgroundResumeRaf = undefined;
    }
    if (backgroundResumeTimer !== undefined) {
      clearTimeout(backgroundResumeTimer);
      backgroundResumeTimer = undefined;
    }
  }

  function applyBackgroundPaused(paused: boolean): void {
    if (backgroundPausedApplied === paused) return;
    backgroundPausedApplied = paused;
    activeBridge?.syncGpuLeaseState();
  }

  function setHostLeaseState(active: boolean, runningOnClient: boolean, reason?: string): void {
    hostGpuLeaseActive = active;
    hostGpuLeaseRunningOnClient = active && runningOnClient;
    hostGpuLeaseReason = active ? reason : undefined;
    broadcastHibernationState();
    activeBridge?.syncGpuLeaseState();
  }

  function isBridgePaused(): boolean {
    // When a Host-dispatched high-priority export runs on THIS client's bridge worker,
    // never let foreground activity accidentally pause the active export worker.
    if (hostGpuLeaseActive && hostGpuLeaseRunningOnClient) return false;
    if (hostGpuLeaseActive && !hostGpuLeaseRunningOnClient) return true;
    return backgroundPausedApplied || localExportLeaseHolders > 0;
  }

  function subscribeHibernationState(listener: (state: GpuHibernationState) => void): () => void {
    hibernationStateListeners.add(listener);
    return () => {
      hibernationStateListeners.delete(listener);
    };
  }

  function registerForegroundPreviewHibernator(target: ForegroundPreviewHibernator): () => void {
    foregroundHibernators.add(target);
    const current = getHibernationState();
    if (current.hibernated) {
      void target.setHibernated(true, current.reason).catch(() => undefined);
    }
    return () => {
      foregroundHibernators.delete(target);
    };
  }

  async function acquireLocalExportGpuLease(reason = "Local browser video export."): Promise<() => void> {
    localExportLeaseHolders += 1;
    localExportLeaseReason = reason;
    broadcastHibernationState();
    activeBridge?.syncGpuLeaseState();
    await Promise.all([
      applyForegroundHibernation(true, reason),
      activeBridge?.hibernateBridgeWorkers(false).catch(() => undefined) ?? Promise.resolve(),
    ]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      localExportLeaseHolders = Math.max(0, localExportLeaseHolders - 1);
      if (localExportLeaseHolders === 0) localExportLeaseReason = undefined;
      broadcastHibernationState();
      activeBridge?.syncGpuLeaseState();
      if (!getHibernationState().hibernated) {
        void applyForegroundHibernation(false);
      }
    };
  }

  function acquireBackgroundPrerenderPause(): () => void {
    backgroundPauseHolders += 1;
    cancelScheduledBackgroundResume();
    applyBackgroundPaused(true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      backgroundPauseHolders = Math.max(0, backgroundPauseHolders - 1);
      if (
        backgroundPauseHolders === 0
        && backgroundPausedApplied
        && backgroundResumeRaf === undefined
        && backgroundResumeTimer === undefined
      ) {
        const resumeIfIdle = () => {
          cancelScheduledBackgroundResume();
          if (backgroundPauseHolders === 0) applyBackgroundPaused(false);
        };
        const isHiddenTab = typeof document !== "undefined" && document.visibilityState === "hidden";
        if (!isHiddenTab && typeof requestAnimationFrame === "function") {
          backgroundResumeRaf = requestAnimationFrame(resumeIfIdle);
          // Fallback timer guarantees resume even if the tab becomes hidden before the next rAF fires.
          backgroundResumeTimer = setTimeout(resumeIfIdle, 50);
        } else {
          backgroundResumeTimer = setTimeout(resumeIfIdle, 0);
        }
      }
    };
  }

  function attachBridge(target: BridgeGpuLeaseTarget): () => void {
    activeBridge = target;
    target.syncGpuLeaseState();
    return () => {
      if (activeBridge === target) activeBridge = undefined;
    };
  }

  function applyHostGpuLease(update: HostGpuLeaseUpdate): Promise<void> {
    const run = async (): Promise<void> => {
      if (update.active) {
        setHostLeaseState(true, update.runningOnClient, update.reason);
        await Promise.race([
          Promise.all([
            applyForegroundHibernation(true, update.reason),
            activeBridge?.hibernateBridgeWorkers(update.runningOnClient).catch(() => undefined) ?? Promise.resolve(),
          ]),
          new Promise<void>((resolve) => { setTimeout(resolve, 1_100); }),
        ]);
        return;
      }
      setHostLeaseState(false, false);
      if (!getHibernationState().hibernated) {
        void applyForegroundHibernation(false);
      }
    };
    const next = hostLeaseSerial.then(run, run);
    hostLeaseSerial = next.then(() => undefined, () => undefined);
    return next;
  }

  function clearHostGpuLease(): void {
    if (!hostGpuLeaseActive) return;
    setHostLeaseState(false, false);
    if (!getHibernationState().hibernated) {
      void applyForegroundHibernation(false);
    }
  }

  function dispose(): void {
    cancelScheduledBackgroundResume();
    backgroundPauseHolders = 0;
    backgroundPausedApplied = false;
    localExportLeaseHolders = 0;
    localExportLeaseReason = undefined;
    hostGpuLeaseActive = false;
    hostGpuLeaseRunningOnClient = false;
    hostGpuLeaseReason = undefined;
    activeBridge = undefined;
    foregroundHibernators.clear();
    hibernationStateListeners.clear();
    lastBroadcastHibernated = false;
    lastBroadcastReason = undefined;
  }

  return {
    getHibernationState,
    subscribeHibernationState,
    registerForegroundPreviewHibernator,
    acquireLocalExportGpuLease,
    acquireBackgroundPrerenderPause,
    attachBridge,
    getActiveBridgeClientId: () => activeBridge?.clientId,
    isBridgePaused,
    isGpuLeaseActive: () => hostGpuLeaseActive || localExportLeaseHolders > 0,
    isLeasedAway: () => hostGpuLeaseActive && !hostGpuLeaseRunningOnClient,
    applyHostGpuLease,
    clearHostGpuLease,
    dispose,
  };
}

const GpuLeaseContext = createContext<GpuLeaseCoordinator | null>(null);

export function GpuLeaseProvider({
  coordinator: externalCoordinator,
  children,
}: {
  readonly coordinator?: GpuLeaseCoordinator;
  readonly children: ReactNode;
}) {
  const [ownedCoordinator] = useState<GpuLeaseCoordinator | undefined>(() =>
    externalCoordinator === undefined ? createGpuLeaseCoordinator() : undefined,
  );
  const coordinator = externalCoordinator ?? ownedCoordinator!;
  useEffect(() => {
    if (ownedCoordinator === undefined) return;
    return () => {
      ownedCoordinator.dispose();
    };
  }, [ownedCoordinator]);
  return createElement(GpuLeaseContext.Provider, { value: coordinator }, children);
}

export function useGpuLeaseCoordinator(): GpuLeaseCoordinator {
  const coordinator = useContext(GpuLeaseContext);
  if (coordinator === null) {
    throw new Error("useGpuLeaseCoordinator must be called inside <GpuLeaseProvider>.");
  }
  return coordinator;
}
