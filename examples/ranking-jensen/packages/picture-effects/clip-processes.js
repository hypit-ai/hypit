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

function layer(declaration) {
  return { html: '<div data-clip-process>{{input:signal}}</div>',
    css: `:scope > [data-clip-process] { position: absolute; inset: 0; ${declaration} }` };
}

const styles = {
  rounding: { title: "圆角", parameters: { radius: 24 }, fields: { radius: length("半径", 0, 2048) },
    visual: ({ radius }) => ({ ...layer(`border-radius: ${radius}px; overflow: hidden;`), spatial: { clip: "reference" } }) },
  border: { title: "描边", parameters: { color: "#ffffff", width: 2 },
    fields: { color: color("颜色"), width: length("宽度", 0, 128) },
    visual: ({ color, width }) => {
      const visual = layer("");
      return { ...visual, spatial: { includeReference: true }, css: `${visual.css}\n:scope > [data-clip-process]::after { content: ''; position: absolute;
        inset: 0; box-shadow: inset 0 0 0 ${width}px ${color}; pointer-events: none; }` };
    } },
  shadow: { title: "阴影", parameters: { color: "#000000", opacity: 85, x: 0, y: 18, blur: 34 },
    fields: { color: color("颜色"), opacity: percent("不透明度"), x: offset("水平偏移"), y: offset("垂直偏移"), blur: length("模糊", 0, 512) },
    pairs: [pair("偏移", ["x", "y"], ["X", "Y"])],
    visual: ({ color, opacity, x, y, blur }) => ({ ...layer(
      `filter: drop-shadow(${x}px ${y}px ${blur}px ${color}${Math.round(opacity * 255 / 100).toString(16).padStart(2, "0")});`),
      spatial: { outset: { left: Math.max(0, 4 * blur - x), right: Math.max(0, 4 * blur + x),
        top: Math.max(0, 4 * blur - y), bottom: Math.max(0, 4 * blur + y) } } }) },
  opacity: { title: "不透明度", parameters: { opacity: 70 }, fields: { opacity: percent("强度") },
    visual: ({ opacity }) => layer(`opacity: ${opacity / 100};`) },
};

const endHold = percent("完成点", 1);
const animations = {
  fade: { title: "淡变", processTitle: ({ parameters: { from, to } }) => from < to ? "淡入" : from > to ? "淡出" : "淡变",
    fields: { from: percent("起点"), to: percent("终点") },
    update: `element.style.opacity = String(mix(data.from, data.to, progress) / 100);` },
  slide: { title: "滑动", fields: { fromX: offset("起点 X"), fromY: offset("起点 Y"), toX: offset("终点 X"), toY: offset("终点 Y") },
    pairs: [pair("起点", ["fromX", "fromY"], ["X", "Y"]), pair("终点", ["toX", "toY"], ["X", "Y"])],
    spatial: 'render',
    update: `return { transform: Array.from(new DOMMatrix().translate(mix(data.fromX, data.toX, progress), mix(data.fromY, data.toY, progress)).toFloat64Array()) };` },
  scale: { title: "缩放", processTitle: ({ controlTime }) => controlTime.edge === "start" ? "缩放入场" : controlTime.edge === "end" ? "缩放出场" : "缩放",
    fields: { from: percent("起点", 0, 400), to: percent("终点", 0, 400) },
    spatial: 'render',
    update: `const x=context.reference.width/2,y=context.reference.height/2;return { transform: Array.from(new DOMMatrix().translate(x,y).scale(mix(data.from,data.to,progress)/100).translate(-x,-y).toFloat64Array()) };` },
  wipe: { title: "擦拭", fields: { direction, from: percent("起点"), to: percent("终点") },
    update: `const hidden = (100 - mix(data.from, data.to, progress)) + '%';
      const side = {right: 1, left: 3, down: 2, up: 0}[data.direction];
      const edges = ['0', '0', '0', '0']; edges[side] = hidden;
      element.style.clipPath = 'inset(' + edges.join(' ') + ')';` },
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

function processDefinition(name, { title, processTitle, fields, pairs, visual, parameters, update, spatial }) {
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
      if (!animated) return { visual: visual(parameters) };
      return { controls: ["control"], visual: {
        ...layer(""), ...(spatial === undefined ? {} : { spatial }), data: { ...parameters, controlDuration },
        setup: `const element = root.querySelector('[data-clip-process]');
          const seconds = time => time === undefined ? 0 : Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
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
      } };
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
