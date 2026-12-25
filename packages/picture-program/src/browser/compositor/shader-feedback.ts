import type { PictureShaderFeedback } from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity } from "../../space-math.js";
import {
  GPU_TEXTURE_USAGE,
  type GpuTexture,
  type GpuTextureView,
} from "../webgpu-types.js";
import {
  computeMipLevelCount,
  estimateTextureBytes,
  type GpuContext,
  type TextureLedgerHandle,
} from "./gpu-context.js";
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
  readonly tex: GpuTexture;
  readonly view: GpuTextureView;
  readonly renderView: GpuTextureView | null;
  readonly width: number;
  readonly height: number;
  readonly format: OffscreenSurfaceFormat;
  readonly mipLevelCount: number;
  readonly bytes: number;
};

type FeedbackCheckpointPayload = {
  readonly buffers: Map<string, FeedbackTextureSlot>;
  ledgerHandle: TextureLedgerHandle;
};

type FeedbackGpuBuffers = {
  readonly currentBuffers: Map<string, FeedbackTextureSlot>;
  currentLedgerHandle: TextureLedgerHandle | null;
  lastOutput: FeedbackTextureSlot | null;
  lastOutputProgFrame: number;
  lastOutputRegion: PictureRect | null;
  lastOutputLedgerHandle: TextureLedgerHandle | null;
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
  invalidateNode(nodeId: string): void;
  clearAll(): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
  dispose(): void;
};

export function createShaderFeedbackManager(gpu: GpuContext): ShaderFeedbackManager {
  const gpuBuffersByNode = new Map<string, FeedbackGpuBuffers>();

  function destroySlot(slot: FeedbackTextureSlot | null | undefined, immediate = false): void {
    if (!slot) return;
    if (immediate) {
      try { slot.tex.destroy(); } catch {}
    } else {
      gpu.destroyResource(slot.tex);
    }
  }

  const history = createSequentialHistoryEngine<FeedbackCheckpointPayload>({
    semantics: "post-step",
    maxCheckpointsPerNode: MAX_CHECKPOINTS_PER_NODE,
    onDisposeCheckpoint: (_nodeId, cp, immediate) => {
      cp.payload.ledgerHandle.remove();
      for (const slot of cp.payload.buffers.values()) destroySlot(slot, immediate);
      cp.payload.buffers.clear();
    },
  });

  function allocSlot(
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipmapped: boolean,
  ): FeedbackTextureSlot {
    const w = Math.max(1, Math.min(gpu.maxTexSize, width | 0));
    const h = Math.max(1, Math.min(gpu.maxTexSize, height | 0));
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const mipLevelCount = mipmapped ? computeMipLevelCount(w, h) : 1;
    const tex = gpu.device.createTexture({
      size: [w, h, 1],
      format: fmt,
      ...(mipLevelCount > 1 ? { mipLevelCount } : {}),
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT
        | GPU_TEXTURE_USAGE.TEXTURE_BINDING
        | GPU_TEXTURE_USAGE.STORAGE_BINDING
        | GPU_TEXTURE_USAGE.COPY_SRC
        | GPU_TEXTURE_USAGE.COPY_DST,
    });
    const view = tex.createView();
    const renderView = mipLevelCount > 1 ? tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : null;
    const bytes = estimateTextureBytes(w, h, fmt, mipLevelCount);
    return { tex, view, renderView, width: w, height: h, format: fmt, mipLevelCount, bytes };
  }

  function clearSlotToZero(slot: FeedbackTextureSlot): void {
    const view = slot.renderView ?? slot.view;
    const enc = gpu.ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.end();
    if (slot.mipLevelCount > 1) {
      gpu.generateMipmaps(slot.tex, slot.width, slot.height, slot.format, slot.mipLevelCount, slot.renderView ?? undefined);
    }
  }

  function copySlotToSlot(src: FeedbackTextureSlot, dst: FeedbackTextureSlot): void {
    const enc = gpu.ensureEncoder();
    enc.copyTextureToTexture({ texture: src.tex }, { texture: dst.tex }, [dst.width, dst.height, 1]);
    if (dst.mipLevelCount > 1) {
      gpu.generateMipmaps(dst.tex, dst.width, dst.height, dst.format, dst.mipLevelCount, dst.renderView ?? undefined);
    }
  }

  function copySurfaceToSlot(src: CompositorSurface, dst: FeedbackTextureSlot): void {
    gpu.flushPendingClear(src.renderView ?? src.view);
    const srcFmt = src.format ?? OFFSCREEN_FORMAT;
    if (src.tex && src.width === dst.width && src.height === dst.height && srcFmt === dst.format) {
      const enc = gpu.ensureEncoder();
      enc.copyTextureToTexture({ texture: src.tex }, { texture: dst.tex }, [dst.width, dst.height, 1]);
    } else if (src.view) {
      const target = {
        tex: dst.tex,
        view: dst.renderView ?? dst.view,
        format: dst.format,
        isScreen: false,
      };
      gpu.clearTarget(target, [0, 0, 0, 0]);
      gpu.drawQuad(target, src.region, dst.width, dst.height, src.view, src.region, mat4Identity(), 1, null, 0, "none");
      gpu.flushPendingClear(target.view);
    } else {
      clearSlotToZero(dst);
      return;
    }
    if (dst.mipLevelCount > 1) {
      gpu.generateMipmaps(dst.tex, dst.width, dst.height, dst.format, dst.mipLevelCount, dst.renderView ?? undefined);
    }
  }

  function clearLastOutput(bufs: FeedbackGpuBuffers, immediate = false): void {
    bufs.lastOutputLedgerHandle?.remove();
    bufs.lastOutputLedgerHandle = null;
    destroySlot(bufs.lastOutput, immediate);
    bufs.lastOutput = null;
    bufs.lastOutputProgFrame = -1;
    bufs.lastOutputRegion = null;
  }

  function destroyNodeState(nodeId: string, immediate = false): void {
    const bufs = gpuBuffersByNode.get(nodeId);
    if (bufs) {
      gpuBuffersByNode.delete(nodeId);
      bufs.currentLedgerHandle?.remove();
      bufs.currentLedgerHandle = null;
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
        currentLedgerHandle: null,
        lastOutput: null,
        lastOutputProgFrame: -1,
        lastOutputRegion: null,
        lastOutputLedgerHandle: null,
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
      && (!wantMipmappedOutput || bufs.lastOutput.mipLevelCount > 1),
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
        if (!slot || slot.width !== spec.width || slot.height !== spec.height || slot.format !== spec.format || slot.mipLevelCount !== wantMips) {
          matches = false;
          break;
        }
      }
    }
    if (matches) {
      bufs.currentLedgerHandle?.setPinned(true);
      bufs.currentLedgerHandle?.touch();
      return false;
    }
    bufs.currentLedgerHandle?.remove();
    bufs.currentLedgerHandle = null;
    for (const slot of bufs.currentBuffers.values()) destroySlot(slot);
    bufs.currentBuffers.clear();
    let totalBytes = 0;
    for (const spec of specs) {
      const slot = allocSlot(spec.width, spec.height, spec.format, spec.mipmapped);
      bufs.currentBuffers.set(spec.name, slot);
      totalBytes += slot.bytes;
    }
    bufs.currentLedgerHandle = gpu.textureLedger.register({
      bytes: totalBytes,
      pinned: true,
      evict: () => { destroyNodeState(nodeId); },
    });
    gpu.textureLedger.enforceBudget(bufs.currentLedgerHandle);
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
    if (priorState && priorState.historyKey !== historyKey) {
      destroyNodeState(nodeId);
    }
    const bufs = ensureGpuBuffers(nodeId);

    const sameFrameReady = hasValidSameFrameOutput(bufs, targetPf, wantMipmappedOutput);
    if (sameFrameReady && history.getState(nodeId)?.lastProgFrame === targetPf) {
      bufs.currentLedgerHandle?.touch();
      bufs.lastOutputLedgerHandle?.touch();
      gpu.textureLedger.pinForFrame(bufs.currentLedgerHandle);
      gpu.textureLedger.pinForFrame(bufs.lastOutputLedgerHandle);
      const out = bufs.lastOutput!;
      return {
        kind: "same-frame",
        output: {
          tex: out.tex,
          view: out.view,
          ...(out.renderView ? { renderView: out.renderView } : {}),
          width: out.width,
          height: out.height,
          mipLevelCount: out.mipLevelCount,
          format: out.format,
          bytes: out.bytes,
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
          if (!src || !dst || src.width !== dst.width || src.height !== dst.height || src.format !== dst.format) {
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
      }
      cp.payload.ledgerHandle.touch();
      gpu.textureLedger.pinForFrame(cp.payload.ledgerHandle);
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
    gpu.textureLedger.pinForFrame(bufs.currentLedgerHandle);
    for (const [name, slot] of bufs.currentBuffers) {
      out.set(name, {
        tex: slot.tex,
        view: slot.view,
        ...(slot.renderView ? { renderView: slot.renderView } : {}),
        width: slot.width,
        height: slot.height,
        mipLevelCount: slot.mipLevelCount,
        format: slot.format,
        bytes: slot.bytes,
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
    bufs.currentLedgerHandle?.touch();

    const shouldCheckpoint = shouldSaveSequentialCheckpoint(
      pf,
      clipOriginPf,
      SHADER_FEEDBACK_CHECKPOINT_STRIDE,
      st.fullHistoryValid,
    );
    if (shouldCheckpoint && !st.checkpoints.some(c => c.progFrame === pf)) {
      const cpBuffers = new Map<string, FeedbackTextureSlot>();
      let cpBytes = 0;
      for (const [name, slot] of bufs.currentBuffers) {
        const clone = allocSlot(slot.width, slot.height, slot.format, false);
        copySlotToSlot(slot, clone);
        cpBuffers.set(name, clone);
        cpBytes += clone.bytes;
      }
      const payload: FeedbackCheckpointPayload = {
        buffers: cpBuffers,
        ledgerHandle: null as unknown as TextureLedgerHandle,
      };
      const rec = history.saveCheckpoint(nodeId, pf, payload);
      payload.ledgerHandle = gpu.textureLedger.register({
        bytes: cpBytes,
        pinned: false,
        evict: () => {
          history.removeCheckpoint(nodeId, rec);
        },
      });
      gpu.textureLedger.enforceBudget(payload.ledgerHandle);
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
          || bufs.lastOutput.width !== finalOutput.width
          || bufs.lastOutput.height !== finalOutput.height
          || bufs.lastOutput.format !== outFmt
          || bufs.lastOutput.mipLevelCount !== outMips
        ) {
          clearLastOutput(bufs);
          bufs.lastOutput = allocSlot(finalOutput.width, finalOutput.height, outFmt, wantMip);
          bufs.lastOutputLedgerHandle = gpu.textureLedger.register({
            bytes: bufs.lastOutput.bytes,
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
        bufs.lastOutputLedgerHandle?.touch();
        gpu.textureLedger.pinForFrame(bufs.lastOutputLedgerHandle);
        gpu.textureLedger.enforceBudget(bufs.lastOutputLedgerHandle ?? undefined);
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
      bufs.currentLedgerHandle?.setPinned(false);
    }
  }

  return {
    planPrerollStart,
    beginStep,
    getReadableSurfaces,
    commitStep,
    finishNodeStep,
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
