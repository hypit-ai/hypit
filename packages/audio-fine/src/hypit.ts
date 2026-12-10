import { definePack, defineProcess, defineTransition, msg, p } from "@hypit/nle/sdk";
import { audioFineLocalization } from "./localization.js";

const seconds = (value: { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } }): number =>
  (Number(value.ticks) * value.timeBase.numerator) / value.timeBase.denominator;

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

const audioGain = defineProcess({
  id: "gain",
  title: msg("audio.gain.title", "Gain"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    gainDb: p.number({ label: msg("audio.gain.db", "Level"), default: 0, min: -60, max: 24, step: 0.5, unit: "dB", slider: true, animatable: true }),
  },
  presets: [
    { id: "audio-gain", title: msg("audio.gain.title", "Gain"), props: { gainDb: 0 } },
  ],
  render: ({ props, animated }) => {
    if (animated.has("gainDb")) {
      const dbExpr = animated.audioExpression("gainDb", props.gainDb);
      const expr = `(st(0\\,${dbExpr})*0+if(lte(ld(0)\\,-60)\\,0\\,pow(10\\,ld(0)/20)))`;
      return {
        controls: ["time"],
        filter: `{{input:signal}}volume='${expr}':eval=frame{{output}}`,
      };
    }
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
  scopes: ["bus"],
  busInputs: {
    sidechain: { label: msg("audio.duck.sidechain", "Sidechain") },
  },
  processTiming: false,
  props: {
    thresholdDb: p.number({ label: msg("audio.duck.threshold", "Threshold"), default: -32, min: -60, max: 0, step: 1, unit: "dB", slider: true }),
    ratio: p.number({ label: msg("audio.duck.ratio", "Ratio"), default: 8, min: 1, max: 20, step: 0.5, unit: ":1", slider: true }),
    attackMs: p.number({ label: msg("audio.duck.attack", "Attack"), default: 30, min: 1, max: 2000, step: 1, unit: "ms" }),
    releaseMs: p.number({ label: msg("audio.duck.release", "Release"), default: 400, min: 10, max: 9000, step: 10, unit: "ms" }),
  },
  presets: [
    { id: "audio-duck", title: msg("audio.duck.title", "Sidechain Duck") },
  ],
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
  scopes: ["item", "track", "bus"],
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
  duration: thirdSecond,
  props: {
    curve: curveField,
  },
  presets: [
    { id: "audio-crossfade", title: msg("audio.crossfade.title", "Audio Crossfade"), props: { curve: "equal-power" } },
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

const dbToLinear = (db: number): number => 10 ** (db / 20);
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

const audioReverb = defineProcess({
  id: "reverb",
  title: msg("audio.reverb.title", "Reverb"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    size: p.number({ label: msg("audio.reverb.size", "Room size"), default: 45, min: 10, max: 100, step: 1, unit: "%", slider: true }),
    decay: p.number({ label: msg("audio.reverb.decay", "Decay"), default: 45, min: 10, max: 90, step: 1, unit: "%", slider: true }),
    damping: p.number({ label: msg("audio.reverb.damping", "Damping"), default: 6000, min: 1000, max: 16000, step: 250, unit: "Hz", slider: true }),
    mix: p.number({ label: msg("audio.reverb.mix", "Mix"), default: 30, min: 0, max: 100, step: 1, unit: "%", slider: true }),
  },
  presets: [
    { id: "audio-reverb-room", title: msg("audio.reverb.preset.room", "Room Reverb"), props: { size: 35, decay: 38, damping: 7500, mix: 24 } },
    { id: "audio-reverb-hall", title: msg("audio.reverb.preset.hall", "Hall Reverb"), props: { size: 78, decay: 68, damping: 4800, mix: 36 } },
    { id: "audio-reverb-aux", title: msg("audio.reverb.preset.aux", "Aux Reverb (100% Wet)"), props: { size: 62, decay: 58, damping: 5500, mix: 100 } },
  ],
  render: ({ props }) => {
    if (props.mix <= 0) {
      return { controls: [], filter: "{{input:signal}}anull{{output}}" };
    }
    const scale = props.size / 50;
    const preDelay = Math.max(5, Math.round(14 * scale));
    const d1 = Math.max(11, Math.round(29 * scale));
    const d2 = Math.max(19, Math.round(53 * scale));
    const d3 = Math.max(31, Math.round(89 * scale));
    const d4 = Math.max(23, Math.round(41 * scale));
    const d5 = Math.max(37, Math.round(73 * scale));
    const df = clamp(props.decay / 100, 0.1, 0.9);
    const g1 = (0.58 * df).toFixed(3);
    const g2 = (0.42 * df).toFixed(3);
    const g3 = (0.28 * df).toFixed(3);
    const g4 = (0.48 * df).toFixed(3);
    const g5 = (0.31 * df).toFixed(3);
    const wetChain = `adelay=${preDelay}:all=1,aecho=0.75:0.78:${d1}|${d2}|${d3}:${g1}|${g2}|${g3},aecho=0.65:0.72:${d4}|${d5}:${g4}|${g5},lowpass=f=${props.damping}`;
    if (props.mix >= 100) {
      return { controls: [], filter: `{{input:signal}}${wetChain}{{output}}` };
    }
    const wet = (props.mix / 100).toFixed(4);
    const dry = (1 - props.mix / 100).toFixed(4);
    return {
      controls: [],
      filter: `{{input:signal}}asplit=2{{local:dry_in}}{{local:wet_in}};{{local:dry_in}}volume=${dry}{{local:dry}};{{local:wet_in}}${wetChain},volume=${wet}{{local:wet}};{{local:dry}}{{local:wet}}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0{{output}}`,
    };
  },
});

const audioEq = defineProcess({
  id: "eq",
  title: msg("audio.eq.title", "Parametric EQ"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    lowCutHz: p.number({ label: msg("audio.eq.lowCut", "Low cut"), default: 80, min: 20, max: 300, step: 5, unit: "Hz", slider: true }),
    lowGainDb: p.number({ label: msg("audio.eq.lowGain", "Low shelf"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
    midFreqHz: p.number({ label: msg("audio.eq.midFreq", "Mid frequency"), default: 2500, min: 200, max: 8000, step: 50, unit: "Hz", slider: true }),
    midGainDb: p.number({ label: msg("audio.eq.midGain", "Mid gain"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
    midQ: p.number({ label: msg("audio.eq.midQ", "Mid Q"), default: 1.2, min: 0.3, max: 8, step: 0.1, slider: true }),
    highGainDb: p.number({ label: msg("audio.eq.highGain", "High shelf"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
  },
  presets: [
    { id: "audio-eq-vocal", title: msg("audio.eq.preset.vocal", "Vocal Clarity"), props: { lowCutHz: 85, lowGainDb: -1.5, midFreqHz: 3200, midGainDb: 3, midQ: 1.4, highGainDb: 2 } },
    { id: "audio-eq-bgm-pocket", title: msg("audio.eq.preset.bgmPocket", "BGM Vocal Pocket"), props: { lowCutHz: 30, lowGainDb: 0, midFreqHz: 2200, midGainDb: -4.5, midQ: 1, highGainDb: -1 } },
    { id: "audio-eq-warm", title: msg("audio.eq.preset.warm", "Warm Podcast"), props: { lowCutHz: 70, lowGainDb: 2.5, midFreqHz: 450, midGainDb: -2, midQ: 1.5, highGainDb: 1.5 } },
  ],
  render: ({ props }) => {
    const chain: string[] = [];
    if (props.lowCutHz > 20) chain.push(`highpass=f=${props.lowCutHz}`);
    if (props.lowGainDb !== 0) chain.push(`bass=g=${props.lowGainDb}:f=120:t=q:w=0.7`);
    if (props.midGainDb !== 0) chain.push(`equalizer=f=${props.midFreqHz}:t=q:w=${props.midQ}:g=${props.midGainDb}`);
    if (props.highGainDb !== 0) chain.push(`treble=g=${props.highGainDb}:f=6000:t=q:w=0.7`);
    return {
      controls: [],
      filter: `{{input:signal}}${chain.length === 0 ? "anull" : chain.join(",")}{{output}}`,
    };
  },
});

const audioCompressor = defineProcess({
  id: "compressor",
  title: msg("audio.compressor.title", "Compressor"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    thresholdDb: p.number({ label: msg("audio.compressor.threshold", "Threshold"), default: -18, min: -60, max: 0, step: 0.5, unit: "dB", slider: true }),
    ratio: p.number({ label: msg("audio.compressor.ratio", "Ratio"), default: 4, min: 1, max: 20, step: 0.5, unit: ":1", slider: true }),
    attackMs: p.number({ label: msg("audio.compressor.attack", "Attack"), default: 15, min: 1, max: 500, step: 1, unit: "ms", slider: true }),
    releaseMs: p.number({ label: msg("audio.compressor.release", "Release"), default: 200, min: 20, max: 2000, step: 10, unit: "ms", slider: true }),
    makeupDb: p.number({ label: msg("audio.compressor.makeup", "Makeup gain"), default: 3, min: 0, max: 24, step: 0.5, unit: "dB", slider: true }),
    mix: p.number({ label: msg("audio.compressor.mix", "Mix"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
  },
  presets: [
    { id: "audio-compressor-vocal", title: msg("audio.compressor.preset.vocal", "Vocal Compressor"), props: { thresholdDb: -18, ratio: 4, attackMs: 12, releaseMs: 180, makeupDb: 3.5, mix: 100 } },
    { id: "audio-compressor-glue", title: msg("audio.compressor.preset.glue", "Bus Glue"), props: { thresholdDb: -14, ratio: 2.5, attackMs: 25, releaseMs: 240, makeupDb: 1.5, mix: 70 } },
  ],
  render: ({ props }) => {
    const threshold = clamp(dbToLinear(props.thresholdDb), 0.001, 1);
    const makeup = clamp(dbToLinear(props.makeupDb), 1, 64);
    const mix = clamp(props.mix / 100, 0, 1);
    return {
      controls: [],
      filter: `{{input:signal}}acompressor=threshold=${threshold.toFixed(6)}:ratio=${props.ratio}:attack=${props.attackMs}:release=${props.releaseMs}:makeup=${makeup.toFixed(4)}:knee=2.8:mix=${mix.toFixed(4)}{{output}}`,
    };
  },
});

const audioLimiter = defineProcess({
  id: "limiter",
  title: msg("audio.limiter.title", "Limiter"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    inputGainDb: p.number({ label: msg("audio.limiter.inputGain", "Input boost"), default: 0, min: 0, max: 24, step: 0.5, unit: "dB", slider: true }),
    ceilingDb: p.number({ label: msg("audio.limiter.ceiling", "Ceiling"), default: -1, min: -18, max: 0, step: 0.1, unit: "dB", slider: true }),
    attackMs: p.number({ label: msg("audio.limiter.attack", "Attack"), default: 5, min: 0.5, max: 50, step: 0.5, unit: "ms" }),
    releaseMs: p.number({ label: msg("audio.limiter.release", "Release"), default: 50, min: 10, max: 500, step: 5, unit: "ms" }),
  },
  presets: [
    { id: "audio-limiter-master", title: msg("audio.limiter.preset.master", "Master Limiter (-1 dB)"), props: { inputGainDb: 0, ceilingDb: -1, attackMs: 5, releaseMs: 50 } },
    { id: "audio-limiter-loud", title: msg("audio.limiter.preset.loud", "Loudness Boost"), props: { inputGainDb: 6, ceilingDb: -1, attackMs: 4, releaseMs: 80 } },
  ],
  render: ({ props }) => {
    const levelIn = clamp(dbToLinear(props.inputGainDb), 0.015625, 64);
    const limit = clamp(dbToLinear(props.ceilingDb), 0.0625, 1);
    return {
      controls: [],
      filter: `{{input:signal}}alimiter=level_in=${levelIn.toFixed(4)}:limit=${limit.toFixed(6)}:attack=${props.attackMs}:release=${props.releaseMs}:level=false:latency=true{{output}}`,
    };
  },
});

const audioDenoise = defineProcess({
  id: "denoise",
  title: msg("audio.denoise.title", "Denoise"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    reductionDb: p.number({ label: msg("audio.denoise.reduction", "Reduction"), default: 12, min: 0, max: 40, step: 1, unit: "dB", slider: true }),
    noiseFloorDb: p.number({ label: msg("audio.denoise.noiseFloor", "Noise floor"), default: -45, min: -80, max: -20, step: 1, unit: "dB", slider: true }),
    gateThresholdDb: p.number({ label: msg("audio.denoise.gate", "Gate threshold"), default: -80, min: -80, max: -15, step: 1, unit: "dB", slider: true }),
  },
  presets: [
    { id: "audio-denoise-voice", title: msg("audio.denoise.preset.voice", "Voice Denoise"), props: { reductionDb: 14, noiseFloorDb: -45, gateThresholdDb: -80 } },
    { id: "audio-denoise-gate", title: msg("audio.denoise.preset.gate", "Noise Gate"), props: { reductionDb: 10, noiseFloorDb: -48, gateThresholdDb: -42 } },
  ],
  render: ({ props }) => {
    const chain: string[] = [];
    if (props.reductionDb > 0) {
      chain.push(`afftdn=nr=${Math.max(0.01, props.reductionDb)}:nf=${props.noiseFloorDb}`);
    }
    if (props.gateThresholdDb > -80) {
      const gate = clamp(dbToLinear(props.gateThresholdDb), 0.0001, 1);
      chain.push(`agate=threshold=${gate.toFixed(6)}:ratio=4:attack=10:release=140:range=0.05`);
    }
    return {
      controls: [],
      filter: `{{input:signal}}${chain.length === 0 ? "anull" : chain.join(",")}{{output}}`,
    };
  },
});

const audioLoudness = defineProcess({
  id: "loudness",
  title: msg("audio.loudness.title", "Loudness"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    targetLufs: p.number({ label: msg("audio.loudness.target", "Target"), default: -14, min: -30, max: -8, step: 0.5, unit: "LUFS", slider: true }),
    truePeakDb: p.number({ label: msg("audio.loudness.truePeak", "True peak"), default: -1, min: -6, max: -0.1, step: 0.1, unit: "dB", slider: true }),
    lra: p.number({ label: msg("audio.loudness.lra", "Loudness range"), default: 11, min: 1, max: 20, step: 1, unit: "LU" }),
  },
  presets: [
    { id: "audio-loudness-web", title: msg("audio.loudness.preset.web", "Web Loudness (-14 LUFS)"), props: { targetLufs: -14, truePeakDb: -1, lra: 11 } },
    { id: "audio-loudness-broadcast", title: msg("audio.loudness.preset.broadcast", "Broadcast (-23 LUFS)"), props: { targetLufs: -23, truePeakDb: -1, lra: 7 } },
  ],
  render: ({ props }) => ({
    controls: [],
    filter: `{{input:signal}}loudnorm=I=${props.targetLufs}:TP=${props.truePeakDb}:LRA=${props.lra}{{output}}`,
  }),
});

export const hypitPackage = definePack({
  package: "@hypit/audio-fine",
  localization: audioFineLocalization,
  entries: [
    audioGain,
    audioDuck,
    audioFilter,
    audioReverb,
    audioEq,
    audioCompressor,
    audioLimiter,
    audioDenoise,
    audioLoudness,
    audioCrossfade,
  ],
});
