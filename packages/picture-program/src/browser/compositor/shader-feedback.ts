import type { PictureShaderFeedback } from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity } from "../../space-math.js";
import {
  texTarget,
  type BackendTexture,
  type CompositorBackend,
} from "./backend-contract.js";
import { computeMipLevelCount } from "./gpu-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
} from "./types.js";
import {
  SHADER_FEEDBACK_CHECKPOINT_STRIDE,
  createSequentialHistoryEngine,
  shouldSaveSequentialCheckpoint,
  type SequentialCheckpointRecord,
} from "./sequential-history.js";

/**
 * GPU-native persistent feedback state manager for `shader` nodes (`PictureShaderProgram.feedback`).
 *
 * Built on the shared `SequentialHistoryEngine` (`post-step` semantics): maintains per-node
 * persistent `rgba16float`/`rgba8unorm` GPU textures, sparse GPU-to-GPU checkpoints
 * (`copyTextureToTexture` every 15 frames when full history from clip origin is valid,
 * zero CPU readback), and deterministic preroll planning so sequential export, single-frame PNG
 * capture, and sparse contact-sheet capture produce bit-identical pixels.
 */

const MAX_CHECKPOINTS_PER_NODE = 8;

export type FeedbackBufferSpec = {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly format: OffscreenSurfaceFormat;
  readonly mipmapped: boolean;
};

type FeedbackTextureSlot = {
  readonly tracked: BackendTexture;
  readonly format: OffscreenSurfaceFormat;
};

type FeedbackCheckpointPayload = {
  readonly buffers: Map<string, FeedbackTextureSlot>;
};

type FeedbackGpuBuffers = {
  readonly currentBuffers: Map<string, FeedbackTextureSlot>;
  lastOutput: FeedbackTextureSlot | null;
  lastOutputProgFrame: number;
  lastOutputRegion: PictureRect | null;
};

export type FeedbackStepPlan =
  | { readonly kind: "same-frame"; readonly output: CompositorSurface }
  | { readonly kind: "step"; readonly startPf: number };

export type ShaderFeedbackManager = {
  planPrerollStart(
    nodeId: string,
    targetPf: number,
    prerollFrames: number,
    clipOriginPf: number,
    overrideSig?: string,
    densityKey?: number,
    historyKey?: string,
    wantMipmappedOutput?: boolean,
  ): number;
  beginStep(input: {
    readonly nodeId: string;
    readonly targetPf: number;
    readonly historyKey: string;
    readonly overrideSig: string;
    readonly densityKey: number;
    readonly clipOriginPf: number;
    readonly prerollFrames: number;
    readonly bufferSpecs: readonly FeedbackBufferSpec[];
    readonly wantMipmappedOutput: boolean;
  }): FeedbackStepPlan;
  getReadableSurfaces(nodeId: string, region: PictureRect): ReadonlyMap<string, CompositorSurface>;
  commitStep(input: {
    readonly nodeId: string;
    readonly pf: number;
    readonly clipOriginPf: number;
    readonly passOutputs: ReadonlyMap<string, CompositorSurface>;
    readonly feedback: PictureShaderFeedback;
    readonly finalOutput: CompositorSurface | null;
    readonly isTargetFrame: boolean;
  }): void;
  finishNodeStep(nodeId: string): void;
  markDirty(nodeId: string): void;
  invalidateNode(nodeId: string): void;
  clearAll(): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
  dispose(): void;
};

export function createShaderFeedbackManager(gpu: CompositorBackend): ShaderFeedbackManager {
  const gpuBuffersByNode = new Map<string, FeedbackGpuBuffers>();

  function destroySlot(slot: FeedbackTextureSlot | null | undefined, immediate = false): void {
    if (!slot) return;
    slot.tracked.destroy(immediate);
  }

  const history = createSequentialHistoryEngine<FeedbackCheckpointPayload>({
    semantics: "post-step",
    maxCheckpointsPerNode: MAX_CHECKPOINTS_PER_NODE,
    onDisposeCheckpoint: (_nodeId, cp, immediate) => {
      for (const slot of cp.payload.buffers.values()) destroySlot(slot, immediate);
      cp.payload.buffers.clear();
    },
  });

  function allocSlot(
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipmapped: boolean,
    opts: { readonly pinned?: boolean; readonly evict: () => void },
  ): FeedbackTextureSlot {
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const w = Math.max(1, Math.min(gpu.maxTexSize, width | 0));
    const h = Math.max(1, Math.min(gpu.maxTexSize, height | 0));
    const mipLevelCount = mipmapped ? computeMipLevelCount(w, h) : 1;
    const tracked = gpu.createPersistentTexture({
      width: w,
      height: h,
      format: fmt,
      mipLevelCount,
      renderable: true,
      ...(opts.pinned !== undefined ? { pinned: opts.pinned } : {}),
      evict: opts.evict,
    });
    const actualFmt: OffscreenSurfaceFormat = tracked.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    return { tracked, format: actualFmt };
  }

  function clearSlotToZero(slot: FeedbackTextureSlot): void {
    const target = texTarget(slot.tracked);
    gpu.clearTarget(target, [0, 0, 0, 0]);
    gpu.flushPendingClear(target.view);
    if (slot.tracked.mipLevelCount > 1) {
      gpu.generateMipmaps(slot.tracked);
    }
  }

  function copySlotToSlot(src: FeedbackTextureSlot, dst: FeedbackTextureSlot): void {
    gpu.copySurface(src.tracked, dst.tracked);
    if (dst.tracked.mipLevelCount > 1) {
      gpu.generateMipmaps(dst.tracked);
    }
  }

  function copySurfaceToSlot(src: CompositorSurface, dst: FeedbackTextureSlot): void {
    gpu.flushPendingClear(src.renderView ?? src.view);
    const srcFmt = src.format ?? OFFSCREEN_FORMAT;
    if (src.tex && src.width === dst.tracked.width && src.height === dst.tracked.height && srcFmt === dst.format) {
      gpu.copySurface(src, dst.tracked);
    } else if (src.view) {
      const target = texTarget(dst.tracked);
      gpu.clearTarget(target, [0, 0, 0, 0]);
      gpu.drawQuad(target, src.region, dst.tracked.width, dst.tracked.height, src.view, src.region, mat4Identity(), 1, null, 0, "none");
      gpu.flushPendingClear(target.view);
    } else {
      clearSlotToZero(dst);
      return;
    }
    if (dst.tracked.mipLevelCount > 1) {
      gpu.generateMipmaps(dst.tracked);
    }
  }

  function clearLastOutput(bufs: FeedbackGpuBuffers, immediate = false): void {
    destroySlot(bufs.lastOutput, immediate);
    bufs.lastOutput = null;
    bufs.lastOutputProgFrame = -1;
    bufs.lastOutputRegion = null;
  }

  function destroyNodeState(nodeId: string, immediate = false): void {
    const bufs = gpuBuffersByNode.get(nodeId);
    if (bufs) {
      gpuBuffersByNode.delete(nodeId);
      for (const slot of bufs.currentBuffers.values()) destroySlot(slot, immediate);
      bufs.currentBuffers.clear();
      clearLastOutput(bufs, immediate);
    }
    history.invalidateNode(nodeId, { immediate });
  }

  function ensureGpuBuffers(nodeId: string): FeedbackGpuBuffers {
    let bufs = gpuBuffersByNode.get(nodeId);
    if (!bufs) {
      bufs = {
        currentBuffers: new Map(),
        lastOutput: null,
        lastOutputProgFrame: -1,
        lastOutputRegion: null,
      };
      gpuBuffersByNode.set(nodeId, bufs);
    }
    return bufs;
  }

  function hasValidSameFrameOutput(
    bufs: FeedbackGpuBuffers | undefined,
    targetPf: number,
    wantMipmappedOutput: boolean,
  ): boolean {
    return Boolean(
      bufs
      && bufs.lastOutputProgFrame === targetPf
      && bufs.lastOutput !== null
      && bufs.lastOutputRegion !== null
      && (!wantMipmappedOutput || bufs.lastOutput.tracked.mipLevelCount > 1),
    );
  }

  function planPrerollStart(
    nodeId: string,
    targetPf: number,
    prerollFrames: number,
    clipOriginPf: number,
    overrideSig?: string,
    densityKey?: number,
    historyKey?: string,
    wantMipmappedOutput = false,
  ): number {
    const bufs = gpuBuffersByNode.get(nodeId);
    return history.planPrerollStart({
      nodeId,
      targetPf,
      prerollFrames,
      clipOriginPf,
      ...(overrideSig === undefined ? {} : { overrideSig }),
      ...(densityKey === undefined ? {} : { densityKey }),
      ...(historyKey === undefined ? {} : { historyKey }),
      hasCachedSameFrameOutput: hasValidSameFrameOutput(bufs, targetPf, wantMipmappedOutput),
    });
  }

  function ensureCurrentBuffers(nodeId: string, bufs: FeedbackGpuBuffers, specs: readonly FeedbackBufferSpec[]): boolean {
    let matches = bufs.currentBuffers.size === specs.length;
    if (matches) {
      for (const spec of specs) {
        const slot = bufs.currentBuffers.get(spec.name);
        const wantMips = spec.mipmapped ? computeMipLevelCount(spec.width, spec.height) : 1;
        const expectedFmt: OffscreenSurfaceFormat = spec.format === FLOAT16_FORMAT && gpu.hasFloat16Render ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        if (
          !slot
          || slot.tracked.width !== spec.width
          || slot.tracked.height !== spec.height
          || slot.format !== expectedFmt
          || slot.tracked.mipLevelCount !== wantMips
        ) {
          matches = false;
          break;
        }
      }
    }
    if (matches) {
      for (const slot of bufs.currentBuffers.values()) {
        slot.tracked.ledger.setPinned(true);
        slot.tracked.ledger.touch();
      }
      return false;
    }
    for (const slot of bufs.currentBuffers.values()) destroySlot(slot);
    bufs.currentBuffers.clear();
    try {
      for (const spec of specs) {
        const slot = allocSlot(spec.width, spec.height, spec.format, spec.mipmapped, {
          pinned: true,
          evict: () => { destroyNodeState(nodeId); },
        });
        bufs.currentBuffers.set(spec.name, slot);
      }
    } catch (err) {
      for (const slot of bufs.currentBuffers.values()) destroySlot(slot);
      bufs.currentBuffers.clear();
      throw err;
    }
    return true;
  }

  function beginStep(input: {
    readonly nodeId: string;
    readonly targetPf: number;
    readonly historyKey: string;
    readonly overrideSig: string;
    readonly densityKey: number;
    readonly clipOriginPf: number;
    readonly prerollFrames: number;
    readonly bufferSpecs: readonly FeedbackBufferSpec[];
    readonly wantMipmappedOutput: boolean;
  }): FeedbackStepPlan {
    const {
      nodeId,
      targetPf,
      historyKey,
      overrideSig,
      densityKey,
      clipOriginPf,
      prerollFrames,
      bufferSpecs,
      wantMipmappedOutput,
    } = input;

    const priorState = history.getState(nodeId);
    if (priorState && (priorState.historyKey !== historyKey || priorState.overrideSig !== overrideSig || priorState.densityKey !== densityKey)) {
      destroyNodeState(nodeId);
    }
    const bufs = ensureGpuBuffers(nodeId);

    const sameFrameReady = hasValidSameFrameOutput(bufs, targetPf, wantMipmappedOutput);
    if (sameFrameReady && history.getState(nodeId)?.lastProgFrame === targetPf) {
      for (const slot of bufs.currentBuffers.values()) {
        slot.tracked.ledger.touch();
        gpu.textureLedger.pinForFrame(slot.tracked.ledger);
      }
      const out = bufs.lastOutput!;
      out.tracked.ledger.touch();
      gpu.textureLedger.pinForFrame(out.tracked.ledger);
      return {
        kind: "same-frame",
        output: {
          tex: out.tracked,
          view: out.tracked.view,
          ...(out.tracked.renderView ? { renderView: out.tracked.renderView } : {}),
          width: out.tracked.width,
          height: out.tracked.height,
          mipLevelCount: out.tracked.mipLevelCount,
          format: out.format,
          bytes: out.tracked.bytes,
          region: { ...bufs.lastOutputRegion! },
          pooled: false,
          contentToken: `fb:${nodeId}:${historyKey}@${targetPf}`,
        },
      };
    }

    const reallocated = ensureCurrentBuffers(nodeId, bufs, bufferSpecs);
    const plan = history.planExecution({
      nodeId,
      targetPf,
      prerollFrames,
      clipOriginPf,
      historyKey,
      overrideSig,
      densityKey,
      hasCachedSameFrameOutput: false,
      canContinueState: !reallocated && bufs.currentBuffers.size > 0,
      isCheckpointCompatible: (cp: SequentialCheckpointRecord<FeedbackCheckpointPayload>) => {
        if (cp.payload.buffers.size !== bufferSpecs.length) return false;
        for (const spec of bufferSpecs) {
          const src = cp.payload.buffers.get(spec.name);
          const dst = bufs.currentBuffers.get(spec.name);
          if (!src || !dst || src.tracked.width !== dst.tracked.width || src.tracked.height !== dst.tracked.height || src.format !== dst.format) {
            return false;
          }
        }
        return true;
      },
    });

    if (plan.kind === "continue") {
      return { kind: "step", startPf: plan.startPf };
    }
    if (plan.kind === "restore-checkpoint") {
      const cp = plan.checkpoint;
      for (const [name, src] of cp.payload.buffers) {
        copySlotToSlot(src, bufs.currentBuffers.get(name)!);
        src.tracked.ledger.touch();
        gpu.textureLedger.pinForFrame(src.tracked.ledger);
      }
      history.markRestored(nodeId, cp.progFrame, clipOriginPf);
      return { kind: "step", startPf: plan.startPf };
    }

    // cold-start
    const floorPf = plan.kind === "cold-start" ? plan.startPf : targetPf;
    for (const slot of bufs.currentBuffers.values()) {
      clearSlotToZero(slot);
    }
    history.markColdStart(nodeId, floorPf, clipOriginPf);
    return { kind: "step", startPf: floorPf };
  }

  function getReadableSurfaces(nodeId: string, region: PictureRect): ReadonlyMap<string, CompositorSurface> {
    const out = new Map<string, CompositorSurface>();
    const bufs = gpuBuffersByNode.get(nodeId);
    const st = history.getState(nodeId);
    if (!bufs || !st) return out;
    for (const [name, slot] of bufs.currentBuffers) {
      gpu.textureLedger.pinForFrame(slot.tracked.ledger);
      out.set(name, {
        tex: slot.tracked,
        view: slot.tracked.view,
        ...(slot.tracked.renderView ? { renderView: slot.tracked.renderView } : {}),
        width: slot.tracked.width,
        height: slot.tracked.height,
        mipLevelCount: slot.tracked.mipLevelCount,
        format: slot.format,
        bytes: slot.tracked.bytes,
        region,
        pooled: false,
        contentToken: `fb-read:${nodeId}:${name}@${st.lastProgFrame}`,
      });
    }
    return out;
  }

  function commitStep(input: {
    readonly nodeId: string;
    readonly pf: number;
    readonly clipOriginPf: number;
    readonly passOutputs: ReadonlyMap<string, CompositorSurface>;
    readonly feedback: PictureShaderFeedback;
    readonly finalOutput: CompositorSurface | null;
    readonly isTargetFrame: boolean;
  }): void {
    const { nodeId, pf, clipOriginPf, passOutputs, feedback, finalOutput, isTargetFrame } = input;
    const bufs = gpuBuffersByNode.get(nodeId);
    const st = history.getState(nodeId);
    if (!bufs || !st) return;

    for (const [bufName, bufSpec] of Object.entries(feedback.buffers)) {
      const src = passOutputs.get(bufSpec.source);
      const dst = bufs.currentBuffers.get(bufName);
      if (src && dst) {
        copySurfaceToSlot(src, dst);
      }
    }
    history.commitFrame(nodeId, pf, st.fullHistoryValid);
    for (const slot of bufs.currentBuffers.values()) slot.tracked.ledger.touch();

    const shouldCheckpoint = shouldSaveSequentialCheckpoint(
      pf,
      clipOriginPf,
      SHADER_FEEDBACK_CHECKPOINT_STRIDE,
      st.fullHistoryValid,
    );
    if (shouldCheckpoint && !st.checkpoints.some(c => c.progFrame === pf)) {
      const cpBuffers = new Map<string, FeedbackTextureSlot>();
      let rec: SequentialCheckpointRecord<FeedbackCheckpointPayload> | null = null;
      try {
        for (const [name, slot] of bufs.currentBuffers) {
          const clone = allocSlot(slot.tracked.width, slot.tracked.height, slot.format, false, {
            pinned: true,
            evict: () => {
              if (rec) history.removeCheckpoint(nodeId, rec);
            },
          });
          copySlotToSlot(slot, clone);
          cpBuffers.set(name, clone);
        }
      } catch (err) {
        for (const slot of cpBuffers.values()) destroySlot(slot);
        cpBuffers.clear();
        throw err;
      }
      rec = history.saveCheckpoint(nodeId, pf, { buffers: cpBuffers });
      for (const slot of cpBuffers.values()) {
        slot.tracked.ledger.setPinned(false);
        gpu.textureLedger.pinForFrame(slot.tracked.ledger);
      }
      gpu.textureLedger.enforceBudget();
    }

    if (isTargetFrame) {
      if (!finalOutput) {
        clearLastOutput(bufs);
      } else {
        const outFmt = finalOutput.format ?? OFFSCREEN_FORMAT;
        const outMips = finalOutput.mipLevelCount ?? 1;
        const wantMip = outMips > 1;
        if (
          !bufs.lastOutput
          || bufs.lastOutput.tracked.width !== finalOutput.width
          || bufs.lastOutput.tracked.height !== finalOutput.height
          || bufs.lastOutput.format !== outFmt
          || bufs.lastOutput.tracked.mipLevelCount !== outMips
        ) {
          clearLastOutput(bufs);
          bufs.lastOutput = allocSlot(finalOutput.width, finalOutput.height, outFmt, wantMip, {
            pinned: false,
            evict: () => {
              const owner = gpuBuffersByNode.get(nodeId);
              if (owner) clearLastOutput(owner);
            },
          });
        }
        copySurfaceToSlot(finalOutput, bufs.lastOutput);
        bufs.lastOutputProgFrame = pf;
        bufs.lastOutputRegion = { ...finalOutput.region };
        bufs.lastOutput.tracked.ledger.touch();
        gpu.textureLedger.pinForFrame(bufs.lastOutput.tracked.ledger);
      }
    } else if (bufs.lastOutput !== null) {
      // Clear any earlier target output when stepping an intermediate preroll frame so an abort
      // mid-preroll can never return a stale output on a subsequent `same-frame` hit.
      clearLastOutput(bufs);
    }
  }

  function finishNodeStep(nodeId: string): void {
    const bufs = gpuBuffersByNode.get(nodeId);
    if (bufs) {
      for (const slot of bufs.currentBuffers.values()) slot.tracked.ledger.setPinned(false);
    }
  }

  function markDirty(nodeId: string): void {
    const bufs = gpuBuffersByNode.get(nodeId);
    if (bufs) clearLastOutput(bufs);
    history.markDirty(nodeId);
  }

  return {
    planPrerollStart,
    beginStep,
    getReadableSurfaces,
    commitStep,
    finishNodeStep,
    markDirty,
    invalidateNode(nodeId: string): void {
      destroyNodeState(nodeId);
    },
    clearAll(): void {
      for (const id of [...gpuBuffersByNode.keys()]) destroyNodeState(id);
      history.clearAll();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...gpuBuffersByNode.keys()]) {
        if (!liveNodeIds.has(id)) destroyNodeState(id);
      }
      history.pruneLive(liveNodeIds);
    },
    dispose(): void {
      for (const id of [...gpuBuffersByNode.keys()]) destroyNodeState(id, true);
      history.dispose();
    },
  };
}
