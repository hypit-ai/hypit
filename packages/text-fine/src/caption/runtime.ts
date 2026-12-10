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
    base, active, underline, underlineExtras,
    origins: base.map(() => 'center'),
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
return sourceTime => {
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
`;
