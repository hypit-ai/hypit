/**
 * Unified sequential-history state machine shared across both GPU shader feedback
 * (`shader-feedback.ts`, post-step checkpoints) and sequential canvas leaves
 * (`leaves.ts`, pre-step checkpoints).
 *
 * Enforces identical invalidation keys (`historyKey`, `overrideSig`, `densityKey`, `sameFrameSig`),
 * bounded checkpoint retention, deterministic preroll planning, and monotonic stepping.
 */

export const SHADER_FEEDBACK_CHECKPOINT_STRIDE = 15;

export function computeSequentialFloorPf(
  targetPf: number,
  prerollFrames: number,
  clipOriginPf: number,
): number {
  return Math.max(clipOriginPf, targetPf - Math.max(0, prerollFrames));
}

export function shouldSaveSequentialCheckpoint(
  pf: number,
  clipOriginPf: number,
  stride: number,
  fullHistoryValid: boolean,
): boolean {
  if (!fullHistoryValid) return false;
  const safeStride = Math.max(1, stride | 0);
  return pf === clipOriginPf || (pf - clipOriginPf) % safeStride === 0;
}

export function findBestCheckpointInRange<T extends { readonly progFrame: number }>(
  checkpoints: readonly T[],
  minPfInclusive: number,
  maxPf: number,
  inclusiveUpper = false,
): T | null {
  let best: T | null = null;
  for (let i = 0; i < checkpoints.length; i += 1) {
    const cp = checkpoints[i]!;
    const upperOk = inclusiveUpper ? cp.progFrame <= maxPf : cp.progFrame < maxPf;
    if (cp.progFrame >= minPfInclusive && upperOk) {
      if (best === null || cp.progFrame > best.progFrame) {
        best = cp;
      }
    }
  }
  return best;
}

export type SequentialCheckpointSemantics = "post-step" | "pre-step";

export type SequentialCheckpointRecord<TCheckpoint> = {
  readonly progFrame: number;
  readonly payload: TCheckpoint;
};

export type SequentialNodeHistory<TCheckpoint> = {
  historyKey: string;
  overrideSig: string;
  densityKey: number;
  lastProgFrame: number;
  historyStartPf: number;
  fullHistoryValid: boolean;
  sameFrameSig: string;
  readonly checkpoints: SequentialCheckpointRecord<TCheckpoint>[];
};

export type SequentialExecutionPlan<TCheckpoint> =
  | { readonly kind: "same-frame" }
  | { readonly kind: "continue"; readonly startPf: number; readonly fullHistoryValid: boolean }
  | {
      readonly kind: "restore-checkpoint";
      readonly checkpoint: SequentialCheckpointRecord<TCheckpoint>;
      readonly startPf: number;
      readonly fullHistoryValid: true;
    }
  | { readonly kind: "cold-start"; readonly startPf: number; readonly fullHistoryValid: boolean };

export type SequentialHistoryEngineOptions<TCheckpoint> = {
  readonly semantics: SequentialCheckpointSemantics;
  readonly maxCheckpointsPerNode: number;
  /** When true, trimming excess checkpoints preserves index 0 (clip origin) and drops index 1 first. */
  readonly preserveOriginCheckpoint?: boolean;
  /** Optional maximum frame distance allowed when restoring a checkpoint. */
  readonly maxCheckpointDistance?: number;
  /** Optional lifecycle hook invoked whenever a checkpoint is removed/evicted. */
  readonly onDisposeCheckpoint?: (nodeId: string, cp: SequentialCheckpointRecord<TCheckpoint>, immediate: boolean) => void;
};

export type SequentialHistoryEngine<TCheckpoint> = {
  getState(nodeId: string): SequentialNodeHistory<TCheckpoint> | undefined;
  planPrerollStart(input: {
    readonly nodeId: string;
    readonly targetPf: number;
    readonly prerollFrames: number;
    readonly clipOriginPf: number;
    readonly overrideSig?: string;
    readonly densityKey?: number;
    readonly historyKey?: string;
    readonly hasCachedSameFrameOutput: boolean;
    readonly canUseCheckpoints?: boolean;
  }): number;
  planExecution(input: {
    readonly nodeId: string;
    readonly targetPf: number;
    readonly prerollFrames: number;
    readonly clipOriginPf: number;
    readonly historyKey: string;
    readonly overrideSig: string;
    readonly densityKey: number;
    readonly sameFrameSig?: string;
    readonly hasCachedSameFrameOutput: boolean;
    readonly canUseCheckpoints?: boolean;
    readonly canContinueState?: boolean;
    readonly isCheckpointCompatible?: (cp: SequentialCheckpointRecord<TCheckpoint>) => boolean;
  }): SequentialExecutionPlan<TCheckpoint>;
  /** Record state after restoring a checkpoint (for post-step engines that update live state before stepping). */
  markRestored(nodeId: string, checkpointPf: number, clipOriginPf: number): void;
  /** Record state after cold reset to `floorPf`. */
  markColdStart(nodeId: string, floorPf: number, clipOriginPf: number): void;
  /** Commit a completed step at `pf`. */
  commitFrame(nodeId: string, pf: number, fullHistoryValid: boolean, sameFrameSig?: string): void;
  /** Save or replace a checkpoint at `progFrame` (enforcing bounded capacity). */
  saveCheckpoint(nodeId: string, progFrame: number, payload: TCheckpoint): SequentialCheckpointRecord<TCheckpoint>;
  /** Remove a specific checkpoint record (e.g. from GPU ledger eviction). */
  removeCheckpoint(nodeId: string, cp: SequentialCheckpointRecord<TCheckpoint>, immediate?: boolean): void;
  /** Mark a node's live cursor dirty on error/abort without discarding valid checkpoints. */
  markDirty(nodeId: string): void;
  invalidateNode(nodeId: string, options?: { readonly preserveCheckpoints?: boolean; readonly immediate?: boolean }): void;
  clearAll(immediate?: boolean): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
  dispose(): void;
};

export function createSequentialHistoryEngine<TCheckpoint>(
  options: SequentialHistoryEngineOptions<TCheckpoint>,
): SequentialHistoryEngine<TCheckpoint> {
  const {
    semantics,
    maxCheckpointsPerNode,
    preserveOriginCheckpoint = false,
    maxCheckpointDistance = Number.POSITIVE_INFINITY,
    onDisposeCheckpoint,
  } = options;
  const inclusiveUpper = semantics === "pre-step";
  const states = new Map<string, SequentialNodeHistory<TCheckpoint>>();

  function disposeCheckpoint(nodeId: string, cp: SequentialCheckpointRecord<TCheckpoint>, immediate: boolean): void {
    onDisposeCheckpoint?.(nodeId, cp, immediate);
  }

  function removeCheckpointFromState(
    nodeId: string,
    st: SequentialNodeHistory<TCheckpoint>,
    cp: SequentialCheckpointRecord<TCheckpoint>,
    immediate: boolean,
  ): void {
    const idx = st.checkpoints.indexOf(cp);
    if (idx >= 0) st.checkpoints.splice(idx, 1);
    disposeCheckpoint(nodeId, cp, immediate);
  }

  function clearCheckpoints(nodeId: string, st: SequentialNodeHistory<TCheckpoint>, immediate: boolean): void {
    for (const cp of [...st.checkpoints]) {
      removeCheckpointFromState(nodeId, st, cp, immediate);
    }
  }

  function findCheckpoint(
    st: SequentialNodeHistory<TCheckpoint>,
    minPf: number,
    targetPf: number,
    isCompatible?: (cp: SequentialCheckpointRecord<TCheckpoint>) => boolean,
  ): SequentialCheckpointRecord<TCheckpoint> | null {
    const candidates = isCompatible === undefined
      ? st.checkpoints
      : st.checkpoints.filter(isCompatible);
    const best = findBestCheckpointInRange(candidates, minPf, targetPf, inclusiveUpper);
    if (best === null) return null;
    if (targetPf - best.progFrame > maxCheckpointDistance) return null;
    return best;
  }

  function ensureState(
    nodeId: string,
    historyKey: string,
    overrideSig: string,
    densityKey: number,
  ): SequentialNodeHistory<TCheckpoint> {
    let st = states.get(nodeId);
    if (st && (st.historyKey !== historyKey || st.overrideSig !== overrideSig || st.densityKey !== densityKey)) {
      clearCheckpoints(nodeId, st, false);
      st.historyKey = historyKey;
      st.overrideSig = overrideSig;
      st.densityKey = densityKey;
      st.lastProgFrame = -1;
      st.historyStartPf = Number.POSITIVE_INFINITY;
      st.fullHistoryValid = false;
      st.sameFrameSig = "";
      return st;
    }
    if (!st) {
      st = {
        historyKey,
        overrideSig,
        densityKey,
        lastProgFrame: -1,
        historyStartPf: Number.POSITIVE_INFINITY,
        fullHistoryValid: false,
        sameFrameSig: "",
        checkpoints: [],
      };
      states.set(nodeId, st);
    }
    return st;
  }

  function checkpointResumePf(cpPf: number): number {
    return semantics === "post-step" ? cpPf + 1 : cpPf;
  }

  return {
    getState(nodeId) {
      return states.get(nodeId);
    },

    planPrerollStart(input) {
      const floorPf = computeSequentialFloorPf(input.targetPf, input.prerollFrames, input.clipOriginPf);
      const st = states.get(input.nodeId);
      if (!st) return floorPf;
      if (input.historyKey !== undefined && st.historyKey !== input.historyKey) return floorPf;
      if (input.overrideSig !== undefined && st.overrideSig !== input.overrideSig) return floorPf;
      if (input.densityKey !== undefined && st.densityKey !== input.densityKey) return floorPf;
      if (st.lastProgFrame === input.targetPf && input.hasCachedSameFrameOutput) {
        return input.targetPf;
      }
      if (
        st.lastProgFrame >= floorPf
        && st.lastProgFrame < input.targetPf
        && st.historyStartPf <= floorPf
        && (st.fullHistoryValid || input.targetPf === st.lastProgFrame + 1)
      ) {
        return st.lastProgFrame + 1;
      }
      if (input.canUseCheckpoints !== false) {
        const minCpPf = semantics === "pre-step" ? input.clipOriginPf : floorPf;
        const cp = findCheckpoint(st, minCpPf, input.targetPf);
        if (cp !== null) return checkpointResumePf(cp.progFrame);
      }
      return floorPf;
    },

    planExecution(input) {
      const st = ensureState(input.nodeId, input.historyKey, input.overrideSig, input.densityKey);
      const sig = input.sameFrameSig ?? "";
      if (
        st.lastProgFrame === input.targetPf
        && st.sameFrameSig === sig
        && input.hasCachedSameFrameOutput
      ) {
        return { kind: "same-frame" };
      }

      const floorPf = computeSequentialFloorPf(input.targetPf, input.prerollFrames, input.clipOriginPf);
      const canContinue = input.canContinueState !== false;
      if (
        canContinue
        && st.lastProgFrame >= floorPf
        && st.lastProgFrame < input.targetPf
        && st.historyStartPf <= floorPf
        && (st.fullHistoryValid || input.targetPf === st.lastProgFrame + 1)
      ) {
        return {
          kind: "continue",
          startPf: st.lastProgFrame + 1,
          fullHistoryValid: st.fullHistoryValid,
        };
      }

      if (input.canUseCheckpoints !== false) {
        const minCpPf = semantics === "pre-step" ? input.clipOriginPf : floorPf;
        const cp = findCheckpoint(st, minCpPf, input.targetPf, input.isCheckpointCompatible);
        if (cp !== null) {
          return {
            kind: "restore-checkpoint",
            checkpoint: cp,
            startPf: checkpointResumePf(cp.progFrame),
            fullHistoryValid: true,
          };
        }
      }

      return {
        kind: "cold-start",
        startPf: floorPf,
        fullHistoryValid: floorPf === input.clipOriginPf,
      };
    },

    markRestored(nodeId, checkpointPf, clipOriginPf) {
      const st = states.get(nodeId);
      if (!st) return;
      st.lastProgFrame = semantics === "post-step" ? checkpointPf : checkpointPf - 1;
      st.historyStartPf = clipOriginPf;
      st.fullHistoryValid = true;
    },

    markColdStart(nodeId, floorPf, clipOriginPf) {
      const st = states.get(nodeId);
      if (!st) return;
      st.lastProgFrame = floorPf - 1;
      st.historyStartPf = floorPf;
      st.fullHistoryValid = floorPf === clipOriginPf;
    },

    commitFrame(nodeId, pf, fullHistoryValid, sameFrameSig = "") {
      const st = states.get(nodeId);
      if (!st) return;
      st.lastProgFrame = pf;
      st.fullHistoryValid = fullHistoryValid;
      if (st.historyStartPf === Number.POSITIVE_INFINITY || pf < st.historyStartPf) {
        st.historyStartPf = pf;
      }
      st.sameFrameSig = sameFrameSig;
    },

    saveCheckpoint(nodeId, progFrame, payload) {
      let st = states.get(nodeId);
      if (!st) {
        st = {
          historyKey: "",
          overrideSig: "",
          densityKey: 0,
          lastProgFrame: -1,
          historyStartPf: Number.POSITIVE_INFINITY,
          fullHistoryValid: false,
          sameFrameSig: "",
          checkpoints: [],
        };
        states.set(nodeId, st);
      }
      const existingIdx = st.checkpoints.findIndex(c => c.progFrame === progFrame);
      if (existingIdx >= 0) {
        const prev = st.checkpoints[existingIdx]!;
        const replacement: SequentialCheckpointRecord<TCheckpoint> = { progFrame, payload };
        st.checkpoints[existingIdx] = replacement;
        disposeCheckpoint(nodeId, prev, false);
        return replacement;
      }
      if (st.checkpoints.length >= maxCheckpointsPerNode) {
        if (preserveOriginCheckpoint) {
          st.checkpoints.sort((a, b) => a.progFrame - b.progFrame);
          while (st.checkpoints.length >= maxCheckpointsPerNode) {
            const dropIdx = st.checkpoints.length > 2 ? 1 : 0;
            const victim = st.checkpoints.splice(dropIdx, 1)[0]!;
            disposeCheckpoint(nodeId, victim, false);
          }
        } else {
          while (st.checkpoints.length >= maxCheckpointsPerNode) {
            const victim = st.checkpoints.shift()!;
            disposeCheckpoint(nodeId, victim, false);
          }
        }
      }
      const rec: SequentialCheckpointRecord<TCheckpoint> = { progFrame, payload };
      st.checkpoints.push(rec);
      return rec;
    },

    removeCheckpoint(nodeId, cp, immediate = false) {
      const st = states.get(nodeId);
      if (!st) return;
      removeCheckpointFromState(nodeId, st, cp, immediate);
    },

    markDirty(nodeId) {
      const st = states.get(nodeId);
      if (!st) return;
      st.lastProgFrame = -1;
      st.fullHistoryValid = false;
      st.sameFrameSig = "";
    },

    invalidateNode(nodeId, opts) {
      const st = states.get(nodeId);
      if (!st) return;
      const immediate = opts?.immediate === true;
      if (opts?.preserveCheckpoints) {
        st.lastProgFrame = -1;
        st.historyStartPf = Number.POSITIVE_INFINITY;
        st.fullHistoryValid = false;
        st.sameFrameSig = "";
      } else {
        clearCheckpoints(nodeId, st, immediate);
        states.delete(nodeId);
      }
    },

    clearAll(immediate = false) {
      for (const [id, st] of [...states.entries()]) {
        clearCheckpoints(id, st, immediate);
        states.delete(id);
      }
    },

    pruneLive(liveNodeIds) {
      for (const [id, st] of [...states.entries()]) {
        if (!liveNodeIds.has(id)) {
          clearCheckpoints(id, st, false);
          states.delete(id);
        }
      }
    },

    dispose() {
      for (const [id, st] of [...states.entries()]) {
        clearCheckpoints(id, st, true);
        states.delete(id);
      }
    },
  };
}
