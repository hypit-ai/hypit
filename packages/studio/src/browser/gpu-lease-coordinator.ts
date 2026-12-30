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
 * Every Studio app root owns one disposable instance.
 */

/** Dragging and stepping leave short gaps. Background work resumes only once they have really stopped. */
const BACKGROUND_RESUME_MS = 500;

export type GpuHibernationState = {
  readonly hibernated: boolean;
  readonly reason?: string;
};

export type ForegroundPreviewHibernator = {
  setHibernated(hibernated: boolean, reason?: string): Promise<void>;
};

export type BridgeGpuLeaseTarget = {
  readonly clientId: string;
  /** Whether this browser runs on the Host's machine, as the Host decided. Unknown until connected. */
  readonly locality: "loopback" | "remote" | undefined;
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
  acquireBackgroundPrerenderPause(): () => void;
  attachBridge(target: BridgeGpuLeaseTarget): () => void;
  getActiveBridgeClientId(): string | undefined;
  getBridgeLocality(): "loopback" | "remote" | undefined;
  /** The bridge connected, disconnected or learned its locality. */
  subscribeBridge(listener: () => void): () => void;
  notifyBridgeChanged(): void;
  isBridgePaused(): boolean;
  isGpuLeaseActive(): boolean;
  applyHostGpuLease(update: HostGpuLeaseUpdate): Promise<void>;
  clearHostGpuLease(): void;
  dispose(): void;
};

export function createGpuLeaseCoordinator(): GpuLeaseCoordinator {
  let activeBridge: BridgeGpuLeaseTarget | undefined;
  let backgroundPauseHolders = 0;
  let backgroundPausedApplied = false;
  let backgroundResumeTimer: ReturnType<typeof setTimeout> | undefined;

  let hostGpuLeaseActive = false;
  let hostGpuLeaseRunningOnClient = false;
  let hostGpuLeaseReason: string | undefined;
  const bridgeListeners = new Set<() => void>();

  const foregroundHibernators = new Set<ForegroundPreviewHibernator>();
  const hibernationStateListeners = new Set<(state: GpuHibernationState) => void>();
  let lastBroadcastHibernated = false;
  let lastBroadcastReason: string | undefined;
  let hostLeaseSerial: Promise<void> = Promise.resolve();

  function getHibernationState(): GpuHibernationState {
    return {
      hibernated: hostGpuLeaseActive,
      ...(hostGpuLeaseReason === undefined ? {} : { reason: hostGpuLeaseReason }),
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
    return backgroundPausedApplied;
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

  function acquireBackgroundPrerenderPause(): () => void {
    backgroundPauseHolders += 1;
    cancelScheduledBackgroundResume();
    applyBackgroundPaused(true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      backgroundPauseHolders = Math.max(0, backgroundPauseHolders - 1);
      if (backgroundPauseHolders > 0) return;
      cancelScheduledBackgroundResume();
      backgroundResumeTimer = setTimeout(() => {
        backgroundResumeTimer = undefined;
        applyBackgroundPaused(false);
      }, BACKGROUND_RESUME_MS);
    };
  }

  function attachBridge(target: BridgeGpuLeaseTarget): () => void {
    activeBridge = target;
    target.syncGpuLeaseState();
    notifyBridgeChanged();
    return () => {
      if (activeBridge === target) activeBridge = undefined;
      notifyBridgeChanged();
    };
  }

  function notifyBridgeChanged(): void {
    for (const listener of [...bridgeListeners]) listener();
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
    acquireBackgroundPrerenderPause,
    attachBridge,
    getActiveBridgeClientId: () => activeBridge?.clientId,
    getBridgeLocality: () => activeBridge?.locality,
    subscribeBridge(listener) {
      bridgeListeners.add(listener);
      return () => { bridgeListeners.delete(listener); };
    },
    notifyBridgeChanged,
    isBridgePaused,
    isGpuLeaseActive: () => hostGpuLeaseActive,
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
