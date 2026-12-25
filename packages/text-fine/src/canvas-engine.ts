import { PICTURE_GAUSSIAN_BLUR } from "@hypit/picture-program";

const TF_BLUR_SUPPORT_RATIO = PICTURE_GAUSSIAN_BLUR.sigmaRatio * PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier;

/**
 * Worker-native OffscreenCanvas 2D typography, paint, backdrop, line-union, and arc-length path engine.
 * Zero DOM dependencies: executes identically in Dedicated Workers, Main Thread, and headless Chromium.
 */
export const textFineCanvasEngineRuntime = `const _TF_BLUR_SUPPORT_RATIO = ${TF_BLUR_SUPPORT_RATIO};\n` + String.raw`
const _tfScratchA = new OffscreenCanvas(1, 1);
const _tfScratchACtx = _tfScratchA.getContext('2d');
const _tfScratchB = new OffscreenCanvas(1, 1);
const _tfScratchBCtx = _tfScratchB.getContext('2d');
const _tfFontBoxCache = new Map();

function tfParseColor(raw) {
  const s = String(raw || 'transparent').trim();
  if (!s || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0, css: 'rgba(0,0,0,0)', opaque: 'rgb(0,0,0)' };
  if (s[0] === '#') {
    const h = s.slice(1);
    let r = 0, g = 0, b = 0, a = 1;
    if (h.length === 3 || h.length === 4) {
      r = parseInt(h[0] + h[0], 16);
      g = parseInt(h[1] + h[1], 16);
      b = parseInt(h[2] + h[2], 16);
      if (h.length === 4) a = parseInt(h[3] + h[3], 16) / 255;
    } else if (h.length === 6 || h.length === 8) {
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
      if (h.length === 8) a = parseInt(h.slice(6, 8), 16) / 255;
    }
    return { r, g, b, a, css: 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')', opaque: 'rgb(' + r + ',' + g + ',' + b + ')' };
  }
  const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(s);
  if (m) {
    const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]), a = m[4] === undefined ? 1 : Number(m[4]);
    return { r, g, b, a, css: 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')', opaque: 'rgb(' + r + ',' + g + ',' + b + ')' };
  }
  return { r: 255, g: 255, b: 255, a: 1, css: s, opaque: s };
}

function tfColorWithAlpha(color, mul) {
  const c = tfParseColor(color);
  return 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + Math.max(0, Math.min(1, c.a * mul)) + ')';
}

function tfMakePaint(ctx, paint, x, y, w, h) {
  if (!paint || paint.kind === 'solid') return tfParseColor(paint ? paint.color : '#ffffff').css;
  const bw = Math.max(1e-3, w), bh = Math.max(1e-3, h);
  if (paint.kind === 'linear-gradient') {
    const rad = ((paint.angleDeg ?? 180) * Math.PI) / 180;
    const dx = Math.sin(rad), dy = -Math.cos(rad);
    const half = (Math.abs(dx) * bw + Math.abs(dy) * bh) * 0.5;
    const cx = x + bw * 0.5, cy = y + bh * 0.5;
    const g = ctx.createLinearGradient(cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half);
    for (const st of paint.stops) g.addColorStop(Math.max(0, Math.min(1, st.offset)), tfColorWithAlpha(st.color, st.opacity ?? 1));
    return g;
  }
  const cx = x + bw * (paint.center?.x ?? 0.5);
  const cy = y + bh * (paint.center?.y ?? 0.5);
  const rad = Math.max(1, Math.hypot(Math.max(cx - x, x + bw - cx), Math.max(cy - y, y + bh - cy)));
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
  for (const st of paint.stops) g.addColorStop(Math.max(0, Math.min(1, st.offset)), tfColorWithAlpha(st.color, st.opacity ?? 1));
  return g;
}

function tfTransformText(text, typo) {
  let out = String(text || '');
  const t = typo?.textTransform;
  if (t === 'uppercase') out = out.toUpperCase();
  else if (t === 'lowercase') out = out.toLowerCase();
  else if (t === 'capitalize') out = out.replace(/(^|[\s\p{P}])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
  if (typo?.variantCaps === 'all-small-caps') out = out.toLowerCase();
  return out;
}

function tfApplyTypo(ctx, typo) {
  const style = typo?.fontStyle || 'normal';
  const variant = (typo?.variantCaps === 'small-caps' || typo?.variantCaps === 'all-small-caps') ? 'small-caps ' : '';
  const weight = typo?.fontWeight ?? 400;
  const size = typo?.fontSizePx ?? 64;
  const family = typo?.fontFamily || 'system-ui, sans-serif';
  ctx.font = style + ' ' + variant + weight + ' ' + size + 'px ' + family;
  if ('letterSpacing' in ctx) ctx.letterSpacing = (typo?.letterSpacingPx ?? 0) + 'px';
  if ('wordSpacing' in ctx) ctx.wordSpacing = (typo?.wordSpacingPx ?? 0) + 'px';
  if ('fontKerning' in ctx) ctx.fontKerning = typo?.kerning === 'none' ? 'none' : (typo?.kerning === 'normal' ? 'normal' : 'auto');
  if ('direction' in ctx) ctx.direction = (typo?.direction === 'ltr' || typo?.direction === 'rtl') ? typo.direction : 'inherit';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

function tfFontVisualBox(ctx, size) {
  const key = ctx.font;
  let cached = _tfFontBoxCache.get(key);
  if (cached !== undefined) return cached;
  const ref = ctx.measureText('Hlxgp');
  const capAsc = (Number.isFinite(ref.actualBoundingBoxAscent) && ref.actualBoundingBoxAscent > 0)
    ? ref.actualBoundingBoxAscent : size * 0.74;
  const descBot = (Number.isFinite(ref.actualBoundingBoxDescent) && ref.actualBoundingBoxDescent >= 0)
    ? ref.actualBoundingBoxDescent : size * 0.22;
  const pad = Math.max(1.5, size * 0.08);
  cached = { baseBoxAsc: capAsc + pad, baseBoxDesc: descBot + pad };
  if (_tfFontBoxCache.size > 256) _tfFontBoxCache.clear();
  _tfFontBoxCache.set(key, cached);
  return cached;
}

function tfMeasureMetrics(ctx, text, typo, inlineAdvancePx) {
  const size = typo?.fontSizePx ?? 64;
  const lineMul = typo?.lineHeight ?? 1.2;
  const lineH = Math.max(1, size * lineMul);
  if (inlineAdvancePx !== undefined) {
    return {
      text: '', width: inlineAdvancePx,
      ascent: size * 0.8, descent: size * 0.2,
      boxAscent: size * 0.82, boxDescent: size * 0.3,
      lineH, fontSize: size,
    };
  }
  tfApplyTypo(ctx, typo);
  const str = tfTransformText(text, typo);
  const vis = tfFontVisualBox(ctx, size);
  const m = ctx.measureText(str.length > 0 ? str : 'Hg');
  const width = str.length > 0 ? m.width : 0;
  const ascent = (Number.isFinite(m.fontBoundingBoxAscent) && m.fontBoundingBoxAscent > 0) ? m.fontBoundingBoxAscent : size * 0.82;
  const descent = (Number.isFinite(m.fontBoundingBoxDescent) && m.fontBoundingBoxDescent > 0) ? m.fontBoundingBoxDescent : size * 0.22;
  const actualAsc = (str.length > 0 && Number.isFinite(m.actualBoundingBoxAscent) && m.actualBoundingBoxAscent > 0)
    ? m.actualBoundingBoxAscent : 0;
  const actualDesc = (str.length > 0 && Number.isFinite(m.actualBoundingBoxDescent) && m.actualBoundingBoxDescent > 0)
    ? m.actualBoundingBoxDescent : 0;
  const tightPad = Math.max(1.5, size * 0.06);
  const boxAscent = Math.max(vis.baseBoxAsc, actualAsc > 0 ? actualAsc + tightPad : 0);
  const boxDescent = Math.max(vis.baseBoxDesc, actualDesc > 0 ? actualDesc + tightPad : 0);
  return { text: str, width, ascent, descent, boxAscent, boxDescent, lineH, fontSize: size };
}

function tfEnsureScratch(canvas, w, h) {
  const cw = Math.max(1, Math.min(4096, Math.ceil(w)));
  const ch = Math.max(1, Math.min(4096, Math.ceil(h)));
  if (canvas.width !== cw) canvas.width = cw;
  if (canvas.height !== ch) canvas.height = ch;
  return [cw, ch];
}

function tfDrawDecorationLine(ctx, x, y, w, thickness, style) {
  if (w <= 0 || thickness <= 0) return;
  ctx.save();
  ctx.lineWidth = thickness;
  ctx.lineCap = 'butt';
  if (style === 'double') {
    const gap = Math.max(1, thickness * 1.4);
    ctx.beginPath();
    ctx.moveTo(x, y - gap * 0.5); ctx.lineTo(x + w, y - gap * 0.5);
    ctx.moveTo(x, y + gap * 0.5); ctx.lineTo(x + w, y + gap * 0.5);
    ctx.stroke();
  } else if (style === 'dashed') {
    ctx.setLineDash([Math.max(2, thickness * 3), Math.max(2, thickness * 2)]);
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + w, y); ctx.stroke();
  } else if (style === 'dotted') {
    ctx.lineCap = 'round';
    ctx.setLineDash([0.01, Math.max(2, thickness * 2.2)]);
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + w, y); ctx.stroke();
  } else if (style === 'wavy') {
    const step = Math.max(4, thickness * 3.5);
    const amp = Math.max(1.2, thickness * 0.75);
    ctx.beginPath();
    ctx.moveTo(x, y);
    let cx = x, dir = -1;
    while (cx < x + w) {
      const nx = Math.min(x + w, cx + step);
      const mx = (cx + nx) * 0.5;
      ctx.quadraticCurveTo(mx, y + dir * amp, nx, y);
      cx = nx;
      dir = -dir;
    }
    ctx.stroke();
  } else {
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + w, y); ctx.stroke();
  }
  ctx.restore();
}

function tfDrawPathShadow(ctx, p2d, shCss, blur, ox, oy, spread, hollowStrokeWidth) {
  const m = ctx.getTransform();
  const effScale = Math.max(0.01, Math.hypot(m.a, m.b));
  const sox = (ox || 0) * m.a + (oy || 0) * m.c;
  const soy = (ox || 0) * m.b + (oy || 0) * m.d;
  const BIG = 16384;
  ctx.save();
  if (hollowStrokeWidth > 0) {
    // Hollow border-only box: cast shadow strictly from the stroked rim shifted off-canvas
    ctx.translate(-BIG, 0);
    ctx.shadowColor = shCss;
    ctx.shadowBlur = (blur || 0) * effScale;
    ctx.shadowOffsetX = sox + BIG * m.a;
    ctx.shadowOffsetY = soy + BIG * m.b;
    ctx.strokeStyle = shCss;
    ctx.lineWidth = hollowStrokeWidth + (spread || 0) * 2;
    ctx.lineJoin = 'round';
    ctx.stroke(p2d);
  } else {
    // Filled or semi-transparent box: clip out interior via evenodd so exterior shadow never muddies inside
    const clip = new Path2D();
    clip.rect(-BIG, -BIG, BIG * 2, BIG * 2);
    clip.addPath(p2d);
    ctx.clip(clip, 'evenodd');
    ctx.translate(-BIG, 0);
    ctx.shadowColor = shCss;
    ctx.shadowBlur = (blur || 0) * effScale;
    ctx.shadowOffsetX = sox + BIG * m.a;
    ctx.shadowOffsetY = soy + BIG * m.b;
    ctx.fillStyle = shCss;
    ctx.fill(p2d);
    if (spread > 0) {
      ctx.strokeStyle = shCss;
      ctx.lineWidth = spread * 2;
      ctx.lineJoin = 'round';
      ctx.stroke(p2d);
    }
  }
  ctx.restore();
}

function tfDrawBoxDecoration(ctx, dec, rect) {
  if (!dec) return;
  const pad = dec.paddingPx || { top: 0, right: 0, bottom: 0, left: 0 };
  const x = rect.x - pad.left, y = rect.y - pad.top;
  const w = rect.width + pad.left + pad.right, h = rect.height + pad.top + pad.bottom;
  const r = Math.min(dec.radiusPx ?? 0, w * 0.5, h * 0.5);
  const path = new Path2D();
  path.roundRect(x, y, w, h, r);
  const hasFill = Boolean(dec.fill) && (dec.fill.kind !== 'solid' || tfParseColor(dec.fill.color).a > 1e-4);
  const hasBorder = Boolean(dec.border && dec.border.widthPx > 0 && tfParseColor(dec.border.color).a > 1e-4);
  const hollowW = !hasFill && hasBorder ? dec.border.widthPx : 0;
  if (dec.shadows && dec.shadows.length > 0 && (hasFill || hasBorder)) {
    for (const sh of dec.shadows) {
      const col = tfParseColor(sh.color);
      if (col.a <= 1e-4) continue;
      tfDrawPathShadow(ctx, path, col.css, sh.blurPx || 0, sh.offsetX || 0, sh.offsetY || 0, sh.spreadPx || 0, hollowW);
    }
  }
  if (dec.fill) {
    ctx.save();
    ctx.fillStyle = tfMakePaint(ctx, dec.fill, x, y, w, h);
    ctx.fill(path);
    ctx.restore();
  }
  if (dec.border && dec.border.widthPx > 0) {
    const bc = tfParseColor(dec.border.color);
    if (bc.a > 1e-4) {
      ctx.save();
      ctx.strokeStyle = bc.css;
      ctx.lineWidth = dec.border.widthPx;
      if (dec.border.style === 'dashed') ctx.setLineDash([dec.border.widthPx * 3, dec.border.widthPx * 2]);
      else if (dec.border.style === 'dotted') { ctx.lineCap = 'round'; ctx.setLineDash([0.01, dec.border.widthPx * 2]); }
      ctx.stroke(path);
      ctx.restore();
    }
  }
}

function tfDrawCaptionBox(ctx, pathD, boxSpec) {
  if (!pathD || !boxSpec) return;
  const p2d = new Path2D(pathD);
  const bg = tfParseColor(boxSpec.background);
  const bd = tfParseColor(boxSpec.borderColor);
  const sh = boxSpec.shadow;
  const hollowW = (bg.a <= 1e-4 && boxSpec.borderWidth > 0 && bd.a > 1e-4) ? boxSpec.borderWidth : 0;
  if (sh && sh.opacity > 1e-4 && (bg.a > 1e-4 || hollowW > 0)) {
    const shCss = tfColorWithAlpha(sh.color, sh.opacity);
    tfDrawPathShadow(ctx, p2d, shCss, sh.blur || 0, sh.offsetX || 0, sh.offsetY || 0, sh.spread || 0, hollowW);
  }
  if (bg.a > 1e-4) {
    ctx.save();
    ctx.fillStyle = bg.css;
    ctx.fill(p2d);
    ctx.restore();
  }
  if (boxSpec.borderWidth > 0 && bd.a > 1e-4) {
    ctx.save();
    ctx.strokeStyle = bd.css;
    ctx.lineWidth = boxSpec.borderWidth;
    ctx.lineJoin = 'round';
    ctx.stroke(p2d);
    ctx.restore();
  }
}

function tfPaintRun(ctx, run, x, baselineY, box, opts) {
  const typo = run.typography;
  const paints = (opts && opts.paints !== undefined) ? opts.paints : (run.paints || []);
  const decoration = (opts && opts.decoration !== undefined) ? opts.decoration : run.decoration;
  const str = (opts && opts.text !== undefined) ? opts.text : tfTransformText(run.text, typo);
  const fontSize = typo?.fontSizePx ?? 64;
  const ascent = box.ascent ?? fontSize * 0.82;
  const m = ctx.getTransform();
  const effScale = Math.max(0.01, Math.hypot(m.a, m.b));

  ctx.save();
  if (opts && opts.opacity !== undefined) ctx.globalAlpha *= opts.opacity;
  tfApplyTypo(ctx, typo);

  if (run.inlineAdvancePx === undefined && str.length > 0 && paints.length > 0) {
    for (let i = 0; i < paints.length; i++) {
      const layer = paints[i];
      if (layer.kind === 'box') {
        const decBox = { x: box.x, y: box.boxY ?? box.y, width: box.width, height: box.boxHeight ?? box.height };
        tfDrawBoxDecoration(ctx, layer.decoration, decBox);
        tfApplyTypo(ctx, typo);
        continue;
      }
      if (layer.kind === 'long-shadow') {
        const col = tfParseColor(layer.color);
        if (col.a <= 1e-4 || layer.distancePx <= 0) continue;
        const rad = (layer.angleDeg * Math.PI) / 180;
        const dx = Math.cos(rad) * layer.distancePx;
        const dy = Math.sin(rad) * layer.distancePx;
        const steps = Math.min(128, Math.max(1, layer.steps || Math.ceil(layer.distancePx)));
        if (col.a >= 0.995) {
          ctx.fillStyle = col.opaque;
          for (let s = steps; s >= 1; s--) {
            ctx.fillText(str, x + (dx * s) / steps, baselineY + (dy * s) / steps);
          }
        } else {
          const pad = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) + fontSize * 0.6);
          const rw = box.width + pad * 2, rh = box.height + pad * 2;
          const [sw, sh] = tfEnsureScratch(_tfScratchA, rw * effScale, rh * effScale);
          const sx = sw / rw, sy = sh / rh;
          _tfScratchACtx.setTransform(1, 0, 0, 1, 0, 0);
          _tfScratchACtx.clearRect(0, 0, sw, sh);
          _tfScratchACtx.scale(sx, sy);
          tfApplyTypo(_tfScratchACtx, typo);
          _tfScratchACtx.fillStyle = col.opaque;
          const lx = (x - box.x) + pad, ly = (baselineY - box.y) + pad;
          for (let s = steps; s >= 1; s--) {
            _tfScratchACtx.fillText(str, lx + (dx * s) / steps, ly + (dy * s) / steps);
          }
          ctx.save();
          ctx.globalAlpha *= col.a;
          ctx.drawImage(_tfScratchA, box.x - pad, box.y - pad, rw, rh);
          ctx.restore();
        }
        continue;
      }
      if (layer.kind === 'shadow' || layer.kind === 'glow') {
        const col = tfParseColor(layer.color);
        if (col.a <= 1e-4) continue;
        const ox = layer.kind === 'shadow' ? (layer.offsetX || 0) : 0;
        const oy = layer.kind === 'shadow' ? (layer.offsetY || 0) : 0;
        const blur = layer.blurPx || 0;
        const spread = layer.spreadPx || 0;
        const pad = Math.ceil(blur * _TF_BLUR_SUPPORT_RATIO + spread + fontSize * 0.6);
        const rw = box.width + pad * 2, rh = box.height + pad * 2;
        const [sw, sh] = tfEnsureScratch(_tfScratchA, rw * effScale, rh * effScale);
        const sx = sw / rw, sy = sh / rh;
        _tfScratchACtx.setTransform(1, 0, 0, 1, 0, 0);
        _tfScratchACtx.clearRect(0, 0, sw, sh);
        _tfScratchACtx.scale(sx, sy);
        tfApplyTypo(_tfScratchACtx, typo);
        const lx = (x - box.x) + pad, ly = (baselineY - box.y) + pad;
        if (spread > 0) {
          _tfScratchACtx.strokeStyle = col.opaque;
          _tfScratchACtx.lineWidth = spread * 2;
          _tfScratchACtx.lineJoin = 'round';
          _tfScratchACtx.miterLimit = 2;
          _tfScratchACtx.strokeText(str, lx, ly);
        }
        _tfScratchACtx.fillStyle = col.opaque;
        _tfScratchACtx.fillText(str, lx, ly);
        let drawSource = _tfScratchA;
        if (blur > 0 && 'filter' in _tfScratchBCtx) {
          tfEnsureScratch(_tfScratchB, sw, sh);
          _tfScratchBCtx.setTransform(1, 0, 0, 1, 0, 0);
          _tfScratchBCtx.clearRect(0, 0, sw, sh);
          _tfScratchBCtx.filter = 'blur(' + (blur * 0.5 * sx) + 'px)';
          _tfScratchBCtx.drawImage(_tfScratchA, 0, 0);
          _tfScratchBCtx.filter = 'none';
          if (layer.kind === 'glow') {
            // Match SVG <feComposite in="blurred" in2="blurred" operator="in"/> (alpha^2 tight neon falloff)
            _tfScratchACtx.setTransform(1, 0, 0, 1, 0, 0);
            _tfScratchACtx.clearRect(0, 0, sw, sh);
            _tfScratchACtx.globalCompositeOperation = 'source-over';
            _tfScratchACtx.drawImage(_tfScratchB, 0, 0);
            _tfScratchACtx.globalCompositeOperation = 'destination-in';
            _tfScratchACtx.drawImage(_tfScratchB, 0, 0);
            _tfScratchACtx.globalCompositeOperation = 'source-over';
            drawSource = _tfScratchA;
          } else {
            drawSource = _tfScratchB;
          }
        }
        ctx.save();
        ctx.globalAlpha *= col.a;
        if (blur > 0 && !('filter' in _tfScratchBCtx)) {
          ctx.shadowColor = col.opaque;
          ctx.shadowBlur = blur * effScale;
        }
        ctx.drawImage(drawSource, box.x - pad + ox, box.y - pad + oy, rw, rh);
        ctx.restore();
        continue;
      }
      if (layer.kind === 'stroke') {
        if (layer.widthPx <= 0) continue;
        let hasLaterOpaqueFill = false;
        if (ctx.globalAlpha >= 0.995) {
          for (let k = i + 1; k < paints.length; k++) {
            const nxt = paints[k];
            if (nxt.kind !== 'fill') continue;
            if (nxt.paint.kind === 'solid' && tfParseColor(nxt.paint.color).a >= 0.995) {
              hasLaterOpaqueFill = true;
              break;
            }
            if ((nxt.paint.kind === 'linear-gradient' || nxt.paint.kind === 'radial-gradient')
              && nxt.paint.stops.length > 0
              && nxt.paint.stops.every(st => tfParseColor(st.color).a * (st.opacity ?? 1) >= 0.995)) {
              hasLaterOpaqueFill = true;
              break;
            }
          }
        }
        if (layer.placement === 'outside' && !hasLaterOpaqueFill) {
          const pad = Math.ceil(layer.widthPx * 2 + fontSize * 0.5);
          const rw = box.width + pad * 2, rh = box.height + pad * 2;
          const [sw, sh] = tfEnsureScratch(_tfScratchA, rw * effScale, rh * effScale);
          const sx = sw / rw, sy = sh / rh;
          _tfScratchACtx.setTransform(1, 0, 0, 1, 0, 0);
          _tfScratchACtx.clearRect(0, 0, sw, sh);
          _tfScratchACtx.scale(sx, sy);
          tfApplyTypo(_tfScratchACtx, typo);
          const lx = (x - box.x) + pad, ly = (baselineY - box.y) + pad;
          _tfScratchACtx.strokeStyle = tfMakePaint(_tfScratchACtx, layer.paint, pad, pad, box.width, box.height);
          _tfScratchACtx.lineWidth = layer.widthPx * 2;
          _tfScratchACtx.lineJoin = 'round';
          _tfScratchACtx.miterLimit = 2;
          _tfScratchACtx.strokeText(str, lx, ly);
          _tfScratchACtx.globalCompositeOperation = 'destination-out';
          _tfScratchACtx.fillStyle = '#000000';
          _tfScratchACtx.fillText(str, lx, ly);
          _tfScratchACtx.globalCompositeOperation = 'source-over';
          ctx.drawImage(_tfScratchA, box.x - pad, box.y - pad, rw, rh);
        } else {
          ctx.save();
          ctx.strokeStyle = tfMakePaint(ctx, layer.paint, box.x, box.y, box.width, box.height);
          ctx.lineWidth = layer.placement === 'outside' ? layer.widthPx * 2 : layer.widthPx;
          ctx.lineJoin = 'round';
          ctx.miterLimit = 2;
          ctx.strokeText(str, x, baselineY);
          ctx.restore();
        }
        continue;
      }
      if (layer.kind === 'fill') {
        const fillStyle = tfMakePaint(ctx, layer.paint, box.x, box.y, box.width, box.height);
        ctx.fillStyle = fillStyle;
        ctx.fillText(str, x, baselineY);
      }
    }
  }

  if (decoration && decoration.thicknessPx > 0 && box.width > 0) {
    const dc = tfParseColor(decoration.color);
    if (dc.a > 1e-4) {
      ctx.strokeStyle = dc.css;
      const lines = decoration.line.split(' ');
      const th = decoration.thicknessPx;
      const st = decoration.style || 'solid';
      for (const ln of lines) {
        if (ln === 'underline') {
          const uy = baselineY + (decoration.offsetPx ?? Math.max(2, fontSize * 0.12)) + th * 0.5;
          tfDrawDecorationLine(ctx, x, uy, box.width, th, st);
        } else if (ln === 'overline') {
          tfDrawDecorationLine(ctx, x, box.y + th * 0.5, box.width, th, st);
        } else if (ln === 'line-through') {
          tfDrawDecorationLine(ctx, x, baselineY - ascent * 0.34, box.width, th, st);
        }
      }
    }
  }

  ctx.restore();
}

function tfLineUnionRectangles(rects, paddingX, paddingY, borderWidth) {
  const collected = rects.filter(r => r && r.right > r.left && r.bottom > r.top).map(r => ({ ...r }));
  collected.sort((left, right) => ((left.top + left.bottom) / 2) - ((right.top + right.bottom) / 2));
  const lines = [];
  for (const rect of collected) {
    let matched;
    for (const line of lines) {
      const overlap = Math.min(line.bottom, rect.bottom) - Math.max(line.top, rect.top);
      const minHeight = Math.min(line.bottom - line.top, rect.bottom - rect.top);
      if (minHeight > 0 && overlap > minHeight * 0.45) { matched = line; break; }
    }
    if (matched === undefined) lines.push({ ...rect });
    else {
      matched.left = Math.min(matched.left, rect.left);
      matched.right = Math.max(matched.right, rect.right);
      matched.top = Math.min(matched.top, rect.top);
      matched.bottom = Math.max(matched.bottom, rect.bottom);
    }
  }
  return lines.map(rect => ({
    left: rect.left - paddingX - borderWidth / 2,
    right: rect.right + paddingX + borderWidth / 2,
    top: rect.top - paddingY - borderWidth / 2,
    bottom: rect.bottom + paddingY + borderWidth / 2,
  }));
}

function tfLineUnionOutline(rectangles, authoredRadius) {
  if (rectangles.length === 0) return '';
  const xs = [...new Set(rectangles.flatMap(rect => [rect.left, rect.right]))].sort((a, b) => a - b);
  const ys = [...new Set(rectangles.flatMap(rect => [rect.top, rect.bottom]))].sort((a, b) => a - b);
  const cells = ys.slice(1).map((_, y) => xs.slice(1).map((_, x) => rectangles.some(rect =>
    rect.left <= xs[x] && rect.right >= xs[x + 1] && rect.top <= ys[y] && rect.bottom >= ys[y + 1])));
  const edges = new Map();
  const key = (x, y) => x + ',' + y;
  const add = (x, y, endX, endY) => {
    const id = key(x, y);
    const values = edges.get(id) || [];
    values.push([endX, endY]);
    edges.set(id, values);
  };
  for (let y = 0; y < cells.length; y += 1) for (let x = 0; x < cells[y].length; x += 1) {
    if (!cells[y][x]) continue;
    if (!cells[y - 1]?.[x]) add(x, y, x + 1, y);
    if (!cells[y]?.[x + 1]) add(x + 1, y, x + 1, y + 1);
    if (!cells[y + 1]?.[x]) add(x + 1, y + 1, x, y + 1);
    if (!cells[y]?.[x - 1]) add(x, y + 1, x, y);
  }
  const contours = [];
  while (edges.size > 0) {
    const start = edges.keys().next().value.split(',').map(Number);
    const points = [];
    let current = start, previous;
    do {
      points.push([xs[current[0]], ys[current[1]]]);
      const id = key(...current);
      const next = edges.get(id);
      let index = 0;
      if (next.length > 1 && previous !== undefined) {
        const dx = current[0] - previous[0], dy = current[1] - previous[1];
        index = next.findIndex(point => dx * (point[1] - current[1]) - dy * (point[0] - current[0]) > 0);
        if (index < 0) index = 0;
      }
      const target = next.splice(index, 1)[0];
      if (next.length === 0) edges.delete(id);
      previous = current;
      current = target;
    } while (current[0] !== start[0] || current[1] !== start[1]);
    const corners = points.filter((point, index) => {
      const before = points[(index + points.length - 1) % points.length];
      const after = points[(index + 1) % points.length];
      return (point[0] - before[0]) * (after[1] - point[1]) !== (point[1] - before[1]) * (after[0] - point[0]);
    });
    const rounded = corners.map((point, index) => {
      const before = corners[(index + corners.length - 1) % corners.length];
      const after = corners[(index + 1) % corners.length];
      const beforeLen = Math.hypot(point[0] - before[0], point[1] - before[1]);
      const afterLen = Math.hypot(after[0] - point[0], after[1] - point[1]);
      const radius = Math.min(authoredRadius, beforeLen / 2, afterLen / 2);
      return {
        start: [point[0] + (before[0] - point[0]) * radius / beforeLen, point[1] + (before[1] - point[1]) * radius / beforeLen],
        end: [point[0] + (after[0] - point[0]) * radius / afterLen, point[1] + (after[1] - point[1]) * radius / afterLen],
        radius,
        turn: (point[0] - before[0]) * (after[1] - point[1]) - (point[1] - before[1]) * (after[0] - point[0]),
      };
    });
    contours.push(rounded.map((corner, index) => (index === 0 ? 'M' : 'L') + corner.start.join(' ')
      + (corner.radius > 0 ? 'A' + corner.radius + ' ' + corner.radius + ' 0 0 '
        + (corner.turn > 0 ? 1 : 0) + ' ' + corner.end.join(' ') : '')).join(' ') + 'Z');
  }
  return contours.join(' ');
}

function tfFitRect(contentW, contentH, frame, noUpscale) {
  const fw = Math.max(1, frame.width), fh = Math.max(1, frame.height);
  const cw = Math.max(1e-3, contentW), ch = Math.max(1e-3, contentH);
  const fit = frame.fit || 'contain';
  let sx, sy;
  if (fit === 'fill') { sx = fw / cw; sy = fh / ch; }
  else if (fit === 'cover') { sx = sy = Math.max(fw / cw, fh / ch); }
  else {
    const s = Math.min(fw / cw, fh / ch);
    sx = sy = noUpscale ? Math.min(1, s) : s;
  }
  const cx = frame.contentX ?? 0.5, cy = frame.contentY ?? 0.5;
  return { sx, sy, ox: (fw - cw * sx) * cx, oy: (fh - ch * sy) * cy };
}

function tfLayoutLines(ctx, runs, align, rootTypo) {
  const defaultM = tfMeasureMetrics(ctx, '', rootTypo, undefined);
  const rawLines = [[]];
  for (const run of runs) {
    if (run.kind === 'break') { rawLines.push([]); continue; }
    const m = tfMeasureMetrics(ctx, run.text, run.typography, run.inlineAdvancePx);
    rawLines[rawLines.length - 1].push({ run, m });
  }
  const lines = [];
  let maxW = 0, totalH = 0;
  for (const items of rawLines) {
    let w = 0, ascent = defaultM.ascent, descent = defaultM.descent;
    let boxAsc = defaultM.boxAscent, boxDesc = defaultM.boxDescent, lineH = defaultM.lineH;
    if (items.length > 0) {
      ascent = 0; descent = 0; boxAsc = 0; boxDesc = 0; lineH = 0;
      for (const it of items) {
        w += it.m.width;
        if (it.m.ascent > ascent) ascent = it.m.ascent;
        if (it.m.descent > descent) descent = it.m.descent;
        if (it.m.boxAscent > boxAsc) boxAsc = it.m.boxAscent;
        if (it.m.boxDescent > boxDesc) boxDesc = it.m.boxDescent;
        if (it.m.lineH > lineH) lineH = it.m.lineH;
      }
    }
    const h = Math.max(lineH, boxAsc + boxDesc);
    const baseline = (h - (boxAsc + boxDesc)) * 0.5 + boxAsc;
    lines.push({ items, width: w, height: h, baseline, y: totalH, boxAsc, boxDesc });
    if (w > maxW) maxW = w;
    totalH += h;
  }
  const contentW = Math.max(1, maxW);
  const contentH = Math.max(1, totalH);
  const placed = [];
  for (const line of lines) {
    let cursorX = align === 'center' ? (contentW - line.width) * 0.5
      : align === 'right' ? (contentW - line.width) : 0;
    for (const it of line.items) {
      const baselineY = line.y + line.baseline;
      placed.push({
        run: it.run,
        text: it.m.text,
        x: cursorX,
        y: line.y,
        width: it.m.width,
        height: line.height,
        baselineY,
        boxY: baselineY - it.m.boxAscent,
        boxHeight: it.m.boxAscent + it.m.boxDescent,
        ascent: it.m.ascent,
        descent: it.m.descent,
        boxAscent: it.m.boxAscent,
        boxDescent: it.m.boxDescent,
        fontSize: it.m.fontSize,
      });
      cursorX += it.m.width;
    }
  }
  return { placed, contentW, contentH, lines };
}

function tfSplitFlowTokens(run, wrapMode) {
  if (wrapMode === 'none' || run.inlineAdvancePx !== undefined || run.text.length === 0) {
    return [{ run, text: run.text }];
  }
  const lang = run.typography?.language || 'und';
  const gran = wrapMode === 'grapheme' ? 'grapheme' : 'word';
  const seg = new Intl.Segmenter(lang, { granularity: gran });
  const out = [];
  for (const part of seg.segment(run.text)) {
    out.push({ run, text: part.segment });
  }
  return out.length > 0 ? out : [{ run, text: run.text }];
}

function tfLayoutFlow(ctx, runs, placement, rootTypo) {
  const pad = placement.paddingPx;
  const innerW = Math.max(1, placement.size.width - pad.left - pad.right);
  const innerH = Math.max(1, placement.size.height - pad.top - pad.bottom);
  const cols = Math.max(1, placement.columns || 1);
  const colGap = placement.columnGapPx || 0;
  const colW = Math.max(1, (innerW - (cols - 1) * colGap) / cols);
  const defaultM = tfMeasureMetrics(ctx, '', rootTypo, undefined);

  const rawLines = [{ items: [], hardBreak: false }];
  let cursorW = 0;
  const pushToken = (run, text, m, allowWrap) => {
    const cur = rawLines[rawLines.length - 1];
    const isSpace = /^[\s]+$/u.test(text);
    if (allowWrap && cur.items.length > 0 && cursorW + m.width > colW + 1e-4 && !isSpace) {
      rawLines.push({ items: [{ run, text, m }], hardBreak: false });
      cursorW = m.width;
      return;
    }
    if (allowWrap && placement.wrap === 'word' && cur.items.length === 0 && m.width > colW + 1e-4 && text.length > 1) {
      const gSeg = new Intl.Segmenter(run.typography?.language || 'und', { granularity: 'grapheme' });
      for (const g of gSeg.segment(text)) {
        const gm = tfMeasureMetrics(ctx, g.segment, run.typography, undefined);
        const last = rawLines[rawLines.length - 1];
        if (last.items.length > 0 && cursorW + gm.width > colW + 1e-4) {
          rawLines.push({ items: [{ run, text: g.segment, m: gm }], hardBreak: false });
          cursorW = gm.width;
        } else {
          last.items.push({ run, text: g.segment, m: gm });
          cursorW += gm.width;
        }
      }
      return;
    }
    cur.items.push({ run, text, m });
    cursorW += m.width;
  };

  for (const run of runs) {
    if (run.kind === 'break') {
      rawLines[rawLines.length - 1].hardBreak = true;
      rawLines.push({ items: [], hardBreak: false });
      cursorW = 0;
      continue;
    }
    const tokens = tfSplitFlowTokens(run, placement.wrap);
    for (const tok of tokens) {
      const m = tfMeasureMetrics(ctx, tok.text, run.typography, run.inlineAdvancePx);
      pushToken(run, tok.text, m, placement.wrap !== 'none');
    }
  }
  rawLines[rawLines.length - 1].hardBreak = true;

  let lines = rawLines;
  let truncated = false;
  if (placement.overflow === 'ellipsis') {
    const maxL = placement.maxLines ?? 1;
    if (lines.length > maxL) {
      lines = lines.slice(0, maxL);
      truncated = true;
    }
  }

  // Trim trailing whitespace on wrapped lines and apply ellipsis if truncated
  for (let li = 0; li < lines.length; li++) {
    const ln = lines[li];
    if (!ln.hardBreak && ln.items.length > 1) {
      while (ln.items.length > 1 && /^[\s]+$/u.test(ln.items[ln.items.length - 1].text)) {
        ln.items.pop();
      }
    }
    if (truncated && li === lines.length - 1 && ln.items.length > 0) {
      const lastRun = ln.items[ln.items.length - 1].run;
      const ellM = tfMeasureMetrics(ctx, '…', lastRun.typography, undefined);
      let lineW = ln.items.reduce((s, it) => s + it.m.width, 0);
      while (ln.items.length > 0 && lineW + ellM.width > colW + 1e-4) {
        const pop = ln.items.pop();
        lineW -= pop.m.width;
        if (pop.text.length > 1) {
          const gSeg = new Intl.Segmenter(pop.run.typography?.language || 'und', { granularity: 'grapheme' });
          const gs = [...gSeg.segment(pop.text)].map(s => s.segment);
          let acc = '';
          for (const g of gs) {
            const tm = tfMeasureMetrics(ctx, acc + g, pop.run.typography, undefined);
            if (lineW + tm.width + ellM.width > colW + 1e-4) break;
            acc += g;
          }
          if (acc.length > 0) {
            const am = tfMeasureMetrics(ctx, acc, pop.run.typography, undefined);
            ln.items.push({ run: pop.run, text: acc, m: am });
            lineW += am.width;
          }
          break;
        }
      }
      ln.items.push({ run: lastRun, text: '…', m: ellM });
    }
  }

  const perCol = Math.max(1, Math.ceil(lines.length / cols));
  const placed = [];
  let maxUsedW = 0, maxUsedH = 0;
  for (let c = 0; c < cols; c++) {
    const colLines = lines.slice(c * perCol, (c + 1) * perCol);
    const colX = pad.left + c * (colW + colGap);
    let y = 0;
    const measuredCol = [];
    for (const ln of colLines) {
      let w = 0, ascent = defaultM.ascent, descent = defaultM.descent;
      let boxAsc = defaultM.boxAscent, boxDesc = defaultM.boxDescent, lineH = defaultM.lineH;
      if (ln.items.length > 0) {
        ascent = 0; descent = 0; boxAsc = 0; boxDesc = 0; lineH = 0;
        for (const it of ln.items) {
          w += it.m.width;
          if (it.m.ascent > ascent) ascent = it.m.ascent;
          if (it.m.descent > descent) descent = it.m.descent;
          if (it.m.boxAscent > boxAsc) boxAsc = it.m.boxAscent;
          if (it.m.boxDescent > boxDesc) boxDesc = it.m.boxDescent;
          if (it.m.lineH > lineH) lineH = it.m.lineH;
        }
      }
      const h = Math.max(lineH, boxAsc + boxDesc);
      const baseline = (h - (boxAsc + boxDesc)) * 0.5 + boxAsc;
      measuredCol.push({ ln, w, h, baseline, y });
      if (w > maxUsedW) maxUsedW = w;
      y += h;
    }
    if (y > maxUsedH) maxUsedH = y;
    const blockOffY = placement.blockAlign === 'center' ? pad.top + (innerH - y) * 0.5
      : placement.blockAlign === 'end' ? pad.top + (innerH - y) : pad.top;
    for (const ml of measuredCol) {
      const justify = placement.inlineAlign === 'justify' && !ml.ln.hardBreak && ml.ln.items.length > 1;
      const spaceIndices = [];
      if (justify) {
        for (let i = 0; i < ml.ln.items.length; i++) {
          if (/^[\s]+$/u.test(ml.ln.items[i].text)) spaceIndices.push(i);
        }
      }
      const extraPerSpace = (justify && spaceIndices.length > 0 && colW > ml.w) ? (colW - ml.w) / spaceIndices.length : 0;
      let cx = colX + (placement.inlineAlign === 'center' ? (colW - ml.w) * 0.5
        : placement.inlineAlign === 'right' ? (colW - ml.w) : 0);
      for (let i = 0; i < ml.ln.items.length; i++) {
        const it = ml.ln.items[i];
        const advance = it.m.width + (extraPerSpace > 0 && /^[\s]+$/u.test(it.text) ? extraPerSpace : 0);
        const baselineY = blockOffY + ml.y + ml.baseline;
        placed.push({
          run: it.run,
          text: it.m.text,
          x: cx,
          y: blockOffY + ml.y,
          width: it.m.width,
          height: ml.h,
          baselineY,
          boxY: baselineY - it.m.boxAscent,
          boxHeight: it.m.boxAscent + it.m.boxDescent,
          ascent: it.m.ascent,
          descent: it.m.descent,
          boxAscent: it.m.boxAscent,
          boxDescent: it.m.boxDescent,
          fontSize: it.m.fontSize,
        });
        cx += advance;
      }
    }
  }

  let scale = 1, scaleOx = placement.size.width * 0.5, scaleOy = pad.top;
  if (placement.overflow === 'shrink') {
    const totalUsedW = cols === 1 ? maxUsedW : innerW;
    scale = Math.max(placement.minimumScale ?? 0.25, Math.min(1, innerW / Math.max(1, totalUsedW), innerH / Math.max(1, maxUsedH)));
    scaleOy = placement.blockAlign === 'start' ? pad.top
      : placement.blockAlign === 'end' ? (placement.size.height - pad.bottom) : placement.size.height * 0.5;
  }
  return {
    placed,
    contentRect: { x: pad.left, y: pad.top, width: innerW, height: innerH },
    scale,
    scaleOx,
    scaleOy,
  };
}

function tfBuildPathLut(commands) {
  const segs = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;
  for (const cmd of commands) {
    if (cmd.kind === 'move') { cx = sx = cmd.x; cy = sy = cmd.y; }
    else if (cmd.kind === 'line') { segs.push({ kind: 'line', p0: [cx, cy], p1: [cmd.x, cmd.y] }); cx = cmd.x; cy = cmd.y; }
    else if (cmd.kind === 'quadratic') {
      segs.push({ kind: 'quad', p0: [cx, cy], c: [cmd.controlX, cmd.controlY], p1: [cmd.x, cmd.y] });
      cx = cmd.x; cy = cmd.y;
    } else if (cmd.kind === 'cubic') {
      segs.push({ kind: 'cubic', p0: [cx, cy], c1: [cmd.control1X, cmd.control1Y], c2: [cmd.control2X, cmd.control2Y], p1: [cmd.x, cmd.y] });
      cx = cmd.x; cy = cmd.y;
    } else if (cmd.kind === 'close') {
      if (Math.hypot(sx - cx, sy - cy) > 1e-6) segs.push({ kind: 'line', p0: [cx, cy], p1: [sx, sy] });
      cx = sx; cy = sy;
    }
  }
  const evalSeg = (s, u) => {
    const inv = 1 - u;
    if (s.kind === 'line') return [s.p0[0] + (s.p1[0] - s.p0[0]) * u, s.p0[1] + (s.p1[1] - s.p0[1]) * u];
    if (s.kind === 'quad') {
      return [
        inv * inv * s.p0[0] + 2 * inv * u * s.c[0] + u * u * s.p1[0],
        inv * inv * s.p0[1] + 2 * inv * u * s.c[1] + u * u * s.p1[1],
      ];
    }
    return [
      inv*inv*inv*s.p0[0] + 3*inv*inv*u*s.c1[0] + 3*inv*u*u*s.c2[0] + u*u*u*s.p1[0],
      inv*inv*inv*s.p0[1] + 3*inv*inv*u*s.c1[1] + 3*inv*u*u*s.c2[1] + u*u*u*s.p1[1],
    ];
  };
  const N = 64, luts = [], starts = [];
  let total = 0;
  for (const s of segs) {
    starts.push(total);
    const lut = new Float64Array(N + 1);
    let prev = s.p0, len = 0;
    for (let i = 1; i <= N; i++) {
      const pt = evalSeg(s, i / N);
      len += Math.hypot(pt[0] - prev[0], pt[1] - prev[1]);
      lut[i] = len;
      prev = pt;
    }
    luts.push(lut);
    total += len;
  }
  const pointAt = dist => {
    if (segs.length === 0) return [0, 0];
    const d = Math.max(0, Math.min(total, dist));
    let idx = segs.length - 1;
    for (let i = 0; i < segs.length; i++) {
      if (d <= starts[i] + luts[i][N] + 1e-9) { idx = i; break; }
    }
    const lut = luts[idx], local = d - starts[idx], L = lut[N];
    if (L <= 1e-9 || local <= 0) return evalSeg(segs[idx], 0);
    if (local >= L) return evalSeg(segs[idx], 1);
    let lo = 0, hi = N;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (lut[mid] <= local) lo = mid; else hi = mid; }
    const d0 = lut[lo], d1 = lut[hi];
    const u = (lo + (d1 > d0 ? (local - d0) / (d1 - d0) : 0)) / N;
    return evalSeg(segs[idx], u);
  };
  return {
    length: total,
    sampleAt(dist, reverse) {
      const d = Math.max(0, Math.min(total, dist));
      const delta = reverse ? -0.5 : 0.5;
      const p = pointAt(d);
      const a = pointAt(Math.max(0, Math.min(total, d - delta)));
      const b = pointAt(Math.max(0, Math.min(total, d + delta)));
      return { x: p[0], y: p[1], angle: Math.atan2(b[1] - a[1], b[0] - a[0]) };
    },
  };
}
`;
