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
      "common.opacity": "不透明度",
      "mask.feather": "羽化",
      "mask.invert": "反转",
      "mediaMatte.title": "媒体通道遮罩",
      "mediaMatte.matte": "遮罩素材",
      "mediaMatte.channel": "通道",
      "mediaMatte.channel.alpha": "透明通道",
      "mediaMatte.channel.luma": "亮度通道"
    },
    "zh-TW": {
      "common.opacity": "不透明度",
      "mask.feather": "羽化",
      "mask.invert": "反轉",
      "mediaMatte.title": "媒體通道遮罩",
      "mediaMatte.matte": "遮罩素材",
      "mediaMatte.channel": "通道",
      "mediaMatte.channel.alpha": "透明通道",
      "mediaMatte.channel.luma": "亮度通道"
    },
    "en": {
      "common.opacity": "Opacity",
      "mask.feather": "Feather",
      "mask.invert": "Invert",
      "mediaMatte.title": "Media Matte",
      "mediaMatte.matte": "Matte",
      "mediaMatte.channel": "Channel",
      "mediaMatte.channel.alpha": "Alpha",
      "mediaMatte.channel.luma": "Luma"
    },
    "ja": {
      "common.opacity": "不透明度",
      "mask.feather": "ぼかし",
      "mask.invert": "反転",
      "mediaMatte.title": "メディアマット",
      "mediaMatte.matte": "マット素材",
      "mediaMatte.channel": "チャンネル",
      "mediaMatte.channel.alpha": "アルファ",
      "mediaMatte.channel.luma": "ルマ"
    },
    "ko": {
      "common.opacity": "불투명도",
      "mask.feather": "페더",
      "mask.invert": "반전",
      "mediaMatte.title": "미디어 매트",
      "mediaMatte.matte": "매트 소스",
      "mediaMatte.channel": "채널",
      "mediaMatte.channel.alpha": "알파",
      "mediaMatte.channel.luma": "루마"
    },
    "es": {
      "common.opacity": "Opacidad",
      "mask.feather": "Calado",
      "mask.invert": "Invertir",
      "mediaMatte.title": "Mate multimedia",
      "mediaMatte.matte": "Mate",
      "mediaMatte.channel": "Canal",
      "mediaMatte.channel.alpha": "Alfa",
      "mediaMatte.channel.luma": "Luminancia"
    },
    "fr": {
      "common.opacity": "Opacité",
      "mask.feather": "Contour progressif",
      "mask.invert": "Inverser",
      "mediaMatte.title": "Cache média",
      "mediaMatte.matte": "Cache",
      "mediaMatte.channel": "Canal",
      "mediaMatte.channel.alpha": "Alpha",
      "mediaMatte.channel.luma": "Luminance"
    },
    "de": {
      "common.opacity": "Deckkraft",
      "mask.feather": "Weiche Kante",
      "mask.invert": "Umkehren",
      "mediaMatte.title": "Medienmaske",
      "mediaMatte.matte": "Maskenquelle",
      "mediaMatte.channel": "Kanal",
      "mediaMatte.channel.alpha": "Alpha",
      "mediaMatte.channel.luma": "Luminanz"
    },
    "pt": {
      "common.opacity": "Opacidade",
      "mask.feather": "Difusão",
      "mask.invert": "Inverter",
      "mediaMatte.title": "Máscara de mídia",
      "mediaMatte.matte": "Mídia de máscara",
      "mediaMatte.channel": "Canal",
      "mediaMatte.channel.alpha": "Alfa",
      "mediaMatte.channel.luma": "Luminância"
    }
  }
};

export default defineProcess({
  title: msg("mediaMatte.title", "Media Matte"),
  localization,
  processTiming: false,
  props: {
      matte: p.picture({
        label: msg("mediaMatte.matte", "Matte"),
        defaultFit: "fill",
      }),
      channel: p.select({
        label: msg("mediaMatte.channel", "Channel"),
        default: "alpha",
        display: "segments",
        options: [
          { value: "alpha", label: msg("mediaMatte.channel.alpha", "Alpha") },
          { value: "luma", label: msg("mediaMatte.channel.luma", "Luma") },
        ],
      }),
      invert: p.boolean({
        label: msg("mask.invert", "Invert"),
        default: false,
      }),
      feather: p.number({
        label: msg("mask.feather", "Feather"),
        default: 0,
        min: 0,
        max: 256,
        step: 1,
        unit: "px",
        slider: true,
        animatable: true,
      }),
      opacity: p.number({
        label: msg("common.opacity", "Opacity"),
        default: 100,
        min: 0,
        max: 100,
        step: 1,
        unit: "%",
        slider: true,
        animatable: true,
      }),
    },
  render: ({ props, pictures, animated }) => {
      if (!pictures.matte.bound) {
        return { passthrough: true };
      }
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        mediaMatte: {
          mode: props.channel,
          ...(props.invert ? { invert: true } : {}),
          ...(props.feather > 0 || animated.has("feather") ? { feather: props.feather } : {}),
          ...(animated.has("feather") ? { featherParam: "feather" } : {}),
          opacity: props.opacity / 100,
          ...(animated.has("opacity") ? { opacityParam: "opacity", opacityScale: 0.01 } : {}),
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        },
      };
    },
});
