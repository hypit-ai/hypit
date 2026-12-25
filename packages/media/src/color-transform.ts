import type {
  PictureColorPrimaries,
  PictureColorTransfer,
  PictureInterpretation,
} from "./types.js";

type Mat3Rows = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

/** Numeric transfer IDs shared between TypeScript CST and WebGPU `videoNorm` shader. */
export const PICTURE_CST_TRANSFER_ID: Readonly<Record<PictureColorTransfer, number>> = {
  srgb: 0,
  bt709: 1,
  "arib-std-b67": 2,
  smpte2084: 3,
  "apple-log": 4,
  "s-log3": 5,
  "d-log-m": 6,
  "c-log3": 7,
};

/** Exact CIE 1931 D65 3x3 linear RGB gamut matrices mapping source primaries into Rec.709 / sRGB. */
const PRIMARIES_TO_BT709_ROWS: Readonly<Record<PictureColorPrimaries, Mat3Rows>> = {
  bt709: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  smpte432: [
    [1.2249402, -0.2249402, 0.0],
    [-0.042057, 1.042057, 0.0],
    [-0.0196376, -0.078636, 1.0982736],
  ],
  bt2020: [
    [1.660491, -0.5876411, -0.0728499],
    [-0.1245505, 1.1328999, -0.0083494],
    [-0.0181508, -0.1005789, 1.1187297],
  ],
  "s-gamut3-cine": [
    [1.6269474, -0.5401385, -0.0868089],
    [-0.1785155, 1.4179409, -0.2394254],
    [-0.0444361, -0.19592, 1.2403561],
  ],
  "d-gamut": [
    [1.6747231, -0.579789, -0.0949341],
    [-0.0980877, 1.3339837, -0.235896],
    [-0.0409671, -0.2429838, 1.2839509],
  ],
  "cinema-gamut": [
    [1.9238613, -0.7987607, -0.1251006],
    [-0.2043108, 1.4958985, -0.2915877],
    [-0.023685, -0.420127, 1.443812],
  ],
};

/** True when a picture requires a color space or transfer transform to reach working SDR BT.709/sRGB. */
export function pictureNeedsColorSpaceTransform(
  picture: Pick<PictureInterpretation, "colorPrimaries" | "colorTransfer">,
): boolean {
  return picture.colorPrimaries !== "bt709"
    || (picture.colorTransfer !== "bt709" && picture.colorTransfer !== "srgb");
}

/** True when a picture transfer encodes HDR or scene-linear camera Log requiring highlight roll-off to SDR. */
export function pictureTransferNeedsToneMap(transfer: PictureColorTransfer): boolean {
  return transfer !== "bt709" && transfer !== "srgb";
}

const OBSERVED_HDR_OR_LOG_TRANSFERS = new Set<string>([
  "pq",
  "smpte2084",
  "hlg",
  "arib-std-b67",
  "apple-log",
  "d-log-m",
  "n-log",
  "s-log2",
  "s-log3",
  "slog3",
  "logc3",
  "logc4",
  "arri-logc",
  "red-log3g10",
  "v-log",
  "f-log",
  "f-log2",
  "c-log2",
  "c-log3",
]);

/** Single authoritative predicate for whether a canonical or observed container transfer string is HDR or camera Log. */
export function isHdrOrLogColorTransfer(transfer: string | undefined): boolean {
  if (transfer === undefined) return false;
  const normalized = transfer.trim().toLowerCase();
  if (normalized === "" || normalized === "bt709" || normalized === "srgb") return false;
  return OBSERVED_HDR_OR_LOG_TRANSFERS.has(normalized);
}

/** Stable identifier for caching generated `.cube` CST tables on disk. */
export function pictureColorTransformKey(
  primaries: PictureColorPrimaries,
  transfer: PictureColorTransfer,
): string {
  return `cst-v1_${primaries}_${transfer}`;
}

/** Column-major 9-element matrix mapping source linear primaries into Rec.709 / sRGB. */
export function picturePrimariesToBt709ColumnMajor(primaries: PictureColorPrimaries): readonly number[] {
  const m = PRIMARIES_TO_BT709_ROWS[primaries];
  return [
    m[0][0], m[1][0], m[2][0],
    m[0][1], m[1][1], m[2][1],
    m[0][2], m[1][2], m[2][2],
  ];
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/** Authoritative IEC 61966-2-1 sRGB EOTF for a normalized [0, 1] scalar channel. */
export function srgbToLinearScalar(v: number): number {
  const x = clamp01(v);
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

/** Signed extended-range sRGB EOTF preserving negative gamut excursions symmetrically. */
export function srgbToLinearSigned(v: number): number {
  const a = Math.abs(v);
  return Math.sign(v) * (a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4);
}

/** Authoritative IEC 61966-2-1 sRGB OETF for a linear [0, 1] scalar channel. */
export function linearToSrgbScalar(v: number): number {
  const x = clamp01(v);
  return x <= 0.0031308 ? x * 12.92 : 1.055 * (x ** (1 / 2.4)) - 0.055;
}

/** Convert an sRGB RGB triple into linear sRGB. */
export function srgbToLinearRgb(rgb: readonly [number, number, number]): [number, number, number] {
  return [srgbToLinearScalar(rgb[0]), srgbToLinearScalar(rgb[1]), srgbToLinearScalar(rgb[2])];
}

/** Convert a premultiplied sRGB RGBA tuple into premultiplied linear sRGB. */
export function srgbToLinearRgba(rgba: readonly [number, number, number, number]): [number, number, number, number] {
  const a = rgba[3];
  if (a <= 1e-6) return [0, 0, 0, 0];
  return [
    srgbToLinearScalar(rgba[0] / a) * a,
    srgbToLinearScalar(rgba[1] / a) * a,
    srgbToLinearScalar(rgba[2] / a) * a,
    a,
  ];
}

function decodeSrgbChannel(v: number): number {
  return srgbToLinearScalar(v);
}

function encodeSrgbChannel(v: number): number {
  return linearToSrgbScalar(v);
}

function decodeBt709Channel(v: number): number {
  const x = clamp01(v);
  return x < 0.081 ? x / 4.5 : ((x + 0.099) / 1.099) ** (1 / 0.45);
}

function decodeHlgInvOetf(v: number): number {
  const x = clamp01(v);
  const a = 0.17883277;
  const b = 0.28466892;
  const c = 0.55991073;
  return x <= 0.5 ? (x * x) / 3.0 : (Math.exp((x - c) / a) + b) / 12.0;
}

function decodePqChannel(v: number): number {
  const x = clamp01(v);
  const m1 = 0.1593017578125;
  const m2 = 78.84375;
  const c1 = 0.8359375;
  const c2 = 18.8515625;
  const c3 = 18.6875;
  const vp = x ** (1 / m2);
  const num = Math.max(vp - c1, 0);
  const den = Math.max(c2 - c3 * vp, 1e-6);
  // Normalize ITU-R BT.2408 diffuse white (203 nits) to SDR linear 1.0.
  return (10000.0 * ((num / den) ** (1 / m1))) / 203.0;
}

function decodeAppleLogChannel(v: number): number {
  const x = clamp01(v);
  const r0 = -0.05641088;
  const c = 47.28711236;
  const beta = 0.00964052;
  const gamma = 0.08550479;
  const delta = 0.69336945;
  const pt = 0.20820686; // c * (0.01 - r0)^2
  const lin = x >= pt ? (2 ** ((x - delta) / gamma)) - beta : x > 0 ? Math.sqrt(x / c) + r0 : r0;
  return Math.max(0, lin);
}

function decodeSLog3Channel(v: number): number {
  const x = clamp01(v) * 1023.0;
  const cut = 171.2102946929;
  const lin = x >= cut
    ? (10 ** ((x - 420.0) / 261.5)) * 0.19 - 0.01
    : ((x - 95.0) * 0.01125) / (cut - 95.0);
  return Math.max(0, lin);
}

function decodeDLogMChannel(v: number): number {
  const x = clamp01(v);
  const cut = 0.14;
  // Smooth DJI D-Log M scene-linear inverse placing 18% mid-grey around ~0.398.
  const lin = x >= cut
    ? (10 ** ((x - 0.398) / 0.256)) * 0.18 - 0.009
    : Math.max(0, (x - 0.073) * 0.125);
  return Math.max(0, lin);
}

function decodeCLog3Channel(v: number): number {
  const x = clamp01(v);
  const lin = x >= 0.15277891
    ? ((10 ** ((x - 0.12783901) / 0.36726845)) - 1.0) / 14.98325
    : x <= 0.097465473
      ? -(((10 ** ((0.12783901 - x) / 0.36726845)) - 1.0) / 14.98325)
      : (x - 0.12512219) / 1.9754798;
  return Math.max(0, lin);
}

function decodeTransferRgb(
  r: number,
  g: number,
  b: number,
  transfer: PictureColorTransfer,
): [number, number, number] {
  switch (transfer) {
    case "srgb":
      return [decodeSrgbChannel(r), decodeSrgbChannel(g), decodeSrgbChannel(b)];
    case "bt709":
      return [decodeBt709Channel(r), decodeBt709Channel(g), decodeBt709Channel(b)];
    case "arib-std-b67": {
      const er = decodeHlgInvOetf(r);
      const eg = decodeHlgInvOetf(g);
      const eb = decodeHlgInvOetf(b);
      // BT.2100 HLG OOTF (gamma = 1.2) scaled so BT.2408 75% HLG reference white lands near SDR linear ~0.81.
      const ys = 0.2627 * er + 0.6780 * eg + 0.0593 * eb;
      const gain = 4.0 * (Math.max(ys, 1e-6) ** 0.2);
      return [er * gain, eg * gain, eb * gain];
    }
    case "smpte2084":
      return [decodePqChannel(r), decodePqChannel(g), decodePqChannel(b)];
    case "apple-log":
      return [decodeAppleLogChannel(r), decodeAppleLogChannel(g), decodeAppleLogChannel(b)];
    case "s-log3":
      return [decodeSLog3Channel(r), decodeSLog3Channel(g), decodeSLog3Channel(b)];
    case "d-log-m":
      return [decodeDLogMChannel(r), decodeDLogMChannel(g), decodeDLogMChannel(b)];
    case "c-log3":
      return [decodeCLog3Channel(r), decodeCLog3Channel(g), decodeCLog3Channel(b)];
  }
}

/**
 * Single authoritative analytical CST: converts normalized source RGB in `(primaries, transfer)`
 * into display-ready SDR BT.709 / sRGB in `[0, 1]`.
 */
export function transformPictureColorToSdrBt709(
  r: number,
  g: number,
  b: number,
  primaries: PictureColorPrimaries,
  transfer: PictureColorTransfer,
): readonly [number, number, number] {
  if (!pictureNeedsColorSpaceTransform({ colorPrimaries: primaries, colorTransfer: transfer })) {
    return [clamp01(r), clamp01(g), clamp01(b)];
  }
  const [lr, lg, lb] = decodeTransferRgb(r, g, b, transfer);
  const m = PRIMARIES_TO_BT709_ROWS[primaries];
  let br = m[0][0] * lr + m[0][1] * lg + m[0][2] * lb;
  let bg = m[1][0] * lr + m[1][1] * lg + m[1][2] * lb;
  let bb = m[2][0] * lr + m[2][1] * lg + m[2][2] * lb;

  const y0 = Math.max(0, 0.2126 * br + 0.7152 * bg + 0.0722 * bb);
  const minC = Math.min(br, bg, bb);
  if (minC < 0 && y0 > 1e-6) {
    const s = y0 / (y0 - minC);
    br = y0 + (br - y0) * s;
    bg = y0 + (bg - y0) * s;
    bb = y0 + (bb - y0) * s;
  }
  br = Math.max(0, br);
  bg = Math.max(0, bg);
  bb = Math.max(0, bb);

  const y = Math.max(0, 0.2126 * br + 0.7152 * bg + 0.0722 * bb);
  if (pictureTransferNeedsToneMap(transfer)) {
    const knee = 0.75;
    if (y > knee) {
      const t = (y - knee) / (1.0 - knee);
      const yOut = knee + (1.0 - knee) * (t / (1.0 + t));
      const scale = yOut / y;
      br *= scale;
      bg *= scale;
      bb *= scale;
    }
  }

  // Soft upper-gamut compression toward luminance so wide-gamut primaries never hue-shift under hard clipping.
  const yAfter = clamp01(0.2126 * br + 0.7152 * bg + 0.0722 * bb);
  const maxC = Math.max(br, bg, bb);
  if (maxC > 1.0 && maxC > yAfter + 1e-6) {
    const s = (1.0 - yAfter) / (maxC - yAfter);
    br = yAfter + (br - yAfter) * s;
    bg = yAfter + (bg - yAfter) * s;
    bb = yAfter + (bb - yAfter) * s;
  }

  return [encodeSrgbChannel(br), encodeSrgbChannel(bg), encodeSrgbChannel(bb)];
}

/** Generate a deterministic `.cube` 3D LUT file matching `transformPictureColorToSdrBt709` identically. */
export function generateColorSpaceTransformCube(
  primaries: PictureColorPrimaries,
  transfer: PictureColorTransfer,
  size = 33,
): string {
  const lines: string[] = [
    `TITLE "${pictureColorTransformKey(primaries, transfer)}"`,
    `LUT_3D_SIZE ${size}`,
    "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0",
  ];
  const denom = Math.max(1, size - 1);
  for (let bi = 0; bi < size; bi += 1) {
    const b = bi / denom;
    for (let gi = 0; gi < size; gi += 1) {
      const g = gi / denom;
      for (let ri = 0; ri < size; ri += 1) {
        const r = ri / denom;
        const [or, og, ob] = transformPictureColorToSdrBt709(r, g, b, primaries, transfer);
        lines.push(`${or.toFixed(6)} ${og.toFixed(6)} ${ob.toFixed(6)}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Single authoritative WGSL sRGB EOTF/OETF and Rec.709 luminance library shared by `@hypit/media`,
 * `@hypit/picture-program`, official operator packs, and user custom WGSL shaders.
 */
export const WGSL_SRGB_COLOR_HELPERS = `
fn hypitSrgbToLinear(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(pow((p + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), p / 12.92, p <= vec3<f32>(0.04045));
}

fn hypitLinearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

fn hypitLinearToSrgbUnclamped(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

fn hypitSrgbToLinearSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(pow((v + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), v / 12.92, v <= vec3<f32>(0.04045));
}

fn hypitLinearToSrgbSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(1.055 * pow(v, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), v * 12.92, v <= vec3<f32>(0.0031308));
}

fn hypitRec709Luma(rgb: vec3<f32>) -> f32 {
  return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}
`;

/**
 * WGSL helper matching `transformPictureColorToSdrBt709` bit-for-bit in the WebGPU `videoNorm` shader.
 * Consumes `transferId` (`PICTURE_CST_TRANSFER_ID`) and `gamutMat` (`picturePrimariesToBt709ColumnMajor`).
 */
export const VIDEO_CST_WGSL_HELPERS = `${WGSL_SRGB_COLOR_HELPERS}
fn cstDecodeBt709(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  return select(pow((x + 0.099) / 1.099, 1.0 / 0.45), x / 4.5, x < 0.081);
}
fn cstDecodeHlg(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  if (x <= 0.5) { return (x * x) / 3.0; }
  return (exp((x - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
}
fn cstDecodePq(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  let vp = pow(x, 1.0 / 78.84375);
  let num = max(vp - 0.8359375, 0.0);
  let den = max(18.8515625 - 18.6875 * vp, 1e-6);
  return (10000.0 * pow(num / den, 1.0 / 0.1593017578125)) / 203.0;
}
fn cstDecodeAppleLog(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  var lin: f32;
  if (x >= 0.20820686) {
    lin = pow(2.0, (x - 0.69336945) / 0.08550479) - 0.00964052;
  } else if (x > 0.0) {
    lin = sqrt(x / 47.28711236) - 0.05641088;
  } else {
    lin = -0.05641088;
  }
  return max(0.0, lin);
}
fn cstDecodeSLog3(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0) * 1023.0;
  var lin: f32;
  if (x >= 171.2102946929) {
    lin = pow(10.0, (x - 420.0) / 261.5) * 0.19 - 0.01;
  } else {
    lin = ((x - 95.0) * 0.01125) / (171.2102946929 - 95.0);
  }
  return max(0.0, lin);
}
fn cstDecodeDLogM(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  var lin: f32;
  if (x >= 0.14) {
    lin = pow(10.0, (x - 0.398) / 0.256) * 0.18 - 0.009;
  } else {
    lin = max(0.0, (x - 0.073) * 0.125);
  }
  return max(0.0, lin);
}
fn cstDecodeCLog3(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  var lin: f32;
  if (x >= 0.15277891) {
    lin = (pow(10.0, (x - 0.12783901) / 0.36726845) - 1.0) / 14.98325;
  } else if (x <= 0.097465473) {
    lin = -((pow(10.0, (0.12783901 - x) / 0.36726845) - 1.0) / 14.98325);
  } else {
    lin = (x - 0.12512219) / 1.9754798;
  }
  return max(0.0, lin);
}
fn cstDecodeToLinear(rgb: vec3<f32>, transferId: i32, gamutMat: mat3x3<f32>) -> vec3<f32> {
  var lin: vec3<f32>;
  if (transferId == 0) {
    lin = hypitSrgbToLinear(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
  } else if (transferId == 1) {
    lin = vec3<f32>(cstDecodeBt709(rgb.r), cstDecodeBt709(rgb.g), cstDecodeBt709(rgb.b));
  } else if (transferId == 2) {
    let e = vec3<f32>(cstDecodeHlg(rgb.r), cstDecodeHlg(rgb.g), cstDecodeHlg(rgb.b));
    let ys = dot(e, vec3<f32>(0.2627, 0.6780, 0.0593));
    lin = e * (4.0 * pow(max(ys, 1e-6), 0.2));
  } else if (transferId == 3) {
    lin = vec3<f32>(cstDecodePq(rgb.r), cstDecodePq(rgb.g), cstDecodePq(rgb.b));
  } else if (transferId == 4) {
    lin = vec3<f32>(cstDecodeAppleLog(rgb.r), cstDecodeAppleLog(rgb.g), cstDecodeAppleLog(rgb.b));
  } else if (transferId == 5) {
    lin = vec3<f32>(cstDecodeSLog3(rgb.r), cstDecodeSLog3(rgb.g), cstDecodeSLog3(rgb.b));
  } else if (transferId == 6) {
    lin = vec3<f32>(cstDecodeDLogM(rgb.r), cstDecodeDLogM(rgb.g), cstDecodeDLogM(rgb.b));
  } else {
    lin = vec3<f32>(cstDecodeCLog3(rgb.r), cstDecodeCLog3(rgb.g), cstDecodeCLog3(rgb.b));
  }
  var b = gamutMat * lin;
  let y = max(0.0, hypitRec709Luma(b));
  let minC = min(b.r, min(b.g, b.b));
  if (minC < 0.0 && y > 1e-6) {
    let s = y / (y - minC);
    b = vec3<f32>(y) + (b - vec3<f32>(y)) * s;
  }
  return max(b, vec3<f32>(0.0));
}
fn cstApply(rgb: vec3<f32>, transferId: i32, gamutMat: mat3x3<f32>) -> vec3<f32> {
  var b = cstDecodeToLinear(rgb, transferId, gamutMat);
  let y = max(0.0, hypitRec709Luma(b));
  if (transferId >= 2 && y > 0.75) {
    let t = (y - 0.75) / 0.25;
    let yOut = 0.75 + 0.25 * (t / (1.0 + t));
    b = b * (yOut / y);
  }
  let yAfter = clamp(hypitRec709Luma(b), 0.0, 1.0);
  let maxC = max(b.r, max(b.g, b.b));
  if (maxC > 1.0 && maxC > yAfter + 1e-6) {
    let s = (1.0 - yAfter) / (maxC - yAfter);
    b = vec3<f32>(yAfter) + (b - vec3<f32>(yAfter)) * s;
  }
  return hypitLinearToSrgb(b);
}
`;
