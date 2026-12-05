import type { NleStudioCatalogEntry } from "./protocol.js";

export const catalogSubcategories: Readonly<Partial<Record<NleStudioCatalogEntry["category"],
  readonly { readonly id: string; readonly zh: string; readonly en: string }[]>>> = {
  animation: [
    { id: "entrance", zh: "入场", en: "Entrance" },
    { id: "exit", zh: "出场", en: "Exit" },
  ],
  style: [
    { id: "edge", zh: "边缘", en: "Edges" },
    { id: "appearance", zh: "外观", en: "Appearance" },
  ],
  transition: [
    { id: "dissolve", zh: "叠化", en: "Dissolve" },
  ],
};
