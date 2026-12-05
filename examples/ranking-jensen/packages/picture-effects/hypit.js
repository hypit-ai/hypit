import { assertNleAnimatedNumber, compileNleAnimatedTrack, isNleAnimatedTrack, nleAnimatedEvaluatorHelper } from "@hypit/nle";
import { spatialProcesses } from "./spatial-processes.js";
import { clipProcesses, clipProcessRecipes } from "./clip-processes.js";

const packageName = "@hypit/picture-effects";
const warmFilm = { strength: 1 };
const warmFilmTitle = "淡暖胶片";
const fadePreviews = new Map(["fade-in", "fade-out"].map(id => [id, {
  poster: `previews/${id}.webp`, motion: `previews/${id}.webm`,
}]));
const symbol = name => ({ package: packageName, symbol: name });
const filterFields = [
  ["blurRadius", "模糊", "Blur", { minimum: 0, step: 0.1, unit: "px" }, 0],
  ["brightness", "亮度", "Brightness", { minimum: 0, step: 0.01 }, 1],
  ["contrast", "对比度", "Contrast", { minimum: 0, step: 0.01 }, 1],
  ["saturation", "饱和度", "Saturation", { minimum: 0, step: 0.01 }, 1],
  ["hue", "色相", "Hue", { step: 1, unit: "°" }, 0],
  ["grayscale", "灰度", "Grayscale", { minimum: 0, maximum: 1, step: 0.01 }, 0],
  ["sepia", "怀旧", "Sepia", { minimum: 0, maximum: 1, step: 0.01 }, 0],
  ["invert", "反相", "Invert", { minimum: 0, maximum: 1, step: 0.01 }, 0],
];
const filterNeutral = Object.fromEntries(filterFields.map(([field, , , , neutral]) => [field, neutral]));
const transitionEasingOptions = [
  { value: "linear", label: "线性" },
  { value: "ease-in", label: "慢入" },
  { value: "ease-out", label: "慢出" },
  { value: "ease-in-out", label: "慢入慢出" },
];

function record(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value;
}

function warmFilmStrength(value) {
  const parameters = record(value, warmFilmTitle);
  const { strength } = parameters;
  if (Object.keys(parameters).length !== 1 || !Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new Error(`${warmFilmTitle} requires a strength between 0 and 1.`);
  }
  return strength;
}

function warmFilmInspector({ parameters }, text) {
  return { fields: [{ id: "strength", label: text("warm-film.strength", "强度"), control: "number", value: warmFilmStrength(parameters) * 100,
    minimum: 0, maximum: 100, step: 1, unit: "%", slider: {},
    operation: value => ({ kind: "strength.set", value }),
  }] };
}

function editWarmFilm(operation) {
  const edit = record(operation, warmFilmTitle);
  if (edit.kind !== "strength.set" || !Number.isFinite(edit.value)) throw new Error(`${warmFilmTitle} requires a strength edit.`);
  const next = { strength: edit.value / 100 };
  warmFilmStrength(next);
  return next;
}

const warmFilmFragment = `
uniform sampler2D u_signal;
uniform float u_strength;
void main() {
  vec4 px = texture(u_signal, v_uv);
  if (u_strength <= 0.0 || px.a <= 1e-6) { fragColor = px; return; }
  vec3 c = clamp(px.rgb / px.a, 0.0, 1.0);
  float brightness = 1.0 + 0.025 * u_strength;
  float contrast = 1.0 + 0.055 * u_strength;
  float saturate = 1.0 - 0.1 * u_strength;
  float sepia = 0.12 * u_strength;
  c *= brightness;
  c = (c - 0.5) * contrast + 0.5;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(lum), c, saturate);
  vec3 sep = vec3(
    dot(c, vec3(0.393, 0.769, 0.189)),
    dot(c, vec3(0.349, 0.686, 0.168)),
    dot(c, vec3(0.272, 0.534, 0.131))
  );
  c = mix(c, sep, sepia);
  fragColor = vec4(clamp(c, 0.0, 1.0) * px.a, px.a);
}`;

function warmFilmShader(parameters) {
  const strength = warmFilmStrength(parameters);
  return {
    passes: [{ id: "warm-film", fragment: warmFilmFragment, inputs: { u_signal: "signal" } }],
    uniforms: { u_strength: strength },
  };
}

/** Filter parameters name a subset of its fields; each is a number or an NLE animated track. */
function filterParameters(value, label) {
  const parameters = record(value, label);
  for (const [field, number] of Object.entries(parameters)) {
    const entry = filterFields.find(([name]) => name === field);
    if (entry === undefined) throw new Error(`${label} has unknown field ${field}.`);
    const { minimum, maximum } = entry[3];
    assertNleAnimatedNumber(number, `${label}.${field}`, { ...(minimum === undefined ? {} : { min: minimum }), ...(maximum === undefined ? {} : { max: maximum }) });
  }
  return parameters;
}

function filterInspector({ parameters, process }, text) {
  const values = filterParameters(parameters, `${process.id} parameters`);
  return { fields: filterFields.map(([field, zh, en, options, neutral]) => {
    const value = values[field] ?? neutral;
    const label = text(`filter.${field}`, zh);
    return isNleAnimatedTrack(value)
      ? { id: field, label, control: "readout", value: text("filter.keyframes", `${value.keyframes.length} 个关键帧`) }
      : { id: field, label, control: "number", value, ...options, operation: next => ({ field, value: next }) };
  }) };
}

function editFilter(operation, { parameters, process }) {
  const values = filterParameters(parameters, `${process.id} parameters`);
  const edit = record(operation, `${process.id} operation`);
  if (!filterFields.some(([field]) => field === edit.field) || isNleAnimatedTrack(values[edit.field])) {
    throw new Error(`Picture filter ${process.id} field ${String(edit.field)} is not a constant value.`);
  }
  return filterParameters({ ...values, [edit.field]: edit.value }, `${process.id} parameters`);
}

const filterBlurXFragment = `
uniform sampler2D u_signal;
uniform float u_blur;
void main() {
  if (u_blur <= 0.01) { fragColor = texture(u_signal, v_uv); return; }
  float stepX = (u_blur * 0.5) / u_region.z;
  float weights[5] = float[](0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  vec4 acc = texture(u_signal, v_uv) * weights[0];
  for (int i = 1; i < 5; i++) {
    float off = stepX * float(i);
    vec4 s1 = (v_uv.x + off <= 1.0) ? texture(u_signal, vec2(v_uv.x + off, v_uv.y)) : vec4(0.0);
    vec4 s2 = (v_uv.x - off >= 0.0) ? texture(u_signal, vec2(v_uv.x - off, v_uv.y)) : vec4(0.0);
    acc += (s1 + s2) * weights[i];
  }
  fragColor = acc;
}`;

const filterBlurYFragment = `
uniform sampler2D u_blurX;
uniform float u_blur;
void main() {
  if (u_blur <= 0.01) { fragColor = texture(u_blurX, v_uv); return; }
  float stepY = (u_blur * 0.5) / u_region.w;
  float weights[5] = float[](0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  vec4 acc = texture(u_blurX, v_uv) * weights[0];
  for (int i = 1; i < 5; i++) {
    float off = stepY * float(i);
    vec4 s1 = (v_uv.y + off <= 1.0) ? texture(u_blurX, vec2(v_uv.x, v_uv.y + off)) : vec4(0.0);
    vec4 s2 = (v_uv.y - off >= 0.0) ? texture(u_blurX, vec2(v_uv.x, v_uv.y - off)) : vec4(0.0);
    acc += (s1 + s2) * weights[i];
  }
  fragColor = acc;
}`;

const filterColorFragment = `
uniform sampler2D u_blurY;
uniform float u_brightness;
uniform float u_contrast;
uniform float u_saturation;
uniform float u_hue;
uniform float u_grayscale;
uniform float u_sepia;
uniform float u_invert;
void main() {
  vec4 px = texture(u_blurY, v_uv);
  if (px.a <= 1e-6) { fragColor = vec4(0.0); return; }
  vec3 c = clamp(px.rgb / px.a, 0.0, 1.0);
  c *= u_brightness;
  c = (c - 0.5) * u_contrast + 0.5;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(lum), c, u_saturation);
  if (abs(u_hue) > 1e-4) {
    float rad = radians(u_hue);
    float cs = cos(rad), sn = sin(rad);
    mat3 m = mat3(
      0.213 + cs * 0.787 - sn * 0.213, 0.213 - cs * 0.213 + sn * 0.143, 0.213 - cs * 0.213 - sn * 0.787,
      0.715 - cs * 0.715 - sn * 0.715, 0.715 + cs * 0.285 + sn * 0.140, 0.715 - cs * 0.715 + sn * 0.715,
      0.072 - cs * 0.072 + sn * 0.928, 0.072 - cs * 0.072 - sn * 0.283, 0.072 + cs * 0.928 + sn * 0.072
    );
    c = m * c;
  }
  if (u_grayscale > 0.0) {
    float g = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = mix(c, vec3(g), clamp(u_grayscale, 0.0, 1.0));
  }
  if (u_sepia > 0.0) {
    vec3 sep = vec3(
      dot(c, vec3(0.393, 0.769, 0.189)),
      dot(c, vec3(0.349, 0.686, 0.168)),
      dot(c, vec3(0.272, 0.534, 0.131))
    );
    c = mix(c, sep, clamp(u_sepia, 0.0, 1.0));
  }
  if (u_invert > 0.0) {
    c = mix(c, 1.0 - c, clamp(u_invert, 0.0, 1.0));
  }
  fragColor = vec4(clamp(c, 0.0, 1.0) * px.a, px.a);
}`;

const dissolveFragment = `
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
void main() {
  vec4 outPx = texture(u_outgoing, v_uv);
  vec4 inPx = texture(u_incoming, v_uv);
  fragColor = outPx * (1.0 - u_progress) + inPx * u_progress;
}`;

const transitionHelpers = `
const seconds=v=>Number(v.ticks)*v.timeBase.numerator/v.timeBase.denominator;
const control=(name,frame)=>seconds(context.controlPosition(name,frame)||{ticks:'0',timeBase:{numerator:1,denominator:1}});
const ease=(x,kind)=>kind==='ease-in'?x*x:kind==='ease-out'?1-(1-x)*(1-x):kind==='ease-in-out'?(x<.5?2*x*x:1-Math.pow(-2*x+2,2)/2):x;`;

const filterShader = (parameters, controlDuration) => {
  const values = filterParameters(parameters, "Picture filter parameters");
  const base = {}, tracks = {};
  for (const [field] of filterFields) {
    const value = values[field] ?? filterNeutral[field];
    if (isNleAnimatedTrack(value)) tracks[field] = compileNleAnimatedTrack(value, controlDuration);
    else base[field] = value;
  }
  return {
    passes: [
      { id: "blurX", fragment: filterBlurXFragment, inputs: { u_signal: "signal" } },
      { id: "blurY", fragment: filterBlurYFragment, inputs: { u_blurX: "blurX" } },
      { id: "color", fragment: filterColorFragment, inputs: { u_blurY: "blurY" } },
    ],
    data: { base, tracks },
    spatial: "render",
    evaluate: `${nleAnimatedEvaluatorHelper}
return frame=>{const t=ctrlSec(context,"control",frame);const v=k=>data.tracks[k]?evalTrack(data.tracks[k],t):data.base[k];
const blur=Math.max(0,v("blurRadius"));const radius=3*blur;return {
  uniforms: { u_blur: blur, u_brightness: v("brightness"), u_contrast: v("contrast"), u_saturation: v("saturation"),
    u_hue: v("hue"), u_grayscale: v("grayscale"), u_sepia: v("sepia"), u_invert: v("invert") },
  spatial: radius > 0 ? { outset: { left: radius, right: radius, top: radius, bottom: radius } } : {},
};};`,
  };
};

const transitionShader = (parameters, duration) => ({
  passes: [{ id: "dissolve", fragment: dissolveFragment, inputs: { u_outgoing: "outgoing", u_incoming: "incoming" } }],
  data: { ...parameters, domainDuration: duration },
  evaluate: transitionHelpers + `
const duration=seconds(data.domainDuration);return frame=>{let p=Math.max(0,Math.min(1,control('progress',frame)/Math.max(.000001,duration)));p=ease(p,data.easing);return { uniforms: { u_progress: p } };};`,
});

function transitionInspector({ transition }, text) {
  return { fields: [{
    id: "easing", label: text("transition.easing", "缓动"), control: "select", value: transition.parameters.easing ?? "linear",
    options: transitionEasingOptions.map(({ value, label }) => ({ value, label: text(`transition.easing.${value}`, label) })),
    operation: value => ({ kind: "easing.set", value }),
  }] };
}

function editTransition(operation, { transition }) {
  if (operation?.kind !== "easing.set" || !transitionEasingOptions.some(option => option.value === operation.value)) {
    throw new Error("Picture transition requires a valid easing value.");
  }
  return { ...transition.parameters, easing: operation.value };
}

export const hypitPackage = {
  package: packageName,
  localization: {
    defaultLocale: "zh-CN",
    messages: {
      "zh-CN": { "transition.title": "叠化" },
      en: {
        "transition.title": "Crossfade",
        "transition.easing": "Easing",
        "transition.easing.linear": "Linear",
        "transition.easing.ease-in": "Ease in",
        "transition.easing.ease-out": "Ease out",
        "transition.easing.ease-in-out": "Ease in and out",
        "warm-film.title": "Warm Film",
        "warm-film.strength": "Strength",
        "catalog.rounding.title": "Rounded Corners",
        "catalog.border.title": "Outline",
        "catalog.shadow.title": "Shadow",
        "catalog.fade-in.title": "Fade In",
        "catalog.fade-out.title": "Fade Out",
        "catalog.slide-in.title": "Slide In",
        "catalog.slide-out.title": "Slide Out",
        "catalog.scale-in.title": "Scale In",
        "catalog.scale-out.title": "Scale Out",
        "catalog.wipe-in.title": "Wipe In",
        "catalog.wipe-out.title": "Wipe Out",
        "catalog.invert.title": "Invert",
        "catalog.lift-shadows.title": "Soft Light",
        "filter.title": "Picture adjustments",
        "filter.keyframes": "Keyframed",
        "filter.blurRadius": "Blur", "filter.brightness": "Brightness", "filter.contrast": "Contrast",
        "filter.saturation": "Saturation", "filter.hue": "Hue", "filter.grayscale": "Grayscale",
        "filter.sepia": "Sepia", "filter.invert": "Invert",
      },
    },
  },
  contributions: [
    { kind: "hypit.nle-authoring", value: {
      kind: "hypit.nle-authoring",
      package: packageName,
      components: [],
      operators: [
        ...spatialProcesses.map(process => ({ operator: symbol(process.name), editParameters: process.edit })),
        ...clipProcesses.map(process => ({ operator: symbol(process.name), editParameters: process.edit })),
        { operator: symbol("warm-film"), editParameters: editWarmFilm },
        { operator: symbol("filter"), editParameters: editFilter },
      ],
      transitions: [{ operator: symbol("transition"), editParameters: editTransition }],
    } },
    { kind: "hypit.nle-inspector-presentation", value: {
      kind: "hypit.nle-inspector-presentation",
      package: packageName,
      components: [],
      transitions: [{ operator: symbol("transition"), title: "叠化", titleMessage: "transition.title", project: transitionInspector }],
      operators: [
        ...spatialProcesses.map(process => ({ operator: symbol(process.name), title: process.title, project: process.project })),
        ...clipProcesses.map(process => ({ operator: symbol(process.name), title: process.title,
          ...(process.animated ? {} : { processTiming: false }),
          ...(process.processTitle === undefined ? {} : { processTitle: process.processTitle }), project: process.project })),
        { operator: symbol("warm-film"), title: warmFilmTitle, titleMessage: "warm-film.title", project: warmFilmInspector, processTiming: false },
        { operator: symbol("filter"), title: "画面处理", titleMessage: "filter.title", project: filterInspector },
      ],
    } },
    { kind: "hypit.nle-render", value: {
      pictureProcesses: [
        ...spatialProcesses.map(process => ({ symbol: process.name, render: process.render })),
        ...clipProcesses.map(process => ({ symbol: process.name, render: process.render })),
        { symbol: "warm-film", render: (_process, { parameters }) => ({ shader: warmFilmShader(parameters) }) },
        { symbol: "filter", render: (_process, { parameters, controlDuration }) => ({
          controls: ["control"], shader: filterShader(parameters, controlDuration),
        }) },
      ],
      transitions: [{ symbol: "transition", render: (transition, { domain }) => ({
        controls: ["progress"], shader: transitionShader(transition.parameters, domain.duration),
      }) }],
    } },
  ],
  catalog: [
    ...spatialProcesses.map(process => ({ id: process.name, kind: "hypit.nle-process", title: process.title, subcategory: "entrance", value: {
      medium: "picture", category: "animation", operator: symbol(process.name), parameters: process.parameters,
      timing: { edge: "start", duration: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } }, controlDuration: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } },
    } })),
    { id: "crossfade", kind: "hypit.nle-transition", title: "叠化", titleMessage: "transition.title", subcategory: "dissolve", value: {
      operator: symbol("transition"), parameters: { kind: "cross-dissolve", easing: "linear" },
      duration: { ticks: "1", timeBase: { numerator: 1, denominator: 3 } },
    } },
    { id: "warm-film", kind: "hypit.nle-adjust", title: warmFilmTitle, titleMessage: "warm-film.title", value: {
      role: "filter", operator: symbol("warm-film"),
      parameters: warmFilm,
      onItem: { medium: "picture", operator: symbol("warm-film"), parameters: warmFilm },
      duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
    } },
    { id: "filter", kind: "hypit.nle-process", title: "Picture adjustments", value: {
      medium: "picture", category: "effect", operator: symbol("filter"),
      parameters: {},
    } },
    // A look is a set of first-class grade values; NLE owns the grade itself.
    { id: "lift-shadows", kind: "hypit.nle-adjust", title: "柔和明暗", titleMessage: "catalog.lift-shadows.title", value: {
      role: "adjustment", grade: { exposure: 0.15, contrast: -0.2, shadows: 0.08, whites: -0.08 },
      duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
    } },
    { id: "invert", kind: "hypit.nle-adjust", title: "反相", titleMessage: "catalog.invert.title", value: {
      role: "effect", operator: symbol("filter"),
      parameters: { invert: 1 },
      duration: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } },
    } },
    ...clipProcessRecipes.map(({ id, title, operator, subcategory, ...recipe }) => ({
      id, title, titleMessage: `catalog.${id}.title`, subcategory,
      ...(fadePreviews.has(id) ? { preview: fadePreviews.get(id) } : {}),
      kind: "hypit.nle-process", value: { medium: "picture", operator: symbol(operator), ...recipe },
    })),
  ],
};
