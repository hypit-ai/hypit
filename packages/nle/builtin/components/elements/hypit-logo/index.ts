import {
  defineComponent,
  msg,
  p,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "logo.title": "Hypit 标志",
      "logo.variant": "样式",
      "logo.variant.mark": "图标",
      "logo.variant.lockup": "完整标志",
      "logo.color": "主色",
      "logo.accent": "点缀色",
    },
    "zh-TW": {
      "logo.title": "Hypit 標誌",
      "logo.variant": "樣式",
      "logo.variant.mark": "圖示",
      "logo.variant.lockup": "完整標誌",
      "logo.color": "主色",
      "logo.accent": "點綴色",
    },
    "en": {
      "logo.title": "Hypit Logo",
      "logo.variant": "Style",
      "logo.variant.mark": "Mark",
      "logo.variant.lockup": "Full lockup",
      "logo.color": "Primary color",
      "logo.accent": "Accent color",
    },
    "ja": {
      "logo.title": "Hypit ロゴ",
      "logo.variant": "スタイル",
      "logo.variant.mark": "シンボル",
      "logo.variant.lockup": "フルロゴ",
      "logo.color": "メインカラー",
      "logo.accent": "アクセントカラー",
    },
    "ko": {
      "logo.title": "Hypit 로고",
      "logo.variant": "스타일",
      "logo.variant.mark": "심볼",
      "logo.variant.lockup": "전체 로고",
      "logo.color": "기본 색상",
      "logo.accent": "강조 색상",
    },
    "es": {
      "logo.title": "Logotipo de Hypit",
      "logo.variant": "Estilo",
      "logo.variant.mark": "Isotipo",
      "logo.variant.lockup": "Logotipo completo",
      "logo.color": "Color principal",
      "logo.accent": "Color de acento",
    },
    "fr": {
      "logo.title": "Logo Hypit",
      "logo.variant": "Style",
      "logo.variant.mark": "Symbole",
      "logo.variant.lockup": "Logo complet",
      "logo.color": "Couleur principale",
      "logo.accent": "Couleur d'accent",
    },
    "de": {
      "logo.title": "Hypit-Logo",
      "logo.variant": "Stil",
      "logo.variant.mark": "Symbol",
      "logo.variant.lockup": "Vollständiges Logo",
      "logo.color": "Primärfarbe",
      "logo.accent": "Akzentfarbe",
    },
    "pt": {
      "logo.title": "Logotipo Hypit",
      "logo.variant": "Estilo",
      "logo.variant.mark": "Símbolo",
      "logo.variant.lockup": "Logotipo completo",
      "logo.color": "Cor principal",
      "logo.accent": "Cor de destaque",
    }
  }
};

const hypitSymbolPath = "M303.78 277.82c-5.98-8.63-15.83-13.77-26.32-13.77h-93.41c-12.28 0-24.92 7.44-29.6 18.8l-28.26 75.82c-4.6 11.25-4.54 24.05 2.22 34.16 6.79 10.15 19.36 16.15 31.57 16.15h85.98c14.12 0 26.9-8.88 31.84-22.1l29.69-79.57c3.67-9.84 2.29-20.86-3.69-29.48Zm-51.76 99.43c-.94 2.52-3.39 4.22-6.08 4.22h-83.45c-4.34 0-6.68-2.8-7.49-3.99s-2.5-4.43-.84-8.44l23.85-66.24c2.29-6.35 8.08-10.87 14.82-11.22.33-.02.67-.02 1.02-.02h75.41s12.51 1.42 9.29 14.61l-26.53 71.09ZM106.85 361.73s-22.36-11.59-17.66-32.66l29.67-82.23c4.78-13.25 17.36-22.09 31.45-22.09h95.02c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H161.96c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Zm-33.55-38.46s-22.37-11.59-17.66-32.66l29.67-82.23c4.79-13.25 17.37-22.09 31.45-22.09h89.91c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H128.43c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Z";

const hypitWordmarkPaths = [
  "M462.31 293.32c-4.51-11.11-12.93-15.68-28.26-17.66-15.52-2-31.17 1.58-36.41 2.96V240.2c0-2.22-1.8-4.02-4.02-4.02h-11.19c-2.22 0-4.02 1.8-4.02 4.02v123.26c0 2.22 1.8 4.02 4.02 4.02h11.19c2.22 0 4.02-1.8 4.02-4.02v-66.25c3.68-1.46 16.84-6.13 30.89-4.57 12.12 1.35 15.81 10.13 16.92 14.75.32 1.33.47 2.68.47 4.03v53.36c0 1.49 1.2 2.68 2.68 2.68h13.65c1.49 0 2.68-1.2 2.68-2.68V307.4c0-4.82-.82-9.63-2.63-14.09Z",
  "M568.55 346.34v-67.42c0-1.57-1.27-2.85-2.85-2.85h-14.66c-1.57 0-2.85 1.27-2.85 2.85v64.51c0 .58-.19 1.16-.58 1.6-1.62 1.88-7.33 6.23-25.19 5.92-2.22.05-6.37-.58-8.51-1.13-14.03-3.61-12.62-17.41-12.62-33.16v-37.73c0-1.57-1.27-2.85-2.85-2.85h-13.68c-1.57 0-2.85 1.27-2.85 2.85v57.63s-2.72 24.49 25.91 30.92c0 0 3.11.67 7.45 1.01 3.13.16 8.78.27 14.27-.42 6.97-.77 13.42-2.51 17.37-5.02 0 0-1.77 20.45-18.82 23.73-9.86 1.13-24.24-.46-31.62-1.65-2.22-.36-4.33 1.06-4.84 3.24l-2.55 10.92c-.49 2.08.99 4.09 3.1 4.28 7.44.63 23.6 1.84 34.54 1.37 14.62-.61 26.8-6.24 34.06-21.17 7.26-14.93 5.93-37.54 5.93-37.54Z",
  "M674.19 297.63c-8.46-21.2-28.09-21.76-37.64-22.58-7.78-.66-37.08.93-47.69 1.54-2.17.13-3.86 1.92-3.86 4.1v119.88c0 1.74 1.41 3.14 3.14 3.14h14.17c1.74 0 3.14-1.41 3.14-3.14v-34.16c45.01 4.23 52.91-1.5 60.82-8.86 8.8-8.2 15.13-37.91 7.91-59.92Zm-17.73 33.19c-.27 4.64-1.91 18-19.5 19.22-17.59 1.23-31.5-2.32-31.5-2.32v-54.21c4.62-.18 16.65-.61 25.09-.61 10.64 0 15.27 1.5 21.82 8.32s4.37 24.96 4.09 29.59Z",
  "M784.34 292.92c1.41 0 2.56-1.15 2.56-2.56v-11.6c0-1.41-1.15-2.56-2.56-2.56h-27.3v-19.11c0-1.32-1.07-2.38-2.38-2.38h-14.87c-1.32 0-2.38 1.07-2.38 2.38v19.11h-10.74c-1.41 0-2.56 1.15-2.56 2.56v11.6c0 1.41 1.15 2.56 2.56 2.56h10.74v48.61c0 14.46 11.72 26.19 26.19 26.19h19.46c2.13 0 3.86-1.73 3.86-3.86v-9.69c0-2.13-1.73-3.86-3.86-3.86h-13.53c-6.9 0-12.48-5.59-12.48-12.48v-44.92h27.3Z",
] as const;

const hypitLogoCanvasSetup = `
const symbolPath = new Path2D(data.symbolPath);
const wordmarkPaths = (data.wordmarkPaths || []).map(d => new Path2D(d));
const ctx = canvas.getContext('2d');
return (_time, density) => {
  const [vx, vy, vw, vh] = data.viewBox;
  const rw = data.width, rh = data.height;
  const scale = Math.min(rw / vw, rh / vh);
  const ox = (rw - vw * scale) * 0.5 - vx * scale;
  const oy = (rh - vh * scale) * 0.5 - vy * scale;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.scale(density, density);
  ctx.translate(ox, oy);
  ctx.scale(scale, scale);
  ctx.fillStyle = data.color;
  ctx.fill(symbolPath);
  if (data.variant === 'lockup') {
    ctx.beginPath();
    ctx.roundRect(692.47, 276.19, 19.22, 90.09, 4.12);
    ctx.fill();
    for (let i = 0; i < wordmarkPaths.length; i++) ctx.fill(wordmarkPaths[i]);
    ctx.fillStyle = data.accent;
    ctx.beginPath();
    ctx.arc(703.1, 250.37, 14.18, 0, Math.PI * 2);
    ctx.fill();
  }
};
`;

function centeredSquarePlacement(canvas: { readonly width: number; readonly height: number }) {
  const edge = Math.min(canvas.width, canvas.height) * 0.24;
  return {
    frame: { width: edge, height: edge, fit: "fill" as const },
    transform: { x: (canvas.width - edge) / 2, y: (canvas.height - edge) / 2 },
  };
}

export default defineComponent({
  title: msg("logo.title", "Hypit Logo"),
  localization,
  timeline: "stamp",
  duration: 5,
  placement: centeredSquarePlacement,
  props: {
      variant: p.select({
        label: msg("logo.variant", "Style"),
        default: "mark",
        display: "segments",
        options: [
          {
            value: "mark",
            label: msg("logo.variant.mark", "Mark"),
            icon: { path: hypitSymbolPath, viewBox: "50 180 262 234", fill: true },
          },
          {
            value: "lockup",
            label: msg("logo.variant.lockup", "Full lockup"),
            icon: { path: "M3 7h6v10H3ZM12 9h9M12 15h7", viewBox: "0 0 24 24" },
          },
        ],
      }),
      color: p.color({ label: msg("logo.color", "Primary color"), default: "#ffffff" }),
      accent: p.color({ label: msg("logo.accent", "Accent color"), default: "#e4434d" }),
    },
  render: ({ props }) => {
      const isLockup = props.variant === "lockup";
      const width = isLockup ? 760 : 262;
      const height = isLockup ? 240 : 234;
      return {
        region: { x: 0, y: 0, width, height },
        visual: {
          kind: "canvas",
          setup: hypitLogoCanvasSetup,
          data: {
            variant: props.variant,
            width,
            height,
            viewBox: isLockup ? [45, 178, 755, 240] : [50, 180, 262, 234],
            color: props.color,
            accent: props.accent,
            symbolPath: hypitSymbolPath,
            ...(isLockup ? { wordmarkPaths: hypitWordmarkPaths } : {}),
          },
          temporal: { mode: "static" },
        },
      };
    },
});
