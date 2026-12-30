import {
  defineComponent,
  msg,
  p,
  type HypitComponentLocalization,
  type NleAnimatedPath,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "shape.title": "形状",
      "shape.kind": "类型",
      "shape.kind.rectangle": "矩形",
      "shape.kind.circle": "圆形",
      "shape.kind.triangle": "三角形",
      "shape.kind.star": "星形",
      "shape.kind.capsule": "胶囊",
      "shape.kind.path": "自定义路径",
      "shape.path": "路径",
      "shape.fill": "填充",
      "shape.stroke": "描边",
      "shape.color": "颜色",
      "shape.opacity": "不透明度",
      "shape.stroke.width": "宽度",
      "shape.stroke.lineCap": "端点",
      "shape.stroke.lineCap.butt": "平头",
      "shape.stroke.lineCap.round": "圆头",
      "shape.stroke.lineCap.square": "方头",
      "shape.trim": "修剪路径",
      "shape.trim.start": "起点",
      "shape.trim.end": "终点",
      "shape.trim.offset": "偏移",
      "shape.repeater": "中继器",
      "shape.repeater.copies": "副本数",
      "shape.repeater.offset": "偏移",
      "shape.repeater.position": "位移",
      "shape.repeater.scale": "缩放",
      "shape.repeater.rotation": "旋转",
      "shape.repeater.startOpacity": "起始不透明度",
      "shape.repeater.endOpacity": "结束不透明度"
    },
    "zh-TW": {
      "shape.title": "形狀",
      "shape.kind": "類型",
      "shape.kind.rectangle": "矩形",
      "shape.kind.circle": "圓形",
      "shape.kind.triangle": "三角形",
      "shape.kind.star": "星形",
      "shape.kind.capsule": "膠囊",
      "shape.kind.path": "自訂路徑",
      "shape.path": "路徑",
      "shape.fill": "填滿",
      "shape.stroke": "描邊",
      "shape.color": "顏色",
      "shape.opacity": "不透明度",
      "shape.stroke.width": "寬度",
      "shape.stroke.lineCap": "端點",
      "shape.stroke.lineCap.butt": "平頭",
      "shape.stroke.lineCap.round": "圓頭",
      "shape.stroke.lineCap.square": "方頭",
      "shape.trim": "修剪路徑",
      "shape.trim.start": "起點",
      "shape.trim.end": "終點",
      "shape.trim.offset": "偏移",
      "shape.repeater": "重複器",
      "shape.repeater.copies": "副本數",
      "shape.repeater.offset": "偏移",
      "shape.repeater.position": "位移",
      "shape.repeater.scale": "縮放",
      "shape.repeater.rotation": "旋轉",
      "shape.repeater.startOpacity": "起始不透明度",
      "shape.repeater.endOpacity": "結束不透明度"
    },
    "en": {
      "shape.title": "Shape",
      "shape.kind": "Type",
      "shape.kind.rectangle": "Rectangle",
      "shape.kind.circle": "Circle",
      "shape.kind.triangle": "Triangle",
      "shape.kind.star": "Star",
      "shape.kind.capsule": "Capsule",
      "shape.kind.path": "Path",
      "shape.path": "Path",
      "shape.fill": "Fill",
      "shape.stroke": "Stroke",
      "shape.color": "Color",
      "shape.opacity": "Opacity",
      "shape.stroke.width": "Width",
      "shape.stroke.lineCap": "Line Cap",
      "shape.stroke.lineCap.butt": "Butt",
      "shape.stroke.lineCap.round": "Round",
      "shape.stroke.lineCap.square": "Square",
      "shape.trim": "Trim Paths",
      "shape.trim.start": "Start",
      "shape.trim.end": "End",
      "shape.trim.offset": "Offset",
      "shape.repeater": "Repeater",
      "shape.repeater.copies": "Copies",
      "shape.repeater.offset": "Offset",
      "shape.repeater.position": "Position",
      "shape.repeater.scale": "Scale",
      "shape.repeater.rotation": "Rotation",
      "shape.repeater.startOpacity": "Start Opacity",
      "shape.repeater.endOpacity": "End Opacity"
    },
    "ja": {
      "shape.title": "シェイプ",
      "shape.kind": "種類",
      "shape.kind.rectangle": "長方形",
      "shape.kind.circle": "円",
      "shape.kind.triangle": "三角形",
      "shape.kind.star": "星",
      "shape.kind.capsule": "カプセル",
      "shape.kind.path": "パス",
      "shape.path": "パス",
      "shape.fill": "塗り",
      "shape.stroke": "線",
      "shape.color": "カラー",
      "shape.opacity": "不透明度",
      "shape.stroke.width": "線幅",
      "shape.stroke.lineCap": "線端",
      "shape.stroke.lineCap.butt": "フラット",
      "shape.stroke.lineCap.round": "丸型",
      "shape.stroke.lineCap.square": "突出",
      "shape.trim": "パスのトリミング",
      "shape.trim.start": "開始点",
      "shape.trim.end": "終了点",
      "shape.trim.offset": "オフセット",
      "shape.repeater": "リピーター",
      "shape.repeater.copies": "コピー数",
      "shape.repeater.offset": "オフセット",
      "shape.repeater.position": "位置",
      "shape.repeater.scale": "スケール",
      "shape.repeater.rotation": "回転",
      "shape.repeater.startOpacity": "開始不透明度",
      "shape.repeater.endOpacity": "終了不透明度"
    },
    "ko": {
      "shape.title": "도형",
      "shape.kind": "유형",
      "shape.kind.rectangle": "사각형",
      "shape.kind.circle": "원",
      "shape.kind.triangle": "삼각형",
      "shape.kind.star": "별",
      "shape.kind.capsule": "캡슐",
      "shape.kind.path": "패스",
      "shape.path": "패스",
      "shape.fill": "채우기",
      "shape.stroke": "선",
      "shape.color": "색상",
      "shape.opacity": "불투명도",
      "shape.stroke.width": "두께",
      "shape.stroke.lineCap": "선 끝",
      "shape.stroke.lineCap.butt": "평평함",
      "shape.stroke.lineCap.round": "둥글게",
      "shape.stroke.lineCap.square": "사각",
      "shape.trim": "패스 다듬기",
      "shape.trim.start": "시작",
      "shape.trim.end": "끝",
      "shape.trim.offset": "오프셋",
      "shape.repeater": "리피터",
      "shape.repeater.copies": "복제 수",
      "shape.repeater.offset": "오프셋",
      "shape.repeater.position": "위치",
      "shape.repeater.scale": "크기",
      "shape.repeater.rotation": "회전",
      "shape.repeater.startOpacity": "시작 불투명도",
      "shape.repeater.endOpacity": "끝 불투명도"
    },
    "es": {
      "shape.title": "Forma",
      "shape.kind": "Tipo",
      "shape.kind.rectangle": "Rectángulo",
      "shape.kind.circle": "Círculo",
      "shape.kind.triangle": "Triángulo",
      "shape.kind.star": "Estrella",
      "shape.kind.capsule": "Cápsula",
      "shape.kind.path": "Trazado",
      "shape.path": "Trazado",
      "shape.fill": "Relleno",
      "shape.stroke": "Trazo",
      "shape.color": "Color",
      "shape.opacity": "Opacidad",
      "shape.stroke.width": "Ancho",
      "shape.stroke.lineCap": "Extremo",
      "shape.stroke.lineCap.butt": "Plano",
      "shape.stroke.lineCap.round": "Redondeado",
      "shape.stroke.lineCap.square": "Cuadrado",
      "shape.trim": "Recortar trazados",
      "shape.trim.start": "Inicio",
      "shape.trim.end": "Fin",
      "shape.trim.offset": "Desplazamiento",
      "shape.repeater": "Repetidor",
      "shape.repeater.copies": "Copias",
      "shape.repeater.offset": "Desplazamiento",
      "shape.repeater.position": "Posición",
      "shape.repeater.scale": "Escala",
      "shape.repeater.rotation": "Rotación",
      "shape.repeater.startOpacity": "Opacidad inicial",
      "shape.repeater.endOpacity": "Opacidad final"
    },
    "fr": {
      "shape.title": "Forme",
      "shape.kind": "Type",
      "shape.kind.rectangle": "Rectangle",
      "shape.kind.circle": "Cercle",
      "shape.kind.triangle": "Triangle",
      "shape.kind.star": "Étoile",
      "shape.kind.capsule": "Capsule",
      "shape.kind.path": "Tracé",
      "shape.path": "Tracé",
      "shape.fill": "Remplissage",
      "shape.stroke": "Contour",
      "shape.color": "Couleur",
      "shape.opacity": "Opacité",
      "shape.stroke.width": "Épaisseur",
      "shape.stroke.lineCap": "Extrémité",
      "shape.stroke.lineCap.butt": "Plate",
      "shape.stroke.lineCap.round": "Arrondie",
      "shape.stroke.lineCap.square": "Carrée",
      "shape.trim": "Raccourcir les tracés",
      "shape.trim.start": "Début",
      "shape.trim.end": "Fin",
      "shape.trim.offset": "Décalage",
      "shape.repeater": "Répétition",
      "shape.repeater.copies": "Copies",
      "shape.repeater.offset": "Décalage",
      "shape.repeater.position": "Position",
      "shape.repeater.scale": "Échelle",
      "shape.repeater.rotation": "Rotation",
      "shape.repeater.startOpacity": "Opacité début",
      "shape.repeater.endOpacity": "Opacité fin"
    },
    "de": {
      "shape.title": "Form",
      "shape.kind": "Typ",
      "shape.kind.rectangle": "Rechteck",
      "shape.kind.circle": "Kreis",
      "shape.kind.triangle": "Dreieck",
      "shape.kind.star": "Stern",
      "shape.kind.capsule": "Kapsel",
      "shape.kind.path": "Pfad",
      "shape.path": "Pfad",
      "shape.fill": "Füllung",
      "shape.stroke": "Kontur",
      "shape.color": "Farbe",
      "shape.opacity": "Deckkraft",
      "shape.stroke.width": "Stärke",
      "shape.stroke.lineCap": "Linienende",
      "shape.stroke.lineCap.butt": "Flach",
      "shape.stroke.lineCap.round": "Rund",
      "shape.stroke.lineCap.square": "Eckig",
      "shape.trim": "Pfade trimmen",
      "shape.trim.start": "Anfang",
      "shape.trim.end": "Ende",
      "shape.trim.offset": "Versatz",
      "shape.repeater": "Wiederholen",
      "shape.repeater.copies": "Kopien",
      "shape.repeater.offset": "Versatz",
      "shape.repeater.position": "Position",
      "shape.repeater.scale": "Skalierung",
      "shape.repeater.rotation": "Drehung",
      "shape.repeater.startOpacity": "Start-Deckkraft",
      "shape.repeater.endOpacity": "End-Deckkraft"
    },
    "pt": {
      "shape.title": "Forma",
      "shape.kind": "Tipo",
      "shape.kind.rectangle": "Retângulo",
      "shape.kind.circle": "Círculo",
      "shape.kind.triangle": "Triângulo",
      "shape.kind.star": "Estrela",
      "shape.kind.capsule": "Cápsula",
      "shape.kind.path": "Caminho",
      "shape.path": "Caminho",
      "shape.fill": "Preenchimento",
      "shape.stroke": "Contorno",
      "shape.color": "Cor",
      "shape.opacity": "Opacidade",
      "shape.stroke.width": "Largura",
      "shape.stroke.lineCap": "Extremidade",
      "shape.stroke.lineCap.butt": "Plana",
      "shape.stroke.lineCap.round": "Arredondada",
      "shape.stroke.lineCap.square": "Quadrada",
      "shape.trim": "Aparar caminhos",
      "shape.trim.start": "Início",
      "shape.trim.end": "Fim",
      "shape.trim.offset": "Deslocamento",
      "shape.repeater": "Repetidor",
      "shape.repeater.copies": "Cópias",
      "shape.repeater.offset": "Deslocamento",
      "shape.repeater.position": "Posição",
      "shape.repeater.scale": "Escala",
      "shape.repeater.rotation": "Rotação",
      "shape.repeater.startOpacity": "Opacidade inicial",
      "shape.repeater.endOpacity": "Opacidade final"
    }
  }
};

function centeredSquarePlacement(canvas: { readonly width: number; readonly height: number }) {
  const edge = Math.min(canvas.width, canvas.height) * 0.24;
  return {
    frame: { width: edge, height: edge, fit: "fill" as const },
    transform: { x: (canvas.width - edge) / 2, y: (canvas.height - edge) / 2 },
  };
}

const capsuleIcon = {
  path: "M7 6h10a6 6 0 0 1 0 12H7a6 6 0 0 1 0-12Z",
  viewBox: "0 0 24 24",
} as const;

const pathIcon = {
  path: "M4 18C6 8 18 16 20 6",
  viewBox: "0 0 24 24",
} as const;

const defaultDiamondPath: NleAnimatedPath = {
  closed: true,
  points: [
    { p: [0.5, 0.08] },
    { p: [0.92, 0.5] },
    { p: [0.5, 0.92] },
    { p: [0.08, 0.5] },
  ],
};

const KAPPA = (4 * (Math.SQRT2 - 1)) / 3;

const STAR_INNER_RADIUS_RATIO = 0.42;

const ARC_LENGTH_LUT_STEPS = 64;

const shapeCanvasSetup = `
const KAPPA = ${KAPPA};
const STAR_INNER_RATIO = ${STAR_INNER_RADIUS_RATIO};
const LUT_STEPS = ${ARC_LENGTH_LUT_STEPS};
function buildPixelPath(kind, customPath, width, height, sw) {
  const inset = sw / 2, iw = Math.max(1, width - sw), ih = Math.max(1, height - sw);
  const cx = width / 2, cy = height / 2;
  if (kind === 'path') {
    return {
      closed: customPath.closed,
      points: customPath.points.map(pt => ({
        p: [pt.p[0] * width, pt.p[1] * height],
        in: pt.in ? [pt.in[0] * width, pt.in[1] * height] : undefined,
        out: pt.out ? [pt.out[0] * width, pt.out[1] * height] : undefined,
      })),
    };
  }
  if (kind === 'circle') {
    const rx = iw / 2, ry = ih / 2, kx = rx * KAPPA, ky = ry * KAPPA;
    return { closed: true, points: [
      { p: [cx, cy - ry], in: [-kx, 0], out: [kx, 0] },
      { p: [cx + rx, cy], in: [0, -ky], out: [0, ky] },
      { p: [cx, cy + ry], in: [kx, 0], out: [-kx, 0] },
      { p: [cx - rx, cy], in: [0, ky], out: [0, -ky] },
    ] };
  }
  if (kind === 'triangle') {
    return { closed: true, points: [{ p: [cx, inset] }, { p: [width - inset, height - inset] }, { p: [inset, height - inset] }] };
  }
  if (kind === 'star') {
    const outerRx = iw / 2, outerRy = ih / 2, innerRx = outerRx * STAR_INNER_RATIO, innerRy = outerRy * STAR_INNER_RATIO, pts = [];
    for (let i = 0; i < 10; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const rx = i % 2 === 0 ? outerRx : innerRx, ry = i % 2 === 0 ? outerRy : innerRy;
      pts.push({ p: [cx + Math.cos(a) * rx, cy + Math.sin(a) * ry] });
    }
    return { closed: true, points: pts };
  }
  if (kind === 'capsule') {
    const r = Math.min(iw, ih) / 2, kr = r * KAPPA;
    const x0 = inset, y0 = inset, x1 = width - inset, y1 = height - inset;
    return { closed: true, points: [
      { p: [x0 + r, y0], in: [-kr, 0] }, { p: [x1 - r, y0], out: [kr, 0] },
      { p: [x1, y0 + r], in: [0, -kr] }, { p: [x1, y1 - r], out: [0, kr] },
      { p: [x1 - r, y1], in: [kr, 0] }, { p: [x0 + r, y1], out: [-kr, 0] },
      { p: [x0, y1 - r], in: [0, kr] }, { p: [x0, y0 + r], out: [0, -kr] },
    ] };
  }
  return { closed: true, points: [{ p: [inset, inset] }, { p: [width - inset, inset] }, { p: [width - inset, height - inset] }, { p: [inset, height - inset] }] };
}
function pathToCubics(path) {
  const pts = path.points;
  if (!pts || pts.length < 2) return [];
  const n = path.closed ? pts.length : pts.length - 1, out = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    out.push([a.p, [a.p[0] + (a.out ? a.out[0] : 0), a.p[1] + (a.out ? a.out[1] : 0)], [b.p[0] + (b.in ? b.in[0] : 0), b.p[1] + (b.in ? b.in[1] : 0)], b.p]);
  }
  return out;
}
function evalCubicPt(s, u) {
  const inv = 1 - u, w0 = inv * inv * inv, w1 = 3 * inv * inv * u, w2 = 3 * inv * u * u, w3 = u * u * u;
  return [w0 * s[0][0] + w1 * s[1][0] + w2 * s[2][0] + w3 * s[3][0], w0 * s[0][1] + w1 * s[1][1] + w2 * s[2][1] + w3 * s[3][1]];
}
function splitCubicAt(s, u) {
  const L = (a, b) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  const p01 = L(s[0], s[1]), p12 = L(s[1], s[2]), p23 = L(s[2], s[3]);
  const p012 = L(p01, p12), p123 = L(p12, p23), mid = L(p012, p123);
  return [[s[0], p01, p012, mid], [mid, p123, p23, s[3]]];
}
function sliceCubic(s, u0, u1) {
  if (u0 <= 1e-6 && u1 >= 1 - 1e-6) return s;
  let cur = s, end = u1;
  if (u0 > 1e-6) { cur = splitCubicAt(cur, u0)[1]; end = (u1 - u0) / Math.max(1 - u0, 1e-9); }
  if (end < 1 - 1e-6) cur = splitCubicAt(cur, end)[0];
  return cur;
}
function trimCubics(segs, closed, startPct, endPct, offsetDeg) {
  if (!segs.length) return [];
  const s0 = Math.max(0, Math.min(1, Math.min(startPct, endPct) / 100));
  const s1 = Math.max(0, Math.min(1, Math.max(startPct, endPct) / 100));
  const span = s1 - s0;
  if (span <= 1e-6) return [];
  if (span >= 1 - 1e-6) return [segs];
  const N = LUT_STEPS, luts = [], starts = [];
  let total = 0;
  for (const seg of segs) {
    starts.push(total);
    const lut = new Float64Array(N + 1);
    let prev = seg[0], len = 0;
    for (let i = 1; i <= N; i++) {
      const pt = evalCubicPt(seg, i / N);
      len += Math.hypot(pt[0] - prev[0], pt[1] - prev[1]);
      lut[i] = len; prev = pt;
    }
    luts.push(lut); total += len;
  }
  if (total <= 1e-6) return [];
  const inv = (lut, d) => {
    const L = lut[N];
    if (L <= 1e-9 || d <= 0) return 0;
    if (d >= L) return 1;
    let lo = 0, hi = N;
    while (lo + 1 < hi) { const m = (lo + hi) >> 1; if (lut[m] <= d) lo = m; else hi = m; }
    const d0 = lut[lo], d1 = lut[hi];
    return (lo + (d1 > d0 ? (d - d0) / (d1 - d0) : 0)) / N;
  };
  const slice = (aD, bD) => {
    const out = [];
    for (let i = 0; i < segs.length; i++) {
      const lut = luts[i], st = starts[i], en = st + lut[N];
      if (en <= aD + 1e-9 || st >= bD - 1e-9) continue;
      const u0 = inv(lut, Math.max(0, aD - st)), u1 = inv(lut, Math.min(lut[N], bD - st));
      if (u1 > u0 + 1e-6) out.push(sliceCubic(segs[i], u0, u1));
    }
    return out;
  };
  const shift = (((offsetDeg / 360) % 1) + 1) % 1;
  const aF = (s0 + shift) % 1, bF = aF + span;
  if (bF <= 1 + 1e-6) { const p = slice(aF * total, Math.min(1, bF) * total); return p.length ? [p] : []; }
  const p1 = slice(aF * total, total), p2 = slice(0, (bF - 1) * total);
  if (closed) { const m = p1.concat(p2); return m.length ? [m] : []; }
  const res = []; if (p1.length) res.push(p1); if (p2.length) res.push(p2); return res;
}
function cubicsToPath2D(subpaths, closeFull) {
  const p2d = new Path2D();
  for (const segs of subpaths) {
    if (!segs.length) continue;
    p2d.moveTo(segs[0][0][0], segs[0][0][1]);
    for (const s of segs) p2d.bezierCurveTo(s[1][0], s[1][1], s[2][0], s[2][1], s[3][0], s[3][1]);
    if (closeFull) p2d.closePath();
  }
  return p2d;
}
const ctx = canvas.getContext('2d');
return (_time, density, renderCtx) => {
  const P = (name, fb) => renderCtx.param(name, fb);
  const w = data.width, h = data.height, cx = w * 0.5, cy = h * 0.5;
  const kind = P('kind', data.kind);
  const customPath = P('path', data.path);
  const fillColor = P('fill.color', data.fill.color);
  const fillOpacity = Math.max(0, Math.min(1, P('fill.opacity', data.fill.opacity)));
  const strokeColor = P('stroke.color', data.stroke.color);
  const strokeWidth = Math.max(0, P('stroke.width', data.stroke.width));
  const lineCap = P('stroke.lineCap', data.stroke.lineCap);
  const trimStart = P('trim.start', data.trim.start);
  const trimEnd = P('trim.end', data.trim.end);
  const trimOffset = P('trim.offset', data.trim.offset);
  const copies = Math.max(1, Math.min(64, Math.round(P('repeater.copies', data.repeater.copies))));
  const repOffset = P('repeater.offset', data.repeater.offset);
  const repPos = P('repeater.position', data.repeater.position);
  const repPosX = P('repeater.position.0', repPos[0]);
  const repPosY = P('repeater.position.1', repPos[1]);
  const repScale = P('repeater.scale', data.repeater.scale);
  const repScaleX = Math.max(0.01, P('repeater.scale.0', repScale[0]));
  const repScaleY = Math.max(0.01, P('repeater.scale.1', repScale[1]));
  const repRot = P('repeater.rotation', data.repeater.rotation);
  const startOp = Math.max(0, Math.min(100, P('repeater.startOpacity', data.repeater.startOpacity))) / 100;
  const endOp = Math.max(0, Math.min(100, P('repeater.endOpacity', data.repeater.endOpacity))) / 100;

  const pixelPath = buildPixelPath(kind, customPath, w, h, strokeWidth);
  const fullSegs = pathToCubics(pixelPath);
  const trimmed = trimCubics(fullSegs, pixelPath.closed, trimStart, trimEnd, trimOffset);
  const isTrimmed = Math.abs(Math.max(trimStart, trimEnd) - Math.min(trimStart, trimEnd)) < 99.999;
  const p2d = cubicsToPath2D(trimmed, pixelPath.closed && !isTrimmed);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.scale(density, density);
  const padL = renderCtx?.outset?.left ?? 0;
  const padT = renderCtx?.outset?.top ?? 0;
  if (padL !== 0 || padT !== 0) ctx.translate(padL, padT);
  ctx.lineJoin = 'round';
  ctx.lineCap = lineCap || 'round';

  for (let i = 0; i < copies; i++) {
    const k = i + repOffset;
    const t = copies <= 1 ? 0 : i / (copies - 1);
    const copyOp = startOp + (endOp - startOp) * t;
    if (copyOp <= 1e-5) continue;
    ctx.save();
    ctx.translate(cx + repPosX * k, cy + repPosY * k);
    if (repRot !== 0) ctx.rotate((repRot * k * Math.PI) / 180);
    if (repScaleX !== 1 || repScaleY !== 1) ctx.scale(Math.pow(repScaleX, k), Math.pow(repScaleY, k));
    ctx.translate(-cx, -cy);
    if (fillOpacity > 1e-5 && trimmed.length > 0) {
      ctx.globalAlpha = fillOpacity * copyOp;
      ctx.fillStyle = fillColor;
      ctx.fill(p2d);
    }
    if (strokeWidth > 1e-5 && trimmed.length > 0) {
      ctx.globalAlpha = copyOp;
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = strokeWidth;
      ctx.stroke(p2d);
    }
    ctx.restore();
  }
};
`;

export default defineComponent({
  title: msg("shape.title", "Shape"),
  localization,
  timeline: "stamp",
  duration: 5,
  placement: centeredSquarePlacement,
  props: {
      kind: p.select({
        label: msg("shape.kind", "Type"),
        default: "rectangle",
        display: "segments",
        options: [
          { value: "rectangle", label: msg("shape.kind.rectangle", "Rectangle"), icon: "square" },
          { value: "circle", label: msg("shape.kind.circle", "Circle"), icon: "circle" },
          { value: "triangle", label: msg("shape.kind.triangle", "Triangle"), icon: "triangle" },
          { value: "star", label: msg("shape.kind.star", "Star"), icon: "star" },
          { value: "capsule", label: msg("shape.kind.capsule", "Capsule"), icon: capsuleIcon },
          { value: "path", label: msg("shape.kind.path", "Path"), icon: pathIcon },
        ],
      }),
      path: p.path({
        label: msg("shape.path", "Path"),
        default: defaultDiamondPath,
        animatable: true,
      }),
      fill: p.group({
        label: msg("shape.fill", "Fill"),
        fields: {
          color: p.color({ label: msg("shape.color", "Color"), default: "#ffffff", animatable: true }),
          opacity: p.number({ label: msg("shape.opacity", "Opacity"), default: 1, min: 0, max: 1, step: 0.01, slider: true, animatable: true }),
        },
      }),
      stroke: p.group({
        label: msg("shape.stroke", "Stroke"),
        collapsed: true,
        fields: {
          color: p.color({ label: msg("shape.color", "Color"), default: "#e4434d", animatable: true }),
          width: p.number({ label: msg("shape.stroke.width", "Width"), default: 0, min: 0, max: 64, step: 1, unit: "px", slider: true, animatable: true }),
          lineCap: p.select({
            label: msg("shape.stroke.lineCap", "Line Cap"),
            default: "round",
            display: "segments",
            options: [
              { value: "butt", label: msg("shape.stroke.lineCap.butt", "Butt") },
              { value: "round", label: msg("shape.stroke.lineCap.round", "Round") },
              { value: "square", label: msg("shape.stroke.lineCap.square", "Square") },
            ],
          }),
        },
      }),
      trim: p.group({
        label: msg("shape.trim", "Trim Paths"),
        collapsed: true,
        fields: {
          start: p.number({ label: msg("shape.trim.start", "Start"), default: 0, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
          end: p.number({ label: msg("shape.trim.end", "End"), default: 100, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
          offset: p.number({ label: msg("shape.trim.offset", "Offset"), default: 0, min: -3600, max: 3600, step: 1, unit: "°", animatable: true }),
        },
      }),
      repeater: p.group({
        label: msg("shape.repeater", "Repeater"),
        collapsed: true,
        fields: {
          copies: p.number({ label: msg("shape.repeater.copies", "Copies"), default: 1, min: 1, max: 64, step: 1, slider: true, animatable: true }),
          offset: p.number({ label: msg("shape.repeater.offset", "Offset"), default: 0, min: -64, max: 64, step: 0.1, animatable: true }),
          position: p.vec2({ label: msg("shape.repeater.position", "Position"), default: [0, 0], prefixes: ["X", "Y"], min: -2048, max: 2048, step: 1, unit: "px", animatable: true }),
          scale: p.vec2({ label: msg("shape.repeater.scale", "Scale"), default: [1, 1], prefixes: ["X", "Y"], min: 0.01, max: 10, step: 0.01, animatable: true }),
          rotation: p.number({ label: msg("shape.repeater.rotation", "Rotation"), default: 0, min: -3600, max: 3600, step: 1, unit: "°", animatable: true }),
          startOpacity: p.number({ label: msg("shape.repeater.startOpacity", "Start Opacity"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
          endOpacity: p.number({ label: msg("shape.repeater.endOpacity", "End Opacity"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
        },
      }),
    },
  render: ({ props, animated, sourceSize }) => {
      const width = sourceSize?.width ?? 200;
      const height = sourceSize?.height ?? 200;
      const copiesBounds = animated.numberBounds("repeater.copies", props.repeater.copies);
      const maxCopies = Math.max(1, Math.min(64, Math.round(copiesBounds.max)));
      const offsetBounds = animated.numberBounds("repeater.offset", props.repeater.offset);
      const [posXBounds, posYBounds] = animated.vec2Bounds("repeater.position", props.repeater.position);
      const [scaleXBounds, scaleYBounds] = animated.vec2Bounds("repeater.scale", props.repeater.scale);
      const rotBounds = animated.numberBounds("repeater.rotation", props.repeater.rotation);
      const strokeBounds = animated.numberBounds("stroke.width", props.stroke.width);
      const maxStrokePad = Math.max(0, strokeBounds.max) * 0.5;
      const cx = width * 0.5;
      const cy = height * 0.5;
      // Compute local base shape half-extents relative to (cx, cy).
      let baseMinX = 0, baseMaxX = width, baseMinY = 0, baseMaxY = height;
      if (props.kind === "path" && props.path.points.length > 0) {
        baseMinX = Infinity; baseMaxX = -Infinity; baseMinY = Infinity; baseMaxY = -Infinity;
        for (const pt of props.path.points) {
          const px = pt.p[0] * width, py = pt.p[1] * height;
          if (px < baseMinX) baseMinX = px;
          if (px > baseMaxX) baseMaxX = px;
          if (py < baseMinY) baseMinY = py;
          if (py > baseMaxY) baseMaxY = py;
          if (pt.in !== undefined) {
            const ix = px + pt.in[0] * width, iy = py + pt.in[1] * height;
            if (ix < baseMinX) baseMinX = ix;
            if (ix > baseMaxX) baseMaxX = ix;
            if (iy < baseMinY) baseMinY = iy;
            if (iy > baseMaxY) baseMaxY = iy;
          }
          if (pt.out !== undefined) {
            const ox = px + pt.out[0] * width, oy = py + pt.out[1] * height;
            if (ox < baseMinX) baseMinX = ox;
            if (ox > baseMaxX) baseMaxX = ox;
            if (oy < baseMinY) baseMinY = oy;
            if (oy > baseMaxY) baseMaxY = oy;
          }
        }
      }
      const baseHalfX = Math.max(Math.abs(baseMinX - cx), Math.abs(baseMaxX - cx)) + maxStrokePad;
      const baseHalfY = Math.max(Math.abs(baseMinY - cy), Math.abs(baseMaxY - cy)) + maxStrokePad;
      const hasRotation = Math.abs(rotBounds.min) > 1e-6 || Math.abs(rotBounds.max) > 1e-6;
      const kCandidates = [offsetBounds.min, offsetBounds.max, (maxCopies - 1) + offsetBounds.min, (maxCopies - 1) + offsetBounds.max];
      const scaleXCandidates = [Math.max(0.01, scaleXBounds.min), Math.max(0.01, scaleXBounds.max)];
      const scaleYCandidates = [Math.max(0.01, scaleYBounds.min), Math.max(0.01, scaleYBounds.max)];
      let minX = 0, maxX = width, minY = 0, maxY = height;
      for (const k of kCandidates) {
        let maxSx = 1;
        for (const sx of scaleXCandidates) {
          const v = Math.pow(sx, k);
          if (Number.isFinite(v) && v > maxSx) maxSx = v;
        }
        let maxSy = 1;
        for (const sy of scaleYCandidates) {
          const v = Math.pow(sy, k);
          if (Number.isFinite(v) && v > maxSy) maxSy = v;
        }
        const scaledHalfX = baseHalfX * maxSx;
        const scaledHalfY = baseHalfY * maxSy;
        const halfX = hasRotation ? Math.hypot(scaledHalfX, scaledHalfY) : scaledHalfX;
        const halfY = hasRotation ? halfX : scaledHalfY;
        const dxA = posXBounds.min * k;
        const dxB = posXBounds.max * k;
        const dyA = posYBounds.min * k;
        const dyB = posYBounds.max * k;
        const copyMinX = cx + Math.min(dxA, dxB) - halfX;
        const copyMaxX = cx + Math.max(dxA, dxB) + halfX;
        const copyMinY = cy + Math.min(dyA, dyB) - halfY;
        const copyMaxY = cy + Math.max(dyA, dyB) + halfY;
        if (copyMinX < minX) minX = copyMinX;
        if (copyMaxX > maxX) maxX = copyMaxX;
        if (copyMinY < minY) minY = copyMinY;
        if (copyMaxY > maxY) maxY = copyMaxY;
      }
      const MAX_OUTSET = 4096;
      const outLeft = Math.min(MAX_OUTSET, Math.ceil(Math.max(0, -minX)));
      const outTop = Math.min(MAX_OUTSET, Math.ceil(Math.max(0, -minY)));
      const outRight = Math.min(MAX_OUTSET, Math.ceil(Math.max(0, maxX - width)));
      const outBottom = Math.min(MAX_OUTSET, Math.ceil(Math.max(0, maxY - height)));
      const outset = (outLeft > 0 || outTop > 0 || outRight > 0 || outBottom > 0)
        ? { top: outTop, right: outRight, bottom: outBottom, left: outLeft }
        : undefined;
      return {
        region: { x: 0, y: 0, width, height },
        visual: {
          kind: "canvas",
          setup: shapeCanvasSetup,
          ...(outset === undefined ? {} : { outset }),
          data: {
            width,
            height,
            kind: props.kind,
            path: props.path,
            fill: props.fill,
            stroke: props.stroke,
            trim: props.trim,
            repeater: props.repeater,
          },
          temporal: { mode: animated.any ? "pure" : "static" },
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
      };
    },
});
