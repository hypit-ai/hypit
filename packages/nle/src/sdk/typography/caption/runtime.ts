import { PICTURE_GAUSSIAN_BLUR } from "@hypit/picture-program";

const CAP_CSS_BLUR_SUPPORT_RATIO = PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier;
const CAP_SHADOW_BLUR_SUPPORT_RATIO = PICTURE_GAUSSIAN_BLUR.sigmaRatio * PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier;

/**
 * Worker-native OffscreenCanvas 2D execution for the Fine Caption component.
 *
 * Implements GPU Sprite Atlas fast path (`atlas()` + `draw()`) for all affine/clip/opacity motions
 * and full OffscreenCanvas 2D fallback (`render()`) for blur-in, zoom-blur, flip-x/y, glow-pulse,
 * and typewriter grapheme reveal.
 */
export const captionFineCanvasRuntime = `const _CAP_CSS_BLUR_SUPPORT = ${CAP_CSS_BLUR_SUPPORT_RATIO};\nconst _CAP_SHADOW_BLUR_SUPPORT = ${CAP_SHADOW_BLUR_SUPPORT_RATIO};\n` + String.raw`
const ctx = canvas.getContext('2d');
const _tfCapScratch = new OffscreenCanvas(1, 1);
const _tfCapScratchCtx = _tfCapScratch.getContext('2d');
const _tfCapBlurScratch = new OffscreenCanvas(1, 1);
const _tfCapBlurScratchCtx = _tfCapBlurScratch.getContext('2d');
const rational = value => [BigInt(value.ticks) * BigInt(value.timeBase.numerator), BigInt(value.timeBase.denominator)];
const seconds = value => {
  const [n, d] = value;
  if (n === 0n) return 0;
  const neg = n < 0n;
  const an = neg ? -n : n;
  if (an <= 9007199254740991n && d <= 9007199254740991n) {
    const r = Number(an) / Number(d);
    return neg ? -r : r;
  }
  const q = an / d;
  const rem = an % d;
  const frac = Number((rem * 1_000_000_000_000n) / d) / 1_000_000_000_000;
  const r = Number(q) + frac;
  return neg ? -r : r;
};
const before = (left, right) => left[0] * right[1] < right[0] * left[1];
const fps = data.motionRate.numerator / data.motionRate.denominator;
const clamp = value => Math.max(0, Math.min(1, value));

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

const segmenter = data.atom.reveal === 'typewriter'
  ? new Intl.Segmenter(data.language || 'und', { granularity: 'grapheme' }) : undefined;

const neutral = { opacity: 1, tx: 0, ty: 0, sx: 1, sy: 1, rotateDeg: 0, flipXDeg: 0, flipYDeg: 0, blur: 0, glow: null, clipInset: null, unsupported: false };
const oneShotEval = (kind, progress, startScale, forGpu) => {
  const value = clamp(progress), eased = easeOut(value), distance = data.slideDistance;
  const sVal = (fallback, pos) => {
    const from = startScale === undefined ? fallback : startScale;
    return from + (1 - from) * pos;
  };
  const optS = pos => startScale === undefined ? 1 : sVal(1, pos);
  if (kind === 'none') return neutral;
  if (kind === 'blur-in') {
    if (forGpu) return { ...neutral, unsupported: true };
    const s = sVal(0.96, eased);
    return { ...neutral, opacity: eased, sx: s, sy: s, blur: (1 - eased) * 16 };
  }
  if (kind === 'zoom-blur') {
    if (forGpu) return { ...neutral, unsupported: true };
    const s = sVal(1.18, eased);
    return { ...neutral, opacity: eased, sx: s, sy: s, blur: (1 - eased) * 18 };
  }
  if (kind === 'flip-x') {
    if (forGpu) return { ...neutral, unsupported: true };
    const s = sVal(0.92, eased);
    return { ...neutral, opacity: eased, sx: s, sy: s, flipXDeg: (1 - eased) * 88 };
  }
  if (kind === 'flip-y') {
    if (forGpu) return { ...neutral, unsupported: true };
    const s = sVal(0.92, eased);
    return { ...neutral, opacity: eased, sx: s, sy: s, flipYDeg: (1 - eased) * -88 };
  }
  if (kind === 'fade') { const s = optS(eased); return { ...neutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'pop') { const s = sVal(0.6, easeOutBack(value)); return { ...neutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'scale') { const s = sVal(0.2, eased); return { ...neutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'spring') {
    const s = sVal(0.72, value >= 1 ? 1 : 1 - Math.exp(-5 * value) * Math.cos(10 * value));
    return { ...neutral, opacity: eased, sx: s, sy: s };
  }
  if (kind === 'bounce') { const s = sVal(0, easeOutBounce(value)); return { ...neutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'elastic') { const s = sVal(0, easeOutElastic(value)); return { ...neutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'stamp') { const s = sVal(1.35, easeOutBack(value)); return { ...neutral, opacity: eased, sx: s, sy: s }; }
  if (kind === 'tilt') { const s = sVal(0.94, eased); return { ...neutral, opacity: eased, sx: s, sy: s, rotateDeg: (1 - eased) * -8 }; }
  if (kind === 'spin') { const s = sVal(0.55, eased); return { ...neutral, opacity: eased, sx: s, sy: s, rotateDeg: (1 - eased) * -180 }; }
  if (kind === 'squash') {
    const b = easeOutBack(value), s = optS(eased);
    return { ...neutral, opacity: eased, sx: (1.28 - 0.28 * b) * s, sy: (0.48 + 0.52 * b) * s };
  }
  if (kind === 'stretch') {
    const b = easeOutBack(value), s = optS(eased);
    return { ...neutral, opacity: eased, sx: (0.5 + 0.5 * b) * s, sy: (1.35 - 0.35 * b) * s };
  }
  const hidden = 1 - eased, s = optS(eased);
  if (kind === 'wipe-left') return { ...neutral, opacity: 1, sx: s, sy: s, clipInset: [0, 0, 0, hidden] };
  if (kind === 'wipe-right') return { ...neutral, opacity: 1, sx: s, sy: s, clipInset: [0, hidden, 0, 0] };
  if (kind === 'wipe-up') return { ...neutral, opacity: 1, sx: s, sy: s, clipInset: [0, 0, hidden, 0] };
  if (kind === 'wipe-down') return { ...neutral, opacity: 1, sx: s, sy: s, clipInset: [hidden, 0, 0, 0] };
  const remaining = (1 - value) * distance;
  if (kind === 'slide-left') return { ...neutral, opacity: eased, tx: -remaining, sx: s, sy: s };
  if (kind === 'slide-right') return { ...neutral, opacity: eased, tx: remaining, sx: s, sy: s };
  if (kind === 'slide-up') return { ...neutral, opacity: eased, ty: -remaining, sx: s, sy: s };
  return { ...neutral, opacity: eased, ty: remaining, sx: s, sy: s };
};

const loopEval = (localFrame, startFrame, activePaint, forGpu) => {
  if (data.loop.kind === 'none') return neutral;
  if (data.loop.kind === 'glow-pulse') {
    if (forGpu) return { ...neutral, unsupported: true };
    const phase = 2 * Math.PI * ((localFrame - startFrame) % data.loop.periodFrames) / data.loop.periodFrames;
    const wave = Math.sin(phase), intensity = data.loop.intensity;
    const strength = (0.35 + 0.65 * (wave + 1) / 2) * intensity;
    const paint = activePaint ? data.loopPaint.active : data.loopPaint.base;
    const selected = paint.glow.opacity > 0 ? paint.glow : { color: paint.fill, opacity: 0.65, blur: 8 };
    return { ...neutral, glow: { color: tfColorWithAlpha(selected.color, selected.opacity), blur: selected.blur * strength } };
  }
  const phase = 2 * Math.PI * ((localFrame - startFrame) % data.loop.periodFrames) / data.loop.periodFrames;
  const wave = Math.sin(phase), intensity = data.loop.intensity;
  if (data.loop.kind === 'shake') return { ...neutral, tx: Math.sin(phase * 2) * 3 * intensity };
  if (data.loop.kind === 'wobble') return { ...neutral, rotateDeg: wave * 2.5 * intensity };
  if (data.loop.kind === 'breathe') { const s = 1 + wave * 0.035 * intensity; return { ...neutral, sx: s, sy: s }; }
  if (data.loop.kind === 'float') return { ...neutral, ty: wave * 3.2 * intensity };
  if (data.loop.kind === 'pulse') { const s = 1 + (wave + 1) * 0.0375 * intensity; return { ...neutral, sx: s, sy: s }; }
  return { ...neutral, opacity: Math.max(0.15, Math.min(1, 1 - (Math.sin(phase * 5) + 1) * 0.11 * intensity)) };
};

const composeStates = states => {
  let opacity = 1, tx = 0, ty = 0, sx = 1, sy = 1, rotateDeg = 0, flipXDeg = 0, flipYDeg = 0, blur = 0, glow = null, clipInset = null;
  for (const st of states) {
    if (!st) continue;
    if (st.unsupported) return null;
    opacity *= st.opacity;
    tx += st.tx; ty += st.ty;
    sx *= st.sx; sy *= st.sy;
    rotateDeg += st.rotateDeg;
    flipXDeg += st.flipXDeg || 0;
    flipYDeg += st.flipYDeg || 0;
    blur += st.blur || 0;
    if (st.glow) glow = st.glow;
    if (st.clipInset !== null) {
      clipInset = clipInset === null
        ? st.clipInset
        : [
            Math.max(clipInset[0], st.clipInset[0]),
            Math.max(clipInset[1], st.clipInset[1]),
            Math.max(clipInset[2], st.clipInset[2]),
            Math.max(clipInset[3], st.clipInset[3]),
          ];
    }
  }
  if (clipInset !== null && (clipInset[0] + clipInset[2] >= 1 - 1e-6 || clipInset[1] + clipInset[3] >= 1 - 1e-6)) {
    opacity = 0;
  }
  return { opacity, tx, ty, sx, sy, rotateDeg, flipXDeg, flipYDeg, blur, glow, clipInset };
};

const baseSuppressForKaraoke = km => {
  if (!km || km.opacity <= 1e-5) return neutral;
  if (km.clipInset === null) return km.opacity >= 0.999 ? { ...neutral, opacity: 0 } : neutral;
  const [ct, cr, cb, cl] = km.clipInset;
  if (cr > 1e-6 && cl <= 1e-6) return { ...neutral, clipInset: [ct, 0, cb, 1 - cr] };
  if (cl > 1e-6 && cr <= 1e-6) return { ...neutral, clipInset: [ct, 1 - cl, cb, 0] };
  return neutral;
};

let cachedState = null;
const ensureState = () => {
  if (cachedState !== null) return cachedState;
  const layout = tfLayoutLines(_tfScratchACtx, data.runs, data.textAlign, data.typography);
  const fit = tfFitRect(layout.contentW, layout.contentH, data.frame, true);
  const placedById = new Map(layout.placed.map(p => [p.run.id, p]));
  const boxOf = p => ({ x: p.x, y: p.boxY ?? p.y, width: p.width, height: p.boxHeight ?? p.height });
  const rectOf = p => {
    const top = p.boxY ?? p.y;
    const height = p.boxHeight ?? p.height;
    return { left: p.x, right: p.x + p.width, top, bottom: top + height };
  };
  const unionBounds = rects => {
    if (rects.length === 0) return null;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const r of rects) {
      if (r.left < left) left = r.left;
      if (r.top < top) top = r.top;
      if (r.right > right) right = r.right;
      if (r.bottom > bottom) bottom = r.bottom;
    }
    return Number.isFinite(left) && right > left && bottom > top
      ? { x: left, y: top, width: right - left, height: bottom - top } : null;
  };
  const pathAndBounds = (placedList, boxSpec) => {
    const uRects = tfLineUnionRectangles(placedList.map(rectOf), boxSpec.paddingX, boxSpec.paddingY, boxSpec.borderWidth);
    return { path: tfLineUnionOutline(uRects, boxSpec.borderRadius), bounds: unionBounds(uRects) };
  };

  const records = data.timed.map(({ timing, runs, underlineSpaces = [] }, index, timed) => {
    const start = rational(timing.start);
    const end = rational(timing.end);
    const next = timed[index + 1];
    const handoff = next === undefined ? end : rational(next.timing.start);
    const activationEnd = before(end, handoff) ? end : handoff;
    const base = runs.map(({ id }) => placedById.get(id)).filter(Boolean);
    const underlineExtras = underlineSpaces.map(id => placedById.get(id)).filter(Boolean);
    const widths = base.map(p => p.width > 0 ? p.width : 1);
    const totalW = widths.reduce((s, w) => s + w, 0) || 1;
    let cursor = 0;
    const wipeSlices = widths.map(w => {
      const s0 = cursor / totalW; cursor += w; return { start: s0, end: cursor / totalW };
    });
    const originCoords = base.map(() => null);
    if (base.length > 1) {
      const clusters = [];
      for (let idx = 0; idx < base.length; idx += 1) {
        const p = base[idx];
        const b = boxOf(p);
        const entry = { index: idx, left: b.x, right: b.x + b.width, top: b.y, bottom: b.y + b.height };
        let cluster;
        for (const cand of clusters) {
          const overlap = Math.min(cand.bottom, entry.bottom) - Math.max(cand.top, entry.top);
          const minH = Math.min(cand.bottom - cand.top, entry.bottom - entry.top);
          if (minH > 0 && overlap > minH * 0.45) { cluster = cand; break; }
        }
        if (cluster === undefined) clusters.push({ left: entry.left, right: entry.right, top: entry.top, bottom: entry.bottom, entries: [entry] });
        else {
          cluster.left = Math.min(cluster.left, entry.left);
          cluster.right = Math.max(cluster.right, entry.right);
          cluster.top = Math.min(cluster.top, entry.top);
          cluster.bottom = Math.max(cluster.bottom, entry.bottom);
          cluster.entries.push(entry);
        }
      }
      for (const cl of clusters) {
        if (cl.entries.length <= 1) continue;
        const cx = (cl.left + cl.right) * 0.5, cy = (cl.top + cl.bottom) * 0.5;
        for (const e of cl.entries) originCoords[e.index] = [cx - e.left, cy - e.top];
      }
    }
    const runGraphemes = segmenter ? base.map(p => [...segmenter.segment(p.text)].map(s => s.segment)) : null;
    const runPrefixFracs = runGraphemes ? base.map((p, idx) => {
      const gs = runGraphemes[idx];
      const invW = p.width > 1e-3 ? 1 / p.width : 0;
      const fracs = [0];
      for (let k = 1; k < gs.length; k += 1) {
        const prefixW = tfMeasureMetrics(_tfScratchACtx, gs.slice(0, k).join(''), p.run.typography, p.run.inlineAdvancePx).width;
        fracs.push(clamp(prefixW * invW));
      }
      fracs.push(1);
      return fracs;
    }) : null;
    const totalGraphemes = runGraphemes ? runGraphemes.reduce((s, arr) => s + arr.length, 0) : 0;
    return {
      start, end, activationEnd,
      startFrame: seconds(start) * fps,
      endFrame: seconds(end) * fps,
      activationEndFrame: seconds(activationEnd) * fps,
      base, underlineExtras, wipeSlices, originCoords,
      runGraphemes, runPrefixFracs, totalGraphemes,
      currentPath: '', currentBounds: null,
      trailPath: '', trailBounds: null,
    };
  });

  let captionEnd = [0n, 1n];
  for (const r of records) {
    if (before(captionEnd, r.end)) captionEnd = r.end;
  }
  const captionEndFrame = records.reduce((m, r) => Math.max(m, r.endFrame), 0);
  const allBaseRuns = layout.placed.filter(p => p.run.id.startsWith('caption-run-'));
  const visualCueRect = unionBounds(allBaseRuns.map(rectOf)) || { x: 0, y: 0, width: layout.contentW, height: layout.contentH };
  let cuePath = '';
  let cueBounds = visualCueRect;
  if (data.cueVisible) {
    if (data.cueBox.continuity === 'joined') {
      const pb = pathAndBounds(allBaseRuns, data.cueBox);
      cuePath = pb.path;
      if (pb.bounds) cueBounds = pb.bounds;
    } else {
      const b = data.cueBox;
      const bw = b.borderWidth * 0.5;
      const rect = {
        left: visualCueRect.x - b.paddingX - bw,
        right: visualCueRect.x + visualCueRect.width + b.paddingX + bw,
        top: visualCueRect.y - b.paddingY - bw,
        bottom: visualCueRect.y + visualCueRect.height + b.paddingY + bw,
      };
      cuePath = tfLineUnionOutline([rect], b.borderRadius);
      cueBounds = { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top };
    }
  }
  if (data.activeBox.mode !== 'off') {
    const trailRuns = [];
    for (const rec of records) {
      const cur = pathAndBounds(rec.base, data.activeBox);
      rec.currentPath = cur.path;
      rec.currentBounds = cur.bounds;
      if (data.activeBox.continuity === 'joined' && data.activeBox.mode === 'trail') {
        trailRuns.push(...rec.base);
        const tr = pathAndBounds(trailRuns, data.activeBox);
        rec.trailPath = tr.path;
        rec.trailBounds = tr.bounds;
      }
    }
  }

  const claimedIds = new Set();
  for (const rec of records) for (const p of rec.base) claimedIds.add(p.run.id);
  const staticBase = allBaseRuns.filter(p => !claimedIds.has(p.run.id));

  cachedState = {
    layout, fit, records, captionEnd, captionEndFrame, boxOf,
    cuePath, cueBounds, staticBase,
    cueRect: visualCueRect,
  };
  return cachedState;
};

const activeBoxAt = (st, source, localFrame, startRat, endRat, startFrame, endFrame, forGpu) => {
  if (data.activeBox.mode === 'off' || before(source, startRat) || !before(source, endRat)) {
    return { active: false, motion: { ...neutral, opacity: 0, sx: 0.82, sy: 0.82 } };
  }
  const sinceStart = Math.max(0, localFrame - startFrame);
  const untilEnd = Math.max(0, endFrame - localFrame);
  const duration = Math.max(0, endFrame - startFrame);
  const enterFrames = data.activeBox.enter === 'none' ? 0 : Math.min(data.activeBox.transitionFrames, duration);
  const exitFrames = data.activeBox.exit === 'none' ? 0 : Math.min(data.activeBox.transitionFrames, duration);
  if (enterFrames > 0 && sinceStart < enterFrames) {
    return { active: true, motion: oneShotEval(data.activeBox.enter, sinceStart / enterFrames, undefined, forGpu) };
  }
  if (exitFrames > 0 && untilEnd <= exitFrames) {
    return { active: true, motion: oneShotEval(data.activeBox.exit, untilEnd / exitFrames, undefined, forGpu) };
  }
  return { active: true, motion: neutral };
};

const atomLifecycleAt = (rec, source, localFrame, forGpu) => {
  const duration = Math.max(0, rec.endFrame - rec.startFrame);
  const enterFrames = data.atom.enter === 'none' ? 0 : Math.min(data.atom.enterFrames, duration);
  const exitFrames = data.atom.exit === 'none' ? 0 : Math.min(data.atom.exitFrames, Math.max(0, duration - enterFrames));
  const waits = data.atom.reveal === 'on-start' || data.atom.enter !== 'none';
  if (before(source, rec.start)) return waits ? { ...neutral, opacity: 0 } : neutral;
  if (!before(source, rec.end) && data.atom.exit !== 'none') return oneShotEval(data.atom.exit, 0, undefined, forGpu);
  const sinceStart = Math.max(0, localFrame - rec.startFrame);
  const untilEnd = Math.max(0, rec.endFrame - localFrame);
  if (enterFrames > 0 && sinceStart < enterFrames) return oneShotEval(data.atom.enter, sinceStart / enterFrames, undefined, forGpu);
  if (exitFrames > 0 && untilEnd < exitFrames) return oneShotEval(data.atom.exit, untilEnd / exitFrames, undefined, forGpu);
  return neutral;
};

const activeResponseAt = (rec, source, localFrame, forGpu) => {
  if (data.activeResponse.kind === 'none' || before(source, rec.start) || !before(source, rec.activationEnd)) return neutral;
  if (data.activeResponse.kind === 'scale') {
    const s = data.activeResponse.scale;
    return { ...neutral, sx: s, sy: s };
  }
  const frames = Math.min(data.activeResponse.frames, rec.activationEndFrame - rec.startFrame);
  const sinceStart = Math.max(0, localFrame - rec.startFrame);
  if (frames <= 0 || sinceStart > frames) return neutral;
  const progress = clamp(sinceStart / frames);
  if (data.activeResponse.kind === 'pop' || data.activeResponse.kind === 'spring') {
    const amplitude = data.activeResponse.scale - 1;
    const s = data.activeResponse.kind === 'pop'
      ? 1 + amplitude * Math.sin(Math.PI * progress)
      : 1 + amplitude * Math.exp(-4 * progress) * Math.sin(12 * progress);
    return { ...neutral, sx: s, sy: s };
  }
  return oneShotEval(data.activeResponse.kind, progress, undefined, forGpu);
};

const activationAt = (rec, localFrame, started, current, mode, wipe, slice) => {
  const active = mode === 'trail' ? started : (mode === 'current' && current);
  if (!active) return { ...neutral, opacity: 0 };
  if (!wipe) return neutral;
  const endFrame = mode === 'current' ? rec.activationEndFrame : rec.endFrame;
  const span = endFrame - rec.startFrame;
  const progress = span <= 0 ? 1 : clamp((localFrame - rec.startFrame) / span);
  const start = slice === undefined ? 0 : slice.start;
  const end = slice === undefined ? 1 : slice.end;
  if (progress <= start) return { ...neutral, opacity: 0 };
  if (progress >= end) return neutral;
  const localProgress = clamp((progress - start) / Math.max(1e-6, end - start));
  const hidden = 1 - localProgress;
  return { ...neutral, clipInset: data.direction === 'rtl' ? [0, 0, 0, hidden] : [0, hidden, 0, 0] };
};

const applyClipInset = (targetCtx, clipInset, rect, pad) => {
  if (!clipInset) return;
  const [ct, cr, cb, cl] = clipInset;
  const pL = pad ? (pad.left || 0) : 0;
  const pR = pad ? (pad.right || 0) : 0;
  const pT = pad ? (pad.top || 0) : 0;
  const pB = pad ? (pad.bottom || 0) : 0;
  const x0 = rect.x + cl * rect.width - (cl <= 1e-6 ? pL : 0);
  const y0 = rect.y + ct * rect.height - (ct <= 1e-6 ? pT : 0);
  const x1 = rect.x + (1 - cr) * rect.width + (cr <= 1e-6 ? pR : 0);
  const y1 = rect.y + (1 - cb) * rect.height + (cb <= 1e-6 ? pB : 0);
  targetCtx.beginPath();
  targetCtx.rect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
  targetCtx.clip();
};

const drawWithMotion = (targetCtx, m, rect, origin, pad, drawContent) => {
  if (!m || m.opacity <= 1e-5) return;
  const ox = origin ? (rect.x + origin[0]) : (rect.x + rect.width * 0.5);
  const oy = origin ? (rect.y + origin[1]) : (rect.y + rect.height * 0.5);
  const hasBlur = m.blur > 1e-4;
  const hasGlow = Boolean(m.glow && m.glow.blur > 1e-4);
  const hasFlipX = Math.abs(m.flipXDeg || 0) > 0.1;
  const hasFlipY = Math.abs(m.flipYDeg || 0) > 0.1;

  targetCtx.save();
  targetCtx.globalAlpha *= m.opacity;
  targetCtx.translate(ox + m.tx, oy + m.ty);
  if (m.rotateDeg) targetCtx.rotate((m.rotateDeg * Math.PI) / 180);
  if (m.sx !== 1 || m.sy !== 1) targetCtx.scale(m.sx, m.sy);
  targetCtx.translate(-ox, -oy);

  if (!hasBlur && !hasGlow && !hasFlipX && !hasFlipY) {
    applyClipInset(targetCtx, m.clipInset, rect, pad);
    drawContent(targetCtx);
    targetCtx.restore();
    return;
  }

  // Offscreen single-composition scratch so glow-pulse never multiplies onto individual paint layers,
  // blur scales identically across densities, and flip-x/flip-y render with true 3D perspective strips.
  const blurPad = hasBlur ? Math.ceil(m.blur * _CAP_CSS_BLUR_SUPPORT) + 1 : 0;
  const pL = Math.max(4, (pad?.left || 0) + blurPad);
  const pR = Math.max(4, (pad?.right || 0) + blurPad);
  const pT = Math.max(4, (pad?.top || 0) + blurPad);
  const pB = Math.max(4, (pad?.bottom || 0) + blurPad);
  const x0 = rect.x - pL, y0 = rect.y - pT;
  const rw = Math.max(1, rect.width + pL + pR);
  const rh = Math.max(1, rect.height + pT + pB);
  const tr = targetCtx.getTransform();
  const effScale = Math.max(0.25, Math.hypot(tr.a, tr.b));
  const [sw, sh] = tfEnsureScratch(_tfCapScratch, rw * effScale, rh * effScale);
  const sx = sw / rw, sy = sh / rh;

  _tfCapScratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  _tfCapScratchCtx.clearRect(0, 0, sw, sh);
  _tfCapScratchCtx.save();
  _tfCapScratchCtx.scale(sx, sy);
  _tfCapScratchCtx.translate(-x0, -y0);
  applyClipInset(_tfCapScratchCtx, m.clipInset, rect, pad);
  drawContent(_tfCapScratchCtx);
  _tfCapScratchCtx.restore();

  let srcCanvas = _tfCapScratch;
  if (hasBlur && 'filter' in _tfCapBlurScratchCtx) {
    tfEnsureScratch(_tfCapBlurScratch, sw, sh);
    _tfCapBlurScratchCtx.setTransform(1, 0, 0, 1, 0, 0);
    _tfCapBlurScratchCtx.clearRect(0, 0, sw, sh);
    _tfCapBlurScratchCtx.filter = 'blur(' + (m.blur * sx) + 'px)';
    _tfCapBlurScratchCtx.drawImage(_tfCapScratch, 0, 0);
    _tfCapBlurScratchCtx.filter = 'none';
    srcCanvas = _tfCapBlurScratch;
  }

  if (hasGlow) {
    targetCtx.shadowColor = m.glow.color;
    targetCtx.shadowBlur = m.glow.blur * effScale;
    targetCtx.shadowOffsetX = 0;
    targetCtx.shadowOffsetY = 0;
  }

  if (hasFlipX || hasFlipY) {
    const d = 600;
    const overlap = 0.45 / effScale;
    if (hasFlipX) {
      const rad = (m.flipXDeg * Math.PI) / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const strips = Math.max(24, Math.min(160, Math.ceil(sh / 2)));
      const srcStep = sh / strips;
      const locStep = rh / strips;
      for (let k = 0; k < strips; k += 1) {
        const sy0 = k * srcStep;
        const dy0 = (y0 + k * locStep) - oy;
        const dy1 = dy0 + locStep;
        const dym = (dy0 + dy1) * 0.5;
        const denom0 = Math.max(d * 0.15, d - dy0 * sin);
        const denom1 = Math.max(d * 0.15, d - dy1 * sin);
        const py0 = oy + (d * dy0 * cos) / denom0;
        const py1 = oy + (d * dy1 * cos) / denom1;
        const scX = d / Math.max(d * 0.15, d - dym * sin);
        const dx0 = ox + (x0 - ox) * scX;
        const dw = rw * scX;
        const top = Math.min(py0, py1);
        const dh = Math.abs(py1 - py0) + overlap;
        targetCtx.drawImage(srcCanvas, 0, sy0, sw, Math.max(0.5, srcStep), dx0, top, dw, dh);
      }
    } else {
      const rad = (m.flipYDeg * Math.PI) / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const strips = Math.max(24, Math.min(180, Math.ceil(sw / 2)));
      const srcStep = sw / strips;
      const locStep = rw / strips;
      for (let k = 0; k < strips; k += 1) {
        const sx0 = k * srcStep;
        const dx0Rel = (x0 + k * locStep) - ox;
        const dx1Rel = dx0Rel + locStep;
        const dxm = (dx0Rel + dx1Rel) * 0.5;
        const denom0 = Math.max(d * 0.15, d + dx0Rel * sin);
        const denom1 = Math.max(d * 0.15, d + dx1Rel * sin);
        const px0 = ox + (d * dx0Rel * cos) / denom0;
        const px1 = ox + (d * dx1Rel * cos) / denom1;
        const scY = d / Math.max(d * 0.15, d + dxm * sin);
        const dy0 = oy + (y0 - oy) * scY;
        const dh = rh * scY;
        const left = Math.min(px0, px1);
        const dw = Math.abs(px1 - px0) + overlap;
        targetCtx.drawImage(srcCanvas, sx0, 0, Math.max(0.5, srcStep), sh, left, dy0, dw, dh);
      }
    }
  } else {
    targetCtx.drawImage(srcCanvas, x0, y0, rw, rh);
  }
  targetCtx.restore();
};

const localBoxPad = b => {
  const s = b.shadow && b.shadow.opacity > 0 ? b.shadow : null;
  const sb = s ? Math.ceil(s.blur * _CAP_SHADOW_BLUR_SUPPORT) + s.spread : 0;
  const bw = (b.borderWidth || 0) * 0.5 + 4;
  return {
    left: bw + (s ? Math.max(0, sb - s.offsetX) : 0),
    right: bw + (s ? Math.max(0, sb + s.offsetX) : 0),
    top: bw + (s ? Math.max(0, sb - s.offsetY) : 0),
    bottom: bw + (s ? Math.max(0, sb + s.offsetY) : 0),
  };
};

const renderCanvas = (sourceTime, density, renderCtx) => {
  const st = ensureState();
  const source = rational(sourceTime);
  const localFrame = seconds(source) * fps;
  const padL = renderCtx?.outset?.left ?? 0;
  const padT = renderCtx?.outset?.top ?? 0;
  const activeBoxLocalPad = localBoxPad(data.activeBox);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.scale(density, density);
  ctx.translate(padL, padT);
  ctx.translate(st.fit.ox, st.fit.oy);
  ctx.scale(st.fit.sx, st.fit.sy);

  const cueLoop = data.loop.target === 'cue' ? loopEval(localFrame, 0, false, false) : neutral;
  const cueGlowState = cueLoop.glow ? { ...neutral, glow: cueLoop.glow } : neutral;
  ctx.save();
  const cueOx = st.cueRect.x + st.cueRect.width * 0.5;
  const cueOy = st.cueRect.y + st.cueRect.height * 0.5;
  ctx.globalAlpha *= cueLoop.opacity;
  ctx.translate(cueOx + cueLoop.tx, cueOy + cueLoop.ty);
  if (cueLoop.rotateDeg) ctx.rotate((cueLoop.rotateDeg * Math.PI) / 180);
  if (cueLoop.sx !== 1 || cueLoop.sy !== 1) ctx.scale(cueLoop.sx, cueLoop.sy);
  ctx.translate(-cueOx, -cueOy);

  if (data.cueVisible && st.cuePath) {
    tfDrawCaptionBox(ctx, st.cuePath, data.cueBox);
  }

  let joinedPath = '';
  let joinedBounds = st.cueRect;
  let joinedMotion = neutral;
  for (const rec of st.records) {
    const started = !before(source, rec.start);
    const current = started && before(source, rec.activationEnd);
    if (data.activeBox.mode !== 'off') {
      const bx = (data.activeBox.mode === 'current' && !current) || !started
        ? { active: false, motion: { ...neutral, opacity: 0 } }
        : activeBoxAt(
            st, source, localFrame,
            rec.start, data.activeBox.mode === 'current' ? rec.activationEnd : st.captionEnd,
            rec.startFrame, data.activeBox.mode === 'current' ? rec.activationEndFrame : st.captionEndFrame,
            false,
          );
      if (data.activeBox.continuity === 'isolated' && bx.motion.opacity > 1e-5 && rec.currentPath && rec.currentBounds) {
        drawWithMotion(ctx, bx.motion, rec.currentBounds, null, activeBoxLocalPad, c => tfDrawCaptionBox(c, rec.currentPath, data.activeBox));
      } else if (data.activeBox.continuity === 'joined' && bx.active) {
        joinedPath = data.activeBox.mode === 'trail' ? rec.trailPath : rec.currentPath;
        joinedBounds = (data.activeBox.mode === 'trail' ? rec.trailBounds : rec.currentBounds) || st.cueRect;
        joinedMotion = bx.motion;
      }
    }
  }
  if (joinedPath && joinedMotion.opacity > 1e-5) {
    drawWithMotion(ctx, joinedMotion, joinedBounds, null, activeBoxLocalPad, c => tfDrawCaptionBox(c, joinedPath, data.activeBox));
  }

  for (const p of st.staticBase) {
    drawWithMotion(ctx, cueGlowState, st.boxOf(p), null, data.paintPad, c =>
      tfPaintRun(c, p.run, p.x, p.baselineY, p, { text: p.text, paints: data.basePaints, decoration: data.baseDecoration, opacity: data.baseOpacity }));
  }

  const wipe = data.karaoke.transition === 'wipe';
  const drawTimedLayer = layerKind => {
    for (const rec of st.records) {
      const started = !before(source, rec.start);
      const current = started && before(source, rec.activationEnd);
      const lifecycle = atomLifecycleAt(rec, source, localFrame, false);
      const response = current ? activeResponseAt(rec, source, localFrame, false) : neutral;
      const atomLoop = data.loop.target === 'active-atom' && current ? loopEval(localFrame, rec.startFrame, true, false) : neutral;
      const underlineM = activationAt(rec, localFrame, started, current, data.activeUnderline.mode, false);

      let revealLimit = Infinity;
      if (rec.runGraphemes && rec.totalGraphemes > 0) {
        const dur = rec.endFrame - rec.startFrame;
        let cnt = 0;
        while (cnt < rec.totalGraphemes && localFrame >= rec.startFrame + dur * cnt / rec.totalGraphemes) cnt += 1;
        revealLimit = cnt;
      }
      let graphemeCursor = 0;
      for (let j = 0; j < rec.base.length; j += 1) {
        const p = rec.base[j];
        let typewriterState = neutral;
        if (rec.runGraphemes) {
          const gs = rec.runGraphemes[j];
          const show = Math.max(0, Math.min(gs.length, revealLimit - graphemeCursor));
          graphemeCursor += gs.length;
          if (show <= 0) continue;
          if (show < gs.length) {
            const frac = rec.runPrefixFracs ? rec.runPrefixFracs[j][show] : show / gs.length;
            const hidden = 1 - frac;
            typewriterState = { ...neutral, clipInset: data.direction === 'rtl' ? [0, 0, 0, hidden] : [0, hidden, 0, 0] };
          }
        }
        const origin = rec.originCoords[j];
        const pBox = st.boxOf(p);
        const km = data.karaoke.mode !== 'off'
          ? activationAt(rec, localFrame, started, current, data.karaoke.mode, wipe, rec.wipeSlices[j])
          : null;
        if (layerKind === 'base') {
          const suppress = km ? baseSuppressForKaraoke(km) : neutral;
          const m = composeStates([lifecycle, response, atomLoop, cueGlowState, typewriterState, suppress]);
          drawWithMotion(ctx, m, pBox, origin, data.paintPad, c =>
            tfPaintRun(c, p.run, p.x, p.baselineY, p, { text: p.text, paints: data.basePaints, decoration: data.baseDecoration, opacity: data.baseOpacity }));
        } else if (layerKind === 'active' && data.karaoke.mode !== 'off') {
          const m = composeStates([lifecycle, response, atomLoop, cueGlowState, typewriterState, km]);
          drawWithMotion(ctx, m, pBox, origin, data.paintPad, c =>
            tfPaintRun(c, p.run, p.x, p.baselineY, p, { text: p.text, paints: data.activePaints, decoration: data.baseDecoration, opacity: data.activeOpacity }));
        } else if (layerKind === 'underline' && data.activeUnderline.mode !== 'off') {
          const m = composeStates([lifecycle, response, atomLoop, typewriterState, underlineM]);
          drawWithMotion(ctx, m, pBox, origin, data.paintPad, c =>
            tfPaintRun(c, p.run, p.x, p.baselineY, p, { text: p.text, paints: [], decoration: data.activeUnderlineDecoration }));
        }
      }
      if (layerKind === 'underline' && data.activeUnderline.mode !== 'off' && rec.underlineExtras.length > 0) {
        const spM = composeStates([lifecycle, underlineM]);
        if (spM && spM.opacity > 1e-5) {
          for (const sp of rec.underlineExtras) {
            drawWithMotion(ctx, spM, st.boxOf(sp), null, data.paintPad, c =>
              tfPaintRun(c, sp.run, sp.x, sp.baselineY, sp, { text: sp.text, paints: [], decoration: data.activeUnderlineDecoration }));
          }
        }
      }
    }
  };

  drawTimedLayer('base');
  if (data.karaoke.mode !== 'off') drawTimedLayer('active');
  if (data.activeUnderline.mode !== 'off') drawTimedLayer('underline');
  ctx.restore();
};

let cachedCaptionAtlas = null;
const buildAtlas = () => {
  if (data.atom.reveal === 'typewriter') return null;
  if (cachedCaptionAtlas !== null) return cachedCaptionAtlas;
  const st = ensureState();
  const fit = st.fit;
  const sMax = Math.max(fit.sx, fit.sy);
  const toReg = r => ({ x: fit.ox + r.x * fit.sx, y: fit.oy + r.y * fit.sy, width: r.width * fit.sx, height: r.height * fit.sy });
  const scalePad = p => ({
    left: Math.ceil((p.left || 0) * sMax),
    right: Math.ceil((p.right || 0) * sMax),
    top: Math.ceil((p.top || 0) * sMax),
    bottom: Math.ceil((p.bottom || 0) * sMax),
  });
  const paintPad = scalePad(data.paintPad);
  const boxShadowPad = b => {
    const s = b.shadow && b.shadow.opacity > 0 ? b.shadow : null;
    const sb = s ? Math.ceil(s.blur * _CAP_SHADOW_BLUR_SUPPORT) + s.spread : 0;
    const bw = (b.borderWidth || 0) * 0.5 + 4;
    return scalePad({
      left: bw + (s ? Math.max(0, sb - s.offsetX) : 0),
      right: bw + (s ? Math.max(0, sb + s.offsetX) : 0),
      top: bw + (s ? Math.max(0, sb - s.offsetY) : 0),
      bottom: bw + (s ? Math.max(0, sb + s.offsetY) : 0),
    });
  };
  const cueBoxPad = boxShadowPad(data.cueBox);
  const activeBoxPad = boxShadowPad(data.activeBox);
  const items = [];

  if (data.cueVisible && st.cuePath && st.cueBounds.width > 0 && st.cueBounds.height > 0) {
    const regRect = toReg(st.cueBounds);
    items.push({
      id: 'cue-box',
      rect: regRect,
      pad: cueBoxPad,
      paint(pctx) {
        pctx.translate(-regRect.x + fit.ox, -regRect.y + fit.oy);
        pctx.scale(fit.sx, fit.sy);
        tfDrawCaptionBox(pctx, st.cuePath, data.cueBox);
      },
    });
  }

  const activeBoxIds = new Map();
  if (data.activeBox.mode !== 'off') {
    for (let i = 0; i < st.records.length; i += 1) {
      const rec = st.records[i];
      const useTrail = data.activeBox.continuity === 'joined' && data.activeBox.mode === 'trail';
      const pathStr = useTrail ? rec.trailPath : rec.currentPath;
      const bounds = useTrail ? rec.trailBounds : rec.currentBounds;
      if (pathStr && bounds && bounds.width > 0 && bounds.height > 0) {
        const boxId = 'abox-' + i;
        activeBoxIds.set(i, boxId);
        const regRect = toReg(bounds);
        items.push({
          id: boxId,
          rect: regRect,
          pad: activeBoxPad,
          paint(pctx) {
            pctx.translate(-regRect.x + fit.ox, -regRect.y + fit.oy);
            pctx.scale(fit.sx, fit.sy);
            tfDrawCaptionBox(pctx, pathStr, data.activeBox);
          },
        });
      }
    }
  }

  for (let i = 0; i < st.records.length; i += 1) {
    const rec = st.records[i];
    for (let j = 0; j < rec.base.length; j += 1) {
      const p = rec.base[j];
      const pBox = st.boxOf(p);
      if (pBox.width <= 0 || pBox.height <= 0) continue;
      const regRect = toReg(pBox);
      items.push({
        id: 'base-' + i + '-' + j,
        rect: regRect,
        pad: paintPad,
        paint(pctx) {
          pctx.translate(-regRect.x + fit.ox, -regRect.y + fit.oy);
          pctx.scale(fit.sx, fit.sy);
          tfPaintRun(pctx, p.run, p.x, p.baselineY, p, { text: p.text, paints: data.basePaints, decoration: data.baseDecoration, opacity: data.baseOpacity });
        },
      });
      if (data.karaoke.mode !== 'off') {
        items.push({
          id: 'act-' + i + '-' + j,
          rect: regRect,
          pad: paintPad,
          paint(pctx) {
            pctx.translate(-regRect.x + fit.ox, -regRect.y + fit.oy);
            pctx.scale(fit.sx, fit.sy);
            tfPaintRun(pctx, p.run, p.x, p.baselineY, p, { text: p.text, paints: data.activePaints, decoration: data.baseDecoration, opacity: data.activeOpacity });
          },
        });
      }
      if (data.activeUnderline.mode !== 'off') {
        items.push({
          id: 'und-' + i + '-' + j,
          rect: regRect,
          pad: paintPad,
          paint(pctx) {
            pctx.translate(-regRect.x + fit.ox, -regRect.y + fit.oy);
            pctx.scale(fit.sx, fit.sy);
            tfPaintRun(pctx, p.run, p.x, p.baselineY, p, { text: p.text, paints: [], decoration: data.activeUnderlineDecoration });
          },
        });
      }
    }
    if (data.activeUnderline.mode !== 'off') {
      for (let k = 0; k < rec.underlineExtras.length; k += 1) {
        const sp = rec.underlineExtras[k];
        const spBox = st.boxOf(sp);
        if (spBox.width <= 0 || spBox.height <= 0) continue;
        const regRect = toReg(spBox);
        items.push({
          id: 'undsp-' + i + '-' + k,
          rect: regRect,
          pad: paintPad,
          paint(pctx) {
            pctx.translate(-regRect.x + fit.ox, -regRect.y + fit.oy);
            pctx.scale(fit.sx, fit.sy);
            tfPaintRun(pctx, sp.run, sp.x, sp.baselineY, sp, { text: sp.text, paints: [], decoration: data.activeUnderlineDecoration });
          },
        });
      }
    }
  }

  if (st.staticBase.length > 0) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of st.staticBase) {
      const b = st.boxOf(p);
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.x + b.width > maxX) maxX = b.x + b.width;
      if (b.y + b.height > maxY) maxY = b.y + b.height;
    }
    if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
      const regRect = toReg({ x: minX, y: minY, width: maxX - minX, height: maxY - minY });
      items.push({
        id: 'static-base',
        rect: regRect,
        pad: paintPad,
        paint(pctx) {
          pctx.translate(-regRect.x + fit.ox, -regRect.y + fit.oy);
          pctx.scale(fit.sx, fit.sy);
          for (const p of st.staticBase) {
            tfPaintRun(pctx, p.run, p.x, p.baselineY, p, { text: p.text, paints: data.basePaints, decoration: data.baseDecoration, opacity: data.baseOpacity });
          }
        },
      });
    }
  }

  cachedCaptionAtlas = {
    key: 'caption-fine-v2:' + items.length,
    items,
    cueRegRect: toReg(st.cueRect),
    sx: fit.sx, sy: fit.sy,
    activeBoxIds,
    hasStaticBase: items.some(entry => entry.id === 'static-base'),
  };
  return cachedCaptionAtlas;
};

const drawSprites = sourceTime => {
  const atlas = buildAtlas();
  if (!atlas || atlas.items.length === 0) return null;
  const st = ensureState();
  const source = rational(sourceTime);
  const localFrame = seconds(source) * fps;
  const cueLoop = data.loop.target === 'cue' ? loopEval(localFrame, 0, false, true) : neutral;
  if (cueLoop.unsupported) return null;

  const boxSprites = [];
  const baseSprites = [];
  const activeSprites = [];
  const underlineSprites = [];
  let joinedBoxId = null;
  let joinedBoxMotion = neutral;
  const wipe = data.karaoke.transition === 'wipe';
  const fsx = atlas.sx, fsy = atlas.sy;

  for (let i = 0; i < st.records.length; i += 1) {
    const rec = st.records[i];
    const started = !before(source, rec.start);
    const current = started && before(source, rec.activationEnd);
    const lifecycle = atomLifecycleAt(rec, source, localFrame, true);
    const response = current ? activeResponseAt(rec, source, localFrame, true) : neutral;
    const atomLoop = data.loop.target === 'active-atom' && current ? loopEval(localFrame, rec.startFrame, true, true) : neutral;
    const underline = activationAt(rec, localFrame, started, current, data.activeUnderline.mode, false);

    for (let j = 0; j < rec.base.length; j += 1) {
      const origin = rec.originCoords[j];
      const oxProp = origin ? { originX: origin[0] * fsx, originY: origin[1] * fsy } : {};
      const karaoke = data.karaoke.mode !== 'off'
        ? activationAt(rec, localFrame, started, current, data.karaoke.mode, wipe, rec.wipeSlices[j])
        : null;
      const suppress = karaoke ? baseSuppressForKaraoke(karaoke) : neutral;
      const baseM = composeStates([lifecycle, response, atomLoop, suppress]);
      if (baseM === null) return null;
      if (baseM.opacity > 1e-5) {
        baseSprites.push({
          id: 'base-' + i + '-' + j,
          opacity: baseM.opacity,
          tx: baseM.tx * fsx, ty: baseM.ty * fsy, sx: baseM.sx, sy: baseM.sy, rotateDeg: baseM.rotateDeg,
          ...oxProp,
          ...(baseM.clipInset ? { clipInset: baseM.clipInset } : {}),
        });
      }
      if (data.karaoke.mode !== 'off') {
        const actM = composeStates([lifecycle, response, atomLoop, karaoke]);
        if (actM === null) return null;
        if (actM.opacity > 1e-5) {
          activeSprites.push({
            id: 'act-' + i + '-' + j,
            opacity: actM.opacity,
            tx: actM.tx * fsx, ty: actM.ty * fsy, sx: actM.sx, sy: actM.sy, rotateDeg: actM.rotateDeg,
            ...oxProp,
            ...(actM.clipInset ? { clipInset: actM.clipInset } : {}),
          });
        }
      }
      if (data.activeUnderline.mode !== 'off') {
        const undM = composeStates([lifecycle, response, atomLoop, underline]);
        if (undM === null) return null;
        if (undM.opacity > 1e-5) {
          underlineSprites.push({
            id: 'und-' + i + '-' + j,
            opacity: undM.opacity,
            tx: undM.tx * fsx, ty: undM.ty * fsy, sx: undM.sx, sy: undM.sy, rotateDeg: undM.rotateDeg,
            ...oxProp,
            ...(undM.clipInset ? { clipInset: undM.clipInset } : {}),
          });
        }
      }
    }
    if (data.activeUnderline.mode !== 'off' && rec.underlineExtras.length > 0) {
      const spM = composeStates([lifecycle, underline]);
      if (spM === null) return null;
      if (spM.opacity > 1e-5) {
        for (let k = 0; k < rec.underlineExtras.length; k += 1) {
          underlineSprites.push({
            id: 'undsp-' + i + '-' + k,
            opacity: spM.opacity,
            tx: spM.tx * fsx, ty: spM.ty * fsy, sx: spM.sx, sy: spM.sy, rotateDeg: spM.rotateDeg,
            ...(spM.clipInset ? { clipInset: spM.clipInset } : {}),
          });
        }
      }
    }

    if (data.activeBox.mode !== 'off') {
      const bx = (data.activeBox.mode === 'current' && !current) || !started
        ? { active: false, motion: { ...neutral, opacity: 0 } }
        : activeBoxAt(
            st, source, localFrame,
            rec.start, data.activeBox.mode === 'current' ? rec.activationEnd : st.captionEnd,
            rec.startFrame, data.activeBox.mode === 'current' ? rec.activationEndFrame : st.captionEndFrame,
            true,
          );
      if (bx.motion.unsupported) return null;
      const boxId = atlas.activeBoxIds.get(i);
      if (boxId !== undefined) {
        if (data.activeBox.continuity === 'isolated') {
          if (bx.motion.opacity > 1e-5) {
            boxSprites.push({
              id: boxId,
              opacity: bx.motion.opacity,
              tx: bx.motion.tx * fsx, ty: bx.motion.ty * fsy, sx: bx.motion.sx, sy: bx.motion.sy, rotateDeg: bx.motion.rotateDeg,
              ...(bx.motion.clipInset ? { clipInset: bx.motion.clipInset } : {}),
            });
          }
        } else if (bx.active) {
          joinedBoxId = boxId;
          joinedBoxMotion = bx.motion;
        }
      }
    }
  }

  if (joinedBoxId !== null && joinedBoxMotion.opacity > 1e-5) {
    boxSprites.push({
      id: joinedBoxId,
      opacity: joinedBoxMotion.opacity,
      tx: joinedBoxMotion.tx * fsx, ty: joinedBoxMotion.ty * fsy, sx: joinedBoxMotion.sx, sy: joinedBoxMotion.sy, rotateDeg: joinedBoxMotion.rotateDeg,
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
      tx: cueLoop.tx * fsx, ty: cueLoop.ty * fsy, sx: cueLoop.sx, sy: cueLoop.sy, rotateDeg: cueLoop.rotateDeg,
      originX: atlas.cueRegRect.x + atlas.cueRegRect.width * 0.5,
      originY: atlas.cueRegRect.y + atlas.cueRegRect.height * 0.5,
    },
  };
};

return { render: renderCanvas, atlas: buildAtlas, draw: drawSprites };
`;
