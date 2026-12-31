import {
  defineProcess,
  msg,
  p,
  rational,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "effect.echo.title": "残影拖尾",
      "effect.echo.samples": "采样数",
      "effect.echo.spanUnit": "跨度单位",
      "effect.echo.spanUnit.frames": "帧数",
      "effect.echo.spanUnit.seconds": "秒",
      "effect.echo.spanFrames": "拖尾跨度",
      "effect.echo.spanSeconds": "拖尾时长",
      "effect.echo.decay": "衰减",
      "effect.echo.anchor": "锚向",
      "effect.echo.anchor.trailing": "后拖尾",
      "effect.echo.anchor.centered": "居中",
      "effect.echo.anchor.leading": "前拖尾",
      "effect.echo.mode": "混合模式",
      "effect.echo.mode.average": "平均",
      "effect.echo.mode.max": "变亮最大值"
    },
    "zh-TW": {
      "effect.echo.title": "殘影拖尾",
      "effect.echo.samples": "取樣數",
      "effect.echo.spanUnit": "跨度單位",
      "effect.echo.spanUnit.frames": "影格數",
      "effect.echo.spanUnit.seconds": "秒",
      "effect.echo.spanFrames": "拖尾跨度",
      "effect.echo.spanSeconds": "拖尾時長",
      "effect.echo.decay": "衰減",
      "effect.echo.anchor": "錨向",
      "effect.echo.anchor.trailing": "後拖尾",
      "effect.echo.anchor.centered": "置中",
      "effect.echo.anchor.leading": "前拖尾",
      "effect.echo.mode": "混合模式",
      "effect.echo.mode.average": "平均",
      "effect.echo.mode.max": "變亮最大值"
    },
    "en": {
      "effect.echo.title": "Echo Trail",
      "effect.echo.samples": "Samples",
      "effect.echo.spanUnit": "Span unit",
      "effect.echo.spanUnit.frames": "Frames",
      "effect.echo.spanUnit.seconds": "Seconds",
      "effect.echo.spanFrames": "Trail span",
      "effect.echo.spanSeconds": "Trail duration",
      "effect.echo.decay": "Decay",
      "effect.echo.anchor": "Anchor",
      "effect.echo.anchor.trailing": "Trailing",
      "effect.echo.anchor.centered": "Centered",
      "effect.echo.anchor.leading": "Leading",
      "effect.echo.mode": "Mix mode",
      "effect.echo.mode.average": "Average",
      "effect.echo.mode.max": "Lighten (Max)"
    },
    "ja": {
      "effect.echo.title": "残像トレイル",
      "effect.echo.samples": "サンプル数",
      "effect.echo.spanUnit": "スパン単位",
      "effect.echo.spanUnit.frames": "フレーム",
      "effect.echo.spanUnit.seconds": "秒",
      "effect.echo.spanFrames": "残像スパン",
      "effect.echo.spanSeconds": "残像時間",
      "effect.echo.decay": "減衰",
      "effect.echo.anchor": "アンカー",
      "effect.echo.anchor.trailing": "後方トレイル",
      "effect.echo.anchor.centered": "中央",
      "effect.echo.anchor.leading": "前方トレイル",
      "effect.echo.mode": "ブレンドモード",
      "effect.echo.mode.average": "平均",
      "effect.echo.mode.max": "比較（明）最大値"
    },
    "ko": {
      "effect.echo.title": "잔상 트레일",
      "effect.echo.samples": "샘플 수",
      "effect.echo.spanUnit": "범위 단위",
      "effect.echo.spanUnit.frames": "프레임",
      "effect.echo.spanUnit.seconds": "초",
      "effect.echo.spanFrames": "잔상 범위",
      "effect.echo.spanSeconds": "잔상 길이",
      "effect.echo.decay": "감쇠",
      "effect.echo.anchor": "기준 방향",
      "effect.echo.anchor.trailing": "뒤쪽 잔상",
      "effect.echo.anchor.centered": "중앙",
      "effect.echo.anchor.leading": "앞쪽 잔상",
      "effect.echo.mode": "혼합 모드",
      "effect.echo.mode.average": "평균",
      "effect.echo.mode.max": "밝게(최댓값)"
    },
    "es": {
      "effect.echo.title": "Estela de eco",
      "effect.echo.samples": "Muestras",
      "effect.echo.spanUnit": "Unidad de alcance",
      "effect.echo.spanUnit.frames": "Fotogramas",
      "effect.echo.spanUnit.seconds": "Segundos",
      "effect.echo.spanFrames": "Alcance de estela",
      "effect.echo.spanSeconds": "Duración de estela",
      "effect.echo.decay": "Decaimiento",
      "effect.echo.anchor": "Anclaje",
      "effect.echo.anchor.trailing": "Posterior",
      "effect.echo.anchor.centered": "Centrado",
      "effect.echo.anchor.leading": "Anterior",
      "effect.echo.mode": "Modo de mezcla",
      "effect.echo.mode.average": "Promedio",
      "effect.echo.mode.max": "Aclarar (Máx.)"
    },
    "fr": {
      "effect.echo.title": "Traînée d’écho",
      "effect.echo.samples": "Échantillons",
      "effect.echo.spanUnit": "Unité de portée",
      "effect.echo.spanUnit.frames": "Images",
      "effect.echo.spanUnit.seconds": "Secondes",
      "effect.echo.spanFrames": "Portée de traînée",
      "effect.echo.spanSeconds": "Durée de traînée",
      "effect.echo.decay": "Atténuation",
      "effect.echo.anchor": "Ancrage",
      "effect.echo.anchor.trailing": "Arrière",
      "effect.echo.anchor.centered": "Centré",
      "effect.echo.anchor.leading": "Avant",
      "effect.echo.mode": "Mode de fusion",
      "effect.echo.mode.average": "Moyenne",
      "effect.echo.mode.max": "Éclaircir (Max)"
    },
    "de": {
      "effect.echo.title": "Echo-Spur",
      "effect.echo.samples": "Abtastungen",
      "effect.echo.spanUnit": "Spanneneinheit",
      "effect.echo.spanUnit.frames": "Frames",
      "effect.echo.spanUnit.seconds": "Sekunden",
      "effect.echo.spanFrames": "Spurspanne",
      "effect.echo.spanSeconds": "Spurdauer",
      "effect.echo.decay": "Abklingen",
      "effect.echo.anchor": "Anker",
      "effect.echo.anchor.trailing": "Nachlaufend",
      "effect.echo.anchor.centered": "Zentriert",
      "effect.echo.anchor.leading": "Vorlaufend",
      "effect.echo.mode": "Mischmodus",
      "effect.echo.mode.average": "Durchschnitt",
      "effect.echo.mode.max": "Aufhellen (Max)"
    },
    "pt": {
      "effect.echo.title": "Rastro de eco",
      "effect.echo.samples": "Amostras",
      "effect.echo.spanUnit": "Unidade de alcance",
      "effect.echo.spanUnit.frames": "Quadros",
      "effect.echo.spanUnit.seconds": "Segundos",
      "effect.echo.spanFrames": "Alcance do rastro",
      "effect.echo.spanSeconds": "Duração do rastro",
      "effect.echo.decay": "Decaimento",
      "effect.echo.anchor": "Âncora",
      "effect.echo.anchor.trailing": "Posterior",
      "effect.echo.anchor.centered": "Centralizado",
      "effect.echo.anchor.leading": "Anterior",
      "effect.echo.mode": "Modo de mistura",
      "effect.echo.mode.average": "Média",
      "effect.echo.mode.max": "Clarear (Máx.)"
    }
  }
};

function secondsToExactDuration(seconds: number): {
  readonly ticks: string;
  readonly timeBase: { readonly numerator: number; readonly denominator: number };
} {
  const clamped = Math.max(0.001, Math.min(10, Number.isFinite(seconds) ? seconds : 0.2));
  const reduced = rational(BigInt(Math.max(1, Math.round(clamped * 10_000))), 10_000n);
  return {
    ticks: reduced.numerator.toString(),
    timeBase: { numerator: 1, denominator: Number(reduced.denominator) },
  };
}

function framesToExactWire(frames: number): readonly [string, string] {
  const clamped = Math.max(0.1, Math.min(60, Number.isFinite(frames) ? frames : 6));
  const reduced = rational(BigInt(Math.max(1, Math.round(clamped * 10_000))), 10_000n);
  return [reduced.numerator.toString(), reduced.denominator.toString()];
}

export default defineProcess({
  title: msg("effect.echo.title", "Echo Trail"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      samples: p.number({ label: msg("effect.echo.samples", "Echo samples"), default: 5, min: 2, max: 32, step: 1, slider: true }),
      spanUnit: p.select({
        label: msg("effect.echo.spanUnit", "Span unit"),
        default: "frames",
        display: "segments",
        options: [
          { value: "frames", label: msg("effect.echo.spanUnit.frames", "Frames") },
          { value: "seconds", label: msg("effect.echo.spanUnit.seconds", "Seconds") },
        ],
      }),
      spanFrames: p.number({ label: msg("effect.echo.spanFrames", "Trail span"), default: 6, min: 0.25, max: 30, step: 0.25, unit: "f", slider: true }),
      spanSeconds: p.number({ label: msg("effect.echo.spanSeconds", "Trail duration"), default: 0.2, min: 0.01, max: 10, step: 0.01, unit: "s", slider: true }),
      decay: p.number({ label: msg("effect.echo.decay", "Decay"), default: 0.75, min: 0.05, max: 1, step: 0.05, slider: true }),
      anchor: p.select({
        label: msg("effect.echo.anchor", "Anchor"),
        default: "trailing",
        options: [
          { value: "trailing", label: msg("effect.echo.anchor.trailing", "Trailing") },
          { value: "centered", label: msg("effect.echo.anchor.centered", "Centered") },
          { value: "leading", label: msg("effect.echo.anchor.leading", "Leading") },
        ],
      }),
      mode: p.select({
        label: msg("effect.echo.mode", "Combine"),
        default: "average",
        options: [
          { value: "average", label: msg("effect.echo.mode.average", "Average") },
          { value: "max", label: msg("effect.echo.mode.max", "Lighten Max") },
        ],
      }),
    },
  render: ({ props }) => {
      const samples = Math.max(2, Math.min(32, Math.round(props.samples)));
      const decay = Math.max(0.01, Math.min(1, props.decay));
      if (props.spanUnit === "seconds") {
        return {
          temporal: {
            semantics: "echo",
            samples,
            span: { kind: "time", duration: secondsToExactDuration(props.spanSeconds) },
            anchor: props.anchor,
            decay,
            mode: props.mode,
          },
        };
      }
      const frames = Math.max(0.1, props.spanFrames);
      return {
        temporal: {
          semantics: "echo",
          samples,
          span: { kind: "frame", frames: framesToExactWire(frames) },
          anchor: props.anchor,
          decay,
          mode: props.mode,
        },
      };
    },
});
