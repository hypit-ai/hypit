import { boardInspector, boardMediaInputs, editBoard, tierBoardVisual } from "./tier-board.js";

const packageName = "@hypit-example/ranking-football-components";
const componentSymbol = symbol => ({ package: packageName, symbol });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function record(value, label) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be a record.`);
  return value;
}

function fields(value, allowed, label) {
  const known = new Set(allowed);
  for (const name of Object.keys(value)) assert(known.has(name), `${label} field ${name} is unknown.`);
}

function color(value, label) {
  assert(typeof value === "string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/iu.test(value), `${label} is invalid.`);
  return value;
}

function exact(value, label) {
  const input = record(value, label);
  fields(input, ["ticks", "timeBase"], label);
  const timeBase = record(input.timeBase, `${label}.timeBase`);
  fields(timeBase, ["denominator", "numerator"], `${label}.timeBase`);
  assert(typeof input.ticks === "string" && /^-?(?:0|[1-9][0-9]*)$/u.test(input.ticks)
      && Number.isSafeInteger(timeBase.numerator) && timeBase.numerator > 0
      && Number.isSafeInteger(timeBase.denominator) && timeBase.denominator > 0,
    `${label} is invalid.`);
  return structuredClone(value);
}

function renderComponent(item, context, render) {
  const width = 720;
  const height = 1280;
  return {
    region: { x: 0, y: 0, width, height },
    visual: render({
      id: `${item.id}:source`,
      parameters: {
        value: item.parameters,
        layout: { width, height },
        media: context.media,
      },
    }),
  };
}

const flashPhases = [["attack", "渐亮"], ["hold", "保持"], ["decay", "渐隐"]];
const flashFields = ["intensity", "color", "glowColor", ...flashPhases.map(([name]) => name)];
const flashDefaults = {
  intensity: 0.72, color: "#78ff18", glowColor: "#f1ffe8",
  attack: { ticks: "1", timeBase: { numerator: 1, denominator: 12 } },
  hold: { ticks: "1", timeBase: { numerator: 1, denominator: 24 } },
  decay: { ticks: "5", timeBase: { numerator: 1, denominator: 24 } },
};

function revealFlashParameters(value, label) {
  const parameters = record(value, label);
  fields(parameters, flashFields, label);
  assert(typeof parameters.intensity === "number" && Number.isFinite(parameters.intensity)
      && parameters.intensity >= 0 && parameters.intensity <= 1, `${label}.intensity is invalid.`);
  const phases = flashPhases.map(([name]) => {
    const duration = exact(parameters[name], `${label}.${name}`);
    assert(BigInt(duration.ticks) >= 0n, `${label}.${name} must be nonnegative.`);
    return [name, duration];
  });
  return {
    intensity: parameters.intensity,
    ...Object.fromEntries(phases),
    color: color(parameters.color, `${label}.color`),
    glowColor: color(parameters.glowColor, `${label}.glowColor`),
  };
}

const flashTimingSetup = `
const seconds = time => Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
const flashAmount = (flash, elapsed) => {
  const attack = seconds(flash.attack), holdEnd = attack + seconds(flash.hold), decay = seconds(flash.decay);
  if (elapsed < 0) return 0;
  if (elapsed <= attack) return attack === 0 ? flash.intensity : flash.intensity * elapsed / attack;
  if (elapsed <= holdEnd) return flash.intensity;
  if (decay === 0 || elapsed >= holdEnd + decay) return 0;
  return flash.intensity * (1 - (elapsed - holdEnd) / decay) ** 2.2;
};`;

function flashVisual(source) {
  const value = revealFlashParameters(source.parameters.value, `Football Reveal Flash ${source.id}`);
  return {
    data: { flash: value },
    html: `<div data-reveal-flash><i data-reveal-flash-exposure></i><i data-reveal-flash-color></i></div>`,
    css: `:scope>[data-reveal-flash]{position:absolute;inset:0;opacity:0;pointer-events:none;will-change:opacity}:scope [data-reveal-flash]>i{position:absolute;inset:0;display:block}:scope [data-reveal-flash-exposure]{opacity:.62;mix-blend-mode:screen}:scope [data-reveal-flash-color]{opacity:.42;mix-blend-mode:screen}`,
    setup: `${flashTimingSetup}
const flash = root.querySelector('[data-reveal-flash]');
root.querySelector('[data-reveal-flash-exposure]').style.background = data.flash.glowColor;
root.querySelector('[data-reveal-flash-color]').style.background = data.flash.color;
return (_localFrame, _output, {time}) => {
  flash.style.opacity = String(flashAmount(data.flash, seconds(time.source)));
};`,
  };
}

function flashInspector(context) {
  const value = revealFlashParameters(context.item.parameters, `Football Reveal Flash ${context.item.id}`);
  const operation = (field, value) => ({ kind: "flash.set", field, value });
  const phaseFields = flashPhases.map(([field, label]) => ({
    id: field, label, control: "exact-time", value: value[field], timeUnit: "frames",
    timeOperation: next => operation(field, next),
  }));
  return {
    fields: [
      { id: "intensity", label: "强度", control: "number", value: value.intensity * 100,
        minimum: 0, maximum: 100, step: 1, unit: "%", slider: {}, operation: next => operation("intensity", next / 100) },
      ...[["color", "颜色"], ["glowColor", "辉光"]].map(([field, label]) => ({
        id: field, label, control: "color", value: value[field].slice(0, 7),
        operation: next => operation(field, next + value[field].slice(7)),
      })),
      ...phaseFields,
    ],
  };
}

function editComponentParameters(operation, context) {
  const parameters = structuredClone(record(context.item.parameters, `Component ${context.item.id} parameters`));
  const selected = record(operation, `Component ${context.item.id} operation`);
  if (context.item.component.symbol === "reveal-flash") {
    if (selected.kind !== "flash.set"
        || !flashFields.includes(selected.field)) {
      throw new Error(`Reveal flash operation ${selected.kind} is unavailable.`);
    }
    parameters[selected.field] = selected.value;
    revealFlashParameters(parameters, `Football Reveal Flash ${context.item.id}`);
    return parameters;
  }
  throw new Error(`Component ${context.item.component.symbol} has no parameter authoring.`);
}

export const hypitPackage = {
  package: packageName,
  contributions: [
    {
      kind: "hypit.nle-component-definition",
      value: {
        kind: "hypit.nle-component-definition",
        package: packageName,
        components: [
          { component: componentSymbol("tier-board"), role: "picture", sourceTime: () => ({ kind: "timed" }) },
          { component: componentSymbol("reveal-flash"), role: "effect", sourceTime: () => ({ kind: "timed" }) },
        ],
      },
    },
    {
      kind: "hypit.nle-inspector-presentation",
      value: {
        kind: "hypit.nle-inspector-presentation",
        package: packageName,
        components: [
          { component: componentSymbol("tier-board"), title: "排行榜", project: boardInspector },
          { component: componentSymbol("reveal-flash"), title: "闪光", project: flashInspector },
        ],
        operators: [],
      },
    },
    {
      kind: "hypit.nle-authoring",
      value: {
        kind: "hypit.nle-authoring",
        package: packageName,
        components: [
          {
            component: componentSymbol("tier-board"),
            editParameters: editBoard,
            mediaInputs: boardMediaInputs,
          },
          { component: componentSymbol("reveal-flash"), editParameters: editComponentParameters },
        ],
        operators: [],
      },
    },
    {
      kind: "hypit.nle-render",
      value: { components: [
        { symbol: "tier-board", render: (item, context) => renderComponent(item, context, tierBoardVisual) },
        { symbol: "reveal-flash", render: (item, context) => renderComponent(item, context, flashVisual) },
      ] },
    },
  ],
  catalog: [{
    id: "tier-board",
    kind: "hypit.nle-component",
    title: "排行榜",
    value: {
      component: componentSymbol("tier-board"),
      duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
      parameters: { entries: [{ id: "first", tier: "s",
        entrance: { kind: "ready" }, exit: { kind: "none" } }] },
    },
  }, {
    id: "reveal-flash",
    kind: "hypit.nle-component",
    title: "闪光",
    value: {
      component: componentSymbol("reveal-flash"),
      duration: { ticks: "3", timeBase: { numerator: 1, denominator: 8 } },
      parameters: flashDefaults,
    },
  }],
};
