import { fishVoiceDesign, fishVoiceClone, fishS21ProFree } from "./index.js";

const name = "@hypit/fishaudio-speech";
const models = [
  { model: fishVoiceDesign, presentation: {
    surface: {
      media: [],
      content: [
        { field: "description", control: "textarea", emphasis: "primary" },
        { field: "text", control: "textarea", emphasis: "secondary" },
      ],
      bar: [],
    },
    extended: [{ id: "advanced", items: [{ field: "language", control: "text" }] }],
  } },
  { model: fishVoiceClone, presentation: {
    surface: {
      media: [{ field: "references" }],
      content: [{ field: "text", control: "textarea", emphasis: "primary" }],
      bar: [{ field: "format", control: "segmented" }],
    },
    extended: [{ id: "advanced", items: [{ field: "title", control: "text" }] }],
  } },
  { model: fishS21ProFree, presentation: {
    surface: {
      media: [],
      content: [{ field: "text", control: "textarea", emphasis: "primary" }],
      bar: [{ field: "format", control: "segmented" }],
    },
    extended: [{ id: "advanced", items: [{ field: "voice", control: "text" }] }],
  } },
];

export const hypitPackage = {
  package: name,
  contributions: models.map(value => ({ kind: "canvas.model", value })),
  catalog: models.map(({ model }) => ({
    id: model.id.slice(name.length + 1), kind: "canvas.model", title: model.title, value: model.id,
  })),
};
