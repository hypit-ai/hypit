import { seedanceModels } from "./index.js";

const name = "@hypit/seedance";
const models = seedanceModels;

const presentation = {
  surface: {
    media: [
      { field: "firstFrame" },
      { field: "lastFrame" },
      { field: "referenceImages" },
      { field: "referenceVideos" },
      { field: "referenceAudios" },
    ],
    content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
    bar: [
      { field: "mode", control: "select" },
      { field: "aspectRatio", control: "select" },
      { field: "resolution", control: "select" },
      { field: "duration", control: "select" },
      { field: "generateAudio", control: "toggle" },
    ],
  },
  extended: [
    {
      id: "advanced",
      items: [
        { row: [{ field: "webSearch", control: "switch" }, { field: "seed", control: "number", randomizable: true }] },
      ],
    },
  ],
};

export const hypitPackage = {
  package: name,
  contributions: models.map(model => ({ kind: "canvas.model", value: { model, presentation } })),
  catalog: models.map(model => ({
    id: model.id.slice(name.length + 1), kind: "canvas.model", title: model.title, value: model.id,
  })),
};
