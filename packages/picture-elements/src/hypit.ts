import { defineComponent, definePack, h, msg, p, rawHtml } from "@hypit/nle/sdk";
import { pictureElementsLocalization } from "./localization.js";

const packageName = "@hypit/picture-elements";

const hypitSymbolPath = "M303.78 277.82c-5.98-8.63-15.83-13.77-26.32-13.77h-93.41c-12.28 0-24.92 7.44-29.6 18.8l-28.26 75.82c-4.6 11.25-4.54 24.05 2.22 34.16 6.79 10.15 19.36 16.15 31.57 16.15h85.98c14.12 0 26.9-8.88 31.84-22.1l29.69-79.57c3.67-9.84 2.29-20.86-3.69-29.48Zm-51.76 99.43c-.94 2.52-3.39 4.22-6.08 4.22h-83.45c-4.34 0-6.68-2.8-7.49-3.99s-2.5-4.43-.84-8.44l23.85-66.24c2.29-6.35 8.08-10.87 14.82-11.22.33-.02.67-.02 1.02-.02h75.41s12.51 1.42 9.29 14.61l-26.53 71.09ZM106.85 361.73s-22.36-11.59-17.66-32.66l29.67-82.23c4.78-13.25 17.36-22.09 31.45-22.09h95.02c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H161.96c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Zm-33.55-38.46s-22.37-11.59-17.66-32.66l29.67-82.23c4.79-13.25 17.37-22.09 31.45-22.09h89.91c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H128.43c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Z";

const hypitWordmarkMarkup = `<g>
  <rect x="692.47" y="276.19" width="19.22" height="90.09" rx="4.12"/>
  <path d="M462.31 293.32c-4.51-11.11-12.93-15.68-28.26-17.66-15.52-2-31.17 1.58-36.41 2.96V240.2c0-2.22-1.8-4.02-4.02-4.02h-11.19c-2.22 0-4.02 1.8-4.02 4.02v123.26c0 2.22 1.8 4.02 4.02 4.02h11.19c2.22 0 4.02-1.8 4.02-4.02v-66.25c3.68-1.46 16.84-6.13 30.89-4.57 12.12 1.35 15.81 10.13 16.92 14.75.32 1.33.47 2.68.47 4.03v53.36c0 1.49 1.2 2.68 2.68 2.68h13.65c1.49 0 2.68-1.2 2.68-2.68V307.4c0-4.82-.82-9.63-2.63-14.09Z"/>
  <path d="M568.55 346.34v-67.42c0-1.57-1.27-2.85-2.85-2.85h-14.66c-1.57 0-2.85 1.27-2.85 2.85v64.51c0 .58-.19 1.16-.58 1.6-1.62 1.88-7.33 6.23-25.19 5.92-2.22.05-6.37-.58-8.51-1.13-14.03-3.61-12.62-17.41-12.62-33.16v-37.73c0-1.57-1.27-2.85-2.85-2.85h-13.68c-1.57 0-2.85 1.27-2.85 2.85v57.63s-2.72 24.49 25.91 30.92c0 0 3.11.67 7.45 1.01 3.13.16 8.78.27 14.27-.42 6.97-.77 13.42-2.51 17.37-5.02 0 0-1.77 20.45-18.82 23.73-9.86 1.13-24.24-.46-31.62-1.65-2.22-.36-4.33 1.06-4.84 3.24l-2.55 10.92c-.49 2.08.99 4.09 3.1 4.28 7.44.63 23.6 1.84 34.54 1.37 14.62-.61 26.8-6.24 34.06-21.17 7.26-14.93 5.93-37.54 5.93-37.54Z"/>
  <path d="M674.19 297.63c-8.46-21.2-28.09-21.76-37.64-22.58-7.78-.66-37.08.93-47.69 1.54-2.17.13-3.86 1.92-3.86 4.1v119.88c0 1.74 1.41 3.14 3.14 3.14h14.17c1.74 0 3.14-1.41 3.14-3.14v-34.16c45.01 4.23 52.91-1.5 60.82-8.86 8.8-8.2 15.13-37.91 7.91-59.92Zm-17.73 33.19c-.27 4.64-1.91 18-19.5 19.22-17.59 1.23-31.5-2.32-31.5-2.32v-54.21c4.62-.18 16.65-.61 25.09-.61 10.64 0 15.27 1.5 21.82 8.32s4.37 24.96 4.09 29.59Z"/>
  <path d="M784.34 292.92c1.41 0 2.56-1.15 2.56-2.56v-11.6c0-1.41-1.15-2.56-2.56-2.56h-27.3v-19.11c0-1.32-1.07-2.38-2.38-2.38h-14.87c-1.32 0-2.38 1.07-2.38 2.38v19.11h-10.74c-1.41 0-2.56 1.15-2.56 2.56v11.6c0 1.41 1.15 2.56 2.56 2.56h10.74v48.61c0 14.46 11.72 26.19 26.19 26.19h19.46c2.13 0 3.86-1.73 3.86-3.86v-9.69c0-2.13-1.73-3.86-3.86-3.86h-13.53c-6.9 0-12.48-5.59-12.48-12.48v-44.92h27.3Z"/>
</g>`;

const svgFillCss = ":scope > svg { position:absolute; inset:0; width:100%; height:100%; display:block }";

const hypitLogoSticker = defineComponent({
  id: "hypit-logo",
  title: msg("logo.title", "Hypit Logo"),
  role: "sticker",
  duration: 5,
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
  presets: [
    { id: "hypit-mark", title: msg("logo.preset.mark", "Hypit Mark"), props: { variant: "mark", color: "#ffffff", accent: "#e4434d" } },
    { id: "hypit-lockup", title: msg("logo.preset.lockup", "Hypit Logo"), props: { variant: "lockup", color: "#ffffff", accent: "#e4434d" } },
  ],
  render: ({ props }) => {
    if (props.variant === "lockup") {
      return {
        region: { x: 0, y: 0, width: 760, height: 240 },
        html: h(
          "svg",
          {
            viewBox: "45 178 755 240",
            preserveAspectRatio: "xMidYMid meet",
            fill: props.color,
            "aria-hidden": "true",
          },
          rawHtml(
            `<path d="${hypitSymbolPath}"/>${hypitWordmarkMarkup}<circle fill="${props.accent}" cx="703.1" cy="250.37" r="14.18"/>`,
          ),
        ),
        css: svgFillCss,
      };
    }
    return {
      region: { x: 0, y: 0, width: 262, height: 234 },
      html: h(
        "svg",
        {
          viewBox: "50 180 262 234",
          preserveAspectRatio: "xMidYMid meet",
          fill: props.color,
          "aria-hidden": "true",
        },
        rawHtml(`<path d="${hypitSymbolPath}"/>`),
      ),
      css: svgFillCss,
    };
  },
});

const capsuleIcon = {
  path: "M7 6h10a6 6 0 0 1 0 12H7a6 6 0 0 1 0-12Z",
  viewBox: "0 0 24 24",
} as const;

const shape = defineComponent({
  id: "shape",
  title: msg("shape.title", "Shape"),
  role: "shape",
  duration: 5,
  props: {
    kind: p.select({
      label: msg("shape.kind", "Type"),
      default: "rectangle",
      display: "segments",
      options: [
        { value: "rectangle", label: msg("shape.kind.rectangle", "Rectangle"), icon: "square" },
        { value: "circle", label: msg("shape.kind.circle", "Circle"), icon: "circle" },
        { value: "triangle", label: msg("shape.kind.triangle", "Triangle"), icon: "triangle" },
        { value: "star", label: msg("shape.kind.star", "Star"), icon: "star" },
        { value: "capsule", label: msg("shape.kind.capsule", "Capsule"), icon: capsuleIcon },
      ],
    }),
    fill: p.group({
      label: msg("shape.fill", "Fill"),
      fields: {
        color: p.color({ label: msg("shape.color", "Color"), default: "#ffffff" }),
        opacity: p.number({ label: msg("shape.opacity", "Opacity"), default: 1, min: 0, max: 1, step: 0.01, slider: true }),
      },
    }),
    stroke: p.group({
      label: msg("shape.stroke", "Stroke"),
      collapsed: true,
      fields: {
        color: p.color({ label: msg("shape.color", "Color"), default: "#e4434d" }),
        width: p.number({ label: msg("shape.stroke.width", "Width"), default: 0, min: 0, max: 64, step: 1, unit: "px", slider: true }),
      },
    }),
  },
  presets: [
    { id: "rectangle", title: msg("shape.kind.rectangle", "Rectangle"), props: { kind: "rectangle" } },
    { id: "circle", title: msg("shape.kind.circle", "Circle"), props: { kind: "circle" } },
    { id: "triangle", title: msg("shape.kind.triangle", "Triangle"), props: { kind: "triangle" } },
    { id: "star", title: msg("shape.kind.star", "Star"), props: { kind: "star" } },
    { id: "capsule", title: msg("shape.kind.capsule", "Capsule"), props: { kind: "capsule" } },
  ],
  render: ({ props, sourceSize }) => {
    const width = sourceSize?.width ?? 200;
    const height = sourceSize?.height ?? 200;
    const sw = props.stroke.width;
    const inset = sw / 2;
    const iw = Math.max(1, width - sw);
    const ih = Math.max(1, height - sw);
    const cx = width / 2;
    const cy = height / 2;

    let geometry: string;
    if (props.kind === "circle") {
      geometry = h("ellipse", { cx, cy, rx: iw / 2, ry: ih / 2 });
    } else if (props.kind === "triangle") {
      const points = `${cx},${inset} ${width - inset},${height - inset} ${inset},${height - inset}`;
      geometry = h("polygon", { points });
    } else if (props.kind === "star") {
      const outerRx = iw / 2;
      const outerRy = ih / 2;
      const innerRx = outerRx * 0.42;
      const innerRy = outerRy * 0.42;
      const pts: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        const angle = -Math.PI / 2 + (i * Math.PI) / 5;
        const rx = i % 2 === 0 ? outerRx : innerRx;
        const ry = i % 2 === 0 ? outerRy : innerRy;
        pts.push(`${(cx + Math.cos(angle) * rx).toFixed(2)},${(cy + Math.sin(angle) * ry).toFixed(2)}`);
      }
      geometry = h("polygon", { points: pts.join(" ") });
    } else if (props.kind === "capsule") {
      const r = Math.min(iw, ih) / 2;
      geometry = h("rect", { x: inset, y: inset, width: iw, height: ih, rx: r, ry: r });
    } else {
      geometry = h("rect", { x: inset, y: inset, width: iw, height: ih });
    }

    return {
      region: { x: 0, y: 0, width, height },
      html: h(
        "svg",
        {
          viewBox: `0 0 ${width} ${height}`,
          preserveAspectRatio: "none",
          fill: props.fill.color,
          fillOpacity: props.fill.opacity,
          stroke: sw > 0 ? props.stroke.color : "none",
          strokeWidth: sw,
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        rawHtml(geometry),
      ),
      css: svgFillCss,
    };
  },
});

export const hypitPackage = definePack({
  package: packageName,
  localization: pictureElementsLocalization,
  entries: [hypitLogoSticker, shape],
});
