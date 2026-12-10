import {
  defineComponent,
  definePack,
  h,
  msg,
  p,
  rawHtml,
  type NleAnimatedPath,
  type NlePathPoint,
} from "@hypit/nle/sdk";
import { pictureElementsLocalization } from "./localization.js";

const packageName = "@hypit/picture-elements";

const hypitSymbolPath = "M303.78 277.82c-5.98-8.63-15.83-13.77-26.32-13.77h-93.41c-12.28 0-24.92 7.44-29.6 18.8l-28.26 75.82c-4.6 11.25-4.54 24.05 2.22 34.16 6.79 10.15 19.36 16.15 31.57 16.15h85.98c14.12 0 26.9-8.88 31.84-22.1l29.69-79.57c3.67-9.84 2.29-20.86-3.69-29.48Zm-51.76 99.43c-.94 2.52-3.39 4.22-6.08 4.22h-83.45c-4.34 0-6.68-2.8-7.49-3.99s-2.5-4.43-.84-8.44l23.85-66.24c2.29-6.35 8.08-10.87 14.82-11.22.33-.02.67-.02 1.02-.02h75.41s12.51 1.42 9.29 14.61l-26.53 71.09ZM106.85 361.73s-22.36-11.59-17.66-32.66l29.67-82.23c4.78-13.25 17.36-22.09 31.45-22.09h95.02c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H161.96c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Zm-33.55-38.46s-22.37-11.59-17.66-32.66l29.67-82.23c4.79-13.25 17.37-22.09 31.45-22.09h89.91c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H128.43c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Z";

const hypitWordmarkMarkup = `<g>
  <rect x="692.47" y="276.19" width="19.22" height="90.09" rx="4.12"/>
  <path d="M462.31 293.32c-4.51-11.11-12.93-15.68-28.26-17.66-15.52-2-31.17 1.58-36.41 2.96V240.2c0-2.22-1.8-4.02-4.02-4.02h-11.19c-2.22 0-4.02 1.8-4.02 4.02v123.26c0 2.22 1.8 4.02 4.02 4.02h11.19c2.22 0 4.02-1.8 4.02-4.02v-66.25c3.68-1.46 16.84-6.13 30.89-4.57 12.12 1.35 15.81 10.13 16.92 14.75.32 1.33.47 2.68.47 4.03v53.36c0 1.49 1.2 2.68 2.68 2.68h13.65c1.49 0 2.68-1.2 2.68-2.68V307.4c0-4.82-.82-9.63-2.63-14.09Z"/>
  <path d="M568.55 346.34v-67.42c0-1.57-1.27-2.85-2.85-2.85h-14.66c-1.57 0-2.85 1.27-2.85 2.85v64.51c0 .58-.19 1.16-.58 1.6-1.62 1.88-7.33 6.23-25.19 5.92-2.22.05-6.37-.58-8.51-1.13-14.03-3.61-12.62-17.41-12.62-33.16v-37.73c0-1.57-1.27-2.85-2.85-2.85h-13.68c-1.57 0-2.85 1.27-2.85 2.85v57.63s-2.72 24.49 25.91 30.92c0 0 3.11.67 7.45 1.01 3.13.16 8.78.27 14.27-.42 6.97-.77 13.42-2.51 17.37-5.02 0 0-1.77 20.45-18.82 23.73-9.86 1.13-24.24-.46-31.62-1.65-2.22-.36-4.33 1.06-4.84 3.24l-2.55 10.92c-.49 2.08.99 4.09 3.1 4.28 7.44.63 23.6 1.84 34.54 1.37 14.62-.61 26.8-6.24 34.06-21.17 7.26-14.93 5.93-37.54 5.93-37.54Z"/>
  <path d="M674.19 297.63c-8.46-21.2-28.09-21.76-37.64-22.58-7.78-.66-37.08.93-47.69 1.54-2.17.13-3.86 1.92-3.86 4.1v119.88c0 1.74 1.41 3.14 3.14 3.14h14.17c1.74 0 3.14-1.41 3.14-3.14v-34.16c45.01 4.23 52.91-1.5 60.82-8.86 8.8-8.2 15.13-37.91 7.91-59.92Zm-17.73 33.19c-.27 4.64-1.91 18-19.5 19.22-17.59 1.23-31.5-2.32-31.5-2.32v-54.21c4.62-.18 16.65-.61 25.09-.61 10.64 0 15.27 1.5 21.82 8.32s4.37 24.96 4.09 29.59Z"/>
  <path d="M784.34 292.92c1.41 0 2.56-1.15 2.56-2.56v-11.6c0-1.41-1.15-2.56-2.56-2.56h-27.3v-19.11c0-1.32-1.07-2.38-2.38-2.38h-14.87c-1.32 0-2.38 1.07-2.38 2.38v19.11h-10.74c-1.41 0-2.56 1.15-2.56 2.56v11.6c0 1.41 1.15 2.56 2.56 2.56h10.74v48.61c0 14.46 11.72 26.19 26.19 26.19h19.46c2.13 0 3.86-1.73 3.86-3.86v-9.69c0-2.13-1.73-3.86-3.86-3.86h-13.53c-6.9 0-12.48-5.59-12.48-12.48v-44.92h27.3Z"/>
</g>`;

const svgFillCss = ":scope > svg { position:absolute; inset:0; width:100%; height:100%; display:block }";

const hypitLogoSticker = defineComponent({
  id: "hypit-logo",
  title: msg("logo.title", "Hypit Logo"),
  role: "sticker",
  duration: 5,
  props: {
    variant: p.select({
      label: msg("logo.variant", "Style"),
      default: "mark",
      display: "segments",
      options: [
        {
          value: "mark",
          label: msg("logo.variant.mark", "Mark"),
          icon: { path: hypitSymbolPath, viewBox: "50 180 262 234", fill: true },
        },
        {
          value: "lockup",
          label: msg("logo.variant.lockup", "Full lockup"),
          icon: { path: "M3 7h6v10H3ZM12 9h9M12 15h7", viewBox: "0 0 24 24" },
        },
      ],
    }),
    color: p.color({ label: msg("logo.color", "Primary color"), default: "#ffffff" }),
    accent: p.color({ label: msg("logo.accent", "Accent color"), default: "#e4434d" }),
  },
  presets: [
    { id: "hypit-mark", title: msg("logo.preset.mark", "Hypit Mark"), props: { variant: "mark", color: "#ffffff", accent: "#e4434d" } },
    { id: "hypit-lockup", title: msg("logo.preset.lockup", "Hypit Logo"), props: { variant: "lockup", color: "#ffffff", accent: "#e4434d" } },
  ],
  render: ({ props }) => {
    if (props.variant === "lockup") {
      return {
        region: { x: 0, y: 0, width: 760, height: 240 },
        html: h(
          "svg",
          {
            viewBox: "45 178 755 240",
            preserveAspectRatio: "xMidYMid meet",
            fill: props.color,
            "aria-hidden": "true",
          },
          rawHtml(
            `<path d="${hypitSymbolPath}"/>${hypitWordmarkMarkup}<circle fill="${props.accent}" cx="703.1" cy="250.37" r="14.18"/>`,
          ),
        ),
        css: svgFillCss,
      };
    }
    return {
      region: { x: 0, y: 0, width: 262, height: 234 },
      html: h(
        "svg",
        {
          viewBox: "50 180 262 234",
          preserveAspectRatio: "xMidYMid meet",
          fill: props.color,
          "aria-hidden": "true",
        },
        rawHtml(`<path d="${hypitSymbolPath}"/>`),
      ),
      css: svgFillCss,
    };
  },
});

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

type CubicSeg = readonly [
  readonly [number, number],
  readonly [number, number],
  readonly [number, number],
  readonly [number, number],
];

const KAPPA = (4 * (Math.SQRT2 - 1)) / 3;
const STAR_INNER_RADIUS_RATIO = 0.42;
const ARC_LENGTH_LUT_STEPS = 64;

function buildPixelPath(
  kind: string,
  customPath: NleAnimatedPath,
  width: number,
  height: number,
  strokeWidth: number,
): NleAnimatedPath {
  const inset = strokeWidth / 2;
  const iw = Math.max(1, width - strokeWidth);
  const ih = Math.max(1, height - strokeWidth);
  const cx = width / 2;
  const cy = height / 2;
  if (kind === "path") {
    return {
      closed: customPath.closed,
      points: customPath.points.map((pt): NlePathPoint => ({
        p: [pt.p[0] * width, pt.p[1] * height],
        ...(pt.in === undefined ? {} : { in: [pt.in[0] * width, pt.in[1] * height] }),
        ...(pt.out === undefined ? {} : { out: [pt.out[0] * width, pt.out[1] * height] }),
      })),
    };
  }
  if (kind === "circle") {
    const rx = iw / 2, ry = ih / 2;
    const kx = rx * KAPPA, ky = ry * KAPPA;
    return {
      closed: true,
      points: [
        { p: [cx, cy - ry], in: [-kx, 0], out: [kx, 0] },
        { p: [cx + rx, cy], in: [0, -ky], out: [0, ky] },
        { p: [cx, cy + ry], in: [kx, 0], out: [-kx, 0] },
        { p: [cx - rx, cy], in: [0, ky], out: [0, -ky] },
      ],
    };
  }
  if (kind === "triangle") {
    return {
      closed: true,
      points: [
        { p: [cx, inset] },
        { p: [width - inset, height - inset] },
        { p: [inset, height - inset] },
      ],
    };
  }
  if (kind === "star") {
    const outerRx = iw / 2, outerRy = ih / 2;
    const innerRx = outerRx * STAR_INNER_RADIUS_RATIO, innerRy = outerRy * STAR_INNER_RADIUS_RATIO;
    const points: NlePathPoint[] = [];
    for (let i = 0; i < 10; i += 1) {
      const angle = -Math.PI / 2 + (i * Math.PI) / 5;
      const rx = i % 2 === 0 ? outerRx : innerRx;
      const ry = i % 2 === 0 ? outerRy : innerRy;
      points.push({ p: [cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry] });
    }
    return { closed: true, points };
  }
  if (kind === "capsule") {
    const r = Math.min(iw, ih) / 2;
    const kr = r * KAPPA;
    const x0 = inset, y0 = inset, x1 = width - inset, y1 = height - inset;
    return {
      closed: true,
      points: [
        { p: [x0 + r, y0], in: [-kr, 0] },
        { p: [x1 - r, y0], out: [kr, 0] },
        { p: [x1, y0 + r], in: [0, -kr] },
        { p: [x1, y1 - r], out: [0, kr] },
        { p: [x1 - r, y1], in: [kr, 0] },
        { p: [x0 + r, y1], out: [-kr, 0] },
        { p: [x0, y1 - r], in: [0, kr] },
        { p: [x0, y0 + r], out: [0, -kr] },
      ],
    };
  }
  return {
    closed: true,
    points: [
      { p: [inset, inset] },
      { p: [width - inset, inset] },
      { p: [width - inset, height - inset] },
      { p: [inset, height - inset] },
    ],
  };
}

function pathToCubics(path: NleAnimatedPath): CubicSeg[] {
  const pts = path.points;
  if (pts.length < 2) return [];
  const segCount = path.closed ? pts.length : pts.length - 1;
  const segs: CubicSeg[] = [];
  for (let i = 0; i < segCount; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const c1: readonly [number, number] = [a.p[0] + (a.out?.[0] ?? 0), a.p[1] + (a.out?.[1] ?? 0)];
    const c2: readonly [number, number] = [b.p[0] + (b.in?.[0] ?? 0), b.p[1] + (b.in?.[1] ?? 0)];
    segs.push([a.p, c1, c2, b.p]);
  }
  return segs;
}

function evalCubicPt(seg: CubicSeg, u: number): readonly [number, number] {
  const inv = 1 - u;
  const w0 = inv * inv * inv, w1 = 3 * inv * inv * u, w2 = 3 * inv * u * u, w3 = u * u * u;
  return [
    w0 * seg[0][0] + w1 * seg[1][0] + w2 * seg[2][0] + w3 * seg[3][0],
    w0 * seg[0][1] + w1 * seg[1][1] + w2 * seg[2][1] + w3 * seg[3][1],
  ];
}

function splitCubicAt(seg: CubicSeg, u: number): readonly [CubicSeg, CubicSeg] {
  const lerp = (a: readonly [number, number], b: readonly [number, number]): readonly [number, number] => [
    a[0] + (b[0] - a[0]) * u,
    a[1] + (b[1] - a[1]) * u,
  ];
  const p01 = lerp(seg[0], seg[1]);
  const p12 = lerp(seg[1], seg[2]);
  const p23 = lerp(seg[2], seg[3]);
  const p012 = lerp(p01, p12);
  const p123 = lerp(p12, p23);
  const mid = lerp(p012, p123);
  return [[seg[0], p01, p012, mid], [mid, p123, p23, seg[3]]];
}

function sliceCubic(seg: CubicSeg, u0: number, u1: number): CubicSeg {
  if (u0 <= 1e-6 && u1 >= 1 - 1e-6) return seg;
  let cur = seg;
  let end = u1;
  if (u0 > 1e-6) {
    cur = splitCubicAt(cur, u0)[1];
    end = (u1 - u0) / Math.max(1 - u0, 1e-9);
  }
  if (end < 1 - 1e-6) {
    cur = splitCubicAt(cur, end)[0];
  }
  return cur;
}

function trimCubics(segs: readonly CubicSeg[], closed: boolean, startPct: number, endPct: number, offsetDeg: number): readonly (readonly CubicSeg[])[] {
  if (segs.length === 0) return [];
  const s0 = Math.max(0, Math.min(1, Math.min(startPct, endPct) / 100));
  const s1 = Math.max(0, Math.min(1, Math.max(startPct, endPct) / 100));
  const span = s1 - s0;
  if (span <= 1e-6) return [];
  if (span >= 1 - 1e-6) return [segs];

  const luts: Float64Array[] = [];
  const cumStarts: number[] = [];
  let total = 0;
  for (const seg of segs) {
    cumStarts.push(total);
    const lut = new Float64Array(ARC_LENGTH_LUT_STEPS + 1);
    let prev = seg[0];
    let len = 0;
    for (let i = 1; i <= ARC_LENGTH_LUT_STEPS; i += 1) {
      const pt = evalCubicPt(seg, i / ARC_LENGTH_LUT_STEPS);
      len += Math.hypot(pt[0] - prev[0], pt[1] - prev[1]);
      lut[i] = len;
      prev = pt;
    }
    luts.push(lut);
    total += len;
  }
  if (total <= 1e-6) return [];

  const invertLut = (lut: Float64Array, dist: number): number => {
    const segLen = lut[ARC_LENGTH_LUT_STEPS]!;
    if (segLen <= 1e-9 || dist <= 0) return 0;
    if (dist >= segLen) return 1;
    let lo = 0, hi = ARC_LENGTH_LUT_STEPS;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (lut[mid]! <= dist) lo = mid; else hi = mid;
    }
    const d0 = lut[lo]!, d1 = lut[hi]!;
    return (lo + (d1 > d0 ? (dist - d0) / (d1 - d0) : 0)) / ARC_LENGTH_LUT_STEPS;
  };

  const extractRange = (aDist: number, bDist: number): CubicSeg[] => {
    const out: CubicSeg[] = [];
    for (let i = 0; i < segs.length; i += 1) {
      const lut = luts[i]!;
      const segStart = cumStarts[i]!;
      const segEnd = segStart + lut[ARC_LENGTH_LUT_STEPS]!;
      if (segEnd <= aDist + 1e-9 || segStart >= bDist - 1e-9) continue;
      const u0 = invertLut(lut, Math.max(0, aDist - segStart));
      const u1 = invertLut(lut, Math.min(lut[ARC_LENGTH_LUT_STEPS]!, bDist - segStart));
      if (u1 > u0 + 1e-6) out.push(sliceCubic(segs[i]!, u0, u1));
    }
    return out;
  };

  const shift = (((offsetDeg / 360) % 1) + 1) % 1;
  const aFrac = (s0 + shift) % 1;
  const bFrac = aFrac + span;
  if (bFrac <= 1 + 1e-6) {
    const piece = extractRange(aFrac * total, Math.min(1, bFrac) * total);
    return piece.length > 0 ? [piece] : [];
  }
  const part1 = extractRange(aFrac * total, total);
  const part2 = extractRange(0, (bFrac - 1) * total);
  if (closed) {
    const merged = [...part1, ...part2];
    return merged.length > 0 ? [merged] : [];
  }
  const res: CubicSeg[][] = [];
  if (part1.length > 0) res.push(part1);
  if (part2.length > 0) res.push(part2);
  return res;
}

function cubicsToSvgD(subpaths: readonly (readonly CubicSeg[])[], closeFull: boolean): string {
  const fmt = (n: number) => Number(n.toFixed(3));
  let d = "";
  for (const segs of subpaths) {
    if (segs.length === 0) continue;
    d += `M${fmt(segs[0]![0][0])} ${fmt(segs[0]![0][1])}`;
    for (const seg of segs) {
      d += `C${fmt(seg[1][0])} ${fmt(seg[1][1])} ${fmt(seg[2][0])} ${fmt(seg[2][1])} ${fmt(seg[3][0])} ${fmt(seg[3][1])}`;
    }
    if (closeFull) d += "Z";
  }
  return d;
}

// Runtime Canvas 2D setup for animated shapes (Path Morphing + Trim Paths + Repeater).
const animatedShapeCanvasSetup = `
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

const shape = defineComponent({
  id: "shape",
  title: msg("shape.title", "Shape"),
  role: "shape",
  duration: 5,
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
  presets: [
    { id: "rectangle", title: msg("shape.kind.rectangle", "Rectangle"), props: { kind: "rectangle" } },
    { id: "circle", title: msg("shape.kind.circle", "Circle"), props: { kind: "circle" } },
    { id: "triangle", title: msg("shape.kind.triangle", "Triangle"), props: { kind: "triangle" } },
    { id: "star", title: msg("shape.kind.star", "Star"), props: { kind: "star" } },
    { id: "capsule", title: msg("shape.kind.capsule", "Capsule"), props: { kind: "capsule" } },
    { id: "path", title: msg("shape.kind.path", "Path"), props: { kind: "path", path: defaultDiamondPath } },
  ],
  render: ({ props, animated, sourceSize }) => {
    const width = sourceSize?.width ?? 200;
    const height = sourceSize?.height ?? 200;
    const region = { x: 0, y: 0, width, height };

    if (animated.any) {
      return {
        region,
        visual: {
          kind: "canvas",
          setup: animatedShapeCanvasSetup,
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
          temporal: { mode: "pure" },
        },
        animatedParams: animated.compilePictureParams(),
      };
    }

    const sw = props.stroke.width;
    const pixelPath = buildPixelPath(props.kind, props.path, width, height, sw);
    const fullSegs = pathToCubics(pixelPath);
    const trimmed = trimCubics(fullSegs, pixelPath.closed, props.trim.start, props.trim.end, props.trim.offset);
    const isTrimmed = Math.abs(Math.max(props.trim.start, props.trim.end) - Math.min(props.trim.start, props.trim.end)) < 99.999;
    const d = cubicsToSvgD(trimmed, pixelPath.closed && !isTrimmed);
    const cx = width / 2;
    const cy = height / 2;
    const copies = Math.max(1, Math.min(64, Math.round(props.repeater.copies)));
    const startOp = props.repeater.startOpacity / 100;
    const endOp = props.repeater.endOpacity / 100;
    const [repPosX, repPosY] = props.repeater.position;
    const [repScaleX, repScaleY] = props.repeater.scale;

    const layers: string[] = [];
    if (d.length > 0) {
      for (let i = 0; i < copies; i += 1) {
        const k = i + props.repeater.offset;
        const t = copies <= 1 ? 0 : i / (copies - 1);
        const copyOp = startOp + (endOp - startOp) * t;
        if (copyOp <= 1e-5) continue;
        const transforms: string[] = [];
        const tx = repPosX * k, ty = repPosY * k;
        const rot = props.repeater.rotation * k;
        const sx = repScaleX ** k, sy = repScaleY ** k;
        const needsTransform = Math.abs(tx) > 1e-6 || Math.abs(ty) > 1e-6 || Math.abs(rot) > 1e-6
          || Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6;
        if (needsTransform) {
          transforms.push(`translate(${(cx + tx).toFixed(3)} ${(cy + ty).toFixed(3)})`);
          if (Math.abs(rot) > 1e-6) transforms.push(`rotate(${rot.toFixed(3)})`);
          if (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6) transforms.push(`scale(${sx.toFixed(5)} ${sy.toFixed(5)})`);
          transforms.push(`translate(${(-cx).toFixed(3)} ${(-cy).toFixed(3)})`);
        }
        layers.push(h("path", {
          d,
          ...(transforms.length > 0 ? { transform: transforms.join(" ") } : {}),
          ...(copyOp < 1 - 1e-5 ? { opacity: Number(copyOp.toFixed(4)) } : {}),
        }));
      }
    }

    return {
      region,
      html: h(
        "svg",
        {
          viewBox: `0 0 ${width} ${height}`,
          preserveAspectRatio: "none",
          fill: props.fill.opacity > 0 ? props.fill.color : "none",
          fillOpacity: props.fill.opacity,
          stroke: sw > 0 ? props.stroke.color : "none",
          strokeWidth: sw,
          strokeLinecap: props.stroke.lineCap,
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        rawHtml(layers.join("")),
      ),
      css: svgFillCss,
    };
  },
});

export const hypitPackage = definePack({
  package: packageName,
  localization: pictureElementsLocalization,
  entries: [hypitLogoSticker, shape],
});
