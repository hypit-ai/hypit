import { loadOfficialModelCatalog } from "../dist/model-catalog-node.js";

const catalog = await loadOfficialModelCatalog();
console.log(
  `Bundled ${catalog.descriptors.length} models (${Object.keys(catalog.defaults).length} defaults, updated ${catalog.publishedAt ?? "unknown"}) at ${catalog.revision}.`,
);
