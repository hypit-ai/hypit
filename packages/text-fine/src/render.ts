import { gaussianBlurSupportRadius, type PictureCanvasVisual, type PictureOutset } from "@hypit/picture-program";
import type { NleComponentPicture, NleComponentPreparation } from "@hypit/nle/delivery";
import { textFineCanvasEngineRuntime } from "./canvas-engine.js";
import { graphemeSegments, wordSegments } from "./multilingual.js";
import { assertTextFineParameters, textFineHasMotion } from "./parameters.js";
import { resolveTextTree } from "./text-tree.js";
import type {
  TextFineParameters,
  TextFineSequence,
  TextFineSequenceState,
  TextNode,
} from "./types.js";

type TextSequenceUnitIndex = {
  readonly order: readonly string[];
  readonly nodes: ReadonlyMap<string, readonly (readonly string[])[]>;
  readonly words: ReadonlyMap<string, readonly (readonly string[])[]>;
  readonly graphemes: ReadonlyMap<string, readonly (readonly string[])[]>;
};

function sequenceTextNodes(
  children: readonly TextNode[],
  sequences: readonly TextFineSequence[],
  followsPath: boolean,
  rootLanguage?: string,
): { readonly children: readonly TextNode[]; readonly index: TextSequenceUnitIndex } {
  const split = followsPath || sequences.some((sequence) => sequence.unit !== "node");
  const order: string[] = [];
  const nodes = new Map<string, readonly (readonly string[])[]>();
  const words = new Map<string, readonly (readonly string[])[]>();
  const graphemes = new Map<string, readonly (readonly string[])[]>();
  const visit = (node: TextNode, language: string | undefined): TextNode => {
    if (node.kind === "break") return structuredClone(node);
    const activeLanguage = node.style?.typography?.language ?? language;
    if (node.kind === "group") {
      return { ...structuredClone(node), children: node.children.map((child) => visit(child, activeLanguage)) };
    }
    order.push(node.id);
    if (!split || node.text.length === 0) {
      const units = [[node.id]] as const;
      nodes.set(node.id, units);
      words.set(node.id, units);
      graphemes.set(node.id, units);
      return structuredClone(node);
    }
    const wordUnits = wordSegments(node.text, activeLanguage);
    const wordTargets: string[][] = [];
    const graphemeTargets: string[][] = [];
    const wordNodes: TextNode[] = wordUnits.map((word, wordIndex) => {
      const parts = graphemeSegments(word, activeLanguage);
      const leaves = parts.map((part, graphemeIndex) => {
        const id = `${node.id}:grapheme:${wordIndex}:${graphemeIndex}`;
        graphemeTargets.push([id]);
        return { kind: "text" as const, id, text: part };
      });
      wordTargets.push(leaves.map((leaf) => leaf.id));
      return { kind: "group" as const, id: `${node.id}:word:${wordIndex}`, children: leaves };
    });
    const allTargets = wordTargets.flat();
    nodes.set(node.id, [allTargets]);
    words.set(node.id, wordTargets);
    graphemes.set(node.id, graphemeTargets);
    return { kind: "group", id: node.id, children: wordNodes, ...(node.style === undefined ? {} : { style: node.style }) };
  };
  return { children: children.map((child) => visit(child, rootLanguage)), index: { order, nodes, words, graphemes } };
}

function normalizedSequenceState(value: TextFineSequenceState) {
  const clip = value.clipInsetPercent ?? { top: 0, right: 0, bottom: 0, left: 0 };
  return {
    opacity: value.opacity ?? 1,
    translateX: value.translateXPx ?? 0,
    translateY: value.translateYPx ?? 0,
    scale: value.scale ?? 1,
    rotate: value.rotateDeg ?? 0,
    skewX: value.skewXDeg ?? 0,
    skewY: value.skewYDeg ?? 0,
    blur: value.blurPx ?? 0,
    clipTop: clip.top,
    clipRight: clip.right,
    clipBottom: clip.bottom,
    clipLeft: clip.left,
  };
}

function compileTextSequences(
  sequences: readonly TextFineSequence[],
  index: TextSequenceUnitIndex,
) {
  const claimed = new Set<string>();
  return sequences.map((sequence) => {
    const selected = sequence.nodes ?? index.order;
    const source = sequence.unit === "node" ? index.nodes
      : sequence.unit === "word" ? index.words : index.graphemes;
    const targets = selected.flatMap((id) => {
      const units = source.get(id);
      if (units === undefined) throw new Error(`NLE Fine Text Sequence ${sequence.id} references missing Text node ${id}.`);
      return units;
    });
    for (const target of targets) for (const id of target) {
      if (claimed.has(id)) throw new Error(`NLE Fine Text sequences overlap rendered unit ${id}.`);
      claimed.add(id);
    }
    return {
      id: sequence.id,
      targets,
      order: sequence.order,
      startFrame: sequence.startFrame,
      durationFrames: sequence.durationFrames,
      staggerFrames: sequence.staggerFrames,
      cycles: sequence.cycles,
      keyframes: sequence.keyframes.map((keyframe) => ({
        atProgress: keyframe.atProgress,
        ...(keyframe.easing === undefined ? {} : { easing: keyframe.easing }),
        state: normalizedSequenceState(keyframe.state),
      })),
    };
  });
}

function countStructuralLines(nodes: readonly TextNode[]): number {
  let count = 1;
  const visit = (list: readonly TextNode[]) => {
    for (const node of list) {
      if (node.kind === "break") count += 1;
      else if (node.kind === "group") visit(node.children);
    }
  };
  visit(nodes);
  return count;
}

const textFineCanvasSetup = `
${textFineCanvasEngineRuntime}

const ctx = canvas.getContext('2d');
const sourceRate = data.motionRate === null ? 0 : data.motionRate.numerator / data.motionRate.denominator;
const easeSeq = (kind, value) => kind === 'ease-in' ? value * value * value
  : kind === 'ease-out' ? 1 - Math.pow(1 - value, 3)
  : kind === 'ease-in-out' ? (value < 0.5 ? 4 * value * value * value : 1 - Math.pow(-2 * value + 2, 3) / 2) : value;

const evalSequenceState = (sequence, localFrame, order) => {
  const relative = localFrame - sequence.startFrame - order * sequence.staggerFrames;
  const total = sequence.durationFrames * sequence.cycles;
  let progress;
  if (relative <= 0) progress = 0;
  else if (relative >= total) progress = 1;
  else progress = (relative % sequence.durationFrames) / sequence.durationFrames;
  const frames = sequence.keyframes;
  if (progress <= frames[0].atProgress) return frames[0].state;
  if (progress >= frames[frames.length - 1].atProgress) return frames[frames.length - 1].state;
  let right = frames[1], left = frames[0];
  for (let i = 1; i < frames.length; i += 1) {
    right = frames[i]; left = frames[i - 1];
    if (progress <= right.atProgress) break;
  }
  const span = right.atProgress - left.atProgress;
  const amount = easeSeq(right.easing || 'linear', span <= 0 ? 1 : (progress - left.atProgress) / span);
  const L = left.state, R = right.state;
  return {
    opacity: L.opacity + (R.opacity - L.opacity) * amount,
    translateX: L.translateX + (R.translateX - L.translateX) * amount,
    translateY: L.translateY + (R.translateY - L.translateY) * amount,
    scale: L.scale + (R.scale - L.scale) * amount,
    rotate: L.rotate + (R.rotate - L.rotate) * amount,
    skewX: L.skewX + (R.skewX - L.skewX) * amount,
    skewY: L.skewY + (R.skewY - L.skewY) * amount,
    blur: L.blur + (R.blur - L.blur) * amount,
    clipTop: L.clipTop + (R.clipTop - L.clipTop) * amount,
    clipRight: L.clipRight + (R.clipRight - L.clipRight) * amount,
    clipBottom: L.clipBottom + (R.clipBottom - L.clipBottom) * amount,
    clipLeft: L.clipLeft + (R.clipLeft - L.clipLeft) * amount,
  };
};

const startMarginAt = localFrame => {
  const keyframes = data.placement.marginAnimation?.keyframes;
  if (!keyframes || keyframes.length === 0) return data.placement.startMarginPx;
  if (localFrame <= keyframes[0].atFrame) return keyframes[0].startMarginPx;
  const last = keyframes[keyframes.length - 1];
  if (localFrame >= last.atFrame) return last.startMarginPx;
  for (let i = 1; i < keyframes.length; i += 1) {
    const right = keyframes[i], left = keyframes[i - 1];
    if (localFrame > right.atFrame) continue;
    const progress = easeSeq(right.easing || 'linear', (localFrame - left.atFrame) / (right.atFrame - left.atFrame));
    return left.startMarginPx + (right.startMarginPx - left.startMarginPx) * progress;
  }
  return last.startMarginPx;
};

let cachedLayout = null;
const ensureLayout = () => {
  if (cachedLayout !== null) return cachedLayout;
  const pl = data.placement;
  if (pl.kind === 'paragraph') {
    const res = tfLayoutLines(_tfScratchACtx, data.runs, pl.align, data.typography);
    const fit = tfFitRect(res.contentW, res.contentH, data.frame);
    cachedLayout = {
      kind: 'paragraph',
      placed: res.placed,
      sx: fit.sx, sy: fit.sy, ox: fit.ox, oy: fit.oy,
      backdropRect: { x: 0, y: 0, width: res.contentW, height: res.contentH },
      clipRect: null,
    };
  } else if (pl.kind === 'point') {
    const res = tfLayoutLines(_tfScratchACtx, data.runs, 'left', data.typography);
    const ax = pl.anchorInline === 'start' ? 0 : (pl.anchorInline === 'center' ? -0.5 : -1);
    const ay = pl.anchorBlock === 'start' ? 0 : (pl.anchorBlock === 'center' ? -0.5 : -1);
    const ox = pl.x + ax * res.contentW;
    const oy = pl.y + ay * res.contentH;
    cachedLayout = {
      kind: 'point',
      placed: res.placed,
      sx: 1, sy: 1, ox, oy,
      backdropRect: { x: 0, y: 0, width: res.contentW, height: res.contentH },
      clipRect: null,
    };
  } else if (pl.kind === 'flow') {
    const res = tfLayoutFlow(_tfScratchACtx, data.runs, pl, data.typography);
    const sx = res.scale, sy = res.scale;
    const ox = res.scaleOx * (1 - sx), oy = res.scaleOy * (1 - sy);
    cachedLayout = {
      kind: 'flow',
      placed: res.placed,
      sx, sy, ox, oy,
      backdropRect: { x: 0, y: 0, width: pl.size.width, height: pl.size.height },
      backdropInRegionSpace: true,
      clipRect: (pl.overflow === 'clip' || pl.overflow === 'ellipsis')
        ? { x: 0, y: 0, width: pl.size.width, height: pl.size.height } : null,
    };
  } else {
    const lut = tfBuildPathLut(pl.commands);
    const textRuns = [];
    for (const run of data.runs) {
      if (run.kind === 'break') continue;
      const m = tfMeasureMetrics(_tfScratchACtx, run.text, run.typography, run.inlineAdvancePx);
      const h = Math.max(m.lineH, m.ascent + m.descent);
      const baseline = (h - (m.ascent + m.descent)) * 0.5 + m.ascent;
      textRuns.push({ run, text: m.text, width: m.width, height: h, baseline, ascent: m.ascent, descent: m.descent, fontSize: m.fontSize });
    }
    cachedLayout = {
      kind: 'path',
      lut,
      textRuns,
      sx: 1, sy: 1, ox: 0, oy: 0,
      backdropRect: { x: 0, y: 0, width: pl.size.width, height: pl.size.height },
      backdropInRegionSpace: true,
      clipRect: pl.overflow === 'clip' ? { x: 0, y: 0, width: pl.size.width, height: pl.size.height } : null,
    };
  }
  return cachedLayout;
};

const drawBackdropAndRootBoxes = (targetCtx, layout) => {
  const bd = data.backdrop;
  const r = layout.backdropRect;
  if (bd) {
    const dec = {
      fill: { kind: 'solid', color: bd.background },
      paddingPx: { top: bd.paddingY, right: bd.paddingX, bottom: bd.paddingY, left: bd.paddingX },
      radiusPx: bd.borderRadius,
    };
    targetCtx.save();
    if (!layout.backdropInRegionSpace) {
      targetCtx.translate(layout.ox, layout.oy);
      targetCtx.scale(layout.sx, layout.sy);
    }
    tfDrawBoxDecoration(targetCtx, dec, r);
    targetCtx.restore();
  }
  if (data.rootBoxes && data.rootBoxes.length > 0) {
    targetCtx.save();
    if (!layout.backdropInRegionSpace) {
      targetCtx.translate(layout.ox, layout.oy);
      targetCtx.scale(layout.sx, layout.sy);
    }
    for (const dec of data.rootBoxes) tfDrawBoxDecoration(targetCtx, dec, r);
    targetCtx.restore();
  }
};

const localToRegionRect = (layout, rect) => ({
  x: layout.ox + rect.x * layout.sx,
  y: layout.oy + rect.y * layout.sy,
  width: rect.width * layout.sx,
  height: rect.height * layout.sy,
});

const applyLocalSeqTransform = (targetCtx, st, cx, cy) => {
  targetCtx.translate(cx + st.translateX, cy + st.translateY);
  if (st.rotate) targetCtx.rotate((st.rotate * Math.PI) / 180);
  if (st.skewX || st.skewY) {
    targetCtx.transform(1, Math.tan((st.skewY * Math.PI) / 180), Math.tan((st.skewX * Math.PI) / 180), 1, 0, 0);
  }
  if (st.scale !== 1) targetCtx.scale(st.scale, st.scale);
  targetCtx.translate(-cx, -cy);
};

const renderCanvas = (sourceTime, density, renderCtx) => {
  const layout = ensureLayout();
  const padL = renderCtx?.outset?.left ?? 0;
  const padT = renderCtx?.outset?.top ?? 0;
  const localFrame = sourceRate > 0 && sourceTime
    ? (Number(sourceTime.ticks) * sourceTime.timeBase.numerator / sourceTime.timeBase.denominator) * sourceRate
    : 0;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.scale(density, density);
  ctx.translate(padL, padT);

  ctx.save();
  if (layout.clipRect) {
    ctx.beginPath();
    ctx.rect(layout.clipRect.x, layout.clipRect.y, layout.clipRect.width, layout.clipRect.height);
    ctx.clip();
  }
  drawBackdropAndRootBoxes(ctx, layout);

  // Compute per-node sequence states when sequences exist
  const stateById = new Map();
  if (data.sequences && data.sequences.length > 0) {
    for (const seq of data.sequences) {
      for (let idx = 0; idx < seq.targets.length; idx += 1) {
        const order = seq.order === 'reverse' ? seq.targets.length - 1 - idx : idx;
        const st = evalSequenceState(seq, localFrame, order);
        for (const id of seq.targets[idx]) stateById.set(id, st);
      }
    }
  }

  if (layout.kind === 'path') {
    const pl = data.placement;
    const length = layout.lut.length;
    const start = Math.max(0, startMarginAt(localFrame));
    const end = Math.max(start, length - Math.max(0, pl.endMarginPx));
    const contentLen = layout.textRuns.reduce((s, r) => s + r.width, 0);
    const avail = Math.max(0, end - start);
    const alignOff = pl.align === 'center' ? (avail - contentLen) * 0.5 : (pl.align === 'end' ? avail - contentLen : 0);
    let cursor = start + alignOff;
    for (const tr of layout.textRuns) {
      const logicalStart = cursor, logicalEnd = cursor + tr.width, logicalCenter = (logicalStart + logicalEnd) * 0.5;
      cursor = logicalEnd;
      if (pl.overflow === 'clip' && (logicalEnd < start || logicalStart > end)) continue;
      const dist = Math.max(0, Math.min(length, pl.reverse ? length - logicalCenter : logicalCenter));
      const sample = layout.lut.sampleAt(dist, pl.reverse);
      const side = pl.side === 'left' ? 1 : -1;
      const nx = Math.sin(sample.angle) * side, ny = -Math.cos(sample.angle) * side;
      const cx = sample.x + nx * (tr.height * 0.5);
      const cy = sample.y + ny * (tr.height * 0.5);
      const rot = pl.orientation === 'follow' ? sample.angle : 0;
      const st = stateById.get(tr.run.id);
      if (st && st.opacity <= 1e-5) continue;
      ctx.save();
      ctx.translate(cx, cy);
      if (rot) ctx.rotate(rot);
      if (st) {
        ctx.globalAlpha *= st.opacity;
        applyLocalSeqTransform(ctx, st, 0, 0);
        if (st.blur > 1e-4 && 'filter' in ctx) ctx.filter = 'blur(' + st.blur + 'px)';
      }
      const box = { x: -tr.width * 0.5, y: -tr.height * 0.5, width: tr.width, height: tr.height, ascent: tr.ascent, descent: tr.descent };
      if (st && (st.clipTop > 0 || st.clipRight > 0 || st.clipBottom > 0 || st.clipLeft > 0)) {
        const cx0 = box.x + (st.clipLeft / 100) * box.width;
        const cy0 = box.y + (st.clipTop / 100) * box.height;
        const cw = Math.max(0, box.width * (1 - (st.clipLeft + st.clipRight) / 100));
        const ch = Math.max(0, box.height * (1 - (st.clipTop + st.clipBottom) / 100));
        ctx.beginPath(); ctx.rect(cx0, cy0, cw, ch); ctx.clip();
      }
      tfPaintRun(ctx, tr.run, box.x, box.y + tr.baseline, box, { text: tr.text });
      ctx.restore();
    }
    ctx.restore();
    return;
  }

  ctx.translate(layout.ox, layout.oy);
  ctx.scale(layout.sx, layout.sy);
  if (!data.sequences || data.sequences.length === 0) {
    for (const p of layout.placed) tfPaintRun(ctx, p.run, p.x, p.baselineY, p, { text: p.text });
  } else {
    const claimed = new Set();
    for (const seq of data.sequences) {
      for (let idx = 0; idx < seq.targets.length; idx += 1) {
        const order = seq.order === 'reverse' ? seq.targets.length - 1 - idx : idx;
        const st = evalSequenceState(seq, localFrame, order);
        const ids = new Set(seq.targets[idx]);
        for (const id of ids) claimed.add(id);
        if (st.opacity <= 1e-5) continue;
        const group = layout.placed.filter(p => ids.has(p.run.id));
        if (group.length === 0) continue;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of group) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x + p.width > maxX) maxX = p.x + p.width;
          if (p.y + p.height > maxY) maxY = p.y + p.height;
        }
        const gx = minX, gy = minY, gw = Math.max(1e-3, maxX - minX), gh = Math.max(1e-3, maxY - minY);
        ctx.save();
        ctx.globalAlpha *= st.opacity;
        applyLocalSeqTransform(ctx, st, gx + gw * 0.5, gy + gh * 0.5);
        if (st.blur > 1e-4 && 'filter' in ctx) ctx.filter = 'blur(' + st.blur + 'px)';
        if (st.clipTop > 0 || st.clipRight > 0 || st.clipBottom > 0 || st.clipLeft > 0) {
          const cx0 = gx + (st.clipLeft / 100) * gw;
          const cy0 = gy + (st.clipTop / 100) * gh;
          const cw = Math.max(0, gw * (1 - (st.clipLeft + st.clipRight) / 100));
          const ch = Math.max(0, gh * (1 - (st.clipTop + st.clipBottom) / 100));
          ctx.beginPath(); ctx.rect(cx0, cy0, cw, ch); ctx.clip();
        }
        for (const p of group) tfPaintRun(ctx, p.run, p.x, p.baselineY, p, { text: p.text });
        ctx.restore();
      }
    }
    for (const p of layout.placed) {
      if (!claimed.has(p.run.id)) tfPaintRun(ctx, p.run, p.x, p.baselineY, p, { text: p.text });
    }
  }
  ctx.restore();
};

if (!data.canUseSpriteAtlas) {
  return renderCanvas;
}

let cachedAtlas = null;
const buildAtlas = () => {
  if (cachedAtlas !== null) return cachedAtlas;
  const layout = ensureLayout();
  const sMax = Math.max(layout.sx, layout.sy);
  const scalePad = p => ({
    left: Math.ceil((p.left || 0) * sMax),
    right: Math.ceil((p.right || 0) * sMax),
    top: Math.ceil((p.top || 0) * sMax),
    bottom: Math.ceil((p.bottom || 0) * sMax),
  });
  const paintPad = scalePad(data.paintPad);
  const items = [];
  if (data.backdrop || (data.rootBoxes && data.rootBoxes.length > 0)) {
    const bRect = layout.backdropInRegionSpace ? layout.backdropRect : localToRegionRect(layout, layout.backdropRect);
    const bPad = layout.backdropInRegionSpace ? data.backdropPad : scalePad(data.backdropPad);
    items.push({
      id: 'backdrop',
      rect: bRect,
      pad: bPad,
      paint(pctx) {
        pctx.translate(-bRect.x, -bRect.y);
        drawBackdropAndRootBoxes(pctx, layout);
      },
    });
  }
  const claimed = new Set();
  const seqBindings = [];
  let seqIdx = 0;
  for (const sequence of data.sequences) {
    for (let idx = 0; idx < sequence.targets.length; idx += 1) {
      const order = sequence.order === 'reverse' ? sequence.targets.length - 1 - idx : idx;
      const targetSet = new Set(sequence.targets[idx]);
      for (const id of targetSet) claimed.add(id);
      const group = layout.placed.filter(p => targetSet.has(p.run.id));
      if (group.length === 0) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of group) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x + p.width > maxX) maxX = p.x + p.width;
        if (p.y + p.height > maxY) maxY = p.y + p.height;
      }
      if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) continue;
      const regRect = localToRegionRect(layout, { x: minX, y: minY, width: maxX - minX, height: maxY - minY });
      const spriteId = 'seq-' + (seqIdx++);
      items.push({
        id: spriteId,
        rect: regRect,
        pad: paintPad,
        paint(pctx) {
          pctx.translate(-regRect.x + layout.ox, -regRect.y + layout.oy);
          pctx.scale(layout.sx, layout.sy);
          for (const p of group) tfPaintRun(pctx, p.run, p.x, p.baselineY, p, { text: p.text });
        },
      });
      seqBindings.push({ spriteId, sequence, order });
    }
  }
  const unclaimed = layout.placed.filter(p => !claimed.has(p.run.id));
  if (unclaimed.length > 0) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of unclaimed) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x + p.width > maxX) maxX = p.x + p.width;
      if (p.y + p.height > maxY) maxY = p.y + p.height;
    }
    if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
      const regRect = localToRegionRect(layout, { x: minX, y: minY, width: maxX - minX, height: maxY - minY });
      items.push({
        id: 'static',
        rect: regRect,
        pad: paintPad,
        paint(pctx) {
          pctx.translate(-regRect.x + layout.ox, -regRect.y + layout.oy);
          pctx.scale(layout.sx, layout.sy);
          for (const p of unclaimed) tfPaintRun(pctx, p.run, p.x, p.baselineY, p, { text: p.text });
        },
      });
    }
  }
  cachedAtlas = {
    key: 'text-fine-v2:' + items.length,
    items,
    seqBindings,
    sx: layout.sx,
    sy: layout.sy,
    hasBackdrop: items.some(i => i.id === 'backdrop'),
    hasStatic: items.some(i => i.id === 'static'),
  };
  return cachedAtlas;
};

const drawSprites = sourceTime => {
  const atlas = buildAtlas();
  if (!atlas || atlas.items.length === 0) return null;
  const localFrame = sourceRate > 0 && sourceTime
    ? (Number(sourceTime.ticks) * sourceTime.timeBase.numerator / sourceTime.timeBase.denominator) * sourceRate
    : 0;
  const sprites = [];
  if (atlas.hasBackdrop) sprites.push({ id: 'backdrop', opacity: 1 });
  if (atlas.hasStatic) sprites.push({ id: 'static', opacity: 1 });
  for (const { spriteId, sequence, order } of atlas.seqBindings) {
    const st = evalSequenceState(sequence, localFrame, order);
    if (st.blur > 1e-4) return null;
    if (st.opacity <= 1e-5) continue;
    const hasClip = st.clipTop > 0 || st.clipRight > 0 || st.clipBottom > 0 || st.clipLeft > 0;
    sprites.push({
      id: spriteId,
      opacity: st.opacity,
      tx: st.translateX * atlas.sx,
      ty: st.translateY * atlas.sy,
      sx: st.scale,
      sy: st.scale,
      rotateDeg: st.rotate,
      skewXDeg: st.skewX,
      skewYDeg: st.skewY,
      ...(hasClip ? { clipInset: [st.clipTop / 100, st.clipRight / 100, st.clipBottom / 100, st.clipLeft / 100] } : {}),
    });
  }
  return sprites;
};

return { render: renderCanvas, atlas: buildAtlas, draw: drawSprites };
`;

export function renderTextFine(item: NleComponentPreparation): NleComponentPicture {
  const parameters = item.parameters;
  assertTextFineParameters(parameters);
  const { style, placement } = parameters;
  const sequences = parameters.sequences ?? [];
  const sequenced = sequenceTextNodes(parameters.children, sequences, placement.kind === "path", style.typography.language);
  const compiledSequences = compileTextSequences(sequences, sequenced.index);
  const tree = resolveTextTree({
    id: item.id,
    typography: style.typography,
    paints: style.paints,
    children: sequenced.children,
    ...(style.decoration === undefined ? {} : { decoration: style.decoration }),
  }, {
    assets: item.resources.assets,
    resolveFontAsset: item.resources.resolveFontAsset,
    rootFontSlot: "style.font",
  });

  const fontSizePx = style.typography.fontSizePx ?? 64;
  const lineHeight = style.typography.lineHeight ?? 1.2;
  const targetFrame = placement.kind === "paragraph"
    ? (item.frame ?? { width: 1280, height: 240, fit: "contain" as const, contentX: 0.5, contentY: 0.5 })
    : undefined;
  const region = placement.kind === "paragraph"
    ? { x: 0, y: 0, width: targetFrame!.width, height: targetFrame!.height }
    : { x: 0, y: 0, ...placement.size };
  const outsetScale = placement.kind === "paragraph"
    ? Math.max(1, Math.min(8, targetFrame!.height / Math.max(1, countStructuralLines(parameters.children) * fontSizePx * lineHeight)))
    : 1;

  let paintL = 4, paintR = 4, paintT = 4, paintB = 4;
  const expandPaint = (left: number, right: number, top: number, bottom: number) => {
    paintL = Math.max(paintL, Math.max(0, left) + 4);
    paintR = Math.max(paintR, Math.max(0, right) + 4);
    paintT = Math.max(paintT, Math.max(0, top) + 4);
    paintB = Math.max(paintB, Math.max(0, bottom) + 4);
  };
  let outLeft = 0, outRight = 0, outTop = 0, outBottom = 0;
  const expand = (left: number, right: number, top: number, bottom: number) => {
    outLeft = Math.max(outLeft, Math.max(0, left));
    outRight = Math.max(outRight, Math.max(0, right));
    outTop = Math.max(outTop, Math.max(0, top));
    outBottom = Math.max(outBottom, Math.max(0, bottom));
  };
  let backdropPadL = 4, backdropPadR = 4, backdropPadT = 4, backdropPadB = 4;
  const expandBackdropPad = (left: number, right: number, top: number, bottom: number) => {
    backdropPadL = Math.max(backdropPadL, Math.max(0, left) + 4);
    backdropPadR = Math.max(backdropPadR, Math.max(0, right) + 4);
    backdropPadT = Math.max(backdropPadT, Math.max(0, top) + 4);
    backdropPadB = Math.max(backdropPadB, Math.max(0, bottom) + 4);
  };
  const clipped = (placement.kind === "flow" && (placement.overflow === "clip" || placement.overflow === "ellipsis"))
    || (placement.kind === "path" && placement.overflow === "clip");
  const backdrop = style.backdrop;
  if (backdrop !== undefined) {
    expandBackdropPad(backdrop.paddingX, backdrop.paddingX, backdrop.paddingY, backdrop.paddingY);
    if (!clipped) expand(backdrop.paddingX, backdrop.paddingX, backdrop.paddingY, backdrop.paddingY);
  }

  const measureBoxDecoration = (
    decoration: import("./types.js").TextBoxDecoration,
    includeBackdropPad: boolean,
  ) => {
    const padL = decoration.paddingPx?.left ?? 0;
    const padR = decoration.paddingPx?.right ?? 0;
    const padT = decoration.paddingPx?.top ?? 0;
    const padB = decoration.paddingPx?.bottom ?? 0;
    const border = decoration.border?.widthPx ?? 0;
    let extL = padL + border;
    let extR = padR + border;
    let extT = padT + border;
    let extB = padB + border;
    for (const sh of decoration.shadows ?? []) {
      const r = gaussianBlurSupportRadius(sh.blurPx) + sh.spreadPx;
      extL = Math.max(extL, padL + border + r - sh.offsetX);
      extR = Math.max(extR, padR + border + r + sh.offsetX);
      extT = Math.max(extT, padT + border + r - sh.offsetY);
      extB = Math.max(extB, padB + border + r + sh.offsetY);
    }
    expandPaint(extL, extR, extT, extB);
    if (includeBackdropPad) expandBackdropPad(extL, extR, extT, extB);
    if (!clipped) expand(extL, extR, extT, extB);
  };

  const measurePaintLayer = (paint: import("./types.js").TextPaintLayer, isRoot: boolean) => {
    if (paint.kind === "stroke") {
      expandPaint(paint.widthPx, paint.widthPx, paint.widthPx, paint.widthPx);
      if (!clipped) expand(paint.widthPx, paint.widthPx, paint.widthPx, paint.widthPx);
    } else if (paint.kind === "shadow") {
      const r = gaussianBlurSupportRadius(paint.blurPx) + (paint.spreadPx ?? 0);
      expandPaint(r - paint.offsetX, r + paint.offsetX, r - paint.offsetY, r + paint.offsetY);
      if (!clipped) expand(r - paint.offsetX, r + paint.offsetX, r - paint.offsetY, r + paint.offsetY);
    } else if (paint.kind === "glow") {
      const r = gaussianBlurSupportRadius(paint.blurPx) + (paint.spreadPx ?? 0);
      expandPaint(r, r, r, r);
      if (!clipped) expand(r, r, r, r);
    } else if (paint.kind === "long-shadow") {
      const rad = (paint.angleDeg * Math.PI) / 180;
      const dx = Math.cos(rad) * paint.distancePx;
      const dy = Math.sin(rad) * paint.distancePx;
      expandPaint(-dx, dx, -dy, dy);
      if (!clipped) expand(-dx, dx, -dy, dy);
    } else if (paint.kind === "box") {
      measureBoxDecoration(paint.decoration, isRoot);
    }
  };

  for (const paint of style.paints) {
    measurePaintLayer(paint, true);
  }
  for (const rootBox of tree.rootBoxes) {
    measureBoxDecoration(rootBox, true);
  }
  let maxFontSizePx = fontSizePx;
  for (const run of tree.runs) {
    if (run.kind === "break") continue;
    const runFontSize = run.typography.fontSizePx;
    if (runFontSize !== undefined && runFontSize > maxFontSizePx) maxFontSizePx = runFontSize;
    for (const paint of run.paints) {
      measurePaintLayer(paint, false);
    }
  }
  if (!clipped) {
    for (const seq of parameters.sequences ?? []) {
      for (const kf of seq.keyframes) {
        const s = kf.state;
        const blur = gaussianBlurSupportRadius(s.blurPx ?? 0);
        const dx = Math.abs(s.translateXPx ?? 0);
        const dy = Math.abs(s.translateYPx ?? 0);
        const scaleExtra = Math.max(0, (s.scale ?? 1) - 1) * maxFontSizePx * 2;
        if (blur > 0 || dx > 0 || dy > 0 || scaleExtra > 0) {
          expand(blur + dx + scaleExtra, blur + dx + scaleExtra, blur + dy + scaleExtra, blur + dy + scaleExtra);
        }
      }
    }
  }
  const outset: PictureOutset | undefined = (outLeft > 0 || outRight > 0 || outTop > 0 || outBottom > 0)
    ? {
        top: Math.ceil(outTop * outsetScale),
        right: Math.ceil(outRight * outsetScale),
        bottom: Math.ceil(outBottom * outsetScale),
        left: Math.ceil(outLeft * outsetScale),
      }
    : undefined;

  const hasMotion = textFineHasMotion(parameters);
  const canUseSpriteAtlas = compiledSequences.length > 0 && placement.kind !== "path" && !clipped;

  const visual: PictureCanvasVisual = {
    kind: "canvas",
    setup: textFineCanvasSetup,
    dependencies: tree.dependencies,
    ...(outset === undefined ? {} : { outset }),
    temporal: { mode: hasMotion ? "pure" : "static" },
    data: {
      typography: tree.typography,
      rootBoxes: tree.rootBoxes,
      runs: tree.runs,
      placement,
      ...(targetFrame === undefined ? {} : { frame: targetFrame }),
      ...(backdrop === undefined ? {} : { backdrop }),
      sequences: compiledSequences,
      motionRate: parameters.motionRate ?? null,
      canUseSpriteAtlas,
      paintPad: { left: Math.ceil(paintL), top: Math.ceil(paintT), right: Math.ceil(paintR), bottom: Math.ceil(paintB) },
      backdropPad: { left: Math.ceil(backdropPadL), top: Math.ceil(backdropPadT), right: Math.ceil(backdropPadR), bottom: Math.ceil(backdropPadB) },
    },
  };
  return { region, visual };
}
