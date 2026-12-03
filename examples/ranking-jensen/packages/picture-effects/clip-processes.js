const percent = (label, minimum = 0, maximum = 100) => ({ label, minimum, maximum, step: 1, unit: "%", slider: {} });
const length = (label, minimum, maximum) => ({ label, minimum, maximum, step: 0.1 });
const offset = side => length(side, -4096, 4096);
const color = label => ({ label, control: "color" });
const easing = { label: "缓动", control: "select", options: [
  { value: "linear", label: "线性" }, { value: "ease-in", label: "缓入" },
  { value: "ease-out", label: "缓出" }, { value: "ease-in-out", label: "缓入缓出" },
] };
const direction = { label: "方向", control: "select", options: [
  { value: "right", label: "向右" }, { value: "left", label: "向左" },
  { value: "down", label: "向下" }, { value: "up", label: "向上" },
] };
const pair = (label, fields, prefixes) => ({ label, fields, prefixes });

function hexRgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

const roundingFragment = `
uniform sampler2D u_signal;
uniform float u_radius;
void main() {
  vec2 pos = u_region.xy + v_uv * u_region.zw;
  vec2 halfSize = u_reference.zw * 0.5;
  vec2 center = u_reference.xy + halfSize;
  float r = clamp(u_radius, 0.0, min(halfSize.x, halfSize.y));
  vec2 q = abs(pos - center) - (halfSize - vec2(r));
  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
  float px = max(u_region.z / u_resolution.x, u_region.w / u_resolution.y);
  float mask = 1.0 - smoothstep(-0.5 * px, 0.5 * px, d);
  fragColor = texture(u_signal, v_uv) * mask;
}`;

const borderFragment = `
uniform sampler2D u_signal;
uniform vec3 u_color;
uniform float u_width;
void main() {
  vec4 base = texture(u_signal, v_uv);
  if (u_width <= 0.0) { fragColor = base; return; }
  vec2 pos = u_region.xy + v_uv * u_region.zw;
  vec2 rel = pos - u_reference.xy;
  float inRef = step(0.0, rel.x) * step(0.0, rel.y) * step(rel.x, u_reference.z) * step(rel.y, u_reference.w);
  float edgeDist = min(min(rel.x, u_reference.z - rel.x), min(rel.y, u_reference.w - rel.y));
  float px = max(u_region.z / u_resolution.x, u_region.w / u_resolution.y);
  float borderAlpha = inRef * (1.0 - smoothstep(u_width - 0.5 * px, u_width + 0.5 * px, edgeDist));
  vec4 border = vec4(u_color * borderAlpha, borderAlpha);
  fragColor = border + base * (1.0 - borderAlpha);
}`;

const shadowBlurXFragment = `
uniform sampler2D u_signal;
uniform float u_blur;
void main() {
  if (u_blur <= 0.01) { fragColor = vec4(0.0, 0.0, 0.0, texture(u_signal, v_uv).a); return; }
  float stepX = (u_blur * 0.5) / u_region.z;
  float weights[5] = float[](0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  float acc = texture(u_signal, v_uv).a * weights[0];
  for (int i = 1; i < 5; i++) {
    float off = stepX * float(i);
    float a1 = (v_uv.x + off <= 1.0) ? texture(u_signal, vec2(v_uv.x + off, v_uv.y)).a : 0.0;
    float a2 = (v_uv.x - off >= 0.0) ? texture(u_signal, vec2(v_uv.x - off, v_uv.y)).a : 0.0;
    acc += (a1 + a2) * weights[i];
  }
  fragColor = vec4(0.0, 0.0, 0.0, acc);
}`;

const shadowBlurYFragment = `
uniform sampler2D u_blurX;
uniform float u_blur;
void main() {
  if (u_blur <= 0.01) { fragColor = texture(u_blurX, v_uv); return; }
  float stepY = (u_blur * 0.5) / u_region.w;
  float weights[5] = float[](0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  float acc = texture(u_blurX, v_uv).a * weights[0];
  for (int i = 1; i < 5; i++) {
    float off = stepY * float(i);
    float a1 = (v_uv.y + off <= 1.0) ? texture(u_blurX, vec2(v_uv.x, v_uv.y + off)).a : 0.0;
    float a2 = (v_uv.y - off >= 0.0) ? texture(u_blurX, vec2(v_uv.x, v_uv.y - off)).a : 0.0;
    acc += (a1 + a2) * weights[i];
  }
  fragColor = vec4(0.0, 0.0, 0.0, acc);
}`;

const shadowCompositeFragment = `
uniform sampler2D u_signal;
uniform sampler2D u_blurY;
uniform vec3 u_color;
uniform float u_opacity;
uniform vec2 u_offset;
void main() {
  vec4 src = texture(u_signal, v_uv);
  vec2 uv = v_uv - u_offset / u_region.zw;
  float sa = (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) ? texture(u_blurY, uv).a * u_opacity : 0.0;
  vec4 shadow = vec4(u_color * sa, sa);
  fragColor = src + shadow * (1.0 - src.a);
}`;

const styles = {
  rounding: { title: "圆角", parameters: { radius: 24 }, fields: { radius: length("半径", 0, 2048) },
    effect: ({ radius }) => ({
      shader: {
        passes: [{ id: "round", fragment: roundingFragment, inputs: { u_signal: "signal" } }],
        uniforms: { u_radius: radius },
        spatial: { clip: "reference" },
      },
    }) },
  border: { title: "描边", parameters: { color: "#ffffff", width: 2 },
    fields: { color: color("颜色"), width: length("宽度", 0, 128) },
    effect: ({ color, width }) => ({
      shader: {
        passes: [{ id: "border", fragment: borderFragment, inputs: { u_signal: "signal" } }],
        uniforms: { u_color: hexRgb(color), u_width: width },
        spatial: { includeReference: true },
      },
    }) },
  shadow: { title: "阴影", parameters: { color: "#000000", opacity: 85, x: 0, y: 18, blur: 34 },
    fields: { color: color("颜色"), opacity: percent("不透明度"), x: offset("水平偏移"), y: offset("垂直偏移"), blur: length("模糊", 0, 512) },
    pairs: [pair("偏移", ["x", "y"], ["X", "Y"])],
    effect: ({ color, opacity, x, y, blur }) => {
      const outset = {
        left: Math.max(0, 3 * blur - x),
        right: Math.max(0, 3 * blur + x),
        top: Math.max(0, 3 * blur - y),
        bottom: Math.max(0, 3 * blur + y),
      };
      return {
        shader: {
          passes: [
            { id: "blurX", fragment: shadowBlurXFragment, inputs: { u_signal: "signal" }, outset },
            { id: "blurY", fragment: shadowBlurYFragment, inputs: { u_blurX: "blurX" } },
            { id: "composite", fragment: shadowCompositeFragment, inputs: { u_signal: "signal", u_blurY: "blurY" } },
          ],
          uniforms: { u_color: hexRgb(color), u_opacity: opacity / 100, u_offset: [x, y], u_blur: blur },
        },
      };
    } },
  opacity: { title: "不透明度", parameters: { opacity: 70 }, fields: { opacity: percent("强度") },
    effect: ({ opacity }) => ({ spatial: { state: { opacity: opacity / 100 } } }) },
};

const endHold = percent("完成点", 1);
const animations = {
  fade: { title: "淡变", processTitle: ({ parameters: { from, to } }) => from < to ? "淡入" : from > to ? "淡出" : "淡变",
    fields: { from: percent("起点"), to: percent("终点") },
    update: `return { opacity: Math.max(0, Math.min(1, mix(data.from, data.to, progress) / 100)) };` },
  slide: { title: "滑动", fields: { fromX: offset("起点 X"), fromY: offset("起点 Y"), toX: offset("终点 X"), toY: offset("终点 Y") },
    pairs: [pair("起点", ["fromX", "fromY"], ["X", "Y"]), pair("终点", ["toX", "toY"], ["X", "Y"])],
    update: `return { transform: Array.from(new DOMMatrix().translate(mix(data.fromX, data.toX, progress), mix(data.fromY, data.toY, progress)).toFloat64Array()) };` },
  scale: { title: "缩放", processTitle: ({ controlTime }) => controlTime.edge === "start" ? "缩放入场" : controlTime.edge === "end" ? "缩放出场" : "缩放",
    fields: { from: percent("起点", 0, 400), to: percent("终点", 0, 400) },
    update: `const x=context.reference.width/2,y=context.reference.height/2;return { transform: Array.from(new DOMMatrix().translate(x,y).scale(mix(data.from,data.to,progress)/100).translate(-x,-y).toFloat64Array()) };` },
  wipe: { title: "擦拭", fields: { direction, from: percent("起点"), to: percent("终点") },
    update: `const hidden = Math.max(0, Math.min(1, (100 - mix(data.from, data.to, progress)) / 100));
      const side = {right: 1, left: 3, down: 2, up: 0}[data.direction];
      const edges = [0, 0, 0, 0]; edges[side] = hidden;
      return { clipInset: edges };` },
};

function checks(field, value) {
  if (field.control === "select") return field.options.some(option => option.value === value);
  if (field.control === "color") return typeof value === "string" && /^#[\da-f]{6}$/iu.test(value);
  return typeof value === "number" && Number.isFinite(value) && value >= field.minimum && value <= field.maximum;
}

function readParameters(parameters, fields, id) {
  if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)
    || Object.keys(parameters).length !== Object.keys(fields).length
    || Object.entries(fields).some(([key, field]) => !Object.hasOwn(parameters, key) || !checks(field, parameters[key]))) {
    throw new Error(`Picture Process ${id} parameters are invalid.`);
  }
  return parameters;
}

function processDefinition(name, { title, processTitle, fields, pairs, effect, parameters, update }) {
  const animated = update !== undefined;
  const formFields = input => animated
    ? { ...fields, easing, ...(Object.hasOwn(input, "finish") ? { finish: endHold } : {}) }
    : fields;
  return {
    name, title, processTitle, animated, parameters,
    project({ parameters, process }) {
      const controls = formFields(parameters);
      readParameters(parameters, controls, process.id);
      return { fields: Object.entries(controls).map(([id, field]) => ({
        id, control: "number", ...field, value: parameters[id], operation: value => ({ field: id, value }),
      })), ...(pairs === undefined ? {} : { pairs }) };
    },
    edit(operation, { parameters, process }) {
      const controls = formFields(parameters);
      if (!Object.hasOwn(controls, operation?.field) || !checks(controls[operation.field], operation.value)) {
        throw new Error(`Picture Process ${process.id} field is invalid.`);
      }
      return readParameters({ ...parameters, [operation.field]: operation.value }, controls, process.id);
    },
    render(process, { parameters, controlDuration }) {
      readParameters(parameters, formFields(parameters), process.id);
      if (!animated) return effect(parameters);
      return {
        controls: ["control"],
        spatial: {
          data: { ...parameters, controlDuration },
          evaluate: `const seconds = time => time === undefined ? 0 : Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
            const duration = seconds(data.controlDuration);
            const finish = duration * (data.finish ?? 100) / 100;
            const mix = (from, to, amount) => from + (to - from) * amount;
            return frame => {
              let progress = finish > 0 ? Math.min(1, Math.max(0, seconds(context.controlPosition('control', frame)) / finish)) : 1;
              if (data.easing === 'ease-in') progress *= progress;
              else if (data.easing === 'ease-out') progress = 1 - (1 - progress) ** 2;
              else if (data.easing === 'ease-in-out') progress = progress < .5 ? 2 * progress ** 2 : 1 - (-2 * progress + 2) ** 2 / 2;
              ${update}
            };`,
        },
      };
    },
  };
}

export const clipProcesses = Object.entries({ ...styles, ...animations }).map(([name, definition]) => processDefinition(name, definition));

const duration = { ticks: "1", timeBase: { numerator: 1, denominator: 4 } };
const animation = (id, title, operator, edge, parameters) => ({
  id, title, operator, category: "animation", subcategory: edge === "start" ? "entrance" : "exit",
  timing: { edge, duration, controlDuration: duration },
  parameters: { ...parameters, easing: edge === "start" ? "ease-out" : "ease-in" },
});
export const clipProcessRecipes = [
  ...clipProcesses.filter(process => !process.animated).map(({ name, title, parameters }) =>
    ({ id: name, title, operator: name, category: "style",
      subcategory: name === "rounding" || name === "border" ? "edge" : "appearance", parameters })),
  animation("fade-in", "淡入", "fade", "start", { from: 0, to: 100 }),
  animation("fade-out", "淡出", "fade", "end", { from: 100, to: 0 }),
  animation("slide-in", "滑入", "slide", "start", { fromX: -80, fromY: 0, toX: 0, toY: 0 }),
  animation("slide-out", "滑出", "slide", "end", { fromX: 0, fromY: 0, toX: 80, toY: 0 }),
  animation("scale-in", "缩放入场", "scale", "start", { from: 70, to: 100 }),
  animation("scale-out", "缩放出场", "scale", "end", { from: 100, to: 70 }),
  animation("wipe-in", "擦入", "wipe", "start", { direction: "right", from: 0, to: 100 }),
  animation("wipe-out", "擦出", "wipe", "end", { direction: "right", from: 100, to: 0 }),
];
