import { randomUUID } from "node:crypto";
import { addExactTemporalValues, compareExactTemporalValues, exactTemporalRational, exactTemporalValue } from "@hypit/temporal/algebra";

const tiers = [
  { value: "s", label: "S", color: "#ee5f52" }, { value: "a", label: "A", color: "#f0a04c" },
  { value: "b", label: "B", color: "#f0c84d" }, { value: "c", label: "C", color: "#ede356" },
  { value: "d", label: "D", color: "#a6da7b" },
];
const tierOptions = tiers.map(({ value, label }) => ({ value, label }));
const entranceOptions = [{ value: "ready", label: "起始可见" }, { value: "cut", label: "直接出现" },
  { value: "pop", label: "原位弹入" }, { value: "stage", label: "展示后入榜" }];
const exitOptions = [{ value: "none", label: "保留" }, { value: "cut", label: "直接消失" }, { value: "fade", label: "淡出" }];
const zero = exactTemporalValue({ numerator: 0n, denominator: 1n });
const popTime = exactTemporalValue({ numerator: 1n, denominator: 3n });
const stageTime = exactTemporalValue({ numerator: 1n, denominator: 1n });
const fadeTime = exactTemporalValue({ numerator: 1n, denominator: 4n });
const mediaSlot = id => `subject.${id}`;
const entryTitle = "上榜对象";

function object(value, keys, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error(`${label} has invalid fields.`);
  }
  return value;
}

function choice(value, options, label) {
  if (!options.some(option => option.value === value)) throw new Error(`${label} is invalid.`);
}

function timeValue(value, label, positive = false) {
  object(value, ["ticks", "timeBase"], label);
  object(value.timeBase, ["numerator", "denominator"], `${label} time base`);
  if (typeof value.ticks !== "string" || exactTemporalRational(value).numerator < (positive ? 1n : 0n)) {
    throw new Error(`${label} requires ${positive ? "positive" : "nonnegative"} time.`);
  }
  return value;
}

function motion(value, options, resting, moving, label) {
  const kind = value?.kind;
  choice(kind, options, label);
  if (kind === resting) return object(value, ["kind"], label);
  const animated = moving.includes(kind);
  object(value, animated ? ["kind", "at", "duration"] : ["kind", "at"], label);
  timeValue(value.at, `${label} start`);
  if (animated) timeValue(value.duration, `${label} duration`, true);
  return value;
}

function entriesOf(parameters, label) {
  object(parameters, ["entries"], label);
  if (!Array.isArray(parameters.entries) || parameters.entries.length === 0) {
    throw new Error(`${label} requires at least one ordered entry.`);
  }
  const ids = new Set();
  return parameters.entries.map((entry, index) => {
    const subject = `${label} entry ${index + 1}`;
    object(entry, ["id", "tier", "entrance", "exit"], subject);
    if (typeof entry.id !== "string" || !/^[\w.:#-]{1,140}$/u.test(entry.id) || ids.has(entry.id)) {
      throw new Error(`${subject} needs a unique, valid id.`);
    }
    ids.add(entry.id);
    choice(entry.tier, tierOptions, `${subject} tier`);
    motion(entry.entrance, entranceOptions, "ready", ["pop", "stage"], `${subject} entrance`);
    motion(entry.exit, exitOptions, "none", ["fade"], `${subject} exit`);
    if (entry.entrance.at !== undefined && entry.exit.at !== undefined && compareExactTemporalValues(entry.exit.at, entry.entrance.at) < 0) {
      throw new Error(`${subject} exit must not precede its entrance.`);
    }
    return entry;
  });
}

const seconds = value => Number(value.ticks) * value.timeBase.numerator / value.timeBase.denominator;

export function boardMediaInputs({ item }) {
  return entriesOf(item.parameters, item.id).map((entry, index) => ({
    slot: mediaSlot(entry.id), label: `${entryTitle} ${index + 1}`, required: false, picture: "constant",
  }));
}

export function boardInspector({ item }) {
  const entries = entriesOf(item.parameters, item.id);
  const rows = entries.map(entry => {
    const id = suffix => `${entry.id}:${suffix}`;
    const op = (field, value) => ({ kind: "entry.set", row: entry.id, field, value });
    const pick = (field, label, value, options) => ({ id: id(field), label, control: "select", value, options,
      operation: next => op(field, next) });
    const time = (field, label, value) => ({ id: id(field), label, control: "exact-time", value,
      ...(field.endsWith(".duration") ? { positiveTime: true } : {}), timeOperation: next => op(field, next) });
    return {
      id: entry.id,
      fields: [
        { id: id("media"), label: "素材", control: "media-input", mediaSlot: mediaSlot(entry.id), value: "" },
        pick("tier", "档位", entry.tier, tierOptions),
        pick("entrance", "入场", entry.entrance.kind, entranceOptions),
        ...(entry.entrance.at === undefined ? [] : [time("entrance.at", "入场时刻", entry.entrance.at)]),
        ...(entry.entrance.duration === undefined ? [] : [time("entrance.duration", "入场时长", entry.entrance.duration)]),
        pick("exit", "出场", entry.exit.kind, exitOptions),
        ...(entry.exit.at === undefined ? [] : [time("exit.at", "出场时刻", entry.exit.at)]),
        ...(entry.exit.duration === undefined ? [] : [time("exit.duration", "出场时长", entry.exit.duration)]),
      ],
    };
  });
  return { fields: [], collections: [{ id: "entries", label: entryTitle, display: "disclosures", rows,
    listEdits: { operation: edit => ({ ...edit, kind: `entry.${edit.kind}` }) } }] };
}

export function editBoard(operation, { item }) {
  const parameters = structuredClone(item.parameters);
  const { entries } = parameters;
  if (operation.kind === "entry.append") {
    entries.push({ id: randomUUID(), tier: "s", entrance: { kind: "ready" }, exit: { kind: "none" } });
  } else {
    const index = entries.findIndex(entry => entry.id === operation.row);
    const entry = entries[index];
    if (entry === undefined) throw new Error("排行榜条目已不存在");
    if (operation.kind === "entry.remove") entries.splice(index, 1);
    else if (operation.kind === "entry.move") {
      const to = operation.before === null ? entries.length : entries.findIndex(entry => entry.id === operation.before);
      if (to < 0 || to === index) throw new Error("条目无法移到这个位置");
      entries.splice(index, 1);
      entries.splice(to > index ? to - 1 : to, 0, entry);
    } else if (operation.kind === "entry.set") {
      const { field, value } = operation;
      if (field === "tier") entry.tier = value;
      else if (field === "entrance") {
        entry.entrance = value === "ready" ? { kind: value } : { kind: value, at: entry.entrance.at ?? zero,
          ...(value === "pop" ? { duration: popTime } : value === "stage" ? { duration: stageTime } : {}) };
      } else if (field === "exit") {
        const entranceEnd = addExactTemporalValues(entry.entrance.at ?? zero, entry.entrance.duration ?? zero);
        entry.exit = value === "none" ? { kind: value } : { kind: value, at: entry.exit.at ?? entranceEnd,
          ...(value === "fade" ? { duration: fadeTime } : {}) };
      } else if (["entrance.at", "entrance.duration", "exit.at", "exit.duration"].includes(field)) {
        const [edge, key] = field.split(".");
        if (!Object.hasOwn(entry[edge], key)) throw new Error("当前动画没有这个时间参数");
        entry[edge][key] = value;
      } else throw new Error("排行榜字段无效");
    } else throw new Error("排行榜操作无效");
  }
  entriesOf(parameters, item.id);
  return parameters;
}

export function tierBoardVisual(source) {
  const { width, height } = source.parameters.layout;
  const entries = entriesOf(source.parameters.value, source.id).filter(entry => source.parameters.media[mediaSlot(entry.id)] !== undefined);
  const boardHeight = Math.round(height * 0.4);
  const y = height - boardHeight;
  const rowHeight = boardHeight / tiers.length;
  const labelWidth = Math.round(rowHeight * 1.5);
  const maxColumns = Math.max(1, ...tiers.map(tier => entries.filter(entry => entry.tier === tier.value).length));
  const available = width - labelWidth;
  const gap = Math.min(Math.max(4, Math.round(rowHeight * .03)), available / (2 * maxColumns + 1));
  const size = Math.min(rowHeight - gap * 2, (available - (maxColumns + 1) * gap) / maxColumns);
  const columns = new Map();
  const dependencies = [];
  const placed = entries.map(entry => {
    const column = columns.get(entry.tier) ?? 0;
    columns.set(entry.tier, column + 1);
    const picture = source.parameters.media[mediaSlot(entry.id)];
    if (picture.interpretation?.picture?.kind !== "constant") throw new Error(`${source.id} entry ${entry.id} requires a still picture.`);
    const resource = `${source.id}-${mediaSlot(entry.id)}`.replace(/[^A-Za-z0-9_.:#-]/gu, "-");
    dependencies.push({ id: resource, kind: "picture", resource: picture.resource, picture: picture.interpretation.picture.interpretation.picture });
    return { id: entry.id, resource, entrance: entry.entrance, exit: entry.exit,
      x: labelWidth + gap + column * (size + gap), y: y + Math.round(tiers.findIndex(tier => tier.value === entry.tier) * rowHeight + (rowHeight - size) / 2) };
  });
  return {
    dependencies,
    data: { placed, size, width, height },
    html: `<div data-ranking><div data-ranking-board>${tiers.map((tier, index) => `<div data-ranking-tier style="--tier:${tier.color};top:${index * rowHeight}px"><strong>${tier.label}</strong><span></span></div>`).join("")}</div>${placed.map(entry =>
      `<div data-ranking-entry style="left:${entry.x}px;top:${entry.y}px"><img src="hypit-dependency://${encodeURIComponent(entry.resource)}"/></div>`).join("")}</div>`,
    css: `:scope > [data-ranking]{position:absolute;inset:0;overflow:hidden;pointer-events:none}
:scope [data-ranking-board]{position:absolute;inset:${y}px 0 0}
:scope [data-ranking-tier]{position:absolute;left:0;right:0;box-sizing:border-box;height:${rowHeight}px;border-top:3px solid #111315;border-inline:3px solid #111315}
:scope [data-ranking-tier]:last-child{border-bottom:3px solid #111315}
:scope [data-ranking-tier] strong{position:absolute;inset:0 auto 0 0;width:${labelWidth}px;display:grid;place-items:center;background:var(--tier);color:#2c2c2c;font:400 ${rowHeight * .3}px Inter,Arial,sans-serif}
:scope [data-ranking-tier] span{position:absolute;inset:0 0 0 ${labelWidth}px;background:#2b2b30}
:scope [data-ranking-entry]{position:absolute;width:${size}px;height:${size}px;overflow:hidden;border-radius:${Math.round(rowHeight * .12)}px;will-change:transform,opacity,filter}
:scope [data-ranking-entry] img{display:block;width:100%;height:100%;object-fit:cover}`,
    setup: `
const seconds = ${seconds};
const clamp = x => Math.max(0, Math.min(1, x));
const elements = [...root.querySelectorAll('[data-ranking-entry]')];
return (_frame, _output, {time}) => {
  const t = seconds(time.source);
  for (const [index, entry] of data.placed.entries()) {
    const element = elements[index];
    const {entrance, exit} = entry;
    const elapsed = t - (entrance.at === undefined ? 0 : seconds(entrance.at));
    let x = 0, y = 0, scale = 1, blur = 0, layer = 30;
    let opacity = entrance.kind === 'ready' || elapsed >= 0 ? 1 : 0;
    if (elapsed >= 0 && entrance.duration !== undefined) {
      const duration = seconds(entrance.duration);
      if (entrance.kind === 'pop') {
        const p = clamp(elapsed / duration);
        scale = .68 + .32 * (1 - (1 - p) ** 3) + Math.sin(Math.PI * p) * .1;
        opacity = Math.min(1, p * 4);
        blur = (1 - p) ** 3 * 1.2;
      } else if (elapsed < duration) {
        const appear = Math.min(duration / 2, 1 / 3);
        const move = Math.max(appear, duration - 7 / 12);
        const p = clamp((elapsed - move) / (duration - move));
        const blend = p ** 3 * (p * (p * 6 - 15) + 10);
        const intro = clamp(elapsed / appear), eased = 1 - (1 - intro) ** 3;
        const fromX = Math.round(data.width * .2) - data.size / 2 - entry.x;
        const fromY = Math.round(data.height * .3) - data.size / 2 - entry.y;
        const arc = Math.sin(Math.PI * p);
        x = fromX * (1 - blend);
        y = fromY * (1 - blend) - arc * Math.min(48, Math.max(20, Math.abs(fromY) * .09));
        scale = (168 / data.size) * (.76 + .24 * eased + Math.sin(Math.PI * intro) * .06) * (1 - blend) + blend + .025 * arc;
        opacity = clamp(intro * 4);
        blur = (1 - eased) * 1.6;
        layer = 25;
      }
    }
    if (exit.at !== undefined && t >= seconds(exit.at)) {
      opacity *= exit.kind === 'fade' ? 1 - clamp((t - seconds(exit.at)) / seconds(exit.duration)) : 0;
    }
    element.style.opacity = String(opacity);
    element.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
    element.style.filter = 'blur(' + blur + 'px) drop-shadow(0 7px 10px rgba(0,0,0,.2))';
    element.style.zIndex = String(layer);
  }
};`,
  };
}
