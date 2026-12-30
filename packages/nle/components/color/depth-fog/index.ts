import {
  defineProcess,
  msg,
  p,
  srgbToLinearScalar,
  type HypitComponentLocalization,
  type PictureUniformBinding,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "depth.depthMap": "深度图",
      "depth.encoding": "深度编码",
      "depth.encoding.auto": "自动识别",
      "depth.encoding.inferno": "Inferno 伪彩色",
      "depth.encoding.grayscale": "灰度深度",
      "depth.invert": "反转深度",
      "depthFog.title": "景深大气雾化",
      "depthFog.density": "雾气浓度",
      "depthFog.startDepth": "起始距离",
      "depthFog.endDepth": "终止距离",
      "depthFog.falloff": "衰减曲线",
      "depthFog.falloff.linear": "线性",
      "depthFog.falloff.exponential": "指数大气",
      "depthFog.falloff.smooth": "平滑",
      "depthFog.color": "雾气颜色",
      "depthFog.heightFalloff": "低空薄雾"
    },
    "zh-TW": {
      "depth.depthMap": "深度圖",
      "depth.encoding": "深度編碼",
      "depth.encoding.auto": "自動識別",
      "depth.encoding.inferno": "Inferno 偽彩色",
      "depth.encoding.grayscale": "灰階深度",
      "depth.invert": "反轉深度",
      "depthFog.title": "景深大氣霧化",
      "depthFog.density": "霧氣濃度",
      "depthFog.startDepth": "起始距離",
      "depthFog.endDepth": "終止距離",
      "depthFog.falloff": "衰減曲線",
      "depthFog.falloff.linear": "線性",
      "depthFog.falloff.exponential": "指數大氣",
      "depthFog.falloff.smooth": "平滑",
      "depthFog.color": "霧氣顏色",
      "depthFog.heightFalloff": "低空薄霧"
    },
    "en": {
      "depth.depthMap": "Depth map",
      "depth.encoding": "Depth encoding",
      "depth.encoding.auto": "Auto",
      "depth.encoding.inferno": "Inferno colormap",
      "depth.encoding.grayscale": "Grayscale",
      "depth.invert": "Invert depth",
      "depthFog.title": "Depth Fog",
      "depthFog.density": "Density",
      "depthFog.startDepth": "Start distance",
      "depthFog.endDepth": "End distance",
      "depthFog.falloff": "Falloff",
      "depthFog.falloff.linear": "Linear",
      "depthFog.falloff.exponential": "Exponential",
      "depthFog.falloff.smooth": "Smooth",
      "depthFog.color": "Fog color",
      "depthFog.heightFalloff": "Ground mist"
    },
    "ja": {
      "depth.depthMap": "深度マップ",
      "depth.encoding": "深度エンコード",
      "depth.encoding.auto": "自動",
      "depth.encoding.inferno": "Inferno カラーマップ",
      "depth.encoding.grayscale": "グレースケール",
      "depth.invert": "深度を反転",
      "depthFog.title": "深度フォグ",
      "depthFog.density": "濃度",
      "depthFog.startDepth": "開始距離",
      "depthFog.endDepth": "終了距離",
      "depthFog.falloff": "減衰",
      "depthFog.falloff.linear": "リニア",
      "depthFog.falloff.exponential": "指数",
      "depthFog.falloff.smooth": "スムーズ",
      "depthFog.color": "フォグカラー",
      "depthFog.heightFalloff": "地上ミスト"
    },
    "ko": {
      "depth.depthMap": "깊이 맵",
      "depth.encoding": "깊이 인코딩",
      "depth.encoding.auto": "자동",
      "depth.encoding.inferno": "Inferno 컬러맵",
      "depth.encoding.grayscale": "그레이스케일",
      "depth.invert": "깊이 반전",
      "depthFog.title": "심도 안개",
      "depthFog.density": "농도",
      "depthFog.startDepth": "시작 거리",
      "depthFog.endDepth": "끝 거리",
      "depthFog.falloff": "감쇠",
      "depthFog.falloff.linear": "선형",
      "depthFog.falloff.exponential": "지수",
      "depthFog.falloff.smooth": "부드럽게",
      "depthFog.color": "안개 색상",
      "depthFog.heightFalloff": "지면 안개"
    },
    "es": {
      "depth.depthMap": "Mapa de profundidad",
      "depth.encoding": "Codificación de profundidad",
      "depth.encoding.auto": "Automático",
      "depth.encoding.inferno": "Mapa de color Inferno",
      "depth.encoding.grayscale": "Escala de grises",
      "depth.invert": "Invertir profundidad",
      "depthFog.title": "Niebla de profundidad",
      "depthFog.density": "Densidad",
      "depthFog.startDepth": "Distancia inicial",
      "depthFog.endDepth": "Distancia final",
      "depthFog.falloff": "Atenuación",
      "depthFog.falloff.linear": "Lineal",
      "depthFog.falloff.exponential": "Exponencial",
      "depthFog.falloff.smooth": "Suave",
      "depthFog.color": "Color de niebla",
      "depthFog.heightFalloff": "Bruma baja"
    },
    "fr": {
      "depth.depthMap": "Carte de profondeur",
      "depth.encoding": "Encodage de profondeur",
      "depth.encoding.auto": "Automatique",
      "depth.encoding.inferno": "Palette Inferno",
      "depth.encoding.grayscale": "Niveaux de gris",
      "depth.invert": "Inverser la profondeur",
      "depthFog.title": "Brouillard de profondeur",
      "depthFog.density": "Densité",
      "depthFog.startDepth": "Distance de début",
      "depthFog.endDepth": "Distance de fin",
      "depthFog.falloff": "Atténuation",
      "depthFog.falloff.linear": "Linéaire",
      "depthFog.falloff.exponential": "Exponentielle",
      "depthFog.falloff.smooth": "Douce",
      "depthFog.color": "Couleur du brouillard",
      "depthFog.heightFalloff": "Brume au sol"
    },
    "de": {
      "depth.depthMap": "Tiefenkarte",
      "depth.encoding": "Tiefenkodierung",
      "depth.encoding.auto": "Automatisch",
      "depth.encoding.inferno": "Inferno-Farbkarte",
      "depth.encoding.grayscale": "Graustufen",
      "depth.invert": "Tiefe umkehren",
      "depthFog.title": "Tiefennebel",
      "depthFog.density": "Dichte",
      "depthFog.startDepth": "Startdistanz",
      "depthFog.endDepth": "Enddistanz",
      "depthFog.falloff": "Abnahme",
      "depthFog.falloff.linear": "Linear",
      "depthFog.falloff.exponential": "Exponentiell",
      "depthFog.falloff.smooth": "Weich",
      "depthFog.color": "Nebelfarbe",
      "depthFog.heightFalloff": "Bodennebel"
    },
    "pt": {
      "depth.depthMap": "Mapa de profundidade",
      "depth.encoding": "Codificação de profundidade",
      "depth.encoding.auto": "Automático",
      "depth.encoding.inferno": "Mapa de cores Inferno",
      "depth.encoding.grayscale": "Escala de cinza",
      "depth.invert": "Inverter profundidade",
      "depthFog.title": "Névoa de profundidade",
      "depthFog.density": "Densidade",
      "depthFog.startDepth": "Distância inicial",
      "depthFog.endDepth": "Distância final",
      "depthFog.falloff": "Decaimento",
      "depthFog.falloff.linear": "Linear",
      "depthFog.falloff.exponential": "Exponencial",
      "depthFog.falloff.smooth": "Suave",
      "depthFog.color": "Cor da névoa",
      "depthFog.heightFalloff": "Névoa rasteira"
    }
  }
};

function hexToLinearRgb(hex: string): readonly [number, number, number] {
  const clean = hex.trim().replace(/^#/u, "");
  const full = clean.length === 3
    ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
    : clean;
  if (!/^[0-9a-fA-F]{6}$/u.test(full)) return [1, 1, 1];
  return [
    srgbToLinearScalar(parseInt(full.slice(0, 2), 16) / 255),
    srgbToLinearScalar(parseInt(full.slice(2, 4), 16) / 255),
    srgbToLinearScalar(parseInt(full.slice(4, 6), 16) / 255),
  ];
}

const depthSignalDecodeWgsl = `
fn sampleDepthNearness(uv: vec2<f32>, hasDepthMap: f32, encoding: f32, invert: f32) -> vec2<f32> {
  if (hasDepthMap > 0.5) {
    let dm = sample_u_depthMap(uv, 0.0);
    if (dm.a > 0.001) {
      return vec2<f32>(hypitDecodeDepthMap(dm, encoding, invert), 1.0);
    }
    return vec2<f32>(0.0, 0.0);
  }
  return hypitDepthAovNearness(sample_u_depth3d(uv, 0.0), invert);
}
`;

const depthMedian9Wgsl = `
fn median9Depth(uv: vec2<f32>, hasDepthMap: f32) -> vec2<f32> {
  let c = sample_u_depth(uv, 0.0);
  if (hasDepthMap <= 0.5 || c.y < 0.5) { return c.xy; }
  let stepUv = vec2<f32>(1.0) / max(b.u_resolution, vec2<f32>(1.0));
  let taps = array<f32, 9>(
    sample_u_depth(uv + stepUv * vec2<f32>(-1.0, -1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 0.0, -1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 1.0, -1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>(-1.0,  0.0), 0.0).x,
    c.x,
    sample_u_depth(uv + stepUv * vec2<f32>( 1.0,  0.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>(-1.0,  1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 0.0,  1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 1.0,  1.0), 0.0).x
  );
  return vec2<f32>(hypitMedian9(taps), c.y);
}
`;

const depthFogDecodeFragment = `
struct Params {
  u_density: f32,
  u_startDepth: f32,
  u_endDepth: f32,
  u_falloff: f32,
  u_heightFalloff: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
  u_fogColor: vec3<f32>,
};
${depthSignalDecodeWgsl}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let d = sampleDepthNearness(in.uv, u.u_hasDepthMap, u.u_depthEncoding, u.u_invertDepth);
  return vec4<f32>(d.x, d.y, 0.0, 1.0);
}
`;

const depthFogFragment = `
struct Params {
  u_density: f32,
  u_startDepth: f32,
  u_endDepth: f32,
  u_falloff: f32,
  u_heightFalloff: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
  u_fogColor: vec3<f32>,
};
${depthMedian9Wgsl}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let src = sample_u_signal(in.uv, 0.0);
  let density = clamp(u.u_density, 0.0, 1.0);
  if (density <= 1e-4 || src.a <= 1e-5) { return src; }

  let d = median9Depth(in.uv, u.u_hasDepthMap);
  if (d.y < 0.5) { return src; }

  let distance = clamp(1.0 - d.x, 0.0, 1.0);
  let span = max(u.u_endDepth - u.u_startDepth, 0.005);
  let t = clamp((distance - u.u_startDepth) / span, 0.0, 1.0);
  var curve = t;
  if (u.u_falloff > 0.5 && u.u_falloff < 1.5) {
    // Normalized Beer-Lambert exponential atmospheric haze.
    curve = (1.0 - exp(-t * 3.0)) / 0.95021293;
  } else if (u.u_falloff >= 1.5) {
    curve = t * t * (3.0 - 2.0 * t);
  }
  let refUv = clamp((b.u_region.xy + in.uv * b.u_region.zw - b.u_reference.xy) / max(b.u_reference.zw, vec2<f32>(1.0)), vec2<f32>(0.0), vec2<f32>(1.0));
  let heightMod = mix(1.0, smoothstep(0.0, 1.0, refUv.y), clamp(u.u_heightFalloff, 0.0, 1.0));
  let fogMix = clamp(curve * heightMod * density, 0.0, 1.0);

  let straight = max(src.rgb / max(src.a, 1e-4), vec3<f32>(0.0));
  let mixed = mix(straight, u.u_fogColor, fogMix);
  return vec4<f32>(mixed * src.a, src.a);
}
`;

const CLAMP_NEAREST = { addressMode: "clamp-to-edge", filter: "nearest" } as const;

const CLAMP_LINEAR = { addressMode: "clamp-to-edge", filter: "linear" } as const;

const depthEncodingField = p.select({
  label: msg("depth.encoding", "Depth encoding"),
  default: "auto",
  options: [
    { value: "auto", label: msg("depth.encoding.auto", "Auto") },
    { value: "inferno", label: msg("depth.encoding.inferno", "Inferno colormap") },
    { value: "grayscale", label: msg("depth.encoding.grayscale", "Grayscale") },
  ],
});

export default defineProcess({
  title: msg("depthFog.title", "Depth Fog"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 5,
  props: {
      depthMap: p.picture({
        label: msg("depth.depthMap", "Depth map"),
        required: false,
        defaultFit: "fill",
        encoding: "data",
      }),
      depthEncoding: depthEncodingField,
      invertDepth: p.boolean({ label: msg("depth.invert", "Invert depth"), default: false }),
      density: p.number({ label: msg("depthFog.density", "Density"), default: 55, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
      startDepth: p.number({ label: msg("depthFog.startDepth", "Start distance"), default: 20, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
      endDepth: p.number({ label: msg("depthFog.endDepth", "End distance"), default: 95, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
      falloff: p.select({
        label: msg("depthFog.falloff", "Falloff"),
        default: "exponential",
        display: "segments",
        options: [
          { value: "linear", label: msg("depthFog.falloff.linear", "Linear") },
          { value: "exponential", label: msg("depthFog.falloff.exponential", "Exponential") },
          { value: "smooth", label: msg("depthFog.falloff.smooth", "Smooth") },
        ],
      }),
      color: p.color({ label: msg("depthFog.color", "Fog color"), default: "#b8c8dc", animatable: true }),
      heightFalloff: p.number({ label: msg("depthFog.heightFalloff", "Ground mist"), default: 0, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    },
  render: ({ props, pictures, animated }) => {
      const encVal = props.depthEncoding === "inferno" ? 1 : props.depthEncoding === "grayscale" ? 2 : 0;
      const falloffVal = props.falloff === "exponential" ? 1 : props.falloff === "smooth" ? 2 : 0;
      const bindings: Record<string, PictureUniformBinding> = {};
      if (animated.has("density")) bindings.u_density = { param: "density", fallback: props.density, scale: 0.01, min: 0, max: 1 };
      if (animated.has("startDepth")) bindings.u_startDepth = { param: "startDepth", fallback: props.startDepth, scale: 0.01, min: 0, max: 1 };
      if (animated.has("endDepth")) bindings.u_endDepth = { param: "endDepth", fallback: props.endDepth, scale: 0.01, min: 0, max: 1 };
      if (animated.has("heightFalloff")) bindings.u_heightFalloff = { param: "heightFalloff", fallback: props.heightFalloff, scale: 0.01, min: 0, max: 1 };
      if (animated.has("color")) bindings.u_fogColor = { param: "color", colorFormat: "linear-rgb" };
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          precision: "rgba16f",
          bypassWhen: [{ uniform: "u_density", threshold: 1e-4 }],
          inputMargin: { top: 0, right: 0, bottom: 0, left: 0 },
          optionalInputs: ["depthMap"],
          inputEncodings: { depthMap: "data" },
          aovInputs: {
            depth3d: { kind: "depth", input: "signal" },
          },
          passes: [
            {
              id: "depth-decode",
              fragment: depthFogDecodeFragment,
              inputs: { u_depthMap: "depthMap", u_depth3d: "depth3d" },
              samplers: {
                u_depthMap: CLAMP_NEAREST,
                u_depth3d: CLAMP_NEAREST,
              },
              precision: "rgba16f",
            },
            {
              id: "depth-fog",
              fragment: depthFogFragment,
              inputs: { u_signal: "signal", u_depth: "depth-decode" },
              samplers: {
                u_signal: CLAMP_LINEAR,
                u_depth: CLAMP_NEAREST,
              },
              precision: "rgba16f",
            },
          ],
          uniforms: {
            u_density: props.density / 100,
            u_startDepth: props.startDepth / 100,
            u_endDepth: props.endDepth / 100,
            u_falloff: falloffVal,
            u_heightFalloff: props.heightFalloff / 100,
            u_hasDepthMap: pictures.depthMap.bound ? 1 : 0,
            u_depthEncoding: encVal,
            u_invertDepth: props.invertDepth ? 1 : 0,
            u_fogColor: [...hexToLinearRgb(props.color)],
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    },
});
