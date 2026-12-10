import type { NlePictureLayout, NleProcessControlTime } from "@hypit/nle";
import type { NleStudioCatalogEntry } from "@hypit/nle/session/protocol";
import type { ExactTemporalValue, TemporalRange } from "@hypit/temporal/algebra";
import { resolveLibraryText, type StudioGlobalLibraryPackageCard } from "./api.js";

export type StudioCatalogTab =
  | "text"
  | "subtitle"
  | "sticker"
  | "shape"
  | "component"
  | "filter"
  | "effect"
  | "style"
  | "animation"
  | "transition";

export function defaultCatalogTab(entry: NleStudioCatalogEntry): StudioCatalogTab | "audio" {
  switch (entry.kind) {
    case "component":
    case "adjust":
      return entry.role;
    case "process":
      if (entry.medium === "audio") return "audio";
      return entry.temporal ? "animation" : "style";
    case "transition":
      return "transition";
  }
}

export type StudioCatalogActivation = NleStudioCatalogEntry & {
  readonly cardId?: string;
  readonly displayName?: string;
  readonly parametersOverride?: Readonly<Record<string, unknown>>;
  readonly durationOverride?: ExactTemporalValue;
  readonly layoutOverride?: NlePictureLayout;
  readonly controlTimeOverride?: NleProcessControlTime;
  readonly activeRangeOverride?: TemporalRange;
  readonly assetsOverride?: Readonly<Record<string, string>>;
};

export function cardToActivation(
  entry: NleStudioCatalogEntry,
  card: StudioGlobalLibraryPackageCard,
  locale?: string,
  resolvedAssetsOverride?: Readonly<Record<string, string>>,
): StudioCatalogActivation {
  const title = resolveLibraryText(card.title, locale) || entry.title;
  const overrides = card.overrides;
  const displayName = resolveLibraryText(overrides?.name, locale) || title;
  const effectiveAssets = resolvedAssetsOverride !== undefined && Object.keys(resolvedAssetsOverride).length > 0
    ? resolvedAssetsOverride
    : overrides?.assets;
  return {
    ...entry,
    title,
    cardId: card.id,
    displayName,
    ...(overrides?.parameters === undefined ? {} : { parametersOverride: overrides.parameters }),
    ...(overrides?.duration === undefined ? {} : { durationOverride: overrides.duration }),
    ...(overrides?.layout === undefined ? {} : { layoutOverride: overrides.layout }),
    ...(overrides?.controlTime === undefined ? {} : { controlTimeOverride: overrides.controlTime }),
    ...(overrides?.activeRange === undefined ? {} : { activeRangeOverride: overrides.activeRange }),
    ...(effectiveAssets === undefined ? {} : { assetsOverride: effectiveAssets }),
  };
}

export const catalogDragId = ({ kind, package: packageName, offering, cardId }: StudioCatalogActivation) =>
  cardId !== undefined
    ? `catalog:${kind}:${packageName}:${offering}:${cardId}`
    : `catalog:${kind}:${packageName}:${offering}`;
