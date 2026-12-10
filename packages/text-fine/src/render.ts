import { htmlTextBackdropCss, type HtmlPictureOutset, type HtmlVisual } from "@hypit/picture-program";
import { nleTextFragment, type NleComponentPicture, type NleComponentPreparation, type NleTextNode } from "@hypit/nle/delivery";
import { graphemeSegments, wordSegments } from "./multilingual.js";
import { assertTextFineParameters } from "./parameters.js";
import { htmlPathTextRuntime } from "./path-text.js";
import { htmlTextSequenceRuntime } from "./text-sequence.js";
import type { TextFineFlowPlacement, TextFineParameters, TextFinePathCommand, TextFinePathPlacement, TextFinePlacement,
  TextFineSequence, TextFineSequenceState } from "./types.js";

function flowCss(placement: TextFineFlowPlacement): string {
  const vertical = placement.blockAlign === "start" ? "flex-start"
    : placement.blockAlign === "center" ? "center" : "flex-end";
  const whiteSpace = placement.wrap === "none" ? "nowrap" : "normal";
  const wordBreak = placement.wrap === "grapheme" ? "break-all" : "normal";
  const overflow = placement.overflow === "visible" ? "visible" : "hidden";
  const clamp = placement.overflow === "ellipsis"
    ? `;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${placement.maxLines ?? 1};overflow:hidden` : "";
  const wrapRuns = placement.wrap === "none" ? ""
    : `:scope [data-hypit-text-fine-content] [data-hypit-text-kind="text"]{max-width:100%;min-width:0}`;
  return `:scope>[data-hypit-text-fine-flow]{position:absolute;inset:0;box-sizing:border-box;display:flex;align-items:${vertical};padding:${placement.paddingPx.top}px ${placement.paddingPx.right}px ${placement.paddingPx.bottom}px ${placement.paddingPx.left}px;text-align:${placement.inlineAlign};overflow:${overflow}}:scope [data-hypit-text-fine-content]{width:100%;white-space:${whiteSpace};overflow-wrap:${placement.wrap === "word" ? "anywhere" : "normal"};word-break:${wordBreak};column-count:${placement.columns};column-gap:${placement.columnGapPx}px${clamp}}${wrapRuns}`;
}

function paragraphCss(align: "left" | "center" | "right", children: readonly NleTextNode[]): string {
  const text = ":scope>[data-hypit-text-fine-paragraph]>[data-hypit-text-fragment]";
  return `:scope>[data-hypit-text-fine-paragraph]{width:max-content;white-space:pre;text-align:${align}}${text}{display:block}`
    + (endsWithBreak(children) ? `${text}::after{content:"\\200b"}` : "");
}

function endsWithBreak(children: readonly NleTextNode[]): boolean {
  const last = children.at(-1);
  return last?.kind === "break" || (last?.kind === "group" && endsWithBreak(last.children));
}

function pointCss(placement: Extract<TextFinePlacement, { readonly kind: "point" }>): string {
  const x = placement.anchorInline === "start" ? 0 : placement.anchorInline === "center" ? -50 : -100;
  const y = placement.anchorBlock === "start" ? 0 : placement.anchorBlock === "center" ? -50 : -100;
  return `:scope>[data-hypit-text-fine-point]{position:absolute;left:${placement.x}px;top:${placement.y}px;width:max-content;height:max-content;transform:translate(${x}%,${y}%);white-space:pre}`;
}

function pathNumber(value: number): string {
  return Object.is(value, -0) ? "0" : String(Number(value.toFixed(8)));
}

function pathData(commands: readonly TextFinePathCommand[]): string {
  return commands.map((command) => {
    if (command.kind === "move") return `M${pathNumber(command.x)} ${pathNumber(command.y)}`;
    if (command.kind === "line") return `L${pathNumber(command.x)} ${pathNumber(command.y)}`;
    if (command.kind === "quadratic") {
      return `Q${pathNumber(command.controlX)} ${pathNumber(command.controlY)} ${pathNumber(command.x)} ${pathNumber(command.y)}`;
    }
    if (command.kind === "cubic") {
      return `C${pathNumber(command.control1X)} ${pathNumber(command.control1Y)} ${pathNumber(command.control2X)} ${pathNumber(command.control2Y)} ${pathNumber(command.x)} ${pathNumber(command.y)}`;
    }
    return "Z";
  }).join(" ");
}

function pathCss(placement: TextFinePathPlacement): string {
  return `:scope>[data-hypit-text-fine-path]{position:absolute;inset:0;overflow:${placement.overflow === "clip" ? "hidden" : "visible"}}:scope [data-hypit-text-fine-path-guide],:scope [data-hypit-text-fine-path-content]{position:absolute;inset:0;width:100%;height:100%;overflow:visible}:scope [data-hypit-text-fine-path-guide]{pointer-events:none}:scope [data-hypit-text-fine-path-content] [data-hypit-text-kind="group"]{position:static!important;display:contents}:scope [data-hypit-text-fine-path-content] [data-hypit-text-kind="text"]{position:absolute!important;left:0;top:0;box-sizing:border-box;white-space:pre}`;
}

function pathSetupBody(): string {
  return `
${htmlPathTextRuntime}
const path = root.querySelector('[data-hypit-text-fine-path-guide] path');
const elements = [...root.querySelectorAll('[data-hypit-text-fine-path-content] [data-hypit-text-kind="text"]')];
if (path === null) throw new Error('Fine Text path structure is incomplete.');
const ease = (kind, value) => kind === 'ease-in' ? value * value * value
  : kind === 'ease-out' ? 1 - Math.pow(1 - value, 3)
  : kind === 'ease-in-out' ? value < 0.5 ? 4 * value * value * value
    : 1 - Math.pow(-2 * value + 2, 3) / 2 : value;
const startMarginAt = frame => {
  const keyframes = data.placement.marginAnimation?.keyframes;
  if (keyframes === undefined || keyframes.length === 0) return data.placement.startMarginPx;
  if (frame <= keyframes[0].atFrame) return keyframes[0].startMarginPx;
  const last = keyframes[keyframes.length - 1];
  if (frame >= last.atFrame) return last.startMarginPx;
  for (let index = 1; index < keyframes.length; index += 1) {
    const right = keyframes[index], left = keyframes[index - 1];
    if (frame > right.atFrame) continue;
    const progress = ease(right.easing || 'linear',
      (frame - left.atFrame) / (right.atFrame - left.atFrame));
    return left.startMarginPx + (right.startMarginPx - left.startMarginPx) * progress;
  }
  return last.startMarginPx;
};
const renderPath = localFrame => hypitLayoutTextOnPath(path, elements,
  { ...data.placement, startMarginPx: startMarginAt(localFrame) });`;
}

type TextSequenceUnitIndex = {
  readonly order: readonly string[];
  readonly nodes: ReadonlyMap<string, readonly (readonly string[])[]>;
  readonly words: ReadonlyMap<string, readonly (readonly string[])[]>;
  readonly graphemes: ReadonlyMap<string, readonly (readonly string[])[]>;
};

function sequenceTextNodes(
  children: readonly NleTextNode[],
  sequences: readonly TextFineSequence[],
  followsPath: boolean,
  rootLanguage?: string,
): { readonly children: readonly NleTextNode[]; readonly index: TextSequenceUnitIndex } {
  const split = followsPath || sequences.some((sequence) => sequence.unit !== "node");
  const order: string[] = [];
  const nodes = new Map<string, readonly (readonly string[])[]>();
  const words = new Map<string, readonly (readonly string[])[]>();
  const graphemes = new Map<string, readonly (readonly string[])[]>();
  const visit = (node: NleTextNode, language: string | undefined): NleTextNode => {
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
    const wordNodes: NleTextNode[] = wordUnits.map((word, wordIndex) => {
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

export function renderTextFine(item: NleComponentPreparation): NleComponentPicture {
  const parameters = item.parameters;
  assertTextFineParameters(parameters);
  const { placement } = parameters;
  const sequences = parameters.sequences ?? [];
  const sequenced = sequenceTextNodes(parameters.children, sequences, placement.kind === "path", parameters.typography.language);
  const compiledSequences = compileTextSequences(sequences, sequenced.index);
  const text = nleTextFragment({
    id: item.id, typography: parameters.typography, paints: parameters.paints, children: sequenced.children,
    ...(parameters.decoration === undefined ? {} : { decoration: parameters.decoration }),
  }, item.resources.resolveTextFont);
  const html = placement.kind === "paragraph"
    ? `<div data-hypit-text-fine-paragraph>${text.html}</div>`
    : placement.kind === "flow"
    ? `<div data-hypit-text-fine-flow><div data-hypit-text-fine-content>${text.html}</div></div>`
    : placement.kind === "point"
      ? `<div data-hypit-text-fine-point>${text.html}</div>`
      : `<div data-hypit-text-fine-path><svg data-hypit-text-fine-path-guide aria-hidden="true"><path d="${pathData(placement.commands)}" fill="none" stroke="none"></path></svg><div data-hypit-text-fine-path-content>${text.html}</div></div>`;
  const placementCss = placement.kind === "paragraph"
    ? paragraphCss(placement.align, parameters.children)
    : placement.kind === "flow" ? flowCss(placement)
    : placement.kind === "point" ? pointCss(placement) : pathCss(placement);
  const backdrop = parameters.backdrop;
  const backdropAnchor = placement.kind === "paragraph" ? ":scope>[data-hypit-text-fine-paragraph]"
    : placement.kind === "point" ? ":scope>[data-hypit-text-fine-point]" : ":scope";
  const css = backdrop === undefined ? placementCss : placementCss
    + `${backdropAnchor}{isolation:isolate;${placement.kind === "paragraph" ? "position:relative" : ""}}`
    + `${backdropAnchor}[data-hypit-hide-backdrop]::before{display:none!important}`
    + `${backdropAnchor}::before{content:"";z-index:-1;${htmlTextBackdropCss({
      fill: { kind: "solid", color: backdrop.background },
      paddingPx: { top: backdrop.paddingY, right: backdrop.paddingX, bottom: backdrop.paddingY, left: backdrop.paddingX },
      radiusPx: backdrop.borderRadius,
    })}}`;

  const init: string[] = [];
  const update: string[] = [];
  if (placement.kind === "flow" && placement.overflow === "shrink") {
    init.push(`
const content = root.querySelector('[data-hypit-text-fine-content]');
const frame = root.querySelector('[data-hypit-text-fine-flow]');
if (content === null || frame === null) throw new Error('Fine Text shrink structure is incomplete.');
let fitted = false;
const fit = () => {
  if (fitted || frame.clientWidth === 0 || frame.clientHeight === 0) return;
  const style = getComputedStyle(frame);
  const width = frame.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = frame.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const scale = Math.max(data.placement.minimumScale,
    Math.min(1, width / Math.max(1, content.scrollWidth), height / Math.max(1, content.scrollHeight)));
  content.style.transformOrigin = data.placement.blockAlign === 'start' ? 'center top'
    : data.placement.blockAlign === 'end' ? 'center bottom' : 'center';
  content.style.transform = 'scale(' + scale + ')';
  fitted = true;
};`);
    update.push("fit();");
  }
  if (placement.kind === "path") {
    init.push(pathSetupBody());
    update.push("renderPath(sourceFrame);");
  }
  if (compiledSequences.length > 0) {
    init.push(htmlTextSequenceRuntime, `
const sequenceElements = new Map([...root.querySelectorAll('[data-hypit-text-kind="text"]')]
  .map(element => [element.getAttribute('data-hypit-text-node'), element]));`);
    update.push("hypitApplyTextSequences(sourceFrame, data.sequences, sequenceElements);");
  }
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
  const clipped = (placement.kind === "flow" || placement.kind === "path") && placement.overflow === "clip";
  const fontSizePx = parameters.typography.fontSizePx ?? 64;
  if (!clipped) {
    if (backdrop !== undefined) expand(backdrop.paddingX, backdrop.paddingX, backdrop.paddingY, backdrop.paddingY);
    for (const paint of parameters.paints) {
      if (paint.kind === "stroke") {
        expand(paint.widthPx, paint.widthPx, paint.widthPx, paint.widthPx);
        expandPaint(paint.widthPx, paint.widthPx, paint.widthPx, paint.widthPx);
      } else if (paint.kind === "shadow") {
        const r = paint.blurPx * 2 + (paint.spreadPx ?? 0);
        expand(r - paint.offsetX, r + paint.offsetX, r - paint.offsetY, r + paint.offsetY);
        expandPaint(r - paint.offsetX, r + paint.offsetX, r - paint.offsetY, r + paint.offsetY);
      } else if (paint.kind === "glow") {
        const r = paint.blurPx * 2 + (paint.spreadPx ?? 0);
        expand(r, r, r, r);
        expandPaint(r, r, r, r);
      } else if (paint.kind === "long-shadow") {
        const rad = (paint.angleDeg * Math.PI) / 180;
        const dx = Math.cos(rad) * paint.distancePx;
        const dy = Math.sin(rad) * paint.distancePx;
        expand(-dx, dx, -dy, dy);
        expandPaint(-dx, dx, -dy, dy);
      }
    }
    for (const seq of parameters.sequences ?? []) {
      for (const kf of seq.keyframes) {
        const s = kf.state;
        const blur = (s.blurPx ?? 0) * 2;
        const dx = Math.abs(s.translateXPx ?? 0);
        const dy = Math.abs(s.translateYPx ?? 0);
        const scaleExtra = Math.max(0, (s.scale ?? 1) - 1) * fontSizePx * 2;
        if (blur > 0 || dx > 0 || dy > 0 || scaleExtra > 0) {
          expand(blur + dx + scaleExtra, blur + dx + scaleExtra, blur + dy + scaleExtra, blur + dy + scaleExtra);
        }
      }
    }
  }
  const outset: HtmlPictureOutset | undefined = (outLeft > 0 || outRight > 0 || outTop > 0 || outBottom > 0)
    ? { top: Math.ceil(outTop), right: Math.ceil(outRight), bottom: Math.ceil(outBottom), left: Math.ceil(outLeft) }
    : undefined;
  const canUseSpriteAtlas = compiledSequences.length > 0 && placement.kind !== "path";
  const spriteSetupTail = !canUseSpriteAtlas
    ? `return sourceTime => { const sourceFrame = Number(sourceTime.ticks) * sourceTime.timeBase.numerator / sourceTime.timeBase.denominator * sourceRate; ${update.join("\n")} };`
    : `
const renderDom = sourceTime => {
  const sourceFrame = Number(sourceTime.ticks) * sourceTime.timeBase.numerator / sourceTime.timeBase.denominator * sourceRate;
  ${update.join("\n")}
};
const paintPad = data.paintPad;
const backdropPad = data.backdropPad;
const backdropSelector = data.backdropSelector;
let cachedAtlas = null;
const buildAtlas = () => {
  if (cachedAtlas !== null) return cachedAtlas;
  ${placement.kind === "flow" && placement.overflow === "shrink" ? "fit();" : ""}
  const allTextEls = [...sequenceElements.values()];
  // Reset any prior fallback inline styles before measuring static layout boxes.
  for (const el of allTextEls) {
    el.style.opacity = '';
    el.style.transform = '';
    el.style.filter = '';
    el.style.clipPath = '';
  }
  const rects = context.measureLocalRects(allTextEls);
  const items = [];
  const claimedIds = new Set();
  const hideBackdropIn = clone => {
    if (!backdropSelector) return;
    const anchor = backdropSelector === ':scope' ? clone : clone.querySelector(backdropSelector);
    if (anchor) anchor.setAttribute('data-hypit-hide-backdrop', '');
  };
  if (backdropSelector) {
    const anchorEl = backdropSelector === ':scope' ? root : root.querySelector(backdropSelector);
    const anchorRect = anchorEl ? context.measureLocalRects([anchorEl]).get(anchorEl) : null;
    if (anchorRect && anchorRect.width > 0 && anchorRect.height > 0) {
      items.push({
        id: 'backdrop',
        rect: anchorRect,
        pad: backdropPad,
        isolate(clone) {
          for (const el of clone.querySelectorAll('[data-hypit-text-kind="text"]')) el.style.visibility = 'hidden';
        },
      });
    }
  }
  const seqBindings = [];
  let seqIdx = 0;
  for (const sequence of data.sequences) {
    for (const [index, target] of sequence.targets.entries()) {
      const order = sequence.order === 'reverse' ? sequence.targets.length - 1 - index : index;
      const targetSet = new Set(target);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const id of target) {
        claimedIds.add(id);
        const el = sequenceElements.get(id);
        const r = el ? rects.get(el) : undefined;
        if (!r || r.width <= 0 || r.height <= 0) continue;
        if (r.x < minX) minX = r.x;
        if (r.y < minY) minY = r.y;
        if (r.x + r.width > maxX) maxX = r.x + r.width;
        if (r.y + r.height > maxY) maxY = r.y + r.height;
      }
      if (!Number.isFinite(minX)) continue;
      const spriteId = 'seq-' + (seqIdx++);
      const rect = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      items.push({
        id: spriteId,
        rect,
        pad: paintPad,
        isolate(clone) {
          hideBackdropIn(clone);
          for (const el of clone.querySelectorAll('[data-hypit-text-kind="text"]')) {
            const nid = el.getAttribute('data-hypit-text-node');
            if (targetSet.has(nid)) {
              el.style.visibility = 'visible';
              el.style.opacity = '1';
              el.style.transform = 'none';
              el.style.filter = 'none';
              el.style.clipPath = 'none';
            } else {
              el.style.visibility = 'hidden';
            }
          }
        },
      });
      seqBindings.push({ spriteId, sequence, order });
    }
  }
  const unclaimedIds = new Set([...sequenceElements.keys()].filter(id => !claimedIds.has(id)));
  if (unclaimedIds.size > 0) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of unclaimedIds) {
      const el = sequenceElements.get(id);
      const r = el ? rects.get(el) : undefined;
      if (!r || r.width <= 0 || r.height <= 0) continue;
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.width > maxX) maxX = r.x + r.width;
      if (r.y + r.height > maxY) maxY = r.y + r.height;
    }
    if (Number.isFinite(minX)) {
      items.push({
        id: 'static',
        rect: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
        pad: paintPad,
        isolate(clone) {
          hideBackdropIn(clone);
          for (const el of clone.querySelectorAll('[data-hypit-text-kind="text"]')) {
            const nid = el.getAttribute('data-hypit-text-node');
            el.style.visibility = unclaimedIds.has(nid) ? 'visible' : 'hidden';
          }
        },
      });
    }
  }
  cachedAtlas = { key: 'text-fine-v1:' + items.length, items, seqBindings, hasBackdrop: items.some(i => i.id === 'backdrop'), hasStatic: items.some(i => i.id === 'static') };
  return cachedAtlas;
};
const drawSprites = sourceTime => {
  const atlas = buildAtlas();
  if (atlas.items.length === 0) return null;
  const sourceFrame = Number(sourceTime.ticks) * sourceTime.timeBase.numerator / sourceTime.timeBase.denominator * sourceRate;
  const sprites = [];
  if (atlas.hasBackdrop) sprites.push({ id: 'backdrop', opacity: 1 });
  if (atlas.hasStatic) sprites.push({ id: 'static', opacity: 1 });
  for (const { spriteId, sequence, order } of atlas.seqBindings) {
    const relative = sourceFrame - sequence.startFrame - order * sequence.staggerFrames;
    const total = sequence.durationFrames * sequence.cycles;
    let progress;
    if (relative <= 0) progress = 0;
    else if (relative >= total) progress = 1;
    else progress = (relative % sequence.durationFrames) / sequence.durationFrames;
    const st = hypitTextSequenceState(sequence, progress);
    if (st.blur > 1e-4) return null;
    if (st.opacity <= 1e-5) continue;
    const hasClip = st.clipTop > 0 || st.clipRight > 0 || st.clipBottom > 0 || st.clipLeft > 0;
    sprites.push({
      id: spriteId,
      opacity: st.opacity,
      tx: st.translateX,
      ty: st.translateY,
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
return { render: renderDom, atlas: buildAtlas, draw: drawSprites };`;

  const backdropSelector = backdrop === undefined
    ? null
    : placement.kind === "paragraph"
      ? "[data-hypit-text-fine-paragraph]"
      : placement.kind === "point"
        ? "[data-hypit-text-fine-point]"
        : ":scope";

  const visual: HtmlVisual = {
    html, css, dependencies: text.dependencies,
    ...(outset === undefined ? {} : { outset }),
    ...(update.length === 0 ? {} : {
      data: {
        placement,
        sequences: compiledSequences,
        motionRate: parameters.motionRate ?? null,
        ...(canUseSpriteAtlas ? {
          paintPad: { left: Math.ceil(paintL), top: Math.ceil(paintT), right: Math.ceil(paintR), bottom: Math.ceil(paintB) },
          backdropPad: backdrop === undefined
            ? { left: 0, top: 0, right: 0, bottom: 0 }
            : { left: Math.ceil(backdrop.paddingX + 2), top: Math.ceil(backdrop.paddingY + 2), right: Math.ceil(backdrop.paddingX + 2), bottom: Math.ceil(backdrop.paddingY + 2) },
          backdropSelector,
        } : {}),
      },
      setup: `${init.join("\n")}\nconst sourceRate = data.motionRate === null ? 0
        : data.motionRate.numerator / data.motionRate.denominator;\n${spriteSetupTail}`,
    }),
  };
  return {
    region: placement.kind === "paragraph" ? "intrinsic" : { x: 0, y: 0, ...placement.size },
    visual,
  };
}
