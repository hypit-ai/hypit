import type { NleStudioCatalogEntry } from "@hypit/nle/session/protocol";

export type StudioCatalogActivation = NleStudioCatalogEntry & {
  readonly cardId?: string;
  readonly parametersOverride?: Readonly<Record<string, unknown>>;
  readonly displayName?: string;
};

export const catalogDragId = ({ kind, package: packageName, offering, cardId }: StudioCatalogActivation) =>
  cardId !== undefined
    ? `catalog:${kind}:${packageName}:${offering}:${cardId}`
    : `catalog:${kind}:${packageName}:${offering}`;
