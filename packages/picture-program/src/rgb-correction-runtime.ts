import { htmlRgbCurveNames, htmlRgbCurveSamples } from "./rgb-transfer.js";

import { createOklabMath, oklabHueSamples as hueSamples, oklabLightnessSamples as lightnessSamples } from "./oklab.js";
const shaderRows = htmlRgbCurveNames.map((name, index) => `const int ROW_${name} = ${index};`).join("\n");

export const rgbCorrectionShader = `
    uniform highp sampler2D correctionRows;
    uniform highp sampler2D saturationBoundary;
    uniform highp sampler2D colorRanges;
    uniform int colorRangeCount;
    uniform bool useCorrection;
    uniform bool useChannelCurves;
    uniform bool useSelective;
    uniform bool useSaturationAxis;
    uniform float vibrance;
    ${shaderRows}

    vec3 decodeSigned(vec3 rgb) {
      vec3 v = abs(rgb);
      return sign(rgb) * mix(pow((v + 0.055) / 1.055, vec3(2.4)), v / 12.92, lessThanEqual(v, vec3(0.04045)));
    }

    vec3 encodeSigned(vec3 rgb) {
      vec3 v = abs(rgb);
      return sign(rgb) * mix(1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055, v * 12.92, lessThanEqual(v, vec3(0.0031308)));
    }

    vec3 toOklab(vec3 rgb) {
      vec3 v = vec3(
        dot(rgb, vec3(0.4122214708, 0.5363325363, 0.0514459929)),
        dot(rgb, vec3(0.2119034982, 0.6806995451, 0.1073969566)),
        dot(rgb, vec3(0.0883024619, 0.2817188376, 0.6299787005)));
      v = sign(v) * pow(abs(v), vec3(1.0 / 3.0));
      return vec3(
        dot(v, vec3(0.2104542553, 0.7936177850, -0.0040720468)),
        dot(v, vec3(1.9779984951, -2.4285922050, 0.4505937099)),
        dot(v, vec3(0.0259040371, 0.7827717662, -0.8086757660)));
    }

    vec3 toLinearSrgb(vec3 lab) {
      vec3 v = lab.x + vec3(
        dot(lab.yz, vec2(0.3963377774, 0.2158037573)),
        dot(lab.yz, vec2(-0.1055613458, -0.0638541728)),
        dot(lab.yz, vec2(-0.0894841775, -1.2914855480)));
      v = v * v * v;
      return vec3(
        dot(v, vec3(4.0767416621, -3.3077115913, 0.2309699292)),
        dot(v, vec3(-1.2684380046, 2.6097574011, -0.3413193965)),
        dot(v, vec3(-0.0041960863, -0.7034186147, 1.7076147010)));
    }

    float correctionAt(int row, float x) {
      float sampleAt = clamp(x, 0.0, 1.0) * ${htmlRgbCurveSamples - 1}.0;
      int i = int(sampleAt);
      return mix(texelFetch(correctionRows, ivec2(i, row), 0).r,
        texelFetch(correctionRows, ivec2(min(i + 1, ${htmlRgbCurveSamples - 1}), row), 0).r, fract(sampleAt));
    }

    const float fullTurn = 6.283185307179586;
    float hueOf(vec3 lab) {
      return length(lab.yz) < 0.00001 ? 0.0 : fract(atan(lab.z, lab.y) / fullTurn + 1.0);
    }

    float relativeSaturation(float lightness, float hue, float chroma) {
      vec2 p = vec2(hue * ${hueSamples}.0, clamp(lightness, 0.0, 1.0) * ${lightnessSamples - 1}.0);
      ivec2 a = ivec2(floor(p));
      ivec2 b = ivec2((a.x + 1) % ${hueSamples}, min(a.y + 1, ${lightnessSamples - 1}));
      a.x = a.x % ${hueSamples};
      vec2 t = fract(p);
      float low = mix(texelFetch(saturationBoundary, a, 0).r, texelFetch(saturationBoundary, ivec2(b.x, a.y), 0).r, t.x);
      float high = mix(texelFetch(saturationBoundary, ivec2(a.x, b.y), 0).r, texelFetch(saturationBoundary, b, 0).r, t.x);
      float limit = mix(low, high, t.y);
      return limit > 0.00001 ? clamp(chroma / limit, 0.0, 1.0) : 0.0;
    }

    bool inSrgb(vec3 rgb) {
      return all(greaterThanEqual(rgb, vec3(0.0))) && all(lessThanEqual(rgb, vec3(1.0)));
    }

    vec3 compressSrgb(vec3 lab, vec3 rgb) {
      if (inSrgb(rgb)) return rgb;
      if (lab.x <= 0.0) return vec3(0.0);
      if (lab.x >= 1.0) return vec3(1.0);
      float low = 0.0, high = 1.0;
      for (int i = 0; i < 12; i++) {
        float scale = (low + high) * 0.5;
        if (inSrgb(toLinearSrgb(vec3(lab.x, scale * lab.yz)))) low = scale;
        else high = scale;
      }
      return toLinearSrgb(vec3(lab.x, low * lab.yz));
    }

    vec3 correctSrgb(vec3 inputRgb) {
      vec3 rgb = decodeSigned(inputRgb);
      if (useLinear) rgb = pivot + (rgb * gains - pivot) * contrast;
      float boost = 1.0;
      if (vibrance != 0.0) {
        vec3 original = toOklab(rgb);
        boost += vibrance * (1.0 - relativeSaturation(original.x, hueOf(original), length(original.yz)));
      }
      if (useLinear) {
        float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
        rgb = y + (rgb - y) * saturation;
      }
      vec3 lab = toOklab(rgb);
      lab.yz *= boost;
      lab.x += correctionAt(ROW_tone, lab.x);
      lab.x += correctionAt(ROW_luma, lab.x);
      if (useChannelCurves) {
        vec3 encoded = encodeSigned(toLinearSrgb(lab));
        encoded += vec3(correctionAt(ROW_red, encoded.r), correctionAt(ROW_green, encoded.g), correctionAt(ROW_blue, encoded.b));
        lab = toOklab(decodeSigned(encoded));
      }

      float wheelAt = lab.x;
      lab += vec3(correctionAt(ROW_wheelL, wheelAt), correctionAt(ROW_wheelA, wheelAt), correctionAt(ROW_wheelB, wheelAt));
      if (useSelective) {
        float hue = hueOf(lab), chroma = length(lab.yz);
        float chromatic = smoothstep(0.015, 0.04, chroma);
        float satAt = useSaturationAxis ? relativeSaturation(lab.x, hue, chroma) : 0.0;
        vec3 adjustments = vec3(0.0);
        for (int row = 0; row < colorRangeCount; ++row) {
          vec4 selection = texelFetch(colorRanges, ivec2(0, row), 0);
          vec4 delta = texelFetch(colorRanges, ivec2(1, row), 0);
          float radius = abs(selection.w);
          float hueDistance = abs(delta.w - hue);
          float distance = selection.w > 0.0 ? min(hueDistance, 1.0 - hueDistance) : length(lab - selection.xyz);
          float weight = (1.0 - smoothstep(0.4 * radius, radius, distance)) * (selection.w > 0.0 ? chromatic : 1.0);
          adjustments += weight * delta.xyz;
        }
        float angle = fullTurn * (adjustments.x + chromatic * correctionAt(ROW_hue, hue));
        float strength = max(0.0, 1.0 + adjustments.y)
          * (1.0 + chromatic * correctionAt(ROW_hueCurveChroma, hue))
          * (1.0 + correctionAt(ROW_lightnessChroma, lab.x))
          * (1.0 + correctionAt(ROW_saturationChroma, satAt));
        float l = lab.x + adjustments.z + chromatic * correctionAt(ROW_hueLightness, hue)
          + correctionAt(ROW_saturationLightness, satAt);
        float c = cos(angle), s = sin(angle);
        lab = vec3(l, strength * vec2(c * lab.y - s * lab.z, s * lab.y + c * lab.z));
      }
      return encodeSigned(clamp(compressSrgb(lab, toLinearSrgb(lab)), 0.0, 1.0));
    }
`;

export const rgbCorrectionRuntime = String.raw`
const correctionRowNames = ${JSON.stringify(htmlRgbCurveNames)};
const correctionSamples = ${htmlRgbCurveSamples};
const hueSamples = ${hueSamples}, lightnessSamples = ${lightnessSamples};
const fullTurn = Math.PI * 2;
const clampUnit = value => Math.max(0, Math.min(1, value));
const blend = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, value) => {
  const t = clampUnit((value - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const encodeSigned = x => {
  const v = Math.abs(x);
  return Math.sign(x) * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
};

const { decodeSigned, toOklab, toLinearSrgb, inSrgb, chromaScale, getSaturationBoundary, relativeSaturation } =
  (${createOklabMath.toString()})(hueSamples, lightnessSamples);

function correctionAt(row, x) {
  if (row === undefined) return 0;
  const p = clampUnit(x) * (correctionSamples - 1);
  const index = Math.floor(p);
  return blend(row[index], row[Math.min(index + 1, correctionSamples - 1)], p - index);
}

function correctSrgb(channels, linear, correction) {
  const {curves, packedRanges, vibrance = 0, useChannelCurves, useSelective, useSaturationAxis} = correction;
  let r = decodeSigned(channels[0]), g = decodeSigned(channels[1]), b = decodeSigned(channels[2]);
  if (linear) {
    const {gains, contrast, pivot} = linear;
    r = pivot + (r * gains[0] - pivot) * contrast;
    g = pivot + (g * gains[1] - pivot) * contrast;
    b = pivot + (b * gains[2] - pivot) * contrast;
  }
  let boost = 1;
  if (vibrance !== 0) {
    const [l, a, blue] = toOklab(r, g, b);
    const c = Math.hypot(a, blue);
    const hue = c < 0.00001 ? 0 : (Math.atan2(blue, a) / fullTurn + 1) % 1;
    boost += vibrance * (1 - relativeSaturation(l, hue, c));
  }
  if (linear) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = y + (r - y) * linear.saturation;
    g = y + (g - y) * linear.saturation;
    b = y + (b - y) * linear.saturation;
  }
  let [l, a, labB] = toOklab(r, g, b);
  a *= boost; labB *= boost;
  l += correctionAt(curves.tone, l);
  l += correctionAt(curves.luma, l);
  if (useChannelCurves) {
    const encoded = toLinearSrgb(l, a, labB).map(encodeSigned);
    r = decodeSigned(encoded[0] + correctionAt(curves.red, encoded[0]));
    g = decodeSigned(encoded[1] + correctionAt(curves.green, encoded[1]));
    b = decodeSigned(encoded[2] + correctionAt(curves.blue, encoded[2]));
    [l, a, labB] = toOklab(r, g, b);
  }

  const wheelAt = l;
  l += correctionAt(curves.wheelL, wheelAt);
  a += correctionAt(curves.wheelA, wheelAt);
  labB += correctionAt(curves.wheelB, wheelAt);
  if (useSelective) {
    const chroma = Math.hypot(a, labB);
    const hue = chroma < 0.00001 ? 0 : (Math.atan2(labB, a) / fullTurn + 1) % 1;
    const chromatic = smoothstep(0.015, 0.04, chroma);
    const satAt = useSaturationAxis ? relativeSaturation(l, hue, chroma) : 0;
    let hueOffset = 0, chromaOffset = 0, lightnessOffset = 0;
    for (let offset = 0; offset < packedRanges.length; offset += 8) {
      const hueRange = packedRanges[offset + 3] > 0;
      const radius = Math.abs(packedRanges[offset + 3]);
      const hueDistance = Math.abs(hue - packedRanges[offset + 7]);
      const distance = hueRange ? Math.min(hueDistance, 1 - hueDistance)
        : Math.hypot(l - packedRanges[offset], a - packedRanges[offset + 1], labB - packedRanges[offset + 2]);
      const weight = (1 - smoothstep(0.4 * radius, radius, distance)) * (hueRange ? chromatic : 1);
      hueOffset += weight * packedRanges[offset + 4];
      chromaOffset += weight * packedRanges[offset + 5];
      lightnessOffset += weight * packedRanges[offset + 6];
    }
    const angle = fullTurn * (hueOffset + chromatic * correctionAt(curves.hue, hue));
    const strength = Math.max(0, 1 + chromaOffset)
      * (1 + chromatic * correctionAt(curves.hueCurveChroma, hue))
      * (1 + correctionAt(curves.lightnessChroma, l))
      * (1 + correctionAt(curves.saturationChroma, satAt));
    l += lightnessOffset + chromatic * correctionAt(curves.hueLightness, hue)
      + correctionAt(curves.saturationLightness, satAt);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const shiftedA = strength * (cos * a - sin * labB);
    labB = strength * (sin * a + cos * labB);
    a = shiftedA;
  }
  let rgb = toLinearSrgb(l, a, labB);
  if (!inSrgb(rgb)) {
    if (l <= 0 || l >= 1) {
      channels.fill(l <= 0 ? 0 : 1);
      return;
    }
    const scale = chromaScale(l, a, labB);
    rgb = toLinearSrgb(l, a * scale, labB * scale);
  }
  for (let channel = 0; channel < 3; channel++) channels[channel] = encodeSigned(clampUnit(rgb[channel]));
}

const preparedCorrections = new WeakMap();
function prepareCorrection(correction) {
  if (!correction) return undefined;
  const cached = preparedCorrections.get(correction);
  if (cached) return cached;
  const {curves, ranges = []} = correction;
  const packedRanges = new Float32Array(ranges.length * 8);
  for (const [index, {color, range, adjustment}] of ranges.entries()) {
    const rgb = [1, 3, 5].map(offset => decodeSigned(Number.parseInt(color.slice(offset, offset + 2), 16) / 255));
    const [l, a, b] = toOklab(...rgb);
    const hue = (Math.atan2(b, a) / fullTurn + 1) % 1;
    // Two RGBA texels per range: OKLab centre and signed radius, then the deltas and centre hue.
    packedRanges.set([l, a, b, range.kind === 'hue' ? range.radius / 360 : -range.radius, ...adjustment, hue], index * 8);
  }
  const prepared = {
    ...correction,
    packedRanges,
    rangeCount: ranges.length,
    useChannelCurves: Boolean(curves.red || curves.green || curves.blue),
    useSelective: Boolean(ranges.length || curves.hue || curves.hueCurveChroma || curves.hueLightness
      || curves.lightnessChroma || curves.saturationChroma || curves.saturationLightness),
    useSaturationAxis: Boolean(curves.saturationChroma || curves.saturationLightness),
  };
  preparedCorrections.set(correction, prepared);
  return prepared;
}

function createCorrectionTextures(gl, program) {
  const configure = () => {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  };
  gl.uniform1i(gl.getUniformLocation(program, 'correctionRows'), 2);
  gl.uniform1i(gl.getUniformLocation(program, 'saturationBoundary'), 3);
  gl.uniform1i(gl.getUniformLocation(program, 'colorRanges'), 4);
  const colorRangeCount = gl.getUniformLocation(program, 'colorRangeCount');
  const useCorrection = gl.getUniformLocation(program, 'useCorrection');
  const useChannelCurves = gl.getUniformLocation(program, 'useChannelCurves');
  const useSelective = gl.getUniformLocation(program, 'useSelective');
  const useSaturationAxis = gl.getUniformLocation(program, 'useSaturationAxis');
  const vibrance = gl.getUniformLocation(program, 'vibrance');
  gl.activeTexture(gl.TEXTURE2);
  const empty = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, empty);
  configure();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 1, 1, 0, gl.RED, gl.FLOAT, null);
  gl.activeTexture(gl.TEXTURE3);
  const boundary = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, boundary);
  configure();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 1, 1, 0, gl.RED, gl.FLOAT, null);
  gl.activeTexture(gl.TEXTURE4);
  const emptyRanges = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, emptyRanges);
  configure();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 2, 1, 0, gl.RGBA, gl.FLOAT, null);
  let boundaryReady = false;
  const maxCachedCorrections = 64;
  const textures = new Map();
  const rangeTextures = new Map();
  const touchTexture = (cache, key, texture) => {
    cache.delete(key);
    cache.set(key, texture);
    while (cache.size > maxCachedCorrections) {
      const oldest = cache.keys().next().value;
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      if (evicted) gl.deleteTexture(evicted);
    }
  };

  const bind = correction => {
    gl.uniform1i(useCorrection, correction ? 1 : 0);
    if (!correction) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, empty);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, boundary);
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, emptyRanges);
      return;
    }
    gl.activeTexture(gl.TEXTURE2);
    let texture = textures.get(correction);
    if (!texture) {
      texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      configure();
      const rows = new Float32Array(correctionRowNames.length * correctionSamples);
      correctionRowNames.forEach((name, index) => {
        const row = correction.curves[name];
        if (row) rows.set(row, index * correctionSamples);
      });
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, correctionSamples, correctionRowNames.length, 0, gl.RED, gl.FLOAT, rows);
      touchTexture(textures, correction, texture);
    } else {
      touchTexture(textures, correction, texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    }
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, boundary);
    if ((correction.useSaturationAxis || correction.vibrance) && !boundaryReady) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, hueSamples, lightnessSamples, 0, gl.RED, gl.FLOAT, getSaturationBoundary());
      boundaryReady = true;
    }
    gl.activeTexture(gl.TEXTURE4);
    let rangeTexture = rangeTextures.get(correction);
    if (correction.rangeCount > 0 && !rangeTexture) {
      rangeTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, rangeTexture);
      configure();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 2, correction.rangeCount, 0, gl.RGBA, gl.FLOAT, correction.packedRanges);
      touchTexture(rangeTextures, correction, rangeTexture);
    } else {
      if (rangeTexture) touchTexture(rangeTextures, correction, rangeTexture);
      gl.bindTexture(gl.TEXTURE_2D, rangeTexture ?? emptyRanges);
    }
    gl.uniform1i(colorRangeCount, correction.rangeCount);
    gl.uniform1i(useChannelCurves, correction.useChannelCurves ? 1 : 0);
    gl.uniform1i(useSelective, correction.useSelective ? 1 : 0);
    gl.uniform1i(useSaturationAxis, correction.useSaturationAxis ? 1 : 0);
    gl.uniform1f(vibrance, correction.vibrance ?? 0);
  };
  bind.clear = () => {
    for (const texture of textures.values()) gl.deleteTexture(texture);
    textures.clear();
    for (const texture of rangeTextures.values()) gl.deleteTexture(texture);
    rangeTextures.clear();
  };
  return bind;
}
`;
