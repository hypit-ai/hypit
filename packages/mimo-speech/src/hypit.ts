import { miMoVoiceDesign, miMoVoiceClone } from "./index.js";

const name = "@hypit/mimo-speech";
const models = [
  { model: miMoVoiceDesign, presentation: {
    surface: {
      media: [],
      content: [
        { field: "description", control: "textarea", emphasis: "primary" },
        { field: "text", control: "textarea", emphasis: "secondary", toggle: { field: "autoGenerateText" } },
      ],
      bar: [{ field: "format", control: "segmented" }],
    },
    extended: [],
  } },
  { model: miMoVoiceClone, presentation: {
    surface: {
      media: [{ field: "reference" }],
      content: [{ field: "text", control: "textarea", emphasis: "primary" }],
      bar: [{ field: "format", control: "segmented" }],
    },
    extended: [],
  } },
];

export const hypitPackage = {
  package: name,
  contributions: models.map(value => ({ kind: "canvas.model", value })),
  catalog: models.map(({ model }) => ({
    id: model.id.slice(name.length + 1), kind: "canvas.model", title: model.title, value: model.id,
  })),
};
