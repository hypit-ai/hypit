import { definePack, defineProcess, defineTransition, msg, p } from "@hypit/nle/sdk";
import { audioFineLocalization } from "./localization.js";

const seconds = (value: { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } }): number =>
  (Number(value.ticks) * value.timeBase.numerator) / value.timeBase.denominator;

const halfSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 2 } } as const;
const thirdSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 3 } } as const;

const curveField = p.select({
  label: msg("common.curve", "Curve"),
  default: "equal-power",
  display: "segments",
  options: [
    { value: "equal-power", label: msg("common.curve.equalPower", "Equal power") },
    { value: "linear", label: msg("common.curve.linear", "Linear") },
  ],
});

const audioFade = defineProcess({
  id: "fade",
  title: msg("audio.fade.title", "Audio Fade"),
  medium: "audio",
  category: "animation",
  props: {
    from: p.number({ label: msg("common.from", "Start"), default: 0, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    to: p.number({ label: msg("common.to", "End"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    curve: curveField,
  },
  presets: [
    {
      id: "audio-fade-in",
      title: msg("audio.fade.preset.in", "Fade in"),
      subcategory: "entrance",
      timing: { edge: "start", duration: halfSecond, controlDuration: halfSecond },
      props: { from: 0, to: 100, curve: "equal-power" },
    },
    {
      id: "audio-fade-out",
      title: msg("audio.fade.preset.out", "Fade out"),
      subcategory: "exit",
      timing: { edge: "end", duration: halfSecond, controlDuration: halfSecond },
      props: { from: 100, to: 0, curve: "equal-power" },
    },
  ],
  render: ({ props, controlDuration }) => {
    const duration = Math.max(1e-6, seconds(controlDuration));
    const progress = `clip({{control:control}}/${duration}\\,0\\,1)`;
    const fromGain = props.from / 100;
    const toGain = props.to / 100;
    let expr: string;
    if (props.curve === "equal-power") {
      expr = toGain >= fromGain
        ? `(${fromGain}+(${toGain - fromGain})*sin(${progress}*PI/2))`
        : `(${toGain}+(${fromGain - toGain})*cos(${progress}*PI/2))`;
    } else {
      expr = `(${fromGain}+(${toGain - fromGain})*${progress})`;
    }
    return {
      controls: ["control"],
      filter: `{{input:signal}}volume='${expr}':eval=frame{{output}}`,
    };
  },
});

const audioGain = defineProcess({
  id: "gain",
  title: msg("audio.gain.title", "Gain"),
  medium: "audio",
  category: "style",
  processTiming: false,
  props: {
    gainDb: p.number({ label: msg("audio.gain.db", "Level"), default: 0, min: -60, max: 24, step: 0.5, unit: "dB", slider: true }),
  },
  presets: [
    { id: "audio-gain", title: msg("audio.gain.title", "Gain"), props: { gainDb: 0 } },
  ],
  render: ({ props }) => {
    const linear = props.gainDb <= -60 ? 0 : 10 ** (props.gainDb / 20);
    return {
      controls: [],
      filter: `{{input:signal}}volume=${linear.toFixed(6)}{{output}}`,
    };
  },
});

const audioDuck = defineProcess({
  id: "duck",
  title: msg("audio.duck.title", "Sidechain Duck"),
  medium: "audio",
  category: "style",
  processTiming: false,
  props: {
    thresholdDb: p.number({ label: msg("audio.duck.threshold", "Threshold"), default: -32, min: -60, max: 0, step: 1, unit: "dB", slider: true }),
    ratio: p.number({ label: msg("audio.duck.ratio", "Ratio"), default: 8, min: 1, max: 20, step: 0.5, unit: ":1", slider: true }),
    attackMs: p.number({ label: msg("audio.duck.attack", "Attack"), default: 30, min: 1, max: 2000, step: 1, unit: "ms" }),
    releaseMs: p.number({ label: msg("audio.duck.release", "Release"), default: 400, min: 10, max: 9000, step: 10, unit: "ms" }),
  },
  presets: [],
  render: ({ props }) => {
    const threshold = 10 ** (props.thresholdDb / 20);
    return {
      controls: [],
      filter: `{{input:sidechain}}apad{{local:key}};{{input:signal}}{{local:key}}sidechaincompress=threshold=${threshold.toFixed(6)}:ratio=${props.ratio}:attack=${props.attackMs}:release=${props.releaseMs}{{output}}`,
    };
  },
});

const audioFilter = defineProcess({
  id: "filter",
  title: msg("audio.filter.title", "Tone Filter"),
  medium: "audio",
  category: "style",
  processTiming: false,
  props: {
    mode: p.select({
      label: msg("audio.filter.mode", "Mode"),
      default: "highpass",
      display: "segments",
      options: [
        { value: "highpass", label: msg("audio.filter.mode.highpass", "Low cut") },
        { value: "lowpass", label: msg("audio.filter.mode.lowpass", "High cut") },
        { value: "bandpass", label: msg("audio.filter.mode.bandpass", "Bandpass") },
      ],
    }),
    frequency: p.number({ label: msg("audio.filter.frequency", "Frequency"), default: 120, min: 20, max: 18000, step: 10, unit: "Hz", slider: true }),
    width: p.number({ label: msg("audio.filter.width", "Bandwidth"), default: 1200, min: 50, max: 10000, step: 50, unit: "Hz" }),
  },
  presets: [
    { id: "audio-highpass", title: msg("audio.filter.preset.highpass", "Low cut"), props: { mode: "highpass", frequency: 120, width: 1200 } },
    { id: "audio-lowpass", title: msg("audio.filter.preset.lowpass", "Muffled"), props: { mode: "lowpass", frequency: 1200, width: 1200 } },
    { id: "audio-telephone", title: msg("audio.filter.preset.telephone", "Telephone"), props: { mode: "bandpass", frequency: 1400, width: 1800 } },
  ],
  render: ({ props }) => {
    if (props.mode === "lowpass") {
      return { controls: [], filter: `{{input:signal}}lowpass=f=${props.frequency}{{output}}` };
    }
    if (props.mode === "bandpass") {
      return { controls: [], filter: `{{input:signal}}bandpass=f=${props.frequency}:width_type=h:w=${props.width}{{output}}` };
    }
    return { controls: [], filter: `{{input:signal}}highpass=f=${props.frequency}{{output}}` };
  },
});

const audioCrossfade = defineTransition({
  id: "crossfade",
  title: msg("audio.crossfade.title", "Audio Crossfade"),
  medium: "audio",
  subcategory: "crossfade",
  duration: thirdSecond,
  props: {
    curve: curveField,
  },
  presets: [
    { id: "audio-crossfade", title: msg("audio.crossfade.title", "Audio Crossfade"), subcategory: "crossfade", props: { curve: "equal-power" } },
  ],
  render: ({ props, domain }) => {
    const duration = Math.max(1e-6, seconds(domain.duration));
    const progress = `clip({{control:progress}}/${duration}\\,0\\,1)`;
    const outGain = props.curve === "equal-power" ? `cos(${progress}*PI/2)` : `(1-${progress})`;
    const inGain = props.curve === "equal-power" ? `sin(${progress}*PI/2)` : progress;
    return {
      controls: ["progress"],
      filter: `{{input:outgoing}}volume='${outGain}':eval=frame{{local:out}};{{input:incoming}}volume='${inGain}':eval=frame{{local:in}};{{local:out}}{{local:in}}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0{{output}}`,
    };
  },
});

export const hypitPackage = definePack({
  package: "@hypit/audio-fine",
  localization: audioFineLocalization,
  entries: [audioFade, audioGain, audioDuck, audioFilter, audioCrossfade],
});
