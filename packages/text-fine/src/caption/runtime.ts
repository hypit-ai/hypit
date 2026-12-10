/**
 * Browser-local execution for the Fine Caption component.
 *
 * Caption owns cue and segment semantics and visual behavior. The HTML terminal owns text
 * shaping, ordered Paint and line-union primitives. All static timing, grapheme and box geometry is
 * prepared once; the returned evaluator only projects one requested frame into DOM state.
 */
export const captionFineHtmlRuntime = String.raw`
const cue = root.querySelector('[data-caption-cue]');
const cueUnion = root.querySelector('[data-caption-cue-union] path');
const activeUnion = root.querySelector('[data-caption-active-union] path');
const baseLayer = root.querySelector('[data-caption-text-layer="base"]');
const activeLayer = root.querySelector('[data-caption-text-layer="active"]');
const underlineLayer = root.querySelector('[data-caption-text-layer="active-underline"]');
if (cue === null || cueUnion === null || activeUnion === null || baseLayer === null) {
  throw new Error('Fine Caption HTML structure is incomplete.');
}

const textMap = (layer, includeSpaces = false) => new Map([...layer?.querySelectorAll(
  includeSpaces ? '[data-hypit-text-node^="caption-run-"],[data-hypit-text-node^="caption-space-"]'
    : '[data-hypit-text-node^="caption-run-"]',
) ?? []].map(element => [element.getAttribute('data-hypit-text-node'), element]));
const baseRuns = textMap(baseLayer);
const activeRuns = textMap(activeLayer);
const underlineRuns = textMap(underlineLayer, true);
const isolatedBoxes = root.querySelector('[data-caption-isolated-boxes]');
const rational = value => [BigInt(value.ticks) * BigInt(value.timeBase.numerator), BigInt(value.timeBase.denominator)];
const seconds = value => Number(value[0]) / Number(value[1]);
const before = (left, right) => left[0] * right[1] < right[0] * left[1];
const fps = data.motionRate.numerator / data.motionRate.denominator;
const clamp = value => Math.max(0, Math.min(1, value));

const styleCache = new WeakMap();
const setStyle = (element, name, value) => {
  let values = styleCache.get(element);
  if (values === undefined) { values = new Map(); styleCache.set(element, values); }
  if (values.get(name) === value) return;
  values.set(name, value);
  element.style[name] = value;
};
const setAttribute = (element, name, value) => {
  const previous = element.getAttribute(name);
  if (previous !== value) element.setAttribute(name, value);
};

const translucent = (color, opacity) => {
  const red = Number.parseInt(color.slice(1, 3), 16);
  const green = Number.parseInt(color.slice(3, 5), 16);
  const blue = Number.parseInt(color.slice(5, 7), 16);
  const authored = color.length === 9 ? Number.parseInt(color.slice(7, 9), 16) / 255 : 1;
  return 'rgba(' + red + ',' + green + ',' + blue + ',' + (authored * opacity) + ')';
};
const boxFilter = shadow => {
  if (shadow.opacity <= 0) return '';
  const positions = shadow.spread <= 0 ? [[shadow.offsetX, shadow.offsetY]]
    : Array.from({ length: 12 }, (_, index) => {
      const angle = index * Math.PI / 6;
      return [shadow.offsetX + Math.cos(angle) * shadow.spread,
        shadow.offsetY + Math.sin(angle) * shadow.spread];
    });
  const selected = translucent(shadow.color, shadow.opacity);
  return positions.map(position => 'drop-shadow(' + position[0] + 'px ' + position[1]
    + 'px ' + shadow.blur + 'px ' + selected + ')').join(' ');
};
setStyle(cueUnion.closest('svg'), 'filter', boxFilter(data.cueBox.shadow));
setStyle(activeUnion.closest('svg'), 'filter', boxFilter(data.activeBox.shadow));

setStyle(isolatedBoxes, 'filter', boxFilter(data.activeBox.shadow));

const segmenter = data.atom.reveal === 'typewriter'
  ? new Intl.Segmenter(data.language || 'und', { granularity: 'grapheme' }) : undefined;
const prepareGraphemes = (text, elements) => {
  if (segmenter === undefined) return [];
  const graphemes = [...segmenter.segment(text)].map(part => part.segment);
  const columns = graphemes.map(() => []);
  for (const element of elements.filter(Boolean)) {
    const paints = [...element.children].filter(child => child.hasAttribute('data-hypit-text-paint'));
    for (const paint of paints) {
      paint.textContent = '';
      for (const [index, text] of graphemes.entries()) {
        const span = document.createElement('span');
        span.textContent = text;
        span.style.visibility = 'hidden';
        paint.append(span);
        columns[index].push(span);
      }
    }
  }
  return columns;
};
const records = data.timed.map(({ timing, runs, underlineSpaces = [] }, index, timed) => {
  const start = rational(timing.start);
  const end = rational(timing.end);
  const next = timed[index + 1];
  const handoff = next === undefined ? end : rational(next.timing.start);
  const activationEnd = before(end, handoff) ? end : handoff;
  const base = runs.map(({ id }) => baseRuns.get(id));
  const active = runs.map(({ id }) => activeRuns.get(id));
  const underline = runs.map(({ id }) => underlineRuns.get(id));
  const underlineExtras = underlineSpaces.map(id => underlineRuns.get(id)).filter(Boolean);
  if (base.some(element => element === undefined)
    || data.karaoke.mode !== 'off' && active.some(element => element === undefined)) {
    throw new Error('Fine Caption segment layers are incomplete.');
  }
  return {
    start, end, activationEnd,
    startFrame: seconds(start) * fps,
    endFrame: seconds(end) * fps,
    activationEndFrame: seconds(activationEnd) * fps,
    runIds: runs.map(({ id }) => id),
    underlineSpaceIds: underlineSpaces,
    base, active, underline, underlineExtras,
    origins: base.map(() => 'center'),
    originCoords: base.map(() => null),
    wipeSlices: base.map(() => ({ start: 0, end: 1 })),
    graphemes: runs.flatMap(({ text }, index) => prepareGraphemes(text, [base[index], active[index], underline[index]])),
    revealed: -1,
    currentPath: '',
    trailPath: '',
  };
});

const prepareBoxes = () => {
  const measureBoxes = data.cueBox.continuity === 'joined' || data.activeBox.mode !== 'off';
  const needRunGeometry = measureBoxes
    || (data.karaoke.mode !== 'off' && data.karaoke.transition === 'wipe')
    || (data.activeResponse.kind !== 'none' && records.some(record => record.base.length > 1));
  const measurements = needRunGeometry
    ? hypitMeasureLineUnion(cue, activeUnion.ownerSVGElement, baseRuns.values()) : undefined;
  const pathFor = (elements, treatment) => hypitLineUnionOutline(hypitLineUnionRectangles(
    measurements, elements, treatment.paddingX, treatment.paddingY, treatment.borderWidth,
  ), treatment.borderRadius);
  if (measurements !== undefined) {
    for (const record of records) {
      if (record.base.length > 1) {
        const widths = record.base.map(element => {
          const rects = measurements.get(element) ?? [];
          const width = rects.reduce((sum, rect) => sum + Math.max(0, rect.right - rect.left), 0);
          return width > 0 ? width : 1;
        });
        const total = widths.reduce((sum, width) => sum + width, 0);
        let cursor = 0;
        record.wipeSlices = widths.map(width => {
          const start = cursor / total;
          cursor += width;
          return { start, end: cursor / total };
        });
        const items = record.base.map((element, index) => {
          const rects = measurements.get(element) ?? [];
          if (rects.length === 0) return undefined;
          let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
          for (const rect of rects) {
            left = Math.min(left, rect.left);
            right = Math.max(right, rect.right);
            top = Math.min(top, rect.top);
            bottom = Math.max(bottom, rect.bottom);
          }
          return { index, left, right, top, bottom };
        }).filter(Boolean);
        const clusters = [];
        for (const entry of items) {
          let cluster;
          for (const candidate of clusters) {
            const overlap = Math.min(candidate.bottom, entry.bottom) - Math.max(candidate.top, entry.top);
            const minHeight = Math.min(candidate.bottom - candidate.top, entry.bottom - entry.top);
            if (minHeight > 0 && overlap > minHeight * 0.45) { cluster = candidate; break; }
          }
          if (cluster === undefined) {
            clusters.push({ left: entry.left, right: entry.right, top: entry.top, bottom: entry.bottom, entries: [entry] });
          } else {
            cluster.left = Math.min(cluster.left, entry.left);
            cluster.right = Math.max(cluster.right, entry.right);
            cluster.top = Math.min(cluster.top, entry.top);
            cluster.bottom = Math.max(cluster.bottom, entry.bottom);
            cluster.entries.push(entry);
          }
        }
        for (const cluster of clusters) {
          if (cluster.entries.length <= 1) continue;
          const cx = (cluster.left + cluster.right) / 2;
          const cy = (cluster.top + cluster.bottom) / 2;
          for (const entry of cluster.entries) {
            record.origins[entry.index] = (cx - entry.left) + 'px ' + (cy - entry.top) + 'px';
            record.originCoords[entry.index] = [cx - entry.left, cy - entry.top];
          }
        }
      }
    }
  }
  if (data.cueBox.continuity === 'joined') {
    setAttribute(cueUnion, 'fill', data.cueBox.background);
    setAttribute(cueUnion, 'stroke', data.cueBox.borderColor);
    setAttribute(cueUnion, 'stroke-width', String(data.cueBox.borderWidth));
    setAttribute(cueUnion, 'd', pathFor(baseRuns.values(), data.cueBox));
  } else setAttribute(cueUnion, 'd', '');
  setAttribute(activeUnion, 'fill', data.activeBox.background);
  setAttribute(activeUnion, 'stroke', data.activeBox.borderColor);
  setAttribute(activeUnion, 'stroke-width', String(data.activeBox.borderWidth));
  if (data.activeBox.mode !== 'off') {
    const trailRuns = [];
    for (const record of records) {
      record.currentPath = pathFor(record.base, data.activeBox);
      if (data.activeBox.continuity === 'joined' && data.activeBox.mode === 'trail') {
        trailRuns.push(...record.base);
        record.trailPath = pathFor(trailRuns, data.activeBox);
      }
      if (data.activeBox.continuity === 'isolated') {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        setAttribute(path, 'd', record.currentPath);
        setAttribute(path, 'fill', data.activeBox.background);
        setAttribute(path, 'stroke', data.activeBox.borderColor);
        setAttribute(path, 'stroke-width', String(data.activeBox.borderWidth));
        path.style.opacity = '0';
        isolatedBoxes.append(path);
        record.box = path;
      }
    }
  }
};
prepareBoxes();

const easeOut = value => 1 - Math.pow(1 - value, 3);
const easeOutBack = value => {
  const c1 = 1.3, c3 = c1 + 1;
  return 1 + c3 * Math.pow(value - 1, 3) + c1 * Math.pow(value - 1, 2);
};
const easeOutBounce = value => {
  let x = value; const n1 = 7.5625, d1 = 2.75;
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75;
  if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375;
  return n1 * (x -= 2.625 / d1) * x + 0.984375;
};
const easeOutElastic = value => value === 0 || value === 1 ? value
  : Math.pow(2, -10 * value) * Math.sin((value * 10 - 0.75) * (2 * Math.PI / 3)) + 1;
const neutral = { opacity: 1, transform: '', filter: '', clipPath: '' };
const oneShot = (kind, progress, startScale) => {
  const value = clamp(progress), eased = easeOut(value), distance = data.slideDistance;
  const state = (opacity, transform, filter, clipPath) => ({
    opacity, transform: transform || '', filter: filter || '', clipPath: clipPath || '',
  });
  const scale = (fallback, position) => {
    const from = startScale === undefined ? fallback : startScale;
    return 'scale(' + (from + (1 - from) * position) + ')';
  };
  const optionalScale = position => startScale === undefined ? '' : ' ' + scale(1, position);
  if (kind === 'none') return neutral;
  if (kind === 'fade') return state(eased, optionalScale(eased));
  if (kind === 'blur-in') return state(eased, scale(0.96, eased), 'blur(' + ((1 - eased) * 16) + 'px');
  if (kind === 'pop') return state(eased, scale(0.6, easeOutBack(value)));
  if (kind === 'scale') return state(eased, scale(0.2, eased));
  if (kind === 'spring') return state(eased, scale(0.72,
    value >= 1 ? 1 : 1 - Math.exp(-5 * value) * Math.cos(10 * value)));
  if (kind === 'bounce') return state(eased, scale(0, easeOutBounce(value)));
  if (kind === 'elastic') return state(eased, scale(0, easeOutElastic(value)));
  if (kind === 'stamp') return state(eased, scale(1.35, easeOutBack(value)));
  if (kind === 'tilt') return state(eased,
    'rotate(' + ((1 - eased) * -8) + 'deg) ' + scale(0.94, eased));
  if (kind === 'zoom-blur') return state(eased, scale(1.18, eased),
    'blur(' + ((1 - eased) * 18) + 'px)');
  if (kind === 'flip-x') return state(eased,
    'perspective(600px) rotateX(' + ((1 - eased) * 88) + 'deg) ' + scale(0.92, eased));
  if (kind === 'flip-y') return state(eased,
    'perspective(600px) rotateY(' + ((1 - eased) * -88) + 'deg) ' + scale(0.92, eased));
  if (kind === 'spin') return state(eased,
    'rotate(' + ((1 - eased) * -180) + 'deg) ' + scale(0.55, eased));
  if (kind === 'squash') return state(eased,
    'scaleX(' + (1.28 - 0.28 * easeOutBack(value)) + ') scaleY('
      + (0.48 + 0.52 * easeOutBack(value)) + ')' + optionalScale(eased));
  if (kind === 'stretch') return state(eased,
    'scaleX(' + (0.5 + 0.5 * easeOutBack(value)) + ') scaleY('
      + (1.35 - 0.35 * easeOutBack(value)) + ')' + optionalScale(eased));
  const hidden = (1 - eased) * 100;
  if (kind === 'wipe-left') return state(1, optionalScale(eased), '', 'inset(0 0 0 ' + hidden + '%)');
  if (kind === 'wipe-right') return state(1, optionalScale(eased), '', 'inset(0 ' + hidden + '% 0 0)');
  if (kind === 'wipe-up') return state(1, optionalScale(eased), '', 'inset(0 0 ' + hidden + '% 0)');
  if (kind === 'wipe-down') return state(1, optionalScale(eased), '', 'inset(' + hidden + '% 0 0 0)');
  const remaining = (1 - value) * distance;
  if (kind === 'slide-left') return state(eased, 'translateX(' + -remaining + 'px)' + optionalScale(eased));
  if (kind === 'slide-right') return state(eased, 'translateX(' + remaining + 'px)' + optionalScale(eased));
  if (kind === 'slide-up') return state(eased, 'translateY(' + -remaining + 'px)' + optionalScale(eased));
  return state(eased, 'translateY(' + remaining + 'px)' + optionalScale(eased));
};
const applyMotion = (element, states, origin = 'center') => {
  if (element === undefined) return;
  setStyle(element, 'opacity', String(states.reduce((amount, state) => amount * state.opacity, 1)));
  setStyle(element, 'transform', states.map(state => state.transform).filter(Boolean).join(' '));
  setStyle(element, 'filter', states.map(state => state.filter).filter(Boolean).join(' '));
  const clipped = [...states].reverse().find(state => state.clipPath);
  setStyle(element, 'clipPath', clipped?.clipPath || '');
  setStyle(element, 'transformOrigin', origin);
};

const loopAt = (localFrame, startFrame, activePaint) => {
  if (data.loop.kind === 'none') return neutral;
  const phase = 2 * Math.PI * ((localFrame - startFrame) % data.loop.periodFrames) / data.loop.periodFrames;
  const wave = Math.sin(phase), intensity = data.loop.intensity;
  if (data.loop.kind === 'shake') return { ...neutral,
    transform: 'translateX(' + (Math.sin(phase * 2) * 3 * intensity) + 'px)' };
  if (data.loop.kind === 'wobble') return { ...neutral,
    transform: 'rotate(' + (wave * 2.5 * intensity) + 'deg)' };
  if (data.loop.kind === 'breathe') return { ...neutral,
    transform: 'scale(' + (1 + wave * 0.035 * intensity) + ')' };
  if (data.loop.kind === 'float') return { ...neutral,
    transform: 'translateY(' + (wave * 3.2 * intensity) + 'px)' };
  if (data.loop.kind === 'pulse') return { ...neutral,
    transform: 'scale(' + (1 + (wave + 1) * 0.0375 * intensity) + ')' };
  if (data.loop.kind === 'flicker') return { ...neutral,
    opacity: Math.max(0.15, Math.min(1, 1 - (Math.sin(phase * 5) + 1) * 0.11 * intensity)) };
  const strength = (0.35 + 0.65 * (wave + 1) / 2) * intensity;
  const paint = activePaint ? data.loopPaint.active : data.loopPaint.base;
  const selected = paint.glow.opacity > 0 ? paint.glow : { color: paint.fill, opacity: 0.65, blur: 8 };
  return { ...neutral, filter: 'drop-shadow(0 0 ' + (selected.blur * strength) + 'px '
    + translucent(selected.color, selected.opacity) + ')' };
};

const captionEndFrame = records.reduce((end, record) => Math.max(end, record.endFrame), 0);
const activeBoxAt = (localFrame, startFrame, endFrame) => {
  const untilEnd = endFrame - localFrame;
  const sinceStart = localFrame - startFrame;
  if (data.activeBox.mode === 'off' || sinceStart < 0 || untilEnd <= 0) {
    return { active: false, motion: { ...neutral, opacity: 0, transform: 'scale(0.82)' } };
  }
  const duration = sinceStart + untilEnd;
  const enterFrames = data.activeBox.enter === 'none' ? 0 : Math.min(data.activeBox.transitionFrames, duration);
  const exitFrames = data.activeBox.exit === 'none' ? 0 : Math.min(data.activeBox.transitionFrames, duration);
  if (enterFrames > 0 && sinceStart < enterFrames) {
    return { active: true, motion: oneShot(data.activeBox.enter, sinceStart / enterFrames) };
  }
  if (exitFrames > 0 && untilEnd <= exitFrames) {
    return { active: true, motion: oneShot(data.activeBox.exit, untilEnd / exitFrames) };
  }
  return { active: true, motion: neutral };
};
const atomLifecycleAt = (record, localFrame) => {
  const duration = Math.max(0, record.endFrame - record.startFrame);
  const enterFrames = data.atom.enter === 'none' ? 0 : Math.min(data.atom.enterFrames, duration);
  const exitFrames = data.atom.exit === 'none' ? 0
    : Math.min(data.atom.exitFrames, Math.max(0, duration - enterFrames));
  const sinceStart = localFrame - record.startFrame;
  const untilEnd = record.endFrame - localFrame;
  const waits = data.atom.reveal === 'on-start' || data.atom.enter !== 'none';
  if (sinceStart < 0) return waits ? { ...neutral, opacity: 0 } : neutral;
  if (untilEnd <= 0 && data.atom.exit !== 'none') return oneShot(data.atom.exit, 0);
  if (enterFrames > 0 && sinceStart < enterFrames) return oneShot(data.atom.enter, sinceStart / enterFrames);
  if (exitFrames > 0 && untilEnd < exitFrames) return oneShot(data.atom.exit, untilEnd / exitFrames);
  return neutral;
};
const activeResponseAt = (record, localFrame) => {
  if (data.activeResponse.kind === 'none' || localFrame < record.startFrame
    || localFrame >= record.activationEndFrame) return neutral;
  if (data.activeResponse.kind === 'scale') {
    return { ...neutral, transform: 'scale(' + data.activeResponse.scale + ')' };
  }
  const frames = Math.min(data.activeResponse.frames,
    record.activationEndFrame - record.startFrame);
  const sinceStart = localFrame - record.startFrame;
  if (frames <= 0 || sinceStart > frames) return neutral;
  const progress = clamp(sinceStart / frames);
  if (data.activeResponse.kind === 'pop' || data.activeResponse.kind === 'spring') {
    const amplitude = data.activeResponse.scale - 1;
    const scale = data.activeResponse.kind === 'pop'
      ? 1 + amplitude * Math.sin(Math.PI * progress)
      : 1 + amplitude * Math.exp(-4 * progress) * Math.sin(12 * progress);
    return { ...neutral, transform: 'scale(' + scale + ')' };
  }
  return oneShot(data.activeResponse.kind, progress);
};
const activationAt = (record, localFrame, started, current, mode, wipe, slice) => {
  const active = mode === 'trail' ? started : mode === 'current' && current;
  if (!active) return { ...neutral, opacity: 0 };
  if (!wipe) return neutral;
  const endFrame = mode === 'current' ? record.activationEndFrame : record.endFrame;
  const span = endFrame - record.startFrame;
  const progress = span <= 0 ? 1 : clamp((localFrame - record.startFrame) / span);
  const start = slice === undefined ? 0 : slice.start;
  const end = slice === undefined ? 1 : slice.end;
  if (progress <= start) return { ...neutral, opacity: 0 };
  if (progress >= end) return neutral;
  const localProgress = clamp((progress - start) / Math.max(1e-6, end - start));
  const hidden = (1 - localProgress) * 100;
  return { ...neutral, clipPath: data.direction === 'rtl'
    ? 'inset(0 0 0 ' + hidden + '%)' : 'inset(0 ' + hidden + '% 0 0)' };
};
const revealGraphemes = (record, localFrame) => {
  if (record.graphemes.length === 0) return;
  const duration = record.endFrame - record.startFrame;
  let count = 0;
  while (count < record.graphemes.length
    && localFrame >= record.startFrame + duration * count / record.graphemes.length) count += 1;
  if (count === record.revealed) return;
  for (const [index, elements] of record.graphemes.entries()) {
    const visibility = index < count ? 'visible' : 'hidden';
    for (const element of elements) setStyle(element, 'visibility', visibility);
  }
  record.revealed = count;
};

let activePath = '';
const renderDom = sourceTime => {
  const source = rational(sourceTime);
  const localFrame = seconds(source) * fps;
  applyMotion(cue, [data.loop.target === 'cue' ? loopAt(localFrame, 0, false) : neutral]);

  let selectedPath = '';
  let selectedBoxMotion = neutral;
  for (const record of records) {
    const started = !before(source, record.start);
    const current = started && before(source, record.activationEnd);
    const lifecycle = atomLifecycleAt(record, localFrame);
    const response = current ? activeResponseAt(record, localFrame) : neutral;
    const atomLoop = data.loop.target === 'active-atom' && current
      ? loopAt(localFrame, record.startFrame, true) : neutral;
    const underline = activationAt(record, localFrame, started, current, data.activeUnderline.mode, false);
    const wipe = data.karaoke.transition === 'wipe';
    for (let runIndex = 0; runIndex < record.base.length; runIndex += 1) {
      const origin = record.origins[runIndex] || 'center';
      const karaoke = activationAt(record, localFrame, started, current, data.karaoke.mode, wipe, record.wipeSlices[runIndex]);
      applyMotion(record.base[runIndex], [lifecycle, response, atomLoop], origin);
      applyMotion(record.active[runIndex], [lifecycle, response, atomLoop, karaoke], origin);
      applyMotion(record.underline[runIndex], [lifecycle, response, atomLoop, underline], origin);
    }
    for (const space of record.underlineExtras) applyMotion(space, [lifecycle, underline]);
    revealGraphemes(record, localFrame);

    const box = data.activeBox.mode === 'current' && !current || !started
      ? { active: false, motion: { ...neutral, opacity: 0 } }
      : activeBoxAt(localFrame, record.startFrame,
        data.activeBox.mode === 'current' ? record.activationEndFrame : captionEndFrame);
    applyMotion(record.box, [box.motion]);
    if (data.activeBox.continuity === 'joined' && box.active) {
      selectedPath = data.activeBox.mode === 'trail' ? record.trailPath : record.currentPath;
      selectedBoxMotion = box.motion;
    }
  }
  if (data.activeBox.continuity !== 'joined' || data.activeBox.mode === 'off') selectedPath = '';
  if (selectedPath !== activePath) { setAttribute(activeUnion, 'd', selectedPath); activePath = selectedPath; }
  applyMotion(activeUnion.closest('svg'), [selectedBoxMotion]);
};

const gpuNeutral = { opacity: 1, tx: 0, ty: 0, sx: 1, sy: 1, rotateDeg: 0, clipInset: null, unsupported: false };
const gpuUnsupported = { ...gpuNeutral, unsupported: true };
const oneShotGpu = (kind, progress, startScale) => {
  const value = clamp(progress), eased = easeOut(value), distance = data.slideDistance;
  const sVal = (fallback, pos) => {
    const from = startScale === undefined ? fallback : startScale;
    return from + (1 - from) * pos;
  };
  const optS = pos => startScale === undefined ? 1 : sVal(1, pos);
  if (kind === 'none') return gpuNeutral;
  if (kind === 'blur-in' || kind === 'zoom-blur' || kind === 'flip-x' || kind === 'flip-y') return gpuUnsupported;
  if (kind === 'fade') { const s = optS(eased); return { ...gpuNeutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'pop') { const s = sVal(0.6, easeOutBack(value)); return { ...gpuNeutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'scale') { const s = sVal(0.2, eased); return { ...gpuNeutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'spring') {
    const s = sVal(0.72, value >= 1 ? 1 : 1 - Math.exp(-5 * value) * Math.cos(10 * value));
    return { ...gpuNeutral, opacity: eased, sx: s, sy: s };
  }
  if (kind === 'bounce') { const s = sVal(0, easeOutBounce(value)); return { ...gpuNeutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'elastic') { const s = sVal(0, easeOutElastic(value)); return { ...gpuNeutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'stamp') { const s = sVal(1.35, easeOutBack(value)); return { ...gpuNeutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'tilt') { const s = sVal(0.94, eased); return { ...gpuNeutral, opacity: eased, sx: s, sy: s, rotateDeg: (1 - eased) * -8 }; }
  if (kind === 'spin') { const s = sVal(0.55, eased); return { ...gpuNeutral, opacity: eased, sx: s, sy: s, rotateDeg: (1 - eased) * -180 }; }
  if (kind === 'squash') {
    const b = easeOutBack(value), s = optS(eased);
    return { ...gpuNeutral, opacity: eased, sx: (1.28 - 0.28 * b) * s, sy: (0.48 + 0.52 * b) * s };
  }
  if (kind === 'stretch') {
    const b = easeOutBack(value), s = optS(eased);
    return { ...gpuNeutral, opacity: eased, sx: (0.5 + 0.5 * b) * s, sy: (1.35 - 0.35 * b) * s };
  }
  const hidden = 1 - eased, s = optS(eased);
  if (kind === 'wipe-left') return { ...gpuNeutral, opacity: 1, sx: s, sy: s, clipInset: [0, 0, 0, hidden] };
  if (kind === 'wipe-right') return { ...gpuNeutral, opacity: 1, sx: s, sy: s, clipInset: [0, hidden, 0, 0] };
  if (kind === 'wipe-up') return { ...gpuNeutral, opacity: 1, sx: s, sy: s, clipInset: [0, 0, hidden, 0] };
  if (kind === 'wipe-down') return { ...gpuNeutral, opacity: 1, sx: s, sy: s, clipInset: [hidden, 0, 0, 0] };
  const remaining = (1 - value) * distance;
  if (kind === 'slide-left') return { ...gpuNeutral, opacity: eased, tx: -remaining, sx: s, sy: s };
  if (kind === 'slide-right') return { ...gpuNeutral, opacity: eased, tx: remaining, sx: s, sy: s };
  if (kind === 'slide-up') return { ...gpuNeutral, opacity: eased, ty: -remaining, sx: s, sy: s };
  return { ...gpuNeutral, opacity: eased, ty: remaining, sx: s, sy: s };
};
const loopGpuAt = (localFrame, startFrame) => {
  if (data.loop.kind === 'none') return gpuNeutral;
  if (data.loop.kind === 'glow-pulse') return gpuUnsupported;
  const phase = 2 * Math.PI * ((localFrame - startFrame) % data.loop.periodFrames) / data.loop.periodFrames;
  const wave = Math.sin(phase), intensity = data.loop.intensity;
  if (data.loop.kind === 'shake') return { ...gpuNeutral, tx: Math.sin(phase * 2) * 3 * intensity };
  if (data.loop.kind === 'wobble') return { ...gpuNeutral, rotateDeg: wave * 2.5 * intensity };
  if (data.loop.kind === 'breathe') { const s = 1 + wave * 0.035 * intensity; return { ...gpuNeutral, sx: s, sy: s }; }
  if (data.loop.kind === 'float') return { ...gpuNeutral, ty: wave * 3.2 * intensity };
  if (data.loop.kind === 'pulse') { const s = 1 + (wave + 1) * 0.0375 * intensity; return { ...gpuNeutral, sx: s, sy: s }; }
  return { ...gpuNeutral, opacity: Math.max(0.15, Math.min(1, 1 - (Math.sin(phase * 5) + 1) * 0.11 * intensity)) };
};
const activeBoxGpuAt = (localFrame, startFrame, endFrame) => {
  const untilEnd = endFrame - localFrame;
  const sinceStart = localFrame - startFrame;
  if (data.activeBox.mode === 'off' || sinceStart < 0 || untilEnd <= 0) {
    return { active: false, motion: { ...gpuNeutral, opacity: 0, sx: 0.82, sy: 0.82 } };
  }
  const duration = sinceStart + untilEnd;
  const enterFrames = data.activeBox.enter === 'none' ? 0 : Math.min(data.activeBox.transitionFrames, duration);
  const exitFrames = data.activeBox.exit === 'none' ? 0 : Math.min(data.activeBox.transitionFrames, duration);
  if (enterFrames > 0 && sinceStart < enterFrames) {
    return { active: true, motion: oneShotGpu(data.activeBox.enter, sinceStart / enterFrames) };
  }
  if (exitFrames > 0 && untilEnd <= exitFrames) {
    return { active: true, motion: oneShotGpu(data.activeBox.exit, untilEnd / exitFrames) };
  }
  return { active: true, motion: gpuNeutral };
};
const atomLifecycleGpuAt = (record, localFrame) => {
  const duration = Math.max(0, record.endFrame - record.startFrame);
  const enterFrames = data.atom.enter === 'none' ? 0 : Math.min(data.atom.enterFrames, duration);
  const exitFrames = data.atom.exit === 'none' ? 0
    : Math.min(data.atom.exitFrames, Math.max(0, duration - enterFrames));
  const sinceStart = localFrame - record.startFrame;
  const untilEnd = record.endFrame - localFrame;
  const waits = data.atom.reveal === 'on-start' || data.atom.enter !== 'none';
  if (sinceStart < 0) return waits ? { ...gpuNeutral, opacity: 0 } : gpuNeutral;
  if (untilEnd <= 0 && data.atom.exit !== 'none') return oneShotGpu(data.atom.exit, 0);
  if (enterFrames > 0 && sinceStart < enterFrames) return oneShotGpu(data.atom.enter, sinceStart / enterFrames);
  if (exitFrames > 0 && untilEnd < exitFrames) return oneShotGpu(data.atom.exit, untilEnd / exitFrames);
  return gpuNeutral;
};
const activeResponseGpuAt = (record, localFrame) => {
  if (data.activeResponse.kind === 'none' || localFrame < record.startFrame
    || localFrame >= record.activationEndFrame) return gpuNeutral;
  if (data.activeResponse.kind === 'scale') {
    const s = data.activeResponse.scale;
    return { ...gpuNeutral, sx: s, sy: s };
  }
  const frames = Math.min(data.activeResponse.frames, record.activationEndFrame - record.startFrame);
  const sinceStart = localFrame - record.startFrame;
  if (frames <= 0 || sinceStart > frames) return gpuNeutral;
  const progress = clamp(sinceStart / frames);
  if (data.activeResponse.kind === 'pop' || data.activeResponse.kind === 'spring') {
    const amplitude = data.activeResponse.scale - 1;
    const s = data.activeResponse.kind === 'pop'
      ? 1 + amplitude * Math.sin(Math.PI * progress)
      : 1 + amplitude * Math.exp(-4 * progress) * Math.sin(12 * progress);
    return { ...gpuNeutral, sx: s, sy: s };
  }
  return oneShotGpu(data.activeResponse.kind, progress);
};
const activationGpuAt = (record, localFrame, started, current, mode, wipe, slice) => {
  const active = mode === 'trail' ? started : mode === 'current' && current;
  if (!active) return { ...gpuNeutral, opacity: 0 };
  if (!wipe) return gpuNeutral;
  const endFrame = mode === 'current' ? record.activationEndFrame : record.endFrame;
  const span = endFrame - record.startFrame;
  const progress = span <= 0 ? 1 : clamp((localFrame - record.startFrame) / span);
  const start = slice === undefined ? 0 : slice.start;
  const end = slice === undefined ? 1 : slice.end;
  if (progress <= start) return { ...gpuNeutral, opacity: 0 };
  if (progress >= end) return gpuNeutral;
  const localProgress = clamp((progress - start) / Math.max(1e-6, end - start));
  const hidden = 1 - localProgress;
  return { ...gpuNeutral, clipInset: data.direction === 'rtl' ? [0, 0, 0, hidden] : [0, hidden, 0, 0] };
};
const composeGpu = states => {
  let opacity = 1, tx = 0, ty = 0, sx = 1, sy = 1, rotateDeg = 0, clipInset = null;
  for (const st of states) {
    if (st.unsupported) return null;
    opacity *= st.opacity;
    tx += st.tx;
    ty += st.ty;
    sx *= st.sx;
    sy *= st.sy;
    rotateDeg += st.rotateDeg;
    if (st.clipInset !== null) clipInset = st.clipInset;
  }
  return { opacity, tx, ty, sx, sy, rotateDeg, clipInset };
};

let cachedCaptionAtlas = null;
const buildAtlas = () => {
  if (data.atom.reveal === 'typewriter') return null;
  if (cachedCaptionAtlas !== null) return cachedCaptionAtlas;
  // Reset any fallback inline mutations on live DOM before measuring clean static layout.
  cue.style.transform = '';
  cue.style.opacity = '';
  cue.style.filter = '';
  for (const el of [...baseRuns.values(), ...activeRuns.values(), ...underlineRuns.values()]) {
    el.style.transform = '';
    el.style.filter = '';
    el.style.clipPath = '';
  }
  const measureTargets = [cue, ...baseRuns.values(), ...underlineRuns.values()];
  const rects = context.measureLocalRects(measureTargets);
  const cueRect = rects.get(cue) || { x: 0, y: 0, width: 1, height: 1 };
  const paintPad = data.paintPad || { left: 4, top: 4, right: 4, bottom: 4 };
  const cueBoxPad = data.cueBoxPad || { left: 0, top: 0, right: 0, bottom: 0 };
  const activeBoxPad = data.activeBoxPad || { left: 0, top: 0, right: 0, bottom: 0 };
  const items = [];
  const isolateChromeHide = (clone, hideCueBackdrop) => {
    const c = clone.querySelector('[data-caption-cue]');
    if (c) {
      c.style.transform = 'none';
      c.style.opacity = '1';
      c.style.filter = 'none';
      if (hideCueBackdrop) c.setAttribute('data-hypit-hide-cue-backdrop', '');
    }
    const cu = clone.querySelector('[data-caption-cue-union]');
    const au = clone.querySelector('[data-caption-active-union]');
    const ib = clone.querySelector('[data-caption-isolated-boxes]');
    const ts = clone.querySelector('[data-caption-text-stack]');
    return { c, cu, au, ib, ts };
  };

  if (data.cueVisible) {
    items.push({
      id: 'cue-box',
      rect: { x: cueRect.x, y: cueRect.y, width: cueRect.width, height: cueRect.height },
      pad: cueBoxPad,
      isolate(clone) {
        const { au, ib, ts } = isolateChromeHide(clone, false);
        if (au) au.style.display = 'none';
        if (ib) ib.style.display = 'none';
        if (ts) ts.style.visibility = 'hidden';
      },
    });
  }

  const activeBoxIds = new Map();
  if (data.activeBox.mode !== 'off') {
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (data.activeBox.continuity === 'isolated' && record.box) {
        let bbox;
        try { bbox = record.box.getBBox(); } catch { bbox = null; }
        if (bbox && bbox.width > 0 && bbox.height > 0) {
          const boxId = 'abox-' + i;
          activeBoxIds.set(i, boxId);
          items.push({
            id: boxId,
            rect: { x: cueRect.x + bbox.x, y: cueRect.y + bbox.y, width: bbox.width, height: bbox.height },
            pad: activeBoxPad,
            isolate(clone) {
              const { cu, au, ib, ts } = isolateChromeHide(clone, true);
              if (cu) cu.style.display = 'none';
              if (au) au.style.display = 'none';
              if (ts) ts.style.visibility = 'hidden';
              if (ib) {
                const paths = ib.querySelectorAll('path');
                for (let k = 0; k < paths.length; k += 1) {
                  const p = paths[k];
                  if (k === i) {
                    p.style.visibility = 'visible';
                    p.style.opacity = '1';
                    p.style.transform = 'none';
                    p.style.filter = 'none';
                    p.style.clipPath = 'none';
                  } else {
                    p.style.display = 'none';
                  }
                }
              }
            },
          });
        }
      } else if (data.activeBox.continuity === 'joined') {
        const pathStr = data.activeBox.mode === 'trail' ? record.trailPath : record.currentPath;
        if (pathStr) {
          const boxId = 'abox-' + i;
          activeBoxIds.set(i, boxId);
          items.push({
            id: boxId,
            rect: { x: cueRect.x, y: cueRect.y, width: cueRect.width, height: cueRect.height },
            pad: activeBoxPad,
            isolate(clone) {
              const { cu, au, ib, ts } = isolateChromeHide(clone, true);
              if (cu) cu.style.display = 'none';
              if (ib) ib.style.display = 'none';
              if (ts) ts.style.visibility = 'hidden';
              if (au) {
                au.style.opacity = '1';
                au.style.transform = 'none';
                const p = au.querySelector('path');
                if (p) p.setAttribute('d', pathStr);
              }
            },
          });
        }
      }
    }
  }

  const isolateSingleTextNode = (clone, layerName, targetNodeId) => {
    const { cu, au, ib } = isolateChromeHide(clone, true);
    if (cu) cu.style.display = 'none';
    if (au) au.style.display = 'none';
    if (ib) ib.style.display = 'none';
    for (const layerEl of clone.querySelectorAll('[data-caption-text-layer]')) {
      const name = layerEl.getAttribute('data-caption-text-layer');
      if (name !== layerName) {
        layerEl.style.display = 'none';
        continue;
      }
      layerEl.style.visibility = 'hidden';
      for (const nodeEl of layerEl.querySelectorAll('[data-hypit-text-node]')) {
        if (nodeEl.getAttribute('data-hypit-text-node') === targetNodeId) {
          nodeEl.style.visibility = 'visible';
          nodeEl.style.opacity = '1';
          nodeEl.style.transform = 'none';
          nodeEl.style.filter = 'none';
          nodeEl.style.clipPath = 'none';
        } else {
          nodeEl.style.visibility = 'hidden';
        }
      }
    }
  };

  const claimedBaseIds = new Set();
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    for (let j = 0; j < record.base.length; j += 1) {
      const nodeId = record.runIds[j];
      claimedBaseIds.add(nodeId);
      const r = rects.get(record.base[j]);
      if (!r || r.width <= 0 || r.height <= 0) continue;
      items.push({
        id: 'base-' + i + '-' + j,
        rect: r,
        pad: paintPad,
        isolate(clone) { isolateSingleTextNode(clone, 'base', nodeId); },
      });
      if (data.karaoke.mode !== 'off' && record.active[j]) {
        items.push({
          id: 'act-' + i + '-' + j,
          rect: r,
          pad: paintPad,
          isolate(clone) { isolateSingleTextNode(clone, 'active', nodeId); },
        });
      }
      if (data.activeUnderline.mode !== 'off' && record.underline[j]) {
        items.push({
          id: 'und-' + i + '-' + j,
          rect: r,
          pad: paintPad,
          isolate(clone) { isolateSingleTextNode(clone, 'active-underline', nodeId); },
        });
      }
    }
    if (data.activeUnderline.mode !== 'off') {
      for (let k = 0; k < record.underlineExtras.length; k += 1) {
        const spEl = record.underlineExtras[k];
        const spId = spEl.getAttribute('data-hypit-text-node');
        const r = rects.get(spEl);
        if (!spId || !r || r.width <= 0 || r.height <= 0) continue;
        items.push({
          id: 'undsp-' + i + '-' + k,
          rect: r,
          pad: paintPad,
          isolate(clone) { isolateSingleTextNode(clone, 'active-underline', spId); },
        });
      }
    }
  }

  const staticBaseIds = new Set([...baseRuns.keys()].filter(id => !claimedBaseIds.has(id)));
  if (staticBaseIds.size > 0) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of staticBaseIds) {
      const r = rects.get(baseRuns.get(id));
      if (!r || r.width <= 0 || r.height <= 0) continue;
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.width > maxX) maxX = r.x + r.width;
      if (r.y + r.height > maxY) maxY = r.y + r.height;
    }
    if (Number.isFinite(minX)) {
      items.push({
        id: 'static-base',
        rect: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
        pad: paintPad,
        isolate(clone) {
          const { cu, au, ib } = isolateChromeHide(clone, true);
          if (cu) cu.style.display = 'none';
          if (au) au.style.display = 'none';
          if (ib) ib.style.display = 'none';
          for (const layerEl of clone.querySelectorAll('[data-caption-text-layer]')) {
            if (layerEl.getAttribute('data-caption-text-layer') !== 'base') {
              layerEl.style.display = 'none';
              continue;
            }
            for (const nodeEl of layerEl.querySelectorAll('[data-hypit-text-node]')) {
              nodeEl.style.visibility = staticBaseIds.has(nodeEl.getAttribute('data-hypit-text-node')) ? 'visible' : 'hidden';
            }
          }
        },
      });
    }
  }

  cachedCaptionAtlas = {
    key: 'caption-fine-v1:' + items.length,
    items,
    cueRect,
    activeBoxIds,
    hasStaticBase: items.some(entry => entry.id === 'static-base'),
  };
  return cachedCaptionAtlas;
};

const drawSprites = sourceTime => {
  const atlas = buildAtlas();
  if (!atlas || atlas.items.length === 0) return null;
  const source = rational(sourceTime);
  const localFrame = seconds(source) * fps;
  const cueLoop = data.loop.target === 'cue' ? loopGpuAt(localFrame, 0) : gpuNeutral;
  if (cueLoop.unsupported) return null;

  const boxSprites = [];
  const baseSprites = [];
  const activeSprites = [];
  const underlineSprites = [];
  let joinedBoxId = null;
  let joinedBoxMotion = gpuNeutral;
  const wipe = data.karaoke.transition === 'wipe';

  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const started = !before(source, record.start);
    const current = started && before(source, record.activationEnd);
    const lifecycle = atomLifecycleGpuAt(record, localFrame);
    const response = current ? activeResponseGpuAt(record, localFrame) : gpuNeutral;
    const atomLoop = data.loop.target === 'active-atom' && current
      ? loopGpuAt(localFrame, record.startFrame) : gpuNeutral;
    const underline = activationGpuAt(record, localFrame, started, current, data.activeUnderline.mode, false);

    for (let j = 0; j < record.base.length; j += 1) {
      const origin = record.originCoords[j];
      const baseM = composeGpu([lifecycle, response, atomLoop]);
      if (baseM === null) return null;
      if (baseM.opacity > 1e-5) {
        baseSprites.push({
          id: 'base-' + i + '-' + j,
          opacity: baseM.opacity,
          tx: baseM.tx, ty: baseM.ty, sx: baseM.sx, sy: baseM.sy, rotateDeg: baseM.rotateDeg,
          ...(origin ? { originX: origin[0], originY: origin[1] } : {}),
          ...(baseM.clipInset ? { clipInset: baseM.clipInset } : {}),
        });
      }
      if (data.karaoke.mode !== 'off') {
        const karaoke = activationGpuAt(record, localFrame, started, current, data.karaoke.mode, wipe, record.wipeSlices[j]);
        const actM = composeGpu([lifecycle, response, atomLoop, karaoke]);
        if (actM === null) return null;
        if (actM.opacity > 1e-5) {
          activeSprites.push({
            id: 'act-' + i + '-' + j,
            opacity: actM.opacity,
            tx: actM.tx, ty: actM.ty, sx: actM.sx, sy: actM.sy, rotateDeg: actM.rotateDeg,
            ...(origin ? { originX: origin[0], originY: origin[1] } : {}),
            ...(actM.clipInset ? { clipInset: actM.clipInset } : {}),
          });
        }
      }
      if (data.activeUnderline.mode !== 'off') {
        const undM = composeGpu([lifecycle, response, atomLoop, underline]);
        if (undM === null) return null;
        if (undM.opacity > 1e-5) {
          underlineSprites.push({
            id: 'und-' + i + '-' + j,
            opacity: undM.opacity,
            tx: undM.tx, ty: undM.ty, sx: undM.sx, sy: undM.sy, rotateDeg: undM.rotateDeg,
            ...(origin ? { originX: origin[0], originY: origin[1] } : {}),
            ...(undM.clipInset ? { clipInset: undM.clipInset } : {}),
          });
        }
      }
    }
    if (data.activeUnderline.mode !== 'off' && record.underlineExtras.length > 0) {
      const spM = composeGpu([lifecycle, underline]);
      if (spM === null) return null;
      if (spM.opacity > 1e-5) {
        for (let k = 0; k < record.underlineExtras.length; k += 1) {
          underlineSprites.push({
            id: 'undsp-' + i + '-' + k,
            opacity: spM.opacity,
            tx: spM.tx, ty: spM.ty, sx: spM.sx, sy: spM.sy, rotateDeg: spM.rotateDeg,
            ...(spM.clipInset ? { clipInset: spM.clipInset } : {}),
          });
        }
      }
    }

    if (data.activeBox.mode !== 'off') {
      const box = (data.activeBox.mode === 'current' && !current) || !started
        ? { active: false, motion: { ...gpuNeutral, opacity: 0 } }
        : activeBoxGpuAt(localFrame, record.startFrame,
          data.activeBox.mode === 'current' ? record.activationEndFrame : captionEndFrame);
      if (box.motion.unsupported) return null;
      const boxId = atlas.activeBoxIds.get(i);
      if (boxId !== undefined) {
        if (data.activeBox.continuity === 'isolated') {
          if (box.motion.opacity > 1e-5) {
            boxSprites.push({
              id: boxId,
              opacity: box.motion.opacity,
              tx: box.motion.tx, ty: box.motion.ty, sx: box.motion.sx, sy: box.motion.sy,
              rotateDeg: box.motion.rotateDeg,
              ...(box.motion.clipInset ? { clipInset: box.motion.clipInset } : {}),
            });
          }
        } else if (box.active) {
          joinedBoxId = boxId;
          joinedBoxMotion = box.motion;
        }
      }
    }
  }

  if (joinedBoxId !== null && joinedBoxMotion.opacity > 1e-5) {
    boxSprites.push({
      id: joinedBoxId,
      opacity: joinedBoxMotion.opacity,
      tx: joinedBoxMotion.tx, ty: joinedBoxMotion.ty, sx: joinedBoxMotion.sx, sy: joinedBoxMotion.sy,
      rotateDeg: joinedBoxMotion.rotateDeg,
      ...(joinedBoxMotion.clipInset ? { clipInset: joinedBoxMotion.clipInset } : {}),
    });
  }

  const sprites = [];
  if (data.cueVisible) sprites.push({ id: 'cue-box', opacity: 1 });
  sprites.push(...boxSprites);
  if (atlas.hasStaticBase) sprites.push({ id: 'static-base', opacity: 1 });
  sprites.push(...baseSprites, ...activeSprites, ...underlineSprites);

  return {
    sprites,
    opacity: cueLoop.opacity,
    transform: {
      tx: cueLoop.tx, ty: cueLoop.ty, sx: cueLoop.sx, sy: cueLoop.sy, rotateDeg: cueLoop.rotateDeg,
      originX: atlas.cueRect.x + atlas.cueRect.width / 2,
      originY: atlas.cueRect.y + atlas.cueRect.height / 2,
    },
  };
};

return { render: renderDom, atlas: buildAtlas, draw: drawSprites };
`;
