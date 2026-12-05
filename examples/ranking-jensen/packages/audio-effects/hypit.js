import { assertNleAnimatedNumber, compileNleAnimatedTrack, evaluateNleAnimatedNumber, isNleAnimatedTrack } from "@hypit/nle";

const packageName = "@hypit/audio-effects";
const gainSymbol = { package: packageName, symbol: "gain" };
const crossfadeSymbol = { package: packageName, symbol: "crossfade" };
const duckSymbol = { package: packageName, symbol: "duck" };
const seconds = value => Number(value.ticks) * value.timeBase.numerator / value.timeBase.denominator;
const gainBounds = { min: 0 };

function gainParameters(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).join() !== "gain") {
    throw new Error(`${label} requires exactly a gain value.`);
  }
  assertNleAnimatedNumber(value.gain, `${label}.gain`, gainBounds);
  return value;
}

/** FFmpeg evaluates the compiled track per frame; eased spans are sampled into short linear pieces. */
function gainExpression(gain, controlDuration) {
  if (!isNleAnimatedTrack(gain)) return String(gain);
  const control = "{{control:gain}}";
  const keyframes = compileNleAnimatedTrack(gain, controlDuration);
  const points = [keyframes[0]];
  for (let index = 1; index < keyframes.length; index += 1) {
    const left = keyframes[index - 1], right = keyframes[index];
    if (left.e === "hold") points.push({ t: right.t, v: left.v }, right);
    else if (left.e === undefined) points.push(right);
    else for (let step = 1; step <= 16; step += 1) {
      const t = left.t + (right.t - left.t) * step / 16;
      points.push({ t, v: evaluateNleAnimatedNumber(gain, t, seconds(controlDuration)) });
    }
  }
  let expression = String(points.at(-1).v);
  for (let index = points.length - 2; index >= 0; index -= 1) {
    const left = points[index], right = points[index + 1];
    const span = right.t - left.t;
    const piece = span <= 0 ? String(right.v) : `(${left.v}+(${right.v - left.v})*(${control}-${left.t})/${span})`;
    expression = `if(lt(${control}\\,${right.t})\\,${piece}\\,${expression})`;
  }
  return `if(lt(${control}\\,${points[0].t})\\,${points[0].v}\\,${expression})`;
}

function gainInspector({ parameters, process }, text) {
  const { gain } = gainParameters(parameters, `${process.id} parameters`);
  const label = text("gain.value", "增益");
  return { fields: [isNleAnimatedTrack(gain)
    ? { id: "gain", label, control: "readout", value: text("gain.keyframes", `${gain.keyframes.length} 个关键帧`) }
    : { id: "gain", label, control: "number", value: gain, minimum: 0, step: 0.01, unit: "×", operation: value => ({ value }) }] };
}

function editGain(operation, { parameters, process }) {
  const { gain } = gainParameters(parameters, `${process.id} parameters`);
  if (isNleAnimatedTrack(gain)) throw new Error(`Gain ${process.id} is keyframed.`);
  return gainParameters({ gain: operation?.value }, `${process.id} parameters`);
}

const duckFields = [
  { id: "thresholdDb", label: "阈值", minimum: -60, maximum: 0, step: 1, unit: "dB" },
  { id: "ratio", label: "压缩比", minimum: 1, maximum: 20, step: 0.5, unit: ":1" },
  { id: "attackMs", label: "起始", minimum: 0.01, maximum: 2000, step: 1, unit: "ms" },
  { id: "releaseMs", label: "释放", minimum: 0.01, maximum: 9000, step: 10, unit: "ms" },
];

function assertDuck(parameters) {
  for (const { id, minimum, maximum } of duckFields) {
    const value = parameters[id];
    if (!Number.isFinite(value) || value < minimum || value > maximum) {
      throw new Error(`Audio duck ${id} must be within [${minimum}, ${maximum}].`);
    }
  }
}

function duckInspector({ parameters }) {
  return { fields: duckFields.map(({ id, label, minimum, maximum, step, unit }) => ({
    id, label, control: "number", value: parameters[id], minimum, maximum, step, unit,
    operation: value => ({ kind: "duck.set", field: id, value }),
  })) };
}

function editDuck(operation, { parameters }) {
  if (operation?.kind !== "duck.set" || !duckFields.some(({ id }) => id === operation.field)) {
    throw new Error("Audio duck edit does not address a current value.");
  }
  const next = { ...parameters, [operation.field]: operation.value };
  assertDuck(next);
  return next;
}

/** Compress `signal` by the level of the auxiliary `sidechain` input; the padded key never ends the signal early. */
function renderDuck(_process, { parameters }) {
  assertDuck(parameters);
  const threshold = 10 ** (parameters.thresholdDb / 20);
  return {
    controls: [],
    filter: `{{input:sidechain}}apad{{local:key}};{{input:signal}}{{local:key}}sidechaincompress=threshold=${threshold}`
      + `:ratio=${parameters.ratio}:attack=${parameters.attackMs}:release=${parameters.releaseMs}{{output}}`,
  };
}

const crossfadeCurves = [
  { value: "equal-power", label: "等功率" },
  { value: "linear", label: "线性" },
];

function crossfadeInspector({ transition }) {
  return {
    fields: [{
      id: "curve", label: "曲线", control: "select", value: transition.parameters.curve ?? "equal-power",
      options: crossfadeCurves,
      operation: value => ({ kind: "curve.set", value }),
    }],
  };
}

function editCrossfade(operation, { transition }) {
  if (operation?.kind !== "curve.set" || !crossfadeCurves.some(option => option.value === operation.value)) {
    throw new Error("Audio crossfade requires a valid curve.");
  }
  return { ...transition.parameters, curve: operation.value };
}

function renderCrossfade(transition, { domain }) {
  const duration = Math.max(1e-6, seconds(domain.duration));
  const curve = transition.parameters?.curve ?? "equal-power";
  if (curve !== "linear" && curve !== "equal-power") {
    throw new Error(`Unsupported audio crossfade curve ${String(curve)}.`);
  }
  const progress = `clip({{control:progress}}/${duration}\\,0\\,1)`;
  const outGain = curve === "equal-power" ? `cos(${progress}*PI/2)` : `(1-${progress})`;
  const inGain = curve === "equal-power" ? `sin(${progress}*PI/2)` : progress;
  return {
    controls: ["progress"],
    filter: `{{input:outgoing}}volume='${outGain}':eval=frame{{local:out}};{{input:incoming}}volume='${inGain}':eval=frame{{local:in}};{{local:out}}{{local:in}}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0{{output}}`,
  };
}

export const hypitPackage = {
  package: packageName,
  localization: { defaultLocale: "zh-CN", messages: {
    "zh-CN": { "crossfade.title": "音频交叉淡化", "duck.title": "侧链闪避" },
    en: { "crossfade.title": "Audio Crossfade", "duck.title": "Sidechain Duck", "gain.title": "Gain", "gain.value": "Gain", "gain.keyframes": "Keyframed" },
  } },
  contributions: [
    { kind: "hypit.nle-authoring", value: {
      kind: "hypit.nle-authoring", package: packageName, components: [],
      operators: [{ operator: gainSymbol, editParameters: editGain }, { operator: duckSymbol, editParameters: editDuck }],
      transitions: [{ operator: crossfadeSymbol, editParameters: editCrossfade }],
    } },
    { kind: "hypit.nle-inspector-presentation", value: {
      kind: "hypit.nle-inspector-presentation", package: packageName, components: [],
      operators: [
        { operator: gainSymbol, title: "增益", titleMessage: "gain.title", project: gainInspector },
        { operator: duckSymbol, title: "侧链闪避", titleMessage: "duck.title", project: duckInspector },
      ],
      transitions: [{ operator: crossfadeSymbol, title: "音频交叉淡化", titleMessage: "crossfade.title", project: crossfadeInspector }],
    } },
    { kind: "hypit.nle-render", value: {
      audioProcesses: [{
        symbol: "gain",
        render: (process, { parameters, controlDuration }) => {
          const { gain } = gainParameters(parameters, `${process.id} parameters`);
          return {
            controls: isNleAnimatedTrack(gain) ? ["gain"] : [],
            filter: `{{input:signal}}volume='${gainExpression(gain, controlDuration)}':eval=frame{{output}}`,
          };
        },
      }, {
        symbol: "duck",
        render: renderDuck,
      }],
      audioTransitions: [{
        symbol: "crossfade",
        render: renderCrossfade,
      }],
    } },
  ],
  catalog: [
    { id: "gain", kind: "hypit.nle-process", title: "Gain", value: {
      medium: "audio", category: "effect", operator: gainSymbol, parameters: { gain: 1 },
    } },
    { id: "audio-crossfade", kind: "hypit.nle-transition", title: "音频交叉淡化", titleMessage: "crossfade.title", subcategory: "crossfade", value: {
      medium: "audio", operator: crossfadeSymbol, parameters: { curve: "equal-power" },
      duration: { ticks: "1", timeBase: { numerator: 1, denominator: 3 } },
    } },
  ],
};
