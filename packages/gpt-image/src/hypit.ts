import { gptImage2, gptImage25Flare, gptImage25Sunburst } from "./index.js";

const name = "@hypit/gpt-image";
const v25Presentation = {
  surface: {
    media: [{ field: "images", activates: { mode: "edit" } }],
    content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
    bar: [
      { field: "aspectRatio", control: "select" },
      { field: "resolution", control: "select" },
      { field: "n", control: "select" },
    ],
  },
  extended: [
    {
      id: "advanced",
      items: [
        { row: [{ field: "mode", control: "segmented" }, { field: "outputFormat", control: "select" }] },
        { field: "background", control: "segmented" },
      ],
    },
  ],
};

const models = [
  { model: gptImage2, presentation: {
    surface: {
      media: [{ field: "images", activates: { mode: "edit" } }, { field: "mask" }],
      content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
      bar: [
        { field: "aspectRatio", control: "select" },
        { field: "resolution", control: "select" },
        { field: "n", control: "select" },
      ],
    },
    extended: [
      {
        id: "advanced",
        items: [
          { row: [{ field: "mode", control: "segmented" }, { field: "quality", control: "select" }] },
          { row: [{ field: "background", control: "select" }, { field: "outputFormat", control: "select" }] },
        ],
      },
    ],
  } },
  { model: gptImage25Flare, presentation: v25Presentation },
  { model: gptImage25Sunburst, presentation: v25Presentation },
];

export const hypitPackage = {
  package: name,
  contributions: models.map(value => ({ kind: "canvas.model", value })),
  catalog: models.map(({ model }) => ({
    id: model.id.slice(name.length + 1), kind: "canvas.model", title: model.title, value: model.id,
  })),
};
