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
      "audio.channelMap.title": "声道映射",
      "audio.channelMap.mode": "路由模式",
      "audio.channelMap.mode.stereo": "正常 (L/R)",
      "audio.channelMap.mode.fillLeft": "左声道铺满双声道",
      "audio.channelMap.mode.fillRight": "右声道铺满双声道",
      "audio.channelMap.mode.mono": "立体声转单声道",
      "audio.channelMap.mode.swap": "左右声道互换",
      "audio.channelMap.invertLeft": "左声道反相",
      "audio.channelMap.invertRight": "右声道反相",
      "audio.channelMap.width": "立体声宽度",
    },
    "zh-TW": {
      "audio.channelMap.title": "聲道映射",
      "audio.channelMap.mode": "路由模式",
      "audio.channelMap.mode.stereo": "正常 (L/R)",
      "audio.channelMap.mode.fillLeft": "左聲道鋪滿雙聲道",
      "audio.channelMap.mode.fillRight": "右聲道鋪滿雙聲道",
      "audio.channelMap.mode.mono": "立體聲轉單聲道",
      "audio.channelMap.mode.swap": "左右聲道互換",
      "audio.channelMap.invertLeft": "左聲道反相",
      "audio.channelMap.invertRight": "右聲道反相",
      "audio.channelMap.width": "立體聲寬度",
    },
    "en": {
      "audio.channelMap.title": "Channel Map",
      "audio.channelMap.mode": "Routing",
      "audio.channelMap.mode.stereo": "Normal (L/R)",
      "audio.channelMap.mode.fillLeft": "Fill Left to Both",
      "audio.channelMap.mode.fillRight": "Fill Right to Both",
      "audio.channelMap.mode.mono": "Stereo to Mono",
      "audio.channelMap.mode.swap": "Swap L/R",
      "audio.channelMap.invertLeft": "Phase invert L",
      "audio.channelMap.invertRight": "Phase invert R",
      "audio.channelMap.width": "Stereo width",
    },
    "ja": {
      "audio.channelMap.title": "チャンネルマップ",
      "audio.channelMap.mode": "ルーティング",
      "audio.channelMap.mode.stereo": "標準 (L/R)",
      "audio.channelMap.mode.fillLeft": "左を左右に複製",
      "audio.channelMap.mode.fillRight": "右を左右に複製",
      "audio.channelMap.mode.mono": "モノラル合成",
      "audio.channelMap.mode.swap": "左右入れ替え",
      "audio.channelMap.invertLeft": "左位相反転",
      "audio.channelMap.invertRight": "右位相反転",
      "audio.channelMap.width": "ステレオ幅",
    },
    "ko": {
      "audio.channelMap.title": "채널 매핑",
      "audio.channelMap.mode": "라우팅",
      "audio.channelMap.mode.stereo": "기본 (L/R)",
      "audio.channelMap.mode.fillLeft": "왼쪽으로 양쪽 채우기",
      "audio.channelMap.mode.fillRight": "오른쪽으로 양쪽 채우기",
      "audio.channelMap.mode.mono": "스테레오→모노",
      "audio.channelMap.mode.swap": "좌우 반전",
      "audio.channelMap.invertLeft": "왼쪽 위상 반전",
      "audio.channelMap.invertRight": "오른쪽 위상 반전",
      "audio.channelMap.width": "스테레오 폭",
    },
    "es": {
      "audio.channelMap.title": "Mapa de canales",
      "audio.channelMap.mode": "Enrutado",
      "audio.channelMap.mode.stereo": "Normal (L/R)",
      "audio.channelMap.mode.fillLeft": "Rellenar con izquierda",
      "audio.channelMap.mode.fillRight": "Rellenar con derecha",
      "audio.channelMap.mode.mono": "Estéreo a mono",
      "audio.channelMap.mode.swap": "Intercambiar L/R",
      "audio.channelMap.invertLeft": "Invertir fase I",
      "audio.channelMap.invertRight": "Invertir fase D",
      "audio.channelMap.width": "Amplitud estéreo",
    },
    "fr": {
      "audio.channelMap.title": "Routage canaux",
      "audio.channelMap.mode": "Mode",
      "audio.channelMap.mode.stereo": "Normal (G/D)",
      "audio.channelMap.mode.fillLeft": "Copier gauche sur G/D",
      "audio.channelMap.mode.fillRight": "Copier droite sur G/D",
      "audio.channelMap.mode.mono": "Stéréo vers mono",
      "audio.channelMap.mode.swap": "Inverser G/D",
      "audio.channelMap.invertLeft": "Inverser phase G",
      "audio.channelMap.invertRight": "Inverser phase D",
      "audio.channelMap.width": "Largeur stéréo",
    },
    "de": {
      "audio.channelMap.title": "Kanal-Mapping",
      "audio.channelMap.mode": "Routing",
      "audio.channelMap.mode.stereo": "Normal (L/R)",
      "audio.channelMap.mode.fillLeft": "Links auf beide",
      "audio.channelMap.mode.fillRight": "Rechts auf beide",
      "audio.channelMap.mode.mono": "Stereo zu Mono",
      "audio.channelMap.mode.swap": "L/R tauschen",
      "audio.channelMap.invertLeft": "Phase L invertieren",
      "audio.channelMap.invertRight": "Phase R invertieren",
      "audio.channelMap.width": "Stereobreite",
    },
    "pt": {
      "audio.channelMap.title": "Mapa de canais",
      "audio.channelMap.mode": "Roteamento",
      "audio.channelMap.mode.stereo": "Normal (E/D)",
      "audio.channelMap.mode.fillLeft": "Copiar esquerdo para ambos",
      "audio.channelMap.mode.fillRight": "Copiar direito para ambos",
      "audio.channelMap.mode.mono": "Estéreo para mono",
      "audio.channelMap.mode.swap": "Trocar E/D",
      "audio.channelMap.invertLeft": "Inverter fase E",
      "audio.channelMap.invertRight": "Inverter fase D",
      "audio.channelMap.width": "Largura estéreo",
    }
  }
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

const channelMapModeValue: Readonly<Record<string, string>> = {
  stereo: "lr>lr",
  "fill-left": "lr>ll",
  "fill-right": "lr>rr",
  mono: "lr>l+r",
  swap: "lr>rl",
};

export default defineProcess({
  title: msg("audio.channelMap.title", "Channel Map"),
  localization,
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
