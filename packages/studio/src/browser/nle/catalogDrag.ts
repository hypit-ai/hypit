import type { NleStudioCatalogEntry } from "@hypit/nle/session/protocol";

export const catalogDragId = ({ kind, package: packageName, offering }: NleStudioCatalogEntry) =>
  `catalog:${kind}:${packageName}:${offering}`;
