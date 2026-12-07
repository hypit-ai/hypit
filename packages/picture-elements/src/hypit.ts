import { defineComponent, definePack, h, p, rawHtml } from "@hypit/nle/sdk";

const packageName = "@hypit/picture-elements";

const stickerPaths = {
  arrow: '<path d="M12 70Q38 47 69 35L51 27 79 15 94 43 77 51 73 42Q41 58 28 83Z"/>',
  star: '<path d="M50 8 62 36 93 38 70 58 77 90 50 73 22 90 29 58 7 38 38 36Z"/>',
} as const;

const svgFillCss = ":scope > svg { position:absolute; inset:0; width:100%; height:100%; display:block }";

const sticker = defineComponent({
  id: "sticker",
  title: "贴纸",
  role: "sticker",
  duration: 5,
  props: {
    element: p.select({
      label: "图形",
      default: "arrow",
      options: [
        { value: "arrow", label: "手绘箭头" },
        { value: "star", label: "手绘星标" },
      ],
    }),
    color: p.color({ label: "颜色", default: "#ef6349" }),
  },
  presets: [
    { id: "arrow", title: "手绘箭头", props: { element: "arrow", color: "#ef6349" } },
    { id: "star", title: "手绘星标", props: { element: "star", color: "#f4ad38" } },
  ],
  render: ({ props }) => ({
    region: { x: 0, y: 0, width: 100, height: 100 },
    html: h(
      "svg",
      {
        viewBox: "0 0 100 100",
        fill: props.color,
        stroke: "#ffffff",
        strokeWidth: 6,
        strokeLinejoin: "round",
        "aria-hidden": "true",
      },
      rawHtml(stickerPaths[props.element]),
    ),
    css: svgFillCss,
  }),
});

const shape = defineComponent({
  id: "shape",
  title: "形状",
  role: "shape",
  duration: 5,
  props: {
    kind: p.select({
      label: "类型",
      default: "rectangle",
      display: "segments",
      options: [
        { value: "rectangle", label: "矩形", icon: "square" },
        { value: "circle", label: "圆形", icon: "circle" },
      ],
    }),
    fill: p.group({
      label: "填充",
      fields: {
        color: p.color({ label: "颜色", default: "#ffffff" }),
        opacity: p.number({ label: "不透明度", default: 1, min: 0, max: 1, step: 0.01, slider: true }),
      },
    }),
  },
  presets: [
    { id: "rectangle", title: "矩形", props: { kind: "rectangle" } },
    { id: "circle", title: "圆形", props: { kind: "circle" } },
  ],
  render: ({ props, sourceSize }) => {
    const width = sourceSize?.width ?? 100;
    const height = sourceSize?.height ?? 100;
    const rx = width / 2;
    const ry = height / 2;
    const geometry = props.kind === "circle"
      ? h("ellipse", { cx: rx, cy: ry, rx, ry })
      : h("rect", { width, height });
    return {
      region: { x: 0, y: 0, width, height },
      html: h(
        "svg",
        {
          viewBox: `0 0 ${width} ${height}`,
          preserveAspectRatio: "none",
          fill: props.fill.color,
          fillOpacity: props.fill.opacity,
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
  entries: [sticker, shape],
});
