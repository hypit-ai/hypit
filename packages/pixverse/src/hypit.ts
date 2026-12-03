import { pixverseV6, pixverseC1 } from "./index.js";

const name = "@hypit/pixverse";
const bar = [
  { field: "mode", control: "select" },
  { field: "aspectRatio", control: "select" },
  { field: "resolution", control: "select" },
  { field: "duration", control: "select" },
  { field: "generateAudio", control: "toggle" },
] as const;

const models = [
  { model: pixverseV6, presentation: {
    surface: {
      media: [
        { field: "firstFrame" },
        { field: "lastFrame" },
        { field: "referenceImages" },
        { field: "referenceVideos" },
      ],
      content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
      bar,
    },
    extended: [],
  } },
  { model: pixverseC1, presentation: {
    surface: {
      media: [
        { field: "firstFrame" },
        { field: "lastFrame" },
        { field: "referenceImages" },
      ],
      content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
      bar,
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
