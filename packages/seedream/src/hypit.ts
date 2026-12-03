import { seedream5Lite, seedream5Pro } from "./index.js";

const name = "@hypit/seedream";
const models = [
  { model: seedream5Lite, presentation: {
    surface: {
      media: [{ field: "images", activates: { mode: "edit" } }],
      content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
      bar: [
        { field: "aspectRatio", control: "select" },
        { field: "quality", control: "select" },
        { field: "n", control: "select" },
      ],
    },
    extended: [
      {
        id: "advanced",
        items: [
          { row: [{ field: "mode", control: "segmented" }, { field: "outputFormat", control: "select" }] },
          { row: [{ field: "watermark", control: "switch" }, { field: "nsfwCheck", control: "switch" }] },
        ],
      },
    ],
  } },
  { model: seedream5Pro, presentation: {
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
          { row: [{ field: "mode", control: "segmented" }, { field: "watermark", control: "switch" }] },
        ],
      },
    ],
  } },
];

export const hypitPackage = {
  package: name,
  contributions: models.map(value => ({ kind: "canvas.model", value })),
  catalog: models.map(({ model }) => ({
    id: model.id.slice(name.length + 1), kind: "canvas.model", title: model.title, value: model.id,
  })),
};
