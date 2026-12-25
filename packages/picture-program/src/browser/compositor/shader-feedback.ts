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
  computeSequentialFloorPf,
  findBestCheckpointInRange,
  shouldSaveSequentialCheckpoint,
} from "./sequential-history.js";

/**
 * GPU-native persistent feedback state manager for `shader` nodes (`PictureShaderProgram.feedback`).
 *
 * Maintains per-node persistent `rgba16float`/`rgba8unorm` GPU textures, sparse GPU-to-GPU
 * checkpoints (`copyTextureToTexture` every 15 frames when full history from clip origin is valid,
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

type FeedbackCheckpoint = {
  readonly progFrame: number;
  readonly buffers: Map<string, FeedbackTextureSlot>;
  readonly ledgerHandle: TextureLedgerHandle;
};

type FeedbackNodeState = {
  historyKey: string;
  overrideSig: string;
  densityKey: number;
  lastProgFrame: number;
  historyStartPf: number;
  fullHistoryValid: boolean;
  readonly currentBuffers: Map<string, FeedbackTextureSlot>;
  currentLedgerHandle: TextureLedgerHandle | null;
  lastOutput: FeedbackTextureSlot | null;
  lastOutputProgFrame: number;
  lastOutputRegion: PictureRect | null;
  lastOutputLedgerHandle: TextureLedgerHandle | null;
  readonly checkpoints: FeedbackCheckpoint[];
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
  const nodeStates = new Map<string, FeedbackNodeState>();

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
    const bpp = fmt === FLOAT16_FORMAT ? 8 : 4;
    const bytes = mipLevelCount > 1 ? Math.ceil((w * h * bpp * 4) / 3) : w * h * bpp;
    return { tex, view, renderView, width: w, height: h, format: fmt, mipLevelCount, bytes };
  }

  function destroySlot(slot: FeedbackTextureSlot | null | undefined, immediate = false): void {
    if (!slot) return;
    if (immediate) {
      try { slot.tex.destroy(); } catch {}
    } else {
      gpu.destroyResource(slot.tex);
    }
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

  function clearLastOutput(st: FeedbackNodeState, immediate = false): void {
    st.lastOutputLedgerHandle?.remove();
    st.lastOutputLedgerHandle = null;
    destroySlot(st.lastOutput, immediate);
    st.lastOutput = null;
    st.lastOutputProgFrame = -1;
    st.lastOutputRegion = null;
  }

  function removeCheckpoint(st: FeedbackNodeState, cp: FeedbackCheckpoint, immediate = false): void {
    const idx = st.checkpoints.indexOf(cp);
    if (idx >= 0) st.checkpoints.splice(idx, 1);
    cp.ledgerHandle.remove();
    for (const slot of cp.buffers.values()) destroySlot(slot, immediate);
    cp.buffers.clear();
  }

  function destroyNodeState(nodeId: string, immediate = false): void {
    const st = nodeStates.get(nodeId);
    if (!st) return;
    nodeStates.delete(nodeId);
    st.currentLedgerHandle?.remove();
    st.currentLedgerHandle = null;
    for (const slot of st.currentBuffers.values()) destroySlot(slot, immediate);
    st.currentBuffers.clear();
    clearLastOutput(st, immediate);
    for (const cp of [...st.checkpoints]) removeCheckpoint(st, cp, immediate);
  }

  function findBestCheckpoint(st: FeedbackNodeState, floorPf: number, targetPf: number): FeedbackCheckpoint | null {
    return findBestCheckpointInRange(st.checkpoints, floorPf, targetPf, false);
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
    const floorPf = computeSequentialFloorPf(targetPf, prerollFrames, clipOriginPf);
    const st = nodeStates.get(nodeId);
    if (!st) return floorPf;
    if (historyKey !== undefined && st.historyKey !== historyKey) return floorPf;
    if (overrideSig !== undefined && st.overrideSig !== overrideSig) return floorPf;
    if (densityKey !== undefined && st.densityKey !== densityKey) return floorPf;
    if (
      st.lastProgFrame === targetPf
      && st.lastOutputProgFrame === targetPf
      && st.lastOutput !== null
      && (!wantMipmappedOutput || st.lastOutput.mipLevelCount > 1)
    ) {
      return targetPf;
    }
    if (st.lastProgFrame >= floorPf && st.lastProgFrame < targetPf && st.historyStartPf <= floorPf && st.currentBuffers.size > 0) {
      return st.lastProgFrame + 1;
    }
    const cp = findBestCheckpoint(st, floorPf, targetPf);
    if (cp !== null) return cp.progFrame + 1;
    return floorPf;
  }

  function ensureCurrentBuffers(nodeId: string, st: FeedbackNodeState, specs: readonly FeedbackBufferSpec[]): boolean {
    let matches = st.currentBuffers.size === specs.length;
    if (matches) {
      for (const spec of specs) {
        const slot = st.currentBuffers.get(spec.name);
        const wantMips = spec.mipmapped ? computeMipLevelCount(spec.width, spec.height) : 1;
        if (!slot || slot.width !== spec.width || slot.height !== spec.height || slot.format !== spec.format || slot.mipLevelCount !== wantMips) {
          matches = false;
          break;
        }
      }
    }
    if (matches) {
      st.currentLedgerHandle?.setPinned(true);
      st.currentLedgerHandle?.touch();
      return false;
    }
    st.currentLedgerHandle?.remove();
    st.currentLedgerHandle = null;
    for (const slot of st.currentBuffers.values()) destroySlot(slot);
    st.currentBuffers.clear();
    let totalBytes = 0;
    for (const spec of specs) {
      const slot = allocSlot(spec.width, spec.height, spec.format, spec.mipmapped);
      st.currentBuffers.set(spec.name, slot);
      totalBytes += slot.bytes;
    }
    st.currentLedgerHandle = gpu.textureLedger.register({
      bytes: totalBytes,
      pinned: true,
      evict: () => { destroyNodeState(nodeId); },
    });
    gpu.textureLedger.enforceBudget(st.currentLedgerHandle);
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
    let st = nodeStates.get(nodeId);
    if (st && st.historyKey !== historyKey) {
      destroyNodeState(nodeId);
      st = undefined;
    }
    if (!st) {
      st = {
        historyKey,
        overrideSig,
        densityKey,
        lastProgFrame: -1,
        historyStartPf: Number.POSITIVE_INFINITY,
        fullHistoryValid: false,
        currentBuffers: new Map(),
        currentLedgerHandle: null,
        lastOutput: null,
        lastOutputProgFrame: -1,
        lastOutputRegion: null,
        lastOutputLedgerHandle: null,
        checkpoints: [],
      };
      nodeStates.set(nodeId, st);
    }

    if (
      st.lastProgFrame === targetPf
      && st.lastOutputProgFrame === targetPf
      && st.lastOutput !== null
      && st.lastOutputRegion !== null
      && (!wantMipmappedOutput || st.lastOutput.mipLevelCount > 1)
    ) {
      st.currentLedgerHandle?.touch();
      st.lastOutputLedgerHandle?.touch();
      gpu.textureLedger.pinForFrame(st.currentLedgerHandle);
      gpu.textureLedger.pinForFrame(st.lastOutputLedgerHandle);
      const out = st.lastOutput;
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
          region: { ...st.lastOutputRegion },
          pooled: false,
          contentToken: `fb:${nodeId}:${historyKey}@${targetPf}`,
        },
      };
    }

    const reallocated = ensureCurrentBuffers(nodeId, st, bufferSpecs);
    const floorPf = computeSequentialFloorPf(targetPf, prerollFrames, clipOriginPf);

    if (!reallocated && st.lastProgFrame >= floorPf && st.lastProgFrame < targetPf && st.historyStartPf <= floorPf) {
      return { kind: "step", startPf: st.lastProgFrame + 1 };
    }

    const cp = findBestCheckpoint(st, floorPf, targetPf);
    if (cp !== null && cp.buffers.size === bufferSpecs.length) {
      let compatible = true;
      for (const spec of bufferSpecs) {
        const src = cp.buffers.get(spec.name);
        const dst = st.currentBuffers.get(spec.name);
        if (!src || !dst || src.width !== dst.width || src.height !== dst.height || src.format !== dst.format) {
          compatible = false;
          break;
        }
      }
      if (compatible) {
        for (const [name, src] of cp.buffers) {
          copySlotToSlot(src, st.currentBuffers.get(name)!);
        }
        cp.ledgerHandle.touch();
        gpu.textureLedger.pinForFrame(cp.ledgerHandle);
        st.lastProgFrame = cp.progFrame;
        st.historyStartPf = clipOriginPf;
        st.fullHistoryValid = true;
        return { kind: "step", startPf: cp.progFrame + 1 };
      }
    }

    for (const slot of st.currentBuffers.values()) {
      clearSlotToZero(slot);
    }
    st.lastProgFrame = floorPf - 1;
    st.historyStartPf = floorPf;
    st.fullHistoryValid = floorPf === clipOriginPf;
    return { kind: "step", startPf: floorPf };
  }

  function getReadableSurfaces(nodeId: string, region: PictureRect): ReadonlyMap<string, CompositorSurface> {
    const out = new Map<string, CompositorSurface>();
    const st = nodeStates.get(nodeId);
    if (!st) return out;
    gpu.textureLedger.pinForFrame(st.currentLedgerHandle);
    for (const [name, slot] of st.currentBuffers) {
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
    const st = nodeStates.get(nodeId);
    if (!st) return;

    for (const [bufName, bufSpec] of Object.entries(feedback.buffers)) {
      const src = passOutputs.get(bufSpec.source);
      const dst = st.currentBuffers.get(bufName);
      if (src && dst) {
        copySurfaceToSlot(src, dst);
      }
    }
    st.lastProgFrame = pf;
    st.currentLedgerHandle?.touch();

    const shouldCheckpoint = shouldSaveSequentialCheckpoint(
      pf,
      clipOriginPf,
      SHADER_FEEDBACK_CHECKPOINT_STRIDE,
      st.fullHistoryValid,
    );
    if (shouldCheckpoint && !st.checkpoints.some(c => c.progFrame === pf)) {
      while (st.checkpoints.length >= MAX_CHECKPOINTS_PER_NODE) {
        removeCheckpoint(st, st.checkpoints[0]!);
      }
      const cpBuffers = new Map<string, FeedbackTextureSlot>();
      let cpBytes = 0;
      for (const [name, slot] of st.currentBuffers) {
        const clone = allocSlot(slot.width, slot.height, slot.format, false);
        copySlotToSlot(slot, clone);
        cpBuffers.set(name, clone);
        cpBytes += clone.bytes;
      }
      const cp: FeedbackCheckpoint = {
        progFrame: pf,
        buffers: cpBuffers,
        ledgerHandle: gpu.textureLedger.register({
          bytes: cpBytes,
          pinned: false,
          evict: () => {
            const owner = nodeStates.get(nodeId);
            if (owner) removeCheckpoint(owner, cp);
          },
        }),
      };
      st.checkpoints.push(cp);
      gpu.textureLedger.enforceBudget(cp.ledgerHandle);
    }

    if (isTargetFrame) {
      if (!finalOutput) {
        clearLastOutput(st);
      } else {
        const outFmt = finalOutput.format ?? OFFSCREEN_FORMAT;
        const outMips = finalOutput.mipLevelCount ?? 1;
        const wantMip = outMips > 1;
        if (
          !st.lastOutput
          || st.lastOutput.width !== finalOutput.width
          || st.lastOutput.height !== finalOutput.height
          || st.lastOutput.format !== outFmt
          || st.lastOutput.mipLevelCount !== outMips
        ) {
          clearLastOutput(st);
          st.lastOutput = allocSlot(finalOutput.width, finalOutput.height, outFmt, wantMip);
          st.lastOutputLedgerHandle = gpu.textureLedger.register({
            bytes: st.lastOutput.bytes,
            pinned: false,
            evict: () => {
              const owner = nodeStates.get(nodeId);
              if (owner) clearLastOutput(owner);
            },
          });
        }
        copySurfaceToSlot(finalOutput, st.lastOutput);
        st.lastOutputProgFrame = pf;
        st.lastOutputRegion = { ...finalOutput.region };
        st.lastOutputLedgerHandle?.touch();
        gpu.textureLedger.pinForFrame(st.lastOutputLedgerHandle);
        gpu.textureLedger.enforceBudget(st.lastOutputLedgerHandle ?? undefined);
      }
    } else if (st.lastOutput !== null) {
      // Clear any earlier target output when stepping an intermediate preroll frame so an abort
      // mid-preroll can never return a stale output on a subsequent `same-frame` hit.
      clearLastOutput(st);
    }
  }

  function finishNodeStep(nodeId: string): void {
    const st = nodeStates.get(nodeId);
    if (st) {
      st.currentLedgerHandle?.setPinned(false);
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
      for (const id of [...nodeStates.keys()]) destroyNodeState(id);
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...nodeStates.keys()]) {
        if (!liveNodeIds.has(id)) destroyNodeState(id);
      }
    },
    dispose(): void {
      for (const id of [...nodeStates.keys()]) destroyNodeState(id, true);
    },
  };
}
