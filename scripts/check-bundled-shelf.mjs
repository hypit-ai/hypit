import { defaultOfficialShelfCatalogUrl, loadDefaultNleShelfSnapshot } from "@hypit/nle/session/node";

const bundled = loadDefaultNleShelfSnapshot(defaultOfficialShelfCatalogUrl);
console.log(
  `Bundled ${bundled.value.cards.length} shelf cards (${Object.keys(bundled.value.subcategories).length} categories, updated ${bundled.publishedAt}) at ${bundled.revision}.`,
);
