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
      "effect.pixelMotionBlur.title": "像素运动模糊",
      "effect.pixelMotionBlur.shutterAngle": "快门角度",
      "effect.pixelMotionBlur.sensitivity": "运动灵敏度",
      "effect.pixelMotionBlur.maxRadius": "最大模糊半径"
    },
    "zh-TW": {
      "effect.pixelMotionBlur.title": "像素動態模糊",
      "effect.pixelMotionBlur.shutterAngle": "快門角度",
      "effect.pixelMotionBlur.sensitivity": "運動靈敏度",
      "effect.pixelMotionBlur.maxRadius": "最大模糊半徑"
    },
    "en": {
      "effect.pixelMotionBlur.title": "Pixel Motion Blur",
      "effect.pixelMotionBlur.shutterAngle": "Shutter angle",
      "effect.pixelMotionBlur.sensitivity": "Motion sensitivity",
      "effect.pixelMotionBlur.maxRadius": "Max blur radius"
    },
    "ja": {
      "effect.pixelMotionBlur.title": "ピクセルモーションブラー",
      "effect.pixelMotionBlur.shutterAngle": "シャッター角度",
      "effect.pixelMotionBlur.sensitivity": "動きの感度",
      "effect.pixelMotionBlur.maxRadius": "最大ブラー半径"
    },
    "ko": {
      "effect.pixelMotionBlur.title": "픽셀 모션 블러",
      "effect.pixelMotionBlur.shutterAngle": "셔터 각도",
      "effect.pixelMotionBlur.sensitivity": "움직임 감도",
      "effect.pixelMotionBlur.maxRadius": "최대 블러 반경"
    },
    "es": {
      "effect.pixelMotionBlur.title": "Desenfoque de movimiento de píxel",
      "effect.pixelMotionBlur.shutterAngle": "Ángulo de obturación",
      "effect.pixelMotionBlur.sensitivity": "Sensibilidad de movimiento",
      "effect.pixelMotionBlur.maxRadius": "Radio máximo de desenfoque"
    },
    "fr": {
      "effect.pixelMotionBlur.title": "Flou de mouvement par pixel",
      "effect.pixelMotionBlur.shutterAngle": "Angle d’obturateur",
      "effect.pixelMotionBlur.sensitivity": "Sensibilité de mouvement",
      "effect.pixelMotionBlur.maxRadius": "Rayon maximal de flou"
    },
    "de": {
      "effect.pixelMotionBlur.title": "Pixel-Bewegungsunschärfe",
      "effect.pixelMotionBlur.shutterAngle": "Verschlusswinkel",
      "effect.pixelMotionBlur.sensitivity": "Bewegungsempfindlichkeit",
      "effect.pixelMotionBlur.maxRadius": "Maximaler Unschärferadius"
    },
    "pt": {
      "effect.pixelMotionBlur.title": "Desfoque de movimento por pixel",
      "effect.pixelMotionBlur.shutterAngle": "Ângulo do obturador",
      "effect.pixelMotionBlur.sensitivity": "Sensibilidade de movimento",
      "effect.pixelMotionBlur.maxRadius": "Raio máximo de desfoque"
    }
  }
};

const pixelMotionBlurFragment = `
struct Params {
  u_shutterAngle: f32,
  u_sensitivity: f32,
  u_maxRadius: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let centerColor = textureSampleLevel(u_signal, samp, uv, 0.0);
  if (u.u_shutterAngle <= 1e-4 || u.u_sensitivity <= 1e-4 || u.u_maxRadius <= 0.1) {
    return centerColor;
  }
  let tileDims = vec2<i32>(textureDimensions(u_neighborMax, 0));
  let maxTile = max(tileDims - vec2<i32>(1), vec2<i32>(0));
  let vN = textureLoad(u_neighborMax, clamp(vec2<i32>(floor(uv * vec2<f32>(tileDims))), vec2<i32>(0), maxTile), 0);
  if (vN.z < 0.5) {
    return centerColor;
  }

  let velDims = vec2<i32>(textureDimensions(u_velocity, 0));
  let maxVel = max(velDims - vec2<i32>(1), vec2<i32>(0));
  let vC = textureLoad(u_velocity, clamp(vec2<i32>(floor(uv * vec2<f32>(velDims))), vec2<i32>(0), maxVel), 0);
  let flowDims = vec2<f32>(velDims);
  let regionDims = max(b.u_region.zw, vec2<f32>(1.0));
  let sC = vC.z;
  let sMax = vN.z;
  // Walk along local dominant velocity so moving edges smear outward into adjacent background.
  let walkUv = select(vN.xy, vC.xy, sC > sMax * 0.5);
  let walkSpeed = length(walkUv * flowDims);
  if (walkSpeed < 0.5) {
    return centerColor;
  }
  // Compute directions and angular compatibility strictly in isotropic logical pixel space
  // so 16:9 / 9:16 aspect ratios never distort diagonal crossing-object separation.
  let walkPx = walkUv * regionDims;
  let walkDir = walkPx / max(length(walkPx), 1e-6);
  let cPx = vC.xy * regionDims;
  let cLen = length(cPx);
  let cDir = cPx / max(cLen, 1e-6);
  let cIsMoving = smoothstep(0.35, 1.0, sC);

  let nSamples = select(select(13, 19, b.u_quality > 1.5), 9, b.u_quality < 0.5);
  let invN = 1.0 / f32(nSamples);
  let stepPx = (2.0 * walkSpeed) * invN;
  let jitter = hypitIgn(in.pos.xy) - 0.5;
  var accum = vec4<f32>(0.0);
  var totalWeight = 0.0;

  for (var i: i32 = 0; i < 19; i = i + 1) {
    if (i >= nSamples) { break; }
    let t = clamp(((f32(i) + 0.5 + jitter) * invN) * 2.0 - 1.0, -1.0, 1.0);
    let dPx = abs(t) * walkSpeed;
    let yUv = clamp(uv + t * walkUv, vec2<f32>(0.0), vec2<f32>(1.0));
    let cY = textureSampleLevel(u_signal, samp, yUv, 0.0);
    let vY = textureLoad(u_velocity, clamp(vec2<i32>(floor(yUv * vec2<f32>(velDims))), vec2<i32>(0), maxVel), 0);
    let sY = vY.z;
    let yPx = vY.xy * regionDims;
    let yLen = length(yPx);
    let yDir = yPx / max(yLen, 1e-6);
    let yIsMoving = smoothstep(0.35, 1.0, sY);
    let axisMatch = select(1.0, smoothstep(0.20, 0.65, abs(dot(yDir, walkDir))), yLen > 1e-4);
    let signedMatch = select(1.0, smoothstep(-0.15, 0.35, dot(yDir, cDir)), yLen > 1e-4 && cLen > 1e-4);
    let dirCompat = mix(1.0, mix(axisMatch, signedMatch, cIsMoving), yIsMoving);
    let covY = clamp(sY + 0.5 - dPx, 0.0, 1.0) * yIsMoving * dirCompat;
    let covX = clamp(sC + 0.5 - dPx, 0.0, 1.0) * cIsMoving * dirCompat;
    let effSpan = max(max(sY * yIsMoving, sC * cIsMoving), max(stepPx * 0.5, 0.5));
    let w = max(covY, covX) * (stepPx / (2.0 * effSpan));
    accum = accum + cY * w;
    totalWeight = totalWeight + w;
  }
  let bgWeight = max(1.0 - totalWeight, 0.0);
  accum = accum + centerColor * bgWeight;
  totalWeight = totalWeight + bgWeight;
  return accum / max(totalWeight, 1e-5);
}
`;

export default defineProcess({
  title: msg("effect.pixelMotionBlur.title", "Pixel Motion Blur"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      shutterAngle: p.number({
        label: msg("effect.pixelMotionBlur.shutterAngle", "Shutter angle"),
        default: 180,
        min: 0,
        max: 720,
        step: 5,
        unit: "°",
        slider: true,
        animatable: true,
      }),
      sensitivity: p.number({
        label: msg("effect.pixelMotionBlur.sensitivity", "Motion sensitivity"),
        default: 1,
        min: 0,
        max: 4,
        step: 0.05,
        slider: true,
        animatable: true,
      }),
      maxRadius: p.number({
        label: msg("effect.pixelMotionBlur.maxRadius", "Max blur radius"),
        default: 48,
        min: 0,
        max: 192,
        step: 1,
        unit: "px",
        slider: true,
        animatable: true,
      }),
    },
  capabilities: {
      inFrameMotionBlur: true,
    },
  render: ({ props, animated }) => {
      const maxAngle = Math.max(0, Math.min(720, animated.numberBounds("shutterAngle", props.shutterAngle).max));
      const maxSens = Math.max(0, Math.min(4, animated.numberBounds("sensitivity", props.sensitivity).max));
      const maxR = Math.max(0, Math.min(192, animated.numberBounds("maxRadius", props.maxRadius).max));
      const pad = maxAngle > 1e-4 && maxSens > 1e-4 ? Math.ceil(maxR) : 0;
      const outset = pad > 0 ? { top: pad, right: pad, bottom: pad, left: pad } : undefined;
      const bindings: Record<string, string> = {};
      if (animated.has("shutterAngle")) bindings.u_shutterAngle = "shutterAngle";
      if (animated.has("sensitivity")) bindings.u_sensitivity = "sensitivity";
      if (animated.has("maxRadius")) bindings.u_maxRadius = "maxRadius";
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          inputMargin: outset ?? { top: 0, right: 0, bottom: 0, left: 0 },
          bypassWhen: [
            { uniform: "u_shutterAngle", threshold: 1e-4 },
            { uniform: "u_sensitivity", threshold: 1e-4 },
            { uniform: "u_maxRadius", threshold: 0.1 },
          ],
          ...(outset === undefined ? {} : { spatial: { outset } }),
          aovInputs: {
            velocity: {
              kind: "motion",
              input: "signal",
              direction: "centered",
              neighborMax: "neighborMax",
              velocityScaleUniforms: ["u_shutterAngle", "u_sensitivity"],
              velocityScaleMultiplier: 0.5 / 360,
              maxRadiusUniform: "u_maxRadius",
            },
          },
          passes: [{
            id: "pixel-motion-blur",
            fragment: pixelMotionBlurFragment,
            inputs: { u_signal: "signal", u_velocity: "velocity", u_neighborMax: "neighborMax" },
          }],
          uniforms: {
            u_shutterAngle: Math.max(0, Math.min(720, props.shutterAngle)),
            u_sensitivity: Math.max(0, Math.min(4, props.sensitivity)),
            u_maxRadius: Math.max(0, Math.min(192, props.maxRadius)),
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    },
});
