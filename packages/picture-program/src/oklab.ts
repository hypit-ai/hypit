import { srgbToLinearSigned } from "@hypit/media";

export const oklabHueSamples = 96;
export const oklabLightnessSamples = 65;

/** Authoritative linear sRGB -> OKLab perceptual color transform. */
export function linearRgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

/** Authoritative OKLab -> linear sRGB inverse perceptual color transform. */
export function oklabToLinearRgb(lightness: number, a: number, b: number): [number, number, number] {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

export function createOklabMath(hueSamples: number, lightnessSamples: number) {
  const fullTurn = 2 * Math.PI;
  const clampUnit = (value: number) => Math.max(0, Math.min(1, value));
  const blend = (a: number, b: number, t: number) => a + (b - a) * t;
  const decodeSigned = srgbToLinearSigned;
  const toOklab = linearRgbToOklab;
  const toLinearSrgb = oklabToLinearRgb;

  function inSrgb(rgb: readonly number[]) {
    return rgb.every(v => v >= 0 && v <= 1);
  }

  function chromaScale(l: number, a: number, b: number) {
    let low = 0, high = 1;
    for (let i = 0; i < 12; i++) {
      const scale = (low + high) / 2;
      if (inSrgb(toLinearSrgb(l, a * scale, b * scale))) low = scale;
      else high = scale;
    }
    return low;
  }

  let saturationBoundaryTable: Float32Array | undefined;
  function getSaturationBoundary() {
    saturationBoundaryTable ??= Float32Array.from({ length: hueSamples * lightnessSamples }, (_, i) => {
      const l = Math.floor(i / hueSamples) / (lightnessSamples - 1);
      if (l === 0 || l === 1) return 0;
      const angle = (i % hueSamples) / hueSamples * fullTurn;
      return chromaScale(l, Math.cos(angle), Math.sin(angle));
    });
    return saturationBoundaryTable;
  }

  function relativeSaturation(l: number, hue: number, chroma: number) {
    const boundary = getSaturationBoundary();
    const x = hue * hueSamples, y = clampUnit(l) * (lightnessSamples - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y), y1 = Math.min(y0 + 1, lightnessSamples - 1);
    const a = x0 % hueSamples, b = (x0 + 1) % hueSamples;
    const low = blend(boundary[y0 * hueSamples + a]!, boundary[y0 * hueSamples + b]!, x - x0);
    const high = blend(boundary[y1 * hueSamples + a]!, boundary[y1 * hueSamples + b]!, x - x0);
    const limit = blend(low, high, y - y0);
    return limit > 0.00001 ? clampUnit(chroma / limit) : 0;
  }

  return { decodeSigned, toOklab, toLinearSrgb, inSrgb, chromaScale, getSaturationBoundary, relativeSaturation };
}

const screenMath = createOklabMath(oklabHueSamples, oklabLightnessSamples);

export function readPictureSrgbColor(color: string) {
  if (!/^#[\da-f]{6}$/iu.test(color)) throw new Error("An sRGB sample must have six hex digits.");
  const red = Number.parseInt(color.slice(1, 3), 16) / 255;
  const green = Number.parseInt(color.slice(3, 5), 16) / 255;
  const blue = Number.parseInt(color.slice(5, 7), 16) / 255;
  const decode = screenMath.decodeSigned;
  const [lightness, a, b] = screenMath.toOklab(decode(red), decode(green), decode(blue));
  const chroma = Math.hypot(a, b);
  const hue = chroma < 0.00001 ? undefined : (Math.atan2(b, a) / (2 * Math.PI) + 1) % 1;
  return {
    red, green, blue,
    lightness: Math.min(1, Math.max(0, lightness)),
    hue,
    saturation: hue === undefined ? 0 : screenMath.relativeSaturation(lightness, hue, chroma),
  };
}
