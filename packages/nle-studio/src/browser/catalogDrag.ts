import type { NleStudioCatalogEntry } from "../protocol.js";

export const catalogDragId = ({ kind, package: packageName, offering }: NleStudioCatalogEntry) =>
  `catalog:${kind}:${packageName}:${offering}`;
