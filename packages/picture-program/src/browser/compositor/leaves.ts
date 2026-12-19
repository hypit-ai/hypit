import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  PICTURE_GAUSSIAN_BLUR,
  type PicturePath,
  type PictureCompositorNode,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
} from "../animation-eval.js";
import { mat4Identity, mat4Multiply } from "../../space-math.js";
import { ratToExact } from "../time-map-eval.js";
import { GPU_TEXTURE_USAGE, type GpuTexture, type GpuTextureView } from "../webgpu-types.js";
import { surfTarget, type GpuContext, type TextureLedgerHandle } from "./gpu-context.js";
import {
  OFFSCREEN_FORMAT,
  type CanvasLeafRenderContext,
  type CompositorHostDeps,
  type CompositorSurface,
  type RuntimeVisualEntry,
  type SpriteAtlasItem,
  type SpriteDrawResult,
  type SpriteTransformSpec,
  type UploadTextureEntry,
} from "./types.js";

/** Worker-first OffscreenCanvas leaf renderer, GPU sprite atlas, sparse sequential checkpoints, and vector path masks. */

export const PATH_MASK_AA_MARGIN_PX = 2;
const PATH_MASK_EXPANSION_EPSILON_PX = 0.05;
const PATH_MASK_OPACITY_EPSILON = 1e-4;

type CanvasLeafNode = Extract<PictureCompositorNode, { readonly kind: "canvas-leaf" }>;
type PathMaskNode = Extract<PictureCompositorNode, { readonly kind: "path-mask" }>;

type SpriteAtlasBuiltPage = {
  readonly tex: GpuTexture;
  readonly view: GpuTextureView;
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
  readonly ledger: TextureLedgerHandle;
};

type TrackedUploadTextureEntry = UploadTextureEntry & {
  ledger: TextureLedgerHandle;
};

type CheckpointEntry = {
  readonly frame: number;
  readonly timeSec: number;
  readonly snapshot: unknown;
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
  renderCanvasLeaf(
    nodeId: string,
    node: CanvasLeafNode,
    frame: number,
    density: number,
    signal: AbortSignal | undefined,
    resolvedInputs: Map<string, CanvasImageSource> | null,
    pFrameFn?: ((f: number) => number) | null,
    hostFrame?: number | null,
  ): CompositorSurface | null;
  evalPathMaskState(node: PathMaskNode, f: number): EvaluatedPathMaskState;
  rasterizePathMask(
    nodeId: string,
    node: PathMaskNode,
    q: { readonly region: PictureRect; readonly width: number; readonly height: number },
    density: number,
    pf: number,
  ): CompositorSurface | null;
  saveCanvasCheckpoint(nodeId: string, leaf: RuntimeVisualEntry | null | undefined): void;
  invalidateNode(nodeId: string): void;
  invalidateAll(): void;
  clearCachedTextures(): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
  dispose(): void;
};

function exactTimeFromSeconds(sec: number): ExactTemporalValue {
  const base = 1000000;
  return Object.freeze({
    ticks: String(Math.round(Math.max(0, sec) * base)),
    timeBase: Object.freeze({ numerator: 1, denominator: base }),
  });
}

function quantizeStaticDensity(density: number): number {
  if (!Number.isFinite(density) || density <= 1.05) return 1.0;
  if (density <= 1.5) return 1.5;
  if (density <= 2.2) return 2.2;
  if (density <= 3.0) return 3.0;
  return Math.min(4.0, Math.ceil(density * 2) / 2);
}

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

export function createLeafRenderer(gpu: GpuContext, host: CompositorHostDeps): LeafRenderer {
  const canvasTextures = new Map<string, TrackedUploadTextureEntry>();
  const pathMaskTextures = new Map<string, TrackedUploadTextureEntry>();
  const pathMaskFinalTextures = new Map<string, TrackedUploadTextureEntry>();
  const pathMaskShapeKeyCache = new WeakMap<PathMaskNode, string>();
  const spriteAtlasCache = new Map<string, SpriteAtlasBuilt>();
  const canvasCheckpoints = new Map<string, CheckpointEntry[]>();
  const maxCheckpointsPerNode = 64;
  let pathMaskCanvasA: OffscreenCanvas | null = null;
  let pathMaskCanvasB: OffscreenCanvas | null = null;

  function deleteCanvasTexture(nodeId: string): void {
    const existing = canvasTextures.get(nodeId);
    if (!existing) return;
    canvasTextures.delete(nodeId);
    existing.ledger.remove();
    gpu.destroyResource(existing.tex);
  }

  function deletePathMaskTexture(nodeId: string): void {
    const existing = pathMaskTextures.get(nodeId);
    if (!existing) return;
    pathMaskTextures.delete(nodeId);
    existing.ledger.remove();
    gpu.destroyResource(existing.tex);
  }

  function deletePathMaskFinalTexture(nodeId: string): void {
    const existing = pathMaskFinalTextures.get(nodeId);
    if (!existing) return;
    pathMaskFinalTextures.delete(nodeId);
    existing.ledger.remove();
    gpu.destroyResource(existing.tex);
  }

  function cloneCheckpointSnapshot(value: unknown): unknown {
    try { return structuredClone(value); } catch { return value; }
  }

  function findNearestCheckpoint(cpKey: string, targetSec: number): CheckpointEntry | null {
    const list = canvasCheckpoints.get(cpKey);
    if (!list || list.length === 0) return null;
    let best: CheckpointEntry | null = null;
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!;
      if (item.timeSec <= targetSec + 1e-6 && (!best || item.timeSec > best.timeSec)) best = item;
    }
    return best;
  }

  function saveCheckpoint(cpKey: string, frameIdx: number, timeSec: number, snapshot: unknown): void {
    if (snapshot === undefined) return;
    let list = canvasCheckpoints.get(cpKey);
    if (!list) {
      list = [];
      canvasCheckpoints.set(cpKey, list);
    }
    const cloned = cloneCheckpointSnapshot(snapshot);
    const existing = list.findIndex(item => item.frame === frameIdx);
    if (existing >= 0) {
      list[existing] = { frame: frameIdx, timeSec, snapshot: cloned };
      return;
    }
    list.push({ frame: frameIdx, timeSec, snapshot: cloned });
    if (list.length > maxCheckpointsPerNode) {
      list.sort((a, b) => a.frame - b.frame);
      while (list.length > maxCheckpointsPerNode) {
        const dropIdx = list.length > 2 ? 1 : 0;
        list.splice(dropIdx, 1);
      }
    }
  }

  function deleteSpriteAtlas(nodeId: string): void {
    const existing = spriteAtlasCache.get(nodeId);
    if (!existing) return;
    spriteAtlasCache.delete(nodeId);
    existing.ledger.remove();
    for (const page of existing.pages) gpu.destroyResource(page.tex);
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
    const qDensity = quantizeStaticDensity(density);
    const atlasKey = plan.key + "|" + refW + "x" + refH + "|" + qDensity + "|" + fontKey;
    const existing = spriteAtlasCache.get(nodeId);
    if (existing && existing.key === atlasKey) {
      existing.ledger.touch();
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
        const created = gpu.createUploadTexture(pw, ph);
        gpu.uploadTexture(created, pageCanvas, { opaque: false, premultiplied: false });
        gpu.stats.leafRasterizations += 1;
        builtPages.push({ tex: created.tex, view: created.view, width: pageW, height: pageH, pixelW: pw, pixelH: ph });
      }
    } catch (err) {
      for (const p of builtPages) gpu.destroyResource(p.tex);
      throw err;
    }

    deleteSpriteAtlas(nodeId);
    let atlasBytes = 0;
    for (const page of builtPages) atlasBytes += page.pixelW * page.pixelH * 4;
    const ledger = gpu.textureLedger.register({
      bytes: atlasBytes,
      evict: () => deleteSpriteAtlas(nodeId),
    });
    const built: SpriteAtlasBuilt = { key: atlasKey, pages: builtPages, items: itemsMap, ledger };
    spriteAtlasCache.set(nodeId, built);
    gpu.textureLedger.enforceBudget(ledger);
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

  function renderCanvasLeaf(
    nodeId: string,
    node: CanvasLeafNode,
    frame: number,
    density: number,
    signal: AbortSignal | undefined,
    resolvedInputs: Map<string, CanvasImageSource> | null,
    pFrameFn: ((f: number) => number) | null = null,
    hostFrame: number | null = null,
  ): CompositorSurface | null {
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
      gpu.currentFrameProvisional = true;
      if (cached) {
        cached.ledger.touch();
        return { tex: cached.tex, view: cached.view, width: cached.width, height: cached.height, region, pooled: false };
      }
      return null;
    }
    const state = host.getState();
    const dt = state.frameRate.denominator / state.frameRate.numerator;
    const pf = pFrameFn ? pFrameFn(frame) : host.programmeFrameAt(host.nearestSlot(frame));
    const hostPf = hostFrame !== null
      ? (pFrameFn ? pFrameFn(hostFrame) : host.programmeFrameAt(host.nearestSlot(hostFrame)))
      : host.programmeFrameAt(host.nearestSlot(pf));
    const df = host.nearestSlot(pf);
    let rawTime = leaf.sourceTime !== undefined
      ? host.timeEval.readSourceTimeExact(leaf.sourceTime, pf, hostPf)
      : null;
    if (rawTime === null) {
      rawTime = ratToExact(host.timeEval.programmeFrameToRat(pf));
    }
    const frozenTime = host.readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } });
    const makeRenderCtx = (d: number): CanvasLeafRenderContext => ({
      frame: pf,
      density: d,
      outset: outsetObj,
      input: name => resolvedInputs?.get(name) ?? null,
      param: <T = unknown>(name: string, fallback?: T): T => evalAnimatedParamOn(host.timeEval, leaf, name, pf, fallback),
      paramTangent: name => evalAnimatedParamTangentOn(host.timeEval, leaf, name, pf),
    });

    // Fast path: Worker OffscreenCanvas GPU Sprite Atlas (supports fractional shutter subframes with zero re-rasterization).
    if (typeof leaf.atlas === "function" && typeof leaf.draw === "function") {
      leaf.currentInputs = resolvedInputs ?? null;
      leaf.currentFrame = pf;
      let spriteResult: SpriteDrawResult | null = null;
      try {
        spriteResult = leaf.draw(frozenTime, makeRenderCtx(density));
      } catch (err) {
        throw host.formatComponentError(leaf, "render", err, pf);
      } finally {
        leaf.currentInputs = null;
      }
      if (spriteResult !== null) {
        const spriteSurf = renderCanvasSpriteLeaf(nodeId, node, leaf, spriteResult, density, signal);
        if (spriteSurf !== null) return spriteSurf;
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
    const rasterDensity = isStatic && !hasLiveInputs && !hasAnimParams ? quantizeStaticDensity(density) : density;
    let pw = Math.max(1, Math.round(totalW * rasterDensity));
    let ph = Math.max(1, Math.round(totalH * rasterDensity));
    if (pw > gpu.maxTexSize || ph > gpu.maxTexSize) {
      const k = Math.min(gpu.maxTexSize / pw, gpu.maxTexSize / ph);
      pw = Math.max(1, Math.floor(pw * k));
      ph = Math.max(1, Math.floor(ph * k));
    }
    const effectiveDensity = pw / totalW;
    const renderCtx = makeRenderCtx(effectiveDensity);
    const fontKey = host.getFontCatalogKey();
    const cacheKey = isStatic && !hasLiveInputs && !hasAnimParams
      ? ("static|" + pw + "x" + ph + "|" + fontKey)
      : ((hasAnimParams ? ("pf=" + pf.toFixed(4) + "|") : "") + timeKey + "|" + pw + "x" + ph + "|" + fontKey);
    if (!hasLiveInputs && cached && cached.key === cacheKey && (
      isStatic
      || temporal.mode === "pure"
      || (temporal.mode === "sequential" && leaf.lastTimeSec !== undefined && Math.abs(tSec - leaf.lastTimeSec) <= 1e-6)
    )) {
      cached.ledger.touch();
      return { tex: cached.tex, view: cached.view, width: pw, height: ph, region, pooled: false };
    }
    const c = leaf.canvas;
    if (c.width !== pw) c.width = pw;
    if (c.height !== ph) c.height = ph;
    leaf.currentInputs = resolvedInputs ?? null;
    leaf.currentFrame = pf;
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
      } else if (temporal.mode === "sequential") {
        const needsPreroll = leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5;
        let fullHistoryValid = !needsPreroll || (leaf.lastTimeSec === undefined && tSec <= 1e-6);
        if (needsPreroll) {
          const restored = canCheckpoint ? findNearestCheckpoint(cpKey, tSec) : null;
          if (restored !== null) {
            fullHistoryValid = true;
            leaf.restoreState!(cloneCheckpointSnapshot(restored.snapshot));
            const steps = dt > 0 ? Math.min(600, Math.max(0, Math.round((tSec - restored.timeSec) / dt))) : 0;
            for (let i = 0; i < steps; i++) {
              signal?.throwIfAborted();
              const stepFrame = restored.frame + i;
              const stepSec = restored.timeSec + i * dt;
              if (i > 0 && stepFrame % cpInterval === 0) {
                saveCheckpoint(cpKey, stepFrame, stepSec, leaf.captureState!());
              }
              leaf.render(exactTimeFromSeconds(stepSec), effectiveDensity, renderCtx);
            }
          } else {
            const prerollSec = Math.max(0, host.seconds(temporal.preroll));
            const startSec = Math.max(0, tSec - prerollSec);
            fullHistoryValid = startSec <= 1e-6;
            leaf.seek?.(exactTimeFromSeconds(startSec));
            const steps = dt > 0 ? Math.min(600, Math.floor((tSec - startSec) / dt)) : 0;
            for (let i = 0; i < steps; i++) {
              signal?.throwIfAborted();
              const stepSec = startSec + i * dt;
              if (canCheckpoint && fullHistoryValid && (i === 0 || i % cpInterval === 0)) {
                saveCheckpoint(cpKey, i, stepSec, leaf.captureState!());
              }
              leaf.render(exactTimeFromSeconds(stepSec), effectiveDensity, renderCtx);
            }
          }
        }
        if (canCheckpoint && fullHistoryValid && (df === 0 || df % cpInterval === 0)) {
          saveCheckpoint(cpKey, df, tSec, leaf.captureState!());
        }
        signal?.throwIfAborted();
        renderResult = leaf.render(frozenTime, effectiveDensity, renderCtx);
      } else {
        renderResult = leaf.render(frozenTime, effectiveDensity, renderCtx);
      }
    } catch (err) {
      throw host.formatComponentError(leaf, "render", err, pf);
    } finally {
      leaf.currentInputs = null;
    }
    leaf.lastTimeSec = tSec;
    if (renderResult === false && cached && cached.width === pw && cached.height === ph) {
      cached.key = cacheKey;
      cached.ledger.touch();
      return { tex: cached.tex, view: cached.view, width: pw, height: ph, region, pooled: false };
    }
    let entry = cached;
    if (!entry || entry.width !== pw || entry.height !== ph) {
      if (entry) deleteCanvasTexture(nodeId);
      const uploaded = gpu.createUploadTexture(pw, ph);
      const ledger = gpu.textureLedger.register({
        bytes: pw * ph * 4,
        evict: () => deleteCanvasTexture(nodeId),
      });
      entry = { ...uploaded, ledger };
    } else {
      entry.ledger.touch();
    }
    gpu.uploadTexture(entry, c, { opaque: false, premultiplied: false });
    gpu.stats.leafRasterizations += 1;
    entry.key = cacheKey;
    canvasTextures.set(nodeId, entry);
    gpu.textureLedger.enforceBudget(entry.ledger);
    return { tex: entry.tex, view: entry.view, width: pw, height: ph, region, pooled: false };
  }

  function evalPathMaskState(node: PathMaskNode, f: number): EvaluatedPathMaskState {
    const shapes = node.shapes.map(sh => {
      const path = sh.pathParam ? (evalAnimatedParamOn<PicturePath>(host.timeEval, node, sh.pathParam, f, sh.path) || sh.path) : sh.path;
      const rawOp = sh.opacityParam
        ? evalAnimatedParamOn<number>(host.timeEval, node, sh.opacityParam, f, sh.opacity ?? 1) * (sh.opacityScale ?? 1)
        : (sh.opacity ?? 1);
      return {
        path,
        mode: sh.mode ?? ("add" as const),
        opacity: Math.max(0, Math.min(1, rawOp)),
        invert: sh.invert === true,
      };
    });
    const expansion = node.expansionParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.expansionParam, f, node.expansion ?? 0)
      : (node.expansion ?? 0);
    const feather = Math.max(0, node.featherParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.featherParam, f, node.feather ?? 0)
      : (node.feather ?? 0));
    const rawOpacity = node.opacityParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, f, node.opacity ?? 1) * (node.opacityScale ?? 1)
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
    pf: number,
  ): CompositorSurface | null {
    const st = evalPathMaskState(node, pf);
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
        return {
          tex: cachedFinal.tex,
          view: cachedFinal.view,
          format: OFFSCREEN_FORMAT,
          width: cachedFinal.width,
          height: cachedFinal.height,
          region: q.region,
          pooled: false,
        };
      }
    }

    const cached = pathMaskTextures.get(nodeId);

    let rawEntry: TrackedUploadTextureEntry | undefined;
    if (isStatic && cached && cached.key === staticKey) {
      cached.ledger.touch();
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
        const uploaded = gpu.createUploadTexture(pw, ph);
        const ledger = gpu.textureLedger.register({
          bytes: pw * ph * 4,
          evict: () => deletePathMaskTexture(nodeId),
        });
        rawEntry = { ...uploaded, ledger };
      } else {
        rawEntry.ledger.touch();
      }
      gpu.uploadTexture(rawEntry, pathMaskCanvasA, { opaque: false, premultiplied: false });
      rawEntry.key = staticKey;
      pathMaskTextures.set(nodeId, rawEntry);
      gpu.textureLedger.enforceBudget(rawEntry.ledger);
    }

    if (!needsFeather && !needsOpacity) {
      return { tex: rawEntry.tex, view: rawEntry.view, format: OFFSCREEN_FORMAT, width: pw, height: ph, region: q.region, pooled: false };
    }

    const acquirePersistentFinal = (fw: number, fh: number): TrackedUploadTextureEntry => {
      let entry = pathMaskFinalTextures.get(nodeId);
      if (!entry || entry.width !== fw || entry.height !== fh) {
        if (entry) deletePathMaskFinalTexture(nodeId);
        const tex = gpu.device.createTexture({
          size: [fw, fh, 1],
          format: OFFSCREEN_FORMAT,
          usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING,
        });
        const ledger = gpu.textureLedger.register({
          bytes: fw * fh * 4,
          evict: () => deletePathMaskFinalTexture(nodeId),
        });
        entry = { tex, view: tex.createView(), width: fw, height: fh, format: OFFSCREEN_FORMAT, key: null, ledger };
        pathMaskFinalTextures.set(nodeId, entry);
        gpu.textureLedger.enforceBudget(ledger);
      } else {
        entry.ledger.touch();
      }
      return entry;
    };

    if (!needsFeather) {
      if (finalKey !== null) {
        const entry = acquirePersistentFinal(pw, ph);
        const surf: CompositorSurface = { tex: entry.tex, view: entry.view, format: OFFSCREEN_FORMAT, width: pw, height: ph, region: q.region, pooled: false };
        gpu.runGaussianBlurPass(surf, rawEntry.view, 1, 0, q.region.width, q.region.height, 0, density, st.opacity, 1);
        entry.key = finalKey;
        return surf;
      }
      const out = gpu.acquireSurface(pw, ph, q.region);
      gpu.runGaussianBlurPass(out, rawEntry.view, 1, 0, q.region.width, q.region.height, 0, density, st.opacity, 1);
      return out;
    }

    const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(pw * blurScale)));
    const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(ph * blurScale)));
    const blurX = gpu.acquireSurface(bw, bh, q.region);
    if (finalKey !== null) {
      const entry = acquirePersistentFinal(bw, bh);
      const surf: CompositorSurface = { tex: entry.tex, view: entry.view, format: OFFSCREEN_FORMAT, width: bw, height: bh, region: q.region, pooled: false };
      try {
        gpu.runGaussianBlurPass(blurX, rawEntry.view, 1, 0, q.region.width, q.region.height, st.feather, density * blurScale, 1, 1);
        gpu.runGaussianBlurPass(surf, blurX.view!, 0, 1, q.region.width, q.region.height, st.feather, density * blurScale, st.opacity, 1);
        entry.key = finalKey;
        return surf;
      } finally {
        gpu.releaseSurface(blurX);
      }
    }
    const out = gpu.acquireSurface(bw, bh, q.region);
    try {
      gpu.runGaussianBlurPass(blurX, rawEntry.view, 1, 0, q.region.width, q.region.height, st.feather, density * blurScale, 1, 1);
      gpu.runGaussianBlurPass(out, blurX.view!, 0, 1, q.region.width, q.region.height, st.feather, density * blurScale, st.opacity, 1);
      return out;
    } finally {
      gpu.releaseSurface(blurX);
    }
  }

  function saveCanvasCheckpoint(nodeId: string, leaf: RuntimeVisualEntry | null | undefined): void {
    if (!leaf || typeof leaf.captureState !== "function" || leaf.lastTimeSec === undefined) return;
    try {
      const state = host.getState();
      const dt = state.frameRate.denominator / state.frameRate.numerator;
      const frameIdx = typeof leaf.currentFrame === "number" ? Math.round(leaf.currentFrame) : 0;
      saveCheckpoint(nodeId, frameIdx + 1, leaf.lastTimeSec + dt, leaf.captureState());
    } catch {}
  }

  return {
    renderCanvasLeaf,
    evalPathMaskState,
    rasterizePathMask,
    saveCanvasCheckpoint,
    invalidateNode(nodeId: string): void {
      deleteSpriteAtlas(nodeId);
      deleteCanvasTexture(nodeId);
      deletePathMaskTexture(nodeId);
      deletePathMaskFinalTexture(nodeId);
      canvasCheckpoints.delete(nodeId);
    },
    clearCachedTextures(): void {
      for (const id of [...spriteAtlasCache.keys()]) deleteSpriteAtlas(id);
      for (const id of [...canvasTextures.keys()]) deleteCanvasTexture(id);
      for (const id of [...pathMaskTextures.keys()]) deletePathMaskTexture(id);
      for (const id of [...pathMaskFinalTextures.keys()]) deletePathMaskFinalTexture(id);
    },
    invalidateAll(): void {
      for (const id of [...spriteAtlasCache.keys()]) deleteSpriteAtlas(id);
      for (const id of [...canvasTextures.keys()]) deleteCanvasTexture(id);
      for (const id of [...pathMaskTextures.keys()]) deletePathMaskTexture(id);
      for (const id of [...pathMaskFinalTextures.keys()]) deletePathMaskFinalTexture(id);
      canvasCheckpoints.clear();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...spriteAtlasCache.keys()]) if (!liveNodeIds.has(id)) deleteSpriteAtlas(id);
      for (const id of [...canvasTextures.keys()]) if (!liveNodeIds.has(id)) deleteCanvasTexture(id);
      for (const id of [...pathMaskTextures.keys()]) if (!liveNodeIds.has(id)) deletePathMaskTexture(id);
      for (const id of [...pathMaskFinalTextures.keys()]) if (!liveNodeIds.has(id)) deletePathMaskFinalTexture(id);
      for (const key of [...canvasCheckpoints.keys()]) {
        if (!liveNodeIds.has(key)) canvasCheckpoints.delete(key);
      }
    },
    dispose(): void {
      for (const entry of spriteAtlasCache.values()) { entry.ledger.remove(); for (const page of entry.pages) { try { page.tex.destroy(); } catch {} } }
      for (const entry of canvasTextures.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      for (const entry of pathMaskTextures.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      for (const entry of pathMaskFinalTextures.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      spriteAtlasCache.clear();
      canvasTextures.clear();
      pathMaskTextures.clear();
      pathMaskFinalTextures.clear();
      pathMaskCanvasA = null;
      pathMaskCanvasB = null;
      canvasCheckpoints.clear();
    },
  };
}
