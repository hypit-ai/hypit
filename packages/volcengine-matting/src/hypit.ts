import { portraitMatting } from "./index.js";

const name = "@hypit/volcengine-matting";
const models = [portraitMatting];

const presentation = {
  surface: {
    media: [{ field: "source" }],
    content: [],
    bar: [
      { field: "format", control: "segmented" },
      { field: "backgroundColor", control: "segmented" },
    ],
  },
  extended: [],
};

export const hypitPackage = {
  package: name,
  contributions: models.map(model => ({ kind: "canvas.model", value: { model, presentation } })),
  catalog: models.map(model => ({
    id: model.id.slice(name.length + 1), kind: "canvas.model", title: model.title, value: model.id,
  })),
};
