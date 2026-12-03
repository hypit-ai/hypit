const packageName = "@hypit/audio-effects";
const gainSymbol = { package: packageName, symbol: "gain" };
const crossfadeSymbol = { package: packageName, symbol: "crossfade" };
const seconds = value => Number(value.ticks) * value.timeBase.numerator / value.timeBase.denominator;
function gainExpression(parameters) {
  if (parameters.kind === "constant") return String(parameters.gain);
  const control = "{{control:gain}}";
  const frames = parameters.keyframes;
  let expression = String(frames.at(-1).gain);
  for (let index = frames.length - 2; index >= 0; index -= 1) {
    const left = frames[index]; const right = frames[index + 1];
    const from = seconds(left.at); const to = seconds(right.at);
    const linear = `(${left.gain}+(${right.gain-left.gain})*(${control}-${from})/${to-from})`;
    expression = `if(lt(${control}\\,${to})\\,${linear}\\,${expression})`;
  }
  return expression;
}
const timeKey = at => `${at.ticks} × ${at.timeBase.numerator}/${at.timeBase.denominator} s`;

function gainInspector({ parameters }) {
  const gainField = (id, value, operation) => ({
    id, label: "Gain", control: "number", value, minimum: 0, step: 0.01, unit: "×", operation,
  });
  const fields = [{ id: "kind", label: "Mode", control: "readout", value: parameters.kind }];
  if (parameters.kind === "constant") {
    fields.push(gainField("gain", parameters.gain, value => ({ kind: "gain.set", value })));
  }
  const collections = parameters.kind === "keyframes" ? [{
    id: "keyframes", label: "Keyframes",
    rows: parameters.keyframes.map(({ at, gain }) => {
      const id = timeKey(at);
      return { id, label: id, fields: [
        gainField(`gain:${id}`, gain, value => ({ kind: "gain.keyframe.set", at: id, value })),
      ] };
    }),
  }] : [];
  return { fields, collections };
}

function editGain(operation, { parameters }) {
  if (!Number.isFinite(operation.value) || operation.value < 0) throw new Error("Gain must be finite and nonnegative.");
  if (operation.kind === "gain.set" && parameters.kind === "constant") return { ...parameters, gain: operation.value };
  if (operation.kind === "gain.keyframe.set" && parameters.kind === "keyframes") {
    const keyframes = [...parameters.keyframes];
    const index = keyframes.findIndex(({ at }) => timeKey(at) === operation.at);
    if (index >= 0) {
      keyframes[index] = { ...keyframes[index], gain: operation.value };
      return { ...parameters, keyframes };
    }
  }
  throw new Error("Gain edit does not address a current value.");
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
    "zh-CN": { "catalog.mix-gain.title": "整体增益", "crossfade.title": "音频交叉淡化" },
    en: { "catalog.mix-gain.title": "Mix Gain", "crossfade.title": "Audio Crossfade" },
  } },
  contributions: [
    { kind: "hypit.nle-authoring", value: {
      kind: "hypit.nle-authoring", package: packageName, components: [],
      operators: [{ operator: gainSymbol, editParameters: editGain }],
      transitions: [{ operator: crossfadeSymbol, editParameters: editCrossfade }],
    } },
    { kind: "hypit.nle-inspector-presentation", value: {
      kind: "hypit.nle-inspector-presentation", package: packageName, components: [],
      operators: [{ operator: gainSymbol, title: "增益", project: gainInspector }],
      transitions: [{ operator: crossfadeSymbol, title: "音频交叉淡化", titleMessage: "crossfade.title", project: crossfadeInspector }],
    } },
    { kind: "hypit.nle-render", value: {
      audioProcesses: [{
        symbol: "gain",
        render: (_process, { parameters }) => ({
          controls: parameters.kind === "keyframes" ? ["gain"] : [],
          filter: `{{input:signal}}volume='${gainExpression(parameters)}':eval=frame{{output}}`,
        }),
      }],
      audioTransitions: [{
        symbol: "crossfade",
        render: renderCrossfade,
      }],
    } },
  ],
  catalog: [
    { id: "gain", kind: "hypit.nle-process", title: "Gain", value: {
      medium: "audio", category: "effect", operator: gainSymbol, parameters: { kind: "constant", gain: 1 },
    } },
    { id: "mix-gain", kind: "hypit.nle-adjust", title: "整体增益", titleMessage: "catalog.mix-gain.title", value: {
      medium: "audio", role: "effect", operator: gainSymbol, parameters: { kind: "constant", gain: 0.5 },
      duration: { ticks: "2", timeBase: { numerator: 1, denominator: 1 } },
    } },
    { id: "audio-crossfade", kind: "hypit.nle-transition", title: "音频交叉淡化", titleMessage: "crossfade.title", subcategory: "crossfade", value: {
      medium: "audio", operator: crossfadeSymbol, parameters: { curve: "equal-power" },
      duration: { ticks: "1", timeBase: { numerator: 1, denominator: 3 } },
    } },
  ],
};
