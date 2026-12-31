import {
  defineProcess,
  msg,
  p,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "audio.filter.title": "频率滤波",
      "audio.filter.mode": "类型",
      "audio.filter.mode.highpass": "低切",
      "audio.filter.mode.lowpass": "高切",
      "audio.filter.mode.bandpass": "带通",
      "audio.filter.frequency": "频率",
      "audio.filter.width": "带宽",
    },
    "zh-TW": {
      "audio.filter.title": "頻率濾波",
      "audio.filter.mode": "類型",
      "audio.filter.mode.highpass": "低切",
      "audio.filter.mode.lowpass": "高切",
      "audio.filter.mode.bandpass": "帶通",
      "audio.filter.frequency": "頻率",
      "audio.filter.width": "頻寬",
    },
    "en": {
      "audio.filter.title": "Tone Filter",
      "audio.filter.mode": "Mode",
      "audio.filter.mode.highpass": "Low cut",
      "audio.filter.mode.lowpass": "High cut",
      "audio.filter.mode.bandpass": "Bandpass",
      "audio.filter.frequency": "Frequency",
      "audio.filter.width": "Bandwidth",
    },
    "ja": {
      "audio.filter.title": "トーンフィルター",
      "audio.filter.mode": "モード",
      "audio.filter.mode.highpass": "ローカット",
      "audio.filter.mode.lowpass": "ハイカット",
      "audio.filter.mode.bandpass": "バンドパス",
      "audio.filter.frequency": "周波数",
      "audio.filter.width": "帯域幅",
    },
    "ko": {
      "audio.filter.title": "톤 필터",
      "audio.filter.mode": "모드",
      "audio.filter.mode.highpass": "로우 컷",
      "audio.filter.mode.lowpass": "하이 컷",
      "audio.filter.mode.bandpass": "밴드패스",
      "audio.filter.frequency": "주파수",
      "audio.filter.width": "대역폭",
    },
    "es": {
      "audio.filter.title": "Filtro de tono",
      "audio.filter.mode": "Modo",
      "audio.filter.mode.highpass": "Corte graves",
      "audio.filter.mode.lowpass": "Corte agudos",
      "audio.filter.mode.bandpass": "Paso banda",
      "audio.filter.frequency": "Frecuencia",
      "audio.filter.width": "Ancho de banda",
    },
    "fr": {
      "audio.filter.title": "Filtre tonal",
      "audio.filter.mode": "Mode",
      "audio.filter.mode.highpass": "Coupe-bas",
      "audio.filter.mode.lowpass": "Coupe-haut",
      "audio.filter.mode.bandpass": "Passe-bande",
      "audio.filter.frequency": "Fréquence",
      "audio.filter.width": "Largeur de bande",
    },
    "de": {
      "audio.filter.title": "Klangfilter",
      "audio.filter.mode": "Modus",
      "audio.filter.mode.highpass": "Tiefensperre",
      "audio.filter.mode.lowpass": "Höhensperre",
      "audio.filter.mode.bandpass": "Bandpass",
      "audio.filter.frequency": "Frequenz",
      "audio.filter.width": "Bandbreite",
    },
    "pt": {
      "audio.filter.title": "Filtro de tom",
      "audio.filter.mode": "Modo",
      "audio.filter.mode.highpass": "Corte graves",
      "audio.filter.mode.lowpass": "Corte agudos",
      "audio.filter.mode.bandpass": "Passa-banda",
      "audio.filter.frequency": "Frequência",
      "audio.filter.width": "Largura de banda",
    }
  }
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export default defineProcess({
  title: msg("audio.filter.title", "Tone Filter"),
  localization,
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
