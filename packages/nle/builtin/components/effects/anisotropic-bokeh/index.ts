import {
  defineProcess,
  msg,
  p,
  type HypitComponentLocalization,
  type PictureUniformBinding,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "effect.bokehBlur.focusRange": "景深范围",
      "effect.bokehBlur.maxRadius": "最大散景半径",
      "effect.bokehBlur.highlightBoost": "高光散景增强",
      "effect.bokehBlur.samples": "光圈采样数",
      "effect.anisotropicBokeh.title": "变形宽银幕散景",
      "effect.anisotropicBokeh.focusDepth": "对焦平面",
      "effect.anisotropicBokeh.squeeze": "变形压缩比",
      "effect.anisotropicBokeh.bladeAngle": "光圈角度",
      "effect.anisotropicBokeh.blades": "光圈叶片数",
      "effect.depth.depthMap": "深度图",
      "effect.depth.encoding": "深度编码",
      "effect.depth.encoding.auto": "自动识别",
      "effect.depth.encoding.inferno": "Inferno 伪彩色",
      "effect.depth.encoding.grayscale": "灰度深度",
      "effect.depth.invert": "反转深度"
    },
    "zh-TW": {
      "effect.bokehBlur.focusRange": "景深範圍",
      "effect.bokehBlur.maxRadius": "最大散景半徑",
      "effect.bokehBlur.highlightBoost": "高光散景增強",
      "effect.bokehBlur.samples": "光圈取樣數",
      "effect.anisotropicBokeh.title": "變形寬銀幕散景",
      "effect.anisotropicBokeh.focusDepth": "對焦平面",
      "effect.anisotropicBokeh.squeeze": "變形壓縮比",
      "effect.anisotropicBokeh.bladeAngle": "光圈角度",
      "effect.anisotropicBokeh.blades": "光圈葉片數",
      "effect.depth.depthMap": "深度圖",
      "effect.depth.encoding": "深度編碼",
      "effect.depth.encoding.auto": "自動識別",
      "effect.depth.encoding.inferno": "Inferno 偽彩色",
      "effect.depth.encoding.grayscale": "灰階深度",
      "effect.depth.invert": "反轉深度"
    },
    "en": {
      "effect.bokehBlur.focusRange": "Depth of field",
      "effect.bokehBlur.maxRadius": "Max bokeh radius",
      "effect.bokehBlur.highlightBoost": "Highlight bokeh",
      "effect.bokehBlur.samples": "Aperture samples",
      "effect.anisotropicBokeh.title": "Anisotropic Bokeh",
      "effect.anisotropicBokeh.focusDepth": "Focus plane",
      "effect.anisotropicBokeh.squeeze": "Anamorphic squeeze",
      "effect.anisotropicBokeh.bladeAngle": "Aperture angle",
      "effect.anisotropicBokeh.blades": "Iris blades",
      "effect.depth.depthMap": "Depth map",
      "effect.depth.encoding": "Depth encoding",
      "effect.depth.encoding.auto": "Auto",
      "effect.depth.encoding.inferno": "Inferno colormap",
      "effect.depth.encoding.grayscale": "Grayscale",
      "effect.depth.invert": "Invert depth"
    },
    "ja": {
      "effect.bokehBlur.focusRange": "被写界深度",
      "effect.bokehBlur.maxRadius": "最大ボケ半径",
      "effect.bokehBlur.highlightBoost": "ハイライト強調",
      "effect.bokehBlur.samples": "絞りサンプル数",
      "effect.anisotropicBokeh.title": "アナモルフィックボケ",
      "effect.anisotropicBokeh.focusDepth": "焦点面",
      "effect.anisotropicBokeh.squeeze": "スクイーズ比",
      "effect.anisotropicBokeh.bladeAngle": "絞り角度",
      "effect.anisotropicBokeh.blades": "絞り羽根枚数",
      "effect.depth.depthMap": "深度マップ",
      "effect.depth.encoding": "深度エンコード",
      "effect.depth.encoding.auto": "自動",
      "effect.depth.encoding.inferno": "Inferno カラーマップ",
      "effect.depth.encoding.grayscale": "グレースケール",
      "effect.depth.invert": "深度を反転"
    },
    "ko": {
      "effect.bokehBlur.focusRange": "피사계 심도",
      "effect.bokehBlur.maxRadius": "최대 보케 반경",
      "effect.bokehBlur.highlightBoost": "하이라이트 보케",
      "effect.bokehBlur.samples": "조리개 샘플 수",
      "effect.anisotropicBokeh.title": "아나모픽 보케",
      "effect.anisotropicBokeh.focusDepth": "초점 평면",
      "effect.anisotropicBokeh.squeeze": "스퀴즈 비율",
      "effect.anisotropicBokeh.bladeAngle": "조리개 각도",
      "effect.anisotropicBokeh.blades": "조리개 날 수",
      "effect.depth.depthMap": "깊이 맵",
      "effect.depth.encoding": "깊이 인코딩",
      "effect.depth.encoding.auto": "자동",
      "effect.depth.encoding.inferno": "Inferno 컬러맵",
      "effect.depth.encoding.grayscale": "그레이스케일",
      "effect.depth.invert": "깊이 반전"
    },
    "es": {
      "effect.bokehBlur.focusRange": "Profundidad de campo",
      "effect.bokehBlur.maxRadius": "Radio máximo de bokeh",
      "effect.bokehBlur.highlightBoost": "Realce de altas luces",
      "effect.bokehBlur.samples": "Muestras de apertura",
      "effect.anisotropicBokeh.title": "Bokeh anisótropo",
      "effect.anisotropicBokeh.focusDepth": "Plano de enfoque",
      "effect.anisotropicBokeh.squeeze": "Compresión anamórfica",
      "effect.anisotropicBokeh.bladeAngle": "Ángulo de apertura",
      "effect.anisotropicBokeh.blades": "Palas del diafragma",
      "effect.depth.depthMap": "Mapa de profundidad",
      "effect.depth.encoding": "Codificación de profundidad",
      "effect.depth.encoding.auto": "Automático",
      "effect.depth.encoding.inferno": "Mapa de color Inferno",
      "effect.depth.encoding.grayscale": "Escala de grises",
      "effect.depth.invert": "Invertir profundidad"
    },
    "fr": {
      "effect.bokehBlur.focusRange": "Profondeur de champ",
      "effect.bokehBlur.maxRadius": "Rayon max. du bokeh",
      "effect.bokehBlur.highlightBoost": "Accentuation des hautes lumières",
      "effect.bokehBlur.samples": "Échantillons d’ouverture",
      "effect.anisotropicBokeh.title": "Bokeh anisotrope",
      "effect.anisotropicBokeh.focusDepth": "Plan de mise au point",
      "effect.anisotropicBokeh.squeeze": "Anamorphose",
      "effect.anisotropicBokeh.bladeAngle": "Angle d’ouverture",
      "effect.anisotropicBokeh.blades": "Lamelles de diaphragme",
      "effect.depth.depthMap": "Carte de profondeur",
      "effect.depth.encoding": "Encodage de profondeur",
      "effect.depth.encoding.auto": "Automatique",
      "effect.depth.encoding.inferno": "Palette Inferno",
      "effect.depth.encoding.grayscale": "Niveaux de gris",
      "effect.depth.invert": "Inverser la profondeur"
    },
    "de": {
      "effect.bokehBlur.focusRange": "Schärfentiefe",
      "effect.bokehBlur.maxRadius": "Max. Bokeh-Radius",
      "effect.bokehBlur.highlightBoost": "Spitzlicht-Bokeh",
      "effect.bokehBlur.samples": "Blenden-Abtastungen",
      "effect.anisotropicBokeh.title": "Anisotropes Bokeh",
      "effect.anisotropicBokeh.focusDepth": "Fokusebene",
      "effect.anisotropicBokeh.squeeze": "Anamorph-Faktor",
      "effect.anisotropicBokeh.bladeAngle": "Blendenwinkel",
      "effect.anisotropicBokeh.blades": "Blendenlamellen",
      "effect.depth.depthMap": "Tiefenkarte",
      "effect.depth.encoding": "Tiefenkodierung",
      "effect.depth.encoding.auto": "Automatisch",
      "effect.depth.encoding.inferno": "Inferno-Farbkarte",
      "effect.depth.encoding.grayscale": "Graustufen",
      "effect.depth.invert": "Tiefe umkehren"
    },
    "pt": {
      "effect.bokehBlur.focusRange": "Profundidade de campo",
      "effect.bokehBlur.maxRadius": "Raio máximo do bokeh",
      "effect.bokehBlur.highlightBoost": "Realce de altas luzes",
      "effect.bokehBlur.samples": "Amostras de abertura",
      "effect.anisotropicBokeh.title": "Bokeh anisotrópico",
      "effect.anisotropicBokeh.focusDepth": "Plano de foco",
      "effect.anisotropicBokeh.squeeze": "Compressão anamórfica",
      "effect.anisotropicBokeh.bladeAngle": "Ângulo de abertura",
      "effect.anisotropicBokeh.blades": "Lâminas do diafragma",
      "effect.depth.depthMap": "Mapa de profundidade",
      "effect.depth.encoding": "Codificação de profundidade",
      "effect.depth.encoding.auto": "Automático",
      "effect.depth.encoding.inferno": "Mapa de cores Inferno",
      "effect.depth.encoding.grayscale": "Escala de cinza",
      "effect.depth.invert": "Inverter profundidade"
    }
  }
};

const anisotropicDepthDecodeFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_hasDepthMap > 0.5) {
    let dm = sample_u_depthMap(in.uv, 0.0);
    if (dm.a > 0.001) {
      return vec4<f32>(hypitDecodeDepthMap(dm, u.u_depthEncoding, u.u_invertDepth), 1.0, 0.0, 1.0);
    }
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  return vec4<f32>(hypitDepthAovNearness(sample_u_depth3d(in.uv, 0.0), u.u_invertDepth), 0.0, 1.0);
}
`;

const anisotropicDepthCleanFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let c = sample_u_rawDepth(in.uv, 0.0);
  if (u.u_hasDepthMap <= 0.5 || c.y < 0.5) { return c; }
  let stepUv = vec2<f32>(1.0) / max(b.u_resolution, vec2<f32>(1.0));
  let s0 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>(-1.0, -1.0), 0.0).x;
  let s1 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 0.0, -1.0), 0.0).x;
  let s2 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 1.0, -1.0), 0.0).x;
  let s3 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>(-1.0,  0.0), 0.0).x;
  let s4 = c.x;
  let s5 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 1.0,  0.0), 0.0).x;
  let s6 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>(-1.0,  1.0), 0.0).x;
  let s7 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 0.0,  1.0), 0.0).x;
  let s8 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 1.0,  1.0), 0.0).x;
  return vec4<f32>(hypitMedian9(array<f32, 9>(s0, s1, s2, s3, s4, s5, s6, s7, s8)), c.y, 0.0, 1.0);
}
`;

const anisoCocWgsl = `
fn anisoCocPx(nearness: f32, valid: f32, maxR: f32) -> f32 {
  if (valid < 0.5) { return maxR; }
  let excess = max(abs(nearness - u.u_focusDepth) - u.u_focusRange, 0.0);
  let denom = max(0.32, u.u_focusRange * 1.4);
  return clamp(excess / denom, 0.0, 1.0) * maxR;
}
`;

const anisotropicBokehCocDilateFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};

${anisoCocWgsl}
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let cd = sample_u_depth(in.uv, 0.0).xy;
  let centerCoc = anisoCocPx(cd.x, cd.y, maxR);
  var gatherR = centerCoc;
  if (maxR > 0.15 && cd.y >= 0.5) {
    let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
    let sq = clamp(u.u_squeeze, 0.25, 4.0);
    let sx = 1.0 / sqrt(sq);
    let sy = sqrt(sq);
    let ca = cos(u.u_bladeAngle);
    let sa = sin(u.u_bladeAngle);
    var dirs = array<vec2<f32>, 8>(
      vec2<f32>(1.0, 0.0), vec2<f32>(-1.0, 0.0),
      vec2<f32>(0.0, 1.0), vec2<f32>(0.0, -1.0),
      vec2<f32>(0.70710678, 0.70710678), vec2<f32>(-0.70710678, 0.70710678),
      vec2<f32>(0.70710678, -0.70710678), vec2<f32>(-0.70710678, -0.70710678)
    );
    for (var k: i32 = 0; k < 8; k = k + 1) {
      let ell = vec2<f32>(dirs[k].x * sx, dirs[k].y * sy);
      let rot = vec2<f32>(ell.x * ca - ell.y * sa, ell.x * sa + ell.y * ca);
      let offIn = rot * (maxR * 0.5) * invRegion;
      let offOut = rot * maxR * invRegion;
      let dIn = sample_u_depth(clamp(in.uv + offIn, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
      if (dIn.y >= 0.5 && dIn.x > cd.x + 0.03) {
        gatherR = max(gatherR, anisoCocPx(dIn.x, dIn.y, maxR));
      }
      let dOut = sample_u_depth(clamp(in.uv + offOut, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
      if (dOut.y >= 0.5 && dOut.x > cd.x + 0.03) {
        gatherR = max(gatherR, anisoCocPx(dOut.x, dOut.y, maxR));
      }
    }
  }
  return vec4<f32>(centerCoc, gatherR, cd.x, cd.y);
}
`;

const anisotropicBokehFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};

${anisoCocWgsl}
fn polygonApertureScale(ang: f32, blades: f32) -> f32 {
  if (blades < 3.0) { return 1.0; }
  let n = floor(blades + 0.5);
  let sector = 6.2831853 / n;
  let halfSector = sector * 0.5;
  let wrapped = ang - sector * floor(ang / sector);
  let local = abs(wrapped - halfSector);
  return cos(halfSector) / max(cos(local), 0.25);
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let centerCol = sample_u_signal(in.uv, 0.0);
  if (maxR <= 0.15) { return centerCol; }

  let cd = sample_u_depth(in.uv, 0.0).xy;
  let hasCenterDepth = cd.y >= 0.5;
  let centerCoc = anisoCocPx(cd.x, cd.y, maxR);
  let dilated = sample_u_coc(in.uv, 0.0);
  let gatherR = max(centerCoc, dilated.y);
  if (gatherR <= 0.15) { return centerCol; }

  let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
  let sq = clamp(u.u_squeeze, 0.25, 4.0);
  let sx = 1.0 / sqrt(sq);
  let sy = sqrt(sq);
  let ca = cos(u.u_bladeAngle);
  let sa = sin(u.u_bladeAngle);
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
    let polyR = polygonApertureScale(ang, u.u_blades);
    let distPx = frac * gatherR;
    let localDisc = vec2<f32>(cos(ang) * sx, sin(ang) * sy) * (distPx * polyR);
    let rotPx = vec2<f32>(localDisc.x * ca - localDisc.y * sa, localDisc.x * sa + localDisc.y * ca);
    let tapUv = clamp(in.uv + rotPx * invRegion, vec2<f32>(0.0), vec2<f32>(1.0));
    let td = sample_u_depth(tapUv, 0.0).xy;
    let tapHasDepth = td.y >= 0.5;
    let tapCoc = anisoCocPx(td.x, td.y, maxR);

    var cov = 1.0;
    if (hasCenterDepth) {
      if (tapHasDepth && td.x > cd.x + 0.03) {
        cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
      } else {
        cov = smoothstep(distPx - 1.0, distPx + 1.0, centerCoc);
      }
    } else if (tapHasDepth) {
      cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
    }

    if (cov > 0.001) {
      let tapCol = sample_u_signal(tapUv, lod);
      let tapStraight = select(vec3<f32>(0.0), max(tapCol.rgb, vec3<f32>(0.0)) / max(tapCol.a, 1e-4), tapCol.a > 1e-4);
      let luma = min(hypitRec709Luma(tapStraight), 32.0);
      let hi = 1.0 + hiStrength * smoothstep(0.65, 1.5, luma) * luma * clamp(tapCol.a, 0.0, 1.0);
      let w = cov * hi;
      acc += tapCol * w;
      wSum += w;
    }
  }
  return acc / max(wSum, 1e-5);
}
`;

export default defineProcess({
  title: msg("effect.anisotropicBokeh.title", "Anisotropic Bokeh"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      depthMap: p.picture({
        label: msg("effect.depth.depthMap", "Depth map"),
        required: false,
        defaultFit: "fill",
        encoding: "data",
      }),
      depthEncoding: p.select({
        label: msg("effect.depth.encoding", "Depth encoding"),
        default: "auto",
        options: [
          { value: "auto", label: msg("effect.depth.encoding.auto", "Auto") },
          { value: "inferno", label: msg("effect.depth.encoding.inferno", "Inferno colormap") },
          { value: "grayscale", label: msg("effect.depth.encoding.grayscale", "Grayscale") },
        ],
      }),
      invertDepth: p.boolean({ label: msg("effect.depth.invert", "Invert depth"), default: false }),
      focusDepth: p.number({ label: msg("effect.anisotropicBokeh.focusDepth", "Focus plane"), default: 75, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
      focusRange: p.number({ label: msg("effect.bokehBlur.focusRange", "Depth of field"), default: 15, min: 0, max: 80, step: 0.5, unit: "%", slider: true, animatable: true }),
      maxRadius: p.number({ label: msg("effect.bokehBlur.maxRadius", "Max bokeh radius"), default: 18, min: 0, max: 48, step: 0.5, unit: "px", slider: true, animatable: true }),
      squeeze: p.number({ label: msg("effect.anisotropicBokeh.squeeze", "Anamorphic squeeze"), default: 2.0, min: 0.25, max: 4.0, step: 0.05, slider: true, animatable: true }),
      bladeAngle: p.number({ label: msg("effect.anisotropicBokeh.bladeAngle", "Aperture angle"), default: 0, min: -90, max: 90, step: 1, unit: "°", slider: true, animatable: true }),
      blades: p.number({ label: msg("effect.anisotropicBokeh.blades", "Iris blades"), default: 0, min: 0, max: 9, step: 1, slider: true }),
      highlightBoost: p.number({ label: msg("effect.bokehBlur.highlightBoost", "Highlight bokeh"), default: 0.6, min: 0, max: 3, step: 0.05, slider: true, animatable: true }),
      samples: p.number({ label: msg("effect.bokehBlur.samples", "Aperture samples"), default: 40, min: 16, max: 64, step: 4, slider: true }),
    },
  render: ({ props, pictures, animated }) => {
      const encVal = props.depthEncoding === "inferno" ? 1 : props.depthEncoding === "grayscale" ? 2 : 0;
      const maxR = Math.max(0, Math.min(64, animated.numberBounds("maxRadius", props.maxRadius).max));
      const sqBounds = animated.numberBounds("squeeze", props.squeeze);
      const maxStretch = Math.max(Math.sqrt(Math.max(0.25, sqBounds.max)), 1 / Math.sqrt(Math.max(0.25, sqBounds.min)));
      const pad = Math.min(128, Math.ceil(maxR * maxStretch));
      const bindings: Record<string, PictureUniformBinding> = {};
      if (animated.has("focusDepth")) bindings.u_focusDepth = { param: "focusDepth", fallback: props.focusDepth, scale: 0.01, min: 0, max: 1 };
      if (animated.has("focusRange")) bindings.u_focusRange = { param: "focusRange", fallback: props.focusRange, scale: 0.01, min: 0, max: 0.8 };
      if (animated.has("maxRadius")) bindings.u_maxRadius = { param: "maxRadius", fallback: props.maxRadius, min: 0, max: 64 };
      if (animated.has("squeeze")) bindings.u_squeeze = { param: "squeeze", fallback: props.squeeze, min: 0.25, max: 4 };
      if (animated.has("bladeAngle")) bindings.u_bladeAngle = { param: "bladeAngle", fallback: props.bladeAngle, scale: Math.PI / 180 };
      if (animated.has("highlightBoost")) bindings.u_highlightBoost = { param: "highlightBoost", fallback: props.highlightBoost, min: 0, max: 3 };
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          precision: "rgba16f",
          spatial: { includeReference: true },
          inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
          bypassWhen: [{ uniform: "u_maxRadius", threshold: 0.15 }],
          optionalInputs: ["depthMap"],
          inputEncodings: { depthMap: "data" },
          aovInputs: {
            depth3d: { kind: "depth", input: "signal" },
          },
          passes: [
            {
              id: "depth-decode",
              fragment: anisotropicDepthDecodeFragment,
              inputs: { u_depthMap: "depthMap", u_depth3d: "depth3d" },
              samplers: {
                u_depthMap: { addressMode: "clamp-to-edge", filter: "nearest" },
                u_depth3d: { addressMode: "clamp-to-edge", filter: "nearest" },
              },
              precision: "rgba16f",
            },
            {
              id: "depth-clean",
              fragment: anisotropicDepthCleanFragment,
              inputs: { u_rawDepth: "depth-decode" },
              samplers: {
                u_rawDepth: { addressMode: "clamp-to-edge", filter: "nearest" },
              },
              precision: "rgba16f",
            },
            {
              id: "coc-dilate",
              fragment: anisotropicBokehCocDilateFragment,
              inputs: { u_depth: "depth-clean" },
              samplers: {
                u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
              },
              scale: 0.5,
              precision: "rgba16f",
            },
            {
              id: "anisotropic-bokeh",
              fragment: anisotropicBokehFragment,
              inputs: { u_signal: "signal", u_depth: "depth-clean", u_coc: "coc-dilate" },
              samplers: {
                u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" },
                u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
                u_coc: { addressMode: "clamp-to-edge", filter: "nearest" },
              },
              precision: "rgba16f",
            },
          ],
          uniforms: {
            u_focusDepth: props.focusDepth / 100,
            u_focusRange: props.focusRange / 100,
            u_maxRadius: props.maxRadius,
            u_squeeze: props.squeeze,
            u_bladeAngle: (props.bladeAngle * Math.PI) / 180,
            u_blades: Math.max(0, Math.min(9, Math.round(props.blades))),
            u_highlightBoost: props.highlightBoost,
            u_samples: Math.max(16, Math.min(64, Math.round(props.samples))),
            u_hasDepthMap: pictures.depthMap.bound ? 1 : 0,
            u_depthEncoding: encVal,
            u_invertDepth: props.invertDepth ? 1 : 0,
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    },
});
