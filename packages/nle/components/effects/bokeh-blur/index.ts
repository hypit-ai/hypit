import {
  defineProcess,
  msg,
  p,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "effect.bokehBlur.title": "景深散景模糊",
      "effect.bokehBlur.focusDistance": "对焦距离",
      "effect.bokehBlur.focusRange": "景深范围",
      "effect.bokehBlur.maxRadius": "最大散景半径",
      "effect.bokehBlur.highlightBoost": "高光散景增强",
      "effect.bokehBlur.samples": "光圈采样数"
    },
    "zh-TW": {
      "effect.bokehBlur.title": "景深散景模糊",
      "effect.bokehBlur.focusDistance": "對焦距離",
      "effect.bokehBlur.focusRange": "景深範圍",
      "effect.bokehBlur.maxRadius": "最大散景半徑",
      "effect.bokehBlur.highlightBoost": "高光散景增強",
      "effect.bokehBlur.samples": "光圈取樣數"
    },
    "en": {
      "effect.bokehBlur.title": "Bokeh Depth Blur",
      "effect.bokehBlur.focusDistance": "Focus distance",
      "effect.bokehBlur.focusRange": "Depth of field",
      "effect.bokehBlur.maxRadius": "Max bokeh radius",
      "effect.bokehBlur.highlightBoost": "Highlight bokeh",
      "effect.bokehBlur.samples": "Aperture samples"
    },
    "ja": {
      "effect.bokehBlur.title": "被写界深度ボケ",
      "effect.bokehBlur.focusDistance": "焦点距離",
      "effect.bokehBlur.focusRange": "被写界深度",
      "effect.bokehBlur.maxRadius": "最大ボケ半径",
      "effect.bokehBlur.highlightBoost": "ハイライト強調",
      "effect.bokehBlur.samples": "絞りサンプル数"
    },
    "ko": {
      "effect.bokehBlur.title": "심도 보케 블러",
      "effect.bokehBlur.focusDistance": "초점 거리",
      "effect.bokehBlur.focusRange": "피사계 심도",
      "effect.bokehBlur.maxRadius": "최대 보케 반경",
      "effect.bokehBlur.highlightBoost": "하이라이트 보케",
      "effect.bokehBlur.samples": "조리개 샘플 수"
    },
    "es": {
      "effect.bokehBlur.title": "Desenfoque bokeh de profundidad",
      "effect.bokehBlur.focusDistance": "Distancia de enfoque",
      "effect.bokehBlur.focusRange": "Profundidad de campo",
      "effect.bokehBlur.maxRadius": "Radio máximo de bokeh",
      "effect.bokehBlur.highlightBoost": "Realce de altas luces",
      "effect.bokehBlur.samples": "Muestras de apertura"
    },
    "fr": {
      "effect.bokehBlur.title": "Flou bokeh de profondeur",
      "effect.bokehBlur.focusDistance": "Distance de mise au point",
      "effect.bokehBlur.focusRange": "Profondeur de champ",
      "effect.bokehBlur.maxRadius": "Rayon max. du bokeh",
      "effect.bokehBlur.highlightBoost": "Accentuation des hautes lumières",
      "effect.bokehBlur.samples": "Échantillons d’ouverture"
    },
    "de": {
      "effect.bokehBlur.title": "Tiefenschärfe-Bokeh",
      "effect.bokehBlur.focusDistance": "Fokusdistanz",
      "effect.bokehBlur.focusRange": "Schärfentiefe",
      "effect.bokehBlur.maxRadius": "Max. Bokeh-Radius",
      "effect.bokehBlur.highlightBoost": "Spitzlicht-Bokeh",
      "effect.bokehBlur.samples": "Blenden-Abtastungen"
    },
    "pt": {
      "effect.bokehBlur.title": "Desfoque bokeh de profundidade",
      "effect.bokehBlur.focusDistance": "Distância de foco",
      "effect.bokehBlur.focusRange": "Profundidade de campo",
      "effect.bokehBlur.maxRadius": "Raio máximo do bokeh",
      "effect.bokehBlur.highlightBoost": "Realce de altas luzes",
      "effect.bokehBlur.samples": "Amostras de abertura"
    }
  }
};

const bokehCocWgsl = `
fn bokehCocPx(d: vec4<f32>, maxR: f32) -> f32 {
  if (d.z < 0.5) { return maxR; }
  let vz = max(d.x, 1.0);
  let fDist = max(u.u_focusDistance, 1.0);
  let fRange = max(u.u_focusRange, 0.0);
  let excess = max(abs(vz - fDist) - fRange, 0.0);
  let denom = max(min(vz, fDist) * 0.5, max(fRange, 100.0));
  return clamp(excess / denom, 0.0, 1.0) * maxR;
}
`;

const bokehCocDilateFragment = `
struct Params {
  u_focusDistance: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_highlightBoost: f32,
  u_samples: f32,
};

${bokehCocWgsl}
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let centerDepth = sample_u_depth(in.uv, 0.0);
  let hasCenterDepth = centerDepth.z >= 0.5;
  let centerCoc = bokehCocPx(centerDepth, maxR);
  var gatherR = centerCoc;
  if (maxR > 0.15 && hasCenterDepth) {
    let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
    var dirs = array<vec2<f32>, 8>(
      vec2<f32>(1.0, 0.0), vec2<f32>(-1.0, 0.0),
      vec2<f32>(0.0, 1.0), vec2<f32>(0.0, -1.0),
      vec2<f32>(0.70710678, 0.70710678), vec2<f32>(-0.70710678, 0.70710678),
      vec2<f32>(0.70710678, -0.70710678), vec2<f32>(-0.70710678, -0.70710678)
    );
    let innerOff = maxR * 0.5 * invRegion;
    let outerOff = maxR * invRegion;
    for (var k: i32 = 0; k < 8; k = k + 1) {
      let pdIn = sample_u_depth(clamp(in.uv + dirs[k] * innerOff, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      if (pdIn.z >= 0.5 && pdIn.x < centerDepth.x - 1.0) {
        gatherR = max(gatherR, bokehCocPx(pdIn, maxR));
      }
      let pdOut = sample_u_depth(clamp(in.uv + dirs[k] * outerOff, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      if (pdOut.z >= 0.5 && pdOut.x < centerDepth.x - 1.0) {
        gatherR = max(gatherR, bokehCocPx(pdOut, maxR));
      }
    }
  }
  return vec4<f32>(centerCoc, gatherR, centerDepth.x, centerDepth.z);
}
`;

const bokehBlurFragment = `
struct Params {
  u_focusDistance: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_highlightBoost: f32,
  u_samples: f32,
};

${bokehCocWgsl}
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let centerCol = sample_u_signal(in.uv, 0.0);
  if (maxR <= 0.15) { return centerCol; }

  let centerDepth = sample_u_depth(in.uv, 0.0);
  let hasCenterDepth = centerDepth.z >= 0.5;
  let centerCoc = bokehCocPx(centerDepth, maxR);
  let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
  let dilatedCoc = sample_u_coc(in.uv, 0.0);
  let gatherR = max(centerCoc, dilatedCoc.y);
  if (gatherR <= 0.15) { return centerCol; }

  let requestedCount = clamp(i32(round(u.u_samples)), 16, 64);
  let qualityCap = select(select(40, 64, b.u_quality > 1.5), 24, b.u_quality < 0.5);
  let count = min(requestedCount, qualityCap);
  let goldenAngle = 2.39996323;
  let baseAngle = hypitIgn(in.pos.xy) * 6.2831853;
  let physRadius = gatherR * max(b.u_density, 0.25);
  let lod = clamp(log2(max(1.0, (physRadius / sqrt(f32(count))) * 1.35)), 0.0, 3.0);
  let hiStrength = max(0.0, u.u_highlightBoost);

  let centerStraight = select(vec3<f32>(0.0), max(centerCol.rgb, vec3<f32>(0.0)) / max(centerCol.a, 1e-4), centerCol.a > 1e-4);
  let centerLuma = min(hypitRec709Luma(centerStraight), 32.0);
  let centerHi = 1.0 + hiStrength * smoothstep(0.65, 1.5, centerLuma) * centerLuma * clamp(centerCol.a, 0.0, 1.0);
  var acc = centerCol * centerHi;
  var wSum = centerHi;

  for (var i: i32 = 1; i < 64; i = i + 1) {
    if (i >= count) { break; }
    let frac = sqrt((f32(i) + 0.5) / f32(count));
    let ang = baseAngle + f32(i) * goldenAngle;
    let distPx = frac * gatherR;
    let offUv = vec2<f32>(cos(ang), sin(ang)) * distPx * invRegion;
    let tapUv = clamp(in.uv + offUv, vec2<f32>(0.0), vec2<f32>(1.0));
    let tapDepth = sample_u_depth(tapUv, 0.0);
    let tapHasDepth = tapDepth.z >= 0.5;
    let tapCoc = bokehCocPx(tapDepth, maxR);

    var cov = 1.0;
    if (hasCenterDepth) {
      if (tapHasDepth && tapDepth.x < centerDepth.x - 1.0) {
        // Nearer foreground tap blooms over background only according to its own CoC.
        cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
      } else {
        // Same-depth, farther background, or empty background tap never bleeds over sharp foreground.
        cov = smoothstep(distPx - 1.0, distPx + 1.0, centerCoc);
      }
    } else if (tapHasDepth) {
      // Center is empty background: only out-of-focus 3D cards feather outward; sharp edges stay crisp.
      cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
    }

    if (cov > 0.001) {
      let tapCol = sample_u_signal(tapUv, lod);
      let tapStraight = select(vec3<f32>(0.0), max(tapCol.rgb, vec3<f32>(0.0)) / max(tapCol.a, 1e-4), tapCol.a > 1e-4);
      let luma = min(hypitRec709Luma(tapStraight), 32.0);
      let hi = 1.0 + hiStrength * smoothstep(0.65, 1.5, luma) * luma * clamp(tapCol.a, 0.0, 1.0);
      let w = cov * hi;
      acc = acc + tapCol * w;
      wSum = wSum + w;
    }
  }
  return acc / max(wSum, 1e-5);
}
`;

export default defineProcess({
  title: msg("effect.bokehBlur.title", "Bokeh Depth Blur"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      focusDistance: p.number({ label: msg("effect.bokehBlur.focusDistance", "Focus distance"), default: 1200, min: 10, max: 20000, step: 10, unit: "px", slider: true, animatable: true }),
      focusRange: p.number({ label: msg("effect.bokehBlur.focusRange", "Depth of field"), default: 180, min: 0, max: 5000, step: 10, unit: "px", slider: true, animatable: true }),
      maxRadius: p.number({ label: msg("effect.bokehBlur.maxRadius", "Max bokeh radius"), default: 18, min: 0, max: 48, step: 0.5, unit: "px", slider: true, animatable: true }),
      highlightBoost: p.number({ label: msg("effect.bokehBlur.highlightBoost", "Highlight bokeh"), default: 0.4, min: 0, max: 2, step: 0.05, slider: true, animatable: true }),
      samples: p.number({ label: msg("effect.bokehBlur.samples", "Aperture samples"), default: 40, min: 16, max: 64, step: 4, slider: true }),
    },
  render: ({ props, animated }) => {
      const bindings: Record<string, string> = {};
      if (animated.has("focusDistance")) bindings.u_focusDistance = "focusDistance";
      if (animated.has("focusRange")) bindings.u_focusRange = "focusRange";
      if (animated.has("maxRadius")) bindings.u_maxRadius = "maxRadius";
      if (animated.has("highlightBoost")) bindings.u_highlightBoost = "highlightBoost";
      const maxR = Math.max(0, Math.min(64, animated.numberBounds("maxRadius", props.maxRadius).max));
      const pad = Math.ceil(maxR);
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          spatial: { includeReference: true },
          inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
          bypassWhen: [{ uniform: "u_maxRadius", threshold: 0.15 }],
          precision: "rgba16f",
          aovInputs: {
            depth: { kind: "depth", input: "signal" },
          },
          passes: [
            {
              id: "coc-dilate",
              fragment: bokehCocDilateFragment,
              inputs: { u_depth: "depth" },
              samplers: {
                u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
              },
              scale: 0.5,
              precision: "rgba16f",
            },
            {
              id: "bokeh",
              fragment: bokehBlurFragment,
              inputs: { u_signal: "signal", u_depth: "depth", u_coc: "coc-dilate" },
              samplers: {
                u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" },
                u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
                u_coc: { addressMode: "clamp-to-edge", filter: "nearest" },
              },
              precision: "rgba16f",
            },
          ],
          uniforms: {
            u_focusDistance: props.focusDistance,
            u_focusRange: props.focusRange,
            u_maxRadius: props.maxRadius,
            u_highlightBoost: props.highlightBoost,
            u_samples: Math.max(16, Math.min(64, Math.round(props.samples))),
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    },
});
