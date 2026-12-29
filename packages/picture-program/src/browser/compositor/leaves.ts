import {
  rational,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  PICTURE_GAUSSIAN_BLUR,
  canvasSequentialPrerollFrames,
  type PicturePath,
  type PictureCompositorNode,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import {
  activeDiscreteFrameForInstant,
  makeSampleInstant,
  resolveSpanOriginProgFrame,
  type SampleClock,
  type SampleInstant,
} from "../../temporal-footprint.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
} from "../animation-eval.js";
import { mat4Identity, mat4Multiply } from "../../space-math.js";
import { projectRationalToExact } from "../time-map-eval.js";
import { PATH_MASK_AA_MARGIN_PX, quantizeDensityScale } from "./frame-geometry.js";
export { PATH_MASK_AA_MARGIN_PX };
import {
  surfTarget,
  type BackendTexture,
  type BackendTextureView,
  type CompositorBackend,
} from "./backend-contract.js";
import type { ShaderAndGradePasses } from "./passes.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
import {
  createSequentialHistoryEngine,
  shouldSaveSequentialCheckpoint,
} from "./sequential-history.js";
import {
  OFFSCREEN_FORMAT,
  type CanvasLeafRenderContext,
  type CompositorHostDeps,
  type CompositorSurface,
  type RuntimeVisualEntry,
  type SpriteAtlasItem,
  type SpriteDrawResult,
  type SpriteTransformSpec,
} from "./types.js";

/** Worker-first OffscreenCanvas leaf renderer, GPU sprite atlas, sparse sequential checkpoints, and vector path masks. */

const PATH_MASK_EXPANSION_EPSILON_PX = 0.05;
const PATH_MASK_OPACITY_EPSILON = 1e-4;

type CanvasLeafNode = Extract<PictureCompositorNode, { readonly kind: "canvas-leaf" }>;
type PathMaskNode = Extract<PictureCompositorNode, { readonly kind: "path-mask" }>;

type SpriteAtlasBuiltPage = {
  readonly tracked: BackendTexture;
  readonly tex: BackendTexture;
  readonly view: BackendTextureView;
  readonly width: number;
  readonly height: number;
  readonly pixelW: number;
  readonly pixelH: number;
};

type SpriteAtlasItemLayout = {
  readonly item: SpriteAtlasItem;
  readonly idx: number;
  readonly cell: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly rect: PictureRect;
  readonly pad: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly pageIndex: number;
};

type SpriteAtlasBuilt = {
  readonly key: string;
  readonly pages: readonly SpriteAtlasBuiltPage[];
  readonly items: Map<string, SpriteAtlasItemLayout>;
};

type TrackedUploadTextureEntry = BackendTexture & {
  key?: string | null;
};

export type EvaluatedPathMaskState = {
  readonly shapes: readonly {
    readonly path: PicturePath;
    readonly mode: "add" | "subtract" | "intersect";
    readonly opacity: number;
    readonly invert: boolean;
  }[];
  readonly expansion: number;
  readonly feather: number;
  readonly opacity: number;
};

export type LeafRenderer = {
  planPrerollStart(
    nodeId: string,
    targetPf: number,
    prerollFrames: number,
    clipOriginPf: number,
    overrideSig?: string,
    outputDensity?: number,
  ): number;
  renderCanvasLeaf(
    nodeId: string,
    node: CanvasLeafNode,
    instant: SampleInstant,
    density: number,
    signal: AbortSignal | undefined,
    resolvedInputs: Map<string, CanvasImageSource> | null,
    resolveInputsForInstant?: (stepInstant: SampleInstant) => Promise<Map<string, CanvasImageSource> | null>,
    overrideSig?: string,
    inputContentSig?: string,
  ): Promise<CompositorSurface | null>;
  evalPathMaskState(node: PathMaskNode, instant: SampleInstant): EvaluatedPathMaskState;
  rasterizePathMask(
    nodeId: string,
    node: PathMaskNode,
    q: { readonly region: PictureRect; readonly width: number; readonly height: number },
    density: number,
    instant: SampleInstant,
  ): CompositorSurface | null;
  saveCanvasCheckpoint(nodeId: string, leaf: RuntimeVisualEntry | null | undefined): void;
  invalidateNode(nodeId: string, preserveCheckpoints?: boolean): void;
  invalidateAll(): void;
  clearCachedTextures(): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
  dispose(): void;
};

const STATIC_LEAF_DENSITY_QUANT = { min: 1.0, max: 4.0, stepsPerOctave: 2 } as const;

function spriteAffineMat4(spec: SpriteTransformSpec, ox: number, oy: number): number[] {
  const tx = spec.tx || 0;
  const ty = spec.ty || 0;
  const sx = spec.sx ?? 1;
  const sy = spec.sy ?? 1;
  const rot = ((spec.rotateDeg || 0) * Math.PI) / 180;
  const kx = spec.skewXDeg ? Math.tan((spec.skewXDeg * Math.PI) / 180) : 0;
  const ky = spec.skewYDeg ? Math.tan((spec.skewYDeg * Math.PI) / 180) : 0;
  if (tx === 0 && ty === 0 && sx === 1 && sy === 1 && rot === 0 && kx === 0 && ky === 0) return mat4Identity();
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const a = sx * (cos - sin * ky);
  const b = sy * (sin + cos * ky);
  const c = sx * (cos * kx - sin);
  const d = sy * (sin * kx + cos);
  const e = ox + tx - (a * ox + c * oy);
  const f = oy + ty - (b * ox + d * oy);
  return [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1];
}

export function createLeafRenderer(
  gpu: CompositorBackend,
  host: CompositorHostDeps,
  passes: ShaderAndGradePasses,
  metrics: CompositorSessionMetrics,
): LeafRenderer {
  const canvasTextures = new Map<string, TrackedUploadTextureEntry>();
  const pathMaskTextures = new Map<string, TrackedUploadTextureEntry>();
  const pathMaskFinalTextures = new Map<string, TrackedUploadTextureEntry>();
  let leafInvalidationSeq = 0;
  const leafVersionByNode = new Map<string, number>();
  const pathMaskShapeKeyCache = new WeakMap<PathMaskNode, string>();
  const spriteAtlasCache = new Map<string, SpriteAtlasBuilt>();
  const sequentialHistory = createSequentialHistoryEngine<unknown>({
    semantics: "pre-step",
    maxCheckpointsPerNode: 64,
    preserveOriginCheckpoint: true,
    maxCheckpointDistance: 600,
  });
  let pathMaskCanvasA: OffscreenCanvas | null = null;
  let pathMaskCanvasB: OffscreenCanvas | null = null;

  function deleteCanvasTexture(nodeId: string): void {
    const existing = canvasTextures.get(nodeId);
    if (!existing) return;
    canvasTextures.delete(nodeId);
    existing.destroy();
  }

  function deletePathMaskTexture(nodeId: string): void {
    const existing = pathMaskTextures.get(nodeId);
    if (!existing) return;
    pathMaskTextures.delete(nodeId);
    existing.destroy();
  }

  function deletePathMaskFinalTexture(nodeId: string): void {
    const existing = pathMaskFinalTextures.get(nodeId);
    if (!existing) return;
    pathMaskFinalTextures.delete(nodeId);
    existing.destroy();
  }

  function cloneCheckpointSnapshot(value: unknown): unknown {
    try { return structuredClone(value); } catch { return value; }
  }

  function planPrerollStart(
    nodeId: string,
    targetPf: number,
    prerollFrames: number,
    clipOriginPf: number,
    overrideSig?: string,
    outputDensity?: number,
  ): number {
    const leaf = host.getRendersById().get(nodeId);
    const canCheckpoint = typeof leaf?.captureState === "function" && typeof leaf?.restoreState === "function";
    const compNode = host.getState().document.compositor?.nodes[nodeId];
    const hasInputs = compNode?.kind === "canvas-leaf"
      && compNode.inputs !== undefined
      && Object.keys(compNode.inputs).length > 0;
    let densityKey: number | undefined;
    let historyKey: string | undefined;
    if (compNode?.kind === "canvas-leaf" && outputDensity !== undefined) {
      const padL = Math.max(0, Math.ceil(compNode.outset?.left ?? 0));
      const padR = Math.max(0, Math.ceil(compNode.outset?.right ?? 0));
      const padT = Math.max(0, Math.ceil(compNode.outset?.top ?? 0));
      const padB = Math.max(0, Math.ceil(compNode.outset?.bottom ?? 0));
      const totalW = compNode.reference.width + padL + padR;
      const totalH = compNode.reference.height + padT + padB;
      let pw = Math.max(1, Math.round(totalW * outputDensity));
      let ph = Math.max(1, Math.round(totalH * outputDensity));
      if (pw > gpu.maxTexSize || ph > gpu.maxTexSize) {
        const k = Math.min(gpu.maxTexSize / pw, gpu.maxTexSize / ph);
        pw = Math.max(1, Math.floor(pw * k));
        ph = Math.max(1, Math.floor(ph * k));
      }
      densityKey = Math.round((pw / totalW) * 1000);
      historyKey = `${pw}x${ph}|${host.getFontCatalogKey()}|${overrideSig ?? ""}`;
    }
    return sequentialHistory.planPrerollStart({
      nodeId,
      targetPf,
      prerollFrames,
      clipOriginPf,
      ...(overrideSig === undefined ? {} : { overrideSig }),
      ...(densityKey === undefined ? {} : { densityKey }),
      ...(historyKey === undefined ? {} : { historyKey }),
      hasCachedSameFrameOutput: !hasInputs && canvasTextures.has(nodeId),
      canUseCheckpoints: canCheckpoint,
    });
  }

  function saveCheckpoint(cpKey: string, progFrame: number, snapshot: unknown): void {
    if (snapshot === undefined) return;
    sequentialHistory.saveCheckpoint(cpKey, progFrame, cloneCheckpointSnapshot(snapshot));
  }

  function resolveLeafExactTime(leaf: RuntimeVisualEntry, instant: SampleInstant): ExactTemporalValue {
    const rawTime = leaf.sourceTime !== undefined
      ? host.timeEval.readSourceTimeExact(leaf.sourceTime, instant)
      : null;
    if (rawTime !== null) return rawTime;
    return projectRationalToExact(instant.timeRat);
  }

  function deleteSpriteAtlas(nodeId: string): void {
    const existing = spriteAtlasCache.get(nodeId);
    if (!existing) return;
    spriteAtlasCache.delete(nodeId);
    for (const page of existing.pages) page.tracked.destroy();
  }

  function ensureCanvasSpriteAtlas(
    nodeId: string,
    node: CanvasLeafNode,
    leaf: RuntimeVisualEntry,
    density: number,
    signal: AbortSignal | undefined,
  ): SpriteAtlasBuilt | null {
    if (typeof leaf.atlas !== "function") return null;
    const plan = leaf.atlas();
    if (!plan || !Array.isArray(plan.items) || plan.items.length === 0) return null;
    const fontKey = host.getFontCatalogKey();
    const refW = node.reference.width;
    const refH = node.reference.height;
    const qDensity = quantizeDensityScale(density, STATIC_LEAF_DENSITY_QUANT);
    const atlasKey = plan.key + "|" + refW + "x" + refH + "|" + qDensity + "|" + fontKey;
    const existing = spriteAtlasCache.get(nodeId);
    if (existing && existing.key === atlasKey) {
      for (const page of existing.pages) {
        page.tracked.ledger.touch();
        gpu.textureLedger.pinForFrame(page.tracked.ledger);
      }
      return existing;
    }

    const gutter = 2;
    const maxLogicalDim = Math.max(256, Math.floor(Math.min(gpu.maxTexSize, 4096) / qDensity));
    type DraftPage = { width: number; height: number; shelfX: number; shelfY: number; shelfH: number; entries: SpriteAtlasItemLayout[] };
    const pages: DraftPage[] = [];
    const itemsMap = new Map<string, SpriteAtlasItemLayout>();
    let curPage: DraftPage;
    const openPage = (): void => {
      curPage = { width: 0, height: 0, shelfX: gutter, shelfY: gutter, shelfH: 0, entries: [] };
      pages.push(curPage);
    };
    openPage();

    for (let idx = 0; idx < plan.items.length; idx++) {
      const item = plan.items[idx]!;
      const padL = Math.max(0, Math.ceil(item.pad?.left ?? 0));
      const padT = Math.max(0, Math.ceil(item.pad?.top ?? 0));
      const padR = Math.max(0, Math.ceil(item.pad?.right ?? 0));
      const padB = Math.max(0, Math.ceil(item.pad?.bottom ?? 0));
      const rx = item.rect.x;
      const ry = item.rect.y;
      const rw = Math.max(1, item.rect.width);
      const rh = Math.max(1, item.rect.height);
      const cellW = Math.min(maxLogicalDim - gutter * 2, Math.max(1, Math.ceil(rw + padL + padR)));
      const cellH = Math.min(maxLogicalDim - gutter * 2, Math.max(1, Math.ceil(rh + padT + padB)));
      if (curPage!.shelfX + cellW + gutter > maxLogicalDim) {
        curPage!.shelfY += curPage!.shelfH + gutter;
        curPage!.shelfX = gutter;
        curPage!.shelfH = 0;
      }
      if (curPage!.shelfY + cellH + gutter > maxLogicalDim && curPage!.entries.length > 0) {
        openPage();
      }
      const cell = { x: curPage!.shelfX, y: curPage!.shelfY, w: cellW, h: cellH };
      curPage!.shelfX += cellW + gutter;
      if (cellH > curPage!.shelfH) curPage!.shelfH = cellH;
      curPage!.width = Math.max(curPage!.width, curPage!.shelfX);
      curPage!.height = Math.max(curPage!.height, curPage!.shelfY + curPage!.shelfH + gutter);
      const pad = { left: padL, top: padT, right: padR, bottom: padB };
      const entry: SpriteAtlasItemLayout = { item, idx, cell, rect: { x: rx, y: ry, width: rw, height: rh }, pad, pageIndex: pages.length - 1 };
      curPage!.entries.push(entry);
      itemsMap.set(item.id, entry);
    }

    const builtPages: SpriteAtlasBuiltPage[] = [];
    try {
      for (const page of pages) {
        signal?.throwIfAborted();
        const pageW = Math.max(2, Math.ceil(page.width));
        const pageH = Math.max(2, Math.ceil(page.height));
        let pw = Math.max(1, Math.round(pageW * qDensity));
        let ph = Math.max(1, Math.round(pageH * qDensity));
        if (pw > gpu.maxTexSize || ph > gpu.maxTexSize) {
          const k = Math.min(gpu.maxTexSize / pw, gpu.maxTexSize / ph);
          pw = Math.max(1, Math.floor(pw * k));
          ph = Math.max(1, Math.floor(ph * k));
        }
        const scaleX = pw / pageW;
        const scaleY = ph / pageH;
        const effectiveDensity = Math.min(scaleX, scaleY);
        const pageCanvas = new OffscreenCanvas(pw, ph);
        const pctx = pageCanvas.getContext("2d");
        if (!pctx) throw new Error("Unable to acquire 2D context for OffscreenCanvas sprite atlas.");
        pctx.clearRect(0, 0, pw, ph);
        for (const entry of page.entries) {
          pctx.save();
          pctx.beginPath();
          pctx.rect(
            entry.cell.x * scaleX,
            entry.cell.y * scaleY,
            entry.cell.w * scaleX,
            entry.cell.h * scaleY,
          );
          pctx.clip();
          pctx.translate((entry.cell.x + entry.pad.left) * scaleX, (entry.cell.y + entry.pad.top) * scaleY);
          pctx.scale(scaleX, scaleY);
          entry.item.paint(pctx, effectiveDensity);
          pctx.restore();
        }
        signal?.throwIfAborted();
        gpu.assertAlive("sprite-atlas-upload");
        const created = gpu.createPersistentTexture({
          width: pw,
          height: ph,
          format: OFFSCREEN_FORMAT,
          pinned: true,
          evict: () => deleteSpriteAtlas(nodeId),
        });
        gpu.uploadImage(created, pageCanvas, { opaque: false, premultiplied: false });
        metrics.stats.leafRasterizations += 1;
        builtPages.push({ tracked: created, tex: created, view: created.view, width: pageW, height: pageH, pixelW: pw, pixelH: ph });
      }
    } catch (err) {
      for (const p of builtPages) p.tracked.destroy();
      throw err;
    }

    deleteSpriteAtlas(nodeId);
    for (const page of builtPages) {
      page.tracked.ledger.setPinned(false);
      gpu.textureLedger.pinForFrame(page.tracked.ledger);
    }
    const built: SpriteAtlasBuilt = { key: atlasKey, pages: builtPages, items: itemsMap };
    spriteAtlasCache.set(nodeId, built);
    gpu.textureLedger.enforceBudget();
    return built;
  }

  function renderCanvasSpriteLeaf(
    nodeId: string,
    node: CanvasLeafNode,
    leaf: RuntimeVisualEntry,
    active: SpriteDrawResult,
    density: number,
    signal: AbortSignal | undefined,
  ): CompositorSurface | null {
    const atlas = ensureCanvasSpriteAtlas(nodeId, node, leaf, density, signal);
    if (!atlas) return null;
    const refW = node.reference.width;
    const refH = node.reference.height;
    const padL = Math.max(0, Math.ceil(node.outset?.left ?? 0));
    const padR = Math.max(0, Math.ceil(node.outset?.right ?? 0));
    const padT = Math.max(0, Math.ceil(node.outset?.top ?? 0));
    const padB = Math.max(0, Math.ceil(node.outset?.bottom ?? 0));
    const totalW = refW + padL + padR;
    const totalH = refH + padT + padB;
    const region: PictureRect = (padL || padR || padT || padB)
      ? { x: node.reference.x - padL, y: node.reference.y - padT, width: totalW, height: totalH }
      : node.reference;
    let pw = Math.max(1, Math.round(totalW * density));
    let ph = Math.max(1, Math.round(totalH * density));
    if (pw > gpu.maxTexSize || ph > gpu.maxTexSize) {
      const k = Math.min(gpu.maxTexSize / pw, gpu.maxTexSize / ph);
      pw = Math.max(1, Math.floor(pw * k));
      ph = Math.max(1, Math.floor(ph * k));
    }
    const spriteObj = Array.isArray(active) ? null : (active as Exclude<SpriteDrawResult, readonly import("./types.js").SpriteCommand[]>);
    const commands = spriteObj === null ? (active as readonly import("./types.js").SpriteCommand[]) : (spriteObj.sprites ?? []);
    const rootOpacity = spriteObj === null ? 1 : (spriteObj.opacity ?? 1);
    const rootMat = spriteObj !== null && spriteObj.transform
      ? spriteAffineMat4(
          spriteObj.transform,
          node.reference.x + (spriteObj.transform.originX ?? refW / 2),
          node.reference.y + (spriteObj.transform.originY ?? refH / 2),
        )
      : mat4Identity();

    const surf = gpu.acquireSurface(pw, ph, region);
    const dstTarget = surfTarget(surf);
    try {
      gpu.clearTarget(dstTarget, [0, 0, 0, 0]);
      if (rootOpacity > 1e-5) {
        for (const cmd of commands) {
          const op = (cmd.opacity ?? 1) * rootOpacity;
          if (op <= 1e-5) continue;
          const entry = atlas.items.get(cmd.id);
          if (!entry) continue;
          const page = atlas.pages[entry.pageIndex]!;
          const r = entry.rect;
          const pad = entry.pad;
          const quadRect: PictureRect = {
            x: node.reference.x + r.x - pad.left,
            y: node.reference.y + r.y - pad.top,
            width: r.width + pad.left + pad.right,
            height: r.height + pad.top + pad.bottom,
          };
          const uvRect: readonly [number, number, number, number] = [
            entry.cell.x / page.width,
            entry.cell.y / page.height,
            (entry.cell.x + entry.cell.w) / page.width,
            (entry.cell.y + entry.cell.h) / page.height,
          ];
          const ox = node.reference.x + r.x + (cmd.originX ?? r.width / 2);
          const oy = node.reference.y + r.y + (cmd.originY ?? r.height / 2);
          const localMat = spriteAffineMat4(cmd, ox, oy);
          const worldMat = mat4Multiply(rootMat, localMat);
          let spriteClip: PictureRect | null = null;
          if (cmd.clipInset) {
            const [ct, cr, cb, cl] = cmd.clipInset;
            const x0 = node.reference.x + r.x + cl * r.width - (cl <= 1e-6 ? pad.left : 0);
            const y0 = node.reference.y + r.y + ct * r.height - (ct <= 1e-6 ? pad.top : 0);
            const x1 = node.reference.x + r.x + (1 - cr) * r.width + (cr <= 1e-6 ? pad.right : 0);
            const y1 = node.reference.y + r.y + (1 - cb) * r.height + (cb <= 1e-6 ? pad.bottom : 0);
            if (x1 <= x0 || y1 <= y0) continue;
            spriteClip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
          }
          gpu.drawQuad(dstTarget, region, pw, ph, page.view, quadRect, worldMat, op, spriteClip, 0, "over", uvRect);
        }
      }
      return surf;
    } catch (err) {
      gpu.releaseSurface(surf);
      throw err;
    }
  }

  async function renderCanvasLeaf(
    nodeId: string,
    node: CanvasLeafNode,
    instant: SampleInstant,
    density: number,
    signal: AbortSignal | undefined,
    resolvedInputs: Map<string, CanvasImageSource> | null,
    resolveInputsForInstant?: (stepInstant: SampleInstant) => Promise<Map<string, CanvasImageSource> | null>,
    overrideSig = "",
    inputContentSig = "",
  ): Promise<CompositorSurface | null> {
    const leaf = host.getRendersById().get(nodeId);
    const cached = canvasTextures.get(nodeId);
    if (leaf && leaf.state === "failed") {
      throw leaf.error;
    }
    const refW = node.reference.width;
    const refH = node.reference.height;
    const padL = Math.max(0, Math.ceil(node.outset?.left ?? 0));
    const padR = Math.max(0, Math.ceil(node.outset?.right ?? 0));
    const padT = Math.max(0, Math.ceil(node.outset?.top ?? 0));
    const padB = Math.max(0, Math.ceil(node.outset?.bottom ?? 0));
    const totalW = refW + padL + padR;
    const totalH = refH + padT + padB;
    const region: PictureRect = (padL || padR || padT || padB)
      ? { x: node.reference.x - padL, y: node.reference.y - padT, width: totalW, height: totalH }
      : node.reference;
    const outsetObj = Object.freeze({ top: padT, right: padR, bottom: padB, left: padL });

    if (!leaf || !leaf.ready || (!leaf.render && !(leaf.atlas && leaf.draw))) {
      metrics.currentFrameProvisional = true;
      if (cached) {
        cached.ledger.touch();
        gpu.textureLedger.pinForFrame(cached.ledger);
        return { tex: cached, view: cached.view, width: cached.width, height: cached.height, region, pooled: false, contentToken: "leaf-prov:" + nodeId + ":" + (cached.key ?? "0") };
      }
      return null;
    }
    const state = host.getState();
    const clock: SampleClock = { frameRate: state.frameRate };
    const dt = state.frameRate.denominator / state.frameRate.numerator;
    const maxProgFrame = Math.max(0, state.frameCount - 1);
    const pf = instant.progFrame;
    const targetPf = activeDiscreteFrameForInstant(instant, maxProgFrame);
    const rawTime = resolveLeafExactTime(leaf, instant);
    const frozenTime = host.readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } });
    const makeRenderCtx = (
      d: number,
      ctxInstant: SampleInstant,
      ctxInputs: Map<string, CanvasImageSource> | null = resolvedInputs,
    ): CanvasLeafRenderContext => ({
      frame: ctxInstant.progFrame,
      density: d,
      outset: outsetObj,
      input: name => ctxInputs?.get(name) ?? null,
      param: <T = unknown>(name: string, fallback?: T): T => evalAnimatedParamOn(host.timeEval, leaf, name, ctxInstant, fallback),
      paramTangent: name => evalAnimatedParamTangentOn(host.timeEval, leaf, name, ctxInstant),
    });

    // Fast path: Worker OffscreenCanvas GPU Sprite Atlas (supports fractional shutter subframes with zero re-rasterization).
    if (typeof leaf.atlas === "function" && typeof leaf.draw === "function") {
      leaf.currentInputs = resolvedInputs ?? null;
      leaf.activeInstant = instant;
      let spriteResult: SpriteDrawResult | null = null;
      try {
        spriteResult = leaf.draw(frozenTime, makeRenderCtx(density, instant));
      } catch (err) {
        throw host.formatComponentError(leaf, "render", err, pf);
      } finally {
        leaf.currentInputs = null;
      }
      if (spriteResult !== null) {
        const spriteSurf = renderCanvasSpriteLeaf(nodeId, node, leaf, spriteResult, density, signal);
        if (spriteSurf !== null) {
          spriteSurf.contentToken = "sprite:" + nodeId + ":" + rawTime.ticks + "/" + rawTime.timeBase.numerator + "/" + rawTime.timeBase.denominator + "|pf=" + instant.key + "|" + spriteSurf.width + "x" + spriteSurf.height;
          return spriteSurf;
        }
      }
    }

    if (!leaf.canvas || !leaf.render) {
      return null;
    }

    const tSec = host.seconds(rawTime);
    const timeKey = rawTime.ticks + "/" + rawTime.timeBase.numerator + "/" + rawTime.timeBase.denominator;
    const temporal = leaf.temporal ?? node.temporal ?? { mode: "pure" as const };
    const isStatic = node.contract?.temporal === "static" || temporal.mode === "static";
    const hasLiveInputs = Boolean(resolvedInputs && resolvedInputs.size > 0);
    const hasAnimParams = Boolean(leaf.animatedParams && Object.keys(leaf.animatedParams).length > 0);
    const rasterDensity = isStatic && !hasLiveInputs && !hasAnimParams ? quantizeDensityScale(density, STATIC_LEAF_DENSITY_QUANT) : density;
    let pw = Math.max(1, Math.round(totalW * rasterDensity));
    let ph = Math.max(1, Math.round(totalH * rasterDensity));
    if (pw > gpu.maxTexSize || ph > gpu.maxTexSize) {
      const k = Math.min(gpu.maxTexSize / pw, gpu.maxTexSize / ph);
      pw = Math.max(1, Math.floor(pw * k));
      ph = Math.max(1, Math.floor(ph * k));
    }
    const effectiveDensity = pw / totalW;
    const renderCtx = makeRenderCtx(effectiveDensity, instant);
    const fontKey = host.getFontCatalogKey();
    const cacheKey = isStatic && !hasLiveInputs && !hasAnimParams
      ? ("static|" + pw + "x" + ph + "|" + fontKey)
      : ((hasAnimParams ? ("pf=" + instant.key + "|") : "") + timeKey + "|" + pw + "x" + ph + "|" + fontKey);
    const leafVer = leafVersionByNode.get(nodeId) ?? 0;
    const leafToken = hasLiveInputs
      ? ("leaf:" + nodeId + "@v" + leafVer + ":" + cacheKey + "|in=" + inputContentSig + "@" + instant.key)
      : ("leaf:" + nodeId + "@v" + leafVer + ":" + cacheKey);
    if (!hasLiveInputs && cached && cached.key === cacheKey && (isStatic || temporal.mode === "pure")) {
      cached.ledger.touch();
      gpu.textureLedger.pinForFrame(cached.ledger);
      return { tex: cached, view: cached.view, width: pw, height: ph, region, pooled: false, contentToken: leafToken };
    }
    const seqHistoryKey = `${pw}x${ph}|${fontKey}|${overrideSig}`;
    const seqSameFrameSig = hasLiveInputs ? inputContentSig : cacheKey;
    const seqDensityKey = Math.round(effectiveDensity * 1000);
    let seqPlan: ReturnType<typeof sequentialHistory.planExecution> | null = null;
    if (temporal.mode === "sequential") {
      const clipOriginPf = resolveSpanOriginProgFrame(state.document.spans[nodeId], targetPf);
      const prerollFrames = canvasSequentialPrerollFrames(temporal, state.frameRate);
      const canCheckpoint = typeof leaf.captureState === "function" && typeof leaf.restoreState === "function";
      const hasCachedOutput = Boolean(cached && cached.width === pw && cached.height === ph && cached.key === cacheKey);
      seqPlan = sequentialHistory.planExecution({
        nodeId,
        targetPf,
        prerollFrames,
        clipOriginPf,
        historyKey: seqHistoryKey,
        overrideSig,
        densityKey: seqDensityKey,
        sameFrameSig: seqSameFrameSig,
        hasCachedSameFrameOutput: hasCachedOutput,
        canUseCheckpoints: canCheckpoint,
        canContinueState: (sequentialHistory.getState(nodeId)?.lastProgFrame ?? -1) >= 0,
      });
      if (seqPlan.kind === "same-frame" && cached) {
        cached.ledger.touch();
        gpu.textureLedger.pinForFrame(cached.ledger);
        return { tex: cached, view: cached.view, width: pw, height: ph, region, pooled: false, contentToken: leafToken };
      }
    }
    const c = leaf.canvas;
    if (c.width !== pw) c.width = pw;
    if (c.height !== ph) c.height = ph;
    leaf.currentInputs = resolvedInputs ?? null;
    leaf.activeInstant = instant;
    const canCheckpoint = typeof leaf.captureState === "function" && typeof leaf.restoreState === "function";
    const cpKey = nodeId;
    const cpInterval = Math.max(1, Math.round((state.frameRate.numerator / state.frameRate.denominator) / 2));
    let renderResult: unknown = undefined;
    try {
      if (temporal.mode === "seekable") {
        if (leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5) {
          leaf.seek?.(frozenTime);
        }
        renderResult = leaf.render(frozenTime, effectiveDensity, renderCtx);
      } else if (temporal.mode === "sequential" && seqPlan !== null) {
        const clipOriginPf = resolveSpanOriginProgFrame(state.document.spans[nodeId], targetPf);
        let fullHistoryValid = seqPlan.kind === "same-frame" ? true : seqPlan.fullHistoryValid;
        const runPrerollStep = async (stepPf: number, saveCp: boolean): Promise<void> => {
          signal?.throwIfAborted();
          const stepInstant = makeSampleInstant(rational(BigInt(stepPf)), clock);
          const stepInputs = resolveInputsForInstant ? await resolveInputsForInstant(stepInstant) : resolvedInputs;
          signal?.throwIfAborted();
          const stepRawTime = resolveLeafExactTime(leaf, stepInstant);
          const stepFrozenTime = host.readTime({ ticks: stepRawTime.ticks, timeBase: { ...stepRawTime.timeBase } });
          leaf.currentInputs = stepInputs ?? null;
          leaf.activeInstant = stepInstant;
          if (saveCp) {
            saveCheckpoint(cpKey, stepPf, leaf.captureState!());
          }
          leaf.render!(stepFrozenTime, effectiveDensity, makeRenderCtx(effectiveDensity, stepInstant, stepInputs));
        };
        if (seqPlan.kind === "continue") {
          for (let stepPf = seqPlan.startPf; stepPf < targetPf; stepPf++) {
            const shouldSave = canCheckpoint
              && shouldSaveSequentialCheckpoint(stepPf, clipOriginPf, cpInterval, fullHistoryValid);
            await runPrerollStep(stepPf, shouldSave);
          }
        } else if (seqPlan.kind === "restore-checkpoint") {
          const restored = seqPlan.checkpoint;
          leaf.restoreState!(cloneCheckpointSnapshot(restored.payload));
          sequentialHistory.markRestored(nodeId, restored.progFrame, clipOriginPf);
          for (let stepPf = restored.progFrame; stepPf < targetPf; stepPf++) {
            const shouldSave = stepPf > restored.progFrame
              && shouldSaveSequentialCheckpoint(stepPf, clipOriginPf, cpInterval, fullHistoryValid);
            await runPrerollStep(stepPf, shouldSave);
          }
        } else if (seqPlan.kind === "cold-start") {
          const startPf = seqPlan.startPf;
          const startInstant = makeSampleInstant(rational(BigInt(startPf)), clock);
          const startRawTime = resolveLeafExactTime(leaf, startInstant);
          const startFrozenTime = host.readTime({ ticks: startRawTime.ticks, timeBase: { ...startRawTime.timeBase } });
          leaf.activeInstant = startInstant;
          leaf.seek?.(startFrozenTime);
          sequentialHistory.markColdStart(nodeId, startPf, clipOriginPf);
          for (let stepPf = startPf; stepPf < targetPf; stepPf++) {
            const shouldSave = canCheckpoint
              && shouldSaveSequentialCheckpoint(stepPf, clipOriginPf, cpInterval, fullHistoryValid);
            await runPrerollStep(stepPf, shouldSave);
          }
        }
        leaf.currentInputs = resolvedInputs ?? null;
        leaf.activeInstant = instant;
        if (canCheckpoint && shouldSaveSequentialCheckpoint(targetPf, clipOriginPf, cpInterval, fullHistoryValid)) {
          saveCheckpoint(cpKey, targetPf, leaf.captureState!());
        }
        signal?.throwIfAborted();
        renderResult = leaf.render(frozenTime, effectiveDensity, renderCtx);
        sequentialHistory.commitFrame(nodeId, targetPf, fullHistoryValid, seqSameFrameSig);
      } else {
        renderResult = leaf.render(frozenTime, effectiveDensity, renderCtx);
      }
    } catch (err) {
      if (temporal.mode === "sequential") {
        sequentialHistory.markDirty(nodeId);
      }
      throw host.formatComponentError(leaf, "render", err, pf);
    } finally {
      leaf.currentInputs = null;
    }
    leaf.lastTimeSec = tSec;
    if (renderResult === false && cached && cached.width === pw && cached.height === ph) {
      cached.key = cacheKey;
      cached.ledger.touch();
      gpu.textureLedger.pinForFrame(cached.ledger);
      return { tex: cached, view: cached.view, width: pw, height: ph, region, pooled: false, contentToken: leafToken };
    }
    let entry = cached;
    if (!entry || entry.width !== pw || entry.height !== ph) {
      if (entry) deleteCanvasTexture(nodeId);
      entry = gpu.createPersistentTexture({
        width: pw,
        height: ph,
        format: OFFSCREEN_FORMAT,
        evict: () => deleteCanvasTexture(nodeId),
      });
    } else {
      entry.ledger.touch();
    }
    gpu.uploadImage(entry, c, { opaque: false, premultiplied: false });
    metrics.stats.leafRasterizations += 1;
    entry.key = cacheKey;
    canvasTextures.set(nodeId, entry);
    gpu.textureLedger.pinForFrame(entry.ledger);
    return { tex: entry, view: entry.view, width: pw, height: ph, region, pooled: false, contentToken: leafToken };
  }

  function evalPathMaskState(node: PathMaskNode, instant: SampleInstant): EvaluatedPathMaskState {
    const shapes = node.shapes.map(sh => {
      const path = sh.pathParam ? (evalAnimatedParamOn<PicturePath>(host.timeEval, node, sh.pathParam, instant, sh.path) || sh.path) : sh.path;
      const rawOp = sh.opacityParam
        ? evalAnimatedParamOn<number>(host.timeEval, node, sh.opacityParam, instant, sh.opacity ?? 1) * (sh.opacityScale ?? 1)
        : (sh.opacity ?? 1);
      return {
        path,
        mode: sh.mode ?? ("add" as const),
        opacity: Math.max(0, Math.min(1, rawOp)),
        invert: sh.invert === true,
      };
    });
    const expansion = node.expansionParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.expansionParam, instant, node.expansion ?? 0)
      : (node.expansion ?? 0);
    const feather = Math.max(0, node.featherParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.featherParam, instant, node.feather ?? 0)
      : (node.feather ?? 0));
    const rawOpacity = node.opacityParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, instant, node.opacity ?? 1) * (node.opacityScale ?? 1)
      : (node.opacity ?? 1);
    return {
      shapes,
      expansion,
      feather,
      opacity: Math.max(0, Math.min(1, rawOpacity)),
    };
  }

  function buildPathMaskPath2D(path: PicturePath, ref: PictureRect, region: PictureRect, w: number, h: number): Path2D {
    const p2d = new Path2D();
    const pts = path.points;
    if (!pts || pts.length < 2) return p2d;
    const sx = w / Math.max(region.width, 1e-6);
    const sy = h / Math.max(region.height, 1e-6);
    const mapX = (nx: number): number => ((ref.x + nx * ref.width) - region.x) * sx;
    const mapY = (ny: number): number => ((ref.y + ny * ref.height) - region.y) * sy;
    const scaleDx = (dx: number): number => dx * ref.width * sx;
    const scaleDy = (dy: number): number => dy * ref.height * sy;
    p2d.moveTo(mapX(pts[0]!.p[0]), mapY(pts[0]!.p[1]));
    const segCount = path.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      const x1 = mapX(a.p[0]), y1 = mapY(a.p[1]);
      const x2 = mapX(b.p[0]), y2 = mapY(b.p[1]);
      const aOut = a.out, bIn = b.in;
      const hasHandles = (aOut && (aOut[0] !== 0 || aOut[1] !== 0)) || (bIn && (bIn[0] !== 0 || bIn[1] !== 0));
      if (hasHandles) {
        const cx1 = x1 + (aOut ? scaleDx(aOut[0]) : 0);
        const cy1 = y1 + (aOut ? scaleDy(aOut[1]) : 0);
        const cx2 = x2 + (bIn ? scaleDx(bIn[0]) : 0);
        const cy2 = y2 + (bIn ? scaleDy(bIn[1]) : 0);
        p2d.bezierCurveTo(cx1, cy1, cx2, cy2, x2, y2);
      } else {
        p2d.lineTo(x2, y2);
      }
    }
    if (path.closed) p2d.closePath();
    return p2d;
  }

  function rasterizePathMask(
    nodeId: string,
    node: PathMaskNode,
    q: { readonly region: PictureRect; readonly width: number; readonly height: number },
    density: number,
    instant: SampleInstant,
  ): CompositorSurface | null {
    const st = evalPathMaskState(node, instant);
    if (st.opacity <= 0 || st.shapes.length === 0) return null;
    const pw = q.width;
    const ph = q.height;
    const isStatic = node.contract?.temporal === "static";
    let shapeKey = "";
    if (isStatic) {
      let cachedShapeKey = pathMaskShapeKeyCache.get(node);
      if (cachedShapeKey === undefined) {
        cachedShapeKey = JSON.stringify(st.shapes);
        pathMaskShapeKeyCache.set(node, cachedShapeKey);
      }
      shapeKey = cachedShapeKey;
    }
    const staticKey = isStatic
      ? (shapeKey + "|" + pw + "x" + ph + "@" + q.region.x.toFixed(2) + "," + q.region.y.toFixed(2) + "," + q.region.width.toFixed(2) + "," + q.region.height.toFixed(2) + "|e=" + st.expansion.toFixed(3))
      : null;

    const needsFeather = st.feather > PICTURE_GAUSSIAN_BLUR.zeroEpsilon;
    const needsOpacity = Math.abs(st.opacity - 1) > PATH_MASK_OPACITY_EPSILON;
    const blurScale = needsFeather
      ? (st.feather > PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx
          ? 0.25
          : st.feather > PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx ? 0.5 : 1)
      : 1;
    const finalKey = isStatic && (needsFeather || needsOpacity)
      ? (staticKey! + "|f=" + st.feather.toFixed(4) + "|o=" + st.opacity.toFixed(4) + "|d=" + density.toFixed(4) + "|s=" + blurScale)
      : null;

    if (finalKey !== null) {
      const cachedFinal = pathMaskFinalTextures.get(nodeId);
      if (cachedFinal && cachedFinal.key === finalKey) {
        cachedFinal.ledger.touch();
        gpu.textureLedger.pinForFrame(cachedFinal.ledger);
        return {
          tex: cachedFinal,
          view: cachedFinal.view,
          format: OFFSCREEN_FORMAT,
          width: cachedFinal.width,
          height: cachedFinal.height,
          region: q.region,
          pooled: false,
          contentToken: "pm:" + nodeId + ":" + finalKey,
        };
      }
    }

    const cached = pathMaskTextures.get(nodeId);

    let rawEntry: TrackedUploadTextureEntry | undefined;
    if (isStatic && cached && cached.key === staticKey) {
      cached.ledger.touch();
      gpu.textureLedger.pinForFrame(cached.ledger);
      rawEntry = cached;
    } else {
      if (!pathMaskCanvasA) pathMaskCanvasA = new OffscreenCanvas(pw, ph);
      if (pathMaskCanvasA.width !== pw || pathMaskCanvasA.height !== ph) {
        pathMaskCanvasA.width = pw;
        pathMaskCanvasA.height = ph;
      }
      const mctx = pathMaskCanvasA.getContext("2d")!;
      mctx.setTransform(1, 0, 0, 1, 0, 0);
      mctx.globalCompositeOperation = "source-over";
      mctx.globalAlpha = 1;
      mctx.clearRect(0, 0, pw, ph);

      const pxPerUnit = Math.min(pw / Math.max(q.region.width, 1e-6), ph / Math.max(q.region.height, 1e-6));
      const expPx = st.expansion * pxPerUnit;
      const needShapeCanvas = st.shapes.length > 1
        || Math.abs(expPx) > PATH_MASK_EXPANSION_EPSILON_PX
        || st.shapes.some(sh => sh.invert || sh.opacity < 1 || sh.mode !== "add");

      if (!needShapeCanvas && st.shapes.length === 1) {
        const p2d = buildPathMaskPath2D(st.shapes[0]!.path, node.reference, q.region, pw, ph);
        mctx.fillStyle = "#ffffff";
        mctx.fill(p2d);
      } else {
        if (!pathMaskCanvasB) pathMaskCanvasB = new OffscreenCanvas(pw, ph);
        if (pathMaskCanvasB.width !== pw || pathMaskCanvasB.height !== ph) {
          pathMaskCanvasB.width = pw;
          pathMaskCanvasB.height = ph;
        }
        const sctx = pathMaskCanvasB.getContext("2d")!;
        for (const sh of st.shapes) {
          const p2d = buildPathMaskPath2D(sh.path, node.reference, q.region, pw, ph);
          sctx.setTransform(1, 0, 0, 1, 0, 0);
          sctx.globalCompositeOperation = "source-over";
          sctx.globalAlpha = 1;
          sctx.clearRect(0, 0, pw, ph);
          sctx.fillStyle = "#ffffff";
          sctx.fill(p2d);

          const signedExp = sh.mode === "subtract"
            ? (sh.invert ? expPx : -expPx)
            : (sh.invert ? -expPx : expPx);
          if (signedExp > PATH_MASK_EXPANSION_EPSILON_PX) {
            sctx.globalCompositeOperation = "source-over";
            sctx.strokeStyle = "#ffffff";
            sctx.lineWidth = signedExp * 2;
            sctx.lineJoin = "round";
            sctx.lineCap = "round";
            sctx.stroke(p2d);
          } else if (signedExp < -PATH_MASK_EXPANSION_EPSILON_PX) {
            sctx.globalCompositeOperation = "destination-out";
            sctx.strokeStyle = "#ffffff";
            sctx.lineWidth = (-signedExp) * 2;
            sctx.lineJoin = "round";
            sctx.lineCap = "round";
            sctx.stroke(p2d);
          }
          if (sh.invert) {
            sctx.globalCompositeOperation = "source-out";
            sctx.fillStyle = "#ffffff";
            sctx.fillRect(0, 0, pw, ph);
          }

          mctx.globalAlpha = sh.opacity;
          mctx.globalCompositeOperation = sh.mode === "subtract"
            ? "destination-out"
            : sh.mode === "intersect"
              ? "destination-in"
              : "lighter";
          mctx.drawImage(pathMaskCanvasB, 0, 0);
        }
        mctx.globalAlpha = 1;
        mctx.globalCompositeOperation = "source-over";
      }

      rawEntry = cached;
      if (!rawEntry || rawEntry.width !== pw || rawEntry.height !== ph) {
        if (rawEntry) deletePathMaskTexture(nodeId);
        rawEntry = gpu.createPersistentTexture({
          width: pw,
          height: ph,
          format: OFFSCREEN_FORMAT,
          evict: () => deletePathMaskTexture(nodeId),
        });
      } else {
        rawEntry.ledger.touch();
      }
      gpu.uploadImage(rawEntry, pathMaskCanvasA, { opaque: false, premultiplied: false });
      rawEntry.key = staticKey;
      pathMaskTextures.set(nodeId, rawEntry);
      gpu.textureLedger.pinForFrame(rawEntry.ledger);
    }

    const pmToken = "pm:" + nodeId + ":" + (finalKey ?? staticKey ?? ("pf=" + instant.key + "|" + pw + "x" + ph));
    if (!needsFeather && !needsOpacity) {
      return { tex: rawEntry, view: rawEntry.view, format: OFFSCREEN_FORMAT, width: pw, height: ph, region: q.region, pooled: false, contentToken: pmToken };
    }

    const acquirePersistentFinal = (fw: number, fh: number): TrackedUploadTextureEntry => {
      let entry = pathMaskFinalTextures.get(nodeId);
      if (!entry || entry.width !== fw || entry.height !== fh) {
        if (entry) deletePathMaskFinalTexture(nodeId);
        entry = gpu.createPersistentTexture({
          width: fw,
          height: fh,
          format: OFFSCREEN_FORMAT,
          renderable: true,
          evict: () => deletePathMaskFinalTexture(nodeId),
        });
        entry.key = null;
        pathMaskFinalTextures.set(nodeId, entry);
        gpu.textureLedger.pinForFrame(entry.ledger);
      } else {
        entry.ledger.touch();
        gpu.textureLedger.pinForFrame(entry.ledger);
      }
      return entry;
    };

    if (!needsFeather) {
      if (finalKey !== null) {
        const entry = acquirePersistentFinal(pw, ph);
        const surf: CompositorSurface = { tex: entry, view: entry.view, format: OFFSCREEN_FORMAT, width: pw, height: ph, region: q.region, pooled: false, contentToken: pmToken };
        passes.runGaussianBlur(surf, rawEntry.view, 1, 0, q.region.width, q.region.height, 0, density, st.opacity, 1);
        entry.key = finalKey;
        return surf;
      }
      const out = gpu.acquireSurface(pw, ph, q.region);
      passes.runGaussianBlur(out, rawEntry.view, 1, 0, q.region.width, q.region.height, 0, density, st.opacity, 1);
      out.contentToken = pmToken;
      return out;
    }

    const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(pw * blurScale)));
    const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(ph * blurScale)));
    const blurX = gpu.acquireSurface(bw, bh, q.region);
    if (finalKey !== null) {
      const entry = acquirePersistentFinal(bw, bh);
      const surf: CompositorSurface = { tex: entry, view: entry.view, format: OFFSCREEN_FORMAT, width: bw, height: bh, region: q.region, pooled: false, contentToken: pmToken };
      try {
        passes.runGaussianBlur(blurX, rawEntry.view, 1, 0, q.region.width, q.region.height, st.feather, density * blurScale, 1, 1);
        passes.runGaussianBlur(surf, blurX.view!, 0, 1, q.region.width, q.region.height, st.feather, density * blurScale, st.opacity, 1);
        entry.key = finalKey;
        return surf;
      } finally {
        gpu.releaseSurface(blurX);
      }
    }
    const out = gpu.acquireSurface(bw, bh, q.region);
    try {
      passes.runGaussianBlur(blurX, rawEntry.view, 1, 0, q.region.width, q.region.height, st.feather, density * blurScale, 1, 1);
      passes.runGaussianBlur(out, blurX.view!, 0, 1, q.region.width, q.region.height, st.feather, density * blurScale, st.opacity, 1);
      out.contentToken = pmToken;
      return out;
    } finally {
      gpu.releaseSurface(blurX);
    }
  }

  function saveCanvasCheckpoint(nodeId: string, leaf: RuntimeVisualEntry | null | undefined): void {
    const st = sequentialHistory.getState(nodeId);
    if (!leaf || typeof leaf.captureState !== "function" || !st || !st.fullHistoryValid || st.lastProgFrame < 0) return;
    try {
      saveCheckpoint(nodeId, st.lastProgFrame + 1, leaf.captureState());
    } catch {}
  }

  return {
    planPrerollStart,
    renderCanvasLeaf,
    evalPathMaskState,
    rasterizePathMask,
    saveCanvasCheckpoint,
    invalidateNode(nodeId: string, preserveCheckpoints = false): void {
      leafInvalidationSeq += 1;
      leafVersionByNode.set(nodeId, leafInvalidationSeq);
      deleteSpriteAtlas(nodeId);
      deleteCanvasTexture(nodeId);
      deletePathMaskTexture(nodeId);
      deletePathMaskFinalTexture(nodeId);
      sequentialHistory.invalidateNode(nodeId, { preserveCheckpoints });
    },
    clearCachedTextures(): void {
      for (const id of [...spriteAtlasCache.keys()]) deleteSpriteAtlas(id);
      for (const id of [...canvasTextures.keys()]) deleteCanvasTexture(id);
      for (const id of [...pathMaskTextures.keys()]) deletePathMaskTexture(id);
      for (const id of [...pathMaskFinalTextures.keys()]) deletePathMaskFinalTexture(id);
    },
    invalidateAll(): void {
      leafInvalidationSeq += 1;
      for (const id of [...spriteAtlasCache.keys()]) deleteSpriteAtlas(id);
      for (const id of [...canvasTextures.keys()]) {
        leafVersionByNode.set(id, leafInvalidationSeq);
        deleteCanvasTexture(id);
      }
      for (const id of [...pathMaskTextures.keys()]) deletePathMaskTexture(id);
      for (const id of [...pathMaskFinalTextures.keys()]) deletePathMaskFinalTexture(id);
      sequentialHistory.clearAll();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...leafVersionByNode.keys()]) if (!liveNodeIds.has(id)) leafVersionByNode.delete(id);
      for (const id of [...spriteAtlasCache.keys()]) if (!liveNodeIds.has(id)) deleteSpriteAtlas(id);
      for (const id of [...canvasTextures.keys()]) if (!liveNodeIds.has(id)) deleteCanvasTexture(id);
      for (const id of [...pathMaskTextures.keys()]) if (!liveNodeIds.has(id)) deletePathMaskTexture(id);
      for (const id of [...pathMaskFinalTextures.keys()]) if (!liveNodeIds.has(id)) deletePathMaskFinalTexture(id);
      sequentialHistory.pruneLive(liveNodeIds);
    },
    dispose(): void {
      for (const entry of spriteAtlasCache.values()) { for (const page of entry.pages) page.tracked.destroy(true); }
      for (const entry of canvasTextures.values()) entry.destroy(true);
      for (const entry of pathMaskTextures.values()) entry.destroy(true);
      for (const entry of pathMaskFinalTextures.values()) entry.destroy(true);
      spriteAtlasCache.clear();
      canvasTextures.clear();
      pathMaskTextures.clear();
      pathMaskFinalTextures.clear();
      sequentialHistory.dispose();
      pathMaskCanvasA = null;
      pathMaskCanvasB = null;
    },
  };
}
