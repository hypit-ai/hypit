import { definePackage, defineProcess, msg, p } from "@hypit/nle/sdk";
import { audioFineLocalization } from "./localization.js";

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
      staticGain: linear,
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
        { value: "highpass", label: msg("audio.filter.mode.highpass", "Low cut"), icon: { path: "M3 18 L9 10 Q11 7 14 7 H21" } },
        { value: "lowpass", label: msg("audio.filter.mode.lowpass", "High cut"), icon: { path: "M3 7 H10 Q13 7 15 10 L21 18" } },
        { value: "bandpass", label: msg("audio.filter.mode.bandpass", "Bandpass"), icon: { path: "M3 18 L8 10 Q12 4 16 10 L21 18" } },
      ],
    }),
    frequency: p.number({ label: msg("audio.filter.frequency", "Frequency"), default: 120, min: 20, max: 18000, step: 10, unit: "Hz", slider: true, animatable: true }),
    width: p.number({ label: msg("audio.filter.width", "Bandwidth"), default: 1200, min: 50, max: 10000, step: 50, unit: "Hz", animatable: true }),
  },
  presets: [
    { id: "audio-highpass", title: msg("audio.filter.preset.highpass", "Low cut"), props: { mode: "highpass", frequency: 120, width: 1200 } },
    { id: "audio-lowpass", title: msg("audio.filter.preset.lowpass", "Muffled"), props: { mode: "lowpass", frequency: 1200, width: 1200 } },
    { id: "audio-telephone", title: msg("audio.filter.preset.telephone", "Telephone"), props: { mode: "bandpass", frequency: 1400, width: 1800 } },
  ],
  render: ({ props, animated }) => {
    const fInit = clamp(props.frequency, 20, 18000);
    const wInit = clamp(props.width, 50, 10000);
    const animFreq = animated.has("frequency");
    const animWidth = props.mode === "bandpass" && animated.has("width");
    if (animFreq || animWidth) {
      const cmds: string[] = [];
      if (animFreq) {
        const fExpr = animated.audioExpression("frequency", fInit, { target: "sendcmd" });
        cmds.push(`0-1000000 [expr] ${props.mode}@{{instance}} f clip(${fExpr}\\\\,20\\\\,18000)`);
      }
      if (animWidth) {
        const wExpr = animated.audioExpression("width", wInit, { target: "sendcmd" });
        cmds.push(`0-1000000 [expr] bandpass@{{instance}} w clip(${wExpr}\\\\,50\\\\,10000)`);
      }
      const baseFilter = props.mode === "bandpass"
        ? `bandpass@{{instance}}=f=${fInit}:width_type=h:w=${wInit}`
        : `${props.mode}@{{instance}}=f=${fInit}`;
      return {
        controls: ["time"],
        filter: `{{input:signal}}asendcmd=c='${cmds.join(";")}',${baseFilter}{{output}}`,
      };
    }
    if (props.mode === "lowpass") {
      return { controls: [], filter: `{{input:signal}}lowpass=f=${fInit}{{output}}` };
    }
    if (props.mode === "bandpass") {
      return { controls: [], filter: `{{input:signal}}bandpass=f=${fInit}:width_type=h:w=${wInit}{{output}}` };
    }
    return { controls: [], filter: `{{input:signal}}highpass=f=${fInit}{{output}}` };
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
    mix: p.number({ label: msg("audio.reverb.mix", "Mix"), default: 30, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
  },
  presets: [
    { id: "audio-reverb-room", title: msg("audio.reverb.preset.room", "Room Reverb"), props: { size: 35, decay: 38, damping: 7500, mix: 24 } },
    { id: "audio-reverb-hall", title: msg("audio.reverb.preset.hall", "Hall Reverb"), props: { size: 78, decay: 68, damping: 4800, mix: 36 } },
    { id: "audio-reverb-aux", title: msg("audio.reverb.preset.aux", "Aux Reverb (100% Wet)"), props: { size: 62, decay: 58, damping: 5500, mix: 100 } },
  ],
  render: ({ props, animated }) => {
    const animMix = animated.has("mix");
    if (!animMix && props.mix <= 0) {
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
    if (animMix) {
      const mixExpr = animated.audioExpression("mix", props.mix);
      const wetExpr = `clip((${mixExpr})/100\\,0\\,1)`;
      const dryExpr = `(1-clip((${mixExpr})/100\\,0\\,1))`;
      return {
        controls: ["time"],
        filter: `{{input:signal}}asplit=2{{local:dry_in}}{{local:wet_in}};{{local:dry_in}}volume='${dryExpr}':eval=frame{{local:dry}};{{local:wet_in}}${wetChain},volume='${wetExpr}':eval=frame{{local:wet}};{{local:dry}}{{local:wet}}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0{{output}}`,
      };
    }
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
    eq: p.group({
      label: msg("audio.eq.title", "Parametric EQ"),
      shared: true,
      flat: true,
      fields: {
        lowCutHz: p.number({ label: msg("audio.eq.lowCut", "Low cut"), default: 80, min: 20, max: 300, step: 5, unit: "Hz", slider: true }),
        lowGainDb: p.number({ label: msg("audio.eq.lowGain", "Low shelf"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
        midFreqHz: p.number({ label: msg("audio.eq.midFreq", "Mid frequency"), default: 2500, min: 200, max: 8000, step: 50, unit: "Hz", slider: true }),
        midGainDb: p.number({ label: msg("audio.eq.midGain", "Mid gain"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
        midQ: p.number({ label: msg("audio.eq.midQ", "Mid Q"), default: 1.2, min: 0.3, max: 8, step: 0.1, slider: true }),
        highGainDb: p.number({ label: msg("audio.eq.highGain", "High shelf"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
      },
    }),
  },
  presets: [
    { id: "audio-eq-vocal", title: msg("audio.eq.preset.vocal", "Vocal Clarity"), props: { eq: { lowCutHz: 85, lowGainDb: -1.5, midFreqHz: 3200, midGainDb: 3, midQ: 1.4, highGainDb: 2 } } },
    { id: "audio-eq-bgm-pocket", title: msg("audio.eq.preset.bgmPocket", "BGM Vocal Pocket"), props: { eq: { lowCutHz: 30, lowGainDb: 0, midFreqHz: 2200, midGainDb: -4.5, midQ: 1, highGainDb: -1 } } },
    { id: "audio-eq-warm", title: msg("audio.eq.preset.warm", "Warm Podcast"), props: { eq: { lowCutHz: 70, lowGainDb: 2.5, midFreqHz: 450, midGainDb: -2, midQ: 1.5, highGainDb: 1.5 } } },
  ],
  render: ({ props }) => {
    const { eq } = props;
    const chain: string[] = [];
    if (eq.lowCutHz > 20) chain.push(`highpass=f=${eq.lowCutHz}`);
    if (eq.lowGainDb !== 0) chain.push(`bass=g=${eq.lowGainDb}:f=120:t=q:w=0.7`);
    if (eq.midGainDb !== 0) chain.push(`equalizer=f=${eq.midFreqHz}:t=q:w=${eq.midQ}:g=${eq.midGainDb}`);
    if (eq.highGainDb !== 0) chain.push(`treble=g=${eq.highGainDb}:f=6000:t=q:w=0.7`);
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
    compressor: p.group({
      label: msg("audio.compressor.title", "Compressor"),
      shared: true,
      flat: true,
      fields: {
        thresholdDb: p.number({ label: msg("audio.compressor.threshold", "Threshold"), default: -18, min: -60, max: 0, step: 0.5, unit: "dB", slider: true }),
        ratio: p.number({ label: msg("audio.compressor.ratio", "Ratio"), default: 4, min: 1, max: 20, step: 0.5, unit: ":1", slider: true }),
        attackMs: p.number({ label: msg("audio.compressor.attack", "Attack"), default: 15, min: 1, max: 500, step: 1, unit: "ms", slider: true }),
        releaseMs: p.number({ label: msg("audio.compressor.release", "Release"), default: 200, min: 20, max: 2000, step: 10, unit: "ms", slider: true }),
        makeupDb: p.number({ label: msg("audio.compressor.makeup", "Makeup gain"), default: 3, min: 0, max: 24, step: 0.5, unit: "dB", slider: true }),
        mix: p.number({ label: msg("audio.compressor.mix", "Mix"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
      },
    }),
  },
  presets: [
    { id: "audio-compressor-vocal", title: msg("audio.compressor.preset.vocal", "Vocal Compressor"), props: { compressor: { thresholdDb: -18, ratio: 4, attackMs: 12, releaseMs: 180, makeupDb: 3.5, mix: 100 } } },
    { id: "audio-compressor-glue", title: msg("audio.compressor.preset.glue", "Bus Glue"), props: { compressor: { thresholdDb: -14, ratio: 2.5, attackMs: 25, releaseMs: 240, makeupDb: 1.5, mix: 70 } } },
  ],
  render: ({ props }) => {
    const { compressor } = props;
    const threshold = clamp(dbToLinear(compressor.thresholdDb), 0.001, 1);
    const makeup = clamp(dbToLinear(compressor.makeupDb), 1, 64);
    const mix = clamp(compressor.mix / 100, 0, 1);
    return {
      controls: [],
      filter: `{{input:signal}}acompressor=threshold=${threshold.toFixed(6)}:ratio=${compressor.ratio}:attack=${compressor.attackMs}:release=${compressor.releaseMs}:makeup=${makeup.toFixed(4)}:knee=2.8:mix=${mix.toFixed(4)}{{output}}`,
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
    targetLufs: p.number({ label: msg("audio.loudness.target", "Target"), default: -14, min: -30, max: -8, step: 0.5, slider: true }),
    truePeakDb: p.number({ label: msg("audio.loudness.truePeak", "True peak"), default: -1, min: -6, max: -0.1, step: 0.1, unit: "dB", slider: true }),
    lra: p.number({ label: msg("audio.loudness.lra", "Loudness range"), default: 11, min: 1, max: 20, step: 1 }),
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

const channelMapModeValue: Readonly<Record<string, string>> = {
  stereo: "lr>lr",
  "fill-left": "lr>ll",
  "fill-right": "lr>rr",
  mono: "lr>l+r",
  swap: "lr>rl",
};

const audioChannelMap = defineProcess({
  id: "channel-map",
  title: msg("audio.channelMap.title", "Channel Map"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    mode: p.select({
      label: msg("audio.channelMap.mode", "Routing"),
      default: "stereo",
      options: [
        { value: "stereo", label: msg("audio.channelMap.mode.stereo", "Normal (L/R)") },
        { value: "fill-left", label: msg("audio.channelMap.mode.fillLeft", "Fill Left to Both") },
        { value: "fill-right", label: msg("audio.channelMap.mode.fillRight", "Fill Right to Both") },
        { value: "mono", label: msg("audio.channelMap.mode.mono", "Stereo to Mono") },
        { value: "swap", label: msg("audio.channelMap.mode.swap", "Swap L/R") },
      ],
    }),
    invertLeft: p.boolean({ label: msg("audio.channelMap.invertLeft", "Phase invert L"), default: false }),
    invertRight: p.boolean({ label: msg("audio.channelMap.invertRight", "Phase invert R"), default: false }),
    width: p.number({ label: msg("audio.channelMap.width", "Stereo width"), default: 100, min: 0, max: 200, step: 5, unit: "%", slider: true, animatable: true }),
  },
  presets: [
    { id: "audio-channel-fill-left", title: msg("audio.channelMap.preset.fillLeft", "Fill Left to Both"), props: { mode: "fill-left", invertLeft: false, invertRight: false, width: 100 } },
    { id: "audio-channel-fill-right", title: msg("audio.channelMap.preset.fillRight", "Fill Right to Both"), props: { mode: "fill-right", invertLeft: false, invertRight: false, width: 100 } },
    { id: "audio-channel-mono", title: msg("audio.channelMap.preset.mono", "Mono Sum"), props: { mode: "mono", invertLeft: false, invertRight: false, width: 100 } },
    { id: "audio-channel-swap", title: msg("audio.channelMap.preset.swap", "Swap L/R"), props: { mode: "swap", invertLeft: false, invertRight: false, width: 100 } },
    { id: "audio-channel-wide", title: msg("audio.channelMap.preset.wide", "Wide Stereo"), props: { mode: "stereo", invertLeft: false, invertRight: false, width: 150 } },
  ],
  render: ({ props, animated }) => {
    const animWidth = animated.has("width");
    if (!animWidth && props.mode === "stereo" && !props.invertLeft && !props.invertRight && props.width === 100) {
      return { controls: [], filter: "{{input:signal}}anull{{output}}" };
    }
    const mode = channelMapModeValue[props.mode] ?? "lr>lr";
    const phasel = props.invertLeft ? 1 : 0;
    const phaser = props.invertRight ? 1 : 0;
    const baseInit = clamp(props.width / 100 - 1, -1, 1);
    if (animWidth) {
      const wExpr = animated.audioExpression("width", props.width, { target: "sendcmd" });
      const cmd = `0-1000000 [expr] stereotools@{{instance}} base clip((${wExpr})/100-1\\\\,-1\\\\,1)`;
      return {
        controls: ["time"],
        filter: `{{input:signal}}aformat=channel_layouts=stereo,asendcmd=c='${cmd}',stereotools@{{instance}}=mode=${mode}:phasel=${phasel}:phaser=${phaser}:base=${baseInit.toFixed(4)}{{output}}`,
      };
    }
    return {
      controls: [],
      filter: `{{input:signal}}aformat=channel_layouts=stereo,stereotools=mode=${mode}:phasel=${phasel}:phaser=${phaser}:base=${baseInit.toFixed(4)}{{output}}`,
    };
  },
});

const audioDeesser = defineProcess({
  id: "deesser",
  title: msg("audio.deesser.title", "De-esser"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    intensity: p.number({ label: msg("audio.deesser.intensity", "Intensity"), default: 50, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    maxReduction: p.number({ label: msg("audio.deesser.maxReduction", "Max reduction"), default: 50, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    frequency: p.number({ label: msg("audio.deesser.frequency", "Band focus"), default: 50, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    listenSibilance: p.boolean({ label: msg("audio.deesser.listen", "Listen sibilance"), default: false }),
  },
  presets: [
    { id: "audio-deesser-gentle", title: msg("audio.deesser.preset.gentle", "Gentle Vocal De-ess"), props: { intensity: 40, maxReduction: 45, frequency: 50, listenSibilance: false } },
    { id: "audio-deesser-strong", title: msg("audio.deesser.preset.strong", "Strong Sibilance Cut"), props: { intensity: 75, maxReduction: 75, frequency: 55, listenSibilance: false } },
  ],
  render: ({ props }) => {
    if (props.intensity <= 0 && !props.listenSibilance) {
      return { controls: [], filter: "{{input:signal}}anull{{output}}" };
    }
    const i = clamp(props.intensity / 100, 0, 1).toFixed(4);
    const m = clamp(props.maxReduction / 100, 0, 1).toFixed(4);
    const f = clamp(props.frequency / 100, 0, 1).toFixed(4);
    const s = props.listenSibilance ? "e" : "o";
    return {
      controls: [],
      filter: `{{input:signal}}deesser=i=${i}:m=${m}:f=${f}:s=${s}{{output}}`,
    };
  },
});

const audioDelay = defineProcess({
  id: "delay",
  title: msg("audio.delay.title", "Delay"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    timeMs: p.number({ label: msg("audio.delay.time", "Delay time"), default: 250, min: 20, max: 2000, step: 10, unit: "ms", slider: true }),
    feedback: p.number({ label: msg("audio.delay.feedback", "Feedback"), default: 35, min: 0, max: 85, step: 1, unit: "%", slider: true }),
    dampingHz: p.number({ label: msg("audio.delay.damping", "Tone damping"), default: 5500, min: 800, max: 16000, step: 100, unit: "Hz", slider: true }),
    pingPong: p.boolean({ label: msg("audio.delay.pingPong", "Ping-pong stereo"), default: false }),
    mix: p.number({ label: msg("audio.delay.mix", "Mix"), default: 25, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
  },
  presets: [
    { id: "audio-delay-slapback", title: msg("audio.delay.preset.slapback", "Slapback (110 ms)"), props: { timeMs: 110, feedback: 15, dampingHz: 6000, pingPong: false, mix: 24 } },
    { id: "audio-delay-echo", title: msg("audio.delay.preset.echo", "Echo (250 ms)"), props: { timeMs: 250, feedback: 40, dampingHz: 5000, pingPong: false, mix: 28 } },
    { id: "audio-delay-pingpong", title: msg("audio.delay.preset.pingPong", "Ping-Pong (320 ms)"), props: { timeMs: 320, feedback: 45, dampingHz: 4800, pingPong: true, mix: 30 } },
  ],
  render: ({ props, animated }) => {
    const animMix = animated.has("mix");
    if (!animMix && props.mix <= 0) {
      return { controls: [], filter: "{{input:signal}}anull{{output}}" };
    }
    const timeMs = Math.round(clamp(props.timeMs, 20, 2000));
    const fb = clamp(props.feedback / 100, 0, 0.85);
    const damping = clamp(props.dampingHz, 800, 16000);
    const wetStages: string[] = [];
    if (props.pingPong) {
      // Mono-sum then alternate L (1T, 3T, 5T...) and R (2T, 4T, 6T...) with exact geometric decay.
      const rightHalf = (Math.max(0.05, fb) * 0.5).toFixed(4);
      wetStages.push(`aformat=channel_layouts=stereo`, `pan=stereo|c0=0.5*c0+0.5*c1|c1=${rightHalf}*c0+${rightHalf}*c1`);
      wetStages.push(`adelay=${timeMs}|${timeMs * 2}`);
      const delays: number[] = [];
      const decays: string[] = [];
      let gain = fb * fb;
      for (let step = 1; step <= 4 && gain >= 0.02; step += 1) {
        delays.push(timeMs * 2 * step);
        decays.push(gain.toFixed(4));
        gain *= fb * fb;
      }
      if (delays.length > 0) {
        wetStages.push(`aecho=1.0:1.0:${delays.join("|")}:${decays.join("|")}`);
      }
    } else {
      wetStages.push(`adelay=${timeMs}:all=1`);
      const delays: number[] = [];
      const decays: string[] = [];
      let gain = fb;
      for (let step = 1; step <= 6 && gain >= 0.02; step += 1) {
        delays.push(timeMs * step);
        decays.push(gain.toFixed(4));
        gain *= fb;
      }
      if (delays.length > 0) {
        wetStages.push(`aecho=1.0:1.0:${delays.join("|")}:${decays.join("|")}`);
      }
    }
    if (damping < 16000) wetStages.push(`lowpass=f=${damping}`);
    const wetChain = wetStages.join(",");
    if (animMix) {
      const mixExpr = animated.audioExpression("mix", props.mix);
      const wetExpr = `clip((${mixExpr})/100\\,0\\,1)`;
      const dryExpr = `(1-clip((${mixExpr})/100\\,0\\,1))`;
      return {
        controls: ["time"],
        filter: `{{input:signal}}asplit=2{{local:dry_in}}{{local:wet_in}};{{local:dry_in}}volume='${dryExpr}':eval=frame{{local:dry}};{{local:wet_in}}${wetChain},volume='${wetExpr}':eval=frame{{local:wet}};{{local:dry}}{{local:wet}}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0{{output}}`,
      };
    }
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

function atempoExpressionChain(targetExpr: string, approxFactor: number): string {
  const filters: string[] = [];
  let remaining = approxFactor;
  let scale = 1;
  while (remaining > 2) {
    filters.push("atempo=2");
    remaining /= 2;
    scale *= 0.5;
  }
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
    scale *= 2;
  }
  const expr = scale === 1 ? targetExpr : `(${targetExpr})*${scale}`;
  filters.push(`atempo=${expr}`);
  return filters.join(",");
}

const audioPitch = defineProcess({
  id: "pitch",
  title: msg("audio.pitch.title", "Pitch Shift"),
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
    semitones: p.number({ label: msg("audio.pitch.semitones", "Semitones"), default: 0, min: -12, max: 12, step: 0.5, slider: true }),
    cents: p.number({ label: msg("audio.pitch.cents", "Fine tune"), default: 0, min: -50, max: 50, step: 1, slider: true }),
  },
  presets: [
    { id: "audio-pitch-deep", title: msg("audio.pitch.preset.deep", "Deep Voice (-4 st)"), props: { semitones: -4, cents: 0 } },
    { id: "audio-pitch-bright", title: msg("audio.pitch.preset.bright", "Bright Voice (+3 st)"), props: { semitones: 3, cents: 0 } },
    { id: "audio-pitch-octave-down", title: msg("audio.pitch.preset.octaveDown", "Octave Down (-12 st)"), props: { semitones: -12, cents: 0 } },
    { id: "audio-pitch-octave-up", title: msg("audio.pitch.preset.octaveUp", "Octave Up (+12 st)"), props: { semitones: 12, cents: 0 } },
  ],
  render: ({ props }) => {
    const totalSemitones = clamp(props.semitones + props.cents / 100, -12.5, 12.5);
    if (Math.abs(totalSemitones) < 1e-4) {
      return { controls: [], filter: "{{input:signal}}anull{{output}}" };
    }
    const ratio = 2 ** (totalSemitones / 12);
    const rateExpr = `round({{sampleRate}}*${ratio.toFixed(8)})`;
    const tempoExpr = `{{sampleRate}}/${rateExpr}`;
    return {
      controls: [],
      filter: `{{input:signal}}asetrate=${rateExpr},aresample={{sampleRate}}:first_pts=0,${atempoExpressionChain(tempoExpr, 1 / ratio)},asetpts=PTS-STARTPTS{{output}}`,
    };
  },
});

export const hypitPackage = definePackage({
  package: "@hypit.audio/audio-fine",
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
    audioChannelMap,
    audioDeesser,
    audioDelay,
    audioPitch,
  ],
});
