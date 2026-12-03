import { nanoBanana2, nanoBanana2Lite, nanoBananaPro } from "./index.js";

const name = "@hypit/nano-banana";
const fullPresentation = {
  surface: {
    media: [{ field: "images", activates: { mode: "edit" } }],
    content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
    bar: [
      { field: "aspectRatio", control: "select" },
      { field: "resolution", control: "select" },
    ],
  },
  extended: [
    {
      id: "advanced",
      items: [
        { row: [{ field: "mode", control: "segmented" }, { field: "outputFormat", control: "select" }] },
      ],
    },
  ],
};

const models = [
  { model: nanoBanana2, presentation: fullPresentation },
  { model: nanoBanana2Lite, presentation: {
    surface: {
      media: [{ field: "images", activates: { mode: "edit" } }],
      content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
      bar: [{ field: "aspectRatio", control: "select" }],
    },
    extended: [
      { id: "advanced", items: [{ field: "mode", control: "segmented" }] },
    ],
  } },
  { model: nanoBananaPro, presentation: fullPresentation },
];

export const hypitPackage = {
  package: name,
  contributions: models.map(value => ({ kind: "canvas.model", value })),
  catalog: models.map(({ model }) => ({
    id: model.id.slice(name.length + 1), kind: "canvas.model", title: model.title, value: model.id,
  })),
};
